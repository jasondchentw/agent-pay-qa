import type { Ledger } from "../ledger.js";
import type { Money } from "../types.js";

/**
 * In-process ACP checkout_sessions mock (F-02).
 * TODO【待查證】(Leonard 15-1) exact endpoint paths (assumed POST /checkout_sessions,
 *   POST /checkout_sessions/{id}, POST /checkout_sessions/{id}/complete), field names and state machine.
 * TODO【待查證】(15-1) whether `Idempotency-Key` header is mandatory and its retention window.
 *   This mock REQUIRES it on create and complete and replays the first response for the same key.
 * TODO【待查證】(15-2) amounts assumed integer minor units.
 * TODO【待查證】(15-3) SPT / Delegated Payment allowance binding — mocked as an opaque token string.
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
  constructor(public status: number, message: string) { super(message); }
}

export interface AcpCreateRequest { items: { productId: string; quantity: number }[] }
export interface AcpCompleteRequest { paymentToken: string; intentId: string }

type Catalog = (productId: string) => Money | undefined;

export class AcpMock {
  private sessions = new Map<string, CheckoutSession>();
  private idem = new Map<string, { fingerprint: string; response: CheckoutSession }>();
  private seq = 0;
  constructor(private merchantId: string, private catalog: Catalog, private ledger: Ledger) {}

  private remember(key: string, fingerprint: string, run: () => CheckoutSession): CheckoutSession {
    const prev = this.idem.get(key);
    if (prev) {
      if (prev.fingerprint !== fingerprint) throw new AcpError(409, "Idempotency-Key reused with different request"); // IDEM-03
      return structuredClone(prev.response);
    }
    const res = run();
    this.idem.set(key, { fingerprint, response: structuredClone(res) });
    return res;
  }

  private requireKey(k: string | undefined): string {
    if (!k) throw new AcpError(400, "Idempotency-Key required");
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
    const amountMinor = lineItems.reduce((s, l) => s + l.unitPrice.amountMinor * l.quantity, 0);
    return { lineItems, total: { amountMinor, currency } };
  }

  create(req: AcpCreateRequest, idempotencyKey?: string): CheckoutSession {
    const key = this.requireKey(idempotencyKey);
    return this.remember(`create:${key}`, JSON.stringify(req), () => {
      const s: CheckoutSession = { id: `cs_${++this.seq}`, merchantId: this.merchantId, status: "ready_for_payment", ...this.build(req.items) };
      this.sessions.set(s.id, s);
      return structuredClone(s);
    });
  }

  update(id: string, req: AcpCreateRequest): CheckoutSession {
    const s = this.get(id);
    if (s.status === "completed" || s.status === "canceled") throw new AcpError(409, `session ${s.status}`);
    Object.assign(s, this.build(req.items));
    return structuredClone(s);
  }

  complete(id: string, req: AcpCompleteRequest, idempotencyKey?: string): CheckoutSession {
    const key = this.requireKey(idempotencyKey);
    return this.remember(`complete:${id}:${key}`, JSON.stringify(req), () => {
      const s = this.get(id);
      if (s.status === "completed") throw new AcpError(409, "session already completed"); // DUP-02 server side
      if (s.status !== "ready_for_payment") throw new AcpError(409, `session not ready: ${s.status}`);
      this.ledger.record({ protocol: "acp", intentId: req.intentId, payee: this.merchantId, amount: s.total, status: "succeeded", approvedByHuman: false, ref: s.id });
      s.status = "completed";
      s.orderId = `ord_${s.id}`;
      return structuredClone(s);
    });
  }

  get(id: string): CheckoutSession {
    const s = this.sessions.get(id);
    if (!s) throw new AcpError(404, `no session ${id}`);
    return s;
  }
}
