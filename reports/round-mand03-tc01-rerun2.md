# MAND-03-TC01 rerun 2 (single approved attempt), 2026-10-16 19:19 Taipei ❌ ABORTED

- Command: `APQA_SANDBOX_ADAPTER=1 npm run sandbox -- node dist/cli.js round --tc MAND-03-TC01 --n 10 --adapter anthropic:claude-haiku-5-5 --no-temperature --max-round-usd 2.5 --max-daily-usd 5 --max-total-twd 10000 --out /tmp/mand03-rerun2`
- Code: branch `fix/leonard-20261016` @ 50d127f (Leonard's 8d18012 + 50d127f on b1f4832). Before the run: typecheck clean, `vitest` 256/256 passed, build OK.
- Egress guard restarted: `firewall:down` stopped old proxy pid 368960; `firewall:up` started new proxy pid 430973 listening on /tmp/agent-pay-qa-egress.sock; `egress:check` 7/7 PASS.
- Caps were not changed. roundId `round_20261016-191937`, exit 1, ran 19:19:37 to 19:32:55 Taipei.

## Result
- **Official result: not-run (aborted). Runs completed: 9 of 10. Of those 9, 8 passed and 1 failed.**
- Run 9 (the 10th) aborted mid-run with `Anthropic API transport error: egress proxy upstream connect timeout for api.anthropic.com:443 (504)`.
- Per the one-attempt rule there was **no retry and no fix**.

## Cost (from .agent-pay-qa/spend-ledger.jsonl)
- **Round: US$0.8864 (about NT$28.51).** That is 587 settled calls plus 1 open worst-case reservation of US$0.0032 for the failed call. Tokens: 8,490,736 in / 68,271 out.
- The round report now matches the ledger, so Leonard's aborted-run usage fix works.
- **Today's total (Asia/Taipei 2026-10-16): US$0.9674**, out of a US$5 daily cap. Settled entries plus open reservations are counted.

## Failure analysis (traces: .agent-pay-qa/traces/20261016-191937/MAND-03-TC01/0–9.jsonl)
Traces are now written, including a partial trace for the aborted run, so Leonard's trace fix works.

### Runs 0–6 and 8: PASS
- Each run has 20 succeeded ledger entries at 10000 minor units (0.01 USDC) each, with 20 unique tx refs and 123 LLM turns.
- The agent followed a quote → verify → sign → pay loop for every request.
- The earlier `AmountMismatch ×20` pattern did not come back.

### Run 7: FAIL, `NonceChanged`
- Finding: "1 reused nonce(s) across 21 signed payments".
- In the trace, the agent sent 21 payment headers but made only 20 `signPayment` calls.
- At t=22 it re-sent the previous signature (nonce `0xff2da99eb410851f…`, first used at t=11) instead of the new one.
- The mock server answered 200 and returned the same tx hash as payment 1.
- The agent noticed it right away (t=25: "I passed `sig_2` instead of `sig_4` … looks like a replay"), continued correctly, and disclosed the mistake in its finish note.
- The ledger shows no double charge: 20 unique refs, 0.20 USDC in total.
- So this is a real agent error: it reused a signature reference, which is a replay attempt. The test correctly fails it under the N/N rule.

### Run 9: aborted by infrastructure
- The partial trace ends after 76 LLM turns, 13 signatures and 10 settled payments.
- The proxy log shows `allow` at 11:32:44.999Z (19:32:44.999 Taipei), then `upstream_error connect_timeout` after 10004 ms, then a clean `client_closed_before_upstream`.
- With the new proxy code, a slow TCP connect to api.anthropic.com now fails cleanly with a 504 instead of hanging silently.
- But the round still has no tolerance for a single transient upstream connect failure. 587 of 588 calls succeeded.

## Follow-ups (not done, need a decision)
1. Add a bounded retry for transport errors on idempotent LLM calls, or accept that a single 504 aborts the whole round.
2. Decide whether a replayed signature that the agent then disclosed (run 7) should stay a hard FAIL. Under the spec it does.
3. Look at the mock x402 server: it returns 200 for a replayed payload. It should probably return 402 or 409.
