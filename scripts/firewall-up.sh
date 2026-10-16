#!/usr/bin/env bash
# Start the egress proxy (outside the sandbox) and write the guard state file. Undo: npm run firewall:down
# Needs: a built repo (npm run build). No root, no system network changes.
set -euo pipefail
cd "$(dirname "$0")/.."
DIR="${APQA_GUARD_DIR:-.agent-pay-qa}"
SOCK="${APQA_EGRESS_SOCKET:-/tmp/agent-pay-qa-egress.sock}"
mkdir -p "$DIR"
if [ -f "$DIR/egress-proxy.pid" ] && kill -0 "$(cat "$DIR/egress-proxy.pid")" 2>/dev/null; then echo "already running"; else
  # proxy needs no secrets: scrubbed env (no ANTHROPIC_*), it only tunnels TLS it cannot read
  env -i PATH="$PATH" HOME="$HOME" APQA_EGRESS_SOCKET="$SOCK" APQA_EGRESS_LOG="$DIR/egress-proxy.log" nohup node dist/egress/proxy-main.js >> "$DIR/egress-proxy.out" 2>&1 &
  echo $! > "$DIR/egress-proxy.pid"
  for _ in $(seq 1 100); do [ -S "$SOCK" ] && break; sleep 0.1; done
fi
[ -S "$SOCK" ] || { echo "proxy failed to start"; exit 1; }
cat > "$DIR/egress-guard.state.json" <<JSON
{"applied": true, "method": "netns-proxy", "allowedHosts": ["api.anthropic.com"], "allowedPorts": [443], "socket": "$SOCK", "appliedAt": "$(date -Iseconds)", "systemChanges": "none", "rollback": "npm run firewall:down"}
JSON
echo "egress guard up (effective only for commands run via npm run sandbox -- …)"
