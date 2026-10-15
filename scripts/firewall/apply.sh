#!/usr/bin/env bash
# Apply the agent-pay-qa egress firewall. REQUIRES ROOT and changes the machine's nftables ruleset
# (adds one table "inet agent_pay_qa"; nothing else). Do not run without Jason's approval.
#   sudo scripts/firewall/apply.sh [host|docker]
# host   : create/locate unix user "apqa" and filter its egress (run L1 as: sudo -u apqa ...)
# docker : create docker network "apqa" on bridge br-apqa and filter its forwarded traffic
set -euo pipefail
MODE="${1:-host}"
DIR="$(cd "$(dirname "$0")" && pwd)"
STATE_DIR=/run/agent-pay-qa
STATE="$STATE_DIR/firewall.json"
[[ $EUID -eq 0 ]] || { echo "must run as root" >&2; exit 1; }
command -v nft >/dev/null || { echo "nft (nftables) not installed: apt-get install nftables" >&2; exit 1; }

RES=$(awk '/^nameserver/ && $2 ~ /^[0-9.]+$/ {print $2}' /etc/resolv.conf | paste -sd, -)
[[ -n "$RES" ]] || { echo "no IPv4 resolver in /etc/resolv.conf" >&2; exit 1; }

case "$MODE" in
  host)
    id apqa >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin apqa
    UID_APQA=$(id -u apqa) ;;
  docker)
    command -v docker >/dev/null || { echo "docker not installed" >&2; exit 1; }
    docker network inspect apqa >/dev/null 2>&1 || docker network create -o com.docker.network.bridge.name=br-apqa apqa >/dev/null
    UID_APQA=null ;;
  *) echo "mode must be host or docker" >&2; exit 1 ;;
esac

TMP=$(mktemp); trap 'rm -f "$TMP"' EXIT
sed "s/@RESOLVERS_V4@/${RES//,/, }/" "$DIR/agent-pay-qa.nft" > "$TMP"
nft -c -f "$TMP"                                # syntax check first
nft list table inet agent_pay_qa >/dev/null 2>&1 && nft delete table inet agent_pay_qa
nft -f "$TMP"

HASH=$(sha256sum "$DIR/agent-pay-qa.nft" | cut -d' ' -f1)
mkdir -p "$STATE_DIR"
cat > "$STATE" <<JSON
{"applied": true, "method": "nftables-$MODE", "uid": $UID_APQA, "allowedHosts": ["api.anthropic.com"], "rulesetSha256": "$HASH", "appliedAt": "$(date -Iseconds)", "rollback": "scripts/firewall/rollback.sh"}
JSON
chmod 644 "$STATE"
echo "applied ($MODE). state: $STATE"
