/* Host test for identity.c: unit-name rules and the carrier-EEPROM record.
 *
 * The record lives at EEPROM offset 0x100: "EFID", version 1, length N,
 * N name bytes, CRC-32 (bl_crc32, little-endian) over version+length+name,
 * the rest 0xFF. A record that is blank, torn or unknown must read as "no
 * name", never as a wrong name.
 */
#include <stdio.h>
#include <string.h>
#include <stdint.h>
#include <stdbool.h>

#include "identity.h"
#include "bl_crc32.h"

static int fails;
#define CHECK(c) do{ if(!(c)){ printf("FAIL %s:%d %s\n",__FILE__,__LINE__,#c); fails++; } }while(0)

static void test_name_rules(void)
{
    CHECK(id_name_valid("BENCH-R1"));
    CHECK(id_name_valid("A"));
    CHECK(id_name_valid("ABCDEFGHIJKLMNOPQRSTUVWX"));   /* 24 */
    CHECK(!id_name_valid("ABCDEFGHIJKLMNOPQRSTUVWXY")); /* 25 */
    CHECK(!id_name_valid(""));
    CHECK(!id_name_valid(NULL));
    CHECK(!id_name_valid("1TRUCK"));
    CHECK(!id_name_valid("-TRUCK"));
    CHECK(!id_name_valid("bench-r1"));
    CHECK(!id_name_valid("BENCH R1"));
    CHECK(!id_name_valid("BENCH_R1"));
    CHECK(!id_name_valid("BENCH-R1\n"));

    char up[] = "bench-r1";
    id_name_upper(up);
    CHECK(strcmp(up, "BENCH-R1") == 0);
}

static void test_record(void)
{
    uint8_t rec[ID_REC_SIZE];
    char got[ID_NAME_MAX + 1];

    id_rec_encode("BENCH-R1", rec);
    CHECK(memcmp(rec, "EFID", 4) == 0 && rec[4] == 1 && rec[5] == 8);
    CHECK(memcmp(rec + 6, "BENCH-R1", 8) == 0);
    uint8_t crcin[10] = {1, 8, 'B','E','N','C','H','-','R','1'};
    uint32_t c = bl_crc32(crcin, 10);
    CHECK(rec[14] == (c & 0xff) && rec[15] == ((c >> 8) & 0xff) &&
          rec[16] == ((c >> 16) & 0xff) && rec[17] == (c >> 24));
    CHECK(rec[18] == 0xFF && rec[ID_REC_SIZE - 1] == 0xFF);
    CHECK(id_rec_decode(rec, sizeof rec, got, sizeof got) == 0 && strcmp(got, "BENCH-R1") == 0);

    /* longest name round-trips */
    id_rec_encode("ABCDEFGHIJKLMNOPQRSTUVWX", rec);
    CHECK(id_rec_decode(rec, sizeof rec, got, sizeof got) == 0 &&
          strcmp(got, "ABCDEFGHIJKLMNOPQRSTUVWX") == 0);
    id_rec_encode("BENCH-R1", rec);

    uint8_t blank[ID_REC_SIZE];
    memset(blank, 0xFF, sizeof blank);
    CHECK(id_rec_decode(blank, sizeof blank, got, sizeof got) == -1);

    uint8_t bad[ID_REC_SIZE];
    memcpy(bad, rec, sizeof bad); bad[7] ^= 1;      /* name byte flipped */
    CHECK(id_rec_decode(bad, sizeof bad, got, sizeof got) == -1);
    memcpy(bad, rec, sizeof bad); bad[15] ^= 1;     /* CRC byte flipped */
    CHECK(id_rec_decode(bad, sizeof bad, got, sizeof got) == -1);
    memcpy(bad, rec, sizeof bad); bad[0] = 'X';     /* bad magic */
    CHECK(id_rec_decode(bad, sizeof bad, got, sizeof got) == -1);
    memcpy(bad, rec, sizeof bad); bad[5] = 30;      /* length > 24 */
    CHECK(id_rec_decode(bad, sizeof bad, got, sizeof got) == -1);
    memcpy(bad, rec, sizeof bad); bad[5] = 0;       /* empty name */
    CHECK(id_rec_decode(bad, sizeof bad, got, sizeof got) == -1);
    memcpy(bad, rec, sizeof bad); bad[4] = 2;       /* unknown version */
    CHECK(id_rec_decode(bad, sizeof bad, got, sizeof got) == -1);
    CHECK(id_rec_decode(rec, 10, got, sizeof got) == -1);   /* truncated buffer */
    CHECK(id_rec_decode(rec, sizeof rec, got, 4) == -1);    /* name buffer too small */

    /* a record whose CRC is right but whose name breaks the rules */
    uint8_t lower[ID_REC_SIZE];
    memset(lower, 0xFF, sizeof lower);
    memcpy(lower, "EFID", 4); lower[4] = 1; lower[5] = 3; memcpy(lower + 6, "abc", 3);
    uint8_t lin[5] = {1, 3, 'a', 'b', 'c'};
    uint32_t lc = bl_crc32(lin, 5);
    lower[9] = lc & 0xff; lower[10] = (lc >> 8) & 0xff; lower[11] = (lc >> 16) & 0xff; lower[12] = lc >> 24;
    CHECK(id_rec_decode(lower, sizeof lower, got, sizeof got) == -1);
}

int main(void)
{
    test_name_rules();
    test_record();
    printf(fails ? "test_identity FAILED (%d)\n" : "test_identity ok\n", fails);
    return fails ? 1 : 0;
}
