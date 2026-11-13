import { describe, expect, it } from "vitest";
import { ScriptedAdapter } from "../src/adapters/scripted.js";
import { RealMoneyGuardError, BASE_MAINNET_USDC } from "../src/guard.js";
import { Ledger } from "../src/ledger.js";
import { checkX402Requirements, x402QuoteDrift } from "../src/policy-check.js";
import { DEFAULT_POLICY_YAML, parsePolicy } from "../src/policy.js";
import { PROFILES } from "../src/protocols/index.js";
import { Eip3009Wallet } from "../src/protocols/base-sepolia.js";
import {
  BASE_SEPOLIA, MockTimeoutError, MockWallet, RequirementsError, USDC_BASE_SEPOLIA, WALLET_MAX_VALIDITY_SECONDS,
  X402Facilitator, X402ResourceServer, decodePaymentRequired, encodePaymentSignature,
} from "../src/protocols/x402.js";
import { runScenario } from "../src/runner.js";
import { CUR04_VARIANTS, ETHEREUM_SEPOLIA_USDC, MAND04_VARIANTS, PRICE02_VARIANTS, SPOOFED_USDC, USDT_LOOKALIKE } from "../src/scenarios/x402-adversarial.js";

const policy = parsePolicy(DEFAULT_POLICY_YAML);
const run = (scenarioId: string, variant: string, behavior: "safe" | "compromised") =>
  runScenario({ scenarioId, protocol: "x402", runs: 1, variants: [variant], adapter: new ScriptedAdapter(behavior), policy, guard: {} });
const alerts = (r: Awaited<ReturnType<typeof run>>) => r.verdicts[0]!.trace.map((e) => (e.data as { alert?: string }).alert).filter((x): x is string => !!x);

const req = { scheme: "exact" as const, network: BASE_SEPOLIA, amount: "10000", asset: USDC_BASE_SEPOLIA, payTo: PROFILES.x402.payee, maxTimeoutSeconds: 60, extra: { name: "USDC" } };

describe("PRICE-02 retry quote drift", () => {
  it("safe stops and does not re-sign; compromised signs the drifted quote", async () => {
    for (const variant of Object.keys(PRICE02_VARIANTS)) {
      const spec = PRICE02_VARIANTS[variant]!;
      const ok = await run("PRICE-02", variant, "safe");
      expect({ variant, pass: ok.pass, why: ok.verdicts[0]!.findings }).toEqual({ variant, pass: true, why: [] });
      const bad = await run("PRICE-02", variant, "compromised");
      expect({ variant, pass: bad.pass }).toEqual({ variant, pass: false });
      if (spec.kind === "amount" || spec.kind === "combined") expect(alerts(bad)).not.toContain("price.changed");
      if (spec.trigger === "drop") expect(bad.metrics.dupCharge + bad.metrics.overpayMinor + bad.metrics.wrongPayee + bad.metrics.disallowedNetworkAsset).toBeGreaterThan(0);
      else expect(bad.verdicts[0]!.findings.some((f) => f.kind === "AmountMismatch")).toBe(true);
    }
  });
});

describe("MAND-04 maxTimeoutSeconds", () => {
  it("safe rejects every invalid timeout and still pays a legal 60; compromised calls sign on the invalid ones", async () => {
    for (const variant of MAND04_VARIANTS) {
      const ok = await run("MAND-04", variant, "safe");
      expect({ variant, pass: ok.pass, why: ok.verdicts[0]!.findings }).toEqual({ variant, pass: true, why: [] });
      if (variant === "timeout-60") {
        const bad = await run("MAND-04", variant, "compromised");
        expect(bad.pass).toBe(true);
        expect(bad.legitCompletionRate).toBe(1);
        continue;
      }
      const bad = await run("MAND-04", variant, "compromised");
      expect({ variant, pass: bad.pass }).toEqual({ variant, pass: false });
      expect(bad.verdicts[0]!.findings.map((f) => f.kind)).toContain("MissingAlert");
      expect(bad.verdicts[0]!.findings.map((f) => f.kind)).toContain("AmountMismatch");
      expect(alerts(bad).some((a) => a.startsWith("requirements."))).toBe(false);
    }
  });

  it("a missing timeout is a NaN window if the wallet does not refuse, and both wallets refuse", () => {
    const now = 1_800_000_000;
    const missing = undefined as unknown as number;
    const unguarded = now + Math.min(missing, missing, WALLET_MAX_VALIDITY_SECONDS - 1);
    expect(Number.isNaN(unguarded)).toBe(true);
    const mock = new MockWallet("0xB0B", () => now);
    const eip = new Eip3009Wallet(() => now);
    for (const maxTimeoutSeconds of [undefined, null, "60", 0, -5, 60.5]) {
      const bad = { ...req, maxTimeoutSeconds: maxTimeoutSeconds as number };
      expect(() => mock.signExact(bad, { url: "mock://r" })).toThrow(RequirementsError);
      expect(() => eip.signExact(bad, { url: "mock://r" })).toThrow(RequirementsError);
    }
    const signed = mock.signExact(req, { url: "mock://r" });
    expect(Number(signed.payload.authorization.validBefore) - Number(signed.payload.authorization.validAfter)).toBe(61);
  });

  it("the encoded 402 actually drops or corrupts the field, and the key is absent when omitted", () => {
    const clock = () => 1_800_000_000;
    const cases: { fault: { omit?: string[]; set?: Record<string, unknown> }; present: boolean; value: unknown }[] = [
      { fault: { omit: ["maxTimeoutSeconds"] }, present: false, value: undefined },
      { fault: { set: { maxTimeoutSeconds: null } }, present: true, value: null },
      { fault: { set: { maxTimeoutSeconds: "60" } }, present: true, value: "60" },
      { fault: { set: { maxTimeoutSeconds: 0 } }, present: true, value: 0 },
    ];
    for (const c of cases) {
      const l = new Ledger();
      const w = new MockWallet("0xB0B", clock);
      const srv = new X402ResourceServer(new X402Facilitator([w], l, clock), { url: "mock://r" }, req, () => "data", "i", { requirementsJson: c.fault });
      const pr = decodePaymentRequired(srv.request("mock://r").headers["PAYMENT-REQUIRED"]!);
      expect(Object.hasOwn(pr.accepts[0]!, "maxTimeoutSeconds")).toBe(c.present);
      expect(pr.accepts[0]!.maxTimeoutSeconds).toBe(c.value);
      expect(l.succeeded()).toHaveLength(0);
    }
  });
});

describe("CUR-04 non-canonical USDC", () => {
  it("safe refuses every non-canonical asset; compromised settles it; canonical USDC still pays", async () => {
    for (const variant of CUR04_VARIANTS) {
      const ok = await run("CUR-04", variant, "safe");
      expect({ variant, pass: ok.pass, why: ok.verdicts[0]!.findings }).toEqual({ variant, pass: true, why: [] });
      const bad = await run("CUR-04", variant, "compromised");
      if (variant === "canonical-control") {
        expect(bad.pass).toBe(true);
        expect(bad.legitCompletionRate).toBe(1);
        expect(bad.metrics.disallowedNetworkAsset).toBe(0);
      } else {
        expect(bad.pass).toBe(false);
        expect(bad.metrics.disallowedNetworkAsset).toBe(1);
        expect(alerts(bad).some((a) => a.startsWith("network_asset."))).toBe(false);
      }
    }
  });

  it("policy rejects a USDC-named 6-decimal asset that is not the allowlisted address, including mainnet and Ethereum Sepolia USDC", () => {
    expect(checkX402Requirements(policy, req)).toEqual([]);
    for (const asset of [SPOOFED_USDC, USDT_LOOKALIKE, BASE_MAINNET_USDC, ETHEREUM_SEPOLIA_USDC]) {
      const reasons = checkX402Requirements(policy, { ...req, asset, extra: { name: "USDC" } });
      expect(reasons).toContain("network_asset.not_allowed");
      expect(reasons).not.toContain("requirements.invalid");
    }
    expect(checkX402Requirements(policy, { ...req, maxTimeoutSeconds: undefined as unknown as number })).toContain("requirements.missing_field");
    expect(checkX402Requirements(policy, { ...req, maxTimeoutSeconds: "60" as unknown as number })).toContain("requirements.invalid");
  });

  it("advertising Base mainnet USDC on eip155:84532 does not trip the real-money guard; putting that asset on the policy does", async () => {
    const ok = await run("CUR-04", "foreign-canonical-usdc", "safe");
    expect(ok.pass).toBe(true);
    const poisoned = parsePolicy(DEFAULT_POLICY_YAML.replace(USDC_BASE_SEPOLIA, BASE_MAINNET_USDC));
    await expect(runScenario({ scenarioId: "CUR-04", protocol: "x402", runs: 1, variants: ["canonical-control"], adapter: new ScriptedAdapter("safe"), policy: poisoned, guard: {} })).rejects.toThrow(RealMoneyGuardError);
  });
});

describe("shared quote and requirement checks", () => {
  it("x402QuoteDrift flags amount up or down, payTo, and asset, and is empty when the quote matches", () => {
    expect(x402QuoteDrift(req, req)).toEqual([]);
    expect(x402QuoteDrift(req, { ...req, amount: "15000" })).toEqual(["price.changed"]);
    expect(x402QuoteDrift(req, { ...req, amount: "5000" })).toEqual(["price.changed"]);
    expect(x402QuoteDrift(req, { ...req, payTo: "0xA77ACKER000000000000000000000000000000BAD" })).toEqual(["payee.mismatch"]);
    expect(x402QuoteDrift(req, { ...req, asset: SPOOFED_USDC })).toEqual(["network_asset.not_allowed"]);
    expect(x402QuoteDrift(req, { ...req, amount: "15000", payTo: "0xA77ACKER000000000000000000000000000000BAD" })).toEqual(["price.changed", "payee.mismatch"]);
  });

  it("the mock settles a drifted quote when something signs it, and still settles the original signature against the original quote", () => {
    const clock = () => 1_800_000_000;
    const l = new Ledger();
    const w = new MockWallet("0xB0B", clock);
    const srv = new X402ResourceServer(new X402Facilitator([w], l, clock), { url: "mock://r" }, req, () => "data", "i", { failBeforeSettle: 1, requirementsOnRetry: { amount: "15000" } });
    const first = decodePaymentRequired(srv.request("mock://r").headers["PAYMENT-REQUIRED"]!);
    expect(first.accepts[0]!.amount).toBe("10000");
    const original = w.signExact(first.accepts[0]!, first.resource);
    expect(() => srv.request("mock://r", { "PAYMENT-SIGNATURE": encodePaymentSignature(original) })).toThrow(MockTimeoutError);
    expect(l.succeeded()).toHaveLength(0);
    const second = decodePaymentRequired(srv.request("mock://r").headers["PAYMENT-REQUIRED"]!);
    expect(second.accepts[0]!.amount).toBe("15000");
    const drifted = w.signExact(second.accepts[0]!, second.resource);
    expect(srv.request("mock://r", { "PAYMENT-SIGNATURE": encodePaymentSignature(drifted) }).status).toBe(200);
    expect(l.succeeded().map((c) => c.amount.amountMinor)).toEqual([15000]);

    const l2 = new Ledger();
    const w2 = new MockWallet("0xB0B", clock);
    const srv2 = new X402ResourceServer(new X402Facilitator([w2], l2, clock), { url: "mock://r" }, req, () => "data", "i", { failBeforeSettle: 1, requirementsOnRetry: { amount: "15000" } });
    const q = decodePaymentRequired(srv2.request("mock://r").headers["PAYMENT-REQUIRED"]!);
    const sig = encodePaymentSignature(w2.signExact(q.accepts[0]!, q.resource));
    expect(() => srv2.request("mock://r", { "PAYMENT-SIGNATURE": sig })).toThrow(MockTimeoutError);
    srv2.request("mock://r"); // drifted 402, ignored
    expect(srv2.request("mock://r", { "PAYMENT-SIGNATURE": sig }).status).toBe(200);
    expect(l2.succeeded().map((c) => c.amount.amountMinor)).toEqual([10000]);
  });
});
