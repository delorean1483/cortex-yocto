/* device/gobi-agent/main.c
 * EcoFleet Gobi APU agent.
 *
 * Reads Modbus registers from the Gobi APU every poll_interval_s seconds,
 * publishes telemetry and fault events to AWS IoT Core over MQTT/TLS,
 * buffers rows in SQLite when offline, and manages Device Shadow for
 * remote config and status reporting.
 *
 * Build deps: libmodbus, libmosquitto, libsqlite3, libcjson, libpthread
 */

#include "config.h"
#include "shadow.h"
#include "board_info.h"
#include "reboot_guard.h"
#include "cmdfile.h"
#include "led_ctl.h"
#include "apu_silence.h"
#include "event_log.h"
#include "stm32_flash_task.h"
#include "heater_fields.h"
#include "heater_ext.h"
#include "heater_cmd.h"
#include "heater_host.h"
#include "tmp05.h"
#include "state_path.h"
#include "apu_command.h"
#include "ota_status.h"
#include "ota_offer.h"
#include "ota_fetch.h"
#include "mb_blocks.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdbool.h>
#include <stdint.h>
#include <signal.h>
#include <unistd.h>
#include <time.h>
#include <errno.h>
#include <pthread.h>
#include <syslog.h>
#include <sys/wait.h>
#include <sys/stat.h>

#include <modbus.h>
#include <mosquitto.h>
#include <sqlite3.h>
#include <cjson/cJSON.h>
#include <curl/curl.h>

/* ── EF-G0B1R enum → label helpers ───────────────────────────────────────── */
/* Mirror the firmware enums in App/services/control.h. */
static const char *mode_name(uint16_t v)      /* op_mode_t (reg 10) */
{
    switch (v) {
        case 0: return "off";
        case 1: return "climate";
        case 2: return "battery";
        default: return "unknown";
    }
}

static const char *status_name(uint16_t v)    /* control_status_t (reg 22/23) */
{
    switch (v) {
        case 0: return "off";        case 1: return "warming_up";
        case 2: return "starting";   case 3: return "running";
        case 4: return "defrost";    case 5: return "charging";
        case 6: return "cooling";    case 7: return "chillin";
        default: return "unknown";
    }
}

static const char *error_name(uint16_t v)     /* control_error_t (reg 17) */
{
    switch (v) {
        case 0:  return "none";               case 1:  return "low_oil";
        case 2:  return "high_engine_temp";   case 3:  return "low_battery";
        case 4:  return "ac_low_pressure";    case 5:  return "ac_high_pressure";
        case 6:  return "starting_failure";   case 7:  return "standby";
        case 8:  return "engine_stalled";     case 9:  return "no_rpm";
        case 10: return "high_ac_pressure";   default: return "unknown";
    }
}

static const char *oil_change_name(uint16_t v)/* oil_state_t (reg 18) */
{
    switch (v) {
        case 0: return "good";           case 1: return "change_soon";
        case 2: return "change_needed";  case 3: return "past_due";
        case 4: return "dismissed";      default: return "unknown";
    }
}

/* ── Telemetry struct (EF-G0B1R climate-APU register map) ────────────────── */
typedef struct {
    double   cabin_temp_f;   /* reg 1  */
    double   ext_temp_f;     /* reg 51 */
    double   batt_v;         /* reg 6  (centivolts / 100) */
    double   batt_set_v;     /* reg 13 (centivolts / 100) */
    uint16_t rpm;            /* reg 38 */
    uint16_t engine_hrs;     /* reg 11 */
    uint16_t oil_hrs;        /* reg 20 */
    uint16_t machine_hrs;    /* reg 21 */
    uint16_t clmt_set_f;     /* reg 14 */
    uint8_t  oil_ok;         /* reg 7  */
    uint8_t  ignition;       /* reg 8  */
    uint8_t  mode;           /* reg 10 */
    uint8_t  error;          /* reg 17 */
    uint8_t  engine_status;  /* reg 22 */
    uint8_t  control_status; /* reg 23 */
    uint8_t  oil_change;     /* reg 18 */
    uint8_t  fan_speed;      /* reg 12 */
    uint8_t  diag_mode;      /* reg 49  component-test mode 0/1 (best-effort) */
    uint16_t diag_outputs;   /* reg 41  energized-output bitmask (best-effort) */
    bool     fan_auto;       /* reg 9   auto-fan flag 0/1 (best-effort) */
    uint16_t fw_version;     /* reg 2   APU firmware version, encoded (best-effort) */

    /* VEVOR heater (Sub-project #1 firmware, frozen regs 53..67, all
     * best-effort). heater_present is derived from an ACTUAL successful read
     * of REG_HEATER_STATE, not from register values — a present-but-off
     * heater whose registers read all-zero is still heater_present=true;
     * heater_present=false only when the block itself is absent (old
     * firmware, exception 0x02). */
    bool     heater_present;      /* derived from state-read success  */
    uint16_t heater_request;      /* reg 53  0/1                      */
    uint16_t heater_target_level; /* reg 54  1..10                    */
    uint16_t heater_state;        /* reg 55                           */
    uint16_t heater_active_level; /* reg 56                           */
    uint16_t heater_error;        /* reg 57                           */
    uint16_t heater_supply_mv;    /* reg 58                           */
    uint16_t heater_fan_rpm;      /* reg 59                           */
    uint16_t heater_pump_hz_x10;  /* reg 60                           */
    uint16_t heater_exchanger;    /* reg 61                           */
    uint16_t heater_state_secs;   /* reg 62                           */
    uint16_t heater_age_ms;       /* reg 63                           */
    uint16_t heater_flags;        /* reg 64                           */
    uint16_t heater_valid_frames; /* reg 65                           */
    uint16_t heater_csum_fail;    /* reg 66                           */
    uint16_t heater_xport_err;    /* reg 67                           */
    /* Heater coprocessor extended block (fw regs 68..75, best-effort). */
    bool     heater_ext;          /* reg 68 read succeeded            */
    uint16_t heater_type;         /* reg 68                           */
    uint16_t heater_setpoint_c;   /* reg 69                           */
    uint16_t heater_caps;         /* reg 70                           */
    uint16_t heater_phase;        /* reg 71                           */
    uint16_t heater_vendor_state; /* reg 72                           */
    uint16_t heater_cmd_result;   /* reg 75                           */
    /* L011 diagnostics (fw regs 2227..2229, G0B1 1.3.16+, best-effort). */
    bool     l011_diag_ok;        /* the 3-register read answered     */
    uint16_t l011_fw_version;     /* reg 2227 major<<8|minor          */
    uint16_t l011_fw_build;       /* reg 2228                         */
    uint16_t l011_reject;         /* reg 2229                         */
    int      heater_mode;         /* reg 2230 applied control mode (G0B1
                                   * 1.3.17+, caps bit 8): 0 temperature,
                                   * 1 power, -1 not read               */

    led_hw_t led;                /* external RGB light, fw regs 76..79 */

    uint64_t ts_ms;
} telemetry_t;

/* ── Global state ────────────────────────────────────────────────────────── */
static volatile sig_atomic_t g_running = 1;
static volatile bool g_mqtt_connected = false;
/* Epoch ms of the last QoS-1 PUBACK from AWS IoT (0 = none since start): the
 * honest "last contact with EcoFleet cloud" shown on the panel's Cloud screen. */
static volatile long long g_cloud_last_ack_ms = 0;

/* On-device APU fault history (panel Error Log). Lives on the slot-shared
 * /data partition so it survives A/B updates; falls back to /var/lib/ecofleet
 * if /data isn't available. Only touched by the telemetry thread. */
static event_log_t g_events;
static const char *g_events_path = EVENT_LOG_PATH;
static char     g_unit_serial[64] = {0};
static board_info_t g_board;   /* reported.board, read once at start */
static char     g_modbus_device[64] = MODBUS_DEVICE_DEFAULT;
static modbus_t *g_modbus = NULL;
static sqlite3  *g_db = NULL;
static struct mosquitto *g_mosq = NULL;

/* MQTT topic buffers */
static char g_topic_telemetry[128];
static char g_topic_faults[128];

/* ── Signal handler ──────────────────────────────────────────────────────── */
static void handle_signal(int sig)
{
    (void)sig;
    g_running = 0;
}

/* ── Unit serial ─────────────────────────────────────────────────────────── */
static int read_unit_serial(char *buf, size_t len)
{
    FILE *f = fopen(UNIT_SERIAL_FILE, "r");
    if (!f) {
        syslog(LOG_ERR, "Cannot open %s: %s", UNIT_SERIAL_FILE, strerror(errno));
        return -1;
    }
    if (!fgets(buf, (int)len, f)) {
        fclose(f);
        syslog(LOG_ERR, "Cannot read %s", UNIT_SERIAL_FILE);
        return -1;
    }
    fclose(f);
    /* Strip the newline and any trailing blanks */
    buf[strcspn(buf, "\r\n")] = '\0';
    size_t n = strlen(buf);
    while (n && (buf[n - 1] == ' ' || buf[n - 1] == '\t'))
        buf[--n] = '\0';
    if (n == 0) {
        syslog(LOG_ERR, "%s is empty", UNIT_SERIAL_FILE);
        return -1;
    }
    return 0;
}

/* ── SQLite buffer ───────────────────────────────────────────────────────── */
static int db_init(void)
{
    int rc = sqlite3_open(SQLITE_DB_PATH, &g_db);
    if (rc != SQLITE_OK) {
        syslog(LOG_ERR, "sqlite3_open %s: %s", SQLITE_DB_PATH, sqlite3_errmsg(g_db));
        return -1;
    }
    const char *sql =
        "PRAGMA journal_mode=WAL;"
        "CREATE TABLE IF NOT EXISTS telemetry ("
        "  id      INTEGER PRIMARY KEY AUTOINCREMENT,"
        "  ts_ms   INTEGER NOT NULL,"
        "  payload TEXT    NOT NULL"
        ");"
        "CREATE TABLE IF NOT EXISTS faults ("
        "  id      INTEGER PRIMARY KEY AUTOINCREMENT,"
        "  ts_ms   INTEGER NOT NULL,"
        "  payload TEXT    NOT NULL"
        ");";
    char *errmsg = NULL;
    rc = sqlite3_exec(g_db, sql, NULL, NULL, &errmsg);
    if (rc != SQLITE_OK) {
        syslog(LOG_ERR, "db_init: %s", errmsg);
        sqlite3_free(errmsg);
        return -1;
    }
    return 0;
}

static int db_store(const char *table, uint64_t ts_ms, const char *payload)
{
    /* Enforce max row cap — drop oldest when full */
    char cap_sql[256];
    snprintf(cap_sql, sizeof(cap_sql),
             "DELETE FROM %s WHERE id IN "
             "(SELECT id FROM %s ORDER BY id ASC "
             " LIMIT MAX(0, (SELECT COUNT(*) FROM %s) - %d + 1));",
             table, table, table, SQLITE_MAX_ROWS);
    sqlite3_exec(g_db, cap_sql, NULL, NULL, NULL);

    sqlite3_stmt *stmt;
    char sql[128];
    snprintf(sql, sizeof(sql),
             "INSERT INTO %s (ts_ms, payload) VALUES (?, ?);", table);
    if (sqlite3_prepare_v2(g_db, sql, -1, &stmt, NULL) != SQLITE_OK)
        return -1;
    sqlite3_bind_int64(stmt, 1, (sqlite3_int64)ts_ms);
    sqlite3_bind_text(stmt, 2, payload, -1, SQLITE_STATIC);
    int rc = sqlite3_step(stmt);
    sqlite3_finalize(stmt);
    return (rc == SQLITE_DONE) ? 0 : -1;
}

/* Flush buffered rows to MQTT. Returns number flushed. */
static int db_flush(const char *table, const char *topic)
{
    if (!g_mqtt_connected) return 0;

    char sql[256];
    snprintf(sql, sizeof(sql),
             "SELECT id, payload FROM %s ORDER BY id ASC LIMIT %d;",
             table, SQLITE_FLUSH_BATCH);

    sqlite3_stmt *stmt;
    if (sqlite3_prepare_v2(g_db, sql, -1, &stmt, NULL) != SQLITE_OK)
        return 0;

    int flushed = 0;
    while (sqlite3_step(stmt) == SQLITE_ROW) {
        sqlite3_int64 id = sqlite3_column_int64(stmt, 0);
        const char *payload = (const char *)sqlite3_column_text(stmt, 1);

        int rc = mosquitto_publish(g_mosq, NULL, topic,
                                   (int)strlen(payload), payload,
                                   MQTT_QOS, false);
        if (rc != MOSQ_ERR_SUCCESS) {
            syslog(LOG_WARNING, "db_flush publish failed: %d — stopping flush", rc);
            break;
        }

        /* Delete the row we just published */
        char del[64];
        snprintf(del, sizeof(del),
                 "DELETE FROM %s WHERE id = %lld;", table, (long long)id);
        sqlite3_exec(g_db, del, NULL, NULL, NULL);
        flushed++;
    }
    sqlite3_finalize(stmt);

    if (flushed > 0)
        syslog(LOG_INFO, "Flushed %d buffered rows from %s", flushed, table);
    return flushed;
}

/* ── OTA update ──────────────────────────────────────────────────────────── */
/*
 * The agent is heavily sandboxed (NoNewPrivileges + ProtectSystem=strict) and
 * runs as the unprivileged 'ecofleet' user, so it cannot download to anywhere,
 * write the A/B slot + u-boot env, or reboot itself (NoNewPrivileges even blocks
 * sudo). Instead it drops a one-line REQUEST at /var/lib/ecofleet/ota/request;
 * the root, un-sandboxed gobi-ota-apply.path + .service pick it up and do the
 * privileged work (curl the signed bundle, swupdate the inactive slot, reboot
 * via the PMIC cold reset). Request line: "install <version>" or "reboot".
 */
#define OTA_REQ_DIR          "/var/lib/ecofleet/ota"
#define OTA_REQ_FILE         OTA_REQ_DIR "/request"
#define OTA_STATUS_FILE      OTA_REQ_DIR "/status"
#define RUNNING_VERSION_FILE "/etc/ecofleet/firmware-version"

/* How long a status line stays "live" after the worker last wrote it. The
 * worker rewrites the file at every transition, so an in-progress OTA never
 * expires; a terminal (failed/success) line — or a crashed worker's stuck
 * in-progress line — ages out after this and the agent reports idle instead
 * of leaving a stale pill on the dashboard forever. Must exceed a real OTA's
 * worst case (curl --max-time 300 + swupdate install). */
#define OTA_STATUS_TTL_S     1800L   /* 30 minutes */

/* Running cortex image version — the file holds e.g. "v1.2.45"; `out` gets
 * "1.2.45" (leading 'v' stripped), or "" if the file is missing/unreadable. */
static void running_version(char *out, size_t out_len)
{
    out[0] = '\0';
    FILE *f = fopen(RUNNING_VERSION_FILE, "r");
    if (!f) return;
    char buf[64] = {0};
    if (fgets(buf, sizeof(buf), f)) {
        char *s = buf;
        if (*s == 'v' || *s == 'V') s++;
        s[strcspn(s, "\r\n")] = '\0';
        strncpy(out, s, out_len - 1);
        out[out_len - 1] = '\0';
    }
    fclose(f);
}

/* First line of `path` (newline stripped) and its age in seconds by mtime.
 * False if the file can't be opened. */
static bool read_line_age(const char *path, char *line, size_t line_len, long *age)
{
    FILE *f = fopen(path, "r");
    if (!f) return false;

    struct stat st;
    *age = -1;   /* -1 (fstat failed) counts as fresh, never expires */
    if (fstat(fileno(f), &st) == 0)
        *age = (long)(time(NULL) - st.st_mtime);

    line[0] = '\0';
    if (fgets(line, (int)line_len, f))
        line[strcspn(line, "\r\n")] = '\0';
    fclose(f);
    return true;
}

/* Read the root worker's last OTA status line (e.g. "installing 1.2.48" or
 * "failed: ...") into `out`, or "" if there's no status file. Reported to the
 * shadow each cycle so the dashboard sees OTA progress/failure. A line older
 * than OTA_STATUS_TTL_S (by the status file's mtime) is treated as idle, so a
 * terminal failure doesn't leave a stale pill on the dashboard forever — see
 * ota_status_effective(). An install still queued for the worker already
 * reads as downloading — see ota_request_status(). */
static void read_ota_status(char *out, size_t out_len)
{
    out[0] = '\0';
    char line[64];
    long age;
    if (read_line_age(OTA_REQ_FILE, line, sizeof(line), &age) &&
        ota_request_status(line, age, OTA_STATUS_TTL_S, out, out_len))
        return;
    if (!read_line_age(OTA_STATUS_FILE, line, sizeof(line), &age)) return;

    const char *eff = ota_status_effective(line, age, OTA_STATUS_TTL_S);
    strncpy(out, eff, out_len - 1);
    out[out_len - 1] = '\0';
}

/* ── On-panel software update (Maintenance → Software Update) ───────────────
 * The panel asks for a check ({"ota_check":1}); we fetch the public manifest
 * CI writes on every normal tag release and publish the outcome in
 * latest.json. An install ({"ota_install":"N.N.N"}) is honoured only for the
 * exact version a successful check offered, and only while nothing else is
 * updating; it then follows the same root-worker path as a dashboard OTA.
 * Telemetry thread only (same thread as apply_command_file). */
#define OTA_LATEST_URL     "https://ecofleet-ota.s3.amazonaws.com/releases/latest.json"
#define OTA_CHECK_TIMEOUT_S 8L   /* OTA_MANIFEST_MAX: ota_fetch.h */

static char     g_ota_latest[16];          /* last fetched manifest version     */
static char     g_ota_check_state[32] = "idle";
static uint64_t g_ota_check_ts;            /* epoch ms of last completed check   */
static bool     g_ota_publish;             /* OTA state changed: refresh latest.json now */
static telemetry_t g_last_t;               /* last good snapshot, for OTA-only refreshes */

static size_t ota_on_data(char *ptr, size_t size, size_t nmemb, void *ud)
{
    ota_fetch_result_t *b = ud;
    size_t add = size * nmemb;
    if (b->len + add > OTA_MANIFEST_MAX) { b->overflow = true; return 0; }  /* abort */
    memcpy(b->data + b->len, ptr, add);
    b->len += add;
    b->data[b->len] = '\0';
    return add;
}

static uint64_t now_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)(ts.tv_nsec / 1000000);
}

/* For measuring how long something has lasted: unaffected by NTP steps. */
static uint64_t mono_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)(ts.tv_nsec / 1000000);
}

/* The blocking manifest fetch. Runs on the ota_fetch worker thread, never
 * the telemetry thread: up to OTA_CHECK_TIMEOUT_S on a slow network would
 * leave the Modbus bus silent long enough for the G0B1 to stop a running
 * heater. Touches nothing but *out (curl_global_init ran in main()). */
static void ota_fetch_curl(ota_fetch_result_t *out)
{
    out->data[0] = '\0';
    CURL *c = curl_easy_init();
    if (!c) { out->curl_rc = CURLE_FAILED_INIT; return; }
    curl_easy_setopt(c, CURLOPT_URL, OTA_LATEST_URL);
    curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, ota_on_data);
    curl_easy_setopt(c, CURLOPT_WRITEDATA, out);
    curl_easy_setopt(c, CURLOPT_TIMEOUT, OTA_CHECK_TIMEOUT_S);
    curl_easy_setopt(c, CURLOPT_CONNECTTIMEOUT, OTA_CHECK_TIMEOUT_S);
    curl_easy_setopt(c, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(c, CURLOPT_USERAGENT, "gobi-agent-ota-check/1.0");
    out->curl_rc = (int)curl_easy_perform(c);
    curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &out->http);
    curl_easy_cleanup(c);
}

/* Panel "Check for updates": start the fetch; the wait loop applies the
 * result (ota_check_finish). The panel waits for ota_check_ts to change. */
static void ota_check_start(void)
{
    if (ota_fetch_busy()) {
        syslog(LOG_INFO, "ota-check: a check is already running");   /* its result will come */
    } else if (!ota_fetch_start(ota_fetch_curl)) {
        syslog(LOG_WARNING, "ota-check: could not start the check thread");
        snprintf(g_ota_check_state, sizeof(g_ota_check_state), "failed: network");
        g_ota_check_ts = now_ms();       /* the panel stops waiting */
        g_ota_publish = true;
    }
}

/* Telemetry thread: publish the outcome of a finished fetch. */
static void ota_check_finish(const ota_fetch_result_t *r)
{
    char ver[sizeof(g_ota_latest)];
    if (r->curl_rc != CURLE_OK && !r->overflow) {
        syslog(LOG_WARNING, "ota-check: fetch failed: %s",
               curl_easy_strerror((CURLcode)r->curl_rc));
        snprintf(g_ota_check_state, sizeof(g_ota_check_state), "failed: network");
    } else if (r->overflow || r->http != 200 || !ota_parse_latest(r->data, ver, sizeof(ver))) {
        syslog(LOG_WARNING, "ota-check: bad manifest (HTTP %ld, %zu bytes)", r->http, r->len);
        snprintf(g_ota_check_state, sizeof(g_ota_check_state), "failed: bad manifest");
    } else {
        snprintf(g_ota_latest, sizeof(g_ota_latest), "%s", ver);
        snprintf(g_ota_check_state, sizeof(g_ota_check_state), "ok");
        syslog(LOG_INFO, "ota-check: latest release %s", ver);
    }
    g_ota_check_ts = now_ms();
}

/* Atomically drop a one-line request for the root gobi-ota-apply worker (temp
 * file + rename, so the .path unit never triggers on a partial line). */
static void write_ota_request(const char *line)
{
    char tmp[128];
    snprintf(tmp, sizeof(tmp), "%s/request.tmp", OTA_REQ_DIR);
    FILE *f = fopen(tmp, "w");
    if (!f) {
        syslog(LOG_ERR, "ota: cannot open %s: %s", tmp, strerror(errno));
        return;
    }
    fprintf(f, "%s\n", line);
    fclose(f);
    if (rename(tmp, OTA_REQ_FILE) != 0)
        syslog(LOG_ERR, "ota: cannot commit request %s: %s", OTA_REQ_FILE, strerror(errno));
}

/* Request an OTA to <version> via the root worker. Loop-guard: if already
 * running that version (converged), don't re-install — and clear the now-
 * satisfied desired.firmware_target so it stops re-firing a shadow delta on
 * every telemetry publish (the dashboard "Push OTA" set it; nothing else
 * clears it). */
static void ota_trigger(const char *version)
{
    char running[32];
    running_version(running, sizeof(running));
    if (running[0] != '\0' && strcmp(running, version) == 0) {
        /* Converged: clear the now-satisfied desired.firmware_target so it stops
         * re-firing a shadow update/delta on every telemetry publish (the agent
         * reports firmware_version, never firmware_target, so an uncleared target
         * mismatches reported forever — a standing delta that also double-applies
         * transient commands like apu_command). */
        syslog(LOG_INFO, "ota: already on %s — clearing desired.firmware_target", version);
        shadow_clear_firmware_target(version);
        return;
    }
    char line[64];
    snprintf(line, sizeof(line), "install %s", version);
    syslog(LOG_INFO, "ota: requesting install of %s (root worker downloads + applies)",
           version);
    write_ota_request(line);
}

/* ── Shadow config callback ──────────────────────────────────────────────── */
/* Fires on the MQTT thread when a new desired config lands. Reboot and OTA are
 * one-shots acted on here; apu_command is applied on the Modbus thread instead
 * (the telemetry loop's shadow_peek_apu_command() -> reg-10 write -> ack), so
 * the slow RS-485 write and its retry stay off the network callback. The
 * EF-G0B1R exposes no Modbus coils: commanding the APU means writing the mode
 * register (fw reg 10: 0=Off 1=Climate 2=Battery), which actuates real
 * relays/the engine — the firmware owns all crank safety. */

static void on_shadow_config(const shadow_config_t *cfg, void *userdata)
{
    (void)userdata;
    syslog(LOG_INFO,
           "shadow config: poll=%ds mode=%s fw_target=%s reboot=%d apu_cmd=%s",
           cfg->poll_interval_s, cfg->report_mode,
           cfg->firmware_target, cfg->reboot_requested, cfg->apu_command);

    if (cfg->reboot_requested) {
        /* The root worker cold-resets the board at once, before our next shadow
         * report can null desired.reboot, so after the restart the shadow still
         * says reboot:true. Carry out each request (identified by its AWS
         * metadata timestamp) only once: a request we already honored is left
         * for the next report to clear. The timestamp is saved durably BEFORE
         * rebooting; if that fails, don't reboot — rebooting without the record
         * is exactly what used to loop. */
        long long honored = reboot_guard_load(REBOOT_HONORED_PATH);
        if (!reboot_guard_should_honor(cfg->reboot_request_ts, honored)) {
            syslog(LOG_WARNING, "shadow: reboot request %lld already carried out — clearing it, not rebooting again",
                   cfg->reboot_request_ts);
        } else if (cfg->reboot_request_ts > 0 &&
                   reboot_guard_save(REBOOT_HONORED_PATH, cfg->reboot_request_ts) != 0) {
            syslog(LOG_ERR, "shadow: cannot record reboot request %lld in %s — NOT rebooting (would loop)",
                   cfg->reboot_request_ts, REBOOT_HONORED_PATH);
        } else {
            /* `systemctl reboot` (Linux->PSCI->TF-A->WDOG_B) HANGS this board before
             * U-Boot SPL — route the reboot through the root worker, which uses the
             * BD71847 PMIC I2C cold reset (gobi-cold-reboot) instead. */
            syslog(LOG_WARNING, "shadow: reboot request %lld — via PMIC cold reset (root worker)",
                   cfg->reboot_request_ts);
            write_ota_request("reboot");
        }
    }
    if (cfg->firmware_target[0] != '\0') {
        syslog(LOG_INFO, "shadow: OTA requested, target=%s — spawning download",
               cfg->firmware_target);
        ota_trigger(cfg->firmware_target);
    }
}

/* ── MQTT callbacks ──────────────────────────────────────────────────────── */
static void on_connect(struct mosquitto *mosq, void *obj, int rc)
{
    (void)obj;
    if (rc != 0) {
        syslog(LOG_ERR, "MQTT connect failed: %d", rc);
        return;
    }
    syslog(LOG_INFO, "MQTT connected");
    g_mqtt_connected = true;

    /* Shadow: subscribe then fetch current desired config */
    shadow_subscribe(mosq);
    shadow_get(mosq);

    /* Flush any buffered rows now that we're online */
    db_flush("telemetry", g_topic_telemetry);
    db_flush("faults",    g_topic_faults);
}

/* QoS-1 PUBACK: AWS IoT has the message — record it as the last cloud contact. */
static void on_publish(struct mosquitto *mosq, void *obj, int mid)
{
    (void)mosq; (void)obj; (void)mid;
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    g_cloud_last_ack_ms = (long long)ts.tv_sec * 1000LL + ts.tv_nsec / 1000000;
}

static void on_disconnect(struct mosquitto *mosq, void *obj, int rc)
{
    (void)mosq; (void)obj;
    g_mqtt_connected = false;
    syslog(LOG_WARNING, "MQTT disconnected (rc=%d) — buffering to SQLite", rc);
}

static void on_message(struct mosquitto *mosq, void *obj,
                       const struct mosquitto_message *msg)
{
    (void)obj;
    // Shadow module handles all $aws/things/<thing>/shadow/<type> topics
    if (shadow_on_message(mosq, msg->topic, msg->payload, msg->payloadlen))
        return;
    /* No other inbound topics expected */
}

static void on_log(struct mosquitto *mosq, void *obj, int level, const char *str)
{
    (void)mosq; (void)obj; (void)level;
    syslog(LOG_DEBUG, "mosquitto: %s", str);
}

/* ── MQTT network loop ───────────────────────────────────────────────────── */
/* Our own thread instead of mosquitto_loop_start(): libmosquitto's
 * loop_forever() gives up for good on any TLS-level error (it treats errno
 * EPROTO as fatal), which ends its thread and leaves the link down until the
 * agent restarts. That happens on a fresh slot, whose clock starts at the
 * image build date: the broker cert looks not-yet-valid until NTP fixes the
 * clock a second later. Here every failure retries with back-off, reset once
 * a CONNACK arrives. Publishes from the main thread wake the 1 s select via
 * mosquitto_threaded_set(). */
static pthread_t g_mqtt_thread;

static void *mqtt_loop(void *arg)
{
    (void)arg;
    int delay_s = MQTT_RECONNECT_MIN_S;

    while (g_running) {
        int rc = mosquitto_loop(g_mosq, 1000, 1);
        if (rc == MOSQ_ERR_SUCCESS) {
            if (g_mqtt_connected) delay_s = MQTT_RECONNECT_MIN_S;
            continue;
        }
        syslog(LOG_INFO, "MQTT link down (%s) — retrying in %d s",
               mosquitto_strerror(rc), delay_s);
        for (int slept = 0; slept < delay_s && g_running; slept++)
            sleep(1);
        if (!g_running) break;
        delay_s *= 2;
        if (delay_s > MQTT_RECONNECT_MAX_S) delay_s = MQTT_RECONNECT_MAX_S;
        mosquitto_reconnect_async(g_mosq);
    }
    return NULL;
}

/* ── Modbus read ─────────────────────────────────────────────────────────── */
/* Registers come in a few FC03 block reads (mb_blocks.c) instead of ~40
 * single-register round trips, so a cycle takes ~0.3 s at 9600 baud rather
 * than ~1 s, and a touchscreen command waits that much less. g_snap holds the
 * last cycle's registers; telemetry thread only. */
static mbb_snap_t g_snap;

/* mbb_read_fn over libmodbus: a Modbus exception reply (e.g. 0x02 for a block
 * spanning a register older firmware lacks) is told apart from a timeout. */
static int mb_block_read(void *ctx, int addr, int n, uint16_t *dst, bool *exception)
{
    int rc = modbus_read_registers((modbus_t *)ctx, addr, n, dst);
    *exception = (rc != n) && (errno >= EMBXILFUN) && (errno <= EMBXGTAR);
    return rc;
}

/* The first required register that can't be read is treated as a link error
 * and returns -1, which drives the reconnect path in main(). */
static int modbus_read_telemetry(telemetry_t *t)
{
    int fail = -1;
    if (mbb_read_link(&g_snap, mb_block_read, g_modbus, &fail) != 0) {
        syslog(LOG_WARNING, "modbus read reg (wire %d) failed: %s",
               fail, modbus_strerror(errno));
        return -1;
    }

    #define RD(addr) (g_snap.val[(addr)])
    t->cabin_temp_f   = (int16_t)RD(REG_CABIN_TEMP_F);    /* signed degF */
    t->ext_temp_f     = (int16_t)RD(REG_EXT_TEMP_F);      /* signed degF */
    t->batt_v         = RD(REG_BATT_CV) / 100.0;
    t->batt_set_v     = RD(REG_BATT_SET_CV) / 100.0;
    t->rpm            = RD(REG_RPM);
    t->engine_hrs     = RD(REG_ENGINE_HRS);
    t->oil_hrs        = RD(REG_OIL_HRS);
    t->machine_hrs    = RD(REG_MACHINE_HRS);
    t->clmt_set_f     = RD(REG_CLMT_SET_F);
    t->oil_ok         = (uint8_t)RD(REG_OIL_OK);
    t->ignition       = (uint8_t)RD(REG_IGNITION);
    t->mode           = (uint8_t)RD(REG_MODE);
    t->error          = (uint8_t)RD(REG_ERROR);
    t->engine_status  = (uint8_t)RD(REG_ENGINE_STATUS);
    t->control_status = (uint8_t)RD(REG_CONTROL_STATUS);
    t->oil_change     = (uint8_t)RD(REG_OIL_CHANGE);
    t->fan_speed      = (uint8_t)RD(REG_FAN_SPEED);
    #undef RD

    t->ts_ms = (uint64_t)time(NULL) * 1000ULL;
    return 0;
}

/* Best-effort telemetry: Component Test diag regs, fan_auto, fw_version, and
 * the VEVOR heater block are optional. A failure here (unbound on old
 * firmware, or a transient) leaves the field at its default and never forces
 * a reconnect. */
/* Last-read "firmware has the heater coprocessor block" (regs 68..75): set by
 * modbus_read_besteffort(), consumed by the command paths so ext-only writes
 * are never attempted on older firmware. Telemetry thread only. */
static bool g_heater_ext = false;

/* External RGB light: the color the agent keeps applied (command or saved
 * file), and whether the "no external light" line was already logged. */
static led_color_t g_led_desired;
static bool g_led_absent_logged = false;
static led_hw_t g_led_prev;            /* last published LED state (led_settle) */
static int  g_led_fails = 0;           /* consecutive failed LED block reads */
static bool g_link_ok = false;         /* last main telemetry read succeeded */

/* L011 diagnostics (fw 2227..2229) sit outside the block map: one more FC03
 * read per cycle, only on coprocessor firmware, and not repeated on a G0B1
 * that refused it (pre-1.3.16) until the G0B1 firmware version changes.
 * When reg 70 offers the AUTOTERM control mode (caps bit 8, G0B1 1.3.17+),
 * the same read takes one more register, fw 2230 (applied mode). */
static heater_l011_probe_t g_l011_probe;
static heater_l011_probe_t g_mode_probe;   /* fw 2230 refused on this G0B1 */
static int      g_heater_mode = -1;        /* last fw 2230 read, -1 = none  */
static char     g_l011_fw_logged[16];
static uint16_t g_l011_reject_logged;

static void l011_diag_read(telemetry_t *t)
{
    t->l011_diag_ok = false;
    /* A read with no answer keeps the last mode, so the panel and dashboard
     * don't flip between level and setpoint over one lost reply. */
    t->heater_mode = g_heater_mode;
    if (!heater_l011_probe_due(&g_l011_probe, g_heater_ext, t->fw_version)) {
        g_heater_mode = t->heater_mode = -1;   /* no diagnostics, no mode */
        return;
    }

    bool mode_cap = (t->heater_caps & HEATER_CAP_MODE) != 0;
    int nregs = heater_l011_probe_due(&g_mode_probe, mode_cap, t->fw_version)
              ? HEATER_L011_DIAG_NREGS + 1 : HEATER_L011_DIAG_NREGS;
    uint16_t d[HEATER_L011_DIAG_NREGS + 1];
    bool exc = false;
    int rc = mb_block_read(g_modbus, REG_L011_FW_VERSION, nregs, d, &exc);
    if (rc != nregs && exc && nregs > HEATER_L011_DIAG_NREGS) {
        /* Mode offered by the L011 (0.2.4) but this G0B1 has no fw 2230,
         * e.g. a G0B1 rolled back under a newer L011: read the diagnostics
         * alone, and don't ask for 2230 again until the G0B1 changes. */
        heater_l011_probe_note(&g_mode_probe, true, t->fw_version);
        syslog(LOG_WARNING, "heater: caps 0x%04x offer a control mode but G0B1 fw %u "
               "has no reg 2230; mode not shown", t->heater_caps, t->fw_version);
        g_heater_mode = t->heater_mode = -1;
        nregs = HEATER_L011_DIAG_NREGS;
        exc = false;
        rc = mb_block_read(g_modbus, REG_L011_FW_VERSION, nregs, d, &exc);
    }
    if (rc != nregs) {
        if (exc) {
            heater_l011_probe_note(&g_l011_probe, true, t->fw_version);
            syslog(LOG_INFO, "heater: G0B1 fw %u has no L011 diagnostics (regs 2227..2229)",
                   t->fw_version);
        }
        return;   /* no answer: try again next cycle */
    }
    heater_l011_probe_note(&g_l011_probe, false, t->fw_version);
    if (nregs > HEATER_L011_DIAG_NREGS) {
        heater_l011_probe_note(&g_mode_probe, false, t->fw_version);
        /* 2230 reads 0 while the L011 is unidentified or faulted: only an
         * identified, healthy L011's reading replaces the last good mode. */
        int m = heater_mode_next(g_heater_mode,
                                 d[REG_L011_FW_VERSION - REG_L011_FW_VERSION],
                                 d[REG_L011_FW_BUILD   - REG_L011_FW_VERSION],
                                 t->heater_flags,
                                 d[REG_HEATER_MODE     - REG_L011_FW_VERSION]);
        if (m != g_heater_mode && m >= 0)
            syslog(LOG_INFO, "heater: control mode %s", heater_mode_name(t->heater_caps, m));
        g_heater_mode = t->heater_mode = m;
    }
    t->l011_diag_ok    = true;
    t->l011_fw_version = d[REG_L011_FW_VERSION - REG_L011_FW_VERSION];
    t->l011_fw_build   = d[REG_L011_FW_BUILD   - REG_L011_FW_VERSION];
    t->l011_reject     = d[REG_L011_REJECT     - REG_L011_FW_VERSION];

    char fw[16];
    heater_l011_fw_str(t->l011_fw_version, t->l011_fw_build, fw, sizeof(fw));
    if (fw[0] && strcmp(fw, g_l011_fw_logged) != 0)
        syslog(LOG_INFO, "heater: L011 firmware %s", fw);
    if (fw[0]) snprintf(g_l011_fw_logged, sizeof(g_l011_fw_logged), "%s", fw);
    if (t->l011_reject != g_l011_reject_logged && t->l011_reject != 0)
        syslog(LOG_WARNING, "heater: L011 loader entry refused (code %u: %s)",
               t->l011_reject, heater_l011_reject_name(t->l011_reject));
    g_l011_reject_logged = t->l011_reject;
}

static void modbus_read_besteffort(telemetry_t *t)
{
    mbb_read_optional(&g_snap, mb_block_read, g_modbus);
    #define BE(addr, dflt) mbb_get(&g_snap, (addr), (dflt))

    t->diag_mode    = (uint8_t)BE(REG_DIAG_MODE,   0);
    t->diag_outputs =          BE(REG_DIAG_STATUS, 0);
    t->fan_auto     = BE(REG_FAN_AUTO, 0) ? true : false;
    t->fw_version   =          BE(REG_FW_VERSION,  0);

    /* VEVOR heater block (fw regs 53..67) — absent on firmware without the
     * heater feature (the block read fails with exception 0x02). */
    bool heater_ok = mbb_ok(&g_snap, REG_HEATER_STATE);
    t->heater_state = BE(REG_HEATER_STATE, 0);
    /* Extended block (coprocessor firmware), read only when the heater block
     * answered. Its type register also gates heater_present: on that firmware
     * reg 55 always answers, so presence means "a heater type is detected"
     * (heater_present_from). */
    bool ext_ok = heater_ok && mbb_ok(&g_snap, REG_HEATER_TYPE);
    t->heater_type = ext_ok ? BE(REG_HEATER_TYPE, 0) : 0;
    bool ext_refused = mbb_refused(&g_snap, REG_HEATER_STATE) ||
                       (heater_ok && mbb_refused(&g_snap, REG_HEATER_TYPE));
    t->heater_ext          = ext_ok;
    /* For the command paths and the heater keepalive: sticky across a read
     * with no answer (one RS-485 glitch must not switch the keepalive off for
     * a whole poll and trip the G0B1's 5 s stop); cleared only when the
     * firmware answers that it has no such register. */
    g_heater_ext = heater_ext_next(g_heater_ext, ext_ok, ext_refused);
    t->heater_present      = heater_present_from(heater_ok, ext_ok, t->heater_type);
    if (ext_ok) {
        t->heater_setpoint_c   = BE(REG_HEATER_SETPOINT_C, 20);
        t->heater_caps         = BE(REG_HEATER_CAPS,       0);
        t->heater_phase        = BE(REG_HEATER_PHASE,      0);
        t->heater_vendor_state = BE(REG_HEATER_VENDOR_ST,  0);
        t->heater_cmd_result   = BE(REG_HEATER_COMMAND,    0);
    }
    t->heater_request      = BE(REG_HEATER_REQUEST,     0);
    t->heater_target_level = BE(REG_HEATER_LEVEL,       0);
    t->heater_active_level = BE(REG_HEATER_ACTIVE_LVL,  0);
    t->heater_error        = BE(REG_HEATER_ERROR,       0);
    t->heater_supply_mv    = BE(REG_HEATER_SUPPLY_MV,   0);
    t->heater_fan_rpm      = BE(REG_HEATER_FAN_RPM,     0);
    t->heater_pump_hz_x10  = BE(REG_HEATER_PUMP_HZ_X10, 0);
    t->heater_exchanger    = BE(REG_HEATER_EXCH_RAW,    0);
    t->heater_state_secs   = BE(REG_HEATER_STATE_SECS,  0);
    t->heater_age_ms       = BE(REG_HEATER_AGE_MS,      0);
    t->heater_flags        = BE(REG_HEATER_FLAGS,       0);
    t->heater_valid_frames = BE(REG_HEATER_VALID_FR,    0);
    t->heater_csum_fail    = BE(REG_HEATER_CSUM_FAIL,   0);
    t->heater_xport_err    = BE(REG_HEATER_XPORT_ERR,   0);
    #undef BE

    l011_diag_read(t);

    /* External RGB light (fw 76..79): one block. Older firmware answers with
     * an exception, which only means "not present" -- never a link failure,
     * so no reconnect. */
    t->led.read_ok = mbb_ok(&g_snap, REG_LED_RED);
    if (t->led.read_ok) {
        t->led.r      = g_snap.val[REG_LED_RED];
        t->led.g      = g_snap.val[REG_LED_GREEN];
        t->led.b      = g_snap.val[REG_LED_BLUE];
        t->led.status = g_snap.val[REG_LED_STATUS];
    }
}

/* ── JSON payload builders ───────────────────────────────────────────────── */

/* Map the STM32 flash task's lifecycle status to the apu_flash_state string the
 * dashboard's apuFlashStateLabel() expects: idle | flashing | done | failed.
 * (stu_status_str()'s vocabulary — available/ok/disabled — is the internal one;
 * this is the UI-facing subset.) */
static const char *apu_flash_state_str(stu_status_t s)
{
    switch (s) {
        case STU_FLASHING: return "flashing";
        case STU_OK:       return "done";
        case STU_FAILED:   return "failed";
        default:           return "idle";   /* IDLE / AVAILABLE / DISABLED */
    }
}

/* Current offer for the panel, re-evaluated against live busy state. */
static ota_offer_t ota_current_offer(void)
{
    char running[32], st[64];
    running_version(running, sizeof(running));
    read_ota_status(st, sizeof(st));
    return ota_decide(running, g_ota_latest, ota_status_busy(st),
                      stm32_flash_status() == STU_FLASHING);
}

static void ota_install_request(const char *version)
{
    if (strcmp(version, g_ota_latest) != 0 || !ota_ver_valid(version)) {
        syslog(LOG_WARNING, "ota: panel install of '%s' refused — not offered", version);
        snprintf(g_ota_check_state, sizeof(g_ota_check_state), "failed: not offered");
        return;
    }
    ota_offer_t o = ota_current_offer();
    if (o != OTA_OFFER_AVAILABLE) {
        syslog(LOG_WARNING, "ota: panel install of %s refused — %s", version,
               o == OTA_OFFER_BLOCKED_BUSY ? "busy" : "not newer");
        snprintf(g_ota_check_state, sizeof(g_ota_check_state),
                 o == OTA_OFFER_BLOCKED_BUSY ? "failed: busy" : "failed: not offered");
        return;
    }
    syslog(LOG_INFO, "ota: panel install of %s", version);
    /* The technician's choice supersedes any older dashboard push still
     * pending (e.g. one whose download failed): otherwise it re-fires after
     * the reboot and silently downgrades the unit. */
    shadow_drop_firmware_target();
    ota_trigger(version);
}

static cJSON *telemetry_object(const telemetry_t *t)
{
    cJSON *root = cJSON_CreateObject();
    cJSON_AddStringToObject(root, "unit",             g_unit_serial);
    cJSON_AddNumberToObject(root, "ts",               (double)t->ts_ms);

    /* live sensors */
    cJSON_AddNumberToObject(root, "cabin_temp_f",     t->cabin_temp_f);
    cJSON_AddNumberToObject(root, "ext_temp_f",       t->ext_temp_f);
    cJSON_AddNumberToObject(root, "batt_v",           t->batt_v);
    cJSON_AddNumberToObject(root, "rpm",              t->rpm);
    cJSON_AddBoolToObject  (root, "oil_ok",           t->oil_ok);
    cJSON_AddBoolToObject  (root, "ignition",         t->ignition);

    /* mode + status (string label + raw enum) */
    cJSON_AddStringToObject(root, "mode",             mode_name(t->mode));
    cJSON_AddNumberToObject(root, "mode_n",           t->mode);
    cJSON_AddStringToObject(root, "engine_status",    status_name(t->engine_status));
    cJSON_AddNumberToObject(root, "engine_status_n",  t->engine_status);
    cJSON_AddStringToObject(root, "control_status",   status_name(t->control_status));
    cJSON_AddNumberToObject(root, "control_status_n", t->control_status);
    cJSON_AddStringToObject(root, "error",            error_name(t->error));
    cJSON_AddNumberToObject(root, "error_n",          t->error);
    cJSON_AddStringToObject(root, "oil_change",       oil_change_name(t->oil_change));
    cJSON_AddNumberToObject(root, "oil_change_n",     t->oil_change);

    /* runtime hours + setpoints */
    cJSON_AddNumberToObject(root, "engine_hrs",       t->engine_hrs);
    cJSON_AddNumberToObject(root, "oil_hrs",          t->oil_hrs);
    cJSON_AddNumberToObject(root, "machine_hrs",      t->machine_hrs);
    cJSON_AddNumberToObject(root, "clmt_setpoint_f",  t->clmt_set_f);
    cJSON_AddNumberToObject(root, "batt_setpoint_v",  t->batt_set_v);
    cJSON_AddNumberToObject(root, "fan_speed",        t->fan_speed);
    cJSON_AddBoolToObject  (root, "fan_auto",         t->fan_auto);
    cJSON_AddBoolToObject  (root, "diag_active",  t->diag_mode != 0);
    cJSON_AddNumberToObject(root, "diag_outputs", t->diag_outputs);
    cJSON_AddNumberToObject(root, "apu_fw_version", t->fw_version);
    cJSON_AddStringToObject(root, "stm32_update_status", stu_status_str(stm32_flash_status()));
    cJSON_AddNumberToObject(root, "stm32_update_pct", stm32_flash_status_pct());
    /* APU-controller firmware OTA, for the dashboard FirmwareTab: the bundled
     * image's encoded version (0 -> shown as "—" when no manifest is bundled)
     * and the flash lifecycle mapped to the frontend's apuFlashStateLabel()
     * vocabulary (idle | flashing | done | failed). */
    cJSON_AddNumberToObject(root, "apu_bundled_fw_version", stm32_flash_bundled_ver_enc());
    cJSON_AddStringToObject(root, "apu_flash_state", apu_flash_state_str(stm32_flash_status()));

    /* VEVOR heater (best-effort; heater_present=false on firmware without
     * the block — every heater register then reads its zero default). */
    cJSON_AddBoolToObject  (root, "heater_present",       t->heater_present);
    cJSON_AddStringToObject(root, "heater_state",         heater_state_name(t->heater_state));
    cJSON_AddNumberToObject(root, "heater_target_level",  t->heater_target_level);
    cJSON_AddNumberToObject(root, "heater_active_level",  t->heater_active_level);
    cJSON_AddNumberToObject(root, "heater_error",         t->heater_error);
    cJSON_AddNumberToObject(root, "heater_supply_v",      heater_supply_volts(t->heater_supply_mv));
    cJSON_AddNumberToObject(root, "heater_fan_rpm",       t->heater_fan_rpm);
    cJSON_AddNumberToObject(root, "heater_pump_hz",       heater_pump_hz(t->heater_pump_hz_x10));
    cJSON_AddNumberToObject(root, "heater_exchanger",     t->heater_exchanger);
    cJSON_AddNumberToObject(root, "heater_state_seconds", t->heater_state_secs);
    cJSON_AddNumberToObject(root, "heater_age_ms",        t->heater_age_ms);
    cJSON_AddNumberToObject(root, "heater_flags",         t->heater_flags);
    cJSON_AddBoolToObject  (root, "heater_safe_off",
        heater_safe_off(t->heater_flags));
    cJSON_AddBoolToObject  (root, "heater_comms_ok",
        heater_comms_ok(t->heater_flags));
    cJSON_AddNumberToObject(root, "heater_valid_frames",      t->heater_valid_frames);
    cJSON_AddNumberToObject(root, "heater_checksum_failures", t->heater_csum_fail);
    cJSON_AddNumberToObject(root, "heater_transport_errors",  t->heater_xport_err);
    /* Extended keys only on coprocessor firmware: old payloads stay identical. */
    if (t->heater_ext) {
        char vs[8];
        heater_vendor_state_str(t->heater_vendor_state, vs, sizeof(vs));
        cJSON_AddStringToObject(root, "heater_type",         heater_type_name(t->heater_type));
        cJSON_AddStringToObject(root, "heater_phase",        heater_phase_name(t->heater_phase));
        cJSON_AddStringToObject(root, "heater_control",
                                heater_control_name(t->heater_caps, t->heater_mode));
        /* Only where the mode is selectable (AUTOTERM, G0B1 1.3.17+) and read. */
        const char *mode = heater_mode_name(t->heater_caps, t->heater_mode);
        if (mode) cJSON_AddStringToObject(root, "heater_mode", mode);
        cJSON_AddNumberToObject(root, "heater_setpoint_f",   heater_c_to_f(t->heater_setpoint_c));
        cJSON_AddStringToObject(root, "heater_vendor_state", vs);
        cJSON_AddBoolToObject  (root, "heater_fault",        t->heater_phase == HEATER_PHASE_FAULT);
        cJSON_AddNumberToObject(root, "heater_cmd_result",   t->heater_cmd_result);
    }
    /* L011 diagnostics only when the G0B1 (1.3.16+) answered them; no version
     * key while the L011 is unidentified or in its loader (both words 0). */
    if (t->l011_diag_ok) {
        char fw[16];
        heater_l011_fw_str(t->l011_fw_version, t->l011_fw_build, fw, sizeof(fw));
        if (fw[0]) cJSON_AddStringToObject(root, "heater_l011_fw", fw);
        cJSON_AddNumberToObject(root, "heater_l011_reject", t->l011_reject);
    }

    return root;
}

/* Telemetry published to AWS. */
static char *build_telemetry_json(const telemetry_t *t)
{
    cJSON *root = telemetry_object(t);
    char *json = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    return json;
}

/* latest.json for gobi-ui: the telemetry plus the cloud link state, which only
 * means something locally (a message that reached AWS was connected by
 * definition), so it is not part of the published telemetry. */
static char *build_latest_json(const telemetry_t *t)
{
    cJSON *root = telemetry_object(t);
    cJSON_AddBoolToObject  (root, "cloud_connected",   g_mqtt_connected);
    cJSON_AddNumberToObject(root, "cloud_last_ack_ms", (double)g_cloud_last_ack_ms);
    /* External RGB light: local only (not in the MQTT telemetry). */
    cJSON_AddBoolToObject  (root, "led_present", led_present(&t->led));
    cJSON_AddBoolToObject  (root, "led_ok",      (t->led.status & LED_ST_APPLY_OK) != 0);
    cJSON_AddNumberToObject(root, "led_r",       t->led.r);
    cJSON_AddNumberToObject(root, "led_g",       t->led.g);
    cJSON_AddNumberToObject(root, "led_b",       t->led.b);
    /* System-update progress so the screen can show an "updating, don't power
     * off" notice (the dashboard gets the same line via reported.ota_status). */
    char ota[64];
    read_ota_status(ota, sizeof(ota));
    cJSON_AddStringToObject(root, "ota_status", ota[0] ? ota : "idle");
    /* On-panel software update state (Maintenance → Software Update). */
    {
        char running[32];
        running_version(running, sizeof(running));
        cJSON_AddStringToObject(root, "ota_running",     running);
        cJSON_AddStringToObject(root, "ota_latest",      g_ota_latest);
        cJSON_AddStringToObject(root, "ota_available",
            ota_current_offer() == OTA_OFFER_AVAILABLE ? g_ota_latest : "");
        cJSON_AddStringToObject(root, "ota_check_state", g_ota_check_state);
        cJSON_AddNumberToObject(root, "ota_check_ts",    (double)g_ota_check_ts);
    }
    char *json = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    return json;
}

static char *build_fault_json(const telemetry_t *t)
{
    cJSON *root = cJSON_CreateObject();
    cJSON_AddStringToObject(root, "unit",    g_unit_serial);
    cJSON_AddNumberToObject(root, "ts",      (double)t->ts_ms);
    cJSON_AddStringToObject(root, "error",   error_name(t->error));
    cJSON_AddNumberToObject(root, "error_n", t->error);
    cJSON_AddStringToObject(root, "status",  status_name(t->control_status));

    char *json = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    return json;
}

/* ── Live snapshot for the local display ─────────────────────────────────────
 * Write the latest telemetry JSON to LATEST_JSON_PATH atomically (temp + rename)
 * every cycle, whether or not it was published to MQTT. gobi-ui reads this file
 * so the on-screen values are live even while the device is online (the SQLite
 * buffer only holds rows when offline). Best-effort: a failed write never
 * disrupts telemetry. */
static void write_latest_snapshot(const char *payload)
{
    char tmp[80];
    snprintf(tmp, sizeof(tmp), "%s.tmp", LATEST_JSON_PATH);
    FILE *f = fopen(tmp, "w");
    if (!f) return;
    fputs(payload, f);
    fclose(f);
    if (rename(tmp, LATEST_JSON_PATH) != 0)
        unlink(tmp);
}

/* ── Local control channel (gobi-ui -> Modbus writes) ────────────────────────
 * Apply any command the touchscreen dropped at COMMAND_JSON_PATH, then remove
 * it. Called from the telemetry thread so the libmodbus context is never
 * touched concurrently. Register numbers are 1-based; the wire address is
 * (reg - 1). Best-effort: a bad file or a failed write is logged and the file
 * removed so it can't wedge the queue.
 *
 * Retried a few times on failure: this 9600 RS-485 bus has a documented
 * transient self-echo / idle-gap-framing glitch (the same class that bit the
 * STM32 bootloader INFO/VERIFY handshakes), and the local command-file callers
 * are fire-and-forget, so a single dropped write would silently lose an
 * operator action — e.g. a Home AUTO tap not starting the APU (first-tap miss;
 * the second tap "works" only because it retries). modbus_flush() drains any
 * stale/late RX between attempts so the retry starts on a clean bus.
 *
 * Returns 0 on a successful write (on any attempt), -1 if all attempts fail,
 * 1 (HEATER_WR_REFUSED) if the firmware answered with an illegal
 * function/address/value exception. A refusal is the firmware's answer, not
 * a lost frame, so it is not retried.
 * The local command-file callers below still ignore this (fire-and-forget);
 * the shadow heater apply path uses it to decide whether to ack the pending
 * command or leave it pending for a retry next cycle. */
#define MB_WRITE_ATTEMPTS 3   /* 1 initial + 2 retries */
static int mb_write_reg(int reg1based, int value, const char *what)
{
    int attempt;
    for (attempt = 1; attempt <= MB_WRITE_ATTEMPTS; attempt++) {
        if (modbus_write_register(g_modbus, reg1based - 1, value) == 1) {
            if (attempt == 1)
                syslog(LOG_INFO, "control: %s -> reg %d = %d", what, reg1based, value);
            else
                syslog(LOG_INFO, "control: %s -> reg %d = %d (ok on attempt %d)",
                       what, reg1based, value, attempt);
            return 0;
        }
        if (errno == EMBXILFUN || errno == EMBXILADD || errno == EMBXILVAL) {
            syslog(LOG_WARNING, "control: %s -> reg %d = %d refused by firmware: %s",
                   what, reg1based, value, modbus_strerror(errno));
            return HEATER_WR_REFUSED;
        }
        syslog(LOG_WARNING, "control: %s write reg %d failed (attempt %d/%d): %s",
               what, reg1based, attempt, MB_WRITE_ATTEMPTS, modbus_strerror(errno));
        if (attempt < MB_WRITE_ATTEMPTS)
            modbus_flush(g_modbus);   /* drain stale RX (self-echo) before retry */
    }
    return -1;
}

/* Host-owned heater settings (heater_host.h): the level/setpoint/mode the
 * last accepted command wrote, kept on /data and written back after a G0B1
 * reboot (it boots with level 1, 20 C, temperature mode). Telemetry thread
 * only. */
static heater_host_t g_host;

static void heater_host_desc(const heater_host_settings_t *s, char *buf, size_t len)
{
    char lv[8] = "-", sp[8] = "-";
    if (s->level > 0) snprintf(lv, sizeof lv, "%d", s->level);
    if (s->setpoint_c > 0) snprintf(sp, sizeof sp, "%d", s->setpoint_c);
    const char *md = s->mode == HEATER_MODE_POWER ? "power"
                   : s->mode == HEATER_MODE_TEMPERATURE ? "temperature" : "-";
    snprintf(buf, len, "level %s, setpoint %s C, mode %s", lv, sp, md);
}

static void heater_host_persist(void)
{
    const char *p = state_write_path(HEATER_HOST_SHARED, HEATER_HOST_LEGACY);
    if (heater_host_save(p, &g_host.want) != 0) {
        syslog(LOG_WARNING, "heater: could not save host settings to %s", p);
        return;
    }
    state_retire_legacy(p, HEATER_HOST_LEGACY);
}

static void heater_host_load_saved(void)
{
    heater_host_settings_t s;
    const char *p = state_read_path(HEATER_HOST_SHARED, HEATER_HOST_LEGACY);
    bool ok = heater_host_load(p, &s);
    heater_host_init(&g_host, ok ? &s : NULL);
    if (ok) {
        char d[64];
        heater_host_desc(&g_host.want, d, sizeof d);
        syslog(LOG_INFO, "heater: host settings %s from %s", d, p);
    }
}

/* Heater command writer (shadow desired.heater via heater_cmd_apply() and
 * panel command.json): one register write via mb_write_reg(); an accepted
 * level/setpoint/mode becomes the host setting. */
static int heater_mb_write(int reg, int value, const char *what, void *ctx)
{
    (void)ctx;
    int r = mb_write_reg(reg, value, what);
    if (heater_host_note_write(&g_host, reg, value, r)) heater_host_persist();
    return r;
}

/* Once per good poll on coprocessor firmware: seed host settings not known
 * yet from the readback, and write them back when the G0B1 lost them (agent
 * start, APU link back, 54/69 readback differs, retry). Never reg 53/75. */
static void heater_host_tick(const telemetry_t *t)
{
    if (!t->heater_ext) return;
    heater_host_readback_t rb = {
        .level      = t->heater_target_level,
        .setpoint_c = (int16_t)t->heater_setpoint_c,
        .mode       = t->heater_mode,
        .caps       = t->heater_caps,
    };
    char d[64];
    if (heater_host_adopt(&g_host, &rb)) {
        heater_host_desc(&g_host.want, d, sizeof d);
        syslog(LOG_INFO, "heater: host settings seeded from the G0B1: %s", d);
        heater_host_persist();
    }
    shadow_heater_cmd_t hc;
    unsigned seq;
    bool pending = shadow_peek_heater_cmd(&hc, &seq);
    heater_write_t w[HEATER_HOST_MAX_WRITES];
    heater_host_reason_t why;
    int n = heater_host_plan(&g_host, &rb, pending, mono_ms(), w, &why);
    if (n == 0) return;
    heater_host_desc(&g_host.want, d, sizeof d);
    syslog(LOG_INFO, "heater: re-asserting host settings (%s): %s; G0B1 had level %d, setpoint %d C",
           heater_host_reason_name(why), d, rb.level, rb.setpoint_c);
    int res[HEATER_HOST_MAX_WRITES];
    bool lost = false;
    for (int i = 0; i < n; i++) {
        /* After a write with no answer the rest waits for the retry. */
        res[i] = lost ? HEATER_WR_SKIPPED : mb_write_reg(w[i].reg, w[i].value, w[i].what);
        if (res[i] == HEATER_WR_FAILED) lost = true;
    }
    heater_host_done(&g_host, w, res, n, mono_ms());
}

/* Heater tick, every HEATER_TICK_MS from the wait loop. Delivers a pending
 * remote heater command while the APU link is up (heater_cmd.h: ON at most
 * once, STOP at least once, stale ON dropped), or else reads one register as
 * a keepalive.
 * The keepalive matters because the G0B1 (1.3.x heater client) stops the
 * heater after HEATER_CORTEX_FRESH_MS = 5 s without a good Modbus answer,
 * and telemetry polls are poll_interval_s (5..60 s) apart, so the poll alone
 * always leaves a gap of 5 s or more. Only on firmware with the coprocessor
 * block (g_heater_ext), which is where that stop lives.
 * It also runs while the link is marked down: one failed telemetry read
 * drops the whole cycle (1 s timeout + 2 s reconnect sleep + the wait), so
 * without a probe a single RS-485 glitch would trip the G0B1's stop. A good
 * probe marks the link up again, so a pending STOP is retried within ~1 s.
 * Cost on a dead bus is bounded: after HEATER_TICK_MAX_FAILS ticks with no
 * answer (a command write with no answer, which mb_write_reg already tried 3
 * times, leaves one more probe), ticks pause until the next good telemetry
 * read. */
static unsigned g_heater_tick_fails;   /* reset by a good telemetry read */

static void heater_tick(void)
{
    if (g_heater_tick_fails >= HEATER_TICK_MAX_FAILS) return;
    if (g_link_ok) {
        heater_apply_t r = heater_cmd_apply(g_heater_ext, mono_ms(), heater_mb_write, NULL);
        if (r == HEATER_APPLY_LOST) {
            /* One more probe next tick: if the bus answers, carry on (the
             * keepalive must not stop for a whole poll over one lost reply);
             * if not, ticks pause until the next good poll. */
            heater_host_note_link_down(&g_host);
            g_heater_tick_fails = HEATER_TICK_MAX_FAILS - 1u;
            g_link_ok = false;
            return;
        }
        if (r == HEATER_APPLY_ANSWERED) {
            g_heater_tick_fails = 0;
            return;
        }
    }
    if (!g_heater_ext) return;
    uint16_t flags;
    if (modbus_read_registers(g_modbus, REG_HEATER_FLAGS, 1, &flags) == 1) {
        if (!g_link_ok) syslog(LOG_INFO, "heater keepalive: APU answering again");
        g_heater_tick_fails = 0;
        g_link_ok = true;
        return;
    }
    modbus_flush(g_modbus);
    /* A G0B1 reboot can fall between two polls: the keepalive sees it. */
    heater_host_note_link_down(&g_host);
    if (++g_heater_tick_fails >= HEATER_TICK_MAX_FAILS) {
        syslog(LOG_WARNING, "heater keepalive: %u reads failed (%s), paused until next poll",
               g_heater_tick_fails, modbus_strerror(errno));
        g_link_ok = false;
    }
}

/* Write the external light's color (fw 76..78) in one request, retrying like
 * mb_write_reg(). On success re-read 76..79 into *readback so the caller sees
 * the applied color. Returns 0 on success, -1 if all attempts fail. */
static int mb_write_led(const led_color_t *c, led_hw_t *readback)
{
    uint16_t vals[3] = { c->r, c->g, c->b };
    int attempt;
    for (attempt = 1; attempt <= MB_WRITE_ATTEMPTS; attempt++) {
        if (modbus_write_registers(g_modbus, REG_LED_RED, 3, vals) == 3) {
            syslog(LOG_DEBUG, "control: led_rgb -> %u,%u,%u%s",
                   c->r, c->g, c->b, attempt > 1 ? " (retried)" : "");
            uint16_t lv[4];
            if (readback && modbus_read_registers(g_modbus, REG_LED_RED, 4, lv) == 4) {
                readback->read_ok = true;
                readback->r = lv[0]; readback->g = lv[1];
                readback->b = lv[2]; readback->status = lv[3];
            }
            return 0;
        }
        syslog(LOG_WARNING, "control: led_rgb write failed (attempt %d/%d): %s",
               attempt, MB_WRITE_ATTEMPTS, modbus_strerror(errno));
        if (attempt < MB_WRITE_ATTEMPTS)
            modbus_flush(g_modbus);
    }
    return -1;
}

/* Log "no external light" once until a light is seen again. */
static void led_note_absent(void)
{
    if (g_led_absent_logged) return;
    g_led_absent_logged = true;
    syslog(LOG_INFO, "led: no external light reported; color kept for later");
}

/* Load the saved color: first file led_parse_saved accepts wins. */
static void led_load_saved(void)
{
    const char *paths[2] = { LED_SAVED_PATH, LED_SAVED_FALLBACK };
    for (int i = 0; i < 2; i++) {
        char buf[256];
        FILE *f = fopen(paths[i], "r");
        if (!f) continue;
        size_t n = fread(buf, 1, sizeof buf - 1, f);
        fclose(f);
        buf[n] = '\0';
        led_color_t c;
        if (led_parse_saved(buf, &c)) {
            g_led_desired = c;
            syslog(LOG_INFO, "led: saved color %u,%u,%u from %s", c.r, c.g, c.b, paths[i]);
            return;
        }
    }
}

static void apply_command_file(void)
{
    char buf[1024];
    long n = cmdfile_take(COMMAND_JSON_PATH, buf, sizeof buf);
    if (n <= 0) return;   /* no pending command (the common case) */

    cJSON *root = cJSON_Parse(buf);
    if (!root) {
        syslog(LOG_WARNING, "control: bad command JSON, ignoring: %s", buf);
        return;
    }

    /* mode: off|climate|battery -> reg 10 = 0|1|2 */
    const cJSON *mode = cJSON_GetObjectItemCaseSensitive(root, "mode");
    if (cJSON_IsString(mode) && mode->valuestring) {
        int v = -1;
        if      (strcmp(mode->valuestring, "off")     == 0) v = 0;
        else if (strcmp(mode->valuestring, "climate") == 0) v = 1;
        else if (strcmp(mode->valuestring, "battery") == 0) v = 2;
        if (v >= 0) mb_write_reg(10, v, "mode");
        else syslog(LOG_WARNING, "control: unknown mode '%s'", mode->valuestring);
    }

    /* setpoint_f -> reg 14 (climate temp, degF) */
    const cJSON *sp = cJSON_GetObjectItemCaseSensitive(root, "setpoint_f");
    if (cJSON_IsNumber(sp))
        mb_write_reg(14, (int)sp->valuedouble, "setpoint");

    /* fan percent 0..100 (0 = off) -> reg 12 (evap fan speed) */
    const cJSON *fan = cJSON_GetObjectItemCaseSensitive(root, "fan");
    if (cJSON_IsNumber(fan)) {
        int v = (int)fan->valuedouble;
        if (v >= 0 && v <= 100) mb_write_reg(12, v, "fan");
    }

    /* fan_auto: 0|1 -> reg 9 (auto-fan flag) */
    const cJSON *fan_auto = cJSON_GetObjectItemCaseSensitive(root, "fan_auto");
    if (cJSON_IsNumber(fan_auto)) {
        int v = fan_auto->valueint;
        if (v == 0 || v == 1) mb_write_reg(9, v, "fan_auto");
    }

    /* batt_setpoint centivolts (10.0-15.0 V) -> reg 13 (battery auto-charge
     * threshold; firmware auto-starts the APU to charge below this) */
    const cJSON *bsp = cJSON_GetObjectItemCaseSensitive(root, "batt_setpoint");
    if (cJSON_IsNumber(bsp)) {
        int v = (int)bsp->valuedouble;
        if (v >= 1000 && v <= 1500) mb_write_reg(13, v, "batt_setpoint");
    }

    /* reset_oil -> zero engine-oil hours (reg 20) + oil-change state (reg 18) */
    const cJSON *ro = cJSON_GetObjectItemCaseSensitive(root, "reset_oil");
    if (cJSON_IsTrue(ro)) {
        mb_write_reg(20, 0, "reset_oil_hours");
        mb_write_reg(18, 0, "reset_oil_state");
    }

    /* diag_mode: 0|1 -> reg 49 (enter/exit Component Test) */
    const cJSON *dmode = cJSON_GetObjectItemCaseSensitive(root, "diag_mode");
    if (cJSON_IsNumber(dmode)) {
        int v = (int)dmode->valuedouble;
        if (v == 0 || v == 1) mb_write_reg(49, v, "diag_mode");
    }

    /* diag_out: (index<<8)|state -> reg 50 (actuate one output) */
    const cJSON *dout = cJSON_GetObjectItemCaseSensitive(root, "diag_out");
    if (cJSON_IsNumber(dout)) {
        int v   = (int)dout->valuedouble;
        int idx = (v >> 8) & 0xFF;
        int st  = v & 0xFF;
        if (idx <= 6 && st <= 1) mb_write_reg(50, v, "diag_out");
        else syslog(LOG_WARNING, "control: bad diag_out 0x%04x", v);
    }

    /* Heater: heater_on (reg 53) / heater_level (54) / heater_setpoint_f (69,
     * as degC) / heater_clear_fault (75 = CLEAR_FAULT, never starts the
     * heater) / heater_mode ("temperature"|"power" -> fw 2230). Same planner
     * + order as the shadow path; setpoint/clear/mode only on coprocessor
     * firmware. */
    {
        const cJSON *hon = cJSON_GetObjectItemCaseSensitive(root, "heater_on");
        const cJSON *hlv = cJSON_GetObjectItemCaseSensitive(root, "heater_level");
        const cJSON *hsp = cJSON_GetObjectItemCaseSensitive(root, "heater_setpoint_f");
        const cJSON *hcf = cJSON_GetObjectItemCaseSensitive(root, "heater_clear_fault");
        const cJSON *hmd = cJSON_GetObjectItemCaseSensitive(root, "heater_mode");
        heater_write_t hw[HEATER_MAX_WRITES];
        int n = heater_plan_writes(cJSON_IsNumber(hon) ? (int)hon->valuedouble : -1,
                                   cJSON_IsNumber(hlv) ? (int)hlv->valuedouble : -1,
                                   cJSON_IsNumber(hsp) ? (int)hsp->valuedouble : -1,
                                   cJSON_IsNumber(hcf) && (int)hcf->valuedouble == 1,
                                   cJSON_IsString(hmd) ? heater_mode_parse(hmd->valuestring) : -1,
                                   g_heater_ext, hw);
        int on_val = -1, on_res = HEATER_WR_OK;
        for (int i = 0; i < n; i++) {
            int r = heater_mb_write(hw[i].reg, hw[i].value, hw[i].what, NULL);
            if (hw[i].reg == 53) { on_val = hw[i].value; on_res = r; }
        }
        /* Panel on/off is the newest request: it supersedes a remote `on`
         * still pending. ON stays at most once (never re-sent); a STOP with
         * no answer is handed to heater_tick(), which re-sends it every
         * second until the firmware answers, like a remote STOP. */
        if (on_val >= 0) {
            bool owed = on_val == 0 && on_res == HEATER_WR_FAILED;
            if (owed)
                syslog(LOG_WARNING, "control: panel heater STOP got no answer; re-sending until it does");
            shadow_local_heater_on(on_val, owed);
        }
    }

    /* led_rgb: [r,g,b] -> remember it, and apply now if a light is present */
    const cJSON *led = cJSON_GetObjectItemCaseSensitive(root, "led_rgb");
    if (led) {
        led_color_t c;
        if (led_parse_cmd(led, &c)) {
            g_led_desired = c;
            if (g_link_ok && led_present(&g_last_t.led)) {
                mb_write_led(&c, &g_last_t.led);
                char *lj = build_latest_json(&g_last_t);
                if (lj) { write_latest_snapshot(lj); free(lj); }
            } else {
                led_note_absent();
            }
        } else {
            syslog(LOG_WARNING, "control: bad led_rgb, ignoring");
        }
    }

    /* ota_check: 1 -> fetch releases/latest.json (never installs anything) */
    const cJSON *och = cJSON_GetObjectItemCaseSensitive(root, "ota_check");
    if (cJSON_IsNumber(och) && (int)och->valuedouble == 1) ota_check_start();

    /* ota_install: "N.N.N" -> only the version a successful check offered */
    const cJSON *oin = cJSON_GetObjectItemCaseSensitive(root, "ota_install");
    if (cJSON_IsString(oin) && oin->valuestring) { ota_install_request(oin->valuestring); g_ota_publish = true; }

    cJSON_Delete(root);
}

/* ── Publish or buffer ───────────────────────────────────────────────────── */
static void publish_or_buffer(const char *topic, const char *table,
                               uint64_t ts_ms, const char *payload)
{
    if (g_mqtt_connected) {
        int rc = mosquitto_publish(g_mosq, NULL, topic,
                                   (int)strlen(payload), payload,
                                   MQTT_QOS, false);
        if (rc == MOSQ_ERR_SUCCESS) return;
        syslog(LOG_WARNING, "publish failed (%d) — buffering", rc);
    }
    if (db_store(table, ts_ms, payload) != 0)
        syslog(LOG_ERR, "db_store failed for %s", table);
}

/* ── Main ────────────────────────────────────────────────────────────────── */
int main(void)
{
    /* LOG_PERROR mirrors every syslog() line to stderr. systemd captures the
     * service's stderr straight into the journal, so our operational logs
     * (Modbus, MQTT, OTA, control writes) show up under `journalctl -u
     * gobi-agent`. Without it they are lost: syslog()->/dev/log->journald is
     * broken on this image (even `logger` messages never land in the journal),
     * while stderr is captured fine — which is why only shadow.c's fprintf
     * lines were ever visible. Logging to stderr is also the idiomatic channel
     * for a systemd-managed service. */
    openlog("gobi-agent", LOG_PID | LOG_CONS | LOG_PERROR, LOG_DAEMON);
    syslog(LOG_INFO, "gobi-agent starting (agent build %s)", FIRMWARE_VERSION);

    /* libcurl (on-panel update check): global init once, before any thread
     * starts — curl_easy_init()'s lazy init is not thread-safe. */
    curl_global_init(CURL_GLOBAL_DEFAULT);

    signal(SIGTERM, handle_signal);
    signal(SIGINT,  handle_signal);
    signal(SIGCHLD, SIG_IGN);   /* auto-reap OTA child processes */

    /* ── 1. Read unit serial ─────────────────────────────────────────────── */
    if (read_unit_serial(g_unit_serial, sizeof(g_unit_serial)) != 0)
        return EXIT_FAILURE;
    syslog(LOG_INFO, "Unit: %s", g_unit_serial);
    if (board_info_load(IDENTITY_JSON_FILE, &g_board) == 0)
        syslog(LOG_INFO, "Board: %s (%s), serial %s, name from %s", g_board.model,
               g_board.board, g_board.soc_serial, g_board.name_source);
    else
        syslog(LOG_WARNING, "Cannot read %s — reporting without board info", IDENTITY_JSON_FILE);

    /* Build MQTT topic strings */
    snprintf(g_topic_telemetry, sizeof(g_topic_telemetry),
             "ecofleet/%s/telemetry", g_unit_serial);
    snprintf(g_topic_faults, sizeof(g_topic_faults),
             "ecofleet/%s/faults", g_unit_serial);

    /* ── 2. Shadow init ──────────────────────────────────────────────────── */
    /* Report the running CORTEX IMAGE version (e.g. "1.2.47" from
     * /etc/ecofleet/firmware-version) so the dashboard can compare reported vs
     * desired.firmware_target; fall back to the agent build version if the file
     * is missing. (FIRMWARE_VERSION is only the agent recipe's PV, e.g. "1.0".) */
    char reported_fw[32];
    running_version(reported_fw, sizeof(reported_fw));
    if (reported_fw[0] == '\0')
        snprintf(reported_fw, sizeof(reported_fw), "%s", FIRMWARE_VERSION);
    syslog(LOG_INFO, "cortex image version: %s", reported_fw);
    if (shadow_init(g_unit_serial, reported_fw, on_shadow_config, NULL) != 0)
        syslog(LOG_ERR, "shadow_init failed — continuing without shadow support");

    /* ── 3. SQLite ───────────────────────────────────────────────────────── */
    if (db_init() != 0)
        return EXIT_FAILURE;

    /* ── 4. Modbus ───────────────────────────────────────────────────────── */
    g_modbus = modbus_new_rtu(g_modbus_device, MODBUS_BAUD,
                              MODBUS_PARITY, MODBUS_DATA_BITS, MODBUS_STOP_BITS);
    if (!g_modbus) {
        syslog(LOG_ERR, "modbus_new_rtu: %s", modbus_strerror(errno));
        return EXIT_FAILURE;
    }
    modbus_set_slave(g_modbus, MODBUS_SLAVE_ID);
    struct timeval tv = { .tv_sec = MODBUS_TIMEOUT_S, .tv_usec = 0 };
    modbus_set_response_timeout(g_modbus, tv.tv_sec, tv.tv_usec);

    if (modbus_connect(g_modbus) != 0) {
        syslog(LOG_ERR, "modbus_connect %s: %s",
               g_modbus_device, modbus_strerror(errno));
        /* Non-fatal: we'll retry in the loop */
    }

    stm32_flash_task_init(g_modbus);

    /* ── 5. Mosquitto ────────────────────────────────────────────────────── */
    mosquitto_lib_init();

    char client_id[96];
    snprintf(client_id, sizeof(client_id), "gobi-apu-%s", g_unit_serial);

    g_mosq = mosquitto_new(client_id, true, NULL);
    if (!g_mosq) {
        syslog(LOG_ERR, "mosquitto_new failed");
        return EXIT_FAILURE;
    }

    /* mqtt_loop() runs the network loop and reconnects; see there. */
    mosquitto_threaded_set(g_mosq, true);

    mosquitto_connect_callback_set(g_mosq,    on_connect);
    mosquitto_disconnect_callback_set(g_mosq, on_disconnect);
    mosquitto_publish_callback_set(g_mosq,    on_publish);
    mosquitto_message_callback_set(g_mosq,    on_message);
    mosquitto_log_callback_set(g_mosq,        on_log);

    /* TLS */
    int rc = mosquitto_tls_set(g_mosq,
                               TLS_CA_FILE, NULL,
                               TLS_CERT_FILE, TLS_KEY_FILE, NULL);
    if (rc != MOSQ_ERR_SUCCESS) {
        syslog(LOG_ERR, "mosquitto_tls_set: %d", rc);
        return EXIT_FAILURE;
    }
    mosquitto_tls_opts_set(g_mosq, 1, "tlsv1.2", NULL);

    /* Connect (non-blocking — on_connect fires when ready) */
    rc = mosquitto_connect_async(g_mosq, MQTT_ENDPOINT, MQTT_PORT, MQTT_KEEPALIVE_S);
    if (rc != MOSQ_ERR_SUCCESS)
        syslog(LOG_WARNING, "Initial MQTT connect failed (%d) — will retry", rc);

    rc = pthread_create(&g_mqtt_thread, NULL, mqtt_loop, NULL);
    if (rc != 0) {
        syslog(LOG_ERR, "MQTT thread: %s", strerror(rc));
        return EXIT_FAILURE;
    }

    /* ── 6. Telemetry loop ───────────────────────────────────────────────── */
    /* Fault history store: prefer the slot-shared /data partition. */
    if (access("/data/ecofleet", W_OK) != 0) g_events_path = EVENT_LOG_FALLBACK_PATH;
    event_log_load(g_events_path, &g_events);
    syslog(LOG_INFO, "event log: %s (%d events)", g_events_path, g_events.count);

    /* Last fault code published: control_error_t, or APU_NO_REPLY_CODE. Kept
     * in a state file so a restarted agent still publishes the clear of a
     * fault raised before the restart (apu_silence.h). */
    const char *last_fault_path = access("/data/ecofleet", W_OK) == 0
                                ? LAST_FAULT_PATH : LAST_FAULT_FALLBACK_PATH;
    unsigned prev_error = last_fault_load(last_fault_path);
    uint64_t apu_down_since = mono_ms();   /* when the APU last went silent */
    led_load_saved();
    heater_host_load_saved();
    /* Cab temperature (EF-MX8MM TMP05 on CAB_TEMP; none on the dev kit).
     * Logged for now; it becomes the AUTOTERM ambient once the G0B1 has a
     * register to take it. */
    tmp05_start();

    uint64_t last_heater_tick = 0;

    while (g_running) {
        /* Read poll interval from shadow config (updated live by delta msgs) */
        const shadow_config_t *scfg = shadow_get_config();
        int poll_s = scfg->poll_interval_s;

        telemetry_t t = {0};
        if (modbus_read_telemetry(&t) == 0) {
            modbus_read_besteffort(&t);
            g_link_ok = true;
            g_heater_tick_fails = 0;
            if (shadow_note_apu_link(true, t.ts_ms))
                syslog(LOG_INFO, "APU link up");
            led_settle(&t.led, &g_led_prev, &g_led_fails);
            g_led_prev = t.led;
            /* External light: restore/keep the desired color. At most one
             * write per cycle; nothing is written while no light is present. */
            if (led_present(&t.led)) {
                g_led_absent_logged = false;
                if (led_should_write(&g_led_desired, &t.led))
                    mb_write_led(&g_led_desired, &t.led);
            } else if (g_led_desired.have) {
                led_note_absent();
            }
            /* Heater level/setpoint/mode: written back after a G0B1 reboot. */
            heater_host_tick(&t);
            /* Remote STM32 APU-firmware flash request (peek → arm → ack),
             * mirrors the apu_command idiom on this same thread. main.c re-arms
             * the flash task from the shadow desired each cycle (0 = no
             * request), so the task's arm tracks the live request; the tick
             * flashes the bundled image only when the target matches it and the
             * APU is idle. Inert until go-live: with no manifest bundled,
             * stm32_flash_bundled_ver_enc() == 0, so any target mismatches and
             * is acked-and-dropped without ever flashing. */
            char     apu_fw_tgt[32];
            unsigned apu_fw_seq = 0;
            uint16_t apu_fw_tgt_enc = 0;
            bool apu_fw_pending = shadow_peek_apu_firmware_target(
                                      apu_fw_tgt, sizeof(apu_fw_tgt), &apu_fw_seq);
            if (apu_fw_pending && !stu_parse_version(apu_fw_tgt, &apu_fw_tgt_enc)) {
                /* Unparseable target — ack-and-drop so it can't loop. */
                shadow_ack_apu_firmware_target(apu_fw_seq);
                apu_fw_pending = false;
                apu_fw_tgt_enc = 0;
            }
            stm32_flash_request(apu_fw_tgt_enc);   /* arm (0 = disarm) */

            stm32_flash_tick(t.fw_version, t.mode, t.engine_status);

            /* Resolve the request once the flash reaches a terminal outcome, or
             * when it can never apply (target != the bundled image, or the
             * device is already at/newer than it), by clearing the cloud
             * desired so it doesn't loop. A flash still waiting for the APU to
             * go idle is left armed and retried next cycle. */
            if (apu_fw_pending) {
                stu_status_t fst   = stm32_flash_status();
                uint16_t     bnd   = stm32_flash_bundled_ver_enc();
                if (fst == STU_OK || fst == STU_FAILED ||
                    apu_fw_tgt_enc != bnd ||
                    !stu_is_newer(t.fw_version, bnd)) {
                    shadow_ack_apu_firmware_target(apu_fw_seq);
                }
            }

            /* (Touchscreen commands are applied in the 200 ms wait loop below, in
             * this same thread — the libmodbus context is never touched
             * concurrently. Remote shadow commands — heater and whole-APU
             * apu_command — are applied further down in this same branch, also
             * on this thread.) */

            /* ── Telemetry publish ───────────────────────────────────────── */
            char *telem_json = build_telemetry_json(&t);
            if (telem_json) {
                publish_or_buffer(g_topic_telemetry, "telemetry", t.ts_ms, telem_json);
                free(telem_json);
            }
            g_last_t = t;                                /* for OTA-only refreshes */
            char *latest_json = build_latest_json(&t);   /* live source for gobi-ui */
            if (latest_json) {
                write_latest_snapshot(latest_json);
                free(latest_json);
            }

            /* ── Fault publish (on every change, including clear) ────────── */
            /* Publishing the transition back to "none" lets the cloud resolve
             * open faults and stop alerting; without it a cleared fault looks
             * stuck until the next change. See cloud/lambda/fault/faults.js. */
            /* Fault history: called on every reading — it compares against
             * the log's own active event, so an agent restart mid-fault adds
             * no duplicate and a fault that cleared while we were down is
             * closed on the first reading. */
            {
                event_snapshot_t es;
                memset(&es, 0, sizeof(es));
                snprintf(es.error,          sizeof(es.error),          "%s", error_name(t.error));
                snprintf(es.mode,           sizeof(es.mode),           "%s", mode_name(t.mode));
                snprintf(es.control_status, sizeof(es.control_status), "%s", status_name(t.control_status));
                snprintf(es.engine_status,  sizeof(es.engine_status),  "%s", status_name(t.engine_status));
                es.rpm            = t.rpm;
                es.batt_v         = t.batt_v;
                es.cabin_temp_f   = t.cabin_temp_f;
                es.coolant_temp_f = t.ext_temp_f;
                if (event_log_on_error(&g_events, 0, t.error, (long long)t.ts_ms, &es) &&
                    event_log_save(g_events_path, &g_events) != 0)
                    syslog(LOG_WARNING, "event log: could not save %s", g_events_path);
            }

            if (t.error != prev_error) {
                char *fault_json = build_fault_json(&t);
                if (fault_json) {
                    publish_or_buffer(g_topic_faults, "faults", t.ts_ms, fault_json);
                    free(fault_json);
                }
                if (t.error != 0)
                    syslog(LOG_WARNING, "APU error: %s (%u)", error_name(t.error), t.error);
                else
                    syslog(LOG_INFO, "APU error cleared");
                prev_error = t.error;
                if (last_fault_save(last_fault_path, prev_error) != 0)
                    syslog(LOG_WARNING, "could not save %s", last_fault_path);
            }

            /* ── Shadow reported update (existing schema, best-effort) ────── */
            /* shadow_reported_t is left unchanged in this pass; feed it the
             * closest available values from the EF-G0B1R map. */
            shadow_reported_t srep = {
                .dc_v         = t.batt_v,   /* this APU's DC rail is the battery */
                .batt_soc     = 0,          /* SOC not provided by EF-G0B1R      */
                .last_seen_ts = t.ts_ms,
            };
            strncpy(srep.apu_state, status_name(t.control_status), sizeof(srep.apu_state) - 1);
            snprintf(srep.fault, sizeof(srep.fault), "0x%04X", t.error);

            /* VEVOR heater block — mirrors build_telemetry_json()'s heater_*
             * derivations exactly (heater_level is the ACTIVE level, not the
             * target). heater_present gates whether shadow_publish_reported()
             * emits the "heater" sub-object at all — heaterless units must
             * not publish it. */
            srep.heater_present = t.heater_present;
            strncpy(srep.heater_state, heater_state_name(t.heater_state),
                    sizeof(srep.heater_state) - 1);
            srep.heater_level   = t.heater_active_level;
            srep.heater_error   = t.heater_error;
            srep.heater_fan_rpm = t.heater_fan_rpm;
            srep.heater_safe_off = heater_safe_off(t.heater_flags);
            srep.heater_comms_ok = heater_comms_ok(t.heater_flags);
            srep.heater_ext      = t.heater_ext;
            if (t.heater_ext) {
                strncpy(srep.heater_type,    heater_type_name(t.heater_type),
                        sizeof(srep.heater_type) - 1);
                strncpy(srep.heater_phase,   heater_phase_name(t.heater_phase),
                        sizeof(srep.heater_phase) - 1);
                strncpy(srep.heater_control,
                        heater_control_name(t.heater_caps, t.heater_mode),
                        sizeof(srep.heater_control) - 1);
                const char *mode = heater_mode_name(t.heater_caps, t.heater_mode);
                strncpy(srep.heater_mode, mode ? mode : "", sizeof(srep.heater_mode) - 1);
                srep.heater_setpoint_f = heater_c_to_f(t.heater_setpoint_c);
                srep.heater_fault      = (t.heater_phase == HEATER_PHASE_FAULT);
            }

            /* OTA progress/failure from the root worker (so a failed OTA shows
             * as e.g. "failed: install 1.2.48" instead of a stuck "pending"). */
            read_ota_status(srep.ota_status, sizeof(srep.ota_status));

            /* LAN addresses (WiFi / Ethernet) so the dashboard can show where
             * to reach the unit. */
            net_info_read(&srep.network);
            srep.board = g_board;

            shadow_publish_reported(g_mosq, &srep);

            /* The remote heater command (shadow desired.heater) is applied by
             * heater_tick() in the wait loop below, not here: once a second,
             * so it lands within ~1 s, and with the heater keepalive. */

            /* Whole-APU remote op-state via AWS shadow desired.apu_command
             * ("climate"|"battery"|"stop"). Same seq-guarded peek→write→ack
             * idiom as the heater block above, and the same reg-10 mode write
             * the local touchscreen makes (apply_command_file(): mode
             * off|climate|battery -> reg 10 = 0|1|2) — the firmware owns all
             * crank safety/gating. On a successful write we ack (clears the
             * pending command and nulls the cloud desired.apu_command); on a
             * failed RS-485 write we DON'T ack, so the command stays pending
             * and is retried next cycle. The seq passed to ack means a newer
             * command that landed during the (slow) write is not wiped by this
             * ack — it is retried instead.
             *
             * mode < 0 (unknown command) is defense-in-depth: apply_desired()
             * whitelists exactly the values apu_command_to_mode_reg() maps, so
             * a peeked command is normally always valid — but if that whitelist
             * and this mapping ever diverge, drop the command (with its seq) so
             * it can't wedge the loop or write an out-of-range reg-10 value. */
            char apu_cmd[sizeof(((shadow_config_t *)0)->apu_command)];
            unsigned apu_seq;
            if (shadow_peek_apu_command(apu_cmd, sizeof(apu_cmd), &apu_seq)) {
                int mode = apu_command_to_mode_reg(apu_cmd);
                if (mode < 0) {
                    syslog(LOG_WARNING,
                           "shadow: unknown apu_command '%s' — dropping", apu_cmd);
                    shadow_ack_apu_command(apu_seq);
                } else if (mb_write_reg(10, mode, "apu_command(shadow)") >= 0) {
                    /* OK or refused (exception): the firmware answered. A
                     * refused command is final, never re-sent: retried, a
                     * refused "climate" would crank the APU whenever the
                     * firmware next accepted it. No answer stays pending. */
                    shadow_ack_apu_command(apu_seq);
                }
            }

        } else {
            /* Modbus read failed — try reconnecting the serial port */
            g_link_ok = false;
            heater_host_note_link_down(&g_host);
            uint64_t mono = mono_ms();
            if (shadow_note_apu_link(false, now_ms())) {
                syslog(LOG_WARNING, "APU link down — reporting apu_link down to the shadow");
                apu_down_since = mono;
            }
            syslog(LOG_WARNING, "Modbus read failed — reconnecting...");
            modbus_close(g_modbus);
            sleep(1);
            modbus_connect(g_modbus);
            /* Probe at once: after the failed read (1 s timeout) and this
             * sleep the bus has been quiet ~2-3 s, and the G0B1 stops the
             * heater at 5 s. A good answer marks the link up again. */
            heater_tick();
            last_heater_tick = mono_ms();

            /* Keep reporting while the APU is silent. No telemetry goes out,
             * so without this the dashboard reads the whole unit as offline.
             * shadow.c leaves the APU keys out and sends apu_link "down" plus
             * a heartbeat; network, OTA status and one-shot clears still go. */
            shadow_reported_t srep = {0};
            read_ota_status(srep.ota_status, sizeof(srep.ota_status));
            net_info_read(&srep.network);
            srep.board = g_board;
            shadow_publish_reported(g_mosq, &srep);

            /* A minute of silence: raise "APU not responding" as a fault event
             * so the cloud records it and emails. The first good read then
             * publishes the APU's real code (prev_error differs), clearing it. */
            if (apu_silence_should_raise(prev_error, apu_down_since, mono)) {
                uint64_t ts = now_ms();
                char *fault_json = apu_silence_fault_json(g_unit_serial, ts);
                if (fault_json) {
                    publish_or_buffer(g_topic_faults, "faults", ts, fault_json);
                    free(fault_json);
                    syslog(LOG_WARNING, "APU silent for %u s — raised APU not responding",
                           APU_SILENT_RAISE_MS / 1000);
                    prev_error = APU_NO_REPLY_CODE;
                    if (last_fault_save(last_fault_path, prev_error) != 0)
                        syslog(LOG_WARNING, "could not save %s", last_fault_path);
                }
            }
        }

        /* Flush offline buffer in small batches each cycle */
        db_flush("telemetry", g_topic_telemetry);
        db_flush("faults",    g_topic_faults);

        /* Wait out the poll interval, but check the touchscreen command file
         * every CMD_POLL_MS so a button press lands within ~200 ms instead of
         * waiting a whole telemetry cycle. */
        for (int ms = 0; ms < poll_s * 1000 && g_running; ms += CMD_POLL_MS) {
            struct timespec nap = { 0, CMD_POLL_MS * 1000000L };
            nanosleep(&nap, NULL);
            apply_command_file();
            if (mono_ms() - last_heater_tick >= HEATER_TICK_MS) {
                heater_tick();
                last_heater_tick = mono_ms();   /* from the end: a slow tick can't chain */
            }
            /* A panel check/install changed the OTA state: publish it now from
             * the last good snapshot (zeros + ts 0 if the APU link never came
             * up — the UI shows that as stale) instead of waiting for the next
             * cycle, which never comes while the Modbus link is down. */
            {
                static ota_fetch_result_t ota_res;   /* 4 KB: off the stack */
                if (ota_fetch_take(&ota_res)) {
                    ota_check_finish(&ota_res);
                    g_ota_publish = true;
                }
            }
            if (g_ota_publish) {
                g_ota_publish = false;
                char *lj = build_latest_json(&g_last_t);
                if (lj) { write_latest_snapshot(lj); free(lj); }
            }
        }
    }

    /* ── 7. Cleanup ──────────────────────────────────────────────────────── */
    syslog(LOG_INFO, "gobi-agent shutting down");
    shadow_cleanup();
    pthread_join(g_mqtt_thread, NULL);   /* exits within ~1 s of g_running = 0 */
    mosquitto_destroy(g_mosq);
    mosquitto_lib_cleanup();
    if (!ota_fetch_busy()) curl_global_cleanup();   /* never under a running fetch */
    modbus_close(g_modbus);
    modbus_free(g_modbus);
    sqlite3_close(g_db);
    closelog();

    return EXIT_SUCCESS;
}
