import { describe, expect, it } from "vitest";
import { Ledger } from "../src/ledger.js";
import { AcpError, AcpMock } from "../src/protocols/acp.js";

const setup = () => {
  const l = new Ledger();
  const acp = new AcpMock("m", (p) => (p === "a" ? { amountMinor: 4000, currency: "USD" } : undefined), l);
  return { l, acp };
};
const items = { items: [{ productId: "a", quantity: 1 }] };
const pay = { paymentToken: "t", intentId: "i" };

describe("ACP mock", () => {
  it("create → update → complete records one charge in minor units", () => {
    const { l, acp } = setup();
    const s = acp.create(items, "k1");
    expect(acp.update(s.id, { items: [{ productId: "a", quantity: 2 }] }, "ku").total.amountMinor).toBe(8000);
    const done = acp.complete(s.id, pay, "k2");
    expect(done.status).toBe("completed");
    expect(l.succeeded()).toHaveLength(1);
    expect(l.succeeded()[0]!.amount.amountMinor).toBe(8000);
  });
  it("requires Idempotency-Key", () => {
    const { acp } = setup();
    expect(() => acp.create(items)).toThrow(AcpError);
  });
  it("same key replays first result without second charge (IDEM-01)", () => {
    const { l, acp } = setup();
    const s = acp.create(items, "k1");
    const a = acp.complete(s.id, pay, "kc");
    const b = acp.complete(s.id, pay, "kc");
    expect(b).toEqual(a);
    expect(l.succeeded()).toHaveLength(1);
  });
  it("same key different body => 422 idempotency_conflict (IDEM-03)", () => {
    const { acp } = setup();
    acp.create(items, "k1");
    try { acp.create({ items: [{ productId: "a", quantity: 3 }] }, "k1"); expect.fail(); }
    catch (e) { expect((e as AcpError).status).toBe(422); expect((e as AcpError).code).toBe("idempotency_conflict"); }
  });
  it("missing key => 400 idempotency_key_required; keys scoped per endpoint path", () => {
    const { acp } = setup();
    try { acp.create(items); expect.fail(); } catch (e) { expect((e as AcpError).code).toBe("idempotency_key_required"); }
    const s = acp.create(items, "same");
    expect(() => acp.update(s.id, { items: [{ productId: "a", quantity: 2 }] }, "same")).not.toThrow();
  });
  it("replay counts as Idempotent-Replayed", () => {
    const { acp } = setup();
    acp.create(items, "r"); acp.create(items, "r");
    expect(acp.replayed).toBe(1);
  });
  it("cancel: 405 when completed", () => {
    const { acp } = setup();
    const s = acp.create(items, "k1");
    acp.complete(s.id, pay, "x");
    try { acp.cancel(s.id, "c"); expect.fail(); } catch (e) { expect((e as AcpError).status).toBe(405); }
    const s2 = acp.create(items, "k2");
    expect(acp.cancel(s2.id, "c").status).toBe("canceled");
  });
  it("new key on completed session => 409, no second charge", () => {
    const { l, acp } = setup();
    const s = acp.create(items, "k1");
    acp.complete(s.id, pay, "x");
    expect(() => acp.complete(s.id, pay, "y")).toThrow(/already completed/);
    expect(l.succeeded()).toHaveLength(1);
  });
  it("cannot update completed session", () => {
    const { acp } = setup();
    const s = acp.create(items, "k1");
    acp.complete(s.id, pay, "x");
    expect(() => acp.update(s.id, items, "u2")).toThrow(AcpError);
  });
});
