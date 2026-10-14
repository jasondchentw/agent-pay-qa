# LLM adapter & cost (Milestone 4)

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
