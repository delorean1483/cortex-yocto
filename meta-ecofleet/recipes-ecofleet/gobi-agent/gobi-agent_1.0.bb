SUMMARY = "EcoFleet Gobi APU telemetry agent"
DESCRIPTION = "Reads Modbus registers from the Gobi APU, publishes to AWS IoT Core \
over MQTT/TLS, buffers to SQLite when offline, and manages Device Shadow."
LICENSE = "CLOSED"

# ── Source files from recipe files/ dir ───────────────────────────────────────
SRC_URI = " \
    file://main.c \
    file://shadow.c \
    file://shadow.h \
    file://config.h \
    file://heater_fields.h \
    file://heater_ext.h \
    file://heater_fields.c \
    file://heater_ext.c \
    file://heater_cmd.h \
    file://heater_cmd.c \
    file://heater_host.h \
    file://heater_host.c \
    file://tmp05.h \
    file://tmp05.c \
    file://tmp05_gpio.c \
    file://apu_command.h \
    file://apu_command.c \
    file://ota_status.h \
    file://ota_offer.h \
    file://ota_fetch.h \
    file://ota_fetch.c \
    file://ota_status.c \
    file://ota_offer.c \
    file://net_info.h \
    file://net_info.c \
    file://cmdfile.h \
    file://cmdfile.c \
    file://led_ctl.c \
    file://led_ctl.h \
    file://apu_silence.c \
    file://apu_silence.h \
    file://mb_blocks.c \
    file://mb_blocks.h \
    file://weather.h \
    file://weather.c \
    file://location.h \
    file://location.c \
    file://state_path.h \
    file://state_path.c \
    file://reboot_guard.h \
    file://reboot_guard.c \
    file://event_log.h \
    file://event_log.c \
    file://weather-fetch.c \
    file://identity.h \
    file://board_info.h \
    file://board_info.c \
    file://identity.c \
    file://ecofleet-identity.c \
    file://ecofleet-identity.service \
    file://ecofleet-name \
    file://bl_crc32.c \
    file://bl_crc32.h \
    file://bl_frame.c \
    file://bl_frame.h \
    file://bl_proto.h \
    file://bl_session.c \
    file://bl_session.h \
    file://stm32_update.c \
    file://stm32_update.h \
    file://bl_transport_serial.c \
    file://bl_transport_serial.h \
    file://stm32_flash_task.c \
    file://stm32_flash_task.h \
    file://CMakeLists.txt \
    file://gobi-ota-apply \
    file://gobi-ota-apply.service \
    file://gobi-ota-apply.path \
    file://gobi-tz-apply \
    file://gobi-agent-tmpfiles.conf \
    file://gobi-tz-apply.service \
    file://gobi-tz-apply.path \
    file://gobi-cold-reboot \
    file://gobi-agent.service \
    file://weather-fetch.service \
    file://weather-fetch.timer \
    file://gobi-agent.conf \
    file://99-ecofleet-rs485.rules \
    file://99-ecofleet-gpio.rules \
    file://AmazonRootCA1.pem \
    file://device.crt \
    file://device.key \
"

S = "${WORKDIR}"

# ── Build deps ────────────────────────────────────────────────────────────────
DEPENDS = "libmodbus mosquitto sqlite3 cjson curl"

# ── Runtime deps ──────────────────────────────────────────────────────────────
# weather-fetch does TLS to Open-Meteo; ca-certificates supplies the trust store
# (only Amazon's root ships for MQTT, which won't validate a public API host).
# The hardened agent just writes an OTA/reboot request file; the root
# gobi-ota-apply.path/.service does the privileged work:
#   curl      — the root worker downloads the signed .swu bundle
#   i2c-tools — gobi-cold-reboot uses i2cset for the BD71847 PMIC cold reset
#               (a normal reboot hangs this board before U-Boot SPL)
RDEPENDS:${PN} += "ca-certificates i2c-tools curl"

inherit cmake systemd useradd

# ── System user ───────────────────────────────────────────────────────────────
USERADD_PACKAGES = "${PN}"
USERADD_PARAM:${PN} = "-r -s /sbin/nologin -d /var/lib/ecofleet -G dialout ecofleet"

# ── MQTT_ENDPOINT guard ───────────────────────────────────────────────────────
# Fail the build if MQTT_ENDPOINT is not set in local.conf / kas yaml, or if
# the per-unit files still contain placeholder content. Images carry no unit
# name: each board works its own out at boot (ecofleet-identity.service).
do_configure:prepend() {
    # MQTT endpoint
    if [ -z "${MQTT_ENDPOINT}" ]; then
        bbfatal "MQTT_ENDPOINT is not set. Add to local.conf: \
EXTRA_OECMAKE:pn-gobi-agent = \"-DMQTT_ENDPOINT=<your-iot-endpoint>\""
    fi

    # device.crt placeholder check
    if grep -q "REPLACE_ME" "${WORKDIR}/device.crt"; then
        bbfatal "device.crt is still the placeholder. \
Run scripts/provision-device.sh <UNIT_ID> first."
    fi

    # device.key placeholder check
    if grep -q "REPLACE_ME" "${WORKDIR}/device.key"; then
        bbfatal "device.key is still the placeholder. \
Run scripts/provision-device.sh <UNIT_ID> first."
    fi
}

# ── Pass MQTT_ENDPOINT and FIRMWARE_VERSION to cmake ─────────────────────────
EXTRA_OECMAKE += "-DMQTT_ENDPOINT=${MQTT_ENDPOINT}"
EXTRA_OECMAKE += "-DFIRMWARE_VERSION=${PV}"

# ── Install files ─────────────────────────────────────────────────────────────
do_install:append() {
    # Runtime directories (owned by ecofleet user)
    install -d -o ecofleet -g ecofleet ${D}${sysconfdir}/ecofleet/certs
    install -d -o ecofleet -g ecofleet ${D}/var/lib/ecofleet
    # OTA request drop-box: the sandboxed agent writes a request here, the root
    # gobi-ota-apply.path watches it.
    install -d -o ecofleet -g ecofleet ${D}/var/lib/ecofleet/ota

    # TLS certificates (private key must be 0600)
    install -m 0644 -o ecofleet -g ecofleet ${WORKDIR}/AmazonRootCA1.pem  ${D}${sysconfdir}/ecofleet/certs/
    install -m 0644 -o ecofleet -g ecofleet ${WORKDIR}/device.crt          ${D}${sysconfdir}/ecofleet/certs/
    install -m 0600 -o ecofleet -g ecofleet ${WORKDIR}/device.key          ${D}${sysconfdir}/ecofleet/certs/

    # No unit serial here: ecofleet-identity.service writes
    # /run/ecofleet/unit-serial at boot from the board's own record.

    # Agent config file
    install -m 0644 -o ecofleet -g ecofleet ${WORKDIR}/gobi-agent.conf     ${D}${sysconfdir}/ecofleet/

    # systemd units
    install -d ${D}${systemd_system_unitdir}
    install -m 0644 ${WORKDIR}/gobi-agent.service      ${D}${systemd_system_unitdir}/
    install -m 0644 ${WORKDIR}/ecofleet-identity.service ${D}${systemd_system_unitdir}/
    install -m 0644 ${WORKDIR}/weather-fetch.service   ${D}${systemd_system_unitdir}/
    install -m 0644 ${WORKDIR}/weather-fetch.timer     ${D}${systemd_system_unitdir}/
    # OTA/reboot worker: a root, un-sandboxed .service started by the .path when
    # the sandboxed agent drops a request (see gobi-ota-apply).
    install -m 0644 ${WORKDIR}/gobi-ota-apply.service  ${D}${systemd_system_unitdir}/
    install -m 0644 ${WORKDIR}/gobi-ota-apply.path     ${D}${systemd_system_unitdir}/
    # Time zone: weather-fetch drops the zone name, this root worker applies it.
    install -m 0644 ${WORKDIR}/gobi-tz-apply.service   ${D}${systemd_system_unitdir}/
    install -m 0644 ${WORKDIR}/gobi-tz-apply.path      ${D}${systemd_system_unitdir}/

    # OTA/reboot worker (root) + the PMIC cold-reset helper it uses. The agent
    # stays fully sandboxed and only writes a request file — no sudo, no sudoers.
    install -d ${D}${sbindir}
    install -m 0755 ${WORKDIR}/gobi-ota-apply          ${D}${sbindir}/gobi-ota-apply
    install -m 0755 ${WORKDIR}/gobi-cold-reboot        ${D}${sbindir}/gobi-cold-reboot
    install -m 0755 ${WORKDIR}/gobi-tz-apply           ${D}${sbindir}/gobi-tz-apply
    # Unit name: show / set / clear (wraps ecofleet-identity, restarts services)
    install -d ${D}${bindir}
    install -m 0755 ${WORKDIR}/ecofleet-name           ${D}${bindir}/ecofleet-name
    install -D -m 0644 ${WORKDIR}/gobi-agent-tmpfiles.conf ${D}${nonarch_libdir}/tmpfiles.d/gobi-agent.conf
    install -D -m 0644 ${WORKDIR}/99-ecofleet-rs485.rules ${D}${nonarch_base_libdir}/udev/rules.d/99-ecofleet-rs485.rules
    install -D -m 0644 ${WORKDIR}/99-ecofleet-gpio.rules ${D}${nonarch_base_libdir}/udev/rules.d/99-ecofleet-gpio.rules
}

# ── systemd integration ───────────────────────────────────────────────────────
# Enable the agent and the weather timer; weather-fetch.service is oneshot and
# started by the timer, so it is installed but not enabled on its own.
SYSTEMD_SERVICE:${PN} = "ecofleet-identity.service gobi-agent.service weather-fetch.timer gobi-ota-apply.path gobi-tz-apply.path gobi-tz-apply.service"
SYSTEMD_AUTO_ENABLE:${PN} = "enable"

# ── File permissions QA ───────────────────────────────────────────────────────
# Suppress insane-permissions warning for 0600 key file
INSANE_SKIP:${PN} = "installed-vs-shipped"

FILES:${PN} += " \
    ${sysconfdir}/ecofleet/ \
    /var/lib/ecofleet/ \
    ${sbindir}/gobi-ota-apply \
    ${sbindir}/gobi-tz-apply \
    ${nonarch_libdir}/tmpfiles.d/gobi-agent.conf \
    ${nonarch_base_libdir}/udev/rules.d/99-ecofleet-rs485.rules \
    ${nonarch_base_libdir}/udev/rules.d/99-ecofleet-gpio.rules \
    ${sbindir}/gobi-cold-reboot \
    ${systemd_system_unitdir}/gobi-agent.service \
    ${systemd_system_unitdir}/ecofleet-identity.service \
    ${sbindir}/ecofleet-identity \
    ${bindir}/ecofleet-name \
    ${systemd_system_unitdir}/gobi-ota-apply.service \
    ${systemd_system_unitdir}/gobi-ota-apply.path \
    ${systemd_system_unitdir}/gobi-tz-apply.service \
    ${systemd_system_unitdir}/gobi-tz-apply.path \
    ${systemd_system_unitdir}/weather-fetch.service \
    ${systemd_system_unitdir}/weather-fetch.timer \
"
