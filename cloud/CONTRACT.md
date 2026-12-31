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
| `heater_flags` | int (bitmask) | bit0 fresh, bit1 cooldown, bit2 safe_off, bit3 comms_fault, bit4 xport_fault |
| `heater_safe_off`, `heater_comms_ok` | bool | Derived from `heater_flags` |
| `heater_valid_frames`, `heater_checksum_failures`, `heater_transport_errors` | int | One-wire link health counters |

Heater coprocessor keys — **optional**: sent only by units whose G0B1 firmware
has the coprocessor block (Modbus regs 68–75); absent on older units, and the
ingest stores them only when present.

| Field | Type | Meaning |
|---|---|---|
| `heater_type` | string | `none` / `vevor` / `autoterm` / `unknown` (tag) |
| `heater_phase` | string | `off` / `detecting` / `starting` / `running` / `stopping` / `cooldown` / `fault` (tag) |
| `heater_control` | string | `level` (1–10) or `setpoint` (°F) — which control the heater takes (tag) |
| `heater_setpoint_f` | int | Setpoint, °F (firmware stores whole °C) |
| `heater_vendor_state` | string | Raw vendor state `major.sub`, e.g. `4.0` (tag) |
| `heater_fault` | bool | Coprocessor latched a fault (cleared only by `clear_fault`) |
| `heater_cmd_result` | int | Result of the last coprocessor command: 0 OK, 1 BUSY, 2 BAD_ARG, 3 NOT_SUPPORTED, 4 NO_TYPE |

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
| `heater` | `{on?: 0\|1, level?: 1..10, setpoint_f?: 41..86, clear_fault?: true}` | Heater remote control; at least one field. `clear_fault` never starts the heater; the agent applies clear → setpoint → level → on |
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

---

## 5. Fleet access — who sees what

Each person has a role and, unless they are an `admin`, one fleet. Each unit is
in one fleet or unassigned. DynamoDB is the single source
(`ecofleet-prod-users`, `-units`, `-fleets`); the Cognito `custom:fleet_id`
attribute and the IoT thing attribute `fleet_id` are not used. The rule is
`cloud/lambda/shared/unit-access.js`, used by the API and both alert Lambdas.

| Role | Units they can see | What they can change on those units |
|---|---|---|
| `admin` | All, including unassigned and demo | Everything; also users, fleets and assignments |
| `fm` | Every unit in their fleet | Command, config, location, maintenance records |
| `maint` | Every unit in their fleet | Heater, setpoints, `poll_interval_s`, `report_mode`, maintenance records |
| `eu` | The units assigned to them that are still in their fleet | Nothing |

- The API reads the person's record on **every request** and uses its role, not
  the role in the token, so a change applies to the next request.
- No record, an unknown role or no fleet means no units. An unassigned unit is
  visible to admins only.
- Moving a unit to another fleet removes it from the old fleet's end users at
  once. Its history follows the unit, so the new fleet sees it.
- A failed DynamoDB read is an error (500), never wider access.
- The record's key is the email exactly as Cognito returns it. Typed email
  addresses (login, forgot and reset password, new user) are lowercased.
  Login and refresh answer 403 `Email not verified` without a verified email.
- Each route's rule is in `cloud/lambda/api/route-rules.js`. A route with no
  rule is refused (403), and a test compares the table with `terraform/api.tf`.

### A unit the caller can't see

Every route that names a unit (in the path, in `?unit=` for
`GET /fleet/shadow`, or in the body for `POST /fleet/config` and
`POST /fleet/maintenance`) answers:

```json
404 { "error": "Unit not found" }
```

The reply is **identical** for a real unit and a made-up name. It comes before
the role check, body validation and any InfluxDB or IoT call; only a missing
token (401), malformed JSON or a missing unit (400) is reported first.

### Fields on lists and totals

| Route | Reply |
|---|---|
| `GET /fleet/units` | `{units: [{unit, demo, fleet_id, fleet_name}]}`: the visible units in the units table, plus, for admins, any unit that reported recently and the demo units. `fleet_id` and `fleet_name` are `null` for an unassigned or demo unit. A listed unit may have no telemetry (`latest: null`). |
| `GET /fleet/reports` | Totals cover only the visible units. |
| `GET /fleet/locations` | Visible units only. Demo spots and `updated_by` are sent to admins only. |
| `GET /fleet/users` | `admin` and `fm`: `{count, users: [{email, status, created, role, fleet_id, fleet_name, units}]}`. An `fm` gets their own fleet's people, without admins, and only the `units` still in that fleet. Other roles: 403. |

`GET /fleet/releases` and `GET /fleet/me/alerts` are open to any signed-in
person. `PUT /fleet/me/alerts` answers 403 `Your account has no access yet`
for a login with no user record.

### Fleets, unit assignment and users — admin only

| Endpoint | Body → reply |
|---|---|
| `GET /fleet/fleets` | → `{fleets: [{fleet_id, name, created_at}]}` |
| `POST /fleet/fleets` | `{fleet_id, name}` → 201 `{fleet}`; 409 if it exists. `fleet_id` matches `^[A-Z0-9][A-Z0-9-]{1,63}$`; `name` is 1–60 characters. |
| `PUT /fleet/units/{unit}/fleet` | `{fleet_id}`, or `{fleet_id: null}` to unassign → `{unit, fleet_id}`. The fleet must exist; demo units are refused. The unit name matches `^[A-Z][A-Z0-9-]{0,23}$` and need not have reported yet. |
| `POST /fleet/users` | `{email, password, role, fleet_id, units}` → 201 `{email, role, fleet_id, units, message}`; 409 `User already exists`. |
| `PATCH /fleet/users/{email}` | any of `{role, fleet_id, units}` → `{email, role, fleet_id, units, message}`; 404 `User not found`. |
| `DELETE /fleet/users/{email}` | Removes the record, then the Cognito account. 404 `User not found`. |
| `POST /fleet/users/{email}/password` | `{password}`; 404 `User not found`. |

A user is validated as they will be after the change (400 if not valid):

- `fm`, `maint` and `eu` need an existing `fleet_id`.
- `units` is accepted only for `eu`, and each must be in that fleet. An `eu`
  with no units is valid and sees nothing.
- On `PATCH`, a field not sent keeps its stored value. Moving an `eu` to another
  fleet therefore needs `units` too if they have any.
- Becoming `admin` clears `fleet_id` and `units`; becoming `fm` or `maint`
  clears `units`.
- An admin can't change their own role or delete their own account.
- `PATCH` answers 409 `This user just changed. Try again.` if the record changed
  while the request ran.

Every change to a fleet, a unit's fleet or a user writes one log line
(`audit: true`, who, action, target, old, new). Passwords are never logged.

### Alert emails

Fault and low-battery emails go to people who turned email alerts on **and**
can see the unit. An unassigned unit's alerts, and alerts whose fleet lookup
fails, go to admins only (a failed lookup is logged as `ALERT EMAIL FAILED`,
which alarms). While `ALERT_FROM` is unset, alerts go to the internal SNS topic
instead; don't subscribe customers to it.
