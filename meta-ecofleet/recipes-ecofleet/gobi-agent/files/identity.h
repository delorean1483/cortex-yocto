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

#endif /* IDENTITY_H */
