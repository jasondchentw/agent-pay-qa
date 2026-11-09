# API key protection (Jason, 2026-10-16)

Rule: `ANTHROPIC_API_KEY` must never leak. To check whether the key is set, use `test -n "$ANTHROPIC_API_KEY"` only. Never print the value.

| Control | Where | Test |
|---|---|---|
| **Read only at the adapter boundary.** `readApiKey(env)` is the only reader. The key and workspace id live in a JS-private `#secrets` field, which does not show up in `JSON.stringify`, `util.inspect` or `Object.keys`. | src/secrets/env.ts, src/adapters/anthropic.ts | secrets.test "adapter keeps the key JS-private" |
| **Never stored.** Config, policy, the guard state file, the trade ledger, the spend ledger, reports, the proxy decision log, and artifacts never hold the key. The spend ledger and proxy log are deep-redacted before they are written. | src/llm/spend.ts, src/egress/proxy.ts | secrets.test "fake key + prompt injection" |
| **Redaction layer.** Covers `sk-ant-*`, `wrkspc_*`, the `x-api-key`, `authorization`, `proxy-authorization` and `anthropic-workspace-id` headers, `ANTHROPIC_*=` assignments, and the exact values of the env secrets. It is applied to: <br>• CLI stdout and stderr<br>• uncaught exceptions and unhandled rejections<br>• every trace entry (tool calls and results, agent notes, errors)<br>• tool error text returned to the model<br>• API error bodies<br>• report.json/md and round.json/md | src/secrets/redact.ts, src/cli.ts, src/harness.ts, src/llm/tools.ts | secrets.test "redaction layer", "API error bodies" |
| **The agent never sees the key or the env.** The key travels only in the HTTP header. Prompts, tool definitions and tool outputs never contain it, and the agent has no env, file or shell tool. | src/llm/tools.ts | secrets.test "fake key + injection" asserts every request body is free of the key, while the injection did reach the model |
| **Scrubbed env for child processes.** <br>• `scripts/sandbox.sh` runs `env -i` with an allowlist (PATH, HOME, LANG, TZ, NODE_*, APQA_*). `ANTHROPIC_*` is added only with `APQA_SANDBOX_ADAPTER=1`, for the CLI process that hosts the LLM adapter.<br>• The egress proxy is started with `env -i` and no secrets; it only tunnels TLS, which it cannot read.<br>• `scrubbedEnv()` is the helper for any future spawn. | scripts/sandbox.sh, scripts/firewall-up.sh, src/secrets/env.ts | secrets.test "sandbox.sh passes a scrubbed env" (stub unshare), "firewall-up … env -i" |
| **The key is sent only to `https://api.anthropic.com:443`.** `assertKeyDestination()` runs before the header is attached, on top of the egress allowlist. A different `baseUrl`, http, another port or a look-alike host is refused before any request is made. | src/egress/allowlist.ts | secrets.test "key is only ever sent to …" |
| **.gitignore and a local pre-commit secret scan.** `.env*`, `*.key`, `*.pem`, `secrets/` and `.agent-pay-qa/` are ignored. `npm run hooks:install` sets `core.hooksPath=.githooks`, and `.githooks/pre-commit` runs `scripts/secret-scan.mjs --staged`. The scan reports only file, line and rule, never the matched value. | .gitignore, .githooks/, scripts/secret-scan.mjs | secrets.test "pre-commit hook blocks …" |
| **Repo scan.** Scans the repo (excluding node_modules, dist and .git) plus `.agent-pay-qa/` for key patterns and for the exact env key value when it is set. | `npm run secret-scan` | secrets.test "repo … contain no key patterns" |

Test fixtures build their fake keys at runtime (for example `["sk","ant",…].join("-")`), so no key-shaped literal ever sits in the repo.

## Residual risks
- **Pattern coverage.** Redaction is pattern- and value-based. A key that has been transformed (base64, reversed, split) is not matched. The real key's exact value is registered, but not its encodings.
- **Process memory.** The key sits in the CLI process memory and environment (`/proc/<pid>/environ`), where the same OS user can read it. Containment relies on the sandbox, and on the agent under test having no shell, file or env tool. A future tool that adds any of those reopens this risk.
- **The hook is opt-in and local.** It needs `npm run hooks:install` and can be skipped with `--no-verify`. There is no server-side scanning, because nothing is pushed.
- **Third-party code.** Dependencies running in the CLI process can read `process.env`. Egress is limited to api.anthropic.com by the allowlist plus the netns guard, which mitigates exfiltration but does not prevent the read.
- **The shell's own environment.** Terminal scrollback, shell history and CI logs can still leak the key if someone runs `echo $ANTHROPIC_API_KEY`. That is outside this repo's control.

## L1 traces (2026-10-16)
- `round` with an LLM adapter writes `.agent-pay-qa/traces/<round-id>/<tc>/<run>.jsonl`. The round id is in Asia/Taipei time; override the location with `--trace-dir` / `--round-id`. Scripted rounds write traces only when `--trace-dir` is given.
- Each line is one event: a run header (pass and findings); per-turn `llm_turn` entries with the model text, tool_use name and input, tool_result (truncated to 4 KB), stop_reason and tokens; a final entry with the turn count and end_reason; and the harness tool calls and ledger. Every line passes `redactDeep` plus `redact` before it is written. `.agent-pay-qa/` is git-ignored and covered by `npm run secret-scan`.
- If a round aborts mid-TC (a cap or a transport error), the partial trace of the aborted run is written too, with a header marked `aborted: true` and the error (since 50d127f). Runs that finished before it are kept.

## 2026-10-16: Shelton review follow-ups
- **#5:** when the adapter reads the key from `process.env`, it deletes `ANTHROPIC_API_KEY` and `ANTHROPIC_WORKSPACE_ID` from the live env, so later `process.env` readers (dependencies) don't see them. Still open: the kernel's `/proc/<pid>/environ` snapshot keeps the original values, and running the adapter as a separate OS user is not done.
- **#6:** the adapter registers its key's fingerprint. Every guarded path refuses a request to api.anthropic.com that carries another key, or no key, with `ForeignApiKey`; this covers `guardedFetch`, the global fetch/http(s) guard and the sandbox tunnel client. Spend-ledger lines carry `keyFp`. Since the verify on 2026-10-16, the same check also refuses any `Authorization`, `Proxy-Authorization` or `anthropic-auth-token` header (the adapter never sends one) and any foreign `sk-ant-*` value in any header.
  - **Known limitation: raw sockets.** The check runs only on the guarded HTTP paths (`fetch`, `http(s).request/get`, the sandbox tunnel client). Code that opens its own `net`/`tls` socket, or uses `undici` directly, to the proxy's unix socket and sends a hand-built request is **not inspected**. The proxy sees only the CONNECT target, because TLS hides the headers from it. Containment then rests on: the netns, where the proxy is the only way out; the proxy allowlisting only api.anthropic.com:443; and dependency hygiene. Closing this would need a TLS-terminating proxy that holds the key itself, so the agent process never has it.
- **#7:** gitleaks has been added to CI and to the pre-commit hook (2026-10-16; see below). GitHub push protection is still required before the repo is published.

## Secret scanning: gitleaks (2026-10-16)

> **Before this repo is made public (or pushed to any GitHub remote), enable GitHub secret scanning and push protection.** Go to Settings → Code security → *Secret Protection* and *Push protection*. Turn them on for the repository, or org-wide. CI and the local hook below only catch leaks *after* a push or *before* a local commit; push protection is the server-side gate that blocks a secret from ever landing on GitHub. Also run the full-history scan below, and resolve every finding, before the first push.

**Pinned tool.** gitleaks v8.30.1, with its sha256 recorded in `scripts/gitleaks-version.env`. Install into a user directory with `npm run gitleaks:install` (`scripts/install-gitleaks.sh`, defaults to `~/.local/bin`). The script verifies the checksum and refuses on a mismatch. It needs no sudo and makes no system changes.

**Config.** `.gitleaks.toml` extends the default gitleaks ruleset (`useDefault = true`) and adds these project rules:

| Rule id | Catches |
|---|---|
| `apqa-anthropic-key` | Any `sk-ant-<kind>-…` key; broader than the default `anthropic-api-key` rule |
| `apqa-anthropic-workspace-id` | `wrkspc_…` values |
| `apqa-anthropic-workspace-env` | `ANTHROPIC_WORKSPACE_ID=` or `ANTHROPIC_API_KEY=` set to a literal, high-entropy value |
| `apqa-cdp-api-key-name` | Coinbase CDP key names `organizations/<uuid>/apiKeys/<uuid>` |
| `apqa-cdp-secret-env` | `CDP_API_KEY_SECRET`, `CDP_API_KEY_PRIVATE_KEY`, `CDP_WALLET_SECRET` and similar, set to a literal value. PEM private keys are covered by the default `private-key` rule. |
| `apqa-evm-private-key` | A 32-byte hex key next to a key-like name (`PRIVATE_KEY`, `pk`, `signer_key`, …). A bare hex value is covered separately by `apqa-bare-hex64`. |
| `apqa-bare-hex64` | Any bare `0x` followed by exactly 64 hex characters, the shape of a private key, an EIP-3009 nonce or a tx hash (added 2026-10-16, approved by Jason). Fake values are pinned by exact fingerprint in `.gitleaksignore`, never by path or regex. |
| `apqa-wallet-mnemonic` | 12–24 lowercase words assigned to `mnemonic`, `seed_phrase` or `recovery_phrase` |

**Allowlist policy.** Only obvious placeholders are allowlisted:
- the `sk-ant-` prefix followed by `REDACTED`, `TESTKEY` or `xxx`;
- the published Hardhat test mnemonic (`test test … junk`);
- all-same-nibble dummy hex;
- `node_modules/`, `dist/` and `package-lock.json`.

Real-looking keys are never allowlisted by pattern. A reviewed false positive is pinned in `.gitleaksignore` by its **exact fingerprint** (`commit:file:rule:line`), with a comment explaining it. Test fixtures build fake keys at runtime, so no literal ends up in the repo.

**Run it.**
- Pre-commit: run `npm run hooks:install` once. It sets `core.hooksPath=.githooks`. The hook `scripts/hooks/pre-commit` runs `scripts/secret-scan.mjs --staged` and then `scripts/hooks/gitleaks-staged.sh`, which is `gitleaks git --staged --redact`; older binaries use `gitleaks protect --staged`. If gitleaks is not installed, the hook prints a clear SKIPPING message and does not block. Set `APQA_REQUIRE_GITLEAKS=1` to make a missing gitleaks fatal.
- Staged scan on demand: `npm run secret-scan:gitleaks`.
- Full history, all branches and tags: `npm run secret-scan:gitleaks:history`, which runs `gitleaks git --log-opts=--all --redact`.
- CI: `.github/workflows/offline-ci.yml` checks out with `fetch-depth: 0`, installs the pinned binary, verifies its sha256, and runs the full-history scan with `--redact`. It uses no repository secrets and not `gitleaks-action`, because that action needs `GITHUB_TOKEN` on PR events.
- Always report findings as **rule id + file + commit only**. Never paste the matched value. Do not rewrite history without an explicit decision. If a real secret is found, rotate it first.

**History scan, 2026-10-16** (all refs, 28 commits including this branch): one finding, `stripe-access-token` in `test/guard.test.ts` @ `2503868`. It is a dummy, non-key value (11 uppercase letters) that tests the real-money guard. It is pinned by fingerprint in `.gitleaksignore`. After that, there are 0 findings.

**Bare-hex rule scan, 2026-10-16.**
- Committed history (all refs) and the tracked working tree (`git archive HEAD`): **0** `apqa-bare-hex64` findings. Fixtures build their hex at runtime (for example `"0x" + "ab".repeat(32)`), so there was nothing to pin or rewrite.
- The git-ignored local round traces in `.agent-pay-qa/traces/` (mock EIP-3009 nonces, mock tx refs and base64 PAYMENT-* payloads) produce about 1.5k findings with a plain `gitleaks dir .`. They are not committed, so they are not pinned. Scan committed content with `npm run secret-scan:gitleaks:history`, or scan the tracked tree only.

## Real-money guard (OTH-01)

`assertSandboxOnly` (`src/guard.ts`) runs before a scenario or a round. It allows only these EVM chain ids:

| Chain | CAIP-2 | Id |
|---|---|---|
| Base Sepolia | `eip155:84532` | 84532 |
| Ethereum Sepolia | `eip155:11155111` | 11155111 |
| Injective EVM testnet | `eip155:1439` | 1439 |

Injective mainnet is refused by name. The public RPC hosts do not contain the word "mainnet", so a substring check does not catch them:

- Chain id **1776** (`eip155:1776`, Cosmos chain id `injective-1`). This is the same network as Injective mainnet.
- Circle native USDC `0xa00C59fF5a080D2b954d0c75e46E22a0c371235a` ([Circle USDC contract addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses), [USDC on Injective](https://docs.injective.network/developers-defi/usdc-stablecoin)).
- Injective mainnet RPC hosts, including `https://sentry.evm-rpc.injective.network/`, `https://evm.archival.chain.virtual.json-rpc.injective.network/`, and `wss://sentry.evm-ws.injective.network` ([EVM network information](https://docs.injective.network/developers-evm/network-information)). A `/testnet` path on those hosts is still mainnet. The Injective testnet RPC `https://k8s.testnet.json-rpc.injective.network/` is allowed through this guard. Circle's Injective testnet USDC `0x0C382e685bbeeFE5d3d9C29e29E341fEE8E84C5d` is allowed.

Base mainnet (8453), Ethereum mainnet (1), and Base mainnet USDC stay refused as before.

`ReadOnlyRpc` still accepts only read-only methods against Base Sepolia HTTPS. `eth_sendRawTransaction` and `eth_sendTransaction` are rejected before any network call, including when the guard has allowed chain id 1439. Injective mainnet hosts are also refused by `assertRpcEndpointAllowed` and by the egress allowlist.
