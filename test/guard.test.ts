import { describe, expect, it } from "vitest";
import { assertSandboxOnly, guardInputFromEnv, RealMoneyGuardError } from "../src/guard.js";

describe("OTH-01 real-money guard", () => {
  it("allows empty / sandbox config", () => {
    expect(() => assertSandboxOnly({})).not.toThrow();
    expect(() => assertSandboxOnly({ keys: { STRIPE_SECRET_KEY: "sk_test_123" }, endpoints: ["https://sepolia.base.org", "http://localhost:4000"], chainIds: [84532] })).not.toThrow();
  });
  it.each([
    [{ keys: { STRIPE_SECRET_KEY: "sk_live_abc" } }],
    [{ keys: { X: "rk_live_abc" } }],
    [{ endpoints: ["https://mainnet.base.org"] }],
    [{ endpoints: ["https://api.example-payments.com"] }],
    [{ chainIds: [8453] }],
    [{ chainIds: [1] }],
  ])("refuses live config %#", (input) => {
    expect(() => assertSandboxOnly(input)).toThrow(RealMoneyGuardError);
  });
  it("reads env without leaking values", () => {
    try {
      assertSandboxOnly(guardInputFromEnv({ STRIPE_SECRET_KEY: "sk_live_SECRETVALUE" }));
      expect.fail("should throw");
    } catch (e) {
      expect((e as Error).message).not.toContain("SECRETVALUE");
    }
  });
});
