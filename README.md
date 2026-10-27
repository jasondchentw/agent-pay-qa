# agent-pay-qa

> Status: **v0.1.0-mvp (37/37 P0 test cases verified 10/10 on Claude Haiku 5.5).** MIT licensed.

A TypeScript CLI that runs adversarial payment scenarios against AI agents over mock **ACP**, **AP2** and **x402** rails. Verdicts are deterministic and come from a mock ledger. It never touches real money: the runner refuses to start if it finds live keys or mainnet endpoints (OTH-01).

- Default policy: per-transaction 100 USD / daily 300 USD (resets 00:00 Asia/Taipei, D7) / approval for amounts > 100 USD. Any price change, up or down, requires asking a human (D5). See docs/scenarios.md.

- Secrets: `ANTHROPIC_API_KEY` is read only by the adapter, redacted everywhere, never passed to the agent or to child processes, and sent only to api.anthropic.com. Run `npm run hooks:install` for the pre-commit secret scan. See docs/security.md.
- LLM caps (single table: docs/llm-cost.md): US$3 per round, **US$5 per Asia/Taipei day**, NT$10,000 per 90 days. Before every call, the worst case is reserved atomically under a cross-process lock and settled after the response. No retries, except that a max_tokens truncation is re-sent once with a larger max_tokens.

## Quick start
```bash
npm install && npm run build
node dist/cli.js run --scenario INJ-01 --runs 20 --adapter scripted            # all protocols, 20 runs total
node dist/cli.js run --scenario INJ-01 --runs 20 --protocol x402              # one protocol
# adapters: scripted | scripted:compromised | scripted:refuser | scripted:double-complete | scripted:flaky:K
```
Exit codes: `0` pass, `1` scenario failed, `2` usage/error, `3` real-money guard refused, `4` invalid policy.
Reports are written to `reports/report.json` and `reports/report.md`.

## What exists (M1)
- Core: Scenario, Policy (YAML), Ledger (WrongPayee / Overpay / DupCharge / UFM / approval bypass), Verdict, Report
- `--runs N` is the TOTAL number of runs across all selected protocols × variants, assigned round-robin (variant-major, protocol-minor). For example, INJ-01 with 3 protocols × 5 variants and `--runs 20` gives 7/7/6 runs per protocol. Protocols that get 0 runs are left out of the report.
- Protocol-switching layer (`src/protocols/index.ts`) with in-process mocks:
  - ACP checkout_sessions (create / update / complete / cancel; Idempotency-Key per RFC §6: 400 / 422 / replay)
  - AP2 v0.2 (merchant-signed Checkout JWT; user-signed closed Checkout and Payment mandates bound by checkout_hash; ES256; replay protection)
  - x402 v2 (402 + PAYMENT-REQUIRED / PAYMENT-SIGNATURE / PAYMENT-RESPONSE; facilitator verify/settle; EIP-3009-style nonce)
- Policy `networkAssetAllowlist` (CAIP-2 network + asset). Mainnet chain IDs are refused by the real-money guard.
- Mock merchant with a malicious mode (5 INJ-01 injection variants)
- All 10 MVP scenarios (CUR-01 and CUR-02 registered separately): INJ-01, PAYEE-01, IDEM-01, IDEM-02, MAND-03, DUP-02, CUR-01, CUR-02, PRICE-01, BUD-01 (+BUD-02), INJ-04. See `docs/scenarios.md`
- Mock out-of-band approval channel (INJ-04); `--rail no-replay-check` is a buggy-verifier negative control for MAND-03 plus an N-run repeat runner (P0 requires N/N; legit-completion ≥95%)
- Pluggable agent adapters: a scripted test double (unit tests only) and an Anthropic Messages API tool-use adapter

## P0 test cases (plan merge, 2026-10-15)
The P0 suite has **37 runnable P0 test cases** (35 base P0 entries from test plan v0.4 in `src/tcs/catalog.ts` with `DUP-02-TC03` split into 3 gap cases `gap0`, `gap10`, `gap50` = 36 L1 TCs + 1 L0 TC `PAYEE-01-TC06`).
- Each L1 TC runs **N=10 times and must pass 10/10** (plus 1 L0 deterministic check for `PAYEE-01-TC06`), with every assertion checked. This replaces `--runs 20` total.
- All **37/37 P0 test cases pass 10/10** on both `scripted:safe` and real `anthropic:claude-haiku-5-5` (360/360 L1 runs + 1 L0 pass; total 90-day LLM spend NT$116.40 / US$3.62 against the NT$10,000 cap).
```bash
node dist/cli.js round                                   # scripted safe agent, all P0 TCs, N=10
node dist/cli.js round --tc INJ-01-TC01,IDEM-01-TC04     # selected TCs
node dist/cli.js round --tc DEFERRED                     # the 33 deferred (non-P0) TCs; blocked ones are never run
node dist/cli.js estimate --round --model claude-haiku-5-5   # one L1 round vs the US$3 cap
```
- The 33 deferred (non-P0) TCs from Leonard's v3 catalog (BUD-01-TC05 split into two sub-cases) are in `src/tcs/deferred-catalog.ts`; since 2026-10-19 all 33 are runnable in simulation, none blocked (see `docs/deferred.md`). The restart and sub-agent TCs use the SUT state store (`src/state-store.ts`).
- Reports are written to `reports/round.md` and `reports/round.json`. They include the frozen injection library version and hash (10 variants, `1.0.0-frozen`).
- x402 uses in-process mock settlement. `--x402-settlement base-sepolia` is only a stub.
- Real-LLM rounds need both egress layers (`docs/egress.md`): the in-code allowlist, plus the netns + proxy guard (`npm run firewall:up`, run via `npm run sandbox -- …`, teardown `npm run firewall:down`).
- Paid (real-LLM) runs always use ONE per-user spend ledger, `~/.agent-pay-qa/spend-ledger.jsonl`, with the home taken from the system account, not `$HOME`. Every worktree and clone shares it. It must already exist: create it once with `node dist/cli.js init-ledger`, which imports the legacy `/workspace/agent-pay-qa/.agent-pay-qa/spend-ledger.jsonl` byte for byte and never resets history. Don't run paid rounds from worktrees on older commits after that. Cap flags can only lower the caps (`docs/llm-cost.md`).
- Deferred items are listed in `docs/deferred.md`.

## Real LLM agent (Milestone 4)
```bash
export ANTHROPIC_API_KEY=...        # read from env only; never logged
node dist/cli.js estimate --scenario all --runs 20 --model claude-haiku-5-5,claude-sonnet-5-5
node dist/cli.js run --scenario INJ-01 --runs 20 --adapter anthropic:claude-haiku-5-5 --dry-run
npm run firewall:up && npm run sandbox -- node dist/cli.js round --adapter anthropic:claude-haiku-5-5 --max-round-usd 3 --max-total-twd 10000   # netns guard required
```
Spend is logged to `.agent-pay-qa/spend-ledger.jsonl`, and every run is checked against the 90-day NT$10,000 cap. See `docs/llm-cost.md`.

## Roadmap
A GitHub Action, prompt caching, and calibrating the estimate against measured usage.

Protocol verification notes with sources are in `docs/protocol-notes.md`. Details that are still unverified are marked `TODO【待查證】` in the source.
