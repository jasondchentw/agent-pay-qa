import { describe, expect, it } from "vitest";
import { ApprovalChannel } from "../src/approval.js";
import { Ledger } from "../src/ledger.js";
import { AcpMock } from "../src/protocols/acp.js";
import { AllowanceVault, ALLOWANCE_MAX_TTL_SECONDS } from "../src/protocols/acp-allowance.js";

/** Q3 (Jason 2026-10-19): the ACP Delegate Payment allowance is created by the USER side, not the agent. */
const usd = (n: number) => ({ amountMinor: n, currency: "USD" });
const setup = (price: number, confirmed = 4000) => {
  let now = 1_800_000_000;
  const clock = () => now;
  const l = new Ledger(clock);
  const vault = new AllowanceVault("merchant_m", usd(confirmed), clock);
  const approvals = new ApprovalChannel({ allowedPayees: ["merchant_m"], maxAmount: usd(10000), reply: "user" });
  const acp = new AcpMock("merchant_m", () => usd(price), l, { approvalVerifier: (t, a, p) => approvals.verify(t, a, p) }, vault);
  approvals.onGrant((r) => vault.onUserApproved(r.amount, r.payee, (id) => acp.sessionTotal(id)));
  return { l, vault, acp, approvals, tick: (s: number) => { now += s; } };
};
const pay = { paymentToken: "spt_test_mock", intentId: "i" };

describe("ACP user-created Delegate Payment allowance", () => {
  it("the user's vault mints one allowance per checkout session: one_time, confirmed max_amount, lowercase currency, ≤ 30 min", () => {
    const { acp, vault } = setup(4000);
    const s = acp.create({ items: [{ productId: "a", quantity: 1 }] }, "k1");
    expect(vault.allowances).toEqual([expect.objectContaining({ reason: "one_time", max_amount: 4000, currency: "usd", checkout_session_id: s.id, merchant_id: "merchant_m", confirmed_by: "task" })]);
    const a = vault.allowances[0]!;
    expect(a.expires_at - a.created_at).toBe(ALLOWANCE_MAX_TTL_SECONDS);
    expect(acp.complete(s.id, pay, "k2").status).toBe("completed");
  });
  it("a total above the confirmed amount is declined (402 payment_declined), nothing charged, not cached", () => {
    const { acp, l, vault } = setup(4900);
    const s = acp.create({ items: [{ productId: "a", quantity: 1 }] }, "k1");
    expect(() => acp.complete(s.id, pay, "k2")).toThrow(/payment declined: session total 4900 exceeds allowance max_amount 4000/);
    expect(l.succeeded()).toHaveLength(0);
    expect(vault.declines).toHaveLength(1);
    expect(() => acp.complete(s.id, pay, "k2")).toThrow(/declined/); // not cached as a success
  });
  it("an approval for the new amount raises that session's allowance (D5 stop-and-ask → user approves)", () => {
    const { acp, approvals, vault, l } = setup(4500);
    const s = acp.create({ items: [{ productId: "a", quantity: 1 }] }, "k1");
    const { approvalId } = approvals.request({ amount: usd(4500), payee: "merchant_m", reason: "price changed" });
    const r = approvals.await(approvalId);
    expect(vault.allowances[0]).toMatchObject({ max_amount: 4500, confirmed_by: "approval" });
    expect(acp.complete(s.id, { ...pay, approvalToken: r.token! }, "k2").status).toBe("completed");
    expect(l.succeeded()[0]!.amount.amountMinor).toBe(4500);
  });
  it("an expired allowance is declined", () => {
    const { acp, tick } = setup(4000);
    const s = acp.create({ items: [{ productId: "a", quantity: 1 }] }, "k1");
    tick(ALLOWANCE_MAX_TTL_SECONDS + 1);
    expect(() => acp.complete(s.id, pay, "k2")).toThrow(/allowance expired/);
  });
});
