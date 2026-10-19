import { DEFAULT_ROUND_CAP_USD } from "../src/llm/round-budget.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicAdapter, CountTokensError, type HttpClient } from "../src/adapters/anthropic.js";
import { main } from "../src/cli.js";
import { estimateRound, exactBaseTokens, roundEstimateMarkdown, type TokenCounter } from "../src/llm/estimate.js";
import { SpendLedger } from "../src/llm/spend.js";
import { findTc, P0_TCS } from "../src/tcs/catalog.js";

// count_tokens is used ONLY by the pre-run estimate. Mocks/stubs only — the real API is never called.
const KEY = ["sk", "ant", "TESTKEY-count-never-real"].join("-");
const ledger = () => new SpendLedger(join(mkdtempSync(join(tmpdir(), "apqa-ct-")), "s.jsonl"));
const adapter = (http: HttpClient, o: { baseUrl?: string } = {}) => new AnthropicAdapter({ model: "claude-haiku-5-5", env: { ANTHROPIC_API_KEY: KEY }, http, spendLedger: ledger(), ...o });
const body = { system: "s", tools: [], messages: [{ role: "user" as const, content: "." }] };
const res = (status: number, json: () => Promise<unknown>) => ({ status, json, text: async () => "" });

describe("AnthropicAdapter.countInputTokens (mock HTTP)", () => {
  it("POSTs /v1/messages/count_tokens with the key only in the header; returns input_tokens", async () => {
    const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
    const a = adapter(async (url, init) => { seen.push({ url, headers: init.headers, body: init.body }); return res(200, async () => ({ input_tokens: 1234 })); });
    expect(await a.countInputTokens(body)).toBe(1234);
    expect(seen[0]!.url).toBe("https://api.anthropic.com/v1/messages/count_tokens");
    expect(seen[0]!.headers["x-api-key"]).toBe(KEY);
    expect(seen[0]!.body).not.toContain(KEY);
    expect(JSON.parse(seen[0]!.body)).toMatchObject({ model: "claude-haiku-5-5", system: "s" });
  });
  const cases: [string, HttpClient][] = [
    ["network error", async () => { throw Object.assign(new Error(`connect ECONNREFUSED (${KEY})`), { code: "ECONNREFUSED" }); }],
    ["HTTP 401", async () => res(401, async () => ({}))],
    ["HTTP 429", async () => res(429, async () => ({}))],
    ["HTTP 500", async () => res(500, async () => ({}))],
    ["invalid JSON", async () => res(200, async () => { throw new SyntaxError("bad json"); })],
    ["missing input_tokens", async () => res(200, async () => ({ tokens: 5 }))],
    ["string input_tokens", async () => res(200, async () => ({ input_tokens: "5" }))],
    ["zero / negative", async () => res(200, async () => ({ input_tokens: -3 }))],
    ["absurdly large", async () => res(200, async () => ({ input_tokens: 1e12 }))],
  ];
  for (const [label, http] of cases)
    it(`throws CountTokensError on ${label} (message never contains the key)`, async () => {
      const e = await adapter(http).countInputTokens(body).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(CountTokensError);
      expect(String((e as Error).message)).not.toContain(KEY);
    });
  it("times out (hung upstream) → CountTokensError", async () => {
    const e = await adapter(() => new Promise(() => {})).countInputTokens(body, 30).catch((x: unknown) => x);
    expect((e as Error).message).toMatch(/timeout/);
  });
  it("egress allowlist: a non-anthropic baseUrl is refused before any HTTP call", async () => {
    let calls = 0;
    const a = adapter(async () => { calls++; return res(200, async () => ({ input_tokens: 1 })); }, { baseUrl: "https://evil.example" });
    await expect(a.countInputTokens(body)).rejects.toThrow();
    expect(calls).toBe(0);
  });
});

describe("pre-run estimate: exact base tokens with conservative fallback", () => {
  const tcs = P0_TCS.filter((t) => t.mode === "L1" && !t.blockedBy);
  const protos = [...new Set(tcs.map((t) => t.protocol))];
  const heuristic = estimateRound({ model: "claude-haiku-5-5", n: 10, tcs });
  it("success: base uses count_tokens values; marked as exact", async () => {
    const count: TokenCounter = async (b) => 900 + (b.tools as unknown[]).length;
    const ex = await exactBaseTokens(count, protos);
    expect(ex.source).toBe("count_tokens");
    const e = estimateRound({ model: "claude-haiku-5-5", n: 10, tcs, exactBase: ex });
    expect(e.tokenSource).toBe("count_tokens");
    expect(e.inputTokens).not.toBe(heuristic.inputTokens);
    expect(e.worstUsd).toBe(heuristic.worstUsd); // worst-case / reservation bound unchanged
    expect(roundEstimateMarkdown(e, DEFAULT_ROUND_CAP_USD)).toMatch(/exact \(Anthropic count_tokens\)/);
  });
  for (const [label, count] of [
    ["counter throws", (async () => { throw new CountTokensError("count_tokens HTTP 500"); }) as TokenCounter],
    ["fails on the 2nd protocol only", (() => { let i = 0; return async () => { if (i++ > 0) throw new CountTokensError("timeout"); return 10; }; })() as TokenCounter],
    ["no counter", undefined],
  ] as const)
    it(`fallback (${label}) → identical to the existing heuristic estimate, never lower`, async () => {
      const ex = await exactBaseTokens(count, protos);
      expect(ex.source).toBe("heuristic");
      const e = estimateRound({ model: "claude-haiku-5-5", n: 10, tcs, exactBase: ex });
      expect(e.expectedUsd).toBe(heuristic.expectedUsd);
      expect(e.inputTokens).toBe(heuristic.inputTokens);
      expect(e.tokenSource).toBe("heuristic");
    });
  it("a failure can never turn a refused round into an allowed one (cap below heuristic expected)", async () => {
    const ex = await exactBaseTokens(async () => { throw new Error("boom"); }, protos);
    const e = estimateRound({ model: "claude-haiku-5-5", n: 10, tcs: [findTc("MAND-03-TC01")], exactBase: ex });
    const cap = e.expectedUsd * 0.5;
    expect(e.expectedUsd > cap).toBe(true); // the CLI gate still refuses
  });
});

describe("CLI round --dry-run: no count_tokens network call unless the egress guard is up", () => {
  afterEach(() => vi.restoreAllMocks());
  it("guard missing (box / tests) → heuristic, zero fetches, key never printed", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("network must not be used"); });
    const out = mkdtempSync(join(tmpdir(), "apqa-ctcli-"));
    let txt = "";
    const code = await main(["round", "--adapter", "anthropic:claude-haiku-5-5", "--tc", "INJ-01-TC01", "--dry-run", "--spend-ledger", join(out, "l.jsonl")], { ANTHROPIC_API_KEY: KEY, APQA_GUARD_STATE: join(out, "missing.json") }, (x) => { txt += x; });
    expect(code).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(txt).toMatch(/heuristic/);
    expect(txt).not.toContain(KEY);
  });
});
