# Board Identity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A board keeps its unit name through updates and reflashes (carrier EEPROM, with a `/data` copy). A board with no name comes up as `BOARD-<SoC serial>`, never TRUCK-001.

**Architecture:**
- A small C tool, `ecofleet-identity`, resolves the name once at boot (oneshot `ecofleet-identity.service`) and writes `/run/ecofleet/unit-serial` and `/run/ecofleet/identity.json`. gobi-agent and gobi-ui read the name from `/run`.
- `ecofleet-name` (shell) is the user-facing show/set/clear command.
- The agent reports a `board` object in the shadow, and the dashboard shows it as a "Board" row.

**Tech Stack:**
- C11 with cJSON (agent recipe, CMake), plus host tests in `gobi-agent/tests/run.sh`.
- POSIX sh.
- Yocto recipe and systemd.
- React + vitest (dashboard).

**Spec:** `docs/superpowers/specs/2026-12-03-board-identity-design.md`

Work in the worktree `/Users/sungkang/dev/cortex-yocto-board-identity`, branch `feat/board-identity` (from main). Task 7 alone is on `feat/r1-board-support` (#99).

## Global Constraints

- **Name rules:** 1–24 characters, `A-Z 0-9 -`, first character a letter. `ecofleet-name set` uppercases its argument before checking it.
- **Resolution order:**
  1. a valid EEPROM record;
  2. `/data/ecofleet/unit-name`;
  3. `BOARD-<SoC serial, uppercase>` from `/sys/devices/soc0/serial_number`;
  4. `BOARD-<wlan0 MAC, no colons, uppercase>`;
  5. `BOARD-UNKNOWN`.
- **`source` values:** `eeprom` | `data` | `soc-serial` | `mac` | `none`.
- **EEPROM:**
  - Found only through the DT alias `ecofleet-id-eeprom`; never hard-code the bus.
  - Write only when its sysfs `eeprom` file is exactly 512 bytes.
  - The record lives at offset 0x100: `"EFID"`, version `0x01`, length N, N name bytes, CRC-32 little-endian over version+length+name (`bl_crc32`). The rest of 0x100–0x1FF is 0xFF.
  - Never write to 0x000–0x0FF.
- **No EEPROM writes at boot.** Only `set` and `clear` write the chip.
- **Write order in `set`:** the `/data` copy first, then the EEPROM, then read the EEPROM back and compare. A torn chip write then still leaves the `/data` copy.
- **Run files:**
  - `/run/ecofleet/unit-serial`: name plus a newline.
  - `/run/ecofleet/identity.json`: `{"name","source","board_model","board","soc_serial"}`.
  - Both written atomically (temp file + rename).
- **`board`** is the `ecofleet_board=` value in `/proc/cmdline`, else `devkit`.
- **`board_model`** is `/proc/device-tree/model` with trailing NULs and whitespace trimmed.
- **TRUCK-001 is never carried over by post-install.**
- **Images ship no `/etc/ecofleet/unit-serial`.**

## Review Focus

1. **The EEPROM alias exists but the chip never binds** (driver late or missing). Resolution falls back to the `/data` copy after the 5 s wait, never to `BOARD-…` while a copy exists. → Task 2 test `alias_without_device_uses_data`.
2. **A corrupt chip record** (torn write, bad CRC) alongside a good `/data` copy. Use the `/data` copy, and do not overwrite the `/data` copy from the bad record. → Task 2 test `bad_crc_keeps_data_copy`.
3. **`/data` missing or unwritable at boot.** `resolve` still writes `/run` and returns a name, so the agent starts. → Task 2 test `data_dir_unwritable_still_resolves`.
4. **A name file or `identity.json` with CRLF, trailing spaces, or truncated or garbled JSON.** The agent trims the name; the `board` object is left out, with no crash. → Task 4 tests `board_info_garbled` and `board_info_missing`.
5. **`ecofleet-name set bench-r1`** (lowercase) and `set "BENCH R1"` (space). The first is stored as `BENCH-R1`; the second is refused with exit 2 and changes nothing. → Task 3 test `cli_set_lowercase_and_space`.

---

### Task 1: Name rules and EEPROM record codec

**Files:**
- Create: `meta-ecofleet/recipes-ecofleet/gobi-agent/files/identity.h`
- Create: `meta-ecofleet/recipes-ecofleet/gobi-agent/files/identity.c`
- Test: `meta-ecofleet/recipes-ecofleet/gobi-agent/tests/test_identity.c` (+ compile line in `tests/run.sh`)

**Interfaces:**
- Consumes: `uint32_t bl_crc32(const uint8_t *data, uint32_t len)` (`bl_crc32.h`).
- Produces:
  - `#define ID_NAME_MAX 24`
  - `#define ID_REC_OFFSET 0x100`
  - `#define ID_REC_SIZE 256`
  - `#define ID_EEPROM_SIZE 512`
  - `bool id_name_valid(const char *name);`
  - `void id_name_upper(char *name);`: uppercases in place.
  - `void id_rec_encode(const char *name, uint8_t out[ID_REC_SIZE]);`: name must be valid; fills the rest with 0xFF.
  - `int id_rec_decode(const uint8_t *buf, size_t len, char *name, size_t name_len);`: 0 = valid record copied to `name`; -1 = blank, bad magic or version, bad length, bad CRC, or a name that breaks the rules.

- [ ] **Step 1: Write the failing test** `tests/test_identity.c`. Use the CHECK/`fails` pattern of `tests/test_shadow_network.c`, end with `printf(fails ? "test_identity FAILED (%d)\n" : "test_identity ok\n", fails)`, and cover:

```c
CHECK(id_name_valid("BENCH-R1"));
CHECK(id_name_valid("A"));
CHECK(id_name_valid("ABCDEFGHIJKLMNOPQRSTUVWX"));   /* 24 */
CHECK(!id_name_valid("ABCDEFGHIJKLMNOPQRSTUVWXY")); /* 25 */
CHECK(!id_name_valid(""));
CHECK(!id_name_valid("1TRUCK"));
CHECK(!id_name_valid("bench-r1"));
CHECK(!id_name_valid("BENCH R1"));
CHECK(!id_name_valid("BENCH_R1"));
char up[] = "bench-r1"; id_name_upper(up); CHECK(strcmp(up, "BENCH-R1") == 0);

uint8_t rec[ID_REC_SIZE]; char got[ID_NAME_MAX + 1];
id_rec_encode("BENCH-R1", rec);
CHECK(memcmp(rec, "EFID", 4) == 0 && rec[4] == 1 && rec[5] == 8);
CHECK(memcmp(rec + 6, "BENCH-R1", 8) == 0);
uint8_t crcin[10] = {1, 8, 'B','E','N','C','H','-','R','1'};
uint32_t c = bl_crc32(crcin, 10);
CHECK(rec[14] == (c & 0xff) && rec[17] == (c >> 24));
CHECK(rec[18] == 0xFF && rec[ID_REC_SIZE - 1] == 0xFF);
CHECK(id_rec_decode(rec, sizeof rec, got, sizeof got) == 0 && strcmp(got, "BENCH-R1") == 0);

uint8_t blank[ID_REC_SIZE]; memset(blank, 0xFF, sizeof blank);
CHECK(id_rec_decode(blank, sizeof blank, got, sizeof got) == -1);
uint8_t bad[ID_REC_SIZE]; memcpy(bad, rec, sizeof bad); bad[7] ^= 1;   /* name byte flipped */
CHECK(id_rec_decode(bad, sizeof bad, got, sizeof got) == -1);
memcpy(bad, rec, sizeof bad); bad[5] = 30;                              /* length > 24 */
CHECK(id_rec_decode(bad, sizeof bad, got, sizeof got) == -1);
memcpy(bad, rec, sizeof bad); bad[4] = 2;                               /* unknown version */
CHECK(id_rec_decode(bad, sizeof bad, got, sizeof got) == -1);
CHECK(id_rec_decode(rec, 10, got, sizeof got) == -1);                   /* truncated buffer */
```

- [ ] **Step 2: Add to `tests/run.sh`.**

  ```
  cc -std=c11 -Wall -Wextra -Wpedantic -g -fsanitize=address,undefined -I"$files" "$here/test_identity.c" "$files/identity.c" "$files/bl_crc32.c" -o "$here/test_identity" && "$here/test_identity"
  ```

  Run `sh meta-ecofleet/recipes-ecofleet/gobi-agent/tests/run.sh`. Expected: compile error, because `identity.h` does not exist yet.

- [ ] **Step 3: Implement the five functions in `identity.c`.**

- [ ] **Step 4: Run `tests/run.sh`.** Expected: `test_identity ok`, and the script exits 0.

- [ ] **Step 5: Commit.**

  ```
  git add meta-ecofleet/recipes-ecofleet/gobi-agent/files/identity.[ch] meta-ecofleet/recipes-ecofleet/gobi-agent/tests/test_identity.c meta-ecofleet/recipes-ecofleet/gobi-agent/tests/run.sh
  git commit -m "identity: name rules and EEPROM record codec"
  ```

---

### Task 2: Resolver, run files, set and clear

**Files:**
- Modify: `files/identity.h`, `files/identity.c` (paths in this task are relative to `meta-ecofleet/recipes-ecofleet/gobi-agent/`)
- Test: `tests/test_identity_resolve.c` (+ `run.sh` line, linking `identity.c bl_crc32.c` and cJSON like `test_weather`)

**Interfaces:**
- Consumes: Task 1 functions.
- Produces:

```c
typedef struct {
    char alias_file[256];      /* <root>/proc/device-tree/aliases/ecofleet-id-eeprom */
    char i2c_devices_dir[256]; /* <root>/sys/bus/i2c/devices */
    char data_name_file[256];  /* <root>/data/ecofleet/unit-name */
    char soc_serial_file[256]; /* <root>/sys/devices/soc0/serial_number */
    char mac_file[256];        /* <root>/sys/class/net/wlan0/address */
    char model_file[256];      /* <root>/proc/device-tree/model */
    char cmdline_file[256];    /* <root>/proc/cmdline */
    char run_dir[256];         /* <root>/run/ecofleet */
    int  eeprom_wait_ms;       /* 5000 */
} id_paths_t;

typedef struct {
    char name[ID_NAME_MAX + 1];
    char source[12];           /* eeprom|data|soc-serial|mac|none */
    char board_model[96];
    char board[16];
    char soc_serial[40];
} id_result_t;

void id_paths_init(id_paths_t *p, const char *root);  /* root "" = real system */
int  id_find_eeprom(const id_paths_t *p, char *out, size_t n); /* 0 + sysfs eeprom path, -1 none */
int  id_resolve(const id_paths_t *p, id_result_t *r); /* always fills r; returns 0 */
int  id_write_run(const id_paths_t *p, const id_result_t *r); /* 0 ok, -1 error */
int  id_set(const id_paths_t *p, const char *name); /* 0 ok, -1 invalid name, -2 EEPROM not 512 B, -3 write or verify failed */
int  id_clear(const id_paths_t *p);                 /* 0 ok, -3 EEPROM write failed */
```

**How the tool finds the EEPROM:**
- `alias_file` holds a DT path (NUL-terminated), e.g. `/soc@0/bus@30800000/i2c@30a40000/eeprom@50`.
- The chip is the entry `<i2c_devices_dir>/<dev>` whose `of_node` symlink target ends with that DT path. Its data file is `<dev>/eeprom`.
- Poll every 100 ms up to `eeprom_wait_ms` when the alias exists but no device matches yet.
- No alias means no EEPROM, with no wait.

**What `id_resolve` does:**
- When the EEPROM record is valid and the `/data` file is missing or different, rewrite the `/data` file (mkdir its directory; ignore failure).
- Never write the EEPROM.

**Test fixture:**
- `tests/test_identity_resolve.c` builds a fake tree under `mkdtemp("/tmp/idtest.XXXXXX")`:
  - `proc/device-tree/aliases/ecofleet-id-eeprom` containing `"/soc/i2c/eeprom@50"` plus a NUL;
  - `sys/firmware/soc/i2c/eeprom@50/` as the of_node target;
  - `sys/bus/i2c/devices/2-0050/of_node`, a symlink to it;
  - `sys/bus/i2c/devices/2-0050/eeprom`, a 512-byte file of 0xFF;
  - `sys/devices/soc0/serial_number` containing `092faa09dac286a5\n`;
  - `proc/device-tree/model` containing `EcoFleet EF-MX8MM Cortex Controller\0`;
  - `proc/cmdline` containing `console=ttymxc0 root=/dev/mmcblk2p3 ecofleet_board=r1 quiet\n`.
- Each case resets the tree and sets `eeprom_wait_ms = 200`.

- [ ] **Step 1: Write the failing tests.** Each is a function, and `main` runs them all:

```c
/* fresh_board_uses_soc_serial: blank EEPROM, no /data file */
id_resolve(&p, &r);
CHECK(strcmp(r.name, "BOARD-092FAA09DAC286A5") == 0 && strcmp(r.source, "soc-serial") == 0);
CHECK(strcmp(r.board, "r1") == 0 && strcmp(r.board_model, "EcoFleet EF-MX8MM Cortex Controller") == 0);
CHECK(strcmp(r.soc_serial, "092FAA09DAC286A5") == 0);

/* set_writes_data_then_eeprom */
CHECK(id_set(&p, "BENCH-R1") == 0);
/* read 2-0050/eeprom: bytes 0x000-0x0FF still 0xFF; record at 0x100 decodes to BENCH-R1;
   data_name_file contains "BENCH-R1\n" */
id_resolve(&p, &r);
CHECK(strcmp(r.name, "BENCH-R1") == 0 && strcmp(r.source, "eeprom") == 0);

/* eeprom_wins_and_refreshes_data: EEPROM BENCH-R1, data file "OLD-NAME" */
id_resolve(&p, &r);
CHECK(strcmp(r.source, "eeprom") == 0);   /* and data_name_file now reads "BENCH-R1\n" */

/* bad_crc_keeps_data_copy: EEPROM record with one name byte flipped, data "BENCH-R1" */
id_resolve(&p, &r);
CHECK(strcmp(r.name, "BENCH-R1") == 0 && strcmp(r.source, "data") == 0);  /* data file unchanged */

/* alias_without_device_uses_data: remove 2-0050 dir, data "BENCH-R1" */
id_resolve(&p, &r);
CHECK(strcmp(r.source, "data") == 0);

/* no_alias_devkit: remove alias file, no cmdline ecofleet_board, data "TRUCK-001" */
id_resolve(&p, &r);
CHECK(strcmp(r.name, "TRUCK-001") == 0 && strcmp(r.source, "data") == 0 && strcmp(r.board, "devkit") == 0);

/* invalid_data_name_ignored: data "truck 1" */
id_resolve(&p, &r);
CHECK(strcmp(r.source, "soc-serial") == 0);

/* mac_fallback: no serial_number file, sys/class/net/wlan0/address "34:90:ea:c6:56:6c\n" */
id_resolve(&p, &r);
CHECK(strcmp(r.name, "BOARD-3490EAC6566C") == 0 && strcmp(r.source, "mac") == 0);

/* nothing_at_all */
id_resolve(&p, &r);
CHECK(strcmp(r.name, "BOARD-UNKNOWN") == 0 && strcmp(r.source, "none") == 0);

/* eeprom_wrong_size_refused: 2-0050/eeprom truncated to 4096 bytes */
CHECK(id_set(&p, "BENCH-R1") == -2);       /* chip file unchanged */

/* set_invalid_name */
CHECK(id_set(&p, "bench r1") == -1);

/* clear_erases_record_and_data */
id_set(&p, "BENCH-R1");
CHECK(id_clear(&p) == 0);
/* EEPROM 0x100-0x1FF all 0xFF, 0x000-0x0FF untouched, data file gone */
id_resolve(&p, &r);
CHECK(strcmp(r.source, "soc-serial") == 0);

/* write_run_files */
id_resolve(&p, &r);
CHECK(id_write_run(&p, &r) == 0);
/* run/ecofleet/unit-serial == "<name>\n"; identity.json parses with cJSON and has the
   five keys with r's values; no *.tmp files left in run/ecofleet */

/* data_dir_unwritable_still_resolves: data_name_file under a path that cannot be created
   (point it at "<root>/file-not-dir/unit-name" where file-not-dir is a regular file) */
id_resolve(&p, &r);
CHECK(r.name[0] != '\0');
CHECK(id_write_run(&p, &r) == 0);
```

- [ ] **Step 2: Add the compile and run line to `run.sh`, then run it.** Expected: compile error (undefined `id_resolve`).

- [ ] **Step 3: Implement the six functions in `identity.c`** to the interface and rules above. Use `pwrite`/`pread` at `ID_REC_OFFSET` on the sysfs file.

- [ ] **Step 4: Run `tests/run.sh`.** Expected: `test_identity_resolve ok`, and all earlier tests still pass.

- [ ] **Step 5: Commit** with the message `identity: resolve, set and clear the unit name`.

---

### Task 3: `ecofleet-identity` tool, `ecofleet-name`, boot service, image changes

**Files:**
- Create: `files/ecofleet-identity.c` (CLI `main`)
- Create: `files/ecofleet-name` (sh)
- Create: `files/ecofleet-identity.service`
- Modify: `files/CMakeLists.txt`: new `add_executable(ecofleet-identity ecofleet-identity.c identity.c bl_crc32.c)`, linking cJSON, with the same compile options as `weather-fetch`; add it to `install(TARGETS …)`.
- Modify: `gobi-agent_1.0.bb`:
  - add the three files to `SRC_URI`;
  - remove `file://unit-serial`, its install line and the `TRUCK-XXX` `bbfatal` block;
  - install `ecofleet-name` to `${bindir}` 0755 and the service to `${systemd_system_unitdir}`;
  - add `ecofleet-identity.service` to `SYSTEMD_SERVICE:${PN}` and `FILES`.
- Delete: `files/unit-serial`.
- Modify: `scripts/provision-device.sh`: stop writing `unit-serial` (step 4 and its echo); add a comment that names are set on the board with `ecofleet-name set`.
- Test: `tests/test_identity_cli.sh` (+ a `run.sh` line that builds `ecofleet-identity` for the host and runs the script).

**Interfaces:**
- Consumes: Task 2 API.
- Produces:
  - `ecofleet-identity resolve|set NAME|clear|show`. The environment variable `ECOFLEET_ID_ROOT` is passed to `id_paths_init` as the root (default `""`).
  - Exit codes: 0 ok; 2 invalid name; 3 EEPROM size refused; 4 write or verify failed; 1 usage.
  - `resolve` writes the run files and prints `identity: <name> (<source>)`.
  - `set` uppercases NAME first.
  - `show` prints `name`, `source`, `board_model`, `board` and `soc_serial`, one `key: value` per line, read from `<run_dir>/identity.json`; if that file is missing, it resolves without writing.
- `ecofleet-name [show] | set NAME | clear`:
  - It calls `ecofleet-identity`.
  - After a successful `set` or `clear`, it runs `systemctl restart ecofleet-identity.service`, then `systemctl restart gobi-agent.service gobi-ui.service`.
  - After `set`, it prints: `Note: a new name is a new unit on the dashboard; history under the old name stays there.`
- `ecofleet-identity.service`:
  - `[Unit] After=local-fs.target data.mount`, `Before=gobi-agent.service gobi-ui.service`
  - `[Service] Type=oneshot`, `RemainAfterExit=yes`, `ExecStart=/usr/sbin/ecofleet-identity resolve`
  - `[Install] WantedBy=multi-user.target`

- [ ] **Step 1: Write `tests/test_identity_cli.sh`.** It runs the host binary with `ECOFLEET_ID_ROOT` pointing at a fake tree, laid out like Task 2's fixture, and checks:
  - `set bench-r1` exits 0, and `show` prints `name: BENCH-R1` and `source: eeprom`;
  - `set "BENCH R1"` exits 2, and the chip file is byte-identical before and after (`cmp`);
  - `resolve` creates `run/ecofleet/unit-serial` containing `BENCH-R1`;
  - `clear` exits 0, and the next `resolve` prints `(soc-serial)`;
  - a missing argument to `set` exits 1.

  The script prints `test_identity_cli ok`, or `FAIL <case>` and exits 1.

- [ ] **Step 2: Add the host build and the script to `run.sh` and run it.**

  ```
  cc -std=c11 … -I"$files" -I"$cjson/include" "$files/ecofleet-identity.c" "$files/identity.c" "$files/bl_crc32.c" -L"$cjson/lib" -lcjson -o "$here/ecofleet-identity"
  sh "$here/test_identity_cli.sh" "$here/ecofleet-identity"
  ```

  Expected: compile failure.

- [ ] **Step 3: Implement `ecofleet-identity.c`, `ecofleet-name` and the service; make the CMake, recipe and provision-script changes; delete `files/unit-serial`.**

- [ ] **Step 4: Run `tests/run.sh`.** Expected: `test_identity_cli ok` plus all earlier tests.

  Also run `sh scripts/tests/test-agent-srcuri.sh` if the file exists on this branch. Expected: PASS, every built source in `SRC_URI`.

- [ ] **Step 5: Commit** with the message `identity: ecofleet-identity tool, ecofleet-name, boot service; images carry no unit name`.

---

### Task 4: Readers: agent and panel take the name from /run; shadow `board` object

**Files:**
- Create: `files/board_info.h`, `files/board_info.c`
- Modify:
  - `files/config.h`: `UNIT_SERIAL_FILE "/run/ecofleet/unit-serial"`; add `IDENTITY_JSON_FILE "/run/ecofleet/identity.json"`.
  - `files/main.c`, around line 180: drop the `TRUCK-XXX` refusal and trim trailing whitespace as well as CR/LF. Load `board_info` once after `read_unit_serial`, and copy it into `srep.board` at both places that call `net_info_read(&srep.network)` (~1502, ~1595).
  - `files/shadow.h`: add `board_info_t board;` to `shadow_reported_t`.
  - `files/shadow.c`: publish `reported.board` when `board.valid`.
  - `files/gobi-agent.service`: add `ecofleet-identity.service` to `After=` and add `Requires=ecofleet-identity.service`.
  - `files/CMakeLists.txt`: add `board_info.c` to `gobi-agent`.
  - Recipe `SRC_URI`: add `board_info.[ch]`.
  - `meta-ecofleet/recipes-ecofleet/gobi-ui/files/DeviceInfoModel.cpp`: `SERIAL_FILE = "/run/ecofleet/unit-serial"`.
  - `meta-ecofleet/recipes-ecofleet/gobi-ui/files/gobi-ui.service`: `After=weston.service ecofleet-identity.service`, plus `Wants=ecofleet-identity.service`.
- Test: `tests/test_board_info.c`, `tests/test_shadow_board.c` (the latter modelled on `test_shadow_network.c`, same compile flags).

**Interfaces:**
- Consumes: the identity.json keys from Global Constraints.
- Produces:

```c
typedef struct { bool valid; char model[96]; char board[16]; char soc_serial[40]; char name_source[12]; } board_info_t;
int board_info_load(const char *json_path, board_info_t *out); /* 0 ok; -1 → out zeroed, valid=false */
```

- Shadow JSON: `"board": {"model": "...", "board": "r1", "soc_serial": "...", "name_source": "eeprom"}`. It is omitted when `!valid`.

- [ ] **Step 1: Write the failing tests.**

```c
/* test_board_info.c */
/* board_info_ok */
write_file(p, "{\"name\":\"BENCH-R1\",\"source\":\"eeprom\",\"board_model\":\"EcoFleet EF-MX8MM Cortex Controller\",\"board\":\"r1\",\"soc_serial\":\"092FAA09DAC286A5\"}");
CHECK(board_info_load(p, &b) == 0 && b.valid);
CHECK(strcmp(b.model, "EcoFleet EF-MX8MM Cortex Controller") == 0 && strcmp(b.board, "r1") == 0);
CHECK(strcmp(b.soc_serial, "092FAA09DAC286A5") == 0 && strcmp(b.name_source, "eeprom") == 0);
/* board_info_missing */
CHECK(board_info_load("/nonexistent/identity.json", &b) == -1 && !b.valid);
/* board_info_garbled */
write_file(p, "{\"name\":\"BENCH-R1\",\"sour");
CHECK(board_info_load(p, &b) == -1 && !b.valid);
/* overlong model is truncated, not overflowed */
/* (model of 200 'A's → strlen(b.model) == 95, valid) */

/* test_shadow_board.c */
shadow_init("TEST-001", "1.2.88", NULL, NULL);
memset(&r, 0, sizeof r);
r.board.valid = true; strcpy(r.board.model, "M"); strcpy(r.board.board, "r1");
strcpy(r.board.soc_serial, "S"); strcpy(r.board.name_source, "data");
shadow_publish_reported((struct mosquitto *)0x1, &r);
/* reported.board.{model,board,soc_serial,name_source} == M, r1, S, data */
memset(&r, 0, sizeof r);   /* board.valid false */
shadow_publish_reported((struct mosquitto *)0x1, &r);
/* reported has no "board" key */
```

- [ ] **Step 2: Add both to `run.sh` and run it.** Expected: compile errors.

- [ ] **Step 3: Implement `board_info.c`, the `shadow.c` publish block (next to the `network` block, ~line 565), and the `main.c`, `config.h`, service, CMake, recipe and gobi-ui changes.**

- [ ] **Step 4: Run `tests/run.sh`.** Expected: `test_board_info ok`, `test_shadow_board ok`, and every existing shadow test still ok.

- [ ] **Step 5: Commit** with the message `agent + panel: read the name from /run; report the board in the shadow`.

---

### Task 5: Keep existing names across the update (post-install)

**Files:**
- Modify: `scripts/post-install.sh`: the migration block, placed after the slot switch and the time-zone carry.
- Test: `scripts/tests/test-ab-slot-scripts.sh` (new cases).

**Interfaces:**
- Environment overrides for tests:
  - `ECOFLEET_DATA_DIR` (default `/data/ecofleet`);
  - `ECOFLEET_ETC_SERIAL` (default `/etc/ecofleet/unit-serial`).
- Behaviour, only in `postinst`:
  - If `$ECOFLEET_DATA_DIR/unit-name` is absent and `$ECOFLEET_ETC_SERIAL` is readable, read its first line without CR/LF.
  - If that name matches `^[A-Z][A-Z0-9-]{0,23}$` and is not `TRUCK-001`, `mkdir -p` the directory and write `<name>\n`.
  - Then print `post-install: carrying unit name '<name>' to /data`.
  - Never fail the install because of this block.

- [ ] **Step 1: Add failing cases to `test-ab-slot-scripts.sh`**, using temp dirs for both overrides and replaying `preinst` then `postinst` as the existing cases do:
  - `BENCH-R1` in etc, no data file → data file = `BENCH-R1`.
  - `TRUCK-001` in etc → no data file.
  - Data file already `OTHER` and etc `BENCH-R1` → data file stays `OTHER`.
  - etc `bad name` → no data file.
  - etc file missing → no data file, exit 0.
  - In the `preinst` phase alone → no data file.

- [ ] **Step 2: Run `sh scripts/tests/test-ab-slot-scripts.sh`.** Expected: the new cases FAIL and the old ones pass.

- [ ] **Step 3: Implement the block in `post-install.sh`.**

- [ ] **Step 4: Run the script again.** Expected: all cases pass. Also run `sh scripts/tests/test-boot-script.sh` and `sh scripts/tests/test-hwrevision.sh`; both still pass.

- [ ] **Step 5: Commit** with the message `post-install: carry a unit name to /data (never TRUCK-001)`.

---

### Task 6: Dashboard "Board" row

**Files:**
- Modify: `cloud/frontend/src/api/contract.js`: add `boardView`.
- Modify: `cloud/frontend/src/components/unit/OverviewTab.jsx`: a Board row after "System image" (~line 166).
- Modify: `cloud/frontend/src/api/mock.js`: add `board` to the mock shadow next to `network` (~line 154).
- Modify: `cloud/CONTRACT.md`: document `reported.board` after the `reported.network` paragraph.
- Test: `cloud/frontend/src/api/contract.test.js`, `cloud/frontend/src/components/unit/OverviewTab.test.jsx`.

**Interfaces:**
- `export function boardView(board)`: returns `null` when `board` has neither `model` nor `soc_serial`; otherwise a string. The rules:
  - Model: drop a leading `EcoFleet ` and a trailing ` Cortex Controller`.
  - Add ` (${board})` when `board` is set.
  - Add ` · ${soc_serial}` when set.
  - Add ` · ${label}`, with labels `{eeprom: 'name stored on the board', data: 'name stored on /data', 'soc-serial': 'no name set', mac: 'no name set', none: 'no name set'}`; omit the label when the source is unknown.
- No firmware-version gate: board facts do not go stale on a rollback.
- Row: `<Row label="Board" sm>{boardText}</Row>`, rendered only when `boardView` returns non-null.

- [ ] **Step 1: Write the failing tests.**

```js
// contract.test.js
expect(boardView({ model: 'EcoFleet EF-MX8MM Cortex Controller', board: 'r1', soc_serial: '092FAA09DAC286A5', name_source: 'eeprom' }))
  .toBe('EF-MX8MM (r1) · 092FAA09DAC286A5 · name stored on the board')
expect(boardView({ model: 'Variscite DART-MX8M-MINI on DT8MCustomBoard 2.x and above', board: 'devkit', soc_serial: '27163209DABC09FF', name_source: 'data' }))
  .toBe('Variscite DART-MX8M-MINI on DT8MCustomBoard 2.x and above (devkit) · 27163209DABC09FF · name stored on /data')
expect(boardView({ soc_serial: 'X', name_source: 'soc-serial' })).toBe('X · no name set')
expect(boardView(undefined)).toBeNull()
expect(boardView({})).toBeNull()
// OverviewTab.test.jsx: with shadow.reported.board set → getByText('Board') and the boardView text;
// without board → queryByText('Board') is null
```

- [ ] **Step 2: Run `cd cloud/frontend && npx vitest run src/api/contract.test.js src/components/unit/OverviewTab.test.jsx`.** Expected: FAIL (`boardView` not exported).

- [ ] **Step 3: Implement `boardView`, the row, the mock field and the `CONTRACT.md` paragraph.**

- [ ] **Step 4: Run `npx vitest run` (the whole frontend suite).** Expected: all pass.

  If vitest hangs at 0% CPU, run `npm ci` first (iCloud evicts `node_modules`). This worktree is outside iCloud, so it should not happen.

- [ ] **Step 5: Commit** with the message `dashboard: show the unit's board, serial and where its name lives`.

---

### Task 7: DT alias on #99 (separate branch)

**Files:**
- Modify, on `feat/r1-board-support` (own worktree from `origin/feat/r1-board-support`): `meta-ecofleet/recipes-kernel/linux/files/imx8mm-ecofleet-ef-mx8mm.dts`. Label the node `carrier_eeprom: eeprom@50`, and add `ecofleet-id-eeprom = &carrier_eeprom;` to `aliases`, with a comment like the RS-485 one ("marker for ecofleet-identity; must not end in a digit").
- Test: the DTS compiles in CI (no host test). Also run `sh scripts/tests/test-boot-script.sh` on that branch, which must still pass.

- [ ] **Step 1: Make the two-line DTS change.**

- [ ] **Step 2: Run `dtc -I dts -O dtb -o /dev/null`** on the file after `cpp` include expansion, if `dtc` and the kernel includes are at hand. Otherwise rely on the CI build in Task 8.

- [ ] **Step 3: Commit** with the message `R1 DTS: ecofleet-id-eeprom alias for the unit-name EEPROM`, and push to `origin feat/r1-board-support`. The branch is draft PR #99.

---

### Task 8: Bench build and hardware check

**Files:** none new. Push `feat/board-identity` and open a draft PR against main, its description ending with the Claude Code line.

- [ ] **Step 1: Prepare the bench branch.** Merge `origin/feat/board-identity` and `origin/feat/r1-board-support` into the bench branch `bench/bench-r1-2026-12-03` (worktree `../cortex-yocto-bench-r1`). Run the agent tests (`tests/run.sh`, exit 0) and push.

- [ ] **Step 2: Build.** Run `gh workflow run build.yml -R delorean1483/cortex-yocto --ref bench/bench-r1-2026-12-03`, then download the `ecofleet-bench-image` artifact to `~/Downloads/bench-r1-<sha>/`. Expected: the run succeeds and the `.swu` is about 190 MB.

- [ ] **Step 3: Install on the R1** (192.168.0.42; its address may change after a reboot, so find it by MAC `34:90:ea:c6:56:6c`).
  1. `scp` the `.swu` to `/tmp`.
  2. Run `swupdate -c -i …`, then `swupdate -i … -f /etc/swupdate/ecofleet.cfg`. Expected in the log: `post-install: carrying unit name 'BENCH-R1' to /data`.
  3. Run `/usr/sbin/gobi-cold-reboot`.

- [ ] **Step 4: Verify on the R1.**
  - `ecofleet-name` prints `name: BENCH-R1` and `source: data`.
  - The gobi-agent journal shows `Unit: BENCH-R1`, MQTT connected, `APU link up`.
  - `fw_printenv upgrade_available` is 0.

- [ ] **Step 5: Move the name into the chip.**
  - `ecofleet-name set BENCH-R1`, then `ecofleet-name` prints `source: eeprom`.
  - `od -A x -t x1 -j 256 -N 32 /sys/bus/i2c/devices/2-0050/eeprom` starts `45 46 49 44 01 08 42 45 4e 43 48 2d 52 31`.
  - `od -N 256` of the same file is all `ff`.
  - Cold reboot, then still `source: eeprom`.

- [ ] **Step 6: Check the fallback.**
  - Back up `/data/ecofleet/unit-name`, run `ecofleet-identity resolve`, and check that `source` is still `eeprom` and that the file was not changed.
  - Then restore anything changed. No reflash; a full reflash test needs Robb.

- [ ] **Step 7: Update the dev kit** (192.168.0.205 or as found).
  1. `printf 'TRUCK-001\n' > /data/ecofleet/unit-name`.
  2. Install the same `.swu` and cold reboot.
  3. Check that `ecofleet-name` prints `name: TRUCK-001`, `source: data`, `board: devkit`, and that the agent connects as `gobi-apu-TRUCK-001`.

- [ ] **Step 8: Check the cloud.**
  - The AWS console shadows of `gobi-apu-BENCH-R1` and `gobi-apu-TRUCK-001` both have `reported.board` with the right `soc_serial` (092FAA09DAC286A5 and 27163209DABC09FF).
  - Neither journal shows `MQTT disconnected` in 10 minutes.

- [ ] **Step 9: Report.** Record the results in the memory note `project-r1-garage-rs485-2026-12-03.md`. The dashboard deploy (`vercel --prod`) is left to the user.
