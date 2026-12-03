/* device/gobi-agent/shadow.c
 * Device Shadow client — see shadow.h for API docs.
 *
 * Dependencies: mosquitto, cJSON (already used by gobi-agent for telemetry JSON)
 * Build: add shadow.c to CMakeLists.txt target_sources(gobi-agent ...)
 */

#include "shadow.h"
#include "heater_cmd.h"   /* HEATER_ON_MAX_AGE_MS */
#include "heater_ext.h"   /* heater_mode_parse */
#include "location.h"
#include "state_path.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>
#include <errno.h>
#include <time.h>

#include <mosquitto.h>
#include <cjson/cJSON.h>

/* ── Internal state ─────────────────────────────────────────────────────── */

static struct {
    char               unit_serial[64];
    char               firmware_version[32];
    shadow_config_cb_t config_cb;
    void              *cb_userdata;

    /* Topic strings — built once in shadow_init() */
    char topic_get[128];
    char topic_update[128];
    char topic_get_accepted[128];
    char topic_get_rejected[128];
    char topic_delta[128];
    char topic_update_accepted[128];
    char topic_update_rejected[128];

    /* Current config — protected by mutex */
    shadow_config_t config;
    pthread_mutex_t config_mutex;

    /* Set once an APU command has been applied to the hardware, so the next
     * reported update nulls it in the cloud desired state. Protected by mutex. */
    bool clear_apu_cmd_desired;

    /* Monotonic sequence bumped every time apply_desired() ACCEPTS an
     * apu_command. Lets shadow_ack_apu_command() tell whether the command it
     * is about to clear is still the one that was peeked, or whether a newer
     * one landed while the (slow) reg-10 Modbus write was in flight — the same
     * compare-and-clear the heater path uses, so a newer command (e.g. a Stop
     * chasing a Start) is never silently wiped. Protected by mutex; internal
     * only, never exposed via shadow_config_t. */
    unsigned apu_command_seq;

    /* Set once the cortex/image OTA has CONVERGED (running firmware_version ==
     * desired firmware_target), so the next reported update nulls
     * desired.firmware_target in the cloud shadow. Without this the satisfied
     * target lingers in desired and — because the agent reports firmware_version,
     * not firmware_target — AWS re-fires an update/delta on EVERY telemetry
     * publish (a standing delta storm that also double-applies transient
     * commands like apu_command). Value-based, not seq: only the exact version
     * we converged on is cleared, so a newer target is never wiped. Mutex. */
    bool clear_fw_target_desired;

    /* Set once an apu_firmware_target flash has reached a terminal outcome, so
     * the next reported update nulls it in the cloud desired state. Protected
     * by mutex. */
    bool clear_apu_fw_desired;

    /* Monotonic sequence bumped every time apply_desired() ACCEPTS an
     * apu_firmware_target. Lets shadow_ack_apu_firmware_target() compare-and-
     * clear so a newer target landing while a flash is in flight is not wiped
     * by a stale ack. Protected by mutex; internal only. */
    unsigned apu_fw_target_seq;

    /* Set once a heater command has been applied to the hardware, so the
     * next reported update nulls desired.heater in the cloud shadow.
     * Protected by mutex. */
    bool clear_heater_desired;

    /* Monotonic sequence bumped every time apply_desired() ACCEPTS a heater
     * update (sets heater_desired_valid = true). Lets shadow_ack_heater_cmd()
     * tell whether the command it is about to clear is still the one that
     * was peeked, or whether a newer one landed while the (slow) Modbus
     * write was in flight — see shadow.h. Protected by mutex; internal only,
     * never exposed via shadow_config_t. */
    unsigned heater_desired_seq;

    /* Bumped each time apply_desired() accepts a heater `on` (and the
     * CLOCK_MONOTONIC ms it arrived), so the telemetry thread can consume an
     * ON after its single delivery attempt without consuming a newer one
     * (shadow_consume_heater_on). Protected by mutex. */
    unsigned heater_on_seq;
    uint64_t heater_on_rx_ms;

    /* Cloud metadata timestamp (epoch s) of desired.heater.on in the message
     * being applied (set by the get/accepted or delta handler around
     * apply_desired(), MQTT thread), of the pending `on`, and the highest
     * timestamp of an ON already handled (sent once, or superseded by the
     * panel). AWS re-sends desired.heater.on with its original timestamp in
     * every delta until the agent's null lands (reported.heater has no `on`),
     * and on every reconnect; an ON at or below heater_on_done_ts is that tap
     * again (or an older one) and is ignored. STOPs are never ignored.
     * Protected by mutex (pending_heater_on_ts: MQTT thread only). */
    long long pending_heater_on_ts;
    long long heater_on_ts;
    long long heater_on_done_ts;

    /* Full desired.location as last seen: get/accepted delivers the whole
     * object, but a delta carries only the nested fields that changed, so
     * deltas are merged into this copy before it is parsed. It is echoed back
     * as reported.location so desired == reported and AWS stops re-sending the
     * delta (a never-reported desired key is a standing delta storm — see
     * clear_fw_target_desired). Protected by mutex. */
    cJSON *desired_location;

    /* Metadata timestamp of desired.reboot in the message being applied, set
     * by the get/accepted or delta handler just before apply_desired() runs
     * (both on the MQTT thread). */
    long long pending_reboot_ts;

    /* APU (Modbus) link as last noted by shadow_note_apu_link(): whether the
     * last read answered, since when (epoch ms) that has been so, and the
     * time of the note (the report's heartbeat). Telemetry-loop thread only,
     * like shadow_publish_reported(), so no mutex. */
    bool     apu_link_known;
    bool     apu_link_ok;
    uint64_t apu_link_since_ms;
    uint64_t apu_link_now_ms;

    bool initialised;
} s = {0};

/* ── Defaults ────────────────────────────────────────────────────────────── */

static void set_default_config(shadow_config_t *cfg)
{
    cfg->poll_interval_s  = 5;
    cfg->reboot_requested = false;
    strncpy(cfg->report_mode,      "normal", sizeof(cfg->report_mode) - 1);
    strncpy(cfg->firmware_target,  "",       sizeof(cfg->firmware_target) - 1);
    strncpy(cfg->apu_command,      "",       sizeof(cfg->apu_command) - 1);
    strncpy(cfg->apu_firmware_target, "",    sizeof(cfg->apu_firmware_target) - 1);
    cfg->heater_desired_valid = false;
    cfg->heater_on            = -1;  /* sentinel: not provided/invalid */
    cfg->heater_level         = -1;  /* sentinel: not provided/invalid */
    cfg->heater_setpoint_f    = -1;  /* sentinel: not provided/invalid */
    cfg->heater_clear_fault   = false;
    cfg->heater_mode          = -1;  /* sentinel: not provided/invalid */
}

/* ── Topic helpers ───────────────────────────────────────────────────────── */

#define TOPIC_PREFIX "$aws/things/gobi-apu-%s/shadow"

static void build_topics(const char *unit)
{
    snprintf(s.topic_get,             sizeof(s.topic_get),
             TOPIC_PREFIX "/get",             unit);
    snprintf(s.topic_update,          sizeof(s.topic_update),
             TOPIC_PREFIX "/update",          unit);
    snprintf(s.topic_get_accepted,    sizeof(s.topic_get_accepted),
             TOPIC_PREFIX "/get/accepted",    unit);
    snprintf(s.topic_get_rejected,    sizeof(s.topic_get_rejected),
             TOPIC_PREFIX "/get/rejected",    unit);
    snprintf(s.topic_delta,           sizeof(s.topic_delta),
             TOPIC_PREFIX "/update/delta",    unit);
    snprintf(s.topic_update_accepted, sizeof(s.topic_update_accepted),
             TOPIC_PREFIX "/update/accepted", unit);
    snprintf(s.topic_update_rejected, sizeof(s.topic_update_rejected),
             TOPIC_PREFIX "/update/rejected", unit);
}

/* ── Apply desired object ────────────────────────────────────────────────── */

/* Parse a "desired" or "delta/state" cJSON object and apply non-null fields
 * to the live config. Returns true if anything changed. */
static bool apply_desired(const cJSON *desired)
{
    if (!cJSON_IsObject(desired)) return false;

    /* Dashboard-assigned location (Fleet map). Not part of shadow_config_t:
     * it is persisted (state_path.h, /data when available) for weather-fetch (forecast +
     * time zone). Merged under the lock, then parsed/stored outside it since
     * that does file I/O. Idempotent — location_store() only rewrites the file
     * when the value actually changes. */
    const cJSON *loc = cJSON_GetObjectItemCaseSensitive(desired, "location");
    if (cJSON_IsObject(loc)) {
        pthread_mutex_lock(&s.config_mutex);
        if (!s.desired_location) s.desired_location = cJSON_CreateObject();
        for (const cJSON *c = loc->child; c && s.desired_location; c = c->next) {
            cJSON_DeleteItemFromObjectCaseSensitive(s.desired_location, c->string);
            if (!cJSON_IsNull(c))
                cJSON_AddItemToObject(s.desired_location, c->string, cJSON_Duplicate(c, 1));
        }
        cJSON *merged = s.desired_location ? cJSON_Duplicate(s.desired_location, 1) : NULL;
        pthread_mutex_unlock(&s.config_mutex);

        unit_location_t l;
        int r = location_from_desired(merged, &l);
        if (r < 0) {
            fprintf(stderr, "[shadow] invalid desired.location — ignored\n");
        } else {
            const char *path = state_write_path(LOCATION_JSON_SHARED, LOCATION_JSON_LEGACY);
            int c = location_store(path, r == 1 ? &l : NULL);
            if (c >= 0) state_retire_legacy(path, LOCATION_JSON_LEGACY);
            if (c < 0)
                fprintf(stderr, "[shadow] could not store assigned location\n");
            else if (c == 1 && r == 1)
                fprintf(stderr, "[shadow] assigned location %.4f,%.4f (%s)\n",
                        l.lat, l.lon, l.label[0] ? l.label : "unnamed");
            else if (c == 1)
                fprintf(stderr, "[shadow] assigned location cleared\n");
        }
        cJSON_Delete(merged);
    }

    pthread_mutex_lock(&s.config_mutex);
    shadow_config_t prev = s.config;

    const cJSON *v;

    v = cJSON_GetObjectItemCaseSensitive(desired, "poll_interval_s");
    if (cJSON_IsNumber(v)) {
        int val = (int)v->valuedouble;
        if (val >= 5 && val <= 60)
            s.config.poll_interval_s = val;
        else
            fprintf(stderr, "[shadow] poll_interval_s %d out of range [5,60] — ignored\n", val);
    }

    v = cJSON_GetObjectItemCaseSensitive(desired, "report_mode");
    if (cJSON_IsString(v) && v->valuestring) {
        const char *mode = v->valuestring;
        if (strcmp(mode,"normal")==0 || strcmp(mode,"eco")==0 || strcmp(mode,"debug")==0)
            strncpy(s.config.report_mode, mode, sizeof(s.config.report_mode)-1);
        else
            fprintf(stderr, "[shadow] unknown report_mode '%s' — ignored\n", mode);
    }

    v = cJSON_GetObjectItemCaseSensitive(desired, "firmware_target");
    if (cJSON_IsString(v) && v->valuestring)
        strncpy(s.config.firmware_target, v->valuestring,
                sizeof(s.config.firmware_target)-1);

    v = cJSON_GetObjectItemCaseSensitive(desired, "reboot");
    if (cJSON_IsTrue(v)) {
        s.config.reboot_requested  = true;
        s.config.reboot_request_ts = s.pending_reboot_ts;
    }

    v = cJSON_GetObjectItemCaseSensitive(desired, "apu_command");
    if (cJSON_IsString(v) && v->valuestring) {
        const char *cmd = v->valuestring;
        /* Target op-state: "climate" | "battery" | "stop" (mapped to the
         * firmware mode reg by apu_command_to_mode_reg() in the telemetry
         * loop); "start" is still accepted as a legacy alias for "climate". */
        if (strcmp(cmd, "climate") == 0 || strcmp(cmd, "battery") == 0 ||
            strcmp(cmd, "stop")    == 0 || strcmp(cmd, "start")   == 0) {
            strncpy(s.config.apu_command, cmd, sizeof(s.config.apu_command) - 1);
            s.apu_command_seq++;
        } else {
            fprintf(stderr, "[shadow] unknown apu_command '%s' — ignored\n", cmd);
        }
    }

    /* STM32 APU-controller firmware flash target (semver "M.m.p"). Accepted
     * permissively here (like firmware_target); the telemetry loop re-validates
     * with stu_parse_version() and only flashes when it matches the bundled
     * image. Stored NUL-terminated; a bumped sequence lets the ack compare-and-
     * clear. */
    v = cJSON_GetObjectItemCaseSensitive(desired, "apu_firmware_target");
    if (cJSON_IsString(v) && v->valuestring && v->valuestring[0]) {
        strncpy(s.config.apu_firmware_target, v->valuestring,
                sizeof(s.config.apu_firmware_target) - 1);
        s.config.apu_firmware_target[sizeof(s.config.apu_firmware_target) - 1] = '\0';
        s.apu_fw_target_seq++;
    }

    /* Heater-scoped remote control: desired.heater = { "on": 0|1, "level": 1..10,
     * "setpoint_f": 41..86, "clear_fault": true,
     * "mode": "temperature"|"power" },
     * with "on" and "level" each INDEPENDENTLY optional so a bare stop
     * ({"on":0}) is never blocked on a level also being supplied — dropping a
     * remote stop would be a safety issue. Whichever field is absent/invalid
     * is stored as the sentinel -1 (main.c only writes a register when its
     * value is >= its valid floor). A narrower remote-control surface than the
     * whole-APU apu_command above, scoped to the heater.
     *
     * If a command is already pending (not yet applied+acked by the
     * telemetry thread), seed on_val/level_val from the still-pending values
     * instead of -1, so a second partial message (e.g. a bare {"level":N}
     * arriving while an earlier {"on":0} stop is still pending) AUGMENTS the
     * pending command per-field rather than clobbering the other field back
     * to -1 and silently dropping it. Last writer wins per field; once
     * shadow_ack_heater_cmd() clears heater_desired_valid, the next message
     * again starts fresh at -1. */
    const cJSON *h = cJSON_GetObjectItemCaseSensitive(desired, "heater");
    if (cJSON_IsObject(h)) {
        const cJSON *hon  = cJSON_GetObjectItemCaseSensitive(h, "on");
        const cJSON *hlvl = cJSON_GetObjectItemCaseSensitive(h, "level");
        const cJSON *hsp  = cJSON_GetObjectItemCaseSensitive(h, "setpoint_f");
        const cJSON *hclr = cJSON_GetObjectItemCaseSensitive(h, "clear_fault");
        const cJSON *hmod = cJSON_GetObjectItemCaseSensitive(h, "mode");
        int on_val    = s.config.heater_desired_valid ? s.config.heater_on    : -1;
        int level_val = s.config.heater_desired_valid ? s.config.heater_level : -1;
        int sp_val    = s.config.heater_desired_valid ? s.config.heater_setpoint_f : -1;
        bool clr_val  = s.config.heater_desired_valid ? s.config.heater_clear_fault : false;
        int mode_val  = s.config.heater_desired_valid ? s.config.heater_mode : -1;
        bool have_on = false, have_level = false, have_sp = false, have_clr = false;
        bool have_mode = false;

        if (cJSON_IsNumber(hon)) {
            int v = (int)hon->valuedouble;
            long long ts = s.pending_heater_on_ts;
            long long age_s = ts > 0 ? (long long)time(NULL) - ts : 0;
            if (v == 1 && ts > 0 && ts <= s.heater_on_done_ts) {
                /* Null it in the cloud too, or AWS keeps re-sending it as a
                 * delta after every report. */
                s.clear_heater_desired = true;
                fprintf(stderr, "[shadow] heater.on 1 @%lld already handled — ignored\n", ts);
            } else if (v == 1 && ts > 0 &&
                       (age_s * 1000 > (long long)HEATER_ON_MAX_AGE_MS ||
                        age_s < -HEATER_ON_CLOCK_SLACK_S)) {
                /* Too old (a tap made while the unit was offline), or the
                 * clock is behind the cloud (RTC lost, before NTP), so the
                 * age can't be judged: never treat it as fresh. */
                s.clear_heater_desired = true;
                fprintf(stderr, "[shadow] heater.on 1 @%lld is %lld s old — dropped\n", ts, age_s);
            }
            else if (v == 0 || v == 1) { on_val = v; have_on = true; }
            else
                fprintf(stderr, "[shadow] heater.on %d out of range {0,1} — ignored\n", v);
        }
        if (cJSON_IsNumber(hlvl)) {
            int v = (int)hlvl->valuedouble;
            if (v >= 1 && v <= 10) { level_val = v; have_level = true; }
            else
                fprintf(stderr, "[shadow] heater.level %d out of range [1,10] — ignored\n", v);
        }
        if (cJSON_IsNumber(hsp)) {
            int v = (int)hsp->valuedouble;
            if (v >= 41 && v <= 86) { sp_val = v; have_sp = true; }
            else
                fprintf(stderr, "[shadow] heater.setpoint_f %d out of range [41,86] — ignored\n", v);
        }
        if (cJSON_IsTrue(hclr)) { clr_val = true; have_clr = true; }
        if (hmod) {
            int v = cJSON_IsString(hmod) ? heater_mode_parse(hmod->valuestring) : -1;
            if (v >= 0) { mode_val = v; have_mode = true; }
            else
                fprintf(stderr, "[shadow] heater.mode not \"temperature\"|\"power\" — ignored\n");
        }
        if (have_on) {
            /* Backdated to the tap when its cloud timestamp is known, so the
             * 15 s budget in heater_cmd_apply() is cumulative: age at receipt
             * (at most 15 s, checked above) plus any wait here (link down). */
            struct timespec ts;
            clock_gettime(CLOCK_MONOTONIC, &ts);
            uint64_t rx = (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
            long long age_s = s.pending_heater_on_ts > 0
                            ? (long long)time(NULL) - s.pending_heater_on_ts : 0;
            if (age_s > 0 && (uint64_t)age_s * 1000u < rx) rx -= (uint64_t)age_s * 1000u;
            s.heater_on_seq++;
            s.heater_on_rx_ms = rx;
            s.heater_on_ts    = s.pending_heater_on_ts;
        }
        if (have_on || have_level || have_sp || have_clr || have_mode) {
            s.config.heater_on            = on_val;
            s.config.heater_level         = level_val;
            s.config.heater_setpoint_f    = sp_val;
            s.config.heater_clear_fault   = clr_val;
            s.config.heater_mode          = mode_val;
            s.config.heater_desired_valid = true;
            s.heater_desired_seq++;
        }
    }

    bool changed = memcmp(&prev, &s.config, sizeof(shadow_config_t)) != 0;
    shadow_config_t snapshot = s.config;
    pthread_mutex_unlock(&s.config_mutex);

    if (changed) {
        fprintf(stderr,
                "[shadow] config updated: poll=%ds mode=%s fw_target=%s reboot=%d\n",
                snapshot.poll_interval_s, snapshot.report_mode,
                snapshot.firmware_target, snapshot.reboot_requested);
        if (s.config_cb)
            s.config_cb(&snapshot, s.cb_userdata);
    }

    return changed;
}

/* ── Message handlers ────────────────────────────────────────────────────── */

/* metadata.<key>.timestamp (epoch seconds) from a shadow metadata object, or
 * 0 when absent. */
static long long field_timestamp(const cJSON *meta, const char *key)
{
    const cJSON *m  = cJSON_GetObjectItemCaseSensitive(meta, key);
    const cJSON *ts = cJSON_GetObjectItemCaseSensitive(m, "timestamp");
    return cJSON_IsNumber(ts) && ts->valuedouble > 0 ? (long long)ts->valuedouble : 0;
}

static void handle_get_accepted(const void *payload, int len)
{
    char *buf = strndup((const char *)payload, len);
    if (!buf) return;

    cJSON *root = cJSON_Parse(buf);
    free(buf);
    if (!root) { fprintf(stderr, "[shadow] get/accepted: bad JSON\n"); return; }

    const cJSON *state   = cJSON_GetObjectItemCaseSensitive(root, "state");
    const cJSON *desired = cJSON_GetObjectItemCaseSensitive(state, "desired");
    /* get/accepted metadata mirrors state: metadata.desired.<key>.timestamp */
    const cJSON *meta    = cJSON_GetObjectItemCaseSensitive(root, "metadata");
    const cJSON *mdes    = cJSON_GetObjectItemCaseSensitive(meta, "desired");
    s.pending_reboot_ts  = field_timestamp(mdes, "reboot");
    s.pending_heater_on_ts = field_timestamp(cJSON_GetObjectItemCaseSensitive(mdes, "heater"), "on");
    apply_desired(desired);
    s.pending_reboot_ts  = 0;
    s.pending_heater_on_ts = 0;

    cJSON_Delete(root);
}

static void handle_delta(const void *payload, int len)
{
    char *buf = strndup((const char *)payload, len);
    if (!buf) return;

    cJSON *root = cJSON_Parse(buf);
    free(buf);
    if (!root) { fprintf(stderr, "[shadow] delta: bad JSON\n"); return; }

    /* Delta payload: { "version": N, "state": { <desired fields> },
     *                  "metadata": { <key>: { "timestamp": T } } } */
    const cJSON *state = cJSON_GetObjectItemCaseSensitive(root, "state");
    const cJSON *meta   = cJSON_GetObjectItemCaseSensitive(root, "metadata");
    s.pending_reboot_ts = field_timestamp(meta, "reboot");
    s.pending_heater_on_ts = field_timestamp(cJSON_GetObjectItemCaseSensitive(meta, "heater"), "on");
    apply_desired(state);
    s.pending_reboot_ts = 0;
    s.pending_heater_on_ts = 0;

    cJSON_Delete(root);
}

static void handle_get_rejected(const void *payload, int len)
{
    /* 404 is normal on first boot before the shadow exists — not an error */
    char *buf = strndup((const char *)payload, (size_t)len > 256 ? 256 : len);
    if (buf) {
        fprintf(stderr, "[shadow] get/rejected: %s\n", buf);
        free(buf);
    }
}

static void handle_update_rejected(const void *payload, int len)
{
    char *buf = strndup((const char *)payload, (size_t)len > 256 ? 256 : len);
    if (buf) {
        fprintf(stderr, "[shadow] update/rejected: %s\n", buf);
        free(buf);
    }
}

/* ── Public API ─────────────────────────────────────────────────────────── */

int shadow_init(const char *unit_serial,
                const char *firmware_version,
                shadow_config_cb_t config_cb,
                void *userdata)
{
    if (s.initialised) return 0;

    strncpy(s.unit_serial,      unit_serial,      sizeof(s.unit_serial)-1);
    strncpy(s.firmware_version, firmware_version, sizeof(s.firmware_version)-1);
    s.config_cb   = config_cb;
    s.cb_userdata = userdata;

    set_default_config(&s.config);
    build_topics(unit_serial);

    if (pthread_mutex_init(&s.config_mutex, NULL) != 0) {
        fprintf(stderr, "[shadow] mutex init failed: %s\n", strerror(errno));
        return -1;
    }

    s.initialised = true;
    fprintf(stderr, "[shadow] initialised for unit %s (fw %s)\n",
            unit_serial, firmware_version);
    return 0;
}

int shadow_subscribe(struct mosquitto *mosq)
{
    if (!s.initialised) return -1;

    const char *topics[] = {
        s.topic_get_accepted,
        s.topic_get_rejected,
        s.topic_delta,
        s.topic_update_accepted,
        s.topic_update_rejected,
    };

    int rc = 0;
    for (size_t i = 0; i < sizeof(topics)/sizeof(topics[0]); i++) {
        int r = mosquitto_subscribe(mosq, NULL, topics[i], 1);
        if (r != MOSQ_ERR_SUCCESS) {
            fprintf(stderr, "[shadow] subscribe failed for %s: %d\n", topics[i], r);
            rc = r;
        }
    }
    return rc;
}

int shadow_get(struct mosquitto *mosq)
{
    if (!s.initialised) return -1;
    /* Empty payload triggers shadow fetch */
    int rc = mosquitto_publish(mosq, NULL, s.topic_get,
                               0, NULL, 1, false);
    if (rc != MOSQ_ERR_SUCCESS)
        fprintf(stderr, "[shadow] shadow/get publish failed: %d\n", rc);
    return rc;
}

bool shadow_on_message(struct mosquitto *mosq,
                       const char *topic,
                       const void *payload,
                       int payloadlen)
{
    (void)mosq;
    if (!s.initialised || !topic) return false;

    if (strcmp(topic, s.topic_get_accepted)    == 0) { handle_get_accepted(payload, payloadlen); return true; }
    if (strcmp(topic, s.topic_get_rejected)    == 0) { handle_get_rejected(payload, payloadlen); return true; }
    if (strcmp(topic, s.topic_delta)           == 0) { handle_delta(payload, payloadlen);        return true; }
    if (strcmp(topic, s.topic_update_accepted) == 0) { return true; } /* no-op, success */
    if (strcmp(topic, s.topic_update_rejected) == 0) { handle_update_rejected(payload, payloadlen); return true; }

    return false;
}

int shadow_publish_reported(struct mosquitto *mosq,
                            const shadow_reported_t *reported)
{
    if (!s.initialised || !reported) return -1;

    pthread_mutex_lock(&s.config_mutex);
    int poll = s.config.poll_interval_s;
    char mode[16];
    strncpy(mode, s.config.report_mode, sizeof(mode));
    mode[sizeof(mode)-1] = '\0';
    pthread_mutex_unlock(&s.config_mutex);

    /* Build JSON:
     * {
     *   "state": {
     *     "reported": {
     *       "poll_interval_s": <n>,
     *       "report_mode": "<mode>",
     *       "firmware_version": "<ver>",
     *       "apu_state": "<state>",
     *       "dc_v": <n>,
     *       "batt_soc": <n>,
     *       "fault": "<hex>",
     *       "last_seen_ts": <ms>
     *     }
     *   }
     * }
     */
    cJSON *root     = cJSON_CreateObject();
    cJSON *state    = cJSON_AddObjectToObject(root, "state");
    cJSON *rep      = cJSON_AddObjectToObject(state, "reported");

    cJSON_AddNumberToObject(rep, "poll_interval_s",  poll);
    cJSON_AddStringToObject(rep, "report_mode",      mode);
    cJSON_AddStringToObject(rep, "firmware_version", s.firmware_version);
    cJSON_AddStringToObject(rep, "ota_status",
                            reported->ota_status[0] ? reported->ota_status : "idle");
    /* While the APU is not answering there is nothing new to say about it:
     * leave its keys out so the merged shadow keeps the last real values
     * (last_seen_ts then still dates them). */
    bool apu_down = s.apu_link_known && !s.apu_link_ok;
    if (!apu_down) {
        cJSON_AddStringToObject(rep, "apu_state",    reported->apu_state);
        cJSON_AddNumberToObject(rep, "dc_v",         reported->dc_v);
        cJSON_AddNumberToObject(rep, "batt_soc",     reported->batt_soc);
        cJSON_AddStringToObject(rep, "fault",        reported->fault);
        cJSON_AddNumberToObject(rep, "last_seen_ts", (double)reported->last_seen_ts);
    }

    /* APU link + heartbeat: lets the dashboard tell "unit online, APU silent"
     * from "unit offline" (no telemetry is sent while the APU is silent). */
    if (s.apu_link_known) {
        cJSON_AddStringToObject(rep, "apu_link",       s.apu_link_ok ? "ok" : "down");
        cJSON_AddNumberToObject(rep, "apu_link_since", (double)s.apu_link_since_ms);
        cJSON_AddNumberToObject(rep, "heartbeat_ts",   (double)s.apu_link_now_ms);
    }

    /* VEVOR heater sub-object — mirrors the heater_* keys in
     * build_telemetry_json(), but only when a heater block is actually
     * present on this unit. Omitted entirely (not even a "present" key)
     * when heater_present is false, so heaterless firmware never publishes
     * a permanent heater.comms_ok:false — this restores the pre-branch
     * shape for heaterless units. */
    if (reported->heater_present && !apu_down) {
        cJSON *heater = cJSON_AddObjectToObject(rep, "heater");
        cJSON_AddStringToObject(heater, "state",    reported->heater_state);
        cJSON_AddNumberToObject(heater, "level",    reported->heater_level);
        cJSON_AddNumberToObject(heater, "error",    reported->heater_error);
        cJSON_AddNumberToObject(heater, "fan_rpm",  reported->heater_fan_rpm);
        cJSON_AddBoolToObject  (heater, "safe_off", reported->heater_safe_off);
        cJSON_AddBoolToObject  (heater, "comms_ok", reported->heater_comms_ok);
        if (reported->heater_ext) {
            cJSON_AddStringToObject(heater, "type",       reported->heater_type);
            cJSON_AddStringToObject(heater, "phase",      reported->heater_phase);
            cJSON_AddStringToObject(heater, "control",    reported->heater_control);
            cJSON_AddNumberToObject(heater, "setpoint_f", reported->heater_setpoint_f);
            cJSON_AddBoolToObject  (heater, "fault",      reported->heater_fault);
            if (reported->heater_mode[0])
                cJSON_AddStringToObject(heater, "mode",   reported->heater_mode);
        }
    }

    /* LAN addresses for the dashboard. The cloud merges reported updates key
     * by key, so a part that is down is sent as null rather than omitted —
     * otherwise its last address would stay in the shadow for good. */
    const net_info_t *n = &reported->network;
    cJSON *net = cJSON_AddObjectToObject(rep, "network");
    if (n->wifi_ip[0] || n->wifi_ssid[0]) {
        cJSON *wifi = cJSON_AddObjectToObject(net, "wifi");
        if (n->wifi_ip[0])   cJSON_AddStringToObject(wifi, "ip", n->wifi_ip);
        else                 cJSON_AddNullToObject(wifi, "ip");
        if (n->wifi_ssid[0]) cJSON_AddStringToObject(wifi, "ssid", n->wifi_ssid);
        else                 cJSON_AddNullToObject(wifi, "ssid");
        if (n->wifi_signal_valid) cJSON_AddNumberToObject(wifi, "signal_dbm", n->wifi_signal_dbm);
        else                      cJSON_AddNullToObject(wifi, "signal_dbm");
    } else {
        cJSON_AddNullToObject(net, "wifi");
    }
    if (n->eth_ip[0]) {
        cJSON *eth = cJSON_AddObjectToObject(net, "eth");
        cJSON_AddStringToObject(eth, "ip", n->eth_ip);
    } else {
        cJSON_AddNullToObject(net, "eth");
    }
    /* the interface carrying the default route: "eth" | "wifi" | "other" */
    switch (n->primary) {
    case NET_PRIMARY_ETH:   cJSON_AddStringToObject(net, "primary", "eth");   break;
    case NET_PRIMARY_WIFI:  cJSON_AddStringToObject(net, "primary", "wifi");  break;
    case NET_PRIMARY_OTHER: cJSON_AddStringToObject(net, "primary", "other"); break;
    default:                cJSON_AddNullToObject(net, "primary");            break;
    }

    /* Which board this is (model, revision, SoC serial) and where its unit
     * name came from, so the dashboard can tell boards apart. Left out when
     * the agent could not read identity.json — never sent empty. */
    if (reported->board.valid) {
        cJSON *board = cJSON_AddObjectToObject(rep, "board");
        cJSON_AddStringToObject(board, "model",       reported->board.model);
        cJSON_AddStringToObject(board, "board",       reported->board.board);
        cJSON_AddStringToObject(board, "soc_serial",  reported->board.soc_serial);
        cJSON_AddStringToObject(board, "name_source", reported->board.name_source);
    }

    /* Echo the assigned location back so desired == reported (no standing
     * delta). */
    pthread_mutex_lock(&s.config_mutex);
    if (s.desired_location)
        cJSON_AddItemToObject(rep, "location", cJSON_Duplicate(s.desired_location, 1));
    pthread_mutex_unlock(&s.config_mutex);

    /* Clear one-shot flags: include desired nulls so the cloud shadow is also
     * cleared. The APU command and heater command are nulled only once they
     * have actually been applied to the hardware (shadow_ack_apu_command /
     * shadow_ack_heater_cmd), so a command is never lost while a Modbus
     * write is still pending or retrying. */
    pthread_mutex_lock(&s.config_mutex);
    bool clear_reboot    = s.config.reboot_requested;
    bool clear_apu_cmd   = s.clear_apu_cmd_desired;
    bool clear_apu_fw    = s.clear_apu_fw_desired;
    bool clear_heater    = s.clear_heater_desired;
    bool clear_fw_target = s.clear_fw_target_desired;
    if (clear_reboot) {
        cJSON_AddBoolToObject(rep, "reboot", false);
        s.config.reboot_requested  = false;
        s.config.reboot_request_ts = 0;
    }
    if (clear_apu_cmd)
        s.clear_apu_cmd_desired = false;
    if (clear_apu_fw)
        s.clear_apu_fw_desired = false;
    if (clear_heater)
        s.clear_heater_desired = false;
    if (clear_fw_target)
        s.clear_fw_target_desired = false;
    pthread_mutex_unlock(&s.config_mutex);

    if (clear_reboot || clear_apu_cmd || clear_apu_fw || clear_heater || clear_fw_target) {
        cJSON *des = cJSON_AddObjectToObject(state, "desired");
        if (clear_reboot)    cJSON_AddNullToObject(des, "reboot");
        if (clear_apu_cmd)   cJSON_AddNullToObject(des, "apu_command");
        if (clear_apu_fw)    cJSON_AddNullToObject(des, "apu_firmware_target");
        if (clear_heater)    cJSON_AddNullToObject(des, "heater");
        if (clear_fw_target) cJSON_AddNullToObject(des, "firmware_target");
    }

    char *json = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    if (!json) return -1;

    int rc = mosquitto_publish(mosq, NULL, s.topic_update,
                               (int)strlen(json), json, 1, false);
    free(json);

    if (rc != MOSQ_ERR_SUCCESS)
        fprintf(stderr, "[shadow] reported update publish failed: %d\n", rc);

    return rc;
}

const shadow_config_t *shadow_get_config(void)
{
    /* Caller must not modify. Mutex not held on return — suitable for
     * reading in the main telemetry loop since shadow_config_t fields
     * are written atomically under the mutex. */
    return &s.config;
}

bool shadow_peek_apu_command(char *out, size_t out_len, unsigned *seq)
{
    if (!s.initialised || !out || out_len == 0 || !seq) return false;

    pthread_mutex_lock(&s.config_mutex);
    bool pending = s.config.apu_command[0] != '\0';
    if (pending) {
        strncpy(out, s.config.apu_command, out_len - 1);
        out[out_len - 1] = '\0';
        *seq = s.apu_command_seq;
    }
    pthread_mutex_unlock(&s.config_mutex);
    return pending;
}

void shadow_ack_apu_command(unsigned seq)
{
    if (!s.initialised) return;

    pthread_mutex_lock(&s.config_mutex);
    /* Only clear the command that was actually peeked. If apply_desired()
     * accepted a newer apu_command while the reg-10 write for this one was in
     * flight, s.apu_command_seq has since moved on — leave the (newer) pending
     * command alone so it is retried next cycle instead of being silently
     * wiped by this stale ack. */
    if (seq == s.apu_command_seq) {
        s.config.apu_command[0] = '\0';
        s.clear_apu_cmd_desired = true;
    }
    pthread_mutex_unlock(&s.config_mutex);
}

void shadow_clear_firmware_target(const char *version)
{
    if (!s.initialised || !version || version[0] == '\0') return;

    pthread_mutex_lock(&s.config_mutex);
    /* Value-based compare-and-clear: only drop the target we actually
     * converged on. A newer firmware_target would leave running != target, so
     * ota_trigger() would not have called us — this can't wipe a pending
     * upgrade. Nulling desired.firmware_target ends the standing update/delta
     * (the agent reports firmware_version, never firmware_target, so a
     * satisfied-but-uncleared target mismatches reported forever). */
    if (strcmp(s.config.firmware_target, version) == 0) {
        s.config.firmware_target[0] = '\0';
        s.clear_fw_target_desired = true;
    }
    pthread_mutex_unlock(&s.config_mutex);
}

void shadow_drop_firmware_target(void)
{
    if (!s.initialised) return;
    pthread_mutex_lock(&s.config_mutex);
    if (s.config.firmware_target[0] != '\0') {
        s.config.firmware_target[0] = '\0';
        s.clear_fw_target_desired = true;
    }
    pthread_mutex_unlock(&s.config_mutex);
}

bool shadow_peek_apu_firmware_target(char *out, size_t out_len, unsigned *seq)
{
    if (!s.initialised || !out || out_len == 0 || !seq) return false;

    pthread_mutex_lock(&s.config_mutex);
    bool pending = s.config.apu_firmware_target[0] != '\0';
    if (pending) {
        strncpy(out, s.config.apu_firmware_target, out_len - 1);
        out[out_len - 1] = '\0';
        *seq = s.apu_fw_target_seq;
    }
    pthread_mutex_unlock(&s.config_mutex);
    return pending;
}

void shadow_ack_apu_firmware_target(unsigned seq)
{
    if (!s.initialised) return;

    pthread_mutex_lock(&s.config_mutex);
    /* Only clear the target that was actually peeked. If apply_desired()
     * accepted a newer apu_firmware_target while the flash for this one was in
     * flight, s.apu_fw_target_seq has since moved on — leave the (newer)
     * pending target alone so it is retried next cycle instead of being
     * silently wiped by this stale ack. */
    if (seq == s.apu_fw_target_seq) {
        s.config.apu_firmware_target[0] = '\0';
        s.clear_apu_fw_desired = true;
    }
    pthread_mutex_unlock(&s.config_mutex);
}

bool shadow_peek_heater_cmd(shadow_heater_cmd_t *cmd, unsigned *seq)
{
    if (!s.initialised || !cmd || !seq) return false;

    pthread_mutex_lock(&s.config_mutex);
    bool pending = s.config.heater_desired_valid;
    if (pending) {
        cmd->on          = s.config.heater_on;
        cmd->level       = s.config.heater_level;
        cmd->setpoint_f  = s.config.heater_setpoint_f;
        cmd->clear_fault = s.config.heater_clear_fault;
        cmd->mode        = s.config.heater_mode;
        cmd->on_seq      = s.heater_on_seq;
        cmd->on_rx_ms    = s.heater_on_rx_ms;
        *seq             = s.heater_desired_seq;
    }
    pthread_mutex_unlock(&s.config_mutex);
    return pending;
}

void shadow_ack_heater_cmd(unsigned seq)
{
    if (!s.initialised) return;

    pthread_mutex_lock(&s.config_mutex);
    /* Only clear the command that was actually peeked. If apply_desired()
     * accepted a newer heater update while the Modbus write for this one
     * was in flight, s.heater_desired_seq has since moved on — leave the
     * (newer) pending command alone so it is retried next cycle instead of
     * being silently wiped by this stale ack. */
    if (seq == s.heater_desired_seq) {
        s.config.heater_desired_valid = false;
        s.clear_heater_desired        = true;
    }
    pthread_mutex_unlock(&s.config_mutex);
}

void shadow_consume_heater_on(unsigned on_seq)
{
    if (!s.initialised) return;

    pthread_mutex_lock(&s.config_mutex);
    if (s.config.heater_desired_valid && on_seq == s.heater_on_seq) {
        if (s.config.heater_on == 1 && s.heater_on_ts > s.heater_on_done_ts)
            s.heater_on_done_ts = s.heater_on_ts;
        s.config.heater_on = -1;
        if (s.config.heater_level < 0 && s.config.heater_setpoint_f < 0 &&
            !s.config.heater_clear_fault && s.config.heater_mode < 0) {
            s.config.heater_desired_valid = false;
            s.clear_heater_desired        = true;
        }
    }
    pthread_mutex_unlock(&s.config_mutex);
}

void shadow_local_heater_on(int on, bool stop_owed)
{
    if (!s.initialised) return;

    pthread_mutex_lock(&s.config_mutex);
    if (s.config.heater_desired_valid && s.config.heater_on != -1) {
        if (s.config.heater_on == 1 && s.heater_on_ts > s.heater_on_done_ts)
            s.heater_on_done_ts = s.heater_on_ts;   /* re-deliveries stay dropped */
        s.config.heater_on = -1;
        s.heater_on_seq++;               /* an older peeked `on` is gone */
        if (s.config.heater_level < 0 && s.config.heater_setpoint_f < 0 &&
            !s.config.heater_clear_fault && s.config.heater_mode < 0) {
            s.config.heater_desired_valid = false;
            s.clear_heater_desired        = true;
        }
    }
    if (on == 0 && stop_owed) {
        struct timespec ts;
        clock_gettime(CLOCK_MONOTONIC, &ts);
        if (!s.config.heater_desired_valid) {   /* a new command: no stale fields */
            s.config.heater_level       = -1;
            s.config.heater_setpoint_f  = -1;
            s.config.heater_clear_fault = false;
            s.config.heater_mode        = -1;
        }
        s.config.heater_on            = 0;
        s.config.heater_desired_valid = true;
        s.heater_on_seq++;
        s.heater_on_rx_ms = (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
        s.heater_on_ts    = 0;
        s.heater_desired_seq++;          /* an older peeked seq can't ack it */
    }
    pthread_mutex_unlock(&s.config_mutex);
}

void shadow_cleanup(void)
{
    if (!s.initialised) return;
    cJSON_Delete(s.desired_location);
    s.desired_location = NULL;
    pthread_mutex_destroy(&s.config_mutex);
    s.initialised = false;
}

bool shadow_note_apu_link(bool ok, uint64_t now_ms)
{
    bool changed = !s.apu_link_known || s.apu_link_ok != ok;
    if (changed) {
        s.apu_link_known    = true;
        s.apu_link_ok       = ok;
        s.apu_link_since_ms = now_ms;
    }
    s.apu_link_now_ms = now_ms;
    return changed;
}
