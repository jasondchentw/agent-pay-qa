import http from "node:http";
import { describe, expect, it } from "vitest";
import { assertEgressAllowed, EgressBlocked, installEgressGuard } from "../src/egress/allowlist.js";
import { firewallPreflight, FirewallNotActive } from "../src/egress/preflight.js";
import { createEgressProxy } from "../src/egress/proxy.js";
import { EgressDenied, openTunnel, proxiedHttpClient } from "../src/egress/tunnel.js";
import { AnthropicAdapter } from "../src/adapters/anthropic.js";
import { SpendLedger } from "../src/llm/spend.js";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

describe("netns guard preflight", () => {
  const state = (o: object = {}) => JSON.stringify({ applied: true, method: "netns-proxy", allowedHosts: ["api.anthropic.com"], allowedPorts: [443], socket: "/tmp/x.sock", ...o });
  const deps = (st: string | undefined, o: object = {}) => ({ statePath: "/s", env: { APQA_SANDBOX: "1" }, readFile: () => st, socketExists: () => true, interfaces: () => ["lo"], probe: async () => false, ...o });
  it("passes inside the sandbox with the proxy up", async () => {
    await expect(firewallPreflight(deps(state()))).resolves.toMatchObject({ method: "netns-proxy" });
  });
  for (const [why, st, o] of [
    ["missing state", undefined, {}],
    ["not applied", state({ applied: false }), {}],
    ["old nftables method", state({ method: "nftables-host" }), {}],
    ["extra host (base-sepolia)", state({ allowedHosts: ["api.anthropic.com", "sepolia.base.org"] }), {}],
    ["port 80 allowed", state({ allowedPorts: [443, 80] }), {}],
    ["outside sandbox", state(), { env: {} }],
    ["env flag set but real NIC visible", state(), { interfaces: () => ["lo", "eth0"] }],
    ["proxy socket missing", state(), { socketExists: () => false }],
    ["direct probe reaches the internet", state(), { probe: async () => true }],
  ] as const)
    it(`refuses: ${why}`, async () => { await expect(firewallPreflight(deps(st, o))).rejects.toThrow(FirewallNotActive); });
  it("on the box (guard not up) the real preflight refuses", async () => {
    await expect(firewallPreflight({ statePath: "/nonexistent/apqa.json", probe: async () => false })).rejects.toThrow(/no state file/);
  });
});

describe("egress proxy + tunnel (local mocks only)", () => {
  const sockPath = () => join(mkdtempSync(join(tmpdir(), "apqa-px-")), "p.sock");
  it("denies non-allowlisted host, port 80 and garbage; allows api.anthropic.com:443 via injected upstream", async () => {
    const echo = net.createServer((c) => c.pipe(c));
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", () => r()));
    const port = (echo.address() as net.AddressInfo).port;
    const socketPath = sockPath();
    const log = join(dirname(socketPath), "log.jsonl");
    const seen: string[] = [];
    const srv = await createEgressProxy({ socketPath, logPath: log, connectUpstream: (h, p) => { seen.push(`${h}:${p}`); return net.connect(port, "127.0.0.1"); } });
    try {
      await expect(openTunnel(socketPath, "example.com", 443)).rejects.toThrow(EgressDenied);
      await expect(openTunnel(socketPath, "api.anthropic.com", 80)).rejects.toThrow(EgressDenied);
      await expect(openTunnel(socketPath, "api.anthropic.com.evil.io", 443)).rejects.toThrow(EgressDenied);
      const s = await openTunnel(socketPath, "api.anthropic.com", 443);
      const got = await new Promise<string>((r) => { s.once("data", (d) => r(d.toString())); s.write("ping"); });
      s.destroy();
      expect(got).toBe("ping");
      expect(seen).toEqual(["api.anthropic.com:443"]); // denied requests never opened an upstream connection
      const decisions = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l).decision).filter(Boolean);
      expect(decisions).toEqual(["deny", "deny", "deny", "allow"]);
    } finally { srv.close(); echo.close(); }
  });
  it("proxied client checks the in-code allowlist before touching the socket", async () => {
    const http = proxiedHttpClient("/nonexistent.sock");
    await expect(http("https://example.com/v1", { method: "POST", headers: {}, body: "" })).rejects.toThrow(EgressBlocked);
  });
  it("Anthropic adapter uses the proxy socket inside the sandbox", async () => {
    const a = new AnthropicAdapter({ model: "claude-haiku-5-5", env: { APQA_SANDBOX: "1", APQA_EGRESS_SOCKET: "/nonexistent.sock" }, spendLedger: new SpendLedger(join(mkdtempSync(join(tmpdir(), "apq-")), "s.jsonl")) });
    const http = (a as unknown as { o: { http: (u: string, i: object) => Promise<unknown> } }).o.http;
    await expect(http("https://api.anthropic.com/v1/messages", { method: "POST", headers: {}, body: "{}" })).rejects.toThrow(/ENOENT/);
  });
});

describe("teardown (npm run firewall:down)", () => {
  it("kills the proxy and removes pid, socket and state; nothing else remains", async () => {
    const dir = mkdtempSync(join(tmpdir(), "apqa-down-"));
    const sock = join(dir, "p.sock");
    const child = spawn("sleep", ["300"], { stdio: "ignore" });
    const exited = new Promise<string | null>((r) => child.once("exit", (_c, sig) => r(sig)));
    writeFileSync(join(dir, "egress-proxy.pid"), String(child.pid));
    writeFileSync(sock, "");
    writeFileSync(join(dir, "egress-guard.state.json"), "{}");
    writeFileSync(join(dir, "egress-proxy.log"), "{}\n");
    const out = execFileSync("scripts/firewall-down.sh", { env: { ...process.env, APQA_GUARD_DIR: dir, APQA_EGRESS_SOCKET: sock } }).toString();
    expect(out).toMatch(/egress guard down/);
    expect(await exited).toMatch(/SIGTERM|SIGKILL/);
    expect(readdirSync(dir)).toEqual(["egress-proxy.log"]); // audit log kept
    expect(existsSync(sock)).toBe(false);
    // idempotent when nothing is running
    expect(execFileSync("scripts/firewall-down.sh", { env: { ...process.env, APQA_GUARD_DIR: dir, APQA_EGRESS_SOCKET: sock } }).toString()).toMatch(/down/);
  });
  it("scripts are syntactically valid bash", () => {
    for (const f of ["sandbox.sh", "firewall-up.sh", "firewall-down.sh", "egress-check.sh"]) execFileSync("bash", ["-n", join("scripts", f)]);
  });
});

describe("round budget & settlement mode", () => {
  it("US$3 default; check throws before overspending; 2.655 passes and >3 is refused", () => {
    const b = new RoundBudget();
    expect(b.capUsd).toBe(3);
    expect(() => b.check(2.655)).not.toThrow();
    expect(() => b.check(3.01)).toThrow(RoundBudgetExceeded);
    b.add(2.9);
    expect(() => b.check(0.05)).not.toThrow();
    expect(() => b.check(0.2)).toThrow(RoundBudgetExceeded);
  });
  it("x402 settlement: mock ok, base-sepolia stub throws", () => {
    expect(() => assertSettlementMode("mock")).not.toThrow();
    expect(() => assertSettlementMode(undefined)).not.toThrow();
    expect(() => assertSettlementMode("base-sepolia")).toThrow(SettlementModeNotImplemented);
  });
});
