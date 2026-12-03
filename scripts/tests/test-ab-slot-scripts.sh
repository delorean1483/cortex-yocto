#!/bin/sh
# Regression test for the A/B slot OTA scripts (pre-install.sh / post-install.sh).
#
# swupdate runs a "shellscript" in BOTH the preinst and postinst phases, passing
# the phase name as $1. The scripts MUST guard on $1 so that:
#   - pre-install (points /dev/swupdate-inactive at the inactive slot) runs once,
#     in preinst, before the image write;
#   - post-install (commits slot_active) runs once, in postinst, after the write.
# The original scripts had no guard, so post-install ran in both phases and the
# second run reverted slot_active -> the OTA installed but never activated. That
# bug was only discoverable on real hardware; this test replays swupdate's exact
# call sequence with mocked fw_printenv/fw_setenv/ln so CI catches a regression.
#
# Layout (2026-10-07 boot-partition spec): p1 boot, p2 rootfs-a, p3 rootfs-b,
# p4 data. pre-install must also refuse a target that isn't slot-sized, so an
# old-layout unit (p3 = data) can never have /data overwritten by an update.
set -e
SCRIPTS_DIR=$(cd "$(dirname "$0")/.." && pwd)   # -> scripts/
TMP=$(mktemp -d)
trap 'rm -rf "$TMP" /tmp/next-slot' EXIT
mkdir "$TMP/bin" "$TMP/sys"

cat > "$TMP/bin/fw_printenv" <<'EOF'
#!/bin/sh
[ "$1" = "-n" ] && [ "$2" = "slot_active" ] && cat "$STATE"
exit 0
EOF
cat > "$TMP/bin/fw_setenv" <<'EOF'
#!/bin/sh
[ "$1" = "slot_active" ] && printf '%s' "$2" > "$STATE"
exit 0
EOF
cat > "$TMP/bin/ln" <<'EOF'
#!/bin/sh
for a in "$@"; do case "$a" in /dev/mmcblk*) printf '%s' "$a" > "$LNLOG";; esac; done
exit 0
EOF
chmod +x "$TMP/bin"/*
export PATH="$TMP/bin:$PATH" STATE="$TMP/state" LNLOG="$TMP/lnlog" ECOFLEET_SYS_BLOCK="$TMP/sys" \
       ECOFLEET_PROC_CMDLINE="$TMP/cmdline"

# Fake /sys/class/block/<dev>/size (512-byte sectors).
layout() { # new | old
    rm -rf "$TMP/sys"/*
    for p in 1 2 3 4; do mkdir -p "$TMP/sys/mmcblk2p$p"; done
    if [ "$1" = new ]; then
        echo 65536   > "$TMP/sys/mmcblk2p1/size"   # boot 32M
        echo 3481600 > "$TMP/sys/mmcblk2p2/size"   # rootfs-a
        echo 3481600 > "$TMP/sys/mmcblk2p3/size"   # rootfs-b
        echo 131072  > "$TMP/sys/mmcblk2p4/size"   # data
    else
        echo 3481600 > "$TMP/sys/mmcblk2p1/size"   # rootfs-a
        echo 3481600 > "$TMP/sys/mmcblk2p2/size"   # rootfs-b
        echo 131072  > "$TMP/sys/mmcblk2p3/size"   # data
    fi
}

# Replay swupdate's call sequence for one OTA; echo "<image_target> <final_slot> <preinst_rc>".
# $1 = slot_active in the u-boot env, $2 = the partition the kernel booted from.
# swupdate stops (no write, no postinst) when the preinst script fails.
replay() {
    printf '%s' "$1" > "$STATE"; : > "$LNLOG"; rm -f /tmp/next-slot
    echo "console=ttymxc0,115200 root=/dev/mmcblk2p$2 rootwait rw quiet" > "$TMP/cmdline"
    rc=0
    sh "$SCRIPTS_DIR/pre-install.sh"  preinst  >/dev/null 2>&1 || rc=$?
    if [ "$rc" = 0 ]; then
        sh "$SCRIPTS_DIR/post-install.sh" preinst  >/dev/null 2>&1
        img=$(cat "$LNLOG")                       # symlink target when image is written
        sh "$SCRIPTS_DIR/pre-install.sh"  postinst >/dev/null 2>&1
        sh "$SCRIPTS_DIR/post-install.sh" postinst >/dev/null 2>&1
    else
        img=$(cat "$LNLOG")
    fi
    printf '%s %s %s' "${img:-none}" "$(cat "$STATE")" "$rc"
}

fail=0
check() { # desc  got  want
    if [ "$2" = "$3" ]; then echo "ok   - $1"; else echo "FAIL - $1: got '$2' want '$3'"; fail=1; fi
}
layout new
check "from slot a: image->p3, activate b" "$(replay a 2)" "/dev/mmcblk2p3 b 0"
check "from slot b: image->p2, activate a" "$(replay b 3)" "/dev/mmcblk2p2 a 0"
check "env says a but running from p3: refuse to write the running root" "$(replay a 3)" "none a 1"
layout old
check "old layout, slot a: refuse to write data partition" "$(replay a 1)" "none a 1"
check "old layout, slot b: refuse to write the running root (old p2)" "$(replay b 2)" "none b 1"

# Unit name carried to /data by post-install (images from this release carry
# none; the board keeps its own, see ecofleet-identity). TRUCK-001 was baked
# into every older image, so it names no particular board and is never carried.
# carry <etc unit-serial ("-" = missing)> <existing /data unit-name ("-" = none)> [phase]
# echoes "<resulting /data unit-name or none> <post-install rc>"; the full
# swupdate sequence is replayed (phase "preinst" stops after the preinst run).
carry() {
    D="$TMP/carry"; rm -rf "$D"; mkdir -p "$D/etc"
    ECOFLEET_DATA_DIR="$D/data/identity"; ECOFLEET_ETC_SERIAL="$D/etc/unit-serial"
    ECOFLEET_PROC_MOUNTS="$D/mounts"
    export ECOFLEET_DATA_DIR ECOFLEET_ETC_SERIAL ECOFLEET_PROC_MOUNTS
    if [ "${CARRY_UNMOUNTED:-}" = 1 ]; then
        printf '/dev/root / ext4 rw 0 0\n' > "$ECOFLEET_PROC_MOUNTS"
    else
        printf '/dev/root / ext4 rw 0 0\n/dev/mmcblk2p4 /data ext4 rw,nosuid 0 0\n' > "$ECOFLEET_PROC_MOUNTS"
    fi
    [ "$1" = - ] || printf '%b' "$1" > "$ECOFLEET_ETC_SERIAL"
    if [ "$2" != - ]; then mkdir -p "$ECOFLEET_DATA_DIR"; printf '%s\n' "$2" > "$ECOFLEET_DATA_DIR/unit-name"; fi
    [ -n "${CARRY_DATA_DIR:-}" ] && ECOFLEET_DATA_DIR=$CARRY_DATA_DIR
    printf a > "$STATE"; : > "$LNLOG"; rm -f /tmp/next-slot
    echo "console=ttymxc0,115200 root=/dev/mmcblk2p2 rootwait rw quiet" > "$TMP/cmdline"
    rc=0
    sh "$SCRIPTS_DIR/pre-install.sh"  preinst  >/dev/null 2>&1
    sh "$SCRIPTS_DIR/post-install.sh" preinst  >/dev/null 2>&1 || rc=$?
    if [ "${3:-postinst}" = postinst ]; then
        sh "$SCRIPTS_DIR/pre-install.sh"  postinst >/dev/null 2>&1
        sh "$SCRIPTS_DIR/post-install.sh" postinst >/dev/null 2>&1 || rc=$?
    fi
    if [ -f "$ECOFLEET_DATA_DIR/unit-name" ]; then got=$(cat "$ECOFLEET_DATA_DIR/unit-name"); else got=none; fi
    unset ECOFLEET_DATA_DIR ECOFLEET_ETC_SERIAL ECOFLEET_PROC_MOUNTS
    printf '%s %s' "$got" "$rc"
}
layout new
check "name: BENCH-R1 in the image, none on /data -> carried"    "$(carry 'BENCH-R1\n' -)"        "BENCH-R1 0"
check "name: CRLF line ending stripped"                          "$(carry 'BENCH-R1\r\n' -)"     "BENCH-R1 0"
check "name: TRUCK-001 (the old baked-in name) is never carried" "$(carry 'TRUCK-001\n' -)"       "none 0"
check "name: /data already has a name -> kept"                   "$(carry 'BENCH-R1\n' OTHER)"    "OTHER 0"
check "name: invalid name in the image -> not carried"           "$(carry 'bad name\n' -)"        "none 0"
check "name: no unit-serial in the image -> nothing, install ok" "$(carry - -)"                   "none 0"
check "name: preinst phase alone -> nothing written"             "$(carry 'BENCH-R1\n' - preinst)" "none 0"
: > "$TMP/not-a-dir"
check "name: /data not mounted -> not carried, install ok" \
      "$(CARRY_UNMOUNTED=1 carry 'BENCH-R1\n' -)" "none 0"
check "name: the copy lives in root-owned /data/identity" \
      "$(grep -c 'ECOFLEET_DATA_DIR:-/data/identity}' "$SCRIPTS_DIR/post-install.sh")" "1"
check "name: /data not writable -> install still ok" \
      "$(CARRY_DATA_DIR="$TMP/not-a-dir/ecofleet" carry 'BENCH-R1\n' -)" "none 0"

if [ "$fail" = 0 ]; then echo "PASS"; exit 0; else echo "FAILED"; exit 1; fi
