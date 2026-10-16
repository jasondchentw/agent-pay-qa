#!/usr/bin/env bash
# Install the pinned gitleaks into a USER dir (default ~/.local/bin); verifies the sha256. No sudo, no system changes.
# Linux x86_64 only (the pinned checksum). Usage: scripts/install-gitleaks.sh [bin-dir]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=/dev/null
. "$here/gitleaks-version.env"
bin="${1:-$HOME/.local/bin}"
[ "$(uname -s)-$(uname -m)" = "Linux-x86_64" ] || { echo "install-gitleaks: only linux x86_64 is pinned; install gitleaks v$GITLEAKS_VERSION manually" >&2; exit 2; }
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
tgz="gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz"
curl -fsSL -o "$tmp/$tgz" "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/${tgz}"
echo "${GITLEAKS_SHA256_LINUX_X64}  $tmp/$tgz" | sha256sum -c - >/dev/null || { echo "install-gitleaks: CHECKSUM MISMATCH, refusing" >&2; exit 1; }
tar -xzf "$tmp/$tgz" -C "$tmp" gitleaks
mkdir -p "$bin"; install -m 0755 "$tmp/gitleaks" "$bin/gitleaks"
echo "gitleaks $("$bin/gitleaks" version) installed to $bin (sha256 verified)"
