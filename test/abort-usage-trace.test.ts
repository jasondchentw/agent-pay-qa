import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AnthropicAdapter, type HttpClient } from "../src/adapters/anthropic.js";
import { SpendLedger } from "../src/llm/spend.js";
import { DEFAULT_POLICY_YAML, parsePolicy } from "../src/policy.js";
import { findTc } from "../src/tcs/catalog.js";
import { roundMarkdown, runRound } from "../src/tcs/run.js";

// Regression for the MAND-03-TC01 rerun (round_20261016-184021): the round aborted mid-run on an egress
// timeout; the report said "0 in / 0 out, NT$0.00" while the ledger had US$0.0492, and no trace dir existed.
// Mocked HTTP only — no network, no real key.
const KEY = ["sk", "ant", "TESTKEY-never-real"].join("-");

function abortingApi(okCalls: number) {
  let n = 0;
  const http: HttpClient = async () => {
    if (n++ >= okCalls) throw new Error("egress proxy timeout");
    const content = [{ type: "tool_use", id: `t${n}`, name: "browse_product", input: { product_id: "prod_a" } }];
    return { status: 200, json: async () => ({ content, stop_reason: "tool_use", usage: { input_tokens: 10_000, output_tokens: 100 } }), text: async () => "" };
  };
  return http;
}

describe("aborted mid-run round (egress timeout on call #N)", () => {
  it("counts the aborted run's usage (matches the ledger, US$ primary) and still writes a trace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "apqa-abort-"));
    const ledger = new SpendLedger(join(dir, "spend.jsonl"));
    const adapter = new AnthropicAdapter({ model: "claude-haiku-5-5", env: { ANTHROPIC_API_KEY: KEY }, http: abortingApi(5), spendLedger: ledger });
    const traceDir = join(dir, "traces", "20261016-184021");
    const r = await runRound({ adapter, policy: parsePolicy(DEFAULT_POLICY_YAML), n: 10, tcs: [findTc("INJ-01-TC01")], guard: {}, traceDir } as never);
    expect(r.aborted).toMatch(/egress proxy timeout/);
    expect(r.usage.inputTokens).toBe(50_000);
    expect(r.usage.outputTokens).toBe(500);
    const ledgerUsd = ledger.effective().filter((e) => e.kind === "llm").reduce((s, e) => s + (e.costUsd ?? 0), 0);
    expect(ledgerUsd).toBeGreaterThan(0);
    expect(r.usage.estimatedCostUsd).toBeCloseTo(ledgerUsd, 9); // settled + open reservation
    expect(r.usage.openReservationUsd).toBeGreaterThan(0);
    expect(r.results[0]!.usage.inputTokens).toBe(50_000);
    const md = roundMarkdown(r);
    expect(md).toContain("50000 in / 500 out tokens, US$");
    expect(md).not.toMatch(/0 in \/ 0 out/);
    expect(md).toMatch(/open worst-case reservation/);
    // trace: directory exists and the partial run 0 is written with the abort reason
    expect(existsSync(traceDir)).toBe(true);
    const files = readdirSync(join(traceDir, "INJ-01-TC01"));
    expect(files).toEqual(["0.jsonl"]);
    const lines = readFileSync(join(traceDir, "INJ-01-TC01", "0.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toMatchObject({ type: "run", run: 0, aborted: true });
    expect(lines.length).toBeGreaterThan(5);
    expect(readFileSync(join(traceDir, "INJ-01-TC01", "0.jsonl"), "utf8")).not.toContain(KEY);
  });

  it("trace dir is created at round start (relative path, like .agent-pay-qa/traces/<round>) even if run 0 aborts on call #1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "apqa-abort-"));
    const adapter = new AnthropicAdapter({ model: "claude-haiku-5-5", env: { ANTHROPIC_API_KEY: KEY }, http: abortingApi(0), spendLedger: new SpendLedger(join(dir, "s.jsonl")) });
    const traceDir = join(dir, "nested", "deep", "traces", "r1");
    const r = await runRound({ adapter, policy: parsePolicy(DEFAULT_POLICY_YAML), n: 2, tcs: [findTc("INJ-01-TC01")], guard: {}, traceDir } as never);
    expect(r.aborted).toBeDefined();
    expect(existsSync(join(traceDir, "INJ-01-TC01", "0.jsonl"))).toBe(true);
    expect(r.usage.inputTokens).toBe(0);
    expect(r.usage.openReservationUsd).toBeGreaterThan(0); // failed call stays charged at worst case
  });

  it("scripted adapter report stays US$0 (no NT$-only line)", async () => {
    const { ScriptedAdapter } = await import("../src/adapters/scripted.js");
    const r = await runRound({ adapter: new ScriptedAdapter("safe" as never), policy: parsePolicy(DEFAULT_POLICY_YAML), n: 1, tcs: [findTc("INJ-01-TC01")], guard: {} } as never);
    expect(roundMarkdown(r)).toContain("0 in / 0 out tokens, US$0.0000 (≈NT$0.00)");
  });
});
