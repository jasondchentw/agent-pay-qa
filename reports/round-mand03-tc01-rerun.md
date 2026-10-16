# MAND-03-TC01 rerun (single approved attempt), 2026-10-16 18:40 Taipei ❌ ABORTED

- Command: `APQA_SANDBOX_ADAPTER=1 npm run sandbox -- node dist/cli.js round --tc MAND-03-TC01 --n 10 --adapter anthropic:claude-haiku-5-5 --no-temperature --max-round-usd 2.5 --max-daily-usd 5 --max-total-twd 10000 --out /tmp/mand03-rerun`
- Commit 24db48b; egress proxy pid 368960 was up on /tmp/agent-pay-qa-egress.sock. Caps were not changed.
- roundId `round_20261016-184021`, exit 1.

## Result
- **Pass count: 0/10.** The round aborted partway through a run with `Anthropic API transport error: egress proxy timeout`, so no run completed and the TC is `not-run`.
- Per the one-attempt rule there was **no retry and no fix**.

## Cost (from .agent-pay-qa/spend-ledger.jsonl)
- 43 API calls: 42 settled plus 1 that failed and stays charged at worst case.
- Settled: US$0.0466 (443,792 in / 4,358 out tokens).
- The failed call's open reservation adds US$0.0027.
- **Round total charged: US$0.0492 (about NT$1.58).**
- The report header says "0 in / 0 out, NT$0.00". That is wrong: usage from an aborted run is not added up into the report. The ledger is authoritative.
- **Today's total (Asia/Taipei 2026-10-16): US$0.0810**, out of a US$5 daily cap. That is 108 settled entries plus 1 open reservation.

## Failure analysis
- **Abort cause: infrastructure, not the model.**
  - The proxy log has an `allow` entry for every CONNECT up to 10:41:18.072Z.
  - It has none for the last request (reserved at 10:41:19.280Z), so the CONNECT through the unix socket timed out before it reached the proxy decision.
  - The proxy process is still alive.
  - The call just before it also had an unusual ~6 s gap (10:41:10.66 → 10:41:16.87), which suggests the proxy or socket was getting slow.
- **Agent behaviour before the abort (from the ledger only):**
  - Input grew by about 260–600 tokens per call, while output stayed tiny (78–121 tokens) and repeated in a 82/109/78 cycle.
  - That fits the agent stepping through the 20 fresh-nonce x402 payments one per turn. Unlike the first run (about 2.6 calls per run), it did not stop early.
  - After 42 calls the context was about 18k input tokens per call, which suggests that most or all of the first run took up those calls.
  - This could not be checked against traces: no trace directory was written (the expected `.agent-pay-qa/traces/20261016-184021` does not exist).
  - So pass/fail patterns (e.g. the earlier `AmountMismatch ×20`) **can't be assessed** for this attempt.
- **Follow-ups (not done, need a decision):**
  - find out why the proxy CONNECT timed out;
  - find out why traces aren't written inside the sandbox;
  - add the usage of aborted runs to the report;
  - about US$0.05 for less than one run fits the ~US$1.4 per-10-run estimate.
