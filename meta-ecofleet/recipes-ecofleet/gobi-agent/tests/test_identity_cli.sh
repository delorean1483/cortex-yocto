#!/bin/sh
# Host test for the ecofleet-identity tool (what `ecofleet-name` runs).
# Usage: test_identity_cli.sh <path to host-built ecofleet-identity>
# Builds a fake root (DT alias -> i2c device of_node, 512-byte EEPROM file,
# SoC serial, model, cmdline) and points the tool at it via ECOFLEET_ID_ROOT.
set -u
# byte-exact fixtures: in a UTF-8 locale `tr` writes \377 as two bytes
export LC_ALL=C
BIN=${1:?usage: test_identity_cli.sh <ecofleet-identity>}
ROOT=$(mktemp -d /tmp/idcli.XXXXXX)
trap 'rm -rf "$ROOT"' EXIT
export ECOFLEET_ID_ROOT="$ROOT"
EEPROM="$ROOT/sys/bus/i2c/devices/2-0050/eeprom"
fail() { echo "FAIL $1"; exit 1; }

mkdir -p "$ROOT/proc/device-tree/aliases" "$ROOT/sys/firmware/soc/i2c/eeprom@50" \
         "$ROOT/sys/bus/i2c/devices/2-0050" "$ROOT/sys/devices/soc0"
printf '/soc/i2c/eeprom@50\000' > "$ROOT/proc/device-tree/aliases/ecofleet-id-eeprom"
ln -s "$ROOT/sys/firmware/soc/i2c/eeprom@50" "$ROOT/sys/bus/i2c/devices/2-0050/of_node"
head -c 512 /dev/zero | tr '\000' '\377' > "$EEPROM"
printf '092faa09dac286a5\n' > "$ROOT/sys/devices/soc0/serial_number"
printf 'EcoFleet EF-MX8MM Cortex Controller\000' > "$ROOT/proc/device-tree/model"
printf 'console=ttymxc0 ecofleet_board=r1 quiet\n' > "$ROOT/proc/cmdline"
printf '/dev/root / ext4 rw 0 0\n/dev/mmcblk2p4 /data ext4 rw 0 0\n' > "$ROOT/proc/mounts"

# set uppercases its argument and stores it in the chip
"$BIN" set bench-r1 >/dev/null || fail "set bench-r1 exit $?"
out=$("$BIN" show) || fail "show exit $?"
echo "$out" | grep -qx 'name: BENCH-R1' || fail "show name: $out"
echo "$out" | grep -qx 'source: eeprom' || fail "show source: $out"
echo "$out" | grep -qx 'board: r1' || fail "show board: $out"
echo "$out" | grep -qx 'soc_serial: 092FAA09DAC286A5' || fail "show serial: $out"
echo "$out" | grep -qx 'board_model: EcoFleet EF-MX8MM Cortex Controller' || fail "show model: $out"
[ "$(cat "$ROOT/data/identity/unit-name" 2>/dev/null)" = "BENCH-R1" ] || fail "no /data/identity copy after set"

# a name with a space is refused and changes nothing
cp "$EEPROM" "$ROOT/before"
"$BIN" set "BENCH R1" >/dev/null 2>&1; rc=$?
[ "$rc" = 2 ] || fail "set 'BENCH R1' exit $rc, want 2"
cmp -s "$EEPROM" "$ROOT/before" || fail "refused set changed the chip"

# resolve writes the run files
out=$("$BIN" resolve) || fail "resolve exit $?"
[ "$out" = "identity: BENCH-R1 (eeprom)" ] || fail "resolve said: $out"
[ "$(cat "$ROOT/run/ecofleet/unit-serial")" = "BENCH-R1" ] || fail "run/ecofleet/unit-serial"
[ -s "$ROOT/run/ecofleet/identity.json" ] || fail "identity.json missing"

# clear falls back to the SoC-serial name
"$BIN" clear >/dev/null || fail "clear exit $?"
out=$("$BIN" resolve) || fail "resolve after clear exit $?"
[ "$out" = "identity: BOARD-092FAA09DAC286A5 (soc-serial)" ] || fail "after clear: $out"

# a wrong-size chip is refused with exit 3
head -c 4096 /dev/zero | tr '\000' '\377' > "$EEPROM"
"$BIN" set BENCH-R1 >/dev/null 2>&1; rc=$?
[ "$rc" = 3 ] || fail "set on a 4 KB chip exit $rc, want 3"

# no chip and /data not mounted: nowhere to store, exit 4, says why
mv "$ROOT/proc/device-tree/aliases/ecofleet-id-eeprom" "$ROOT/alias.off"
printf '/dev/root / ext4 rw 0 0\n' > "$ROOT/proc/mounts"
err=$("$BIN" set BENCH-R1 2>&1 >/dev/null); rc=$?
[ "$rc" = 4 ] || fail "set with nowhere to store exit $rc, want 4"
echo "$err" | grep -q 'not stored' || fail "set with nowhere to store said: $err"
mv "$ROOT/alias.off" "$ROOT/proc/device-tree/aliases/ecofleet-id-eeprom"
printf '/dev/root / ext4 rw 0 0\n/dev/mmcblk2p4 /data ext4 rw 0 0\n' > "$ROOT/proc/mounts"

# usage errors
"$BIN" set >/dev/null 2>&1; rc=$?
[ "$rc" = 1 ] || fail "set without a name exit $rc, want 1"
"$BIN" bogus >/dev/null 2>&1; rc=$?
[ "$rc" = 1 ] || fail "unknown command exit $rc, want 1"

# ── ecofleet-name: the wrapper people type ────────────────────────────────
# A fake systemctl records restarts; the real tool (BIN) answers via PATH.
NAME_SH="$(cd "$(dirname "$0")/../files" && pwd)/ecofleet-name"
[ -f "$NAME_SH" ] || fail "ecofleet-name missing at $NAME_SH"
mkdir -p "$ROOT/bin"
case "$BIN" in /*) ABS_BIN=$BIN ;; *) ABS_BIN="$(pwd)/$BIN" ;; esac
ln -s "$ABS_BIN" "$ROOT/bin/ecofleet-identity"
cat > "$ROOT/bin/systemctl" <<'SC'
#!/bin/sh
echo "$*" >> "$ECOFLEET_ID_ROOT/systemctl.log"
SC
chmod +x "$ROOT/bin/systemctl"
head -c 512 /dev/zero | tr '\000' '\377' > "$EEPROM"     # a good chip again
rm -f "$ROOT/run/ecofleet/identity.json"

# a refused name restarts nothing
PATH="$ROOT/bin:$PATH" sh "$NAME_SH" set "bad name" >/dev/null 2>&1; rc=$?
[ "$rc" = 2 ] || fail "ecofleet-name set 'bad name' exit $rc, want 2"
[ ! -e "$ROOT/systemctl.log" ] || fail "refused set restarted: $(cat "$ROOT/systemctl.log")"

# a good name: stored, identity re-resolved first, then agent + UI, then the note
out=$(PATH="$ROOT/bin:$PATH" sh "$NAME_SH" set bench-r2) || fail "ecofleet-name set exit $?"
want="restart ecofleet-identity.service
restart gobi-agent.service gobi-ui.service"
[ "$(cat "$ROOT/systemctl.log")" = "$want" ] || fail "restarts were: $(cat "$ROOT/systemctl.log")"
echo "$out" | grep -qx 'name: BENCH-R2' || fail "ecofleet-name set output: $out"
echo "$out" | grep -q 'a new name is a new unit on the dashboard' || fail "no new-unit note: $out"

# no argument = show
out=$(PATH="$ROOT/bin:$PATH" sh "$NAME_SH") || fail "ecofleet-name exit $?"
echo "$out" | grep -qx 'source: eeprom' || fail "ecofleet-name show: $out"

# clear restarts too
rm -f "$ROOT/systemctl.log"
PATH="$ROOT/bin:$PATH" sh "$NAME_SH" clear >/dev/null || fail "ecofleet-name clear exit $?"
[ "$(cat "$ROOT/systemctl.log")" = "$want" ] || fail "clear restarts were: $(cat "$ROOT/systemctl.log")"

# usage
PATH="$ROOT/bin:$PATH" sh "$NAME_SH" set >/dev/null 2>&1; rc=$?
[ "$rc" = 1 ] || fail "ecofleet-name set without a name exit $rc, want 1"

echo "test_identity_cli ok"
