/* board_info — see board_info.h. */
#include "board_info.h"

#include <stdio.h>
#include <string.h>
#include <cjson/cJSON.h>

static void copy_key(const cJSON *obj, const char *key, char *dst, size_t len)
{
    const char *v = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(obj, key));
    snprintf(dst, len, "%s", v ? v : "");
}

int board_info_load(const char *json_path, board_info_t *out)
{
    memset(out, 0, sizeof *out);
    FILE *f = fopen(json_path, "rb");
    if (!f)
        return -1;
    char buf[2048];
    size_t n = fread(buf, 1, sizeof buf - 1, f);
    fclose(f);
    buf[n] = '\0';

    cJSON *j = cJSON_Parse(buf);
    if (!cJSON_IsObject(j)) {
        cJSON_Delete(j);
        return -1;
    }
    copy_key(j, "board_model", out->model, sizeof out->model);
    copy_key(j, "board", out->board, sizeof out->board);
    copy_key(j, "soc_serial", out->soc_serial, sizeof out->soc_serial);
    copy_key(j, "source", out->name_source, sizeof out->name_source);
    cJSON_Delete(j);
    out->valid = true;
    return 0;
}
