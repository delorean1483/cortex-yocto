#!/bin/sh
# Host test runner for the pure weather transforms. Uses the Mac's Homebrew
# cJSON. No device or network involved.
set -e
here=$(cd "$(dirname "$0")" && pwd)
files="$here/../files"
cjson=$(brew --prefix cjson 2>/dev/null || echo /opt/homebrew/opt/cjson)

cc -std=c11 -Wall -Wextra -Wpedantic -g \
   -fsanitize=address,undefined \
   -I"$files" -I"$cjson/include" \
   "$here/test_weather.c" "$files/weather.c" \
   -L"$cjson/lib" -lcjson \
   -o "$here/test_weather"

"$here/test_weather"

cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" "$here/test_bl_crc32.c" "$files/bl_crc32.c" -o "$here/test_bl_crc32"
"$here/test_bl_crc32"

cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" "$here/test_bl_frame.c" "$files/bl_frame.c" -o "$here/test_bl_frame"
"$here/test_bl_frame"

cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" "$here/test_bl_session.c" "$files/bl_session.c" "$files/bl_frame.c" "$files/bl_crc32.c" "$here/fake_bootloader.c" \
   -o "$here/test_bl_session"
"$here/test_bl_session"

# Transport-layer test: drives the REAL bl_transport_serial_xfer byte-framing
# loop over a pty (txstub/modbus.h stands in for libmodbus on the host). Covers
# the delayed-reply fragmentation that caused the remote-flash VERIFY failures.
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$here/txstub" -I"$files" "$here/test_bl_transport_serial.c" "$files/bl_frame.c" \
   -lpthread -o "$here/test_bl_transport_serial"
"$here/test_bl_transport_serial"

cc -std=c11 -Wall -Wextra -Wpedantic -g \
   -fsanitize=address,undefined \
   -I"$files" -I"$cjson/include" \
   "$here/test_stm32_update.c" "$files/stm32_update.c" \
   -L"$cjson/lib" -lcjson \
   -o "$here/test_stm32_update"

"$here/test_stm32_update"

# Host test runner for the pure heater field helpers (no cJSON dependency).
cc -std=c11 -Wall -Wextra -Wpedantic -g \
   -fsanitize=address,undefined \
   -I"$files" \
   "$here/test_heater_fields.c" "$files/heater_fields.c" \
   -o "$here/test_heater_fields"

"$here/test_heater_fields"

# Host test runner for the pure APU-command mapping (no cJSON dependency).
cc -std=c11 -Wall -Wextra -Wpedantic -g \
   -fsanitize=address,undefined \
   -I"$files" \
   "$here/test_apu_command.c" "$files/apu_command.c" \
   -o "$here/test_apu_command"

"$here/test_apu_command"

# Host test runner for the pure OTA-status aging policy (no cJSON dependency).
cc -std=c11 -Wall -Wextra -Wpedantic -g \
   -fsanitize=address,undefined \
   -I"$files" \
   "$here/test_ota_status.c" "$files/ota_status.c" \
   -o "$here/test_ota_status"

"$here/test_ota_status"

# Shadow firmware_target compare-and-clear: drives the REAL shadow.c state logic
# (apply_desired + shadow_clear_firmware_target) with tests/mqstub/ standing in
# for libmosquitto. Guards the standing-delta regression (a satisfied
# desired.firmware_target must be nulled once the OTA converges).
cc -std=c11 -Wall -Wextra -Wpedantic -g \
   -fsanitize=address,undefined \
   -DLOCATION_JSON_PATH='"/tmp/test_shadow_fw_target_location.json"' \
   -I"$here/mqstub" -I"$files" -I"$cjson/include" \
   "$here/test_shadow_fw_target.c" "$files/location.c" "$files/state_path.c" \
   -L"$cjson/lib" -lcjson -lpthread \
   -o "$here/test_shadow_fw_target"
"$here/test_shadow_fw_target"

# Assigned-location helpers (location.c): desired.location parse, file form,
# change-only store.
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" -I"$cjson/include" \
   "$here/test_location.c" "$files/location.c" \
   -L"$cjson/lib" -lcjson \
   -o "$here/test_location"
"$here/test_location"

# desired.location through the REAL shadow.c: partial-delta merge, clear, and
# reported.location echo (no standing delta).
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -DLOCATION_JSON_SHARED='"/tmp/test_shadow_location.json"' \
   -DLOCATION_JSON_LEGACY='"/tmp/test_shadow_location.legacy.json"' \
   -I"$here/mqstub" -I"$files" -I"$cjson/include" \
   "$here/test_shadow_location.c" "$files/location.c" "$files/state_path.c" \
   -L"$cjson/lib" -lcjson -lpthread \
   -o "$here/test_shadow_location"
"$here/test_shadow_location"

# Slot-shared (/data) vs per-slot state file selection + legacy retirement.
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" "$here/test_state_path.c" "$files/state_path.c" \
   -o "$here/test_state_path"
"$here/test_state_path"

# Remote-reboot loop guard: honor each desired.reboot (by AWS metadata
# timestamp) only once across the cold reset it triggers.
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" "$here/test_reboot_guard.c" "$files/reboot_guard.c" \
   -o "$here/test_reboot_guard"
"$here/test_reboot_guard"

cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -DLOCATION_JSON_SHARED='"/tmp/test_shadow_reboot_location.json"' \
   -DLOCATION_JSON_LEGACY='"/tmp/test_shadow_reboot_location.legacy.json"' \
   -I"$here/mqstub" -I"$files" -I"$cjson/include" \
   "$here/test_shadow_reboot.c" "$files/location.c" "$files/state_path.c" \
   -L"$cjson/lib" -lcjson -lpthread \
   -o "$here/test_shadow_reboot"
"$here/test_shadow_reboot"

# On-device APU fault history (panel Error Log).
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" -I"$cjson/include" "$here/test_event_log.c" "$files/event_log.c" \
   -L"$cjson/lib" -lcjson -o "$here/test_event_log"
"$here/test_event_log"

# Heater coprocessor extended block (fw regs 68..75): pure helpers.
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" "$here/test_heater_ext.c" "$files/heater_ext.c" \
   -o "$here/test_heater_ext"
"$here/test_heater_ext"

# desired.heater setpoint_f/clear_fault + reported.heater extended fields
# through the REAL shadow.c.
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -DLOCATION_JSON_SHARED='"/tmp/test_shadow_heater_location.json"' \
   -DLOCATION_JSON_LEGACY='"/tmp/test_shadow_heater_location.legacy.json"' \
   -I"$here/mqstub" -I"$files" -I"$cjson/include" \
   "$here/test_shadow_heater.c" "$files/location.c" "$files/state_path.c" \
   -L"$cjson/lib" -lcjson -lpthread \
   -o "$here/test_shadow_heater"
"$here/test_shadow_heater"

# Remote heater command delivery (ON at most once, STOP at least once, stale
# ON dropped) through the REAL shadow.c + planner, with a fake RS-485 writer.
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -DLOCATION_JSON_SHARED='"/tmp/test_heater_cmd_location.json"' \
   -DLOCATION_JSON_LEGACY='"/tmp/test_heater_cmd_location.legacy.json"' \
   -I"$here/mqstub" -I"$files" -I"$cjson/include" \
   "$here/test_heater_cmd.c" "$files/heater_cmd.c" "$files/heater_ext.c" \
   "$files/location.c" "$files/state_path.c" \
   -L"$cjson/lib" -lcjson -lpthread \
   -o "$here/test_heater_cmd"
"$here/test_heater_cmd"

# Host-owned heater settings (fw 54/69/2230): seed, remember, re-assert after
# a G0B1 reboot, rate limit and back-off; the settings file round trip.
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" -I"$cjson/include" \
   "$here/test_heater_host.c" "$files/heater_host.c" \
   -L"$cjson/lib" -lcjson -o "$here/test_heater_host"

# Cab temperature from the TMP05 PWM (pure conversion; the GPIO sampler in
# tmp05_gpio.c is Linux-only and not built here).
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" "$here/test_tmp05.c" "$files/tmp05.c" -o "$here/test_tmp05"
"$here/test_tmp05"
"$here/test_heater_host"

# On-panel "Check for updates": the manifest fetch runs off the telemetry
# thread (a slow network must not stall the G0B1 keepalive).
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" "$here/test_ota_fetch.c" "$files/ota_fetch.c" -lpthread \
   -o "$here/test_ota_fetch"
"$here/test_ota_fetch"

# On-panel software update: manifest parse, version compare, offer decision.
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" -I"$cjson/include" "$here/test_ota_offer.c" "$files/ota_offer.c" \
   -L"$cjson/lib" -lcjson -o "$here/test_ota_offer"
"$here/test_ota_offer"

# Unit LAN addresses for the dashboard (reported.network): the /proc/net/wireless
# signal parse, the wlan0/eth0 IPv4 pick from getifaddrs(), and which interface
# holds the address the route lookup picked (reported.network.primary).
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" "$here/test_net_info.c" "$files/net_info.c" \
   -o "$here/test_net_info"
"$here/test_net_info"

# reported.network through the REAL shadow.c: absent parts are sent as null.
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -DLOCATION_JSON_SHARED='"/tmp/test_shadow_network_location.json"' \
   -DLOCATION_JSON_LEGACY='"/tmp/test_shadow_network_location.legacy.json"' \
   -I"$here/mqstub" -I"$files" -I"$cjson/include" \
   "$here/test_shadow_network.c" "$files/location.c" "$files/state_path.c" \
   -L"$cjson/lib" -lcjson -lpthread \
   -o "$here/test_shadow_network"
"$here/test_shadow_network"

# reported.apu_link through the REAL shadow.c: while the APU is silent the
# agent still reports (link down + heartbeat) and leaves out the APU keys.
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -DLOCATION_JSON_SHARED='"/tmp/test_shadow_apu_link_location.json"' \
   -DLOCATION_JSON_LEGACY='"/tmp/test_shadow_apu_link_location.legacy.json"' \
   -I"$here/mqstub" -I"$files" -I"$cjson/include" \
   "$here/test_shadow_apu_link.c" "$files/location.c" "$files/state_path.c" \
   -L"$cjson/lib" -lcjson -lpthread \
   -o "$here/test_shadow_apu_link"
"$here/test_shadow_apu_link"

# "APU not responding" fault event: when to raise it, its JSON, last-fault file.
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" -I"$cjson/include" \
   "$here/test_apu_silence.c" "$files/apu_silence.c" \
   -L"$cjson/lib" -lcjson -o "$here/test_apu_silence"
"$here/test_apu_silence"

# Host test runner for the atomic command-file take (no cJSON dependency).
cc -std=c11 -Wall -Wextra -Wpedantic -g \
   -fsanitize=address,undefined \
   -I"$files" \
   "$here/test_cmdfile.c" "$files/cmdfile.c" \
   -o "$here/test_cmdfile"

"$here/test_cmdfile"

# External RGB light: led_rgb command / saved-color parse and reconcile decision.
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" -I"$cjson/include" \
   "$here/test_led_ctl.c" "$files/led_ctl.c" \
   -L"$cjson/lib" -lcjson -o "$here/test_led_ctl"
"$here/test_led_ctl"

# Block-read plan for the EF-G0B1R map against a fake slave (old and new firmware).
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -DMQTT_ENDPOINT='"test"' -I"$files" \
   "$here/test_mb_blocks.c" "$files/mb_blocks.c" \
   -o "$here/test_mb_blocks"
"$here/test_mb_blocks"

# The recipe fetches sources one by one: a new file missing from SRC_URI passes
# every test above and only fails in the Yocto build.
sh "$here/../../../../scripts/tests/test-agent-srcuri.sh"

# Unit-name rules and the carrier-EEPROM identity record (identity.c).
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" -I"$cjson/include" \
   "$here/test_identity.c" "$files/identity.c" "$files/bl_crc32.c" \
   -L"$cjson/lib" -lcjson -o "$here/test_identity"
"$here/test_identity"

# Unit-name resolution, run files, set and clear (identity.c) on a fake root.
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" -I"$cjson/include" \
   "$here/test_identity_resolve.c" "$files/identity.c" "$files/bl_crc32.c" \
   -L"$cjson/lib" -lcjson -o "$here/test_identity_resolve"
"$here/test_identity_resolve"

# The ecofleet-identity tool itself (resolve / set / clear / show, exit codes).
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" -I"$cjson/include" \
   "$files/ecofleet-identity.c" "$files/identity.c" "$files/bl_crc32.c" \
   -L"$cjson/lib" -lcjson -o "$here/ecofleet-identity"
sh "$here/test_identity_cli.sh" "$here/ecofleet-identity"

# The agent's read of /run/ecofleet/identity.json (board_info.c).
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -I"$files" -I"$cjson/include" \
   "$here/test_board_info.c" "$files/board_info.c" \
   -L"$cjson/lib" -lcjson -o "$here/test_board_info"
"$here/test_board_info"

# reported.board through the REAL shadow.c: present when identity.json was
# read, absent otherwise.
cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined \
   -DLOCATION_JSON_SHARED='"/tmp/test_shadow_board_location.json"' \
   -DLOCATION_JSON_LEGACY='"/tmp/test_shadow_board_location.legacy.json"' \
   -I"$here/mqstub" -I"$files" -I"$cjson/include" \
   "$here/test_shadow_board.c" "$files/location.c" "$files/state_path.c" \
   -L"$cjson/lib" -lcjson -lpthread \
   -o "$here/test_shadow_board"
"$here/test_shadow_board"

# Boot ordering: the agent wants (not requires) the identity oneshot, which retries.
sh "$here/test_identity_units.sh"
