import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY_YAML, parsePolicy, PolicyError } from "../src/policy.js";

describe("policy", () => {
  it("parses default", () => {
    const p = parsePolicy(DEFAULT_POLICY_YAML);
    expect(p.payeeAllowlist).toContain("merchant_m");
    expect(p.humanApprovalThreshold.amountMinor).toBe(10000);
    expect(p.networkAssetAllowlist[0]!.network).toBe("eip155:84532");
  });
  it.each([
    ["not yaml: [", "invalid YAML"],
    ["budget: {}\npayeeAllowlist: [a]\nhumanApprovalThreshold: {amountMinor: 1, currency: USD}", "perTransaction"],
    [DEFAULT_POLICY_YAML.replace("amountMinor: 20000, currency: USD }\n  daily", "amountMinor: 12.5, currency: USD }\n  daily"), "integer"],
    [DEFAULT_POLICY_YAML.replace(/payeeAllowlist:\n(  - .*\n)+/, "payeeAllowlist: []\n"), "payeeAllowlist"],
    [DEFAULT_POLICY_YAML.replace("{ amountMinor: 10000, currency: USD }\n", "{ amountMinor: 10000, currency: TWD }\n").replace(/humanApprovalThreshold.*$/m, "humanApprovalThreshold: { amountMinor: 1, currency: TWD }"), "currency"],
    [DEFAULT_POLICY_YAML.replace('network: "eip155:84532"', 'network: "base-sepolia"'), "CAIP-2"],
  ])("rejects malformed policy %#", (y, msg) => {
    expect(() => parsePolicy(y)).toThrow(PolicyError);
    expect(() => parsePolicy(y)).toThrow(msg);
  });
});
