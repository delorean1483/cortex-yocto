#!/bin/sh
# After a successful rootfs write, commit the slot switch in u-boot env.
# On next reboot, boot.scr will load from the newly written partition.

set -e

# swupdate runs this "shellscript" in BOTH phases (phase in $1). Commit the slot
# switch ONLY in post-install, after the image is written. If it also ran in
# preinst it would flip slot_active before the write, and pre-install's second
# (postinst) run would then rewrite /tmp/next-slot so this reverts slot_active —
# leaving the device on the OLD slot, so the OTA never activates. (The
# sw-description "execute-after-update" property does NOT gate this.)
[ "$1" = postinst ] || exit 0

NEXT_SLOT=$(cat /tmp/next-slot)
if [ -z "$NEXT_SLOT" ]; then
    echo "post-install: /tmp/next-slot missing — aborting slot switch" >&2
    exit 1
fi

fw_setenv slot_active "$NEXT_SLOT"
# Arm the boot trial: the bootloader will count attempts on the new slot and roll
# back if it never confirms healthy (see ecofleet-boot.cmd + ecofleet-boot-confirm).
fw_setenv upgrade_available 1
fw_setenv bootcount 0
echo "post-install: slot_active set to '${NEXT_SLOT}', boot trial armed (upgrade_available=1)"

# Carry the unit's time zone into the new slot. Releases from 1.2.66 keep it on
# the slot-shared /data partition, so this u-boot copy (ecofleet_tz) is only the
# fallback gobi-tz-apply uses when /data has none yet — the first boot after
# updating from an older release, or a unit without a working /data.
# Best-effort — a failure here must not fail the update. Plain zone names only.
TZ_NOW=$(timedatectl show -p Timezone --value 2>/dev/null || true)
case "$TZ_NOW" in
    ""|UTC|Universal|Etc/UTC|/*|*/|*//*|*.*|*[!A-Za-z0-9_+/-]*) ;;
    *)
        if fw_setenv ecofleet_tz "$TZ_NOW" 2>/dev/null; then
            echo "post-install: carrying time zone '${TZ_NOW}' to the new slot"
        fi ;;
esac

# Keep this unit's name across the update. From this release the name lives on
# the board itself (carrier EEPROM and/or /data/identity/unit-name, see
# ecofleet-identity) and images carry none, so copy the name the running image
# has to /data once. TRUCK-001 is never carried: it was baked into every older
# image, so it names no particular board (that board becomes BOARD-<serial>
# until someone runs `ecofleet-name set`). Only onto a mounted /data: if
# data.mount failed, /data is a directory on this slot and the copy would be
# left behind. /data/identity is root-owned (the agent's /data/ecofleet is not).
# Best-effort — never fails the update.
DATA_DIR=${ECOFLEET_DATA_DIR:-/data/identity}
ETC_SERIAL=${ECOFLEET_ETC_SERIAL:-/etc/ecofleet/unit-serial}
PROC_MOUNTS=${ECOFLEET_PROC_MOUNTS:-/proc/mounts}
if ! awk '$2 == "/data" { found = 1 } END { exit !found }' "$PROC_MOUNTS" 2>/dev/null; then
    echo "post-install: /data is not mounted; not carrying the unit name" >&2
elif [ ! -e "$DATA_DIR/unit-name" ] && [ -r "$ETC_SERIAL" ]; then
    NAME=$(head -n 1 "$ETC_SERIAL" 2>/dev/null | tr -d '\r\n' || true)
    if [ "$NAME" != TRUCK-001 ] &&
       printf '%s\n' "$NAME" | grep -Eqx '[A-Z][A-Z0-9-]{0,23}'; then
        if { mkdir -p "$DATA_DIR" &&
             printf '%s\n' "$NAME" > "$DATA_DIR/unit-name.tmp" &&
             mv -f "$DATA_DIR/unit-name.tmp" "$DATA_DIR/unit-name"; } 2>/dev/null; then
            echo "post-install: carrying unit name '${NAME}' to /data"
        else
            rm -f "$DATA_DIR/unit-name.tmp" 2>/dev/null || true
            echo "post-install: could not carry unit name '${NAME}' to /data" >&2
        fi
    fi
fi
exit 0
