/* Unit identity: the name a board connects to AWS under (gobi-apu-<name>).
 *
 * The name is stored on the board itself where it can be: a record in the
 * upper half of the carrier EEPROM (EF-MX8MM, BR24G04, 512 bytes), with a copy
 * on /data. A board without a stored name gets BOARD-<SoC serial>, so two
 * unnamed boards never share a name. See
 * docs/superpowers/specs/2026-12-03-board-identity-design.md.
 */
#ifndef IDENTITY_H
#define IDENTITY_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#define ID_NAME_MAX     24      /* characters, not counting the NUL           */
#define ID_REC_OFFSET   0x100   /* the record's half of the EEPROM            */
#define ID_REC_SIZE     256     /* bytes the record may use (0x100-0x1FF)     */
#define ID_EEPROM_SIZE  512     /* the only EEPROM size that is ever written  */

/* 1-24 characters of A-Z 0-9 '-', first one a letter. */
bool id_name_valid(const char *name);

/* Uppercase in place (ASCII). */
void id_name_upper(char *name);

/* Record: "EFID", version 1, length N, N name bytes, CRC-32 (bl_crc32,
 * little-endian) over version + length + name; the rest 0xFF.
 * `name` must be valid. */
void id_rec_encode(const char *name, uint8_t out[ID_REC_SIZE]);

/* 0: a valid record, name copied to `name`. -1: blank, bad magic, unknown
 * version, bad length, bad CRC, a name that breaks the rules, or a buffer
 * too small for either. */
int id_rec_decode(const uint8_t *buf, size_t len, char *name, size_t name_len);

/* ── Resolution (which name this board uses) ───────────────────────────── */

typedef struct {
    char alias_file[256];      /* <root>/proc/device-tree/aliases/ecofleet-id-eeprom */
    char i2c_devices_dir[256]; /* <root>/sys/bus/i2c/devices                          */
    char data_name_file[256];  /* <root>/data/identity/unit-name (root-owned dir)      */
    char mounts_file[256];     /* <root>/proc/mounts                                  */
    char data_mount[64];       /* "/data": the copy is used only while this is mounted */
    char soc_serial_file[256]; /* <root>/sys/devices/soc0/serial_number               */
    char mac_file[256];        /* <root>/sys/class/net/wlan0/address                  */
    char model_file[256];      /* <root>/proc/device-tree/model                       */
    char cmdline_file[256];    /* <root>/proc/cmdline                                 */
    char run_dir[256];         /* <root>/run/ecofleet                                 */
    int  eeprom_wait_ms;       /* how long to wait for the aliased EEPROM to bind     */
    FILE *log;                 /* skipped sources are reported here (NULL = quiet)    */
} id_paths_t;

typedef struct {
    char name[ID_NAME_MAX + 1];
    char source[12];           /* eeprom | data | soc-serial | mac | none */
    char board_model[96];      /* /proc/device-tree/model                 */
    char board[16];            /* ecofleet_board= from cmdline, or devkit */
    char soc_serial[40];       /* uppercase; empty when unreadable        */
} id_result_t;

/* Paths under `root` ("" = the real system); eeprom_wait_ms = 5000. */
void id_paths_init(id_paths_t *p, const char *root);

/* The sysfs data file of the EEPROM the DT alias ecofleet-id-eeprom points
 * at: the i2c device whose of_node resolves to a path ending in the alias.
 * No alias: -1 at once. Alias but no device yet: polls every 100 ms up to
 * eeprom_wait_ms. 0 + path in `out`, or -1. */
int id_find_eeprom(const id_paths_t *p, char *out, size_t n);

/* EEPROM record, else /data/identity/unit-name, else BOARD-<SoC serial>,
 * else BOARD-<wlan0 MAC>, else BOARD-UNKNOWN. The /data copy is read and
 * written only while data_mount is mounted. A valid EEPROM record also
 * refreshes the /data copy when it is missing or different (failure logged).
 * Each skipped source (unbound or unreadable chip, blank or damaged record,
 * invalid copy, unmounted /data) gets a line on p->log. Never writes the
 * EEPROM. Always fills `r`; returns 0. */
int id_resolve(const id_paths_t *p, id_result_t *r);

/* <run_dir>/unit-serial ("<name>\n") and <run_dir>/identity.json
 * {name, source, board_model, board, soc_serial}, each via temp + rename.
 * 0 ok, -1 error. */
int id_write_run(const id_paths_t *p, const id_result_t *r);

/* Store `name` (already uppercased by the caller). Checks first, changes
 * nothing on refusal: -1 invalid name, -2 the EEPROM is not 512 bytes,
 * -4 no EEPROM and /data not mounted. Then writes the /data copy (when
 * mounted), then the EEPROM record, and reads it back. -3 when the chip
 * write or verify fails (the previous /data copy is put back, so nothing
 * changed), or when a board without the chip cannot write /data. 0 ok. */
int id_set(const id_paths_t *p, const char *name);

/* Erase the stored name: the EEPROM record half to 0xFF (lower half kept)
 * and the /data copy (only while /data is mounted). 0 ok, -2 EEPROM not 512
 * bytes (chip untouched, /data copy still removed), -3 chip write or verify
 * failed. */
int id_clear(const id_paths_t *p);

#endif /* IDENTITY_H */
