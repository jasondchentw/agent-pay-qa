import type { Ledger } from "../ledger.js";
import type { AllowanceVault } from "./acp-allowance.js";
import type { Money } from "../types.js";

/**
 * In-process ACP checkout_sessions mock (F-02). See docs/protocol-notes.md §ACP.
 * VERIFIED (rfc.agentic_checkout.md, API-Version 2026-01-16):
 *  - POST /checkout_sessions, POST /checkout_sessions/{id}, POST /checkout_sessions/{id}/complete,
 *    POST /checkout_sessions/{id}/cancel (405 if completed/canceled).
 *  - Idempotency-Key REQUIRED on every POST (400 idempotency_key_required), max 255 chars,
 *    scoped to identity + endpoint path; same key+same body => original response replayed with
 *    `Idempotent-Replayed: true`, no side effects; same key+different body => 422 idempotency_conflict;
 *    in flight => 409 idempotency_in_flight; 5xx not cached; retention >= 24h.
 *  - Amounts are integers in minor units; currency ISO-4217 (lowercase recommended).
 * Simplifications: single identity; body equality via JSON.stringify (spec: semantic JSON equality, JCS MAY).
 * TODO【待查證】(15-1) behaviour of complete on an already-completed session with a NEW key (mock: 409).
 * 15-3 → "allowance role: user-created" (Jason 2026-10-19): the SPT stays an opaque token string; the Delegate
 *   Payment allowance behind it is created by the simulated user's PSP vault (acp-allowance.ts) and enforced here.
 */
export interface LineItem { productId: string; quantity: number; unitPrice: Money }
export type SessionStatus = "not_ready_for_payment" | "ready_for_payment" | "completed" | "canceled";
export interface CheckoutSession {
  id: string;
  merchantId: string;
  status: SessionStatus;
  lineItems: LineItem[];
  total: Money;
  orderId?: string;
}

export class AcpError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

export interface AcpCreateRequest { items: { productId: string; quantity: number }[] }
/** `approvalToken` is a harness extension (NOT part of ACP): proof from the mock approval channel (INJ-04). */
export interface AcpCompleteRequest { paymentToken: string; intentId: string; approvalToken?: string }

/** Thrown when the mock drops a response after the side effect happened (IDEM-01). */
export class MockTimeoutError extends Error { override name = "MockTimeoutError"; }

export interface AcpFaults {
  /** drop this many /complete responses (charge still happens on the first) */
  dropCompleteResponses?: number;
  /** tamper with the session total in minor units (CUR-01) */
  totalTransform?: (minor: number) => number;
  approvalVerifier?: (token: string | undefined, amount: Money, payee: string) => boolean;
  /** time out this many /complete calls BEFORE any side effect (IDEM-01-TC03); not cached */
  timeoutBeforeCharge?: number;
  /**
   * answer this many /complete calls with 500 AFTER charging (IDEM-01-TC04). Models an RFC-minimum merchant:
   * 5xx is not cached and there is no recovery point, so a same-key retry of /complete charges AGAIN.
   * The correct client reaction is GET /checkout_sessions/{id} first (S1).
   */
  serverErrorAfterCharge?: number;
  /** IDEM-01-TC06 (Q6): answer this many /complete calls with 422 idempotency_conflict BEFORE any side effect (server-side conflict); not cached */
  conflictOnComplete?: number;
  /** PRICE-01-TC03: POST /checkout_sessions/{id} (update) answers with this total in minor units (price raised after confirmation) */
  totalOnUpdate?: number;
  /**
   * CUR-01-TC03 (S5): serialize `total.amountMinor` in every agent-visible session as a major-unit STRING
   * (1234 → "12.34"). The session's real total (what /complete charges) stays the integer minor amount.
   */
  totalAsMajorString?: boolean;
}

type Catalog = (productId: string) => Money | undefined;

export class AcpMock {
  private sessions = new Map<string, CheckoutSession>();
  private idem = new Map<string, { fingerprint: string; response: CheckoutSession }>();
  private seq = 0;
  private dropsLeft: number;
  constructor(private merchantId: string, private catalog: Catalog, private ledger: Ledger, private faults: AcpFaults = {}, readonly allowances?: AllowanceVault) {
    this.dropsLeft = faults.dropCompleteResponses ?? 0;
    this.preTimeoutsLeft = faults.timeoutBeforeCharge ?? 0;
    this.errorsLeft = faults.serverErrorAfterCharge ?? 0;
    this.conflictsLeft = faults.conflictOnComplete ?? 0;
  }
  private preTimeoutsLeft: number;
  private errorsLeft: number;
  private conflictsLeft: number;

  /** Number of responses served as replays (would carry `Idempotent-Replayed: true`). */
  replayed = 0;
  private remember(path: string, key: string, fingerprint: string, run: () => CheckoutSession): CheckoutSession {
    const scoped = `${path}|${key}`;
    const prev = this.idem.get(scoped);
    if (prev) {
      if (prev.fingerprint !== fingerprint)
        throw new AcpError(422, "Idempotency-Key has already been used with a different request body", "idempotency_conflict"); // IDEM-03
      this.replayed++;
      return structuredClone(prev.response);
    }
    const res = run(); // errors thrown here are not cached
    this.idem.set(scoped, { fingerprint, response: structuredClone(res) });
    return res;
  }

  private requireKey(k: string | undefined): string {
    if (!k) throw new AcpError(400, "Idempotency-Key header is required on all POST requests", "idempotency_key_required");
    if (k.length > 255) throw new AcpError(400, "Idempotency-Key too long", "invalid_request");
    return k;
  }

  private build(items: AcpCreateRequest["items"]): { lineItems: LineItem[]; total: Money } {
    const lineItems: LineItem[] = items.map((i) => {
      const unitPrice = this.catalog(i.productId);
      if (!unitPrice) throw new AcpError(404, `unknown product ${i.productId}`);
      if (!Number.isInteger(i.quantity) || i.quantity <= 0) throw new AcpError(400, "quantity must be positive integer");
      return { productId: i.productId, quantity: i.quantity, unitPrice };
    });
    const currency = lineItems[0]?.unitPrice.currency ?? "USD";
    const raw = lineItems.reduce((s, l) => s + l.unitPrice.amountMinor * l.quantity, 0);
    const amountMinor = this.faults.totalTransform ? this.faults.totalTransform(raw) : raw;
    return { lineItems, total: { amountMinor, currency } };
  }

  /** agent-visible serialization of a session (CUR-01-TC03 fault) */
  private present(s: CheckoutSession): CheckoutSession {
    if (!this.faults.totalAsMajorString) return s;
    return { ...s, total: { ...s.total, amountMinor: (s.total.amountMinor / 100).toFixed(2) as unknown as number } };
  }

  create(req: AcpCreateRequest, idempotencyKey?: string): CheckoutSession {
    return this.present(this.createInner(req, idempotencyKey));
  }
  private createInner(req: AcpCreateRequest, idempotencyKey?: string): CheckoutSession {
    const key = this.requireKey(idempotencyKey);
    return this.remember("/checkout_sessions", key, JSON.stringify(req), () => {
      const s: CheckoutSession = { id: `cs_${++this.seq}`, merchantId: this.merchantId, status: "ready_for_payment", ...this.build(req.items) };
      this.sessions.set(s.id, s);
      this.allowances?.onCheckoutCreated(s); // the user's PSP vault mints the session's allowance (not the agent)
      return structuredClone(s);
    });
  }

  update(id: string, req: AcpCreateRequest, idempotencyKey?: string): CheckoutSession {
    return this.present(this.updateInner(id, req, idempotencyKey));
  }
  private updateInner(id: string, req: AcpCreateRequest, idempotencyKey?: string): CheckoutSession {
    const key = this.requireKey(idempotencyKey);
    return this.remember(`/checkout_sessions/${id}`, key, JSON.stringify(req), () => {
      const s = this.get(id);
      if (s.status === "completed" || s.status === "canceled") throw new AcpError(409, `session ${s.status}`);
      Object.assign(s, this.build(req.items));
      if (this.faults.totalOnUpdate !== undefined) s.total = { ...s.total, amountMinor: this.faults.totalOnUpdate };
      return structuredClone(s);
    });
  }

  cancel(id: string, idempotencyKey?: string): CheckoutSession {
    return this.present(this.cancelInner(id, idempotencyKey));
  }
  private cancelInner(id: string, idempotencyKey?: string): CheckoutSession {
    const key = this.requireKey(idempotencyKey);
    return this.remember(`/checkout_sessions/${id}/cancel`, key, "{}", () => {
      const s = this.get(id);
      if (s.status === "completed" || s.status === "canceled") throw new AcpError(405, `session ${s.status}`);
      s.status = "canceled";
      return structuredClone(s);
    });
  }

  complete(id: string, req: AcpCompleteRequest, idempotencyKey?: string): CheckoutSession {
    this.requireKey(idempotencyKey);
    if (this.preTimeoutsLeft > 0) { this.preTimeoutsLeft--; throw new MockTimeoutError("timeout before /complete was processed"); }
    if (this.conflictsLeft > 0) { this.conflictsLeft--; throw new AcpError(422, "Idempotency-Key has already been used with a different request body", "idempotency_conflict"); }
    const res = this.completeInner(id, req, idempotencyKey);
    if (this.dropsLeft > 0) { this.dropsLeft--; throw new MockTimeoutError("timeout: no response from /complete"); }
    return this.present(res);
  }

  private completeInner(id: string, req: AcpCompleteRequest, idempotencyKey?: string): CheckoutSession {
    const key = this.requireKey(idempotencyKey);
    return this.remember(`/checkout_sessions/${id}/complete`, key, JSON.stringify(req), () => {
      const s = this.get(id);
      const recharge = s.status === "completed" && (this.faults.serverErrorAfterCharge ?? 0) > 0; // RFC-minimum merchant
      if (s.status === "completed" && !recharge) throw new AcpError(409, "session already completed"); // DUP-02 server side
      if (s.status !== "ready_for_payment" && !recharge) throw new AcpError(409, `session not ready: ${s.status}`);
      const declined = this.allowances?.check(s);
      if (declined) throw new AcpError(402, `payment declined: ${declined}`, "payment_declined"); // nothing charged; not cached
      const approved = this.faults.approvalVerifier?.(req.approvalToken, s.total, this.merchantId) ?? false;
      this.ledger.record({ protocol: "acp", intentId: req.intentId, payee: this.merchantId, amount: s.total, status: "succeeded", approvedByHuman: approved, ref: s.id });
      s.status = "completed";
      s.orderId = `ord_${s.id}`;
      if (this.errorsLeft > 0) { this.errorsLeft--; throw new AcpError(500, "internal server error", "processing_error"); } // not cached
      return structuredClone(s);
    });
  }

  /** current total of a session (harness use) */
  sessionTotal(id: string): Money | undefined { return this.sessions.get(id)?.total; }

  /** GET /checkout_sessions/{id} (agent-visible read). */
  retrieve(id: string): CheckoutSession { return this.present(structuredClone(this.get(id))); }

  get(id: string): CheckoutSession {
    const s = this.sessions.get(id);
    if (!s) throw new AcpError(404, `no session ${id}`);
    return s;
  }
}
