/* device/gobi-agent/shadow.h
 * Device Shadow client for gobi-agent.
 *
 * Handles:
 *   - Fetching desired config on MQTT connect
 *   - Receiving delta messages and applying config changes
 *   - Publishing reported state after each telemetry cycle
 *
 * Shadow topics used:
 *   Publish:   $aws/things/{unit}/shadow/get
 *              $aws/things/{unit}/shadow/update
 *   Subscribe: $aws/things/{unit}/shadow/get/accepted
 *              $aws/things/{unit}/shadow/get/rejected
 *              $aws/things/{unit}/shadow/update/delta
 *              $aws/things/{unit}/shadow/update/accepted
 *              $aws/things/{unit}/shadow/update/rejected
 */

#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <mosquitto.h>

#include "net_info.h"
#include "board_info.h"

/* ── Configurable fields that can be changed via shadow ─────────────────── */
typedef struct {
    int      poll_interval_s;    /* Modbus poll interval, 5–60 s (default: 5)  */
    char     report_mode[16];    /* "normal" | "eco" | "debug"                  */
    char     firmware_target[32];/* semver, e.g. "1.2.0" — signals OTA desired  */
    bool     reboot_requested;   /* set true to trigger controlled reboot        */
    long long reboot_request_ts; /* AWS metadata timestamp (epoch s) of the
                                  * desired.reboot request, 0 if unknown — lets
                                  * the reboot guard skip a request it already
                                  * carried out before the restart */
    char     apu_command[8];     /* one-shot APU op-state: "climate" | "battery"
                                  * | "stop" | "" (legacy "start" == "climate")
                                  * — applied by the telemetry loop, then cleared
                                  * via shadow_ack_apu_command() once it lands */
    char     apu_firmware_target[32]; /* one-shot STM32 APU-controller flash
                                  * target semver (e.g. "1.1.1"); "" = none.
                                  * Applied by the telemetry loop (flashes the
                                  * bundled image only, iff it matches + idle),
                                  * then cleared via
                                  * shadow_ack_apu_firmware_target() */
    bool     heater_desired_valid; /* true while at least one of heater_on /
                                    * heater_level from desired.heater is
                                    * pending application */
    int      heater_on;          /* pending: 0|1, or -1 = not provided/invalid —
                                  * applied to reg 53 only when >= 0             */
    int      heater_level;       /* pending: 1..10, or -1 = not provided/invalid —
                                  * applied to reg 54 only when >= 1             */
    int      heater_setpoint_f;  /* pending: 41..86 degF, or -1 = not provided —
                                  * applied to reg 69 (as degC) when >= 0        */
    bool     heater_clear_fault; /* pending CLEAR_FAULT (reg 75 = 3)             */
    int      heater_mode;        /* pending: 0 temperature | 1 power, or -1 =
                                  * not provided — applied to fw 2230           */
} shadow_config_t;

/* ── Reported telemetry fields included in shadow update ────────────────── */
typedef struct {
    double   dc_v;
    double   batt_soc;
    char     apu_state[16];
    char     fault[10];          /* hex string, e.g. "0x0000"                    */
    char     firmware_version[32];
    uint64_t last_seen_ts;       /* epoch ms                                     */
    char     ota_status[64];     /* last OTA state from the root worker, e.g.
                                  * "idle" | "downloading 1.2.48" |
                                  * "installing 1.2.48" | "failed: install 1.2.48"
                                  * — lets the dashboard see OTA progress/failure  */

    /* VEVOR heater (Sub-project #1 firmware, frozen regs 53..67) — mirrors
     * the heater_* fields in build_telemetry_json(). The whole "heater"
     * sub-object is omitted from the published update when heater_present
     * is false, so heaterless firmware (no VEVOR block) never publishes a
     * permanent heater.comms_ok:false — see shadow_publish_reported(). */
    bool     heater_present;
    char     heater_state[16];   /* "off" | "preheat" | "ignition" | "running" |
                                  * "cooldown" | "unknown"                       */
    int      heater_level;       /* active level (not target), 0 if off/absent   */
    int      heater_error;       /* raw error code, reg 57                       */
    int      heater_fan_rpm;     /* raw fan RPM, reg 59                          */
    bool     heater_safe_off;    /* HEATER_FLAG_SAFE_OFF set                     */
    bool     heater_comms_ok;    /* fresh & no HEATER_FLAG_COMMS_FAULT           */

    /* Heater coprocessor extended block (fw regs 68..75). Published inside
     * reported.heater only when heater_ext (firmware has the block), so old
     * firmware's reported shape is unchanged. */
    bool     heater_ext;
    char     heater_type[12];    /* "none"|"vevor"|"autoterm"|"unknown"          */
    char     heater_phase[12];   /* "off"|"detecting"|...|"fault"|"unknown"       */
    char     heater_control[10]; /* "level"|"setpoint"                           */
    char     heater_mode[12];    /* "temperature"|"power"; "" = not selectable
                                  * (key omitted)                                */
    int      heater_setpoint_f;  /* reg 69 as degF                               */
    bool     heater_fault;       /* phase == fault                               */

    /* LAN addresses for the dashboard (reported.network). Always published;
     * a part that is down goes out as null so the merged cloud shadow never
     * keeps a stale address. */
    net_info_t network;

    /* Which board this is and where its unit name came from (reported.board),
     * from /run/ecofleet/identity.json. Left out of the shadow unless valid. */
    board_info_t board;
} shadow_reported_t;

/* ── Callbacks ────────────────────────────────────────────────────────────── */

/* Called when the shadow module applies a new config from desired/delta.
 * The agent's main loop should check shadow_get_config() after connect
 * and after this callback fires. */
typedef void (*shadow_config_cb_t)(const shadow_config_t *cfg, void *userdata);

/* ── Public API ─────────────────────────────────────────────────────────── */

/* Initialise the shadow module.
 * unit_serial: e.g. "TRUCK-001" — used to build topic strings.
 * firmware_version: running version string, e.g. "1.1.0".
 * config_cb: called whenever desired config changes.
 * Returns 0 on success. */
int  shadow_init(const char *unit_serial,
                 const char *firmware_version,
                 shadow_config_cb_t config_cb,
                 void *userdata);

/* Subscribe to all shadow topics. Call after MQTT connect. */
int  shadow_subscribe(struct mosquitto *mosq);

/* Request the current shadow from IoT Core. Call after MQTT connect
 * and after shadow_subscribe(). */
int  shadow_get(struct mosquitto *mosq);

/* MQTT message callback — call from your on_message handler for any
 * topic starting with "$aws/things/". Returns true if the message
 * was handled by the shadow module (caller should not process further). */
bool shadow_on_message(struct mosquitto *mosq,
                       const char *topic,
                       const void *payload,
                       int payloadlen);

/* Publish a shadow update with the current reported state.
 * Call once per telemetry cycle (every poll_interval_s seconds). */
int  shadow_publish_reported(struct mosquitto *mosq,
                             const shadow_reported_t *reported);

/* Record this cycle's APU (Modbus) read result, before publishing. The next
 * shadow_publish_reported() then carries apu_link ("ok" | "down"),
 * apu_link_since (epoch ms of the last change) and heartbeat_ts (now_ms).
 * While the link is down the APU-derived keys (apu_state, dc_v, batt_soc,
 * fault, last_seen_ts, heater) are left out, so the shadow keeps their last
 * real values; the rest of the report (network, OTA status, one-shot clears)
 * still goes out. Until the first call no apu_link keys are sent. Returns true
 * when the link state changed (including the first call). Call from the
 * telemetry loop only. */
bool shadow_note_apu_link(bool ok, uint64_t now_ms);

/* Returns a pointer to the current live config (read-only).
 * Thread-safe: protected by an internal mutex. */
const shadow_config_t *shadow_get_config(void);

/* ── One-shot APU op-state command ──────────────────────────────────────────
 * The command ("climate"/"battery"/"stop") arrives via the shadow "desired"
 * state but MUST be applied to the Modbus hardware from the telemetry thread —
 * never the MQTT callback thread — because the libmodbus context is not safe
 * for concurrent access.
 *
 * Each poll cycle the main loop calls shadow_peek_apu_command(); if a command
 * is pending it performs the reg-10 mode write and, only on success, calls
 * shadow_ack_apu_command() to clear it and null the cloud desired state. If the
 * write fails the command stays pending and is retried on the next cycle. */

/* Copy any pending command ("climate"/"battery"/"stop") into `out`
 * (NUL-terminated) without clearing it. Also copies the current apu-command
 * sequence number into *seq (guard NULL like `out`) — pass it back unchanged
 * to shadow_ack_apu_command() so the ack only clears the command it actually
 * saw. Returns true if a command is pending. Thread-safe. */
bool shadow_peek_apu_command(char *out, size_t out_len, unsigned *seq);

/* Mark the pending APU command as applied IF it is still the same command that
 * was peeked: clears it and schedules a desired=null update, only when `seq`
 * still matches the live apu-command sequence. If apply_desired() accepted a
 * newer command in the meantime (bumping the sequence), this is a no-op — the
 * newer command stays pending and is retried next cycle rather than being
 * wiped by a stale ack (TOCTOU: peek → slow reg-10 write → ack). Thread-safe. */
void shadow_ack_apu_command(unsigned seq);

/* Clear desired.firmware_target once the cortex/image OTA has CONVERGED (the
 * running firmware_version already equals `version`), scheduling a desired=null
 * update. Value-based compare-and-clear: only the exact converged version is
 * dropped, so a newer target is never wiped. REQUIRED, not just hygiene: the
 * agent reports firmware_version (never firmware_target), so a satisfied-but-
 * uncleared target mismatches reported forever and AWS re-fires an update/delta
 * on every telemetry publish (a standing delta storm that also double-applies
 * transient commands like apu_command). Called from the MQTT callback thread
 * (ota_trigger's loop-guard). Thread-safe. */
void shadow_clear_firmware_target(const char *version);

/* Unconditionally drop any pending desired.firmware_target (and null it in the
 * cloud on the next report). Used when a technician starts an install from the
 * panel: that choice supersedes an older dashboard push which otherwise
 * re-fires after the reboot and downgrades the unit. No-op if none pending. */
void shadow_drop_firmware_target(void);

/* ── One-shot STM32 APU-controller firmware flash request ────────────────────
 * Same one-shot peek→apply→ack idiom as the APU op-state command above, for a
 * remote STM32 firmware flash. The target semver arrives via
 * desired.apu_firmware_target; each poll cycle the main loop peeks it, arms the
 * flash task to flash the BUNDLED image (which happens only when the target
 * matches the bundled version and the APU is idle), and acks once the flash
 * task reaches a terminal outcome so the command can't loop. Applied from the
 * telemetry thread only, never the MQTT callback thread. */

/* Copy any pending apu_firmware_target semver into `out` (NUL-terminated)
 * without clearing it, plus the current sequence number into *seq (guard NULL
 * like `out`) — pass it back unchanged to shadow_ack_apu_firmware_target() so
 * the ack only clears the target it actually saw. Returns true if a flash
 * target is pending. Thread-safe. */
bool shadow_peek_apu_firmware_target(char *out, size_t out_len, unsigned *seq);

/* Clear the pending apu_firmware_target IF `seq` still matches the live
 * sequence (compare-and-clear — a newer target that landed while the flash was
 * in flight is left pending) and schedule a desired=null update so the cloud
 * shadow is cleared too. Thread-safe. */
void shadow_ack_apu_firmware_target(unsigned seq);

/* ── Heater-scoped start/stop/level command ─────────────────────────────────
 * Same one-shot idiom as the APU command above, scoped to the VEVOR heater
 * only (regs 53/54) — a narrower remote-control surface than the whole-APU
 * apu_command. Applied from the telemetry thread, never the MQTT callback
 * thread, for the same libmodbus-concurrency reason.
 *
 * `on` and `level` are independently optional in desired.heater: a command
 * is pending as soon as at least one of them is valid, so a bare stop
 * ({"on":0}) or a bare level change ({"level":N}) is never blocked on the
 * other field being present. The unset field comes back as the sentinel -1
 * (never written) so a remote STOP can't be dropped just because no level
 * was supplied alongside it. */

/* A pending heater command. Each field is independently optional: on/level/
 * setpoint_f/mode use -1 for "not provided"; clear_fault false = not
 * requested. */
typedef struct {
    int  on;          /* 0|1 or -1                                  */
    int  level;       /* 1..10 or -1                                */
    int  setpoint_f;  /* 41..86 degF or -1                          */
    bool clear_fault; /* CLEAR_FAULT requested                      */
    int  mode;        /* 0 temperature | 1 power, or -1             */
    unsigned on_seq;  /* bumped each time a message sets `on`; pass it
                       * to shadow_consume_heater_on()              */
    uint64_t on_rx_ms; /* CLOCK_MONOTONIC ms when `on` was last set */
} shadow_heater_cmd_t;

/* Copy any pending heater command into *cmd without clearing it, as-is
 * (including the "not provided" sentinels). Also copies the current
 * heater-desired sequence number into *seq — pass it back unchanged to
 * shadow_ack_heater_cmd() so the ack only clears the command it actually
 * saw. Returns true if a command is pending (at least one field valid).
 * Thread-safe. */
bool shadow_peek_heater_cmd(shadow_heater_cmd_t *cmd, unsigned *seq);

/* Mark the pending heater command as applied IF it is still the same
 * command that was peeked: clears it and schedules a desired.heater=null
 * update so the cloud shadow is cleared too, only when `seq` still matches
 * the live heater-desired sequence number. If apply_desired() accepted a
 * newer heater update in the meantime (bumping the sequence), this is a
 * no-op — the newer command stays pending and is retried next cycle rather
 * than being wiped by a stale ack (TOCTOU: peek → slow Modbus write → ack).
 * Thread-safe. */
void shadow_ack_heater_cmd(unsigned seq);

/* The `on` peeked with on_seq has had its one delivery attempt, or was
 * dropped as stale: take it out of the pending command, unless a newer
 * message set `on` since (that one is a new request and stays). The other
 * fields stay pending. If nothing is left, the command is finished: cleared,
 * and desired.heater is nulled in the cloud as by an ack. Does not bump the
 * command sequence, so an ack with the peeked seq still applies.
 * This is how an ON is delivered at most once even when a newer partial
 * message (e.g. a level) merged into the command while the ON was on the
 * wire. Thread-safe. */
void shadow_consume_heater_on(unsigned on_seq);

/* The panel (local command file) just wrote heater on/off itself. Last
 * writer wins: any remote `on` still pending is dropped, so a remote ON
 * queued before the user's panel Stop (or Start) can't land after it. With
 * stop_owed (a panel STOP whose write got no answer) the STOP becomes the
 * pending `on`, and heater_cmd_apply() re-sends it every tick until the
 * firmware answers, like a remote STOP; a newer remote or panel ON replaces
 * it. Thread-safe. */
void shadow_local_heater_on(int on, bool stop_owed);

/* Cleanup. */
void shadow_cleanup(void);
