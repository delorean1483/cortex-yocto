# EcoFleet Cloud Data Contract

**Authoritative source:** `meta-ecofleet/recipes-ecofleet/gobi-agent/files/main.c`
`build_telemetry_json()`. The golden fixture `cloud/fixtures/telemetry.sample.json`
is asserted by both the ingest host test (`lambda/ingest/telemetry-map.test.js`)
and the API host test (`lambda/api/telemetry-view.test.js`) so device → cloud → web
field names can never silently drift.

The agent publishes to AWS IoT Core over MQTT/TLS and writes the identical
telemetry JSON to `latest.json` for the local Qt UI. **No firmware or agent
changes are in scope** — the cloud conforms to this contract.

---

## 1. Telemetry — topic `ecofleet/<serial>/telemetry`

Every field is authoritative. Enum fields carry **both** a string label and a raw
`_n` integer; the UI renders the label and keys logic off `_n`.

| Field | Type | Meaning |
|---|---|---|
| `unit` | string | Device serial |
| `ts` | number (ms) | Sample timestamp (epoch ms) |
| `cabin_temp_f`, `ext_temp_f` | number | Cabin / external temp (°F) |
| `batt_v` | number | Battery voltage |
| `rpm` | number | Engine RPM |
| `oil_ok` | bool | Oil pressure OK |
| `ignition` | bool | Ignition sense |
| `mode` / `mode_n` | string / int | APU op mode (e.g. `battery`) |
| `engine_status` / `_n` | string / int | Engine status |
| `control_status` / `_n` | string / int | Control status |
| `error` / `_n` | string / int | Active error/fault label |
| `oil_change` / `_n` | string / int | Oil-change state |
| `engine_hrs`, `oil_hrs`, `machine_hrs` | number | Runtime hour counters |
| `clmt_setpoint_f` | number | Climate setpoint (°F) |
| `batt_setpoint_v` | number | Battery-mode setpoint (V) |
| `fan_speed` | number | Fan duty (0–100%) |
| `fan_auto` | bool | Auto-fan enabled |
| `diag_active` | bool | Component-Test (OP_DIAG) mode active |
| `diag_outputs` | int (bitmask) | Energized output bitmask |
| `apu_fw_version` | int | APU firmware version (encoded) |
| `heater_present` | bool | Heater block answered Modbus (coprocessor firmware: and a heater type is detected) |
| `heater_state` | string | off / preheat / ignition / running / cooldown |
| `heater_target_level`, `heater_active_level` | int | Requested / active level (1–10) |
| `heater_error` | int | Heater ECU error code |
| `heater_supply_v` | number | Heater supply voltage |
| `heater_fan_rpm` | int | Heater blower RPM |
| `heater_pump_hz` | number | Fuel pump frequency (Hz) |
| `heater_exchanger` | int | Exchanger temp (raw) |
| `heater_state_seconds` | int | Seconds in current state |
| `heater_age_ms` | int | Age of last good heater read (ms) |
| `heater_flags` | int (bitmask) | bit0 fresh, bit1 cooldown, bit2 safe_off, bit3 comms_fault, bit4 xport_fault; G0B1 1.3.x adds bit5 map_mismatch, bit6 map_unreadable, bit7 request_again (last ON refused or dropped) |
| `heater_safe_off`, `heater_comms_ok` | bool | Derived from `heater_flags` |
| `heater_valid_frames`, `heater_checksum_failures`, `heater_transport_errors` | int | One-wire link health counters. `heater_checksum_failures` (reg 66) counts bad frames: from coprocessor fw 0.2.2 also checksum-valid frames with impossible fields and frames cut short |

Heater coprocessor keys — **optional**: sent only by units whose G0B1 firmware
has the coprocessor block (Modbus regs 68–75); absent on older units, and the
ingest stores them only when present.

| Field | Type | Meaning |
|---|---|---|
| `heater_type` | string | `none` / `vevor` / `autoterm` / `unknown` (tag) |
| `heater_phase` | string | `off` / `detecting` / `starting` / `running` / `stopping` / `cooldown` / `fault` (tag) |
| `heater_control` | string | `level` (1–10) or `setpoint` (°F) — which control the heater takes (tag). Follows the applied `heater_mode` where there is one: `power` → `level`, `temperature` → `setpoint` |
| `heater_mode` | string | AUTOTERM control mode, `temperature` or `power` (G0B1 1.3.17+, reg 2230, applied value, tag). Absent where it can't be chosen (VEVOR, older firmware) |
| `heater_setpoint_f` | int | Setpoint, °F (firmware stores whole °C) |
| `heater_vendor_state` | string | Raw vendor state `major.sub`, e.g. `4.0` (tag) |
| `heater_fault` | bool | Coprocessor latched a fault (cleared only by `clear_fault`) |
| `heater_cmd_result` | int | Result of the last coprocessor command: 0 OK, 1 BUSY, 2 BAD_ARG, 3 NOT_SUPPORTED, 4 NO_TYPE |

L011 diagnostics — **optional**: sent only by units whose G0B1 firmware answers
the read-only regs 2227–2229 (1.3.16 and later); stored only when present.

| Field | Type | Meaning |
|---|---|---|
| `heater_l011_fw` | string | L011 coprocessor firmware `major.minor.build`, e.g. `0.2.3` (regs 2227–2228, tag). Absent while the L011 is unidentified or in its update loader |
| `heater_l011_reject` | int | Why the last L011 update-loader entry (`0xB011`) was refused (reg 2229): 0 none (cleared by a successful entry), 1 heater phase not OFF, 2 run request set, 3 lamp not confirmed off, 4 app identity/map mismatch, 5 heater mode enabled, 6 loader/I²C error |

### InfluxDB storage

Written by `lambda/ingest/telemetry-map.js` to measurement `telemetry`:

- **Tags** (low-cardinality, bounded enums): `unit`, `mode`, `engine_status`,
  `control_status`, `error`, `oil_change`, `heater_state`.
- **Fields**: everything else (floats / ints / bools per `telemetry-map.js`).

Read back by `lambda/api/telemetry-view.js` (`mapTelemetryRow`) using the same
field names.

---

## 2. Fault — topic `ecofleet/<serial>/faults`

```json
{ "unit": "APU-000123", "ts": 1757563200000, "error": "none", "error_n": 0, "status": "idle" }
```

Published on every change, including the transition back to `none`, so the cloud
can auto-resolve.

`error_n` is the APU's `control_error_t` (0 = `none`; one code at a time, not a
bitmask). `lambda/fault/fault-alert.js` writes every message to the `faults`
bucket (`fault` = the code in hex, `state` = `active` / `cleared` / `standby`)
and emails when a fault starts or clears. Code 7 (`standby`: the APU stopped
because the truck's engine is running) is recorded but is not a fault.

Code **256** (`apu_no_reply`, status `no_reply`) is the agent's own, outside the
firmware's byte range: the APU controller has not answered Modbus for a minute
(`gobi-agent/files/apu_silence.h`). It is an active, critical fault named
"APU not responding". The first good read afterwards publishes the APU's real
code, which clears it. The agent keeps the last code it published in
`/data/ecofleet/last-fault`, so a restarted agent still publishes that clear,
and an ordinary restart publishes nothing.

---

## 3. Device shadow — control plane

**`desired`** (written by the dashboard via `POST /fleet/units/{unit}/command`
and `POST /fleet/config`):

| Key | Type | Notes |
|---|---|---|
| `heater` | `{on?: 0\|1, level?: 1..10, setpoint_f?: 41..86, clear_fault?: true, mode?: "temperature"\|"power"}` | Heater remote control; at least one field. `clear_fault` never starts the heater; `mode` only where `heater_mode` is reported (the unit refuses it elsewhere). The agent applies clear → mode → setpoint → level → on |
| `apu_command` | `"climate"` \| `"battery"` \| `"stop"` | APU op-state → firmware mode reg 10 (`1`/`2`/`0`). Agent also accepts legacy `"start"` as `"climate"`; the API does not. |
| `firmware_target` | semver string | Triggers OTA (see §4) |
| `reboot` | bool | Reboot request |
| `poll_interval_s` | number 5–60 | Report cadence |
| `report_mode` | `normal` \| `eco` \| `debug` | |
| `clmt_setpoint_f` | number 50–90 | Climate setpoint |
| `batt_setpoint_v` | number 10–15 | Battery-mode setpoint |

**`reported`** (device acks): applied values + `heater_desired_seq` (monotonic,
bumped when a heater desired is accepted). The agent nulls `desired.heater` once
applied — **compare-and-clear**. The UI tracks pending → applied off this.
A heater `on: 1` is delivered at most once and dropped if older than 15 s from
the tap (`metadata` timestamp); a stop is re-sent until the firmware answers.

`reported.network` (every report): the unit's LAN addresses, for finding it on
its network. `{wifi: {ip, ssid, signal_dbm} | null, eth: {ip} | null,
primary: "eth" | "wifi" | "other" | null}`; `primary` is the interface the
kernel routes the unit's internet traffic through (`null` = no route). Any part
that is down is `null`, never omitted, because the shadow merges reported
updates key by key. Absent on firmware older than the network report
(`primary` from 1.2.82). The dashboard ignores `primary` when
`firmware_version` is older than 1.2.82: an agent rolled back to one never
sends the key, so the shadow keeps the newer agent's last value.

`reported.board` (every report, when the agent could read its identity file):
which board the unit runs on and where its unit name came from, so boards can be
told apart. `{model, board, soc_serial, name_source}`: `model` is the device-tree
model string (e.g. `"EcoFleet EF-MX8MM Cortex Controller"`), `board` the
revision from the boot args (`"r1"`, `"r2"`, ... or `"devkit"`), `soc_serial`
the i.MX unique ID (uppercase hex), `name_source` one of `"eeprom"` (name stored
in the carrier EEPROM), `"data"` (the `/data` copy), `"soc-serial"` / `"mac"` /
`"none"` (no name set: the unit runs as `BOARD-<serial>`). Absent on firmware
older than the board report, and left out (never sent empty) when the agent
could not read the file. The dashboard shows it as the **Board** row in Unit
info; no version gate, since a board's facts don't change on a rollback.

`reported.apu_link` (every report): `"ok"` | `"down"` — whether this cycle's
Modbus read of the APU controller answered. `apu_link_since` is the epoch ms
of the last change (it restarts with the agent), `heartbeat_ts` the epoch ms
of the report. While the APU is silent the agent sends **no telemetry** but
keeps reporting the shadow every cycle, leaving out the APU-derived keys
(`apu_state`, `dc_v`, `batt_soc`, `fault`, `last_seen_ts`, `heater`) so they
keep their last real values; `network`, `ota_status` and one-shot clears still
go out. `GET /fleet/units/{unit}/latest` returns these as
`link: {apu, since, heartbeat_ts}` (or `null`) next to `latest`. The dashboard
shows **No APU data** when telemetry is over 60 s old, `apu` is `"down"` and the
heartbeat is under 60 s old; otherwise a stale unit is **Offline**. A stale
heartbeat (older agent, or one rolled back) is ignored, so the rule needs no
version gate.

---

## 4. OTA

Setting shadow `desired.firmware_target = "<version>"` makes the agent download
`https://ecofleet-ota.s3.amazonaws.com/releases/<version>/ecofleet-<version>.swu`,
run `swupdate`, and reboot on success. The dashboard triggers by setting
`firmware_target`; progress is inferred from `reported` fw version + connection.
