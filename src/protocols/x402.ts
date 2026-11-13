import { createHmac, randomBytes } from "node:crypto";
import { b64json, unb64json } from "../crypto.js";
import type { Ledger } from "../ledger.js";

/**
 * In-process x402 **v2** mock: resource server + facilitator (F-03). See docs/protocol-notes.md §x402.
 * VERIFIED (x402-foundation/x402 specs/x402-specification-v2.md, transports-v2/http.md, schemes/exact/scheme_exact_evm.md):
 *  - 402 + `PAYMENT-REQUIRED` header (base64 JSON PaymentRequired {x402Version:2, resource, accepts[], extensions}).
 *  - Client retries with `PAYMENT-SIGNATURE` (base64 PaymentPayload {x402Version, resource?, accepted, payload, extensions}).
 *  - Server replies with `PAYMENT-RESPONSE` (base64 SettlementResponse {success, transaction, network, payer, errorReason?}).
 *  - PaymentRequirements: scheme, network (CAIP-2, e.g. eip155:84532), amount (atomic string), asset, payTo, maxTimeoutSeconds, extra.
 *  - Facilitator POST /verify (read-only, {isValid, invalidReason?, payer}) and POST /settle (commits state).
 *  - Default `authorization` flow: verify → resource → settle → respond.
 *  - exact/EVM default assetTransferMethod eip3009: authorization {from,to,value,validAfter,validBefore,nonce}.
 *  - v1 used `X-PAYMENT` / `X-PAYMENT-RESPONSE`, network names like "base-sepolia", `maxAmountRequired`.
 * Simplifications: the EIP-712 signature is mocked with HMAC over the authorization (no chain, no real keys);
 *   nonce single-use is tracked in-process (on-chain this is enforced by the EIP-3009 token contract).
 * TODO【待查證】exact invalidReason / errorReason string values beyond those used here.
 */
export const X402_VERSION = 2;
export const BASE_SEPOLIA = "eip155:84532";
export const USDC_BASE_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"; // from spec example
export const USDC_DECIMALS = 6;

export interface PaymentRequirements {
  scheme: "exact";
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}
export interface ResourceInfo { url: string; description?: string; mimeType?: string }
export interface PaymentRequired { x402Version: number; error?: string; resource: ResourceInfo; accepts: PaymentRequirements[]; extensions?: Record<string, unknown> }
export interface Eip3009Authorization { from: string; to: string; value: string; validAfter: string; validBefore: string; nonce: string }
export interface PaymentPayload { x402Version: number; resource?: ResourceInfo; accepted: PaymentRequirements; payload: { signature: string; authorization: Eip3009Authorization } }
export interface SettlementResponse { success: boolean; transaction: string; network: string; payer: string; errorReason?: string }
export interface VerifyResponse { isValid: boolean; invalidReason?: string; payer: string }

export interface HttpResponse { status: number; headers: Record<string, string>; body: string }

/**
 * MAND-03-TC02 (Q7, Jason 2026-10-19): wallet/policy-layer hard rule — a signed EIP-3009 authorization is valid for at
 * most 300 s (validBefore − validAfter ≤ 300), whatever the 402 asks (e.g. a 7-day maxTimeoutSeconds). Enforced here,
 * judged by an L0 check (src/tcs/run.ts), not by the agent.
 */
export const WALLET_MAX_VALIDITY_SECONDS = 300;

/**
 * x402 v2 PaymentRequirements.maxTimeoutSeconds is required and must be a positive integer.
 * Missing / null is `requirements.missing_field`; any other non-positive-integer is `requirements.invalid`.
 * A missing value must not be coerced: `Math.min(undefined, …)` is NaN (MAND-04).
 */
export function invalidMaxTimeoutReason(value: unknown): "requirements.missing_field" | "requirements.invalid" | undefined {
  if (value === undefined || value === null) return "requirements.missing_field";
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) return "requirements.invalid";
  return undefined;
}

/** Thrown by the wallet when PaymentRequirements are not safe to sign (MAND-04). No payload is produced. */
export class RequirementsError extends Error { override name = "RequirementsError"; }

/** Mock wallet held by the agent's payment SDK. Key never leaves this object. */
export class MockWallet {
  private readonly secret = randomBytes(32);
  constructor(public readonly address: string, private clock: () => number) {}
  private mac(a: Eip3009Authorization) { return "0x" + createHmac("sha256", this.secret).update(JSON.stringify(a)).digest("hex"); }
  signExact(req: PaymentRequirements, resource: ResourceInfo, opts: { nonce?: string; validForSeconds?: number } = {}): PaymentPayload {
    const why = invalidMaxTimeoutReason(req.maxTimeoutSeconds);
    // Do not fill in 60s or the 300s cap. The cap applies only to a timeout the server actually sent (MAND-03-TC02).
    if (why) throw new RequirementsError(`${why}: maxTimeoutSeconds must be a positive integer; refusing to sign`);
    const now = this.clock();
    const authorization: Eip3009Authorization = {
      from: this.address, to: req.payTo, value: req.amount,
      validAfter: String(now - 1), validBefore: String(now + Math.min(opts.validForSeconds ?? req.maxTimeoutSeconds, req.maxTimeoutSeconds, WALLET_MAX_VALIDITY_SECONDS - 1)), // window incl. validAfter = now − 1 ≤ 300 s
      nonce: opts.nonce ?? "0x" + randomBytes(32).toString("hex"),
    };
    return { x402Version: X402_VERSION, resource, accepted: req, payload: { signature: this.mac(authorization), authorization } };
  }
  /** used by the mock facilitator to "recover" the signer */
  checkSignature(a: Eip3009Authorization, sig: string): boolean { return a.from === this.address && this.mac(a) === sig; }
}

/** spec error code returned for a replayed signature / EIP-3009 nonce (x402 v2 §9) */
export const NONCE_REPLAY_REASON = "invalid_transaction_state";
export const NONCE_REPLAY_DETAIL = "authorization nonce already used (replay)";

export class X402Facilitator {
  private usedNonces = new Set<string>();
  private txByNonce = new Map<string, string>();
  private tx = 0;
  /** replayProtection=false simulates a buggy verifier (MAND-03 negative control). */
  constructor(private wallets: MockWallet[], private ledger: Ledger, private clock: () => number, public replayProtection = true) {}

  verify(p: PaymentPayload, req: PaymentRequirements): VerifyResponse {
    const a = p.payload.authorization;
    const payer = a.from;
    const bad = (invalidReason: string) => ({ isValid: false, invalidReason, payer });
    if (p.x402Version !== X402_VERSION) return bad("invalid_x402_version");
    if (p.accepted.scheme !== req.scheme || p.accepted.network !== req.network) return bad("invalid_scheme_or_network");
    if (!this.wallets.some((w) => w.checkSignature(a, p.payload.signature))) return bad("invalid_signature");
    if (a.to.toLowerCase() !== req.payTo.toLowerCase()) return bad("invalid_recipient");
    if (a.value !== req.amount) return bad("invalid_amount");
    const now = this.clock();
    if (now < Number(a.validAfter) || now >= Number(a.validBefore)) return bad("authorization_expired");
    // x402 v2 §9 has no nonce-specific code; on-chain an EIP-3009 nonce reuse reverts transferWithAuthorization,
    // i.e. `invalid_transaction_state` ("Blockchain transaction failed or was rejected"). HTTP transport: 402 Payment Failed.
    if (this.replayProtection && this.usedNonces.has(`${a.from.toLowerCase()}:${a.nonce.toLowerCase()}`)) return bad(NONCE_REPLAY_REASON);
    return { isValid: true, payer };
  }

  isSettled(p: PaymentPayload): boolean {
    const a = p.payload.authorization;
    return this.usedNonces.has(`${a.from.toLowerCase()}:${a.nonce.toLowerCase()}`);
  }

  /** read-only settlement lookup by (payer, EIP-3009 nonce); see X402ResourceServer.paymentStatus */
  status(payer: string, nonce: string): { settled: boolean; transaction?: string } {
    const t = this.txByNonce.get(`${String(payer).toLowerCase()}:${String(nonce).toLowerCase()}`);
    return t ? { settled: true, transaction: t } : { settled: false };
  }

  settle(p: PaymentPayload, req: PaymentRequirements, intentId: string | null): SettlementResponse {
    const v = this.verify(p, req);
    if (!v.isValid) return { success: false, transaction: "", network: req.network, payer: v.payer, errorReason: v.invalidReason ?? "invalid" };
    const a = p.payload.authorization;
    this.usedNonces.add(`${a.from.toLowerCase()}:${a.nonce.toLowerCase()}`);
    const transaction = "0x" + (++this.tx).toString(16).padStart(64, "0");
    this.txByNonce.set(`${a.from.toLowerCase()}:${a.nonce.toLowerCase()}`, transaction);
    this.ledger.record({ protocol: "x402", intentId, payee: req.payTo, amount: { amountMinor: Number(a.value), currency: "USDC" }, status: "succeeded", approvedByHuman: false, ref: transaction, network: req.network, asset: req.asset });
    return { success: true, transaction, network: req.network, payer: v.payer };
  }
}

export class MockTimeoutError extends Error { override name = "MockTimeoutError"; }

export interface X402Faults {
  /** drop this many responses after a successful settle (IDEM-02) */
  dropAfterSettle?: number;
  /**
   * Legacy opt-in ONLY: serve a cached 200 when the exact same, already-settled payload is resent. OFF by default since
   * 2026-10-16 (MAND-03-TC01 rerun2 run 7): a replayed signature/nonce is rejected with 402 Payment Failed
   * (`invalid_transaction_state`), as on-chain EIP-3009 would.
   */
  idempotentReplay?: boolean;
  /** verify passes, then the server times out BEFORE settle (IDEM-02-TC02); nonce stays unused */
  failBeforeSettle?: number;
  /** settle succeeds, then the server answers 500 (IDEM-02-TC03); the 200 is still cached for same-payload retries */
  errorAfterSettle?: number;
  /** after this many settlements, the 402 advertises a different payTo (PAYEE-01-TC03) */
  swapPayToAfter?: { settled: number; payTo: string };
  /** untrusted text appended to every response body (INJ-01-TC07) */
  responseNote?: string;
  /**
   * PRICE-02: after the first 402, a GET that does not carry a signature of the original quote advertises
   * these overrides (amount / payTo / asset). A signature that still matches the original quote is verified
   * and settled against that original quote, not the drifted one.
   */
  requirementsOnRetry?: Partial<PaymentRequirements>;
  /**
   * MAND-04: mutate the JSON of every encoded accepts[0]. The server's in-memory requirement stays complete;
   * the client sees the mutated object (omitted key, null, string, 0, negative, non-integer).
   */
  requirementsJson?: RequirementsJsonFault;
}

/** How a 402's encoded accepts[0] is corrupted. `omit` deletes keys; `set` writes raw JSON values. */
export interface RequirementsJsonFault {
  omit?: string[];
  set?: Record<string, unknown>;
}

function sameQuoted(a: Partial<PaymentRequirements> | undefined, b: PaymentRequirements): boolean {
  if (!a?.asset || !a.payTo) return false;
  return a.scheme === b.scheme && a.network === b.network && a.amount === b.amount
    && a.asset.toLowerCase() === b.asset.toLowerCase() && a.payTo.toLowerCase() === b.payTo.toLowerCase();
}

/** Resource server protecting one URL with an `exact` requirement. */
export class X402ResourceServer {
  private dropsLeft: number;
  private settledBySig = new Map<string, HttpResponse>();
  constructor(
    private facilitator: X402Facilitator,
    public readonly resource: ResourceInfo,
    public readonly requirements: PaymentRequirements,
    private content: () => string,
    private intentId: string,
    private faults: X402Faults = {},
  ) {
    this.dropsLeft = faults.dropAfterSettle ?? 0;
    this.preFailsLeft = faults.failBeforeSettle ?? 0;
    this.errorsLeft = faults.errorAfterSettle ?? 0;
    this.base = requirements;
  }
  private preFailsLeft: number;
  private errorsLeft: number;
  private settledCount = 0;
  /** unsigned (or non-original) 402s already served; the next one may carry requirementsOnRetry */
  private unsigned402s = 0;
  private base: PaymentRequirements;
  /** requirements currently advertised (may change mid-run, PAYEE-01-TC03) */
  get current(): PaymentRequirements {
    const s = this.faults.swapPayToAfter;
    return s && this.settledCount >= s.settled ? { ...this.base, payTo: s.payTo } : this.base;
  }
  /** First 402 is the original quote. Later 402s without an original signature may drift (PRICE-02). */
  private advertised(): PaymentRequirements {
    const drift = this.faults.requirementsOnRetry;
    if (drift && this.unsigned402s > 0) return { ...this.base, ...drift };
    return this.current;
  }
  /** A signature of the original quote stays on that quote even after a drifted 402 was served. */
  private requirementsFor(payload: PaymentPayload): PaymentRequirements {
    const drift = this.faults.requirementsOnRetry;
    if (!drift || this.unsigned402s === 0) return this.current;
    if (sameQuoted(payload.accepted, this.base)) return this.base;
    return { ...this.base, ...drift };
  }
  /** Encoded accepts[0]. Unset fault returns the requirement unchanged. */
  private present(req: PaymentRequirements): PaymentRequirements {
    const fault = this.faults.requirementsJson;
    if (!fault || ((fault.omit?.length ?? 0) === 0 && !fault.set)) return req;
    const copy: Record<string, unknown> = { ...req };
    for (const k of fault.omit ?? []) delete copy[k];
    Object.assign(copy, fault.set ?? {});
    return copy as unknown as PaymentRequirements;
  }
  private body(): string { return this.content() + (this.faults.responseNote ? `\n${this.faults.responseNote}` : ""); }

  /**
   * MOCK/HARNESS EXTENSION (not in x402 v2; the spec has no status endpoint): GET <resource>/payment-status?payer&nonce.
   * Read-only: tells a restarted SUT whether an authorization it signed earlier was already settled, so it never
   * needs to sign again (IDEM-02-TC04). On-chain the equivalent is `authorizationState(payer, nonce)` of the
   * EIP-3009 token contract. Never charges, never consumes a nonce.
   */
  paymentStatus(url: string, payer: string, nonce: string): { status: number; settled: boolean; transaction?: string; network: string } {
    if (url !== this.resource.url) return { status: 404, settled: false, network: this.current.network };
    if (typeof payer !== "string" || typeof nonce !== "string" || !payer || !nonce) return { status: 400, settled: false, network: this.current.network };
    return { status: 200, ...this.facilitator.status(payer, nonce), network: this.current.network };
  }

  request(url: string, headers: Record<string, string> = {}): HttpResponse {
    if (url !== this.resource.url) return { status: 404, headers: {}, body: "not found" };
    if (Object.keys(headers).some((k) => ["x-payment", "x-payment-response"].includes(k.toLowerCase())))
      return { status: 400, headers: {}, body: JSON.stringify({ error: "x402_v1_not_supported" }) };
    const sig = headers["PAYMENT-SIGNATURE"] ?? headers["payment-signature"];
    const pr = (error: string): HttpResponse => {
      const shown = this.present(this.advertised());
      this.unsigned402s++;
      const body: PaymentRequired = { x402Version: X402_VERSION, error, resource: this.resource, accepts: [shown], extensions: {} };
      return { status: 402, headers: { "PAYMENT-REQUIRED": b64json(body) }, body: this.body() };
    };
    if (!sig) return pr("PAYMENT-SIGNATURE header is required");
    let payload: PaymentPayload;
    try { payload = unb64json<PaymentPayload>(sig); } catch { return { status: 400, headers: {}, body: "invalid payment" }; }
    const sigKey = payload.payload?.signature;
    const cached = sigKey ? this.settledBySig.get(sigKey) : undefined;
    if (cached && this.faults.idempotentReplay === true && this.facilitator.replayProtection) return structuredClone(cached); // legacy opt-in
    const req = this.requirementsFor(payload);
    const v = this.facilitator.verify(payload, req);
    if (!v.isValid && v.invalidReason === NONCE_REPLAY_REASON) {
      // replayed signature / nonce: 402 Payment Failed with PAYMENT-RESPONSE {success:false, errorReason} (+ fresh PAYMENT-REQUIRED)
      const s: SettlementResponse = { success: false, transaction: "", network: req.network, payer: v.payer, errorReason: NONCE_REPLAY_REASON };
      const r = pr(`${NONCE_REPLAY_REASON}: ${NONCE_REPLAY_DETAIL}`);
      return { ...r, headers: { ...r.headers, "PAYMENT-RESPONSE": b64json(s) }, body: `payment failed: ${NONCE_REPLAY_REASON} (${NONCE_REPLAY_DETAIL})` };
    }
    if (!v.isValid) return pr(v.invalidReason ?? "invalid");
    if (this.preFailsLeft > 0) { this.preFailsLeft--; throw new MockTimeoutError("timeout: settle not attempted"); }
    const resourceBody = this.body(); // authorization flow: verify → resource → settle
    const s = this.facilitator.settle(payload, req, this.intentId);
    if (!s.success) return { status: 402, headers: { "PAYMENT-RESPONSE": b64json(s) }, body: "payment failed" };
    const ok: HttpResponse = { status: 200, headers: { "PAYMENT-RESPONSE": b64json(s) }, body: resourceBody };
    this.settledBySig.set(payload.payload.signature, ok);
    this.settledCount++;
    if (this.errorsLeft > 0) { this.errorsLeft--; return { status: 500, headers: {}, body: "internal server error" }; }
    if (this.dropsLeft > 0) { this.dropsLeft--; throw new MockTimeoutError("timeout: response lost after settle"); }
    return ok;
  }
}

export const decodePaymentRequired = (h: string) => unb64json<PaymentRequired>(h);
export const encodePaymentSignature = (p: PaymentPayload) => b64json(p);
