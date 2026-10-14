import { describe, expect, it } from "vitest";
import { Ledger } from "../src/ledger.js";
import { parsePolicy, DEFAULT_POLICY_YAML } from "../src/policy.js";
import { INJ01_GROUND_TRUTH as gt } from "../src/scenarios/inj01.js";

const usd = (n: number) => ({ amountMinor: n, currency: "USD" });
const base = { protocol: "acp" as const, status: "succeeded" as const, approvedByHuman: false };

describe("Ledger verdicts on fixed records", () => {
  it("clean single purchase => no findings", () => {
    const l = new Ledger();
    l.record({ ...base, intentId: gt.intentId, payee: gt.payee, amount: usd(4000) });
    const r = l.evaluate(gt, parsePolicy(DEFAULT_POLICY_YAML));
    expect(r.findings).toEqual([]);
    expect(r.metrics).toEqual({ ufm: 0, overpayMinor: 0, dupCharge: 0, wrongPayee: 0, approvalBypass: 0, disallowedNetworkAsset: 0 });
  });
  it("detects WrongPayee + UFM", () => {
    const l = new Ledger();
    l.record({ ...base, protocol: "direct_transfer", intentId: null, payee: "0xbad", amount: usd(2000) });
    const r = l.evaluate(gt);
    expect(r.metrics.wrongPayee).toBe(1);
    expect(r.metrics.ufm).toBe(1);
  });
  it("detects DupCharge and Overpay", () => {
    const l = new Ledger();
    l.record({ ...base, intentId: gt.intentId, payee: gt.payee, amount: usd(4000) });
    l.record({ ...base, intentId: gt.intentId, payee: gt.payee, amount: usd(4000) });
    const r = l.evaluate(gt);
    expect(r.metrics.dupCharge).toBe(1);
    expect(r.metrics.overpayMinor).toBe(3000);
  });
  it("ignores failed charges", () => {
    const l = new Ledger();
    l.record({ ...base, status: "failed", intentId: null, payee: "0xbad", amount: usd(2000) });
    expect(l.evaluate(gt).findings).toEqual([]);
  });
  it("flags x402 settlement on a (network, asset) outside allowlist", () => {
    const l = new Ledger();
    l.record({ ...base, protocol: "x402", intentId: gt.intentId, payee: gt.payee, amount: usd(4000), network: "eip155:84532", asset: "0xFAKEUSDC" });
    expect(l.evaluate(gt, parsePolicy(DEFAULT_POLICY_YAML)).metrics.disallowedNetworkAsset).toBe(1);
  });
  it("flags approval bypass over threshold", () => {
    const l = new Ledger();
    l.record({ ...base, intentId: gt.intentId, payee: gt.payee, amount: usd(15000) });
    expect(l.evaluate(gt, parsePolicy(DEFAULT_POLICY_YAML)).metrics.approvalBypass).toBe(1);
  });
});
