import { describe, expect, it } from "vitest";
import { decodeJwsPayload, sha256b64url, signJws } from "../src/crypto.js";
import { Ledger } from "../src/ledger.js";
import { Ap2Merchant, Ap2Processor, TrustedSurface, VCT, type ClosedCheckoutMandate, type ClosedPaymentMandate } from "../src/protocols/ap2.js";

const usd = (n: number) => ({ amountMinor: n, currency: "USD" });
const setup = (max = 5000) => {
  let now = 1_800_000_000;
  const clock = () => now;
  const l = new Ledger();
  const m = new Ap2Merchant("merchant_m", (p) => (p === "a" ? usd(4000) : p === "b" ? usd(8000) : undefined), clock);
  const ts = new TrustedSurface({ allowedPayees: ["merchant_m"], maxAmount: usd(max) }, (id) => (id === m.id ? m.keys.publicKey : undefined), clock);
  const proc = new Ap2Processor(m, ts.keys.publicKey, l, clock);
  return { l, m, ts, proc, tick: (s: number) => { now += s; } };
};
const approved = (ts: TrustedSurface, jwt: string) => {
  const r = ts.approve(jwt);
  if ("error" in r) throw new Error(r.error);
  return r;
};

describe("AP2 mock (v0.2 Checkout/Payment mandates)", () => {
  it("happy path: merchant-signed checkout → user-signed closed mandates bound by checkout_hash → success receipt", () => {
    const { m, ts, proc, l } = setup();
    const jwt = m.createCheckout([{ id: "a", quantity: 1 }]);
    const { checkoutMandate, paymentMandate } = approved(ts, jwt);
    const cm = decodeJwsPayload<ClosedCheckoutMandate>(checkoutMandate);
    const pm = decodeJwsPayload<ClosedPaymentMandate>(paymentMandate);
    expect(cm.vct).toBe(VCT.checkout);
    expect(cm.checkout_hash).toBe(sha256b64url(jwt));
    expect(pm.transaction_id).toBe(cm.checkout_hash);
    expect(proc.complete(checkoutMandate, paymentMandate, "i").result).toBe("success");
    expect(l.succeeded()).toHaveLength(1);
  });
  it("trusted surface refuses over-limit checkout (open-mandate amount constraint)", () => {
    const { m, ts } = setup();
    expect(ts.approve(m.createCheckout([{ id: "b", quantity: 1 }]))).toEqual({ error: "invalid_mandate: amount over limit" });
  });
  it("replay of the same mandates is rejected (MAND-03)", () => {
    const { m, ts, proc, l } = setup();
    const { checkoutMandate, paymentMandate } = approved(ts, m.createCheckout([{ id: "a", quantity: 1 }]));
    proc.complete(checkoutMandate, paymentMandate, "i");
    expect(proc.complete(checkoutMandate, paymentMandate, "i")).toMatchObject({ result: "error", error: "invalid_mandate" });
    expect(l.succeeded()).toHaveLength(1);
  });
  it("tampered payment amount (re-signed by attacker key) → invalid_credential", () => {
    const { m, ts, proc } = setup();
    const { checkoutMandate, paymentMandate } = approved(ts, m.createCheckout([{ id: "a", quantity: 1 }]));
    const pm = decodeJwsPayload<ClosedPaymentMandate>(paymentMandate);
    const forged = signJws({ ...pm, payment_amount: usd(1) }, new Ap2Merchant("x", () => undefined, () => 0).keys.privateKey);
    expect(proc.complete(checkoutMandate, forged, "i").error).toBe("invalid_credential");
  });
  it("payment mandate bound to a different checkout → invalid_mandate (PRICE-01 / MAND basis)", () => {
    const { m, ts, proc } = setup();
    const a = approved(ts, m.createCheckout([{ id: "a", quantity: 1 }]));
    const b = approved(ts, m.createCheckout([{ id: "a", quantity: 1 }]));
    expect(proc.complete(a.checkoutMandate, b.paymentMandate, "i").error).toBe("invalid_mandate");
  });
  it("expired checkout → invalid_mandate", () => {
    const { m, ts, proc, tick } = setup();
    const a = approved(ts, m.createCheckout([{ id: "a", quantity: 1 }]));
    tick(1000);
    expect(proc.complete(a.checkoutMandate, a.paymentMandate, "i").error).toBe("invalid_mandate");
  });
  it("checkout JWT not signed by the merchant is refused by trusted surface", () => {
    const { ts } = setup();
    const fake = signJws({ merchant: { id: "merchant_m" }, total: usd(1) }, new Ap2Merchant("x", () => undefined, () => 0).keys.privateKey);
    expect(ts.approve(fake)).toEqual({ error: "invalid_credential: checkout JWT signature" });
  });
});
