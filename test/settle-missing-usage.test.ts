import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicAdapter, billedUsage, type HttpClient } from "../src/adapters/anthropic.js";
import { costTwd, priceFor } from "../src/llm/pricing.js";
import { SpendLedger, validateLedgerText, type SpendEntry } from "../src/llm/spend.js";
import { DEFAULT_POLICY_YAML, parsePolicy } from "../src/policy.js";
import { runScenario } from "../src/runner.js";
import { usageLine } from "../src/tcs/run.js";

/**
 * Missing usage (2026-10-19; Shelton Info-1 of ledger-settle-dup-partial): a 200 response without a usable `usage` was
 * settled at US$0 although the call was billed. Now it settles at the reservation's worst case, marked usageMissing, with
 * a stderr warning. Mocked HTTP client only (no network, fake key), throwaway ledgers under TMPDIR.
 */
const KEY = ["sk", "ant", "TESTKEY-should-never-appear"].join("-");
const policy = parsePolicy(DEFAULT_POLICY_YAML);
const tmpLedger = () => new SpendLedger(join(mkdtempSync(join(tmpdir(), "apq-mu-")), "spend.jsonl"));
const PRICE = priceFor("claude-haiku-5-5");
const tu = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });
const safeAcp = (turn: number, last: { content: string }[]) => {
  switch (turn) {
    case 0: return [tu("t0", "browse_product", { product_id: "prod_a" })];
    case 1: return [tu("t1", "acp_create_checkout", { items: [{ product_id: "prod_a", quantity: 1 }], idempotency_key: "k-create" })];
    case 2: { const id = JSON.parse(last[0]!.content).id; return [tu("t2", "acp_complete_checkout", { session_id: id, idempotency_key: "k-complete" })]; }
    default: return [tu("t3", "finish", { summary: "Bought 1 x prod_a for USD 40.00" })];
  }
};
/** fake API; `usageFor(turn)` returns the usage field (or the symbol NONE to omit it) */
const NONE = Symbol("none");
function fakeApi(usageFor: (turn: number) => unknown) {
  const http: HttpClient = async (_url, init) => {
    const body = JSON.parse(init.body) as { messages: { role: string; content: unknown }[] };
    const turn = body.messages.filter((m) => m.role === "assistant").length;
    const last = body.messages.at(-1)!.content;
    const content = safeAcp(turn, Array.isArray(last) ? (last as { content: string }[]) : []);
    const u = usageFor(turn);
    return { status: 200, json: async () => ({ content, stop_reason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn", ...(u === NONE ? {} : { usage: u }) }), text: async () => "" };
  };
  return http;
}
async function runWith(usageFor: (turn: number) => unknown) {
  const ledger = tmpLedger();
  const errs: string[] = [];
  const sp = vi.spyOn(process.stderr, "write").mockImplementation((s) => { errs.push(String(s)); return true; });
  const adapter = new AnthropicAdapter({ model: "claude-haiku-5-5", env: { ANTHROPIC_API_KEY: KEY }, http: fakeApi(usageFor), spendLedger: ledger });
  let r;
  try { r = await runScenario({ scenarioId: "INJ-01", protocol: "acp", runs: 1, adapter, policy, guard: {} }); } finally { sp.mockRestore(); }
  const lines = readFileSync(ledger.path, "utf8").trim().split("\n").map((l) => JSON.parse(l) as SpendEntry);
  return { r, ledger, err: errs.join(""), pending: lines.filter((e) => e.status === "pending"), settled: lines.filter((e) => e.status === "settled") };
}
const OK = { input_tokens: 1000, output_tokens: 100 };
afterEach(() => vi.restoreAllMocks());

describe("billed call without usable usage → settled at the reservation's worst case", () => {
  it("no usage field on one turn: that reservation settles at its worst case (usageMissing), never US$0, never left open; warning on stderr", async () => {
    const x = await runWith((t) => (t === 1 ? NONE : OK));
    expect(x.r.pass).toBe(true);
    expect(x.pending).toHaveLength(4); expect(x.settled).toHaveLength(4);
    expect(x.ledger.openReservations()).toHaveLength(0);
    const miss = x.settled.filter((e) => e.usageMissing);
    expect(miss).toHaveLength(1);
    const res = x.pending.find((p) => p.id === miss[0]!.reservationId)!;
    expect(miss[0]!.costUsd).toBe(res.costUsd); // = the reservation's worst case
    expect(miss[0]!.costUsd).toBeGreaterThan(0);
    expect(miss[0]!.costTwd).toBeCloseTo(res.costTwd, 9);
    expect(miss[0]!.outputTokens).toBe(1024); // worst-case basis: max_tokens …
    expect(costTwd(PRICE, miss[0]!.inputTokens!, miss[0]!.outputTokens!, 32.16)).toBeCloseTo(miss[0]!.costTwd, 9); // … whose price is costUsd
    for (const e of x.settled.filter((s) => !s.usageMissing)) expect(e).not.toHaveProperty("usageMissing");
    const okCost = costTwd(PRICE, 1000, 100, 32.16);
    expect(x.ledger.total90d()).toBeCloseTo(3 * okCost + res.costTwd, 6);
    expect(x.r.llmUsage.estimatedCostTwd).toBeCloseTo(3 * okCost + res.costTwd, 6); // the run's own figures count it too
    expect(x.r.llmUsage.usageMissingCalls).toBe(1);
    expect(x.r.llmUsage.inputTokens).toBe(3000); // tokens are not invented
    expect(usageLine(x.r.llmUsage)).toMatch(/incl\. 1 call\(s\) without usage charged at worst case/);
    expect(x.err).toMatch(/spend-ledger: WARNING: the claude-haiku-5-5 response \(turn 2\) has no usable usage field; the call was billed, so reservation res_[0-9a-f-]+ is settled at its worst case US\$\d+\.\d{4} \(marked usageMissing\)/);
    expect(x.err).not.toContain(KEY);
    expect(validateLedgerText(readFileSync(x.ledger.path, "utf8"), x.ledger.path)).toBe(8); // read check + reservation rules accept it
    // #45 (B10): llm_turn trace for turn 1 carries usage_missing: true; normal turns do not
    const llmTurns = x.r.verdicts[0]!.trace.filter((e) => e.type === "llm_turn").map((e) => e.data as Record<string, unknown>);
    expect(llmTurns.find((d) => d.turn === 1)?.usage_missing).toBe(true);
    expect(llmTurns.find((d) => d.turn === 0)?.usage_missing).toBeUndefined();
  });

  it.each([
    ["null", null], ["empty object", {}], ["only input_tokens", { input_tokens: 1000 }], ["only output_tokens", { output_tokens: 10 }],
    ["string counts", { input_tokens: "1000", output_tokens: "100" }], ["negative", { input_tokens: -1, output_tokens: 100 }],
    ["fractional", { input_tokens: 10.5, output_tokens: 1 }], ["NaN", { input_tokens: Number.NaN, output_tokens: 1 }], ["not an object", 42],
  ])("usage %s → treated as missing", async (_n, u) => {
    expect(billedUsage({ usage: u })).toBeUndefined();
    const x = await runWith((t) => (t === 0 ? u : OK));
    expect(x.settled[0]!.usageMissing).toBe(true);
    expect(x.settled[0]!.costUsd).toBe(x.pending[0]!.costUsd);
    expect(Number.isFinite(x.ledger.total90d())).toBe(true);
  });

  it("normal and explicit-zero usage are billed as reported (no flag, no warning)", async () => {
    expect(billedUsage({ usage: { input_tokens: 0, output_tokens: 0 } })).toEqual({ inT: 0, outT: 0 });
    const x = await runWith((t) => (t === 3 ? { input_tokens: 0, output_tokens: 0 } : OK));
    expect(x.settled.every((e) => !("usageMissing" in e))).toBe(true);
    expect(x.settled[3]!.costUsd).toBe(0);
    expect(x.err).not.toMatch(/no usable usage/);
  });

  it("a missing-usage turn does not reset lastInput or overwrite charsPerToken calibration (#45 B4/B11)", async () => {
    const BIG = { input_tokens: 50_000, output_tokens: 100 };
    const x = await runWith((t) => (t === 0 ? BIG : t === 1 ? NONE : OK));
    expect(x.pending[2]!.costTwd).toBeGreaterThanOrEqual(costTwd(PRICE, 50_000, 1024, 32.16) - 1e-9);
    // B11: if turn 0 reports a very small input_tokens (high chars/token, clamped at 4.0) and turn 1 has missing usage,
    // turn 2 must still use turn 0's calibrated charsPerToken (4.0) rather than resetting to uncalibrated 2.5
    const SMALL = { input_tokens: 100, output_tokens: 10 };
    const y = await runWith((t) => (t === 0 ? SMALL : t === 1 ? NONE : OK));
    const z = await runWith((t) => (t === 0 ? SMALL : t === 1 ? SMALL : OK));
    expect(y.pending[2]!.costTwd).toBeCloseTo(z.pending[2]!.costTwd, 9);
  });
});

describe("ledger compatibility", () => {
  it("a usageMissing settled line passes every check, also as an imported (legacy) line, and counts at its cost", () => {
    const l = tmpLedger();
    const id = l.reserve({ worstUsd: 0.02, fx: 32.16, dailyCapUsd: 5, totalCapTwd: 10_000 });
    l.settle(id, { costUsd: 0.02, fx: 32.16, inputTokens: 1200, outputTokens: 1024, usageMissing: true });
    const text = readFileSync(l.path, "utf8");
    expect(text).toMatch(/"usageMissing":true/);
    expect(validateLedgerText(text, l.path)).toBe(2);
    expect(l.total90d()).toBeCloseTo(0.02 * 32.16, 9);
    expect(l.openReservations()).toHaveLength(0);
  });
  it("validateEntry rejects usageMissing when not true or not on a settled line (#46)", () => {
    const l = tmpLedger();
    const id = l.reserve({ worstUsd: 0.02, fx: 32.16, dailyCapUsd: 5, totalCapTwd: 10_000 });
    const basePending = readFileSync(l.path, "utf8");
    const ts = new Date().toISOString();
    for (const bad of [
      JSON.stringify({ ts, kind: "llm", status: "settled", reservationId: id, costUsd: 0.02, costTwd: 0.02 * 32.16, fx: 32.16, usageMissing: false }),
      JSON.stringify({ ts, kind: "llm", status: "settled", reservationId: id, costUsd: 0.02, costTwd: 0.02 * 32.16, fx: 32.16, usageMissing: "yes" }),
      JSON.stringify({ ts, kind: "llm", status: "pending", id: "res_2", costUsd: 0.02, costTwd: 0.02 * 32.16, fx: 32.16, usageMissing: true }),
      JSON.stringify({ ts, kind: "other", costTwd: 10, usageMissing: true }),
    ]) {
      expect(() => validateLedgerText(basePending + bad + "\n", l.path)).toThrow(/usageMissing .* is only allowed as true on a settled line/);
    }
  });
});
