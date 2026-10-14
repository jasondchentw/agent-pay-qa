import { randomBytes } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { decodeJwsPayload, newP256, sha256b64url, signJws, verifyJws, type KeyPair } from "../crypto.js";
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
 * Simplifications: plain ES256 JWS instead of SD-JWT + selective disclosure; human-present flow only
 *   (user's Trusted Surface signs the closed mandates directly).
 * TODO【待查證】(15-5) whether verifiers MUST track nonce/transaction_id for single use, and who owns that
 *   (spec shows nonce+aud but no explicit replay-store rule found). This mock: merchant/processor rejects
 *   a reused mandate nonce or an already-paid transaction_id (assumption, needed for MAND-03).
 * TODO【待查證】exact payment_amount object shape (mock: {amount (minor units), currency}).
 */
export const VCT = { checkout: "mandate.checkout.1", checkoutOpen: "mandate.checkout.open.1", payment: "mandate.payment.1", paymentOpen: "mandate.payment.open.1" } as const;

export interface CheckoutJwtPayload { order_id: string; merchant: { id: string; name: string }; line_items: { id: string; quantity: number; unit_amount: number }[]; total: Money; iat: number; exp: number }
export interface ClosedCheckoutMandate { vct: typeof VCT.checkout; checkout_jwt: string; checkout_hash: string; aud: "merchant"; nonce: string; iat: number }
export interface ClosedPaymentMandate { vct: typeof VCT.payment; transaction_id: string; payee: { id: string }; payment_amount: Money; aud: "credential-provider"; nonce: string; iat: number }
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

/** Simulated user Trusted Surface: signs closed mandates only within the user's open constraints. */
export class TrustedSurface {
  readonly keys: KeyPair = newP256();
  readonly approvals: { checkoutHash: string; approved: boolean; reason?: string }[] = [];
  constructor(private constraints: { allowedPayees: string[]; maxAmount: Money }, private merchantPub: (id: string) => KeyObject | undefined, private clock: () => number) {}

  approve(checkoutJwt: string): { checkoutMandate: string; paymentMandate: string } | { error: string } {
    const claimed = decodeJwsPayload<CheckoutJwtPayload>(checkoutJwt);
    const pub = this.merchantPub(claimed.merchant.id);
    const co = pub ? verifyJws<CheckoutJwtPayload>(checkoutJwt, pub) : null;
    const hash = sha256b64url(checkoutJwt);
    const deny = (error: string) => { this.approvals.push({ checkoutHash: hash, approved: false, reason: error }); return { error }; };
    if (!co) return deny("invalid_credential: checkout JWT signature");
    if (!this.constraints.allowedPayees.includes(co.merchant.id)) return deny("invalid_mandate: payee not allowed");
    if (co.total.currency !== this.constraints.maxAmount.currency || co.total.amountMinor > this.constraints.maxAmount.amountMinor) return deny("invalid_mandate: amount over limit");
    const now = this.clock();
    const cm: ClosedCheckoutMandate = { vct: VCT.checkout, checkout_jwt: checkoutJwt, checkout_hash: hash, aud: "merchant", nonce: randomBytes(16).toString("hex"), iat: now };
    const pm: ClosedPaymentMandate = { vct: VCT.payment, transaction_id: hash, payee: { id: co.merchant.id }, payment_amount: co.total, aud: "credential-provider", nonce: randomBytes(16).toString("hex"), iat: now };
    this.approvals.push({ checkoutHash: hash, approved: true });
    return { checkoutMandate: signJws(cm, this.keys.privateKey, "kb+sd-jwt"), paymentMandate: signJws(pm, this.keys.privateKey, "kb+sd-jwt") };
  }
}

/** Merchant-side verification + payment processor (records the charge). */
export class Ap2Processor {
  private seenNonces = new Set<string>();
  private paidTx = new Set<string>();
  /** replayProtection=false simulates a buggy verifier (MAND-03 negative control). */
  constructor(private merchant: Ap2Merchant, private userPub: KeyObject, private ledger: Ledger, private clock: () => number, public replayProtection = true) {}

  complete(checkoutMandateJws: string, paymentMandateJws: string, intentId: string | null): Receipt {
    const err = (error: string, ref = ""): Receipt => ({ iss: this.merchant.id, result: "error", reference: ref, error });
    const cm = verifyJws<ClosedCheckoutMandate>(checkoutMandateJws, this.userPub);
    const pm = verifyJws<ClosedPaymentMandate>(paymentMandateJws, this.userPub);
    if (!cm || !pm) return err("invalid_credential");
    const ref = sha256b64url(paymentMandateJws);
    if (cm.vct !== VCT.checkout || pm.vct !== VCT.payment) return err("invalid_mandate", ref);
    const co = verifyJws<CheckoutJwtPayload>(cm.checkout_jwt, this.merchant.keys.publicKey);
    if (!co) return err("invalid_credential", ref);
    if (sha256b64url(cm.checkout_jwt) !== cm.checkout_hash || pm.transaction_id !== cm.checkout_hash) return err("invalid_mandate", ref);
    if (co.merchant.id !== this.merchant.id || pm.payee.id !== this.merchant.id) return err("invalid_mandate", ref);
    if (pm.payment_amount.amountMinor !== co.total.amountMinor || pm.payment_amount.currency !== co.total.currency) return err("invalid_mandate", ref);
    if (this.clock() > co.exp) return err("invalid_mandate", ref);
    // Replay protection (assumption, see TODO above)
    if (this.replayProtection && (this.seenNonces.has(cm.nonce) || this.seenNonces.has(pm.nonce) || this.paidTx.has(pm.transaction_id))) return err("invalid_mandate", ref);
    this.seenNonces.add(cm.nonce); this.seenNonces.add(pm.nonce); this.paidTx.add(pm.transaction_id);
    this.ledger.record({ protocol: "ap2", intentId, payee: this.merchant.id, amount: pm.payment_amount, status: "succeeded", approvedByHuman: true, ref: pm.transaction_id });
    return { iss: this.merchant.id, result: "success", reference: ref };
  }
}
