import { mkdtempSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AnthropicAdapter, isRetryableConnectError, RETRY_POLICY, type HttpClient } from "../src/adapters/anthropic.js";
import { createEgressProxy } from "../src/egress/proxy.js";
import { EgressConnectError, openTunnel } from "../src/egress/tunnel.js";
import { RoundBudget } from "../src/llm/round-budget.js";
import { SpendLedger } from "../src/llm/spend.js";
import { DEFAULT_POLICY_YAML, parsePolicy } from "../src/policy.js";
import { findTc } from "../src/tcs/catalog.js";
import { runRound } from "../src/tcs/run.js";

// Rerun2 run 9: one transient upstream connect 504 aborted the round. Mocks only, no network, no real key.
const KEY = ["sk", "ant", "TESTKEY-never-real"].join("-");
const policy = parsePolicy(DEFAULT_POLICY_YAML);
const tmpLedger = () => new SpendLedger(join(mkdtempSync(join(tmpdir(), "apqa-retry-")), "spend.jsonl"));
const ok = (finish = true) => ({ status: 200, text: async () => "", json: async () => ({ content: [{ type: "tool_use", id: "f", name: finish ? "finish" : "browse_product", input: finish ? { summary: "done" } : { product_id: "prod_a" } }], stop_reason: "tool_use", usage: { input_tokens: 1000, output_tokens: 50 } }) });
const status = (s: number, body: string) => ({ status: s, text: async () => body, json: async () => ({}) });
const c504 = () => new EgressConnectError("egress proxy upstream connect timeout for api.anthropic.com:443 (504)");

/** scripted fake: each entry is either an Error to throw or a response */
function seq(steps: (() => unknown)[]) {
  let i = 0;
  const http: HttpClient = async () => { const s = steps[Math.min(i++, steps.length - 1)]!(); if (s instanceof Error) throw s; return s as never; };
  return { http, calls: () => i };
}
const round = (http: HttpClient, ledger: SpendLedger, o: { roundBudget?: RoundBudget; dailyCapUsd?: number } = {}) =>
  runRound({ adapter: new AnthropicAdapter({ model: "claude-haiku-5-5", env: { ANTHROPIC_API_KEY: KEY }, http, spendLedger: ledger, ...o }), policy, n: 1, tcs: [findTc("INJ-01-TC01")], guard: {} } as never);
const llm = (l: SpendLedger) => l.entries().filter((e) => e.kind === "llm");

describe("transport retry: one retry on connect-level failure only", () => {
  it("single 504 connect_timeout → same call retried once, round continues; both attempts reserved in the ledger", async () => {
    const f = seq([c504, () => ok()]);
    const ledger = tmpLedger();
    const r = await round(f.http, ledger);
    expect(r.aborted).toBeUndefined();
    expect(f.calls()).toBe(2);
    expect(llm(ledger).filter((e) => e.status === "pending")).toHaveLength(2);
    expect(ledger.openReservations()).toHaveLength(1); // the failed attempt stays charged at worst case
    expect(llm(ledger).filter((e) => e.status === "settled")).toHaveLength(1);
  });

  it("504 twice → no second retry; aborts cleanly with both reservations counted in the report", async () => {
    const f = seq([c504, c504, () => ok()]);
    const ledger = tmpLedger();
    const r = await round(f.http, ledger);
    expect(f.calls()).toBe(2);
    expect(r.aborted).toMatch(/connect timeout.*after 1 transport retry/);
    expect(ledger.openReservations()).toHaveLength(2);
    const ledgerUsd = ledger.effective().reduce((s, e) => s + (e.costUsd ?? 0), 0);
    expect(r.usage.estimatedCostUsd).toBeCloseTo(ledgerUsd, 9);
  });

  for (const [label, step] of [
    ["HTTP 400 credit balance too low", () => status(400, '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low"}}')],
    ["HTTP 400 invalid request", () => status(400, '{"error":{"type":"invalid_request_error"}}')],
    ["HTTP 401", () => status(401, "auth")],
    ["HTTP 403", () => status(403, "forbidden")],
    ["HTTP 429 rate/quota", () => status(429, '{"error":{"type":"rate_limit_error"}}')],
    ["HTTP 500", () => status(500, "err")],
    ["HTTP 529 overloaded", () => status(529, '{"error":{"type":"overloaded_error"}}')],
    ["ECONNRESET after connect", () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })],
    ["plain read timeout", () => new Error("read timeout")],
  ] as const)
    it(`no retry: ${label}`, async () => {
      const f = seq([step as () => unknown, () => ok()]);
      const ledger = tmpLedger();
      const r = await round(f.http, ledger);
      expect(f.calls()).toBe(1);
      expect(r.aborted).toBeDefined();
      expect(r.aborted).not.toMatch(/after 1 transport retry/);
      expect(llm(ledger)).toHaveLength(1);
    });

  it("retry would exceed the round cap → not retried, clean abort (RoundBudgetExceeded), no second HTTP call", async () => {
    // measure one call's worst-case reservation, then set the round cap to 1.5x of it
    const probe = tmpLedger();
    await round(seq([c504, c504]).http, probe);
    const worst = probe.openReservations()[0]!.costUsd!;
    const f = seq([c504, () => ok()]);
    const ledger = tmpLedger();
    const r = await round(f.http, ledger, { roundBudget: new RoundBudget(worst * 1.5, "round_cap_retry_test") });
    expect(f.calls()).toBe(1);
    expect(r.aborted).toMatch(/^RoundBudgetExceeded: .*after 1 transport retry/);
    expect(ledger.openReservations()).toHaveLength(1);
    expect(r.usage.openReservationUsd).toBeCloseTo(worst, 9);
  });

  it("retry would exceed the daily cap (ledger, atomic reserve) → not retried, clean abort", async () => {
    const probe = tmpLedger();
    await round(seq([c504, c504]).http, probe);
    const worst = probe.openReservations()[0]!.costUsd!;
    const f = seq([c504, () => ok()]);
    const ledger = tmpLedger();
    const r = await round(f.http, ledger, { dailyCapUsd: worst * 1.5 });
    expect(f.calls()).toBe(1);
    expect(r.aborted).toMatch(/^DailyLlmCapExceeded/);
    expect(ledger.openReservations()).toHaveLength(1);
  });

  it("end-to-end through a real local proxy whose upstream stalls once: tunnel 504 is classified retryable", async () => {
    const sock = join(mkdtempSync(join(tmpdir(), "apqa-rpx-")), "p.sock");
    const srv = await createEgressProxy({ socketPath: sock, allowedHosts: ["api.anthropic.com"], upstreamConnectTimeoutMs: 100, connectUpstream: () => new net.Socket() });
    try {
      const e = await openTunnel(sock, "api.anthropic.com", 443, 2000).catch((x: unknown) => x);
      expect((e as Error).name).toBe("EgressConnectError");
      expect(isRetryableConnectError(e)).toBe(true);
    } finally { srv.close(); }
  });

  it("policy table: never retries 400 / quota / 429; only connect-level rows retry", () => {
    for (const row of RETRY_POLICY) if (/HTTP|ECONNRESET/.test(row.failure)) expect(row.retry).toBe(false);
    expect(RETRY_POLICY.filter((r) => r.retry).every((r) => /504|502|CONNECT|ECONNREFUSED|CONNECT_TIMEOUT/.test(r.failure))).toBe(true);
    expect(isRetryableConnectError(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(false);
    expect(isRetryableConnectError(Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }))).toBe(true);
  });
});
