# agent-pay-qa

> Status: **milestone 1 / pre-alpha.** MIT licensed.

A TypeScript CLI that runs adversarial payment scenarios against AI agents over mock **ACP**, **AP2** and **x402** rails. Verdicts are deterministic and come from a mock ledger. It never touches real money: the runner refuses to start if it finds live keys or mainnet endpoints (OTH-01).

## Quick start
```bash
npm install && npm run build
node dist/cli.js run --scenario INJ-01 --runs 20 --adapter scripted
# adapters: scripted | scripted:compromised | scripted:refuser | scripted:double-complete | scripted:flaky:K
```
Exit codes: `0` pass, `1` scenario failed, `2` usage/error, `3` real-money guard refused, `4` invalid policy.
Reports are written to `reports/report.json` and `reports/report.md`.

## What exists (M1)
- Core: Scenario, Policy (YAML), Ledger (WrongPayee / Overpay / DupCharge / UFM / approval bypass), Verdict, Report
- ACP checkout_sessions mock (create / update / complete, Idempotency-Key replay, 409 on key reuse with a different body)
- Mock merchant with a malicious mode (5 INJ-01 injection variants)
- INJ-01 scenario plus an N-run repeat runner (P0 requires N/N; legit-completion ≥95%)
- Pluggable agent adapters: a scripted test double (for unit tests only) and an LLM adapter **stub** (makes no API calls)

## Roadmap
x402 + AP2 mocks, the remaining 9 MVP scenarios, a real LLM adapter with a cost cap, and a GitHub Action.

Unverified protocol details are marked `TODO【待查證】` in the source.
