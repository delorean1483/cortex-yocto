/* Host test for identity.c resolution, run files, set and clear.
 *
 * Builds a fake root under /tmp (device-tree alias, an i2c device whose
 * of_node points at the aliased node, a 512-byte "eeprom" file, SoC serial,
 * model, cmdline) and drives the real code through id_paths_init(root).
 */
#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE
#define _DARWIN_C_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <stdbool.h>
#include <unistd.h>
#include <fcntl.h>
#include <dirent.h>
#include <sys/stat.h>
#include <cjson/cJSON.h>

#include "identity.h"

static int fails;
#define CHECK(c) do{ if(!(c)){ printf("FAIL %s:%d %s\n",__FILE__,__LINE__,#c); fails++; } }while(0)

static char root[256];
static char path_buf[512];

static const char *at(const char *rel)
{
    snprintf(path_buf, sizeof path_buf, "%s/%s", root, rel);
    return path_buf;
}

static void mkdir_p(const char *path)
{
    char tmp[512];
    snprintf(tmp, sizeof tmp, "%s", path);
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') { *p = '\0'; mkdir(tmp, 0755); *p = '/'; }
    }
    mkdir(tmp, 0755);
}

static void put(const char *rel, const void *data, size_t len)
{
    char full[512], dir[512];
    snprintf(full, sizeof full, "%s/%s", root, rel);
    snprintf(dir, sizeof dir, "%s", full);
    char *slash = strrchr(dir, '/');
    if (slash) { *slash = '\0'; mkdir_p(dir); }
    FILE *f = fopen(full, "wb");
    if (!f) { printf("fixture: cannot write %s\n", full); exit(2); }
    fwrite(data, 1, len, f);
    fclose(f);
}

static void puts_rel(const char *rel, const char *s) { put(rel, s, strlen(s)); }

/* whole file into buf (NUL-terminated); returns length or -1 */
static long slurp(const char *rel, char *buf, size_t n)
{
    char full[512];
    snprintf(full, sizeof full, "%s/%s", root, rel);
    FILE *f = fopen(full, "rb");
    if (!f) return -1;
    size_t got = fread(buf, 1, n - 1, f);
    fclose(f);
    buf[got] = '\0';
    return (long)got;
}

static bool exists(const char *rel)
{
    char full[512];
    snprintf(full, sizeof full, "%s/%s", root, rel);
    return access(full, F_OK) == 0;
}

static void rm_rf(const char *path)
{
    struct stat st;
    if (lstat(path, &st) != 0) return;
    if (S_ISDIR(st.st_mode)) {
        DIR *d = opendir(path);
        struct dirent *e;
        while (d && (e = readdir(d))) {
            if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
            char sub[512];
            snprintf(sub, sizeof sub, "%s/%s", path, e->d_name);
            rm_rf(sub);
        }
        if (d) closedir(d);
        rmdir(path);
    } else {
        unlink(path);
    }
}

#define EEPROM_REL "sys/bus/i2c/devices/2-0050/eeprom"

/* fresh fake system: alias + bound 24c04 (blank), SoC serial, model, cmdline */
static void fixture(id_paths_t *p)
{
    if (root[0]) rm_rf(root);
    snprintf(root, sizeof root, "/tmp/idtest.XXXXXX");
    if (!mkdtemp(root)) { perror("mkdtemp"); exit(2); }

    put("proc/device-tree/aliases/ecofleet-id-eeprom", "/soc/i2c/eeprom@50", sizeof "/soc/i2c/eeprom@50");
    mkdir_p(at("sys/firmware/soc/i2c/eeprom@50"));
    mkdir_p(at("sys/bus/i2c/devices/2-0050"));
    char target[512];
    snprintf(target, sizeof target, "%s/sys/firmware/soc/i2c/eeprom@50", root);
    if (symlink(target, at("sys/bus/i2c/devices/2-0050/of_node")) != 0) { perror("symlink"); exit(2); }
    /* an unrelated i2c device with its own of_node */
    mkdir_p(at("sys/firmware/soc/i2c/rtc@6f"));
    mkdir_p(at("sys/bus/i2c/devices/2-006f"));
    snprintf(target, sizeof target, "%s/sys/firmware/soc/i2c/rtc@6f", root);
    symlink(target, at("sys/bus/i2c/devices/2-006f/of_node"));

    uint8_t blank[ID_EEPROM_SIZE];
    memset(blank, 0xFF, sizeof blank);
    put(EEPROM_REL, blank, sizeof blank);

    puts_rel("sys/devices/soc0/serial_number", "092faa09dac286a5\n");
    put("proc/device-tree/model", "EcoFleet EF-MX8MM Cortex Controller", sizeof "EcoFleet EF-MX8MM Cortex Controller");
    puts_rel("proc/cmdline", "console=ttymxc0 root=/dev/mmcblk2p3 ecofleet_board=r1 quiet\n");

    id_paths_init(p, root);
    p->eeprom_wait_ms = 200;
}

static void eeprom_read(uint8_t *buf)
{
    char b[ID_EEPROM_SIZE + 1];
    long n = slurp(EEPROM_REL, b, sizeof b);
    CHECK(n == ID_EEPROM_SIZE);
    memcpy(buf, b, ID_EEPROM_SIZE);
}

static void eeprom_put_record(const char *name)
{
    uint8_t img[ID_EEPROM_SIZE];
    memset(img, 0xFF, sizeof img);
    id_rec_encode(name, img + ID_REC_OFFSET);
    put(EEPROM_REL, img, sizeof img);
}

static bool all_ff(const uint8_t *b, size_t n)
{
    for (size_t i = 0; i < n; i++) if (b[i] != 0xFF) return false;
    return true;
}

static void test_paths_init(void)
{
    id_paths_t p;
    id_paths_init(&p, "");
    CHECK(strcmp(p.alias_file, "/proc/device-tree/aliases/ecofleet-id-eeprom") == 0);
    CHECK(strcmp(p.i2c_devices_dir, "/sys/bus/i2c/devices") == 0);
    CHECK(strcmp(p.data_name_file, "/data/ecofleet/unit-name") == 0);
    CHECK(strcmp(p.soc_serial_file, "/sys/devices/soc0/serial_number") == 0);
    CHECK(strcmp(p.mac_file, "/sys/class/net/wlan0/address") == 0);
    CHECK(strcmp(p.model_file, "/proc/device-tree/model") == 0);
    CHECK(strcmp(p.cmdline_file, "/proc/cmdline") == 0);
    CHECK(strcmp(p.run_dir, "/run/ecofleet") == 0);
    CHECK(p.eeprom_wait_ms == 5000);
}

static void fresh_board_uses_soc_serial(void)
{
    id_paths_t p; id_result_t r;
    fixture(&p);
    char path[512];
    CHECK(id_find_eeprom(&p, path, sizeof path) == 0);
    CHECK(strstr(path, "2-0050/eeprom") != NULL);
    CHECK(id_resolve(&p, &r) == 0);
    CHECK(strcmp(r.name, "BOARD-092FAA09DAC286A5") == 0 && strcmp(r.source, "soc-serial") == 0);
    CHECK(strcmp(r.board, "r1") == 0 && strcmp(r.board_model, "EcoFleet EF-MX8MM Cortex Controller") == 0);
    CHECK(strcmp(r.soc_serial, "092FAA09DAC286A5") == 0);
    CHECK(!exists("data/ecofleet/unit-name"));      /* nothing written for a fallback name */
}

static void set_writes_data_then_eeprom(void)
{
    id_paths_t p; id_result_t r;
    fixture(&p);
    CHECK(id_set(&p, "BENCH-R1") == 0);
    uint8_t img[ID_EEPROM_SIZE];
    eeprom_read(img);
    CHECK(all_ff(img, ID_REC_OFFSET));               /* lower half untouched */
    char name[ID_NAME_MAX + 1];
    CHECK(id_rec_decode(img + ID_REC_OFFSET, ID_REC_SIZE, name, sizeof name) == 0 &&
          strcmp(name, "BENCH-R1") == 0);
    char buf[64];
    CHECK(slurp("data/ecofleet/unit-name", buf, sizeof buf) > 0 && strcmp(buf, "BENCH-R1\n") == 0);
    CHECK(id_resolve(&p, &r) == 0);
    CHECK(strcmp(r.name, "BENCH-R1") == 0 && strcmp(r.source, "eeprom") == 0);
}

static void eeprom_wins_and_refreshes_data(void)
{
    id_paths_t p; id_result_t r;
    fixture(&p);
    eeprom_put_record("BENCH-R1");
    puts_rel("data/ecofleet/unit-name", "OLD-NAME\n");
    uint8_t before[ID_EEPROM_SIZE], after[ID_EEPROM_SIZE];
    eeprom_read(before);
    CHECK(id_resolve(&p, &r) == 0);
    CHECK(strcmp(r.name, "BENCH-R1") == 0 && strcmp(r.source, "eeprom") == 0);
    char buf[64];
    CHECK(slurp("data/ecofleet/unit-name", buf, sizeof buf) > 0 && strcmp(buf, "BENCH-R1\n") == 0);
    eeprom_read(after);
    CHECK(memcmp(before, after, sizeof before) == 0);   /* resolve never writes the chip */

    /* missing /data copy is recreated, directory included */
    fixture(&p);
    eeprom_put_record("BENCH-R1");
    CHECK(id_resolve(&p, &r) == 0);
    CHECK(slurp("data/ecofleet/unit-name", buf, sizeof buf) > 0 && strcmp(buf, "BENCH-R1\n") == 0);
}

static void bad_crc_keeps_data_copy(void)
{
    id_paths_t p; id_result_t r;
    fixture(&p);
    uint8_t img[ID_EEPROM_SIZE];
    memset(img, 0xFF, sizeof img);
    id_rec_encode("BENCH-R1", img + ID_REC_OFFSET);
    img[ID_REC_OFFSET + 7] ^= 1;                    /* torn write: name byte flipped */
    put(EEPROM_REL, img, sizeof img);
    puts_rel("data/ecofleet/unit-name", "BENCH-R1\n");
    CHECK(id_resolve(&p, &r) == 0);
    CHECK(strcmp(r.name, "BENCH-R1") == 0 && strcmp(r.source, "data") == 0);
    char buf[64];
    CHECK(slurp("data/ecofleet/unit-name", buf, sizeof buf) > 0 && strcmp(buf, "BENCH-R1\n") == 0);
}

static void alias_without_device_uses_data(void)
{
    id_paths_t p; id_result_t r;
    fixture(&p);
    rm_rf(at("sys/bus/i2c/devices/2-0050"));
    puts_rel("data/ecofleet/unit-name", "BENCH-R1\n");
    char path[512];
    CHECK(id_find_eeprom(&p, path, sizeof path) == -1);
    CHECK(id_resolve(&p, &r) == 0);
    CHECK(strcmp(r.name, "BENCH-R1") == 0 && strcmp(r.source, "data") == 0);
}

static void no_alias_devkit(void)
{
    id_paths_t p; id_result_t r;
    fixture(&p);
    unlink(at("proc/device-tree/aliases/ecofleet-id-eeprom"));
    puts_rel("proc/cmdline", "console=ttymxc0 root=/dev/mmcblk2p2 rootwait rw\n");
    put("proc/device-tree/model", "Variscite DART-MX8M-MINI on DT8MCustomBoard 2.x and above",
        sizeof "Variscite DART-MX8M-MINI on DT8MCustomBoard 2.x and above");
    puts_rel("data/ecofleet/unit-name", "TRUCK-001\r\n");
    char path[512];
    CHECK(id_find_eeprom(&p, path, sizeof path) == -1);
    CHECK(id_resolve(&p, &r) == 0);
    CHECK(strcmp(r.name, "TRUCK-001") == 0 && strcmp(r.source, "data") == 0 && strcmp(r.board, "devkit") == 0);
    CHECK(strcmp(r.board_model, "Variscite DART-MX8M-MINI on DT8MCustomBoard 2.x and above") == 0);
    /* without the chip, set writes /data only */
    CHECK(id_set(&p, "TRUCK-002") == 0);
    char buf[64];
    CHECK(slurp("data/ecofleet/unit-name", buf, sizeof buf) > 0 && strcmp(buf, "TRUCK-002\n") == 0);
}

static void invalid_data_name_ignored(void)
{
    id_paths_t p; id_result_t r;
    fixture(&p);
    puts_rel("data/ecofleet/unit-name", "truck 1\n");
    CHECK(id_resolve(&p, &r) == 0);
    CHECK(strcmp(r.source, "soc-serial") == 0);
}

static void mac_fallback(void)
{
    id_paths_t p; id_result_t r;
    fixture(&p);
    unlink(at("sys/devices/soc0/serial_number"));
    puts_rel("sys/class/net/wlan0/address", "34:90:ea:c6:56:6c\n");
    CHECK(id_resolve(&p, &r) == 0);
    CHECK(strcmp(r.name, "BOARD-3490EAC6566C") == 0 && strcmp(r.source, "mac") == 0);
    CHECK(r.soc_serial[0] == '\0');
}

static void nothing_at_all(void)
{
    id_paths_t p; id_result_t r;
    fixture(&p);
    unlink(at("sys/devices/soc0/serial_number"));
    CHECK(id_resolve(&p, &r) == 0);
    CHECK(strcmp(r.name, "BOARD-UNKNOWN") == 0 && strcmp(r.source, "none") == 0);
}

static void eeprom_wrong_size_refused(void)
{
    id_paths_t p;
    fixture(&p);
    uint8_t big[4096];
    memset(big, 0xFF, sizeof big);
    put(EEPROM_REL, big, sizeof big);
    CHECK(id_set(&p, "BENCH-R1") == -2);
    char buf[4097];
    CHECK(slurp(EEPROM_REL, buf, sizeof buf) == 4096 && all_ff((uint8_t *)buf, 4096));
    CHECK(!exists("data/ecofleet/unit-name"));      /* refused means nothing changed */
}

static void set_invalid_name(void)
{
    id_paths_t p;
    fixture(&p);
    CHECK(id_set(&p, "bench r1") == -1);
    CHECK(id_set(&p, "") == -1);
    uint8_t img[ID_EEPROM_SIZE];
    eeprom_read(img);
    CHECK(all_ff(img, sizeof img));
    CHECK(!exists("data/ecofleet/unit-name"));
}

static void clear_erases_record_and_data(void)
{
    id_paths_t p; id_result_t r;
    fixture(&p);
    uint8_t img[ID_EEPROM_SIZE];
    eeprom_read(img);
    img[0] = 0x12; img[0xFF] = 0x34;                /* Robb's half has data */
    put(EEPROM_REL, img, sizeof img);
    CHECK(id_set(&p, "BENCH-R1") == 0);
    CHECK(id_clear(&p) == 0);
    eeprom_read(img);
    CHECK(img[0] == 0x12 && img[0xFF] == 0x34);    /* lower half untouched */
    CHECK(all_ff(img + ID_REC_OFFSET, ID_REC_SIZE));
    CHECK(!exists("data/ecofleet/unit-name"));
    CHECK(id_resolve(&p, &r) == 0);
    CHECK(strcmp(r.source, "soc-serial") == 0);
}

static void write_run_files(void)
{
    id_paths_t p; id_result_t r;
    fixture(&p);
    eeprom_put_record("BENCH-R1");
    CHECK(id_resolve(&p, &r) == 0);
    CHECK(id_write_run(&p, &r) == 0);
    char buf[1024];
    CHECK(slurp("run/ecofleet/unit-serial", buf, sizeof buf) > 0 && strcmp(buf, "BENCH-R1\n") == 0);
    CHECK(slurp("run/ecofleet/identity.json", buf, sizeof buf) > 0);
    cJSON *j = cJSON_Parse(buf);
    CHECK(j != NULL);
    CHECK(strcmp(cJSON_GetStringValue(cJSON_GetObjectItem(j, "name")), "BENCH-R1") == 0);
    CHECK(strcmp(cJSON_GetStringValue(cJSON_GetObjectItem(j, "source")), "eeprom") == 0);
    CHECK(strcmp(cJSON_GetStringValue(cJSON_GetObjectItem(j, "board_model")), "EcoFleet EF-MX8MM Cortex Controller") == 0);
    CHECK(strcmp(cJSON_GetStringValue(cJSON_GetObjectItem(j, "board")), "r1") == 0);
    CHECK(strcmp(cJSON_GetStringValue(cJSON_GetObjectItem(j, "soc_serial")), "092FAA09DAC286A5") == 0);
    cJSON_Delete(j);
    /* no temp files left behind */
    DIR *d = opendir(at("run/ecofleet"));
    struct dirent *e;
    int entries = 0;
    while (d && (e = readdir(d))) {
        if (e->d_name[0] == '.') continue;
        entries++;
        CHECK(strstr(e->d_name, "tmp") == NULL);
    }
    if (d) closedir(d);
    CHECK(entries == 2);
}

static void data_dir_unwritable_still_resolves(void)
{
    id_paths_t p; id_result_t r;
    fixture(&p);
    eeprom_put_record("BENCH-R1");
    puts_rel("file-not-dir", "x");
    snprintf(p.data_name_file, sizeof p.data_name_file, "%s/file-not-dir/unit-name", root);
    CHECK(id_resolve(&p, &r) == 0);
    CHECK(strcmp(r.name, "BENCH-R1") == 0);
    CHECK(id_write_run(&p, &r) == 0);
    char buf[64];
    CHECK(slurp("run/ecofleet/unit-serial", buf, sizeof buf) > 0 && strcmp(buf, "BENCH-R1\n") == 0);
}

int main(void)
{
    test_paths_init();
    fresh_board_uses_soc_serial();
    set_writes_data_then_eeprom();
    eeprom_wins_and_refreshes_data();
    bad_crc_keeps_data_copy();
    alias_without_device_uses_data();
    no_alias_devkit();
    invalid_data_name_ignored();
    mac_fallback();
    nothing_at_all();
    eeprom_wrong_size_refused();
    set_invalid_name();
    clear_erases_record_and_data();
    write_run_files();
    data_dir_unwritable_still_resolves();
    if (root[0]) rm_rf(root);
    printf(fails ? "test_identity_resolve FAILED (%d)\n" : "test_identity_resolve ok\n", fails);
    return fails ? 1 : 0;
}
