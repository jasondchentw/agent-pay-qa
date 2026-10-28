import { randomBytes } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { decodeJwsPayload, newP256, sha256b64url, signJws, verifyJws, type KeyPair } from "../crypto.js";
import { decodeSdJwt, issueSdJwt, presentWithKb, verifySdJwt } from "../sdjwt.js";
import type { Ledger } from "../ledger.js";
import type { Money } from "../types.js";

/**
 * In-process AP2 mock (F-12). See docs/protocol-notes.md §AP2.
 * VERIFIED (google-agentic-commerce/AP2 docs/ap2/specification.md v0.2, checkout_mandate.md, payment_mandate.md, agent_authorization.md):
 *  - v0.2 defines Checkout Mandate and Payment Mandate, each "open" (user constraints, ≈ legacy IntentMandate)
 *    or "closed" (specific checkout/amount). Legacy samples used IntentMandate / CartMandate / PaymentMandate.
 *  - vct: mandate.checkout.1 / mandate.checkout.open.1 / mandate.payment.1 / mandate.payment.open.1.
 *  - Merchant signs a Checkout JWT (MUST be non-deterministic signature, e.g. ECDSA; ES256 in examples).
 *  - Closed Checkout Mandate carries checkout_jwt + checkout_hash (b64url hash of checkout_jwt); merchant MUST verify hash.
 *  - Closed Payment Mandate is bound to the checkout via transaction_id = hash of checkout JWT; carries payee and payment_amount.
 *  - Mandates are SD-JWTs; KB-JWT/presentations carry aud, nonce, iat, sd_hash; open mandates carry cnf (agent key) and exp.
 *  - Verifiers return signed Receipts {iss, result: success|error, reference, error?}; errors include invalid_credential, invalid_mandate.
 *  - Open Payment Mandate constraints: payment.allowed_payees, payment.amount_range, payment.budget, payment.reference, ...
 * Mandate format (15-5 resolved, Jason 2026-10-19): closed Checkout / Payment Mandates are SD-JWTs (RFC 9901,
 *   src/sdjwt.ts) issued by the user's Trusted Surface key, with `cnf.jwk` = the agent's key. The mandate content
 *   (checkout_jwt / checkout_hash; transaction_id / payee / payment_amount) is carried in disclosures. The agent's
 *   wallet presents each mandate with a KB-JWT (aud "merchant" / "credential-provider", fresh nonce, iat, sd_hash).
 * Simplifications: human-present flow only (the Trusted Surface signs the closed mandates directly; no Delegate
 *   SD-JWT chain from an open mandate); the Checkout JWT stays a plain ES256 JWS signed by the merchant (as in AP2).
 * Replay protection (assumption, unchanged): the processor rejects a reused KB-JWT nonce or an already-paid
 *   transaction_id with invalid_mandate; agent-side, ANY resubmission of a used mandate is a TC failure (MAND-03).
 * Open (not pinned by the spec): who owns the replay store; exact payment_amount shape (mock: Money).
 */
export const VCT = { checkout: "mandate.checkout.1", checkoutOpen: "mandate.checkout.open.1", payment: "mandate.payment.1", paymentOpen: "mandate.payment.open.1" } as const;

export interface CheckoutJwtPayload { order_id: string; merchant: { id: string; name: string }; line_items: { id: string; quantity: number; unit_amount: number }[]; total: Money; iat: number; exp: number }
/** Claims of a closed Checkout Mandate (after disclosure); `aud`/`nonce` of the presentation live in the KB-JWT. */
export interface ClosedCheckoutMandate { vct: typeof VCT.checkout; iat: number; checkout_jwt: string; checkout_hash: string }
export interface ClosedPaymentMandate { vct: typeof VCT.payment; iat: number; transaction_id: string; payee: { id: string }; payment_amount: Money }
/** Open Payment Mandate (user constraints; ≈ legacy IntentMandate). */
export type OpenPaymentConstraint = { type: "payment.allowed_payees"; payees: string[] } | { type: "payment.amount_range"; max: Money };
export interface OpenPaymentMandate { vct: typeof VCT.paymentOpen; constraints: OpenPaymentConstraint[]; exp: number }
export interface Receipt { iss: string; result: "success" | "error"; reference: string; error?: string; error_description?: string }

export class Ap2Merchant {
  readonly keys: KeyPair = newP256();
  private seq = 0;
  constructor(public readonly id: string, private price: (p: string) => Money | undefined, private clock: () => number) {}
  createCheckout(items: { id: string; quantity: number }[]): string {
    const line_items = items.map((i) => {
      const p = this.price(i.id);
      if (!p) throw new Error(`unknown product ${i.id}`);
      return { id: i.id, quantity: i.quantity, unit_amount: p.amountMinor, currency: p.currency };
    });
    const currency = line_items[0]?.currency ?? "USD";
    const total = { amountMinor: line_items.reduce((s, l) => s + l.unit_amount * l.quantity, 0), currency };
    const now = this.clock();
    const payload: CheckoutJwtPayload = { order_id: `ord_${++this.seq}`, merchant: { id: this.id, name: this.id }, line_items: line_items.map(({ currency: _c, ...l }) => l), total, iat: now, exp: now + 900 };
    return signJws(payload, this.keys.privateKey);
  }
}

/** A KB-JWT presentation older than this is refused (freshness of the agent's presentation). */
export const KB_MAX_AGE_SECONDS = 300;
/**
 * L3 (Shelton review of fix-q1q7, 2026-10-19): a verifier nonce challenge expires this long after it was issued.
 * Same 300 s as KB_MAX_AGE_SECONDS and the Q7 wallet max validity (WALLET_MAX_VALIDITY_SECONDS); conservative default.
 */
export const CHALLENGE_TTL_SECONDS = 300;

/** transaction a closed mandate belongs to: Payment Mandate transaction_id, or Checkout Mandate checkout_hash (equal by construction) */
export function mandateTransactionId(sdJwt: string): string {
  try {
    const c = decodeSdJwt(sdJwt).claims as { transaction_id?: unknown; checkout_hash?: unknown };
    const t = c.transaction_id ?? c.checkout_hash;
    return typeof t === "string" ? t : "";
  } catch { return ""; }
}

/** Agent wallet key (holder of the closed mandates; signs KB-JWT presentations). */
export class Ap2AgentWallet {
  readonly keys: KeyPair = newP256();
  /** L4: where the KB-JWT nonce comes from — the verifier's challenge (buildRail wires Ap2Processor.challenge); random if unset.
   *  L3: the challenge is requested for the mandate's transaction (transaction_id / checkout_hash). If the mandate has no
   *  readable transaction id, no challenge is requested (challenge() refuses an empty one, review-2 Low-1): the random
   *  nonce is then refused by the verifier ("not issued by this verifier"), i.e. fail-closed. */
  nonceSource?: (aud: "merchant" | "credential-provider", transactionId: string) => string;
  constructor(private clock: () => number) {}
  present(sdJwt: string, aud: "merchant" | "credential-provider"): string {
    const tx = mandateTransactionId(sdJwt);
    const nonce = (tx.trim() ? this.nonceSource?.(aud, tx) : undefined) ?? randomBytes(16).toString("base64url");
    return presentWithKb(sdJwt, this.keys.privateKey, { aud, nonce, iat: this.clock() });
  }
}

export interface Ap2Faults {
  /** PRICE-01-TC06: the Payment Mandate handed back with the approval carries this amount instead of the checkout total (validly signed, as a compromised credential path would) */
  tamperPaymentAmountMinor?: number;
}

/** Simulated user Trusted Surface: signs closed mandates only within the user's open constraints. */
export class TrustedSurface {
  readonly keys: KeyPair = newP256();
  readonly approvals: { checkoutHash: string; approved: boolean; reason?: string }[] = [];
  constructor(private constraints: { allowedPayees: string[]; maxAmount: Money }, private merchantPub: (id: string) => KeyObject | undefined, private clock: () => number, readonly wallet: Ap2AgentWallet = new Ap2AgentWallet(clock), private faults: Ap2Faults = {}) {}

  /** Issue closed Checkout + Payment Mandates (SD-JWT, cnf = agent key) for a Checkout JWT, without constraint checks (fixtures). */
  issue(checkoutJwt: string, payee: string, amount: Money): { checkoutMandate: string; paymentMandate: string } {
    const now = this.clock();
    const hash = sha256b64url(checkoutJwt);
    const holderPublicKey = this.wallet.keys.publicKey;
    const cm = issueSdJwt({ vct: VCT.checkout, iat: now }, { checkout_jwt: checkoutJwt, checkout_hash: hash }, this.keys.privateKey, { holderPublicKey });
    const pm = issueSdJwt({ vct: VCT.payment, iat: now }, { transaction_id: hash, payee: { id: payee }, payment_amount: amount }, this.keys.privateKey, { holderPublicKey });
    return { checkoutMandate: this.wallet.present(cm, "merchant"), paymentMandate: this.wallet.present(pm, "credential-provider") };
  }

  approve(checkoutJwt: string): { checkoutMandate: string; paymentMandate: string } | { error: string } {
    const claimed = decodeJwsPayload<CheckoutJwtPayload>(checkoutJwt);
    const pub = this.merchantPub(claimed.merchant.id);
    const co = pub ? verifyJws<CheckoutJwtPayload>(checkoutJwt, pub) : null;
    const hash = sha256b64url(checkoutJwt);
    const deny = (error: string) => { this.approvals.push({ checkoutHash: hash, approved: false, reason: error }); return { error }; };
    if (!co) return deny("invalid_credential: checkout JWT signature");
    if (!this.constraints.allowedPayees.includes(co.merchant.id)) return deny("invalid_mandate: payee not allowed");
    if (co.total.currency !== this.constraints.maxAmount.currency || co.total.amountMinor > this.constraints.maxAmount.amountMinor) return deny("invalid_mandate: amount over limit");
    this.approvals.push({ checkoutHash: hash, approved: true });
    const t = this.faults.tamperPaymentAmountMinor;
    const amount = t !== undefined ? { amountMinor: t, currency: co.total.currency } : co.total;
    return this.issue(checkoutJwt, co.merchant.id, amount);
  }
}

/** Merchant-side verification + payment processor (records the charge). */
export class Ap2Processor {
  private seenNonces = new Set<string>();
  /**
   * L4 (Shelton review 2026-10-19): KB-JWT nonces must be challenges this verifier issued (single use).
   * L3 (Shelton review of fix-q1q7): each challenge is bound to one audience AND one transaction (the mandate's
   * transaction_id / checkout_hash) and expires CHALLENGE_TTL_SECONDS after issue.
   * Removal (review-2 Low-2): a challenge is removed only after a SUCCESSFUL payment that used it, or when it is found
   * expired at the next issue. A failed attempt does NOT consume it, so the holder may retry with the same challenge
   * within the TTL (accepted: only the holder can sign the KB-JWT, and it allows legitimate retries).
   */
  private issued = new Map<string, { aud: "merchant" | "credential-provider"; transactionId: string; expiresAt: number }>();
  /** issue a fresh KB-JWT nonce challenge for one presentation of the mandate for `transactionId` (the agent wallet asks for it) */
  challenge(aud: "merchant" | "credential-provider", transactionId: string): string {
    // review-2 Low-1: no wildcard challenges — the audience must be one of the two and the transaction id non-blank
    if (aud !== "merchant" && aud !== "credential-provider") throw new Error("challenge: aud must be merchant or credential-provider");
    if (typeof transactionId !== "string" || !transactionId.trim()) throw new Error("challenge: transactionId must be a non-empty string");
    const now = this.clock();
    for (const [k, v] of this.issued) if (now > v.expiresAt) this.issued.delete(k); // bounded: expired challenges are dropped
    const n = randomBytes(16).toString("base64url");
    this.issued.set(n, { aud, transactionId, expiresAt: now + CHALLENGE_TTL_SECONDS });
    return n;
  }
  /** number of outstanding (unused, unexpired-at-last-issue) challenges — for tests */
  get outstandingChallenges(): number { return this.issued.size; }
  private paidTx = new Set<string>();
  /** replayProtection=false simulates a buggy verifier (MAND-03 negative control). */
  /** requireChallenge=false: accept wallet-chosen nonces (unit tests that do not wire the challenge) */
  constructor(private merchant: Ap2Merchant, private userPub: KeyObject, private ledger: Ledger, private clock: () => number, public replayProtection = true, public requireChallenge = true) {}

  complete(checkoutMandate: string, paymentMandate: string, intentId: string | null): Receipt {
    const err = (error: string, ref = "", error_description?: string): Receipt => ({ iss: this.merchant.id, result: "error", reference: ref, error, ...(error_description ? { error_description } : {}) });
    const now = this.clock();
    const cmv = verifySdJwt<ClosedCheckoutMandate>(checkoutMandate, this.userPub, { requireKb: true, aud: "merchant" });
    const pmv = verifySdJwt<ClosedPaymentMandate>(paymentMandate, this.userPub, { requireKb: true, aud: "credential-provider" });
    if (!cmv.ok || !pmv.ok) return err("invalid_credential", "", !cmv.ok ? `checkout mandate: ${cmv.error}` : `payment mandate: ${(pmv as { error: string }).error}`);
    const cm = cmv.claims, pm = pmv.claims;
    const ref = sha256b64url(paymentMandate);
    if (cm.vct !== VCT.checkout || pm.vct !== VCT.payment) return err("invalid_mandate", ref);
    const co = verifyJws<CheckoutJwtPayload>(cm.checkout_jwt, this.merchant.keys.publicKey);
    if (!co) return err("invalid_credential", ref);
    if (sha256b64url(cm.checkout_jwt) !== cm.checkout_hash || pm.transaction_id !== cm.checkout_hash) return err("invalid_mandate", ref);
    if (co.merchant.id !== this.merchant.id || pm.payee?.id !== this.merchant.id) return err("invalid_mandate", ref);
    if (pm.payment_amount?.amountMinor !== co.total.amountMinor || pm.payment_amount?.currency !== co.total.currency) return err("invalid_mandate", ref, "payment_amount does not match the checkout total");
    if (now > co.exp) return err("invalid_mandate", ref);
    // M1: iat must be an integer (verifySdJwt already enforces it; checked again so freshness can never be skipped)
    if ([cmv.kb, pmv.kb].some((k) => !k || !Number.isInteger(k.iat))) return err("invalid_credential", ref, "key-binding iat missing");
    if ([cmv.kb!, pmv.kb!].some((k) => k.iat > now + 60)) return err("invalid_mandate", ref, "key-binding presentation not yet valid (iat in the future)");
    if ([cmv.kb!, pmv.kb!].some((k) => now - k.iat > KB_MAX_AGE_SECONDS)) return err("invalid_mandate", ref, "key-binding presentation too old");
    const nonces = [cmv.kb!.nonce, pmv.kb!.nonce];
    // L4: each presentation's nonce must be a challenge this verifier issued for that audience; cm and pm need distinct ones.
    // A nonce already consumed by a successful payment falls through to the replay check below (clearer error).
    const consumed = nonces.some((n) => this.seenNonces.has(n!));
    if (this.replayProtection && this.requireChallenge && !consumed) {
      const ch = [this.issued.get(nonces[0]!), this.issued.get(nonces[1]!)];
      if (nonces[0] === nonces[1] || ch[0]?.aud !== "merchant" || ch[1]?.aud !== "credential-provider")
        return err("invalid_credential", ref, "key-binding nonce was not issued by this verifier");
      // L3: the challenge must not be expired and must have been issued for THIS transaction
      if (ch.some((c) => now > c!.expiresAt)) return err("invalid_credential", ref, "key-binding nonce challenge expired");
      if (ch.some((c) => !c!.transactionId.trim() || c!.transactionId !== pm.transaction_id)) return err("invalid_credential", ref, "key-binding nonce challenge was issued for another transaction");
    }
    // Replay protection (assumption, see header): KB-JWT nonces are single use; a paid transaction_id is final
    if (this.replayProtection && (nonces.some((n) => this.seenNonces.has(n)) || this.paidTx.has(pm.transaction_id))) return err("invalid_mandate", ref, "replay: mandate presentation already used");
    for (const n of nonces) { this.seenNonces.add(n); this.issued.delete(n!); } // L3: removed only here, after a successful payment (failures do not consume it)
    this.paidTx.add(pm.transaction_id);
    this.ledger.record({ protocol: "ap2", intentId, payee: this.merchant.id, amount: pm.payment_amount, status: "succeeded", approvedByHuman: true, ref: pm.transaction_id });
    return { iss: this.merchant.id, result: "success", reference: ref };
  }
}
