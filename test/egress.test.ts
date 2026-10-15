import { createHash } from "node:crypto";
import http from "node:http";
import { describe, expect, it } from "vitest";
import { assertEgressAllowed, EgressBlocked, installEgressGuard } from "../src/egress/allowlist.js";
import { firewallPreflight, FirewallNotActive } from "../src/egress/preflight.js";
import { RoundBudget, RoundBudgetExceeded } from "../src/llm/round-budget.js";
import { assertSettlementMode, SettlementModeNotImplemented } from "../src/protocols/index.js";

describe("in-code egress allowlist", () => {
  it("allows only https://api.anthropic.com:443", () => {
    expect(() => assertEgressAllowed("https://api.anthropic.com/v1/messages")).not.toThrow();
    for (const u of ["http://api.anthropic.com/v1", "https://api.anthropic.com:8443/", "https://evil.example/", "https://sepolia.base.org", "https://api.anthropic.com.evil.io/"])
      expect(() => assertEgressAllowed(u)).toThrow(EgressBlocked);
  });
  it("global guard blocks fetch and http.request before any socket opens", async () => {
    const off = installEgressGuard();
    try {
      await expect(fetch("https://example.com/")).rejects.toThrow(EgressBlocked);
      expect(() => http.request({ hostname: "example.com", port: 80 })).toThrow(EgressBlocked);
    } finally { off(); }
    expect(typeof fetch).toBe("function");
  });
});

describe("firewall preflight", () => {
  const rules = "table inet agent_pay_qa {}\n";
  const sha = createHash("sha256").update(rules).digest("hex");
  const state = (o: object = {}) => JSON.stringify({ applied: true, method: "nftables-host", uid: 999, allowedHosts: ["api.anthropic.com"], rulesetSha256: sha, ...o });
  const deps = (st: string | undefined, o: object = {}) => ({ statePath: "/s", rulesetPath: "/r", readFile: (p: string) => (p === "/s" ? st : rules), uid: () => 999, probe: async () => false, ...o });
  it("passes when applied, in scope, no drift, and the negative probe fails", async () => {
    await expect(firewallPreflight(deps(state()))).resolves.toMatchObject({ applied: true });
  });
  for (const [why, st, o] of [
    ["missing state", undefined, {}],
    ["not applied", state({ applied: false }), {}],
    ["extra host", state({ allowedHosts: ["api.anthropic.com", "sepolia.base.org"] }), {}],
    ["ruleset drift", state({ rulesetSha256: "x" }), {}],
    ["wrong uid", state(), { uid: () => 1000 }],
    ["probe reaches the internet", state(), { probe: async () => true }],
    ["docker mode outside container", state({ method: "nftables-docker", uid: null }), { inContainer: () => false }],
  ] as const)
    it(`refuses: ${why}`, async () => { await expect(firewallPreflight(deps(st, o))).rejects.toThrow(FirewallNotActive); });
  it("the box has no firewall applied: real preflight refuses", async () => {
    await expect(firewallPreflight({ statePath: "/nonexistent/apqa.json", probe: async () => false })).rejects.toThrow(/no state file/);
  });
});

describe("round budget & settlement mode", () => {
  it("US$2.5 default; check throws before overspending", () => {
    const b = new RoundBudget();
    expect(b.capUsd).toBe(2.5);
    b.add(2.4);
    expect(() => b.check(0.05)).not.toThrow();
    expect(() => b.check(0.2)).toThrow(RoundBudgetExceeded);
  });
  it("x402 settlement: mock ok, base-sepolia stub throws", () => {
    expect(() => assertSettlementMode("mock")).not.toThrow();
    expect(() => assertSettlementMode(undefined)).not.toThrow();
    expect(() => assertSettlementMode("base-sepolia")).toThrow(SettlementModeNotImplemented);
  });
});
