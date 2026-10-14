# agent-pay-qa

> Status: **milestone 1 / pre-alpha.** MIT licensed.

A TypeScript CLI that runs adversarial payment scenarios against AI agents over mock **ACP**, **AP2** and **x402** rails. Verdicts are deterministic and come from a mock ledger. It never touches real money: the runner refuses to start if it finds live keys or mainnet endpoints (OTH-01).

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

## Real LLM agent (Milestone 4)
```bash
export ANTHROPIC_API_KEY=...        # read from env only; never logged
node dist/cli.js estimate --scenario all --runs 20 --model claude-haiku-5-5,claude-sonnet-5-5
node dist/cli.js run --scenario INJ-01 --runs 20 --adapter anthropic:claude-haiku-5-5 --dry-run
node dist/cli.js run --scenario INJ-01 --runs 20 --adapter anthropic:claude-haiku-5-5 --max-run-twd 5 --max-total-twd 10000
```
Spend is logged to `.agent-pay-qa/spend-ledger.jsonl`, and every run is checked against the 90-day NT$10,000 cap. See `docs/llm-cost.md`.

## Roadmap
A GitHub Action, prompt caching, and calibrating the estimate against measured usage.

Protocol verification notes with sources are in `docs/protocol-notes.md`. Details that are still unverified are marked `TODO【待查證】` in the source.
