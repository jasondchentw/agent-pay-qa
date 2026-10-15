#!/usr/bin/env bash
# Read-only status (root needed to list nftables; the state file is world-readable).
STATE=${APQA_FIREWALL_STATE:-/run/agent-pay-qa/firewall.json}
[[ -f "$STATE" ]] && cat "$STATE" || echo "no state file at $STATE (firewall not applied)"
if [[ $EUID -eq 0 ]]; then nft list table inet agent_pay_qa 2>/dev/null || echo "table inet agent_pay_qa not loaded"; fi
