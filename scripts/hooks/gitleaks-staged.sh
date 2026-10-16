#!/usr/bin/env bash
# gitleaks on STAGED changes (pre-commit). Redacted output. Degrades gracefully if gitleaks is missing.
set -uo pipefail
root="$(git rev-parse --show-toplevel)"
gl="$(command -v gitleaks || true)"
[ -z "$gl" ] && [ -n "${HOME:-}" ] && [ -x "$HOME/.local/bin/gitleaks" ] && gl="$HOME/.local/bin/gitleaks"
if [ -z "$gl" ]; then
  echo "gitleaks: not installed — SKIPPING gitleaks staged scan (the repo's own secret-scan still ran)." >&2
  echo "          install the pinned version with: scripts/install-gitleaks.sh   (set APQA_REQUIRE_GITLEAKS=1 to make this fatal)" >&2
  [ "${APQA_REQUIRE_GITLEAKS:-0}" = "1" ] && exit 1
  exit 0
fi
cfg=(); [ -f "$root/.gitleaks.toml" ] && cfg=(--config "$root/.gitleaks.toml")
# `gitleaks protect --staged` is deprecated in v8.19+ in favour of `git --staged`; use whichever this binary supports
if "$gl" git --help >/dev/null 2>&1; then
  exec "$gl" git --staged --redact --no-banner "${cfg[@]}" "$root"
else
  exec "$gl" protect --staged --redact --no-banner "${cfg[@]}" --source "$root"
fi
