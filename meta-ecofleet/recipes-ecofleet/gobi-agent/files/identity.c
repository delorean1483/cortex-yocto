/* Unit identity — see identity.h. */
#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE
#define _DARWIN_C_SOURCE
#include "identity.h"
#include "bl_crc32.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <stdarg.h>
#include <fcntl.h>
#include <unistd.h>
#include <dirent.h>
#include <time.h>
#include <limits.h>
#include <sys/stat.h>
#include <cjson/cJSON.h>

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

/* ── Paths and small file helpers ──────────────────────────────────────── */

void id_paths_init(id_paths_t *p, const char *root)
{
    if (!root) root = "";
    snprintf(p->alias_file,      sizeof p->alias_file,      "%s/proc/device-tree/aliases/ecofleet-id-eeprom", root);
    snprintf(p->i2c_devices_dir, sizeof p->i2c_devices_dir, "%s/sys/bus/i2c/devices", root);
    snprintf(p->data_name_file,  sizeof p->data_name_file,  "%s/data/identity/unit-name", root);
    snprintf(p->mounts_file,     sizeof p->mounts_file,     "%s/proc/mounts", root);
    snprintf(p->data_mount,      sizeof p->data_mount,      "/data");
    snprintf(p->soc_serial_file, sizeof p->soc_serial_file, "%s/sys/devices/soc0/serial_number", root);
    snprintf(p->mac_file,        sizeof p->mac_file,        "%s/sys/class/net/wlan0/address", root);
    snprintf(p->model_file,      sizeof p->model_file,      "%s/proc/device-tree/model", root);
    snprintf(p->cmdline_file,    sizeof p->cmdline_file,    "%s/proc/cmdline", root);
    snprintf(p->run_dir,         sizeof p->run_dir,         "%s/run/ecofleet", root);
    p->eeprom_wait_ms = 5000;
    p->log = stderr;
}

/* One journal line per skipped source, so "why is this board BOARD-..." can
 * be answered from `journalctl -u ecofleet-identity`. */
__attribute__((format(printf, 2, 3)))
static void id_log(const id_paths_t *p, const char *fmt, ...)
{
    if (!p->log) return;
    va_list ap;
    va_start(ap, fmt);
    fputs("identity: ", p->log);
    vfprintf(p->log, fmt, ap);
    fputc('\n', p->log);
    va_end(ap);
}

/* Is the slot-shared data partition really mounted? If data.mount failed,
 * /data is a bare directory on the current slot: a copy written there is lost
 * at the next update, and a stale file there must not be read as the name. */
static bool data_mounted(const id_paths_t *p)
{
    FILE *f = fopen(p->mounts_file, "r");
    if (!f) return false;
    char line[512], dev[256], mnt[256];
    bool found = false;
    while (!found && fgets(line, sizeof line, f))
        if (sscanf(line, "%255s %255s", dev, mnt) == 2 && strcmp(mnt, p->data_mount) == 0)
            found = true;
    fclose(f);
    return found;
}

/* First line of a file (stops at NUL, CR or LF), trailing blanks trimmed.
 * 0 ok (may be empty), -1 unreadable. */
static int read_line(const char *path, char *buf, size_t n)
{
    FILE *f = fopen(path, "rb");
    if (!f) return -1;
    size_t got = fread(buf, 1, n - 1, f);
    fclose(f);
    buf[got] = '\0';
    buf[strcspn(buf, "\r\n")] = '\0';   /* also stops at the first NUL */
    size_t len = strlen(buf);
    while (len && (buf[len - 1] == ' ' || buf[len - 1] == '\t'))
        buf[--len] = '\0';
    return 0;
}

/* mkdir -p of the directory part of `path`'s parent chain. */
static void mkdir_parents(const char *path)
{
    char tmp[PATH_MAX];
    snprintf(tmp, sizeof tmp, "%s", path);
    char *slash = strrchr(tmp, '/');
    if (!slash || slash == tmp) return;
    *slash = '\0';
    for (char *c = tmp + 1; *c; c++) {
        if (*c == '/') { *c = '\0'; mkdir(tmp, 0755); *c = '/'; }
    }
    mkdir(tmp, 0755);
}

/* Write `data` to `path` via <path>.tmp + rename. 0 ok, -1 error. */
static int write_atomic(const char *path, const char *data)
{
    char tmp[PATH_MAX];
    if (snprintf(tmp, sizeof tmp, "%s.tmp", path) >= (int)sizeof tmp) return -1;
    /* A fresh file, never whatever is already there: O_EXCL refuses an
     * existing name (a planted symlink included) after the unlink. */
    unlink(tmp);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0644);
    if (fd < 0) return -1;
    size_t len = strlen(data);
    bool ok = write(fd, data, len) == (ssize_t)len;
    ok = (fsync(fd) == 0) && ok;
    ok = (close(fd) == 0) && ok;
    if (!ok || rename(tmp, path) != 0) {
        unlink(tmp);
        return -1;
    }
    return 0;
}

static int write_data_copy(const id_paths_t *p, const char *name)
{
    char line[ID_NAME_MAX + 2];
    snprintf(line, sizeof line, "%s\n", name);
    mkdir_parents(p->data_name_file);
    return write_atomic(p->data_name_file, line);
}

/* ── EEPROM ────────────────────────────────────────────────────────────── */

static bool ends_with(const char *s, const char *suffix)
{
    size_t ls = strlen(s), lx = strlen(suffix);
    return lx && ls >= lx && strcmp(s + ls - lx, suffix) == 0;
}

static int match_eeprom_once(const id_paths_t *p, const char *dt_path, char *out, size_t n)
{
    DIR *d = opendir(p->i2c_devices_dir);
    if (!d) return -1;
    struct dirent *e;
    int rc = -1;
    while ((e = readdir(d))) {
        if (e->d_name[0] == '.') continue;
        char node[PATH_MAX], real[PATH_MAX], data[PATH_MAX];
        snprintf(node, sizeof node, "%s/%s/of_node", p->i2c_devices_dir, e->d_name);
        if (!realpath(node, real) || !ends_with(real, dt_path)) continue;
        snprintf(data, sizeof data, "%s/%s/eeprom", p->i2c_devices_dir, e->d_name);
        if (access(data, R_OK) != 0) continue;
        snprintf(out, n, "%s", data);
        rc = 0;
        break;
    }
    closedir(d);
    return rc;
}

int id_find_eeprom(const id_paths_t *p, char *out, size_t n)
{
    char dt_path[256];
    if (read_line(p->alias_file, dt_path, sizeof dt_path) != 0 || dt_path[0] != '/')
        return -1;
    for (int waited = 0;; waited += 100) {
        if (match_eeprom_once(p, dt_path, out, n) == 0)
            return 0;
        if (waited >= p->eeprom_wait_ms)
            return -1;
        struct timespec ts = { 0, 100 * 1000 * 1000 };
        nanosleep(&ts, NULL);
    }
}

static long file_size(const char *path)
{
    struct stat st;
    return stat(path, &st) == 0 ? (long)st.st_size : -1;
}

/* Read the record half. 0 ok, -1 error. */
static int eeprom_read_half(const char *path, uint8_t buf[ID_REC_SIZE])
{
    int fd = open(path, O_RDONLY);
    if (fd < 0) return -1;
    ssize_t got = pread(fd, buf, ID_REC_SIZE, ID_REC_OFFSET);
    close(fd);
    return got == ID_REC_SIZE ? 0 : -1;
}

/* Write the record half and read it back. 0 ok, -1 error or mismatch. */
static int eeprom_write_half(const char *path, const uint8_t buf[ID_REC_SIZE])
{
    int fd = open(path, O_RDWR);
    if (fd < 0) return -1;
    ssize_t put = pwrite(fd, buf, ID_REC_SIZE, ID_REC_OFFSET);
    close(fd);
    if (put != ID_REC_SIZE) return -1;
    uint8_t back[ID_REC_SIZE];
    if (eeprom_read_half(path, back) != 0) return -1;
    return memcmp(back, buf, ID_REC_SIZE) == 0 ? 0 : -1;
}

/* ── Resolution ────────────────────────────────────────────────────────── */

static void read_board(const id_paths_t *p, id_result_t *r)
{
    if (read_line(p->model_file, r->board_model, sizeof r->board_model) != 0)
        r->board_model[0] = '\0';

    snprintf(r->board, sizeof r->board, "devkit");
    char cmd[2048];
    if (read_line(p->cmdline_file, cmd, sizeof cmd) == 0) {
        for (char *tok = strtok(cmd, " \t"); tok; tok = strtok(NULL, " \t")) {
            if (strncmp(tok, "ecofleet_board=", 15) == 0 && tok[15]) {
                snprintf(r->board, sizeof r->board, "%s", tok + 15);
                break;
            }
        }
    }

    if (read_line(p->soc_serial_file, r->soc_serial, sizeof r->soc_serial) != 0)
        r->soc_serial[0] = '\0';
    id_name_upper(r->soc_serial);
}

/* "BOARD-<id>" into r when that makes a valid name. */
static bool board_name(id_result_t *r, const char *id, const char *source)
{
    char name[64];
    snprintf(name, sizeof name, "BOARD-%s", id);
    if (!id[0] || !id_name_valid(name)) return false;
    snprintf(r->name, sizeof r->name, "%s", name);
    snprintf(r->source, sizeof r->source, "%s", source);
    return true;
}

int id_resolve(const id_paths_t *p, id_result_t *r)
{
    memset(r, 0, sizeof *r);
    read_board(p, r);

    bool mounted = data_mounted(p);
    if (!mounted)
        id_log(p, "%s is not mounted; ignoring the name copy under it", p->data_mount);

    char path[PATH_MAX], alias[256];
    uint8_t half[ID_REC_SIZE];
    char name[ID_NAME_MAX + 1];
    if (id_find_eeprom(p, path, sizeof path) == 0) {
        if (eeprom_read_half(path, half) != 0) {
            id_log(p, "cannot read %s; ignoring the EEPROM", path);
        } else if (id_rec_decode(half, sizeof half, name, sizeof name) == 0) {
            snprintf(r->name, sizeof r->name, "%s", name);
            snprintf(r->source, sizeof r->source, "eeprom");
            char copy[64];
            if (mounted &&
                (read_line(p->data_name_file, copy, sizeof copy) != 0 || strcmp(copy, name) != 0) &&
                write_data_copy(p, name) != 0)
                id_log(p, "cannot refresh %s", p->data_name_file);
            return 0;
        } else {
            bool blank = true;
            for (size_t i = 0; i < sizeof half; i++)
                if (half[i] != 0xFF) { blank = false; break; }
            if (blank)
                id_log(p, "no name record in the EEPROM (%s)", path);
            else
                id_log(p, "the EEPROM name record is damaged or invalid; ignored (%s)", path);
        }
    } else if (read_line(p->alias_file, alias, sizeof alias) == 0 && alias[0] == '/') {
        id_log(p, "EEPROM %s not bound after %d ms; ignoring it", alias, p->eeprom_wait_ms);
    }

    char data[64];
    if (mounted && read_line(p->data_name_file, data, sizeof data) == 0) {
        if (id_name_valid(data)) {
            snprintf(r->name, sizeof r->name, "%s", data);
            snprintf(r->source, sizeof r->source, "data");
            return 0;
        }
        id_log(p, "%s holds an invalid name; ignored", p->data_name_file);
    }

    if (board_name(r, r->soc_serial, "soc-serial"))
        return 0;

    char mac[64], hex[64];
    size_t k = 0;
    if (read_line(p->mac_file, mac, sizeof mac) == 0) {
        for (const char *c = mac; *c && k < sizeof hex - 1; c++)
            if (*c != ':') hex[k++] = *c;
    }
    hex[k] = '\0';
    id_name_upper(hex);
    if (board_name(r, hex, "mac"))
        return 0;

    snprintf(r->name, sizeof r->name, "BOARD-UNKNOWN");
    snprintf(r->source, sizeof r->source, "none");
    return 0;
}

int id_write_run(const id_paths_t *p, const id_result_t *r)
{
    char path[PATH_MAX];
    if (snprintf(path, sizeof path, "%s/unit-serial", p->run_dir) >= (int)sizeof path) return -1;
    mkdir_parents(path);

    char line[ID_NAME_MAX + 2];
    snprintf(line, sizeof line, "%s\n", r->name);
    if (write_atomic(path, line) != 0) return -1;

    cJSON *j = cJSON_CreateObject();
    if (!j) return -1;
    cJSON_AddStringToObject(j, "name", r->name);
    cJSON_AddStringToObject(j, "source", r->source);
    cJSON_AddStringToObject(j, "board_model", r->board_model);
    cJSON_AddStringToObject(j, "board", r->board);
    cJSON_AddStringToObject(j, "soc_serial", r->soc_serial);
    char *text = cJSON_PrintUnformatted(j);
    cJSON_Delete(j);
    if (!text) return -1;
    snprintf(path, sizeof path, "%s/identity.json", p->run_dir);
    int rc = write_atomic(path, text);
    free(text);
    return rc;
}

/* ── Set and clear ─────────────────────────────────────────────────────── */

int id_set(const id_paths_t *p, const char *name)
{
    if (!id_name_valid(name)) return -1;

    char path[PATH_MAX];
    bool chip = id_find_eeprom(p, path, sizeof path) == 0;
    if (chip && file_size(path) != ID_EEPROM_SIZE) return -2;
    bool mounted = data_mounted(p);
    if (!chip && !mounted) {
        id_log(p, "no EEPROM and %s is not mounted; nowhere to store the name", p->data_mount);
        return -4;
    }
    if (!mounted)
        id_log(p, "%s is not mounted; storing the name in the EEPROM only", p->data_mount);

    /* /data first, so a power cut during the chip write still leaves the new
     * name there. Keep the old copy: a write that REPORTS failure puts it back,
     * so "failed" means nothing changed. */
    char old[64];
    bool had_old = false;
    int data_rc = -1;
    if (mounted) {
        had_old = read_line(p->data_name_file, old, sizeof old) == 0;
        data_rc = write_data_copy(p, name);
    }
    if (!chip)
        return data_rc == 0 ? 0 : -3;

    uint8_t half[ID_REC_SIZE];
    id_rec_encode(name, half);
    if (eeprom_write_half(path, half) == 0)
        return 0;
    id_log(p, "writing or verifying the EEPROM record failed (%s)", path);
    if (data_rc == 0) {
        if (had_old) {
            char line[sizeof old + 1];
            snprintf(line, sizeof line, "%s\n", old);
            (void)write_atomic(p->data_name_file, line);
        } else {
            unlink(p->data_name_file);
        }
    }
    return -3;
}

int id_clear(const id_paths_t *p)
{
    char path[PATH_MAX];
    int rc = 0;
    if (id_find_eeprom(p, path, sizeof path) == 0) {
        if (file_size(path) != ID_EEPROM_SIZE) {
            rc = -2;
        } else {
            uint8_t half[ID_REC_SIZE];
            memset(half, 0xFF, sizeof half);
            if (eeprom_write_half(path, half) != 0) rc = -3;
        }
    }
    if (!data_mounted(p))
        id_log(p, "%s is not mounted; leaving the name copy under it alone", p->data_mount);
    else if (unlink(p->data_name_file) != 0 && errno != ENOENT && rc == 0)
        rc = -3;
    return rc;
}
