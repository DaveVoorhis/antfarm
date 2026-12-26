#!/usr/bin/env sh
set -eu

ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
DATA_DIR="${ANTFARM_DATA_DIR:-$ROOT_DIR/data}"
PID_FILE="$DATA_DIR/antfarm.pid"
LOG_FILE="$DATA_DIR/antfarm.log"

mkdir -p "$DATA_DIR"

if [ -f "$PID_FILE" ]; then
  PID="$(cat "$PID_FILE")"
  if kill -0 "$PID" 2>/dev/null; then
    echo "Antfarm daemon is already running (PID $PID)."
    exit 0
  fi
  rm -f "$PID_FILE"
fi

echo "Starting antfarm daemon in background..."
ANTFARM_DATA_DIR="$DATA_DIR" nohup node "$ROOT_DIR/src/server.mjs" "$@" >> "$LOG_FILE" 2>&1 &
PID=$!
echo "$PID" > "$PID_FILE"
sleep 0.4

if kill -0 "$PID" 2>/dev/null; then
  echo "Antfarm daemon started (PID $PID). Logs: $LOG_FILE"
else
  echo "Antfarm daemon failed to start. Check $LOG_FILE"
  rm -f "$PID_FILE"
  exit 1
fi
