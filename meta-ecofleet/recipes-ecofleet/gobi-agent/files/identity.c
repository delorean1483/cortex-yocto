/* Unit identity — see identity.h. */
#include "identity.h"
#include "bl_crc32.h"

#include <string.h>

#define REC_MAGIC    "EFID"
#define REC_VERSION  1
#define REC_HDR      6          /* magic(4) + version(1) + length(1) */
#define REC_CRC      4

bool id_name_valid(const char *name)
{
    if (!name)
        return false;
    size_t n = strlen(name);
    if (n < 1 || n > ID_NAME_MAX)
        return false;
    if (name[0] < 'A' || name[0] > 'Z')
        return false;
    for (size_t i = 0; i < n; i++) {
        char c = name[i];
        if (!((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-'))
            return false;
    }
    return true;
}

void id_name_upper(char *name)
{
    for (; name && *name; name++)
        if (*name >= 'a' && *name <= 'z')
            *name = (char)(*name - 'a' + 'A');
}

/* CRC over version + length + name: those bytes sit contiguously at [4..]. */
static uint32_t rec_crc(const uint8_t *rec, size_t n)
{
    return bl_crc32(rec + 4, (uint32_t)(2 + n));
}

void id_rec_encode(const char *name, uint8_t out[ID_REC_SIZE])
{
    size_t n = strlen(name);
    memset(out, 0xFF, ID_REC_SIZE);
    memcpy(out, REC_MAGIC, 4);
    out[4] = REC_VERSION;
    out[5] = (uint8_t)n;
    memcpy(out + REC_HDR, name, n);
    uint32_t c = rec_crc(out, n);
    for (int i = 0; i < 4; i++)
        out[REC_HDR + n + (size_t)i] = (uint8_t)(c >> (8 * i));
}

int id_rec_decode(const uint8_t *buf, size_t len, char *name, size_t name_len)
{
    if (!buf || !name || len < REC_HDR)
        return -1;
    if (memcmp(buf, REC_MAGIC, 4) != 0 || buf[4] != REC_VERSION)
        return -1;
    size_t n = buf[5];
    if (n < 1 || n > ID_NAME_MAX || len < REC_HDR + n + REC_CRC || name_len < n + 1)
        return -1;
    uint32_t want = rec_crc(buf, n);
    uint32_t got = 0;
    for (int i = 0; i < 4; i++)
        got |= (uint32_t)buf[REC_HDR + n + (size_t)i] << (8 * i);
    if (got != want)
        return -1;
    char tmp[ID_NAME_MAX + 1];
    memcpy(tmp, buf + REC_HDR, n);
    tmp[n] = '\0';
    if (!id_name_valid(tmp))
        return -1;
    memcpy(name, tmp, n + 1);
    return 0;
}
