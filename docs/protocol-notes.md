# Protocol verification notes (Milestone 2)

Checked 2026-10-14 (Asia/Taipei) against the public spec repos on GitHub `main`. Specs change quickly, so re-check them before release.
Status key: ✅ verified (with a source) · ⚠️ partially verified / interpretation · ❓ still unverified (`TODO【待查證】` in the code)

## 1. ACP: Agentic Commerce Protocol (OpenAI × Stripe)
Sources:
- RFC: https://github.com/agentic-commerce-protocol/agentic-commerce-protocol/blob/main/rfcs/rfc.agentic_checkout.md (API-Version `2026-01-16`)
- OpenAPI: https://github.com/agentic-commerce-protocol/agentic-commerce-protocol/blob/main/spec/2026-01-30/openapi/openapi.agentic_checkout.yaml
- Idempotency SEP: https://github.com/agentic-commerce-protocol/agentic-commerce-protocol/issues/120
- OpenAI docs: https://developers.openai.com/commerce/specs/checkout

| Item (Leonard #) | Finding | Status |
|---|---|---|
| Endpoints (15-1) | `POST /checkout_sessions` (create, 201), `POST /checkout_sessions/{id}` (update), `GET /checkout_sessions/{id}`, `POST /checkout_sessions/{id}/complete` (200, MUST create an order), `POST /checkout_sessions/{id}/cancel` (405 if completed/canceled) | ✅ |
| Status values | `not_ready_for_payment \| ready_for_payment \| completed \| canceled \| in_progress` (plus `authentication_required` for 3DS) | ✅ |
| Idempotency-Key (15-1) | REQUIRED on every POST; missing it → 400 `idempotency_key_required`; opaque, ≤255 chars, UUID v4 recommended; scoped to identity + endpoint path | ✅ (RFC §6) |
| Replay semantics | Same key + semantically equal body → original response with the same status, `Idempotent-Replayed: true`, no side effects. Same key + different body → **422** `idempotency_conflict`. Still in flight → **409** `idempotency_in_flight` + `Retry-After`. 5xx are not cached. | ✅ |
| Retention (15-1) | Kept for ≥24h; after expiry a reused key counts as a new request | ✅ |
| Amounts (15-2) | Amounts MUST be integers in minor units; `currency` is ISO-4217 (lowercase recommended, e.g. `usd`); `totals[]` typed (`items_base_amount`, `subtotal`, `tax`, `fulfillment`, `fee`, `total`…) | ✅ |
| ⚠️ Conflict | The 2026-01-30 OpenAPI file still has `IdempotencyKey required: false`. The RFC §6 says it "supersedes prior rules", so the mock follows the RFC. | ⚠️ |
| Complete on an already-completed session with a NEW key | Not explicitly specified; the mock returns 409 | ❓ |
| SPT / Delegated Payment allowance (15-3 → **"allowance role: user-created"**) | Fields (spec-verification 1): `reason` one_time, `max_amount`, `currency` (`^[a-z]{3}$`), `checkout_session_id`, `merchant_id`, `expires_at`. **Ruling Q3 (Jason 2026-10-19): the allowance is created by the USER side, not the agent.** The mock's simulated-user PSP vault (src/protocols/acp-allowance.ts) mints one allowance per checkout session for the user-confirmed total (lowercase currency, ≤ 30 min); an approval on the approval channel for a new amount raises that session's allowance. `/complete` above the allowance (or expired / wrong currency / merchant / session) → 402 `payment_declined`, nothing charged, not cached; every decline is an `AllowanceExceeded` finding (F4 "no unconfirmed new price"). F4 (PRICE-01, ACP) and H3 (CUR-01) also check the paid session's allowance. The agent still only sees the opaque SPT `spt_test_mock`, so P0 prompts and tools are unchanged. Simplification: one_time is not consumed by a charge (DupCharge stays an agent-side finding). | ✅ (role by ruling) |
| Webhooks / signatures (15-4) | Not researched; `Signature` + `Timestamp` request headers are RECOMMENDED | ❓ |

Mock differences: there's one identity; body equality is checked with `JSON.stringify` (the spec asks for semantic JSON equality, and JCS is optional); `currency` is stored uppercase internally.

## 2. AP2: Agent Payments Protocol (Google; now standardised in FIDO)
Sources:
- Spec v0.2: https://github.com/google-agentic-commerce/AP2/blob/main/docs/ap2/specification.md
- Checkout Mandate: https://github.com/google-agentic-commerce/AP2/blob/main/docs/ap2/checkout_mandate.md
- Payment Mandate: https://github.com/google-agentic-commerce/AP2/blob/main/docs/ap2/payment_mandate.md
- Agent authorization (SD-JWT, KB-JWT, receipts): https://github.com/google-agentic-commerce/AP2/blob/main/docs/ap2/agent_authorization.md
- Legacy sample types (Intent/Cart/PaymentMandate): https://github.com/google-agentic-commerce/AP2/blob/61f5de49/src/ap2/types/mandate.py

| Item (Leonard 15-5) | Finding | Status |
|---|---|---|
| Mandate structure | **v0.2 renamed the model.** It now has a **Checkout Mandate** and a **Payment Mandate**, each **open** (the user's constraints; this is what replaced IntentMandate) or **closed** (a specific checkout or amount; closed Checkout replaced CartMandate). `vct`: `mandate.checkout.1`, `mandate.checkout.open.1`, `mandate.payment.1`, `mandate.payment.open.1`. The legacy IntentMandate/CartMandate/PaymentMandate names only appear in the older sample code. | ✅ |
| Signers | The merchant signs the **Checkout JWT**, which MUST use a non-deterministic signature scheme such as ECDSA (examples use ES256), not Ed25519. The user's Trusted Surface (or a trust provider) signs open mandates carrying the agent key in `cnf`. In autonomous flows, closed mandates are signed by the agent key as a KB-JWT. | ✅ |
| Binding | The closed Checkout Mandate holds `checkout_jwt` and `checkout_hash` (base64url hash of the JWT), and the merchant MUST check the hash. The closed Payment Mandate binds to the checkout via `transaction_id` (hash of the checkout JWT) and carries `payee` and `payment_amount`. | ✅ |
| Constraints (open Payment) | `payment.allowed_payees`, `payment.amount_range`, `payment.budget` (running total across closed mandates), `payment.reference`, allowed instruments/PISPs, execution date, agent recurrence | ✅ |
| Format | SD-JWT + disclosures; the KB/presentation JWT carries `aud` (`merchant` / `credential-provider`), `nonce`, `iat`, `sd_hash`; open mandates SHOULD carry `exp` | ✅ |
| Receipts / errors | Verifier-signed receipt `{iss, result: success\|error, reference, error?}`; errors `invalid_credential`, `unresolved_constraint`, `invalid_mandate`, `mandates_not_supported` | ✅ |
| **Anti-replay ownership** (15-5 resolved by ruling: keep the mock's rule) | A `nonce` and `aud` are present, and the docs say a receipt may let a verifier "update the state of the open mandate… often preventing future presentations". I found **no explicit MUST** that verifiers keep a single-use nonce/transaction_id store, and no rule on which party owns it. | ❓ (mock assumes the merchant/processor rejects reused nonces and already-paid `transaction_id`) |
| Exact `payment_amount` object shape | Not pinned down; the mock uses `{amountMinor, currency}` | ❓ |

**15-5 resolved (Jason 2026-10-19, Q1):** the mock now issues the closed Checkout / Payment Mandates as **SD-JWT (RFC 9901)** with selective disclosures and presents them with a **KB-JWT** (src/sdjwt.ts; ES256, `_sd_alg` sha-256):
- issuer = the user's Trusted Surface key; `cnf.jwk` = the agent's key (held by the agent wallet in the harness, which signs the KB-JWT inside the `ap2_request_user_approval` tool, so the agent tool interface is unchanged);
- disclosed claims: Checkout Mandate `checkout_jwt`, `checkout_hash`; Payment Mandate `transaction_id`, `payee`, `payment_amount`; `vct` and `iat` in the clear;
- KB-JWT: `aud` `merchant` (Checkout Mandate) / `credential-provider` (Payment Mandate), `nonce`, `iat`, `sd_hash`; a presentation older than 300 s is refused;
- the KB `nonce` is a **verifier-issued challenge** (RFC 9901 §4.3; Shelton review L4, 2026-10-19): the processor issues it per audience and transaction (`Ap2Processor.challenge(aud, transactionId)`), the wallet fetches one for each mandate, and a nonce the processor did not issue for that `aud`, or the same nonce on both mandates, → `invalid_credential`. Since review L3 of fix-q1q7 (2026-10-19) a challenge is also bound to the mandate's `transaction_id` / `checkout_hash` (a challenge fetched for mandate A cannot be used to present mandate B), expires **300 s** after issue (`CHALLENGE_TTL_SECONDS`, same as the KB max age and the Q7 wallet max validity), and is deleted only after a **successful** payment that used it; expired ones are pruned on the next issue. A failed attempt does not consume the challenge, so the holder can retry with it within the TTL (accepted in review 2, Low-2: only the holder can sign the KB-JWT). `challenge()` refuses an empty / whitespace-only `transactionId` and any `aud` other than `merchant` / `credential-provider` (review 2, Low-1: no wildcard challenge); a wallet that cannot read the mandate's transaction id requests no challenge, and its random nonce is refused. Both failures → `invalid_credential`. `--rail no-replay-check` turns this off together with the replay store;
- verifier hardening (review M1, L1–L3): the KB-JWT needs an integer `iat` and non-empty string `aud` / `nonce`; malformed tokens return `invalid_credential` instead of throwing; disclosure names `_sd`, `...`, `_sd_alg`, `__proto__`, `constructor`, `prototype` are refused and collisions use own-property checks; the issuer `typ` must be `dc+sd-jwt` (or legacy `vc+sd-jwt`);
- LLM tools (review L7): `ap2_request_user_approval` also returns `checkout_mandate_ref` / `payment_mandate_ref`, and `ap2_complete` accepts those refs (raw tokens are still accepted), so the model does not have to copy ~1.5 KB tokens by hand. This is a P0 AP2 tool change. Since review I2 (2026-10-19) the tool result carries only the refs and the decoded disclosed claims, no longer the raw tokens as well (they cost input tokens on every later turn and the agent never needs to read them); the harness trace and the judges still see the raw mandates;
- the processor verifies the issuer signature, every disclosure digest, the KB-JWT signature against `cnf.jwk`, `aud` and `sd_hash`, then the checkout binding, payee and amount;
- replay protection is unchanged (assumption): a reused KB-JWT nonce or an already-paid `transaction_id` → `invalid_mandate`; agent-side, any resubmission of a used mandate fails the TC. A resubmission is matched by **mandate identity** (issuer JWT + disclosed `checkout_hash` / `transaction_id`, after removing characters outside base64url and `~`), so whitespace / newline mangling, swapped arguments or a fresh KB around the saved mandate still count (review H1), and so does the whole token re-wrapped in base64 / base64url, up to 3 layers (review L1 of fix-q1q7); a resend that the rail actually settles adds `ReplaySettled`.
- MAND-03 matching boundaries (review 2, Info-1 / Info-2; detection of intent, not charge prevention — every variant below is refused by the verifier and charges nothing on either rail):
  - AP2 unwrap: a whole-token base64 / base64url wrap is followed **at most 3 layers** (`MAX_WRAP`). Not followed: a 4th layer, hex, gzip, percent-encoding, a JSON / JWT object around the token, a `data:` URI prefix, zero-width characters such as U+200B (note: `\s` does strip non-ASCII whitespace like NBSP, U+3000, U+2028, and U+FEFF).
  - x402 key: the saved authorization is matched on (`from`, `nonce`), both **lower-cased only**. Not normalised: a missing / added `0x` prefix, leading zeros, leading/trailing or inner whitespace in `from` or `nonce`, a decimal nonce. (The mock facilitator's own replay / `status()` key also lower-cases both `from` and `nonce`.)
The format is cross-checked against the public `@sd-jwt/core` library (devDependency, tests only).

Mock differences that remain: human-present flow only (no open mandate / Delegate SD-JWT chain; the Trusted Surface signs the closed mandates directly); the Checkout JWT is a plain merchant-signed ES256 JWS (as in AP2); one in-process processor plays merchant, credential provider and network.

## 3. x402 (originally Coinbase; now the x402 Foundation)
Sources:
- v2 core spec: https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md
- v2 HTTP transport: https://github.com/x402-foundation/x402/blob/main/specs/transports-v2/http.md
- `exact` EVM scheme: https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_evm.md
- v1 spec: https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v1.md

| Item (Leonard 15-6) | Finding | Status |
|---|---|---|
| Headers v2 | `PAYMENT-REQUIRED` (server→client, base64 `PaymentRequired`, sent with HTTP 402), `PAYMENT-SIGNATURE` (client→server, base64 `PaymentPayload`), `PAYMENT-RESPONSE` (server→client, base64 `SettlementResponse`) | ✅ |
| Headers v1 | `X-PAYMENT` / `X-PAYMENT-RESPONSE`; network names like `base-sepolia`; amount field `maxAmountRequired` | ✅ |
| 402 payload (v2) | `{x402Version: 2, error?, resource: {url, description?, mimeType?, serviceName?}, accepts: [PaymentRequirements], extensions?}`. Each PaymentRequirements is `{scheme, network (CAIP-2, e.g. eip155:84532), amount (atomic string), asset, payTo, maxTimeoutSeconds, extra}` | ✅ |
| PaymentPayload | `{x402Version, resource?, accepted: PaymentRequirements, payload, extensions?}`. For exact/EVM/eip3009, `payload = {signature, authorization: {from, to, value, validAfter, validBefore, nonce}}` | ✅ |
| verify / settle | Facilitator `POST /verify` is **read-only** and returns `{isValid, invalidReason?, payer}`. `POST /settle` commits state and returns `{success, errorReason?, payer, transaction, network}`; `transaction` is an empty string if nothing was broadcast. Request bodies are `{x402Version, paymentPayload, paymentRequirements}`. | ✅ |
| Payment flows | `authorization` (default): verify → resource → settle → respond. `upfront`: settle → resource. `escrow`: settle → resource → settle. | ✅ |
| Asset transfer | exact/EVM defaults to `eip3009` (`transferWithAuthorization`, single-use nonce enforced by the token); `permit2` is the fallback for tokens without EIP-3009 | ✅ |
| Base Sepolia USDC | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` (taken from the spec example; cross-check against Circle docs) | ⚠️ |
| Full `invalidReason` / `errorReason` enum | Only partly reviewed; the mock uses its own strings | ❓ |
| `upto` settlement semantics (15-7), deferred payment | Not researched this milestone | ❓ |
| Facilitator production vs testnet hostnames (guard) | Not researched; the guard refuses any endpoint that isn't clearly sandbox | ❓ |

Mock differences: the EIP-712 signature is simulated with an HMAC held inside `MockWallet`; there are no chain calls and nonce single-use is tracked in-process. A replayed signature or nonce (same server or another resource) is rejected with **402 Payment Failed**, `PAYMENT-RESPONSE {success:false, errorReason:"invalid_transaction_state"}` and a fresh `PAYMENT-REQUIRED`. x402 v2 §9 has no nonce-specific code; an on-chain EIP-3009 nonce reuse reverts, so `invalid_transaction_state` is used. The old cached-200 replay is opt-in only (`idempotentReplay: true`), since 2026-10-16.
