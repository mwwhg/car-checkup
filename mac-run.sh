#!/bin/sh
# macOS only: runs the Bluetooth commands under launchd, for editors and coding agents that macOS will not let use Bluetooth.
#   ./mac-run.sh scan              ./mac-run.sh setup my-car [--modules]
#   ./mac-run.sh serve [--car X]   ./mac-run.sh stop
D=$(cd "$(dirname "$0")" && pwd)
JOB=car-checkup.job
OUT="$D/mac-run.log"
PY="$D/.venv/bin/python"
[ -x "$PY" ] || { echo "Create .venv first (see README.md)"; exit 1; }
case "$1" in scan|setup|serve|stop) ;; *) sed -n '3,4p' "$0"; exit 1 ;; esac
launchctl remove "$JOB" 2>/dev/null
[ "$1" = stop ] && { echo stopped; exit 0; }
rm -f "$OUT"
if [ "$1" = serve ]; then shift; set -- "$D/server.py" "$@"; WAIT=90; else set -- "$D/elm.py" "$@"; WAIT=1200; fi
# launchd restarts a job that ends. So the job removes itself, even if this script was interrupted: nothing is ever sent twice.
launchctl submit -l "$JOB" -o "$OUT" -e "$OUT" -- /bin/sh -c 'J=$1; shift; "$@"; echo "[exit $?]"; sleep 5; launchctl remove "$J"; sleep 60' sh "$JOB" "$PY" -u "$@"
n=0
while [ $n -lt $WAIT ] && ! grep -qE '^(serving |\[exit )' "$OUT" 2>/dev/null; do sleep 1; n=$((n + 1)); done
grep -v '^\[exit ' "$OUT" 2>/dev/null
if grep -q '^serving ' "$OUT" 2>/dev/null; then echo "Stop with ./mac-run.sh stop"; exit 0; fi
launchctl remove "$JOB" 2>/dev/null
grep -q '^\[exit 0\]' "$OUT" 2>/dev/null
