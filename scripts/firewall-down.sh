#!/usr/bin/env bash
# Teardown: stop the egress proxy, remove its socket, pid and state files. Nothing else to revert:
# the box's network config is never modified and each namespace ends with its process.
# The decision log (.agent-pay-qa/egress-proxy.log/.out) is kept for audit.
set -euo pipefail
cd "$(dirname "$0")/.."
DIR="${APQA_GUARD_DIR:-.agent-pay-qa}"
SOCK="${APQA_EGRESS_SOCKET:-/tmp/agent-pay-qa-egress.sock}"
if [ -f "$DIR/egress-proxy.pid" ]; then
  PID="$(cat "$DIR/egress-proxy.pid")"
  kill "$PID" 2>/dev/null || true
  for _ in $(seq 1 50); do kill -0 "$PID" 2>/dev/null || break; sleep 0.1; done
  kill -0 "$PID" 2>/dev/null && kill -9 "$PID" 2>/dev/null || true
fi
rm -f "$DIR/egress-proxy.pid" "$SOCK" "$DIR/egress-guard.state.json"
echo "egress guard down"
