/* Which board this is, for reported.board in the shadow: read once at start
 * from /run/ecofleet/identity.json, which ecofleet-identity.service writes at
 * boot (see identity.h).
 */
#ifndef BOARD_INFO_H
#define BOARD_INFO_H

#include <stdbool.h>

typedef struct {
    bool valid;            /* identity.json was read                      */
    char model[96];        /* /proc/device-tree/model                     */
    char board[16];        /* "r1", "r2", ... or "devkit"                 */
    char soc_serial[40];   /* i.MX unique ID, uppercase                   */
    char name_source[12];  /* eeprom | data | soc-serial | mac | none     */
} board_info_t;

/* 0 ok (missing keys read as ""); -1 missing, unreadable or not a JSON
 * object, with `out` zeroed (valid = false). Long values are truncated. */
int board_info_load(const char *json_path, board_info_t *out);

#endif /* BOARD_INFO_H */
