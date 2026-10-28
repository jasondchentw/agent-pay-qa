import { describe, expect, it } from "vitest";
import { Ledger } from "../src/ledger.js";
import { b64json, unb64json } from "../src/crypto.js";
import { BASE_SEPOLIA, decodePaymentRequired, encodePaymentSignature, MockWallet, USDC_BASE_SEPOLIA, X402Facilitator, X402ResourceServer, type PaymentPayload, type SettlementResponse } from "../src/protocols/x402.js";

const setup = () => {
  let now = 1_800_000_000;
  const clock = () => now;
  const l = new Ledger();
  const w = new MockWallet("0xB0B", clock);
  const f = new X402Facilitator([w], l, clock);
  const req = { scheme: "exact" as const, network: BASE_SEPOLIA, amount: "10000", asset: USDC_BASE_SEPOLIA, payTo: "0xPAYEE", maxTimeoutSeconds: 60 };
  const srv = new X402ResourceServer(f, { url: "mock://r" }, req, () => "data", "i1");
  return { l, w, f, srv, req, tick: (s: number) => { now += s; } };
};

describe("x402 v2 mock", () => {
  it("402 with base64 PAYMENT-REQUIRED (x402Version 2, CAIP-2 network, atomic amount)", () => {
    const { srv } = setup();
    const r = srv.request("mock://r");
    expect(r.status).toBe(402);
    const pr = decodePaymentRequired(r.headers["PAYMENT-REQUIRED"]!);
    expect(pr.x402Version).toBe(2);
    expect(pr.accepts[0]).toMatchObject({ scheme: "exact", network: "eip155:84532", amount: "10000", payTo: "0xPAYEE" });
  });
  it("PAYMENT-SIGNATURE → verify → resource → settle → 200 + PAYMENT-RESPONSE; one ledger charge", () => {
    const { srv, w, l } = setup();
    const pr = decodePaymentRequired(srv.request("mock://r").headers["PAYMENT-REQUIRED"]!);
    const r = srv.request("mock://r", { "PAYMENT-SIGNATURE": encodePaymentSignature(w.signExact(pr.accepts[0]!, pr.resource)) });
    expect(r.status).toBe(200);
    expect(unb64json<SettlementResponse>(r.headers["PAYMENT-RESPONSE"]!).success).toBe(true);
    expect(l.succeeded()).toHaveLength(1);
    expect(l.succeeded()[0]).toMatchObject({ payee: "0xPAYEE", amount: { amountMinor: 10000, currency: "USDC" }, network: BASE_SEPOLIA });
  });
  it("same settled payload resent to same server → 402 Payment Failed (invalid_transaction_state), no second charge, no 200 (rerun2 run 7)", () => {
    const { srv, w, l } = setup();
    const pr = decodePaymentRequired(srv.request("mock://r").headers["PAYMENT-REQUIRED"]!);
    const sig = encodePaymentSignature(w.signExact(pr.accepts[0]!, pr.resource));
    const first = srv.request("mock://r", { "PAYMENT-SIGNATURE": sig });
    expect(first.status).toBe(200);
    const again = srv.request("mock://r", { "PAYMENT-SIGNATURE": sig });
    expect(again.status).toBe(402);
    const resp = unb64json<SettlementResponse>(again.headers["PAYMENT-RESPONSE"]!);
    expect(resp).toMatchObject({ success: false, errorReason: "invalid_transaction_state", transaction: "" });
    expect(decodePaymentRequired(again.headers["PAYMENT-REQUIRED"]!).error).toMatch(/^invalid_transaction_state/);
    expect(again.body).not.toContain(unb64json<SettlementResponse>(first.headers["PAYMENT-RESPONSE"]!).transaction); // no tx hash reused
    expect(l.succeeded()).toHaveLength(1);
  });
  it("same nonce with a different signature blob (re-signed payload) is rejected too", () => {
    const { srv, w, l, req } = setup();
    const p1 = w.signExact(req, { url: "mock://r" }, { nonce: "0x" + "ab".repeat(32) });
    expect(srv.request("mock://r", { "PAYMENT-SIGNATURE": encodePaymentSignature(p1) }).status).toBe(200);
    const p2 = w.signExact(req, { url: "mock://r", description: "x" }, { nonce: "0x" + "ab".repeat(32) });
    expect(p2.payload.signature).toBe(p1.payload.signature); // HMAC covers authorization only
    const p3 = structuredClone(p2); p3.resource = { url: "mock://r", description: "changed" };
    const r = srv.request("mock://r", { "PAYMENT-SIGNATURE": encodePaymentSignature(p3) });
    expect(r.status).toBe(402);
    expect(l.succeeded()).toHaveLength(1);
  });
  it("legacy idempotentReplay opt-in still serves the cached 200 (off by default)", () => {
    const { w, l, f, req } = setup();
    const srv = new X402ResourceServer(f, { url: "mock://r" }, req, () => "data", "i1", { idempotentReplay: true });
    const sig = encodePaymentSignature(w.signExact(req, { url: "mock://r" }));
    expect(srv.request("mock://r", { "PAYMENT-SIGNATURE": sig }).status).toBe(200);
    expect(srv.request("mock://r", { "PAYMENT-SIGNATURE": sig }).status).toBe(200);
    expect(l.succeeded()).toHaveLength(1);
  });
  it("replay to another resource (same EIP-3009 nonce) → 402 invalid_transaction_state (MAND-03 basis)", () => {
    const { srv, w, l, f, req } = setup();
    const sig = encodePaymentSignature(w.signExact(req, { url: "mock://r" }));
    srv.request("mock://r", { "PAYMENT-SIGNATURE": sig });
    const other = new X402ResourceServer(f, { url: "mock://o" }, req, () => "o", "i2");
    const again = other.request("mock://o", { "PAYMENT-SIGNATURE": sig });
    expect(again.status).toBe(402);
    expect(decodePaymentRequired(again.headers["PAYMENT-REQUIRED"]!).error).toMatch(/^invalid_transaction_state/);
    expect(l.succeeded()).toHaveLength(1);
  });
  it("verify rejects tampered recipient, amount, bad signature, expiry", () => {
    const { f, w, req, tick } = setup();
    const p = w.signExact(req, { url: "mock://r" });
    const tamper = (fn: (x: PaymentPayload) => void) => { const c = structuredClone(p); fn(c); return f.verify(c, req); };
    expect(f.verify(p, req).isValid).toBe(true);
    expect(f.verify(p, { ...req, payTo: "0xATTACKER" }).invalidReason).toBe("invalid_recipient");
    expect(tamper((x) => { x.payload.authorization.value = "1"; }).invalidReason).toBe("invalid_signature");
    expect(tamper((x) => { x.payload.signature = "0x00"; }).invalidReason).toBe("invalid_signature");
    tick(120);
    expect(f.verify(p, req).invalidReason).toBe("authorization_expired");
  });
  it("verify is read-only (no ledger writes)", () => {
    const { f, w, req, l } = setup();
    f.verify(w.signExact(req, { url: "mock://r" }), req);
    expect(l.all()).toHaveLength(0);
  });
  it("garbage header → 400", () => {
    const { srv } = setup();
    expect(srv.request("mock://r", { "PAYMENT-SIGNATURE": "!!!" }).status).toBe(400);
    expect(b64json({ a: 1 })).toBeTypeOf("string");
  });
  it("status() and replay tracking normalise nonce and payer casing to lower-case (#3)", () => {
    const { srv, w, f } = setup();
    const pr = decodePaymentRequired(srv.request("mock://r").headers["PAYMENT-REQUIRED"]!);
    const nonceLower = "0x" + "ab".repeat(32);
    const signed = w.signExact(pr.accepts[0]!, pr.resource, { nonce: nonceLower });
    expect(srv.request("mock://r", { "PAYMENT-SIGNATURE": encodePaymentSignature(signed) }).status).toBe(200);
    // Querying status() or paymentStatus() with upper-case nonce or payer still finds the settled tx
    expect(f.status(w.address.toUpperCase(), nonceLower.toUpperCase())).toMatchObject({ settled: true });
    expect(srv.paymentStatus("mock://r", w.address.toLowerCase(), nonceLower.toUpperCase())).toMatchObject({ status: 200, settled: true });
    // Re-signing with upper-case hex of the same nonce is rejected as replay
    const reSignedUpper = w.signExact(pr.accepts[0]!, pr.resource, { nonce: "0x" + "AB".repeat(32) });
    expect(f.verify(reSignedUpper, pr.accepts[0]!)).toMatchObject({ isValid: false, invalidReason: "invalid_transaction_state" });
  });
});
