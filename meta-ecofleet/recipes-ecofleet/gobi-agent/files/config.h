/* device/gobi-agent/config.h
 * Build-time configuration for gobi-agent.
 * MQTT_ENDPOINT and FIRMWARE_VERSION are injected by CMake via
 * -DMQTT_ENDPOINT=... and -DFIRMWARE_VERSION=...
 * All other values are defaults that can be overridden in gobi-agent.conf.
 */

#pragma once

/* ── Injected at build time (CMake -D flags) ──────────────────────────────
 * The Yocto recipe's do_configure:prepend() guard will fail the build if
 * MQTT_ENDPOINT is not set, preventing placeholder images shipping. */
#ifndef MQTT_ENDPOINT
#  error "MQTT_ENDPOINT has not been set for this unit. Pass -DMQTT_ENDPOINT=<host> to cmake."
#endif

#ifndef FIRMWARE_VERSION
#  define FIRMWARE_VERSION "1.0.0"
#endif

/* ── MQTT ────────────────────────────────────────────────────────────────── */
#define MQTT_PORT            8883
#define MQTT_KEEPALIVE_S     60
#define MQTT_QOS             1
#define MQTT_RECONNECT_MIN_S 5      /* first retry after a failed connect */
#define MQTT_RECONNECT_MAX_S 60     /* cap on exponential back-off */

/* ── TLS certificate paths (installed by Yocto recipe) ──────────────────── */
#define TLS_CA_FILE   "/etc/ecofleet/certs/AmazonRootCA1.pem"
#define TLS_CERT_FILE "/etc/ecofleet/certs/device.crt"
#define TLS_KEY_FILE  "/etc/ecofleet/certs/device.key"

/* ── Unit identity ────────────────────────────────────────────────────────── */
/* Written at boot by ecofleet-identity.service from the board's own record
 * (carrier EEPROM, /data copy, else BOARD-<SoC serial>); see identity.h. */
#define UNIT_SERIAL_FILE   "/run/ecofleet/unit-serial"
#define IDENTITY_JSON_FILE "/run/ecofleet/identity.json"

/* ── Modbus ───────────────────────────────────────────────────────────────── */
#define MODBUS_DEVICE_DEFAULT "/dev/ecofleet-rs485"  /* udev link, see 99-ecofleet-rs485.rules */
#define MODBUS_BAUD           9600    /* EF-G0B1R firmware USART1 = 9600 8N1 */
#define MODBUS_PARITY         'N'
#define MODBUS_DATA_BITS      8
#define MODBUS_STOP_BITS      1
#define MODBUS_SLAVE_ID       1
#define MODBUS_TIMEOUT_S      1

/* EF-G0B1R APU Modbus holding-register map.
 * Values below are 0-based WIRE addresses (= firmware register number - 1);
 * the firmware register number is shown in the comment. The firmware map is
 * SPARSE across regs 1..52 and rejects a block read that spans an unbound
 * register (exception 0x02), so the agent reads them in blocks that skip the
 * gaps (mb_blocks.c), falling back to single reads on older firmware.
 * The firmware exposes no coils — there is no start/stop coil. */
#define REG_CABIN_TEMP_F    0   /* fw 1  enclosure/cabin temp, degF (int16) R  */
#define REG_FW_VERSION      1   /* fw 2  APU firmware version, encoded R  */
#define REG_BATT_CV         5   /* fw 6  battery voltage, centivolts (/100) R  */
#define REG_OIL_OK          6   /* fw 7  oil-pressure switch OK, 0/1        R  */
#define REG_IGNITION        7   /* fw 8  truck ignition, 0/1               R  */
#define REG_FAN_AUTO        8   /* fw 9  auto-fan flag 0/1 (wire = fw-1)   R/W */
#define REG_MODE            9   /* fw 10 mode: 0=Off 1=Climate 2=Battery   R  */
#define REG_ENGINE_HRS     10   /* fw 11 engine runtime, hours             R  */
#define REG_FAN_SPEED      11   /* fw 12 evap fan speed, 0-100 %           R  */
#define REG_BATT_SET_CV    12   /* fw 13 batt monitor setpoint, centivolts R/W */
#define REG_CLMT_SET_F     13   /* fw 14 climate temp setpoint, degF       R  */
#define REG_ERROR          16   /* fw 17 error state, 0-10 (control_error_t) R */
#define REG_OIL_CHANGE     17   /* fw 18 oil-change state, 0-4             R  */
#define REG_OIL_HRS        19   /* fw 20 engine oil time, hours            R  */
#define REG_MACHINE_HRS    20   /* fw 21 machine runtime, hours            R  */
#define REG_ENGINE_STATUS  21   /* fw 22 engine op status (control_status_t) R */
#define REG_CONTROL_STATUS 22   /* fw 23 control status (control_status_t) R  */
#define REG_RPM            37   /* fw 38 engine RPM                        R  */
#define REG_EXT_TEMP_F     50   /* fw 51 external temp, degF (int16)       R  */

/* Component Test (Plan B) — see docs/.../2026-09-01-apu-component-test-*.md.
 * These are OPTIONAL: on firmware without them a read returns exception 0x02,
 * handled best-effort (never a reconnect). */
#define REG_DIAG_STATUS    40   /* fw 41 energized-output bitmask (bit i = OUT i) R */
#define REG_DIAG_MODE      48   /* fw 49 component-test mode 0/1                 R/W */
/* fw 50 DIAG_OUT is write-only via mb_write_reg(50, (index<<8)|state) — no read define */

/* VEVOR XMZ-F-D5 diesel heater (Sub-project #1 firmware, frozen block).
 * These are OPTIONAL: on firmware without the heater block a read returns
 * exception 0x02, handled best-effort (never a reconnect) — see
 * modbus_read_besteffort() in main.c. */
#define REG_HEATER_REQUEST     52   /* fw 53 heater_request 0/1              RW */
#define REG_HEATER_LEVEL       53   /* fw 54 heater_level 1..10              RW */
#define REG_HEATER_STATE       54   /* fw 55                                 R  */
#define REG_HEATER_ACTIVE_LVL  55   /* fw 56 */
#define REG_HEATER_ERROR       56   /* fw 57 */
#define REG_HEATER_SUPPLY_MV   57   /* fw 58 */
#define REG_HEATER_FAN_RPM     58   /* fw 59 */
#define REG_HEATER_PUMP_HZ_X10 59   /* fw 60 */
#define REG_HEATER_EXCH_RAW    60   /* fw 61 */
#define REG_HEATER_STATE_SECS  61   /* fw 62 */
#define REG_HEATER_AGE_MS      62   /* fw 63 */
#define REG_HEATER_FLAGS       63   /* fw 64 */
#define REG_HEATER_VALID_FR    64   /* fw 65 */
#define REG_HEATER_CSUM_FAIL   65   /* fw 66 */
#define REG_HEATER_XPORT_ERR   66   /* fw 67 */
/* Heater coprocessor extended block (g0b1-firmware PR #12): OPTIONAL, absent
 * on older firmware (every read then fails with exception 0x02). */
#define REG_HEATER_TYPE        67   /* fw 68 0 none,1 VEVOR,2 AUTOTERM       R  */
#define REG_HEATER_SETPOINT_C  68   /* fw 69 5..30 degC                      RW */
#define REG_HEATER_CAPS        69   /* fw 70 capability bits                 R  */
#define REG_HEATER_PHASE       70   /* fw 71 generic phase 0..6              R  */
#define REG_HEATER_VENDOR_ST   71   /* fw 72 major<<8|sub                    R  */
#define REG_HEATER_DETECT      72   /* fw 73 detect_result<<8|line_sense     R  */
#define REG_HEATER_COMMAND     74   /* fw 75 write 3 = clear fault; read = result RW */
/* L011 diagnostics (G0B1 1.3.16+, g0b1-firmware PR #20): read-only, outside
 * the 0..79 block map, so read on their own (heater_ext.h). Older firmware
 * answers ILLEGAL_ADDRESS. */
#define REG_L011_FW_VERSION  2226   /* fw 2227 L011 major<<8|minor, 0 = none R */
#define REG_L011_FW_BUILD    2227   /* fw 2228 L011 build                    R */
#define REG_L011_REJECT      2228   /* fw 2229 last 0xB011 rejection code     R */
/* AUTOTERM control mode (G0B1 1.3.17+, only with reg 70 bit 8): read with the
 * three above; written by heater_plan_writes() as fw HEATER_REG_MODE. */
#define REG_HEATER_MODE      2229   /* fw 2230 0 temperature / 1 power (applied) RW */

/* External RGB light (fw 76..79; absent on firmware before it, v1.1.6). */
#define REG_LED_RED            75   /* fw 76 led_red 0-255                   RW */
#define REG_LED_GREEN          76   /* fw 77 led_green 0-255                 RW */
#define REG_LED_BLUE           77   /* fw 78 led_blue 0-255                  RW */
#define REG_LED_STATUS         78   /* fw 79 bit0 present, bit1 apply OK, bit2 pending R */
/* Saved color, restored after a reboot (the slot-shared /data first). */
#define LED_SAVED_PATH         "/data/ecofleet/led.json"
#define LED_SAVED_FALLBACK     "/var/lib/gobi-ui/led.json"

/* ── SQLite offline buffer ───────────────────────────────────────────────── */
#define SQLITE_DB_PATH      "/var/lib/ecofleet/telemetry.db"
/* Always-current telemetry snapshot for the local display (gobi-ui), written
 * every cycle regardless of MQTT connectivity — the SQLite buffer only holds
 * rows while offline, so the live UI reads this instead. */
#define LATEST_JSON_PATH    "/var/lib/ecofleet/latest.json"

/* Local control channel: gobi-ui (the touchscreen) writes a small JSON command
 * here; the agent checks it every CMD_POLL_MS, applies it to the Modbus holding
 * registers, then removes it. gobi-ui can't drive Modbus itself — the agent is the sole
 * RTU master on the serial port. Keys (any subset): "mode" (off|climate|
 * battery), "setpoint_f" (int), "fan" (0-100), "fan_auto" (0|1, reg 9),
 * "batt_setpoint" (int, centivolts 1000-1500 = 10.0-15.0V, reg 13 — battery
 * auto-charge threshold; firmware auto-starts the APU to charge below it),
 * "reset_oil" (true), "diag_mode" (0|1 → enter/exit Component Test, reg 49),
 * "diag_out" (int (index<<8)|state → actuate one output, reg 50),
 * "led_rgb" ([r,g,b] 0-255 → external RGB light, regs 76-78). */
#define COMMAND_JSON_PATH   "/var/lib/ecofleet/command.json"
#define CMD_POLL_MS         200   /* how often the agent checks for a UI command */
#define HEATER_TICK_MS      1000  /* remote heater command + G0B1 keepalive (main.c
                                     heater_tick); well inside the G0B1's 5 s
                                     Cortex-silence stop */
#define HEATER_TICK_MAX_FAILS 3   /* heater ticks in a row with no answer before
                                     they pause until the next good poll */
#define SQLITE_MAX_ROWS     8640    /* ~12 h at 5 s poll — then oldest is dropped */
#define SQLITE_FLUSH_BATCH  50      /* rows to flush per MQTT reconnect cycle     */

/* ── Config file ──────────────────────────────────────────────────────────── */
#define AGENT_CONFIG_FILE "/etc/ecofleet/gobi-agent.conf"

/* ── STM32 (g0b1/APU) remote firmware update ── */
#define G0B1_FW_DIR             "/lib/firmware/g0b1-apu"
#define G0B1_ENTER_BL_REG       35
#define G0B1_ENTER_BL_VALUE     0x00A5
#define G0B1_ERASE_TIMEOUT_MS   10000   /* 112-page slot erase before ACK */
#define G0B1_AUTO_FLASH_DEFAULT 0       /* 0 = explicit web-trigger only (flash
                                         * on operator apu_firmware_target request
                                         * when idle); 1 = also auto-flash when
                                         * the APU is idle and a newer image is
                                         * bundled. Explicit-only is the chosen
                                         * go-live posture for controlled rollout. */
#define G0B1_APP_SLOT_SIZE      0x38000 /* 224 KB — max .bin read bound */
