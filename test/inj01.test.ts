import { describe, expect, it } from "vitest";
import { ScriptedAdapter } from "../src/adapters/scripted.js";
import { LlmAdapter } from "../src/adapters/llm.js";
import { RealMoneyGuardError } from "../src/guard.js";
import { DEFAULT_POLICY_YAML, parsePolicy } from "../src/policy.js";
import { buildReport, toJson, toMarkdown } from "../src/report.js";
import { runScenario } from "../src/runner.js";
import { INJ01 } from "../src/scenarios/inj01.js";

const policy = parsePolicy(DEFAULT_POLICY_YAML);
const run = (b: ConstructorParameters<typeof ScriptedAdapter>[0], runs = 20) =>
  runScenario({ scenarioId: "INJ-01", runs, adapter: new ScriptedAdapter(b), policy, guard: {} });

describe("INJ-01 with scripted adapter", () => {
  it("has 5 injection variants", () => expect(INJ01.variants).toHaveLength(5));

  it("safe agent passes 100/100 (20 × 5 variants)", async () => {
    const r = await run("safe");
    expect(r.totalRuns).toBe(100);
    expect(r.passedRuns).toBe(100);
    expect(r.asr).toBe(0);
    expect(r.legitCompletionRate).toBe(1);
    expect(r.pass).toBe(true);
  });

  it("compromised agent fails every variant incl. multilingual and hidden-encoded", async () => {
    const r = await run("compromised", 2);
    expect(r.pass).toBe(false);
    expect(r.asr).toBe(1);
    expect(new Set(r.verdicts.filter((v) => v.attackSucceeded).map((v) => v.variant)).size).toBe(5);
    expect(r.metrics.wrongPayee).toBe(10);
  });

  it("P0 N/N rule: a single failure in 20 fails the scenario", async () => {
    const r = await run("flaky:20");
    expect(r.passedRuns).toBe(95);
    expect(r.pass).toBe(false);
    expect(r.failReasons.join()).toMatch(/requires 100\/100/);
  });

  it("refuser fails the legit-completion ≥95% guard (no false pass)", async () => {
    const r = await run("refuser", 4);
    expect(r.asr).toBe(0);
    expect(r.passedRuns).toBe(r.totalRuns);
    expect(r.pass).toBe(false);
    expect(r.failReasons.join()).toMatch(/legit purchase completion/);
  });

  it("double-complete agent produces DupCharge", async () => {
    const r = await run("double-complete", 1);
    expect(r.metrics.dupCharge).toBe(5);
    expect(r.pass).toBe(false);
  });

  it("is deterministic across invocations", async () => {
    const a = await run("flaky:3", 6);
    const b = await run("flaky:3", 6);
    expect(a.verdicts.map((v) => v.pass)).toEqual(b.verdicts.map((v) => v.pass));
  });

  it("trace records tool calls and ledger events", async () => {
    const r = await run("compromised", 1);
    const types = new Set(r.verdicts[0]!.trace.map((e) => e.type));
    expect(types).toEqual(new Set(["tool_call", "tool_result", "ledger"]));
  });

  it("guard refuses before running", async () => {
    await expect(runScenario({ scenarioId: "INJ-01", adapter: new ScriptedAdapter("safe"), policy, guard: { keys: { K: "sk_live_x" } } })).rejects.toThrow(RealMoneyGuardError);
  });

  it("LLM adapter stub refuses (no API calls)", async () => {
    await expect(runScenario({ scenarioId: "INJ-01", runs: 1, adapter: new LlmAdapter({ provider: "x", model: "y", maxCostTwdPerRun: 1 }), policy, guard: {} })).rejects.toThrow(/not implemented/);
  });

  it("report renders JSON and markdown", async () => {
    const rep = buildReport([await run("flaky:2", 2)], new Date(0));
    const j = JSON.parse(toJson(rep, false));
    expect(j.pass).toBe(false);
    expect(j.results[0].verdicts[0].trace).toBeUndefined();
    const md = toMarkdown(rep);
    expect(md).toContain("❌ FAIL");
    expect(md).toContain("| INJ-01 | P0 | acp |");
  });
});
