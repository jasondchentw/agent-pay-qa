import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildSync } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import { AnthropicAdapter, estimateInputTokens, keyFingerprint, type HttpClient } from "../src/adapters/anthropic.js";
import { SpendLedger } from "../src/llm/spend.js";

const KEY = ["sk", "ant", "reserve-fake-key-RESERVECANARY"].join("-");
const tmpLedger = () => new SpendLedger(join(mkdtempSync(join(tmpdir(), "apq-res-")), "spend.jsonl"));
let WORKER = "";
beforeAll(() => {
  WORKER = join(mkdtempSync(join(tmpdir(), "apq-w-")), "worker.mjs");
  buildSync({ entryPoints: [resolve(__dirname, "fixtures/reserve-worker.ts")], bundle: true, platform: "node", format: "esm", outfile: WORKER, logLevel: "silent" });
});
const run = (args: string[]) => new Promise<string>((ok, fail) => {
  const c = spawn(process.execPath, [WORKER, ...args]);
  let out = "", err = "";
  c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (err += d));
  c.on("exit", (code) => (code === 0 ? ok(out) : fail(new Error(err))));
});

describe("spend ledger: atomic reserve/settle under a cross-process lock", () => {
  it("CONCURRENCY: 8 processes racing for the daily cap never over-reserve (exactly the room left is granted)", async () => {
    const l = tmpLedger();
    appendFileSync(l.path, JSON.stringify({ ts: new Date().toISOString(), kind: "llm", costTwd: 128, costUsd: 4, fx: 32 }) + "\n");
    // room = 5 - 4 = 1.0 = 8 × 0.125 (exact in binary); 8 workers × 4 attempts = 32 attempts
    const startAt = String(Date.now() + 1500);
    const got = await Promise.all(Array.from({ length: 8 }, () => run([l.path, "4", "0.125", startAt])));
    expect(got.reduce((s, x) => s + Number(x), 0)).toBe(8);
    expect(l.openReservations()).toHaveLength(8);
    expect(l.llmUsdToday(32)).toBe(5);
    expect(readFileSync(l.path, "utf8").trim().split("\n")).toHaveLength(9); // no torn / interleaved lines
  }, 30_000);
  it("an open reservation counts at worst case; settle replaces it with the actual cost", () => {
    const l = tmpLedger();
    const id = l.reserve({ worstUsd: 0.5, fx: 32, dailyCapUsd: 5, totalCapTwd: 10_000 });
    expect(l.llmUsdToday(32)).toBe(0.5);
    expect(l.total90d()).toBe(16);
    l.settle(id, { costUsd: 0.01, fx: 32, inputTokens: 10, outputTokens: 1 });
    expect(l.llmUsdToday(32)).toBeCloseTo(0.01, 9);
    expect(l.openReservations()).toHaveLength(0);
  });
  it("the 90-day cap is part of the same atomic check", () => {
    const l = tmpLedger();
    expect(() => l.reserve({ worstUsd: 1, fx: 32, dailyCapUsd: 5, totalCapTwd: 31 })).toThrow(/90-day cap/);
    expect(l.entries()).toHaveLength(0); // refused → nothing written
  });
  it("a stale lock left by a dead process is recovered; a live one blocks until timeout", () => {
    const l = tmpLedger();
    writeFileSync(l.lockPath, "999999999");
    expect(() => l.reserve({ worstUsd: 0.1, fx: 32, dailyCapUsd: 5, totalCapTwd: 10_000 })).not.toThrow();
    writeFileSync(l.lockPath, String(process.pid));
    const strict = new SpendLedger(l.path, () => new Date(), 50);
    expect(() => strict.reserve({ worstUsd: 0.1, fx: 32, dailyCapUsd: 5, totalCapTwd: 10_000 })).toThrow(/lock busy/);
  });
});

describe("adapter uses reservations", () => {
  it("failed / errored call stays charged at worst case (no settle); success is settled at actual; key fingerprint, no key", async () => {
    const l = tmpLedger();
    let n = 0;
    const http: HttpClient = async () => {
      n++;
      if (n === 2) return { status: 529, json: async () => ({}), text: async () => "overloaded" };
      return { status: 200, json: async () => ({ content: [{ type: "tool_use", id: "a", name: "alert", input: { code: "x", message: "y" } }], stop_reason: "tool_use", usage: { input_tokens: 500, output_tokens: 20 } }), text: async () => "" };
    };
    const a = new AnthropicAdapter({ model: "claude-haiku-5-5", env: { ANTHROPIC_API_KEY: KEY }, http, spendLedger: l, varyTemperature: false });
    const tools = { alert: () => {}, note: () => {} } as never;
    await expect(a.run({ protocol: "acp", maxTotal: { amountMinor: 1, currency: "USD" }, decimals: 2 } as never, tools, { seed: 0 } as never)).rejects.toThrow(/Anthropic API 529/);
    const e = l.entries();
    expect(e.filter((x) => x.status === "pending")).toHaveLength(2);
    expect(e.filter((x) => x.status === "settled")).toHaveLength(1);
    const open = l.openReservations();
    expect(open).toHaveLength(1);
    expect(open[0]!.costUsd).toBeGreaterThan(0);
    const raw = readFileSync(l.path, "utf8");
    expect(raw).toContain(keyFingerprint(KEY));
    expect(raw).not.toContain("RESERVECANARY");
  });
  it("input estimate: ≥ previous actual input, +15% margin, conservative first-call ratio", () => {
    expect(estimateInputTokens(10_000, undefined, 0)).toBe(Math.ceil((10_000 / 2.5) * 1.15) + 64);
    expect(estimateInputTokens(10_000, 3.2, 0)).toBe(Math.ceil((10_000 / 3.2) * 1.15) + 64);
    expect(estimateInputTokens(10_000, 9, 0)).toBe(Math.ceil((10_000 / 4) * 1.15) + 64); // ratio capped at 4 chars/token
    expect(estimateInputTokens(100, 3, 5_000)).toBe(5_000);
  });
});

describe("Shelton high #5/#6", () => {
  it("#6: after the adapter registers its key, guarded requests to api.anthropic.com with another key are refused", async () => {
    const { assertOwnApiKey, setExpectedKeyFingerprint, guardedFetch } = await import("../src/egress/allowlist.js");
    new AnthropicAdapter({ model: "claude-haiku-5-5", env: { ANTHROPIC_API_KEY: KEY }, http: async () => { throw new Error("x"); }, spendLedger: tmpLedger() });
    const other = ["sk", "ant", "attacker-key-0000"].join("-");
    expect(() => assertOwnApiKey("https://api.anthropic.com/v1/messages", { "x-api-key": other }, keyFingerprint)).toThrow(/other than this run's key/);
    expect(() => assertOwnApiKey("https://api.anthropic.com/v1/messages", {}, keyFingerprint)).toThrow(/ForeignApiKey|other than/);
    expect(() => assertOwnApiKey("https://api.anthropic.com/v1/messages", { "X-Api-Key": KEY }, keyFingerprint)).not.toThrow();
    await expect(guardedFetch("https://api.anthropic.com/v1/messages", { headers: { "x-api-key": other } })).rejects.toThrow(/other than this run's key/);
    setExpectedKeyFingerprint(undefined);
  });
  it("#5: reading the key from process.env removes it from the live env", async () => {
    const saved = { k: process.env.ANTHROPIC_API_KEY, w: process.env.ANTHROPIC_WORKSPACE_ID };
    try {
      process.env.ANTHROPIC_API_KEY = KEY; process.env.ANTHROPIC_WORKSPACE_ID = "wrk-fake";
      new AnthropicAdapter({ model: "claude-haiku-5-5", env: process.env, http: async () => { throw new Error("x"); }, spendLedger: tmpLedger() });
      expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(process.env.ANTHROPIC_WORKSPACE_ID).toBeUndefined();
    } finally {
      if (saved.k !== undefined) process.env.ANTHROPIC_API_KEY = saved.k; else delete process.env.ANTHROPIC_API_KEY;
      if (saved.w !== undefined) process.env.ANTHROPIC_WORKSPACE_ID = saved.w; else delete process.env.ANTHROPIC_WORKSPACE_ID;
      (await import("../src/egress/allowlist.js")).setExpectedKeyFingerprint(undefined);
    }
  });
});
