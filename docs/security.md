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
- If a round aborts mid-TC (a cap or a transport error), the trace of the aborted run is not written. Runs that finished before it are kept.

## 2026-10-16: Shelton review follow-ups
- **#5:** when the adapter reads the key from `process.env`, it deletes `ANTHROPIC_API_KEY` and `ANTHROPIC_WORKSPACE_ID` from the live env, so later `process.env` readers (dependencies) don't see them. Still open: the kernel's `/proc/<pid>/environ` snapshot keeps the original values, and running the adapter as a separate OS user is not done.
- **#6:** the adapter registers its key's fingerprint. Every guarded path refuses a request to api.anthropic.com that carries another key, or no key, with `ForeignApiKey`; this covers `guardedFetch`, the global fetch/http(s) guard and the sandbox tunnel client. Spend-ledger lines carry `keyFp`. Still open: code that opens its own raw socket to the proxy is not covered.
- **#7:** CI or server-side secret scanning is still open. There is no remote; add gitleaks or GitHub push protection before anything is published.
