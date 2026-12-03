/* ecofleet-identity — work out, show and store this board's unit name.
 *
 *   ecofleet-identity resolve     boot (ecofleet-identity.service): write
 *                                 /run/ecofleet/unit-serial + identity.json
 *   ecofleet-identity show        name, where it came from, board, serial
 *   ecofleet-identity set NAME    store NAME on the board (chip + /data/identity copy)
 *   ecofleet-identity clear       erase the stored name
 *
 * Exit codes: 0 ok, 1 usage, 2 invalid name, 3 EEPROM size refused,
 * 4 write or verify failed. People use it through `ecofleet-name`, which
 * restarts the services afterwards. ECOFLEET_ID_ROOT prefixes every path
 * (host tests). See identity.h.
 */
#define _POSIX_C_SOURCE 200809L
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <cjson/cJSON.h>

#include "identity.h"

static int usage(void)
{
    fprintf(stderr,
            "usage: ecofleet-identity resolve | show | set NAME | clear\n"
            "  NAME: 1-%d characters, A-Z 0-9 and '-', starting with a letter\n",
            ID_NAME_MAX);
    return 1;
}

static void print_result(const id_result_t *r)
{
    printf("name: %s\nsource: %s\nboard_model: %s\nboard: %s\nsoc_serial: %s\n",
           r->name, r->source, r->board_model, r->board, r->soc_serial);
}

/* The identity the running services use, from <run_dir>/identity.json.
 * 0 ok, -1 missing or unreadable. */
static int load_run(const id_paths_t *p, id_result_t *r)
{
    char path[512];
    snprintf(path, sizeof path, "%s/identity.json", p->run_dir);
    FILE *f = fopen(path, "rb");
    if (!f) return -1;
    char buf[2048];
    size_t n = fread(buf, 1, sizeof buf - 1, f);
    fclose(f);
    buf[n] = '\0';
    cJSON *j = cJSON_Parse(buf);
    if (!j) return -1;
    memset(r, 0, sizeof *r);
    struct { const char *key; char *dst; size_t len; } f2[] = {
        { "name", r->name, sizeof r->name },
        { "source", r->source, sizeof r->source },
        { "board_model", r->board_model, sizeof r->board_model },
        { "board", r->board, sizeof r->board },
        { "soc_serial", r->soc_serial, sizeof r->soc_serial },
    };
    for (size_t i = 0; i < sizeof f2 / sizeof f2[0]; i++) {
        const char *v = cJSON_GetStringValue(cJSON_GetObjectItem(j, f2[i].key));
        snprintf(f2[i].dst, f2[i].len, "%s", v ? v : "");
    }
    cJSON_Delete(j);
    return r->name[0] ? 0 : -1;
}

int main(int argc, char **argv)
{
    if (argc < 2) return usage();
    const char *root = getenv("ECOFLEET_ID_ROOT");
    id_paths_t p;
    id_paths_init(&p, root ? root : "");
    id_result_t r;
    const char *cmd = argv[1];

    if (strcmp(cmd, "resolve") == 0 && argc == 2) {
        id_resolve(&p, &r);
        if (id_write_run(&p, &r) != 0) {
            fprintf(stderr, "ecofleet-identity: cannot write %s\n", p.run_dir);
            return 4;
        }
        printf("identity: %s (%s)\n", r.name, r.source);
        return 0;
    }

    if (strcmp(cmd, "show") == 0 && argc == 2) {
        if (load_run(&p, &r) != 0)
            id_resolve(&p, &r);
        print_result(&r);
        return 0;
    }

    if (strcmp(cmd, "set") == 0 && argc == 3) {
        char name[64];
        snprintf(name, sizeof name, "%s", argv[2]);
        id_name_upper(name);
        switch (id_set(&p, name)) {
        case 0:
            printf("stored name %s\n", name);
            return 0;
        case -1:
            fprintf(stderr, "ecofleet-identity: '%s' is not a valid name\n", argv[2]);
            usage();
            return 2;
        case -2:
            fprintf(stderr, "ecofleet-identity: the board's EEPROM is not the expected 512-byte part; not writing it\n");
            return 3;
        case -4:
            fprintf(stderr, "ecofleet-identity: this board has no EEPROM and /data is not mounted; name not stored\n");
            return 4;
        default:
            fprintf(stderr, "ecofleet-identity: writing or verifying the name failed; nothing changed\n");
            return 4;
        }
    }

    if (strcmp(cmd, "clear") == 0 && argc == 2) {
        switch (id_clear(&p)) {
        case 0:
            printf("stored name erased\n");
            return 0;
        case -2:
            fprintf(stderr, "ecofleet-identity: the board's EEPROM is not the expected 512-byte part; chip left alone\n");
            return 3;
        default:
            fprintf(stderr, "ecofleet-identity: erasing the name failed\n");
            return 4;
        }
    }

    return usage();
}
