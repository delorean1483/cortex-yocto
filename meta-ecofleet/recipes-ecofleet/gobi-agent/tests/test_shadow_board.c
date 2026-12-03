/* Host test for reported.board in shadow.c: which board this is (model,
 * board revision from the boot args, SoC serial) and where its unit name came
 * from, so the dashboard can tell boards apart. Sent only when the agent read
 * identity.json; otherwise the key is left out (never sent empty).
 *
 * shadow.c is compiled in (via #include); tests/mqstub/ stands in for
 * libmosquitto and the publish stub captures the payload.
 */
#define _POSIX_C_SOURCE 200809L
#include <stdio.h>
#include <string.h>
#include <stdbool.h>
#include <cjson/cJSON.h>

#include "shadow.h"
#include "shadow.c"

static char last_payload[4096];
int mosquitto_publish(struct mosquitto *m, int *mid, const char *topic,
                      int payloadlen, const void *payload, int qos, bool retain) {
    (void)m; (void)mid; (void)topic; (void)qos; (void)retain;
    if (payloadlen > 0 && (size_t)payloadlen < sizeof(last_payload)) {
        memcpy(last_payload, payload, (size_t)payloadlen);
        last_payload[payloadlen] = '\0';
    }
    return MOSQ_ERR_SUCCESS;
}
int mosquitto_subscribe(struct mosquitto *m, int *mid, const char *sub, int qos) {
    (void)m; (void)mid; (void)sub; (void)qos; return MOSQ_ERR_SUCCESS;
}

static int fails;
#define CHECK(c) do{ if(!(c)){ printf("FAIL %s:%d %s\n",__FILE__,__LINE__,#c); fails++; } }while(0)

static const char *str(cJSON *obj, const char *key) {
    const char *v = cJSON_GetStringValue(cJSON_GetObjectItem(obj, key));
    return v ? v : "(missing)";
}

int main(void) {
    shadow_init("TEST-001", "1.2.88", NULL, NULL);
    shadow_reported_t r;
    cJSON *root, *rep, *board;

    memset(&r, 0, sizeof r);
    r.board.valid = true;
    strcpy(r.board.model, "M");
    strcpy(r.board.board, "r1");
    strcpy(r.board.soc_serial, "S");
    strcpy(r.board.name_source, "data");
    shadow_publish_reported((struct mosquitto *)0x1, &r);
    root = cJSON_Parse(last_payload);
    rep = cJSON_GetObjectItem(cJSON_GetObjectItem(root, "state"), "reported");
    board = cJSON_GetObjectItem(rep, "board");
    CHECK(cJSON_IsObject(board));
    CHECK(strcmp(str(board, "model"), "M") == 0);
    CHECK(strcmp(str(board, "board"), "r1") == 0);
    CHECK(strcmp(str(board, "soc_serial"), "S") == 0);
    CHECK(strcmp(str(board, "name_source"), "data") == 0);
    cJSON_Delete(root);

    memset(&r, 0, sizeof r);   /* board.valid false */
    shadow_publish_reported((struct mosquitto *)0x1, &r);
    root = cJSON_Parse(last_payload);
    rep = cJSON_GetObjectItem(cJSON_GetObjectItem(root, "state"), "reported");
    CHECK(cJSON_IsObject(rep));
    CHECK(cJSON_GetObjectItem(rep, "board") == NULL);
    cJSON_Delete(root);

    printf(fails ? "test_shadow_board FAILED (%d)\n" : "test_shadow_board ok\n", fails);
    return fails ? 1 : 0;
}
