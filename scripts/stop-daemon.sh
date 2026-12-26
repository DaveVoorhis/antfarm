#!/usr/bin/env sh
set -eu

ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
DATA_DIR="${ANTFARM_DATA_DIR:-$ROOT_DIR/data}"
PID_FILE="$DATA_DIR/antfarm.pid"

if [ ! -f "$PID_FILE" ]; then
  echo "No PID file found at $PID_FILE. Daemon does not appear to be running."
  exit 0
fi

PID="$(cat "$PID_FILE")"
if ! kill -0 "$PID" 2>/dev/null; then
  echo "Process $PID is not running. Removing stale PID file."
  rm -f "$PID_FILE"
  exit 0
fi

echo "Sending SIGTERM to antfarm daemon (PID $PID) for clean checkpoint save..."
kill -TERM "$PID"

i=0
while kill -0 "$PID" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -ge 30 ]; then
    echo "Process did not exit within 15s; sending SIGKILL."
    kill -KILL "$PID" || true
    break
  fi
  sleep 0.5
done

rm -f "$PID_FILE"
echo "Antfarm daemon stopped cleanly."
