#!/usr/bin/env sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

"$SCRIPT_DIR/stop-daemon.sh"
exec "$SCRIPT_DIR/start-daemon.sh" "$@"
