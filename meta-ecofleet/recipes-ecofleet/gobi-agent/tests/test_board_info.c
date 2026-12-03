/* Host test for board_info.c: the agent's read of /run/ecofleet/identity.json
 * (written at boot by ecofleet-identity) for reported.board in the shadow.
 * A missing or garbled file means "no board info", never a crash or a
 * half-filled struct.
 */
#define _POSIX_C_SOURCE 200809L
#include <stdio.h>
#include <string.h>
#include <stdbool.h>
#include <unistd.h>

#include "board_info.h"

static int fails;
#define CHECK(c) do{ if(!(c)){ printf("FAIL %s:%d %s\n",__FILE__,__LINE__,#c); fails++; } }while(0)

static void write_file(const char *path, const char *text)
{
    FILE *f = fopen(path, "w");
    if (!f) { printf("cannot write %s\n", path); fails++; return; }
    fputs(text, f);
    fclose(f);
}

int main(void)
{
    const char *p = "/tmp/test_board_info_identity.json";
    board_info_t b;

    /* board_info_ok */
    write_file(p, "{\"name\":\"BENCH-R1\",\"source\":\"eeprom\",\"board_model\":\"EcoFleet EF-MX8MM Cortex Controller\",\"board\":\"r1\",\"soc_serial\":\"092FAA09DAC286A5\"}");
    CHECK(board_info_load(p, &b) == 0 && b.valid);
    CHECK(strcmp(b.model, "EcoFleet EF-MX8MM Cortex Controller") == 0 && strcmp(b.board, "r1") == 0);
    CHECK(strcmp(b.soc_serial, "092FAA09DAC286A5") == 0 && strcmp(b.name_source, "eeprom") == 0);

    /* board_info_missing */
    memset(&b, 0x55, sizeof b);
    CHECK(board_info_load("/nonexistent/identity.json", &b) == -1 && !b.valid);
    CHECK(b.model[0] == '\0' && b.board[0] == '\0');

    /* board_info_garbled */
    write_file(p, "{\"name\":\"BENCH-R1\",\"sour");
    memset(&b, 0x55, sizeof b);
    CHECK(board_info_load(p, &b) == -1 && !b.valid);
    CHECK(b.soc_serial[0] == '\0' && b.name_source[0] == '\0');

    /* not an object */
    write_file(p, "[1,2,3]");
    CHECK(board_info_load(p, &b) == -1 && !b.valid);

    /* a missing key reads as empty, the rest still loads */
    write_file(p, "{\"source\":\"soc-serial\",\"board\":\"devkit\"}");
    CHECK(board_info_load(p, &b) == 0 && b.valid);
    CHECK(b.model[0] == '\0' && strcmp(b.board, "devkit") == 0 && strcmp(b.name_source, "soc-serial") == 0);

    /* overlong model is truncated, not overflowed */
    char big[300];
    char model[201];
    memset(model, 'A', 200); model[200] = '\0';
    snprintf(big, sizeof big, "{\"board_model\":\"%s\",\"board\":\"r1-with-a-very-long-name\"}", model);
    write_file(p, big);
    CHECK(board_info_load(p, &b) == 0 && b.valid);
    CHECK(strlen(b.model) == sizeof b.model - 1);
    CHECK(strlen(b.board) == sizeof b.board - 1);

    unlink(p);
    printf(fails ? "test_board_info FAILED (%d)\n" : "test_board_info ok\n", fails);
    return fails ? 1 : 0;
}
