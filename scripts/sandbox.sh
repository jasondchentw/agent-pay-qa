#!/usr/bin/env bash
# Run a command inside an agent-pay-qa network namespace (ported from agent-pay-harness @7270b48).
# unshare --user --map-root-user --net: unprivileged user+network namespace with ONLY loopback.
# The only way out is the egress proxy's unix socket (npm run firewall:up). No sudo; the box's
# network configuration is never touched; the namespace disappears when the command exits.
# Env is SCRUBBED (Jason 2026-10-16): only an allowlist survives. ANTHROPIC_API_KEY / ANTHROPIC_WORKSPACE_ID
# are passed only with APQA_SANDBOX_ADAPTER=1 (the CLI that hosts the LLM adapter); never to other tools.
set -euo pipefail
SOCK="${APQA_EGRESS_SOCKET:-/tmp/agent-pay-qa-egress.sock}"
keep=(PATH HOME USER LANG LC_ALL TZ TERM TMPDIR NODE_OPTIONS NODE_PATH APQA_GUARD_DIR APQA_GUARD_STATE)
[ "${APQA_SANDBOX_ADAPTER:-0}" = "1" ] && keep+=(ANTHROPIC_API_KEY ANTHROPIC_WORKSPACE_ID)
args=()
for v in "${keep[@]}"; do [ -n "${!v+x}" ] && args+=("$v=${!v}"); done
args+=("APQA_EGRESS_SOCKET=$SOCK" "APQA_SANDBOX=1")
exec env -i "${args[@]}" unshare --user --map-root-user --net -- bash -c 'ip link set lo up 2>/dev/null || true; exec "$@"' _ "$@"
