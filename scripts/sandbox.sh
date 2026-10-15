#!/usr/bin/env bash
# Run a command inside an agent-pay-qa network namespace (ported from agent-pay-harness @7270b48).
# unshare --user --map-root-user --net: unprivileged user+network namespace with ONLY loopback.
# The only way out is the egress proxy's unix socket (npm run firewall:up). No sudo; the box's
# network configuration is never touched; the namespace disappears when the command exits.
set -euo pipefail
export APQA_EGRESS_SOCKET="${APQA_EGRESS_SOCKET:-/tmp/agent-pay-qa-egress.sock}"
export APQA_SANDBOX=1
exec unshare --user --map-root-user --net -- bash -c 'ip link set lo up 2>/dev/null || true; exec "$@"' _ "$@"
