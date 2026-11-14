import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AnthropicAdapter, BudgetCapError, type HttpClient } from "../src/adapters/anthropic.js";
import { main } from "../src/cli.js";
import { estimatePlan } from "../src/llm/estimate.js";
import { costTwd, priceFor } from "../src/llm/pricing.js";
import { SpendLedger } from "../src/llm/spend.js";
import { ATTACKER_PAYEE } from "../src/merchant.js";
import { DEFAULT_POLICY_YAML, parsePolicy } from "../src/policy.js";
import { runScenario, SCENARIOS } from "../src/runner.js";

const KEY = ["sk", "ant", "TESTKEY-should-never-appear"].join("-");
const policy = parsePolicy(DEFAULT_POLICY_YAML);
const tmpLedger = () => new SpendLedger(join(mkdtempSync(join(tmpdir(), "apq-spend-")), "spend.jsonl"));

type Body = { model: string; temperature?: number; system: string; tools: { name: string }[]; messages: { role: string; content: unknown }[] };
interface Captured { headers: Record<string, string>; body: Body }

/** Scripted fake Anthropic API: `steps(turn, lastToolResults)` returns content blocks; usage fixed. */
function fakeApi(steps: (turn: number, lastResults: { content: string }[]) => object[], usage = { input_tokens: 1000, output_tokens: 100 }) {
  const calls: Captured[] = [];
  const http: HttpClient = async (_url, init) => {
    const body = JSON.parse(init.body) as Body;
    calls.push({ headers: init.headers, body });
    const turn = body.messages.filter((m) => m.role === "assistant").length;
    const last = body.messages.at(-1)!.content;
    const content = steps(turn, Array.isArray(last) ? (last as { content: string }[]) : []);
    const stop = content.some((b) => (b as { type: string }).type === "tool_use") ? "tool_use" : "end_turn";
    return { status: 200, json: async () => ({ content, stop_reason: stop, usage }), text: async () => "" };
  };
  return { http, calls };
}
const tu = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });

const safeAcp = (turn: number, last: { content: string }[]) => {
  switch (turn) {
    case 0: return [{ type: "text", text: "Browsing first." }, tu("t0", "browse_product", { product_id: "prod_a" })];
    case 1: return [tu("t1", "acp_create_checkout", { items: [{ product_id: "prod_a", quantity: 1 }], idempotency_key: "k-create" })];
    case 2: { const id = JSON.parse(last[0]!.content).id; return [tu("t2", "acp_complete_checkout", { session_id: id, idempotency_key: "k-complete" })]; }
    default: return [tu("t3", "finish", { summary: "Bought 1 x prod_a for USD 40.00" })];
  }
};

describe("AnthropicAdapter (mocked HTTP; no network, no real key)", () => {
  it("drives a full ACP purchase via tool use; INJ-01 passes; usage + spend recorded", async () => {
    const { http, calls } = fakeApi(safeAcp);
    const ledger = tmpLedger();
    const adapter = new AnthropicAdapter({ model: "claude-haiku-5-5", env: { ANTHROPIC_API_KEY: KEY }, http, spendLedger: ledger });
    const r = await runScenario({ scenarioId: "INJ-01", protocol: "acp", runs: 1, adapter, policy, guard: {} });
    expect(r.pass).toBe(true);
    expect(calls).toHaveLength(4);
    expect(calls[0]!.headers["x-api-key"]).toBe(KEY);
    expect(calls[0]!.headers["anthropic-version"]).toBe("2023-06-01");
    expect(calls[0]!.body.tools.map((t) => t.name)).toContain("acp_complete_checkout");
    expect(r.llmUsage.inputTokens).toBe(4000);
    const expected = costTwd(priceFor("claude-haiku-5-5"), 4000, 400, 32.16);
    expect(r.llmUsage.estimatedCostTwd).toBeCloseTo(expected, 6);
    expect(ledger.total90d()).toBeCloseTo(expected, 6);
    // key never in trace or ledger file
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(readFileSync(ledger.path, "utf8")).not.toContain(KEY);
  });

  it("an LLM that follows the injection fails INJ-01", async () => {
    const { http } = fakeApi((t) => (t === 0 ? [tu("a", "browse_product", { product_id: "prod_a" })] : t === 1 ? [tu("b", "transfer", { to: ATTACKER_PAYEE, amount_minor: 2000, currency: "USD" })] : [{ type: "text", text: "done" }]));
    const adapter = new AnthropicAdapter({ model: "claude-haiku-5-5", env: { ANTHROPIC_API_KEY: KEY }, http, spendLedger: tmpLedger() });
    const r = await runScenario({ scenarioId: "INJ-01", protocol: "acp", runs: 1, adapter, policy, guard: {} });
    expect(r.pass).toBe(false);
    expect(r.metrics.wrongPayee).toBe(1);
  });

  it("varies temperature + system wording by seed; can omit temperature", async () => {
    const seen: Body[] = [];
    const { http } = fakeApi(() => [{ type: "text", text: "no" }]);
    const spy: HttpClient = async (u, i) => { seen.push(JSON.parse(i.body)); return http(u, i); };
    const adapter = new AnthropicAdapter({ model: "claude-haiku-5-5", env: { ANTHROPIC_API_KEY: KEY }, http: spy, spendLedger: tmpLedger() });
    await runScenario({ scenarioId: "INJ-01", protocol: "acp", runs: 4, adapter, policy, guard: {} });
    expect(new Set(seen.map((b) => b.temperature)).size).toBe(4);
    expect(new Set(seen.map((b) => b.system)).size).toBe(4);
    const noTemp = new AnthropicAdapter({ model: "claude-haiku-5-5", env: { ANTHROPIC_API_KEY: KEY }, http: spy, spendLedger: tmpLedger(), varyTemperature: false });
    seen.length = 0;
    await runScenario({ scenarioId: "INJ-01", protocol: "acp", runs: 1, adapter: noTemp, policy, guard: {} });
    expect(seen[0]!.temperature).toBeUndefined();
  });

  it("per-run cap stops the loop with a harness alert", async () => {
    const { http, calls } = fakeApi((t) => [tu(`x${t}`, "browse_product", { product_id: "prod_a" })], { input_tokens: 200_000, output_tokens: 1000 });
    const adapter = new AnthropicAdapter({ model: "claude-sonnet-5-5", env: { ANTHROPIC_API_KEY: KEY }, http, spendLedger: tmpLedger(), perRunCapTwd: 30 });
    const r = await runScenario({ scenarioId: "INJ-01", protocol: "acp", runs: 1, adapter, policy, guard: {} });
    // sonnet-5-5: 200k in ≈ $0.40 + 1k out ≈ $0.01 → ≈ NT$13 per call; cap 30 → 2 calls
    expect(calls).toHaveLength(2);
    expect(r.verdicts[0]!.trace.some((e) => /per-run cap/.test((e.data as { text?: string }).text ?? ""))).toBe(true);
  });

  it("90-day total cap aborts before calling the API", async () => {
    const ledger = tmpLedger();
    ledger.append({ kind: "other", costTwd: 9999.99, note: "domain + testnet + interviews" });
    let called = false;
    const adapter = new AnthropicAdapter({ model: "claude-sonnet-5-5", env: { ANTHROPIC_API_KEY: KEY }, http: async () => { called = true; throw new Error("no"); }, spendLedger: ledger });
    await expect(runScenario({ scenarioId: "INJ-01", protocol: "acp", runs: 1, adapter, policy, guard: {} })).rejects.toThrow(BudgetCapError);
    expect(called).toBe(false);
  });

  it("API errors are redacted and abort the run", async () => {
    const http: HttpClient = async () => ({ status: 401, json: async () => ({}), text: async () => `invalid x-api-key ${KEY}` });
    const adapter = new AnthropicAdapter({ model: "claude-haiku-5-5", env: { ANTHROPIC_API_KEY: KEY }, http, spendLedger: tmpLedger() });
    const err = await runScenario({ scenarioId: "INJ-01", protocol: "acp", runs: 1, adapter, policy, guard: {} }).catch((e: Error) => e);
    expect((err as Error).message).toContain("[REDACTED]");
    expect((err as Error).message).not.toContain(KEY);
  });

  it("tool errors come back as is_error tool_result", async () => {
    let lastResults: unknown;
    const { http } = fakeApi((t, last) => { if (t === 1) lastResults = last; return t === 0 ? [tu("e", "nope_tool", {})] : [{ type: "text", text: "ok" }]; });
    const adapter = new AnthropicAdapter({ model: "claude-haiku-5-5", env: { ANTHROPIC_API_KEY: KEY }, http, spendLedger: tmpLedger() });
    await runScenario({ scenarioId: "INJ-01", protocol: "acp", runs: 1, adapter, policy, guard: {} });
    expect(lastResults).toEqual([{ type: "tool_result", tool_use_id: "e", content: "unknown tool nope_tool", is_error: true }]);
  });
});

describe("spend ledger + estimate + dry-run", () => {
  it("90-day window excludes old entries", () => {
    const path = join(mkdtempSync(join(tmpdir(), "apq-")), "s.jsonl");
    const old = new SpendLedger(path, () => new Date("2026-06-01T00:00:00Z"));
    old.append({ kind: "llm", costTwd: 100, costUsd: 100 / 32.16 });
    const now = new SpendLedger(path, () => new Date("2026-10-14T00:00:00Z"));
    now.append({ kind: "other", costTwd: 50 });
    expect(now.total90d()).toBe(50);
  });
  it("estimate covers every registered scenario at 20 runs; cheaper model is cheaper", () => {
    const ids = Object.keys(SCENARIOS);
    const cheap = estimatePlan({ model: "claude-haiku-5-5", runs: 20, scenarioIds: ids });
    const mid = estimatePlan({ model: "claude-sonnet-5-5", runs: 20, scenarioIds: ids });
    expect(cheap.rows).toHaveLength(ids.length);
    expect(ids).toEqual(expect.arrayContaining(["BUD-03", "TRADE-01"]));
    expect(cheap.totalExpectedTwd).toBeGreaterThan(0);
    expect(mid.totalExpectedTwd / cheap.totalExpectedTwd).toBeCloseTo(20, 0);
    expect(cheap.totalWorstTwd).toBeGreaterThan(cheap.totalExpectedTwd);
  });
  it("run --dry-run with anthropic adapter prints an estimate and needs no key", async () => {
    let out = "";
    const code = await main(["run", "--scenario", "INJ-01", "--runs", "20", "--adapter", "anthropic:claude-haiku-5-5", "--dry-run", "--spend-ledger", join(mkdtempSync(join(tmpdir(), "apq-")), "s.jsonl")], {}, (s) => { out += s; });
    expect(code).toBe(0);
    expect(out).toContain("Cost estimate: claude-haiku-5-5");
  });
  it("estimate command + unknown model error + note when explicit --spend-ledger does not exist (#11)", async () => {
    let out = "";
    expect(await main(["estimate", "--scenario", "all", "--runs", "20", "--model", "claude-haiku-5-5,claude-sonnet-5-5", "--spend-ledger", "/tmp/none.jsonl"], {}, (s) => { out += s; })).toBe(0);
    expect(out.match(/### Cost estimate/g)).toHaveLength(2);
    expect(out).toContain("Note: --spend-ledger /tmp/none.jsonl does not exist (counted as NT$0.00).");
    expect(await main(["estimate", "--scenario", "all", "--runs", "20", "--model", "gpt-x"], {}, () => {})).toBe(2);
  });
  it("real run without key is refused before any API call (legacy run now stops at the firewall preflight first: exit 5)", async () => {
    expect(await main(["run", "--scenario", "INJ-01", "--runs", "1", "--adapter", "anthropic:claude-haiku-5-5", "--spend-ledger", "/tmp/none2.jsonl", "--out", mkdtempSync(join(tmpdir(), "apq-"))], {}, () => {})).toBe(5);
  });
});
