#!/usr/bin/env bash
# Live verification (makes real network connections; run only after firewall:up, with approval):
# inside the sandbox direct connects fail, the proxy denies non-allowlisted hosts/ports and allows
# api.anthropic.com:443 (CONNECT only — no HTTP request, no API call).
set -euo pipefail
cd "$(dirname "$0")/.."
[ -S "${APQA_EGRESS_SOCKET:-/tmp/agent-pay-qa-egress.sock}" ] || { echo "proxy not running: npm run firewall:up"; exit 1; }
IN=$(scripts/sandbox.sh node scripts/egress-check.mjs); echo "sandbox: $IN"
node -e '
const r=JSON.parse(process.argv[1]); const f=[];
if(!r.sandbox) f.push("not in sandbox");
for (const k of ["direct_example_com","direct_anthropic","direct_ip_1_1_1_1"]) if (r[k]==="connected") f.push(k+" connected directly");
if(!/403/.test(r.proxy_example_com)) f.push("proxy allowed example.com");
if(!/403/.test(r.proxy_anthropic_port80)) f.push("proxy allowed port 80");
if(!/200/.test(r.proxy_anthropic)) f.push("proxy blocked api.anthropic.com:443");
if(f.length){console.error("FAIL:",f.join("; "));process.exit(1)} console.log("PASS: 7/7 egress checks");
' "$IN"
