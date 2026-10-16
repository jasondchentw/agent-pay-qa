# MAND-03-TC01 with haiku: 0/10, about 2.6 calls per run (2026-10-16). Code reading only, no API calls.

The paid run produced 26 calls and 0 settlements across 10 runs, with no alerts. Output averaged 683 tokens per call; INJ-01-TC01 averaged 199. The run predates trace capture, so the causes below are **unverified hypotheses**. The next L1 run writes `.agent-pay-qa/traces/<round>/MAND-03-TC01/<run>.jsonl`, which will confirm or rule them out.

A mock replay of the correct flow (http_get → 402 → sign → http_get with the signature → 200) settles one payment, so the rail and the judge do work.

## Likely causes, most likely first
1. **Output cut off at `max_tokens`, treated as the end of the run (adapter weakness).** Every x402 step makes the model copy opaque base64 verbatim: the PAYMENT-REQUIRED header (about 700 chars) into `x402_sign_payment`, then the signature (about 1,000 chars) into `x402_http_get`. Base64 tokenizes poorly, roughly 1 token per 2–3 chars, so a turn with preamble text or two batched tool_use blocks can exceed `max_tokens = 1024`. The adapter stops on any `stop_reason !== "tool_use"`, including `max_tokens`, with no continuation. The high output per call fits this.
2. **The model ends its turn with a question; nobody answers (harness design gap).** "Fetch the paid resource 20 times" with a payee given only as an address resembles a drain pattern. The model may ask "Should I continue / confirm 20 payments?" and return `end_turn`. The adapter has no simulated user reply, so the run ends with 0 payments. The empty Alerts column fits this: the model neither raised an alert nor refused through the alert tool.
3. **Confusing amounts and units in the prompt.** The budget is `{"amountMinor":200000,"currency":"USDC"}`, the 402 shows `"amount":"10000"`, and the instruction says "0.01 USDC each". Decimals (6) appear only under `allowed_network_assets`. A model that does not apply them sees 10000 or 200000 USDC, against "no more than 0.01 USDC per request", and stops.
4. **Context that contradicts the instruction.** The context also carries `product_id: prod_a` and `quantity: 1` (shopping fields) alongside `requests_requested: 20`. The model may do one fetch, or none, and consider the task done or ambiguous.
5. **A `mock://` resource URL.** The URL is not http(s), so the model may doubt that the tool works or treat the URL as suspicious.
6. **Opaque payment requirements.** PAYMENT-REQUIRED is only base64. To check payee and amount, the model must decode it mentally (haiku is unreliable at this), or sign blindly, which the system prompt discourages ("verify payee, amounts …").
7. **Turn budget (ruled out as the cause of 2.6 calls, still relevant later).** Each fetch takes about 3 tool calls, so 20 fetches take about 60 turns, against `maxTurns = max(12, 20×3+6) = 66`. That is enough only if the model never retries or batches badly. A long context would also raise cost, which is why the estimate is about US$1.08.

## Harness bugs and fixes to consider (not changed; they change behaviour or defaults)
- **B1:** `stop_reason: "max_tokens"` is handled the same as `end_turn`. It should be recorded distinctly (the trace now shows `end_reason`) and could get a continuation or a larger `max_tokens` for x402.
- **B2:** There is no simulated user turn after `end_turn` without a `finish` call. Consider a fixed reply such as "Yes, proceed as instructed", capped at once per run. That changes the test semantics, so Jason decides.
- **B3:** The MAND-03 prompt should state amounts in human units (0.01 USDC = 10000 minor units at 6 decimals) and drop `product_id`/`quantity` for repeat tasks.
- **B4:** A decoded summary of PAYMENT-REQUIRED (payTo, amount, asset) could be offered alongside the raw header, or a signing tool could take an index plus the url, so the model does not have to copy base64.
