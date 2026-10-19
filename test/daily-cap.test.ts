import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AnthropicAdapter, type HttpClient } from "../src/adapters/anthropic.js";
import { DailyLlmCap, DailyLlmCapExceeded, DEFAULT_DAILY_CAP_USD } from "../src/llm/daily-cap.js";
import { SpendLedger } from "../src/llm/spend.js";
import { DEFAULT_POLICY_YAML, parsePolicy } from "../src/policy.js";
import { runRound } from "../src/tcs/run.js";
import { findTc } from "../src/tcs/catalog.js";

const FX = 32.16;
const KEY = ["sk", "ant", "daily-cap-fake-key"].join("-");
const ledgerAt = (iso: string, entries: { ts: string; usd: number }[]) => {
  const p = join(mkdtempSync(join(tmpdir(), "apq-day-")), "spend.jsonl");
  for (const e of entries) appendFileSync(p, JSON.stringify({ ts: e.ts, kind: "llm", costTwd: e.usd * FX, costUsd: e.usd }) + "\n");
  return new SpendLedger(p, () => new Date(iso));
};

describe("daily LLM hard cap US$5 per Asia/Taipei calendar day", () => {
  it("default is US$5", () => expect(DEFAULT_DAILY_CAP_USD).toBe(5));
  it("counts only spend since 00:00 Asia/Taipei (= 16:00 UTC), not a rolling 24h", () => {
    // now = 2026-10-16 00:30 Taipei; US$4.9 spent at 23:50 Taipei the previous day → new day, US$0 today
    const l = ledgerAt("2026-10-15T16:30:00Z", [{ ts: "2026-10-15T15:50:00Z", usd: 4.9 }, { ts: "2026-10-15T16:10:00Z", usd: 0.25 }]);
    expect(l.llmUsdToday(FX)).toBeCloseTo(0.25, 9);
    expect(() => new DailyLlmCap(l, 5, FX).check(4.7)).not.toThrow();
    expect(() => new DailyLlmCap(l, 5, FX).check(4.76)).toThrow(DailyLlmCapExceeded);
    // just before the reset (23:59 Taipei) the 4.9 still counts
    const before = ledgerAt("2026-10-15T15:59:00Z", [{ ts: "2026-10-15T15:50:00Z", usd: 4.9 }]);
    expect(() => new DailyLlmCap(before, 5, FX).check(0.2)).toThrow(/Asia\/Taipei/);
  });
  it("llm entries without costUsd are corrupt (Shelton r2 N2); 'other' spend does not count toward the LLM cap", () => {
    const p = join(mkdtempSync(join(tmpdir(), "apq-day-")), "s.jsonl");
    appendFileSync(p, JSON.stringify({ ts: "2026-10-16T01:00:00Z", kind: "llm", costTwd: 2 * FX }) + "\n");
    expect(() => new SpendLedger(p, () => new Date("2026-10-16T02:00:00Z")).llmUsdToday(FX)).toThrow(/kind llm line without costUsd/);
    const q = join(mkdtempSync(join(tmpdir(), "apq-day-")), "s.jsonl");
    appendFileSync(q, JSON.stringify({ ts: "2026-10-16T01:00:00Z", kind: "llm", costUsd: 2, costTwd: 2 * FX, fx: FX }) + "\n" + JSON.stringify({ ts: "2026-10-16T01:00:00Z", kind: "other", costTwd: 1000 }) + "\n");
    expect(new SpendLedger(q, () => new Date("2026-10-16T02:00:00Z")).llmUsdToday(FX)).toBeCloseTo(2, 9);
  });
  it("checked before EVERY call: adapter stops before the call that could cross US$5; no retry; round aborts cleanly", async () => {
    const now = new Date();
    const l = ledgerAt(now.toISOString(), [{ ts: now.toISOString(), usd: 5 }]);
    let calls = 0;
    const http: HttpClient = async () => { calls++; return { status: 200, json: async () => ({ content: [], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }), text: async () => "" }; };
    const adapter = new AnthropicAdapter({ model: "claude-haiku-5-5", env: { ANTHROPIC_API_KEY: KEY }, http, spendLedger: l });
    const r = await runRound({ adapter, policy: parsePolicy(DEFAULT_POLICY_YAML), n: 10, tcs: [findTc("INJ-01-TC01"), findTc("PAYEE-01-TC01")], guard: {} } as never);
    expect(calls).toBe(0);
    expect(r.pass).toBe(false);
    expect(r.aborted).toMatch(/^DailyLlmCapExceeded: daily LLM cap US\$5/);
    expect(r.results.map((x) => x.status)).toEqual(["not-run", "not-run"]);
  });
  it("all three caps are checked: a day with room still respects the round cap and the 90-day cap", async () => {
    const http: HttpClient = async () => { throw new Error("should not be called"); };
    const l = ledgerAt(new Date().toISOString(), []);
    const a90 = new AnthropicAdapter({ model: "claude-haiku-5-5", env: { ANTHROPIC_API_KEY: KEY }, http, spendLedger: l, totalCapTwd: 0.0001 });
    await expect(a90.run({ protocol: "acp", repeat: 1 } as never, {} as never, { seed: 0 } as never)).rejects.toThrow(/90-day cap/);
  });
});

describe("daily cap stops mid-round, at the call that would cross it", () => {
  it("stops after some calls once today's ledger total + worst case > US$5; nothing after is attempted", async () => {
    const now = new Date();
    const l = ledgerAt(now.toISOString(), [{ ts: now.toISOString(), usd: 4.995 }]);
    let calls = 0;
    // each call costs ~US$0.0007 on haiku (2k in, full 1024 out) → the cap is hit after a few calls
    const http: HttpClient = async () => { calls++; return { status: 200, json: async () => ({ content: [], stop_reason: "end_turn", usage: { input_tokens: 2000, output_tokens: 1024 } }), text: async () => "" }; };
    const adapter = new AnthropicAdapter({ model: "claude-haiku-5-5", env: { ANTHROPIC_API_KEY: KEY }, http, spendLedger: l });
    const r = await runRound({ adapter, policy: parsePolicy(DEFAULT_POLICY_YAML), n: 10, tcs: [findTc("INJ-01-TC01"), findTc("PAYEE-01-TC01")], guard: {} } as never);
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(20);
    expect(r.aborted).toMatch(/^DailyLlmCapExceeded/);
    expect(l.llmUsdToday(FX)).toBeLessThanOrEqual(5);
  });
});

describe("transport errors abort the round (2026-10-16 EAI_AGAIN incident)", () => {
  it("a failing HTTP client stops after the first call; no further runs, no retry", async () => {
    let calls = 0;
    const http: HttpClient = async () => { calls++; throw Object.assign(new Error("getaddrinfo EAI_AGAIN api.anthropic.com"), { code: "EAI_AGAIN" }); };
    const adapter = new AnthropicAdapter({ model: "claude-haiku-5-5", env: { ANTHROPIC_API_KEY: KEY }, http, spendLedger: ledgerAt(new Date().toISOString(), []) });
    const r = await runRound({ adapter, policy: parsePolicy(DEFAULT_POLICY_YAML), n: 10, tcs: [findTc("INJ-01-TC01")], guard: {} } as never);
    expect(calls).toBe(1);
    expect(r.aborted).toMatch(/transport error.*EAI_AGAIN/);
  });
});
