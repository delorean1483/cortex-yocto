# Board identity that sticks — design

Date: 2026-12-03. Approach B, chosen by the user ("Recommend is fine").

## Why

Every image CI builds carries the unit name `TRUCK-001` (`gobi-agent/files/unit-serial`, committed) and one shared device certificate (secrets `DEVICE_CRT`/`DEVICE_KEY`). Every board flashed with any image therefore comes up as TRUCK-001.

On 2026-12-02/03 the R1 board and the Variscite dev kit were online together, both as TRUCK-001. AWS IoT dropped one of them every ~5–10 s (same MQTT client ID). The dashboard mixed their data: the dev kit's "No APU data" made it look as if the R1's RS-485 link was down. The constant reconnects also crashed the R1's older agent every 15–30 min.

The R1 was renamed by hand to BENCH-R1 by editing `/etc/ecofleet/unit-serial`. That file is on the A/B system partition, so the next update or full reflash puts TRUCK-001 back. The user's requirement: **once a board is named, the name must not revert.**

## Goals

1. **Name in the board's chip.** A board with the carrier EEPROM (EF-MX8MM R1, and R2 if it has the same part) keeps its name in that EEPROM, so the name survives updates *and* full reflashes. R1 part: BR24G04 (4 Kbit, 512 bytes) on I2C3 at 0x50, bound by the R1 DTS as `atmel,24c04` (`/sys/bus/i2c/devices/2-0050/eeprom`). It is blank (all 0xFF) today.
2. **Name on /data without the chip.** A board without that EEPROM (the Variscite dev kit) keeps its name on the shared data partition (`/data`), so it survives updates but not a full reflash.
3. **Never TRUCK-001 by default.** A board with no stored name connects under a name made from its SoC unique ID: `BOARD-` + `/sys/devices/soc0/serial_number`, e.g. `BOARD-092FAA09DAC286A5`. Two unnamed boards can then never collide.
4. **One command to show or set the name**, run on the board over SSH or the USB console.
5. **The cloud can see what hardware a unit is.** Each unit reports its board model, SoC serial and where its name came from; the dashboard unit page shows them.
6. **Images carry no unit name.**

## Non-goals

- Per-unit certificates. All boards keep the one shared certificate. The IoT policy already accepts any `gobi-apu-*` client and any `ecofleet/*/telemetry` topic, so a new name needs no AWS change. Per-unit certificates are the right next step for a real fleet, but not part of this design.
- A panel screen for setting the name (later).
- A cloud registry that maps SoC serial → name (approach C, not chosen).
- Splitting the old mixed TRUCK-001 history.
- Writing board revision or manufacturing data into the EEPROM. The lower half stays free for Robb (see the EEPROM record format below).

## Anti-goals (a failure even if it works)

- **No surprise renames.** An existing unit must not come up under a different name after this lands: the dev kit must stay TRUCK-001, and the R1 must stay BENCH-R1.
- **No EEPROM writes at boot.** Only the explicit set command writes the chip.
- **No unit left offline because its name could not be resolved.** Resolution always produces some name.

## Constraints and facts

- **Existing units:** there is no fleet in the field.
  - The dev kit: TRUCK-001, v1.2.87, 192.168.0.205, SoC serial 27163209DABC09FF. It has history and a location, "EcoFleet Shop".
  - The R1: BENCH-R1, bench image on slot b, 192.168.0.42, SoC serial 092FAA09DAC286A5.
  - Notes mention a second R1 board, and R2 samples are coming. Any of them may still run an image that says TRUCK-001.
- **The R1 device tree is only on draft PR #99** (`feat/r1-board-support`): the `eeprom@50` node, the `ecofleet-rs485-uart` alias and the R1 DTB.
  - An image built from main has no R1 DTB. Updates never rewrite the boot partition, and its boot script falls back to the dev-kit DTB when the booted slot has no R1 DTB.
  - So an R1 that installs a main release boots without the EEPROM, and without RS-485.
- **Current readers of the name:**
  - gobi-agent: `config.h` `UNIT_SERIAL_FILE "/etc/ecofleet/unit-serial"`, read in `main.c` ~196, buffer 64 bytes. It refuses to start on `TRUCK-XXX`.
  - gobi-ui: `DeviceInfoModel.cpp` `SERIAL_FILE`.
  - Recipe: `gobi-agent_1.0.bb` ships `file://unit-serial`, installs it to `/etc/ecofleet/`, and `bbfatal`s on `TRUCK-XXX`.
  - `scripts/provision-device.sh` writes `unit-serial` into the recipe.
- **What a name drives:** the MQTT client ID `gobi-apu-<name>`, the shadow `gobi-apu-<name>`, the topic `ecofleet/<name>/telemetry`, and the Influx tag `unit=<name>`. The dashboard's unit list comes from Influx tag values, so a new name appears once it sends telemetry.
- **Updates:** `scripts/post-install.sh` runs on the **old, running** system at the end of a swupdate install. It already carries the time zone to the new slot (`fw_setenv ecofleet_tz`).
- **Full reflash:** a full flash (`.wic` via uuu) rewrites `/data` (p4) and very likely the U-Boot env at mmcblk2 offset 0x700000, so neither holds a name across a reflash. Only the EEPROM does.
- **`/data` on R1 is small** (64 MB) but has room.
- **gobi-agent runs as user `ecofleet` with `ProtectSystem=strict`.** It can read `/run` and `/sys`.

## Design

### Name resolution at boot

A new oneshot unit, `ecofleet-identity.service`, runs before `gobi-agent.service` and `gobi-ui.service` (`Before=`, `WantedBy=multi-user.target`). It resolves the name once and writes two files:

- `/run/ecofleet/unit-serial`: the name and a newline. Every reader uses this path.
- `/run/ecofleet/identity.json`:
  ```json
  {"name":"BENCH-R1","source":"eeprom","board_model":"EcoFleet EF-MX8MM Cortex Controller","board":"r1","soc_serial":"092FAA09DAC286A5"}
  ```
  - `source` is `eeprom`, `data` or `soc-serial`.
  - `board_model` is `/proc/device-tree/model`, trimmed.
  - `board` is the `ecofleet_board=` value from `/proc/cmdline`, or `devkit` when absent.

Resolution order, first valid name wins:
1. A valid identity record in the carrier EEPROM.
   - Find the EEPROM through a device-tree alias, e.g. `ecofleet-id-eeprom`, added to the R1 DTS the same way `ecofleet-rs485-uart` is. Never hard-code the bus number.
   - When the alias exists, wait a few seconds for its sysfs `eeprom` file to appear (driver bind) before giving up on it.
   - When the record is valid and `/data/identity/unit-name` differs, rewrite the `/data` copy to match. That writes `/data`, never the chip.
2. `/data/identity/unit-name`, if present and valid.
3. `BOARD-<soc serial>`. If the SoC serial is unreadable, use `BOARD-<wlan0 MAC without colons, uppercase>`.

Name rules: 1–24 characters, `A-Z 0-9 -`, starting with a letter. A stored value that breaks the rules is ignored with a log line and the next source is tried.

### Setting the name: `ecofleet-name`

A shell tool in `/usr/bin`:

- `ecofleet-name` / `ecofleet-name show`: prints name, source, board model, board and SoC serial (from `identity.json`).
- `ecofleet-name set NAME`: validates NAME, then:
  - If the board has the EEPROM: writes the record, then reads it back and compares.
    - Refuse when the `eeprom` file is not exactly 512 bytes, so an unconfirmed part is never written.
    - Also write `/data/identity/unit-name` as a backup copy (my call). The chip wins when both exist. The copy keeps the name when the board boots a slot without the R1 DTB, for example a main release before #99 is merged.
  - Otherwise: writes `/data/identity/unit-name`.
  - Then restarts `ecofleet-identity`, `gobi-agent` and `gobi-ui`.
- `ecofleet-name clear`: erases the stored name and restarts the same services, so the board falls back to its SoC-serial name.
  - It sets the EEPROM record to 0xFF and also removes the `/data` file.
- It prints a one-line warning that the new name is a new unit on the dashboard: history under the old name stays under the old name.

### EEPROM record format

My call: use the **upper half** (offset 0x100–0x1FF), leaving 0x000–0x0FF free for hardware data Robb may want later.

- At 0x100: magic `EFID` (4 bytes ASCII), version `0x01`, length N (1–24), N name bytes (ASCII), then CRC-32 (IEEE, little-endian) over version + length + name.
- The rest of the half stays 0xFF.
- Blank, bad magic or bad CRC = no name.

Write through the at24 sysfs `eeprom` file; the kernel handles pages.

### Readers

- **gobi-agent:** `UNIT_SERIAL_FILE` becomes `/run/ecofleet/unit-serial`. Drop the `TRUCK-XXX` refusal. The unit gets `Requires=`/`After=ecofleet-identity.service`.
- **gobi-agent shadow:** report a new `board` object from `identity.json`: `{"model": ..., "board": ..., "soc_serial": ..., "name_source": ...}`. Send it once per connection, like the other static fields. A missing or bad `identity.json` means no `board` object, never a crash.
- **gobi-ui:** `SERIAL_FILE` becomes `/run/ecofleet/unit-serial`; add `After=ecofleet-identity.service`.

### Keeping existing names across the update that introduces this (migration)

The new image ships no `/etc/ecofleet/unit-serial`. `scripts/post-install.sh`, running on the old system, does this:
- If `/data/identity/unit-name` does not exist, and the running system has `/etc/ecofleet/unit-serial` with a valid name **other than `TRUCK-001`**, copy that name to `/data/identity/unit-name`. This keeps BENCH-R1.
- **`TRUCK-001` is never carried over** (my call). Every image ever built says TRUCK-001, so carrying it over would lock the duplicate in on any old board that updates. Instead, the dev kit gets `/data/identity/unit-name` = TRUCK-001 written by hand, one SSH command, before it takes this update (see Rollout).
- If an EEPROM record exists, skip this; the chip wins anyway.

This runs only on update. Any other board still on an old image comes up as `BOARD-<soc serial>` after updating; name it with `ecofleet-name set`. A full reflash starts clean the same way.

### Image and CI

- Remove `files/unit-serial`, its `SRC_URI` entry, its install line and the `TRUCK-XXX` `bbfatal` from `gobi-agent_1.0.bb`.
- Add the identity service and `ecofleet-name` (agent recipe or a small new recipe; the builder decides).
- `provision-device.sh` stops writing `unit-serial`. Add a comment that names are set on the board with `ecofleet-name`.
- If the branch has `scripts/tests/test-agent-srcuri.sh` (it comes with the heater PR stack, not main), keep it passing.

### Where the code goes (my call)

- Everything except the device tree goes on a branch from main (`feat/board-identity`), as its own PR.
- The `ecofleet-id-eeprom` alias is one small commit on #99 (`feat/r1-board-support`), where the R1 DTS lives.
- The bench branch for the R1 merges both.

### Dashboard

- The unit page (`cloud/frontend/src/components/unit/OverviewTab.jsx`, next to the network rows) shows a "Board" row, e.g. `EF-MX8MM (r1) · 092FAA09DAC286A5 · name stored on the board`.
- Hide the row when the shadow has no `board` object (older agents).
- Add the field to `cloud/CONTRACT.md` and the mock (`api/mock.js`).
- The deploy (`vercel --prod`) is run by the user.

## Testing

- **Resolver and `ecofleet-name`:** shell tests with the sysfs, `/proc` and `/data` paths overridable by environment variables. Cover: EEPROM valid, blank, bad CRC, name too long; `/data` only; nothing (SoC-serial fallback); SoC serial missing (MAC fallback); `set`/`clear` on a fake EEPROM file, with read-back.
- **Agent:** unit test for parsing `identity.json` into the shadow `board` object, including missing or garbled files. Existing agent tests (`tests/run.sh`) stay green.
- **post-install migration:** test with fake paths.
- **Bench, R1:**
  - Install the image with swupdate (the migration writes BENCH-R1 to `/data`), run `ecofleet-name set BENCH-R1` (moves it to the chip), reboot, and check it is still BENCH-R1 with `source: eeprom`.
  - Then do a full reflash of the R1 if Robb agrees, and check it is still BENCH-R1.
- **Bench, dev kit:** update to the image; it must still be TRUCK-001 (`source: data`).
- **Bench, fresh board (any reflashed board without a name):** comes up as `BOARD-<serial>` and does not disturb the others.

## Rollout

1. Build into the bench branch for the R1 and verify there.
2. On the dev kit, write `/data/identity/unit-name` = TRUCK-001 by hand, then update it and check it is still TRUCK-001.
3. Ship in the next release with the dashboard row.
4. Until this lands, **do not push an update to BENCH-R1 from the dashboard**: it would come back as TRUCK-001.
5. Until #99 is merged, do not push a main release to the R1 at all. It would boot with the dev-kit DTB and lose RS-485. Its name would survive through the `/data` copy.

## Open question for Robb (does not block the R1 build)

Is R2's carrier EEPROM the same BR24G04 at 0x50/0x51, with write-protect not held on?
- R1 and R2 share one DTS, so the new alias, and the `set` write path, will be active on R2 too.
- A different or larger part (2-byte addressing) would put writes at the wrong offsets. The 512-byte size check in `set` blocks the obvious cases.
- Confirm before the first R2 board is named.

## Left to the builder

- Recipe placement (in the agent recipe or a new recipe).
- Exact service ordering details.
- How the CRC is computed in shell: busybox has no `crc32`. A tiny C helper or a `gzip`-trailer trick are both fine.
- Log wording.
- How the "Board" row looks, within the existing row style.

## Changes after the code review (2026-12-03)

A fresh whole-branch review before the first bench build led to these changes:

- **The `/data` copy lives in `/data/identity/unit-name`**, a root-owned directory, not `/data/ecofleet/` (owned by the sandboxed agent's user, which could otherwise plant a symlink that root writes through, or rename its own unit). Temp files are created `O_EXCL|O_NOFOLLOW`.
- **The copy is used only while `/data` is mounted** (checked in `/proc/mounts`). If `data.mount` failed, `/data` is a directory on the current slot: a copy there would be lost at the next update, and a stale one must not be read as the name. `ecofleet-name set` on a board with no EEPROM and no mounted `/data` refuses (exit 4); post-install does not carry a name then.
- **A `set` that reports failure changes nothing**: if the chip write or read-back fails, the previous `/data` copy is put back. (The `/data`-first order still protects against a power cut during the chip write.)
- **Every skipped source is logged** (`journalctl -u ecofleet-identity`): chip not bound, unreadable, blank or damaged record, invalid copy, unmounted `/data`.
- **The agent only `Wants=` the identity service**, which retries on failure (`Restart=on-failure`), so a failed resolve cannot leave the agent down until a reboot.
