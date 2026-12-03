#!/bin/sh
# The unit name comes from the ecofleet-identity oneshot. If it ever fails, the
# agent must still come back on its own: so the agent only WANTS it (each
# agent restart re-runs a failed oneshot), never Requires= it (a dependency
# failure is not retried by Restart=always), and the oneshot retries itself.
set -u
F="$(cd "$(dirname "$0")/../files" && pwd)"
UI="$(cd "$(dirname "$0")/../../gobi-ui/files" && pwd)"
fail() { echo "FAIL $1"; exit 1; }
key() { grep -E "^$2=" "$1" | sed "s/^$2=//" | tr '\n' ' '; }   # all values of a key

case " $(key "$F/gobi-agent.service" After) " in *" ecofleet-identity.service "*) ;; *) fail "gobi-agent After= lacks ecofleet-identity.service" ;; esac
case " $(key "$F/gobi-agent.service" Wants) " in *" ecofleet-identity.service "*) ;; *) fail "gobi-agent Wants= lacks ecofleet-identity.service" ;; esac
grep -qE '^(Requires|BindsTo|Requisite)=.*ecofleet-identity' "$F/gobi-agent.service" && fail "gobi-agent hard-requires ecofleet-identity.service"
grep -qx 'Restart=on-failure' "$F/ecofleet-identity.service" || fail "ecofleet-identity.service does not retry (Restart=on-failure)"
grep -qE '^RestartSec=[0-9]+' "$F/ecofleet-identity.service" || fail "ecofleet-identity.service has no RestartSec="
case " $(key "$UI/gobi-ui.service" After) " in *" ecofleet-identity.service "*) ;; *) fail "gobi-ui After= lacks ecofleet-identity.service" ;; esac
case " $(key "$UI/gobi-ui.service" Wants) " in *" ecofleet-identity.service "*) ;; *) fail "gobi-ui Wants= lacks ecofleet-identity.service" ;; esac
echo "test_identity_units ok"
