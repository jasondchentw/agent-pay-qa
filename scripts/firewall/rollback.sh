#!/usr/bin/env bash
# Remove the agent-pay-qa firewall table and state file (root). Leaves the apqa user / docker network in place.
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo "must run as root" >&2; exit 1; }
nft list table inet agent_pay_qa >/dev/null 2>&1 && nft delete table inet agent_pay_qa
rm -f /run/agent-pay-qa/firewall.json
echo "rolled back"
