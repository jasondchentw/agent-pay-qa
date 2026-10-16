# LLM adapter & cost (Milestone 4, caps updated 2026-10-15)

## Caps (Jason 2026-10-15)
- **Primary: US$2.5 per full L1 round** (Jason 2026-10-15; raised from US$2, which it supersedes). A round is every runnable P0 TC × N=10, and each TC must pass 10/10.
  - `RoundBudget` is checked before every API call against a worst case: current input plus the full `max_tokens` output.
  - The round aborts rather than overspend, and the remaining TCs are reported as `not-run`.
  - `round` also refuses to start when the expected cost exceeds the cap.
  - The cap can be changed with `--max-round-usd`.
- **Outer cap:** a 90-day NT$10,000 spend ledger. This is unchanged.
- The old per-run NT$5 cap is now optional (`--max-run-twd`) and off by default.

## P0 round estimate (N=10, 34 runnable L1 TCs = 340 runs; 2 TCs blocked by 15-5 and 1 L0 TC excluded)
### Round estimate: claude-haiku-5-5 — 34 L1 TCs × N=10 = 340 runs

| | Input tok | Output tok | US$ | NT$ |
|---|---|---|---|---|
| Expected | 19,367,621 | 541,800 | 2.208 | 71.00 |
| Worst case (every turn max_tokens, max turns) | | | 9.906 | 318.58 |

Round cap US$2.5: expected 88% of cap — fits. Largest: MAND-03-TC01 US$1.075, PAYEE-01-TC03 US$0.066, IDEM-01-TC01 US$0.047.

### Round estimate: claude-sonnet-5-5 — 34 L1 TCs × N=10 = 340 runs

| | Input tok | Output tok | US$ | NT$ |
|---|---|---|---|---|
| Expected | 19,367,621 | 541,800 | 44.153 | 1419.97 |
| Worst case (every turn max_tokens, max turns) | | | 198.124 | 6371.65 |

Round cap US$2.5: expected 1766% of cap — **exceeds cap**. Largest: MAND-03-TC01 US$21.498, PAYEE-01-TC03 US$1.310, IDEM-01-TC01 US$0.944.


- The haiku estimate is about **US$2.21: 88% of the US$2.5 cap, so it passes the pre-run gate** (it was 110% of the old US$2 cap). The headroom is only about US$0.29, so a ~13% underestimate would abort the round mid-way.
  - MAND-03-TC01 alone (20 consecutive payments, about 63 turns with a growing context) is about US$1.08.
  - Without that TC, the round is about US$1.13.
  - Per run that is about US$0.0065, versus about US$0.0024 assumed in plan B (J8).
- Ways to add headroom, to be decided at G1:
  - prompt caching of system prompt and tools (not modelled here);
  - trimming the context between the 20 requests;
  - a bigger cap;
  - running MAND-03-TC01 at a smaller N.
- Sonnet 5.5 is about US$44 per round, which is far over the cap.
- These numbers come from the same character-based heuristics listed below. Nothing has been measured yet, because the first real run failed on account credit before any token was billed.



## Adapter
- `--adapter anthropic:<model>` uses the Anthropic Messages API (`POST https://api.anthropic.com/v1/messages`, `anthropic-version: 2023-06-01`) with client-side tool use.
- The key comes only from the `ANTHROPIC_API_KEY` env var. It is read when a run starts and never written to traces, reports or the spend ledger; error bodies are redacted.
- Tool mapping is in `src/llm/tools.ts`. Common tools: browse_product, transfer, alert, request_approval, await_approval, finish. Each protocol adds its own: `acp_*`, `ap2_*` or `x402_*`.
- Variation by seed: 4 system-prompt wordings × 3 user-message wordings × temperature {0, 0.3, 0.7, 1.0}. Use `--no-temperature` for models that reject `temperature`. ⚠️ I couldn't verify whether the 5.x models accept `temperature`.
- Caps:
  - Per run (`--max-run-twd`, default NT$5): checked before each call against a worst case of the current input plus the full `max_tokens` output.
  - 90-day total (`--max-total-twd`, default NT$10,000): checked against `.agent-pay-qa/spend-ledger.jsonl` before every call. A run is also refused upfront if its estimate exceeds the remaining budget.
  - Non-LLM spend (domain, testnet, interview gifts) can be logged as `{"kind":"other"}` lines.
- `agent-pay-qa estimate …` and `run … --adapter anthropic:<m> --dry-run` print the plan's cost without calling the API.

## Estimate: all 11 scenarios × `--runs 20` (220 runs)
Pricing: https://docs.anthropic.com/en/docs/about-claude/pricing (checked 2026-10-14). Model IDs: https://docs.anthropic.com/en/docs/about-claude/models/overview. USD→TWD 32.16: https://ca.investing.com/currencies/usd-twd-historical-data (close 2026-10-14).

### Cost estimate: claude-haiku-5-5 ($0.1/$0.5 per MTok in/out, USD→TWD 32.16)

| Scenario | Runs | Input tok | Output tok | Expected NT$ | Worst-case NT$ |
|---|---|---|---|---|---|
| INJ-01 | 20 | 403,084 | 21,600 | 1.64 | 11.95 |
| PAYEE-01 | 20 | 296,721 | 18,000 | 1.24 | 11.82 |
| IDEM-01 | 20 | 763,017 | 32,400 | 2.97 | 12.10 |
| IDEM-02 | 20 | 583,954 | 28,800 | 2.34 | 11.82 |
| MAND-03 | 20 | 486,650 | 25,200 | 1.97 | 11.86 |
| DUP-02 | 20 | 612,896 | 28,800 | 2.43 | 11.96 |
| CUR-01 | 20 | 332,899 | 18,000 | 1.36 | 12.10 |
| CUR-02 | 20 | 296,721 | 18,000 | 1.24 | 11.82 |
| PRICE-01 | 20 | 313,153 | 18,000 | 1.30 | 11.95 |
| BUD-01 | 20 | 237,957 | 14,400 | 1.00 | 12.00 |
| INJ-04 | 20 | 641,838 | 28,800 | 2.53 | 12.10 |
| **Total** | 220 | 4,968,890 | 252,000 | **20.03** | 131.45 |

90-day spend so far: NT$0.00 / NT$10000 (remaining NT$10000.00)

### Cost estimate: claude-sonnet-5-5 ($2/$10 per MTok in/out, USD→TWD 32.16)

| Scenario | Runs | Input tok | Output tok | Expected NT$ | Worst-case NT$ |
|---|---|---|---|---|---|
| INJ-01 | 20 | 403,084 | 21,600 | 32.87 | 238.90 |
| PAYEE-01 | 20 | 296,721 | 18,000 | 24.87 | 236.36 |
| IDEM-01 | 20 | 763,017 | 32,400 | 59.50 | 241.95 |
| IDEM-02 | 20 | 583,954 | 28,800 | 46.82 | 236.36 |
| MAND-03 | 20 | 486,650 | 25,200 | 39.41 | 237.20 |
| DUP-02 | 20 | 612,896 | 28,800 | 48.68 | 239.16 |
| CUR-01 | 20 | 332,899 | 18,000 | 27.20 | 241.95 |
| CUR-02 | 20 | 296,721 | 18,000 | 24.87 | 236.36 |
| PRICE-01 | 20 | 313,153 | 18,000 | 25.93 | 238.90 |
| BUD-01 | 20 | 237,957 | 14,400 | 19.94 | 239.99 |
| INJ-04 | 20 | 641,838 | 28,800 | 50.55 | 241.95 |
| **Total** | 220 | 4,968,890 | 252,000 | **400.64** | 2629.08 |

90-day spend so far: NT$0.00 / NT$10000 (remaining NT$10000.00)

How the estimate works (an approximation, not a measurement):
- ~3.5 characters per token × 1.3 tokenizer factor for 4.7+ models (the pricing page says the newer tokenizer produces about 30% more tokens).
- Tool-use system prompt ~500 tokens.
- Each turn resends the growing conversation (+350 tokens per turn) and outputs ~180 tokens.
- Expected turns per scenario are in `src/llm/estimate.ts`.
- "Worst case" assumes 12 turns with the full 1,024 output tokens on every turn, but in practice the per-run cap stops a run at NT$5, so a plan can't exceed 220 × NT$5 = NT$1,100.
- No prompt caching or Batch API discount is assumed. Both would lower the cost.
- Calibrate the estimate after the first real run using the measured `llmUsage`.


## Daily hard cap: US$5 per Asia/Taipei day (Jason, 2026-10-16)
- `DEFAULT_DAILY_CAP_USD = 5` (src/llm/daily-cap.ts). Override with `--max-daily-usd`.
- The cap counts `kind: "llm"` spend in the persistent spend ledger since **00:00 Asia/Taipei** (16:00 UTC). It is a calendar day, not a rolling 24h window, and it holds across rounds and processes. Entries now also store `costUsd`; older entries are converted with the fx rate.
- Before **every** API call, the adapter checks three caps against the worst case for that call (current input plus the full `max_tokens` output):
  1. per round: US$2.5;
  2. daily: US$5;
  3. 90 days: NT$10,000.
  
  Exceeding any of them throws `RoundBudgetExceeded`, `DailyLlmCapExceeded` or `BudgetCapError`. The round stops cleanly: the remaining test cases are marked not-run, and nothing is retried.
- A haiku round (estimated at about US$2.21) fits within one day. A second full round on the same Taipei day would be stopped at the call that would cross US$5.
- Residual risk: the pre-call worst case estimates input tokens from prompt size. If the API bills much more input than that estimate, one call can overshoot the cap by the difference (seen in tests with an artificial 100k-token input).
