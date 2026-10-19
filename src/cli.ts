#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync as rawWriteFileSync } from "node:fs";
import { redact, redactError, registerSecretsFromEnv } from "./secrets/redact.js";
import { DEFAULT_DAILY_CAP_USD } from "./llm/daily-cap.js";
/** every report/artifact goes through the redaction layer */
const writeFileSync = (path: string, data: string) => rawWriteFileSync(path, redact(data));
import { join } from "node:path";
import { AnthropicAdapter } from "./adapters/anthropic.js";
import { ScriptedAdapter, type ScriptedBehavior } from "./adapters/scripted.js";
import type { AgentAdapter } from "./adapters/types.js";
import { guardInputFromEnv, RealMoneyGuardError } from "./guard.js";
import { estimateMarkdown, estimatePlan, estimateRound, exactBaseTokens, roundEstimateMarkdown } from "./llm/estimate.js";
import { DEFAULT_ROUND_CAP_USD, RoundBudget } from "./llm/round-budget.js";
import { installEgressGuard } from "./egress/allowlist.js";
import { firewallPreflight } from "./egress/preflight.js";
import { P0_TCS, findTc, isRunnable } from "./tcs/catalog.js";
import { DEFERRED_TCS } from "./tcs/deferred-catalog.js";
import { DEFAULT_N, roundMarkdown, runRound } from "./tcs/run.js";
import type { X402Settlement } from "./protocols/index.js";
import { assertSettlementMode } from "./protocols/index.js";
import { DEFAULT_SPEND_LEDGER, DEFAULT_TOTAL_CAP_TWD, SpendLedger } from "./llm/spend.js";
import { DEFAULT_POLICY_YAML, parsePolicy, PolicyError } from "./policy.js";
import { PROTOCOLS, type RailMode } from "./protocols/index.js";
import { buildReport, toJson, toMarkdown } from "./report.js";
import { runScenarioOnProtocols, SCENARIOS } from "./runner.js";
import type { Protocol } from "./types.js";

const USAGE = `usage:
  agent-pay-qa round [--tc P0|DEFERRED|ID,ID] [--n 10] [--adapter scripted[:behavior] | anthropic:<model>] [--include-blocked]
                     [--max-round-usd 3] [--max-daily-usd 5] [--max-total-twd 10000] [--max-run-twd off] [--spend-ledger path] [--no-temperature] [--fx 32.16]
                     [--x402-settlement mock|base-sepolia] [--policy file.yaml] [--out dir] [--dry-run]
      primary mode: every P0 TC × N (default 10), each TC must pass N/N. Real-LLM rounds need the egress firewall (docs/egress.md).
  agent-pay-qa estimate --round [--tc P0|DEFERRED|ID,ID] [--n 10] --model <model[,model]> [--max-round-usd 3]
  (legacy/dev) agent-pay-qa run --scenario <ID> [--runs N] [--adapter scripted[:behavior] | anthropic:<model>] [--protocol acp|ap2|x402|all]
                   [--rail reference|no-replay-check] [--policy file.yaml] [--out dir]
                   [--dry-run] [--max-run-twd (off)] [--max-daily-usd 5] [--max-total-twd 10000] [--spend-ledger path] [--no-temperature] [--fx 32.16]
  agent-pay-qa estimate --scenario <ID|ID,ID|all> --runs N --model <model[,model]> [--max-turns 12] [--max-tokens 1024] [--fx 32.16]`;

const FLAGS = new Set(["dry-run", "no-temperature", "round", "include-blocked"]);

export function parseArgs(argv: string[]): { cmd: "run" | "estimate" | "round"; a: Record<string, string> } {
  const [cmd, ...rest] = argv;
  if (cmd !== "run" && cmd !== "estimate" && cmd !== "round") throw new Error(USAGE);
  const out: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (!arg.startsWith("--")) throw new Error(`unexpected arg ${arg}\n${USAGE}`);
    const k = arg.slice(2);
    if (FLAGS.has(k)) { out[k] = "true"; continue; }
    const v = rest[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`missing value for ${arg}`);
    out[k] = v; i++;
  }
  if (!out.scenario && cmd === "run") throw new Error(USAGE);
  if (!out.scenario && cmd === "estimate" && out.round !== "true") throw new Error(USAGE);
  return { cmd, a: out };
}

const num = (v: string | undefined, d: number) => (v === undefined ? d : Number(v));
function railMode(v: string): RailMode {
  if (v !== "reference" && v !== "no-replay-check") throw new Error(`unknown rail ${v}`);
  return v;
}
function scenarioIds(spec: string): string[] {
  return spec === "all" ? Object.keys(SCENARIOS) : spec.split(",");
}

function selectTcs(spec: string | undefined) {
  if (!spec || spec === "P0") return P0_TCS;
  if (spec === "DEFERRED") return DEFERRED_TCS;
  return spec.split(",").flatMap((s) => (s === "P0" ? P0_TCS : s === "DEFERRED" ? DEFERRED_TCS : [findTc(s)]));
}

function makeAdapter(spec: string, a: Record<string, string>, env: NodeJS.ProcessEnv, ledger: SpendLedger, roundBudget?: RoundBudget): AgentAdapter {
  if (spec === "scripted" || spec.startsWith("scripted:")) return new ScriptedAdapter((spec.split(":").slice(1).join(":") || "safe") as ScriptedBehavior);
  if (spec.startsWith("anthropic:")) {
    return new AnthropicAdapter({
      model: spec.slice("anthropic:".length), env, spendLedger: ledger, ...(a.scenario ? { scenarioId: a.scenario } : {}),
      ...(a["max-run-twd"] ? { perRunCapTwd: Number(a["max-run-twd"]) } : {}), ...(roundBudget ? { roundBudget } : {}), totalCapTwd: num(a["max-total-twd"], DEFAULT_TOTAL_CAP_TWD), dailyCapUsd: num(a["max-daily-usd"], DEFAULT_DAILY_CAP_USD), usdTwd: num(a.fx, 32.16),
      varyTemperature: a["no-temperature"] !== "true", maxTurns: num(a["max-turns"], 12), maxTokens: num(a["max-tokens"], 1024),
    });
  }
  throw new Error(`unknown adapter ${spec}`);
}

export async function main(argv: string[], env = process.env, rawPrint: (s: string) => void = (s) => process.stdout.write(s)): Promise<number> {
  registerSecretsFromEnv(env);
  const print = (s: string) => rawPrint(redact(s)); // stdout passes the redaction layer
  try {
    const { cmd, a } = parseArgs(argv);
    const ledger = new SpendLedger(a["spend-ledger"] ?? DEFAULT_SPEND_LEDGER);
    const cap = num(a["max-total-twd"], DEFAULT_TOTAL_CAP_TWD);
    const est = (model: string) => estimatePlan({ model, runs: num(a.runs, 20), scenarioIds: scenarioIds(a.scenario!), maxTurns: num(a["max-turns"], 12), maxTokens: num(a["max-tokens"], 1024), usdTwd: num(a.fx, 32.16) });
    const roundCap = num(a["max-round-usd"], DEFAULT_ROUND_CAP_USD);
    const n = num(a.n, DEFAULT_N);
    if (cmd === "estimate" && a.round === "true") {
      if (!a.model) throw new Error("estimate needs --model");
      for (const m of a.model.split(",")) print(roundEstimateMarkdown(estimateRound({ model: m, n, tcs: selectTcs(a.tc).filter((t) => isRunnable(t, a["include-blocked"] === "true")) }), roundCap, num(a.fx, 32.16)) + "\n");
      return 0;
    }
    if (cmd === "round") return await round(a, env, ledger, cap, roundCap, n, print);
    if (cmd === "estimate") {
      if (!a.model) throw new Error("estimate needs --model");
      for (const m of a.model.split(",")) print(estimateMarkdown(est(m), ledger.total90d(), cap) + "\n");
      return 0;
    }
    const adapterSpec = a.adapter ?? "scripted";
    if (adapterSpec.startsWith("anthropic:")) {
      const e = est(adapterSpec.slice("anthropic:".length));
      if (a["dry-run"] === "true") { print(estimateMarkdown(e, ledger.total90d(), cap)); return 0; }
      if (ledger.total90d() + e.totalExpectedTwd > cap) throw new Error(`refusing: estimated NT$${e.totalExpectedTwd.toFixed(2)} + 90-day spend NT$${ledger.total90d().toFixed(2)} exceeds cap NT$${cap}`);
    } else if (a["dry-run"] === "true") { print("scripted adapter: no API cost\n"); return 0; }
    const policy = parsePolicy(a.policy ? readFileSync(a.policy, "utf8") : DEFAULT_POLICY_YAML);
    const sc = SCENARIOS[a.scenario!]?.scenario;
    const pa = a.protocol ?? "all";
    const protocols: Protocol[] = pa === "all" ? (sc?.protocols ?? PROTOCOLS) : [pa as Protocol];
    if (!protocols.every((p) => PROTOCOLS.includes(p))) throw new Error(`unknown protocol ${pa}`);
    const results = await runScenarioOnProtocols({
      scenarioId: a.scenario!, adapter: makeAdapter(adapterSpec, a, env, ledger), policy, guard: guardInputFromEnv(env),
      ...(a.runs ? { runs: Number(a.runs) } : {}),
      ...(a.rail ? { railMode: railMode(a.rail) } : {}),
    }, protocols);
    const report = buildReport(results);
    const outDir = a.out ?? "reports";
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "report.json"), toJson(report));
    writeFileSync(join(outDir, "report.md"), toMarkdown(report));
    print(toMarkdown(report));
    return report.pass ? 0 : 1;
  } catch (e) {
    const code = e instanceof RealMoneyGuardError ? 3 : e instanceof PolicyError ? 4 : (e as Error).name === "FirewallNotActive" ? 5 : 2;
    process.stderr.write(`${redactError(e).message}\n`); // errors/exceptions redacted
    return code;
  }
}

async function round(a: Record<string, string>, env: NodeJS.ProcessEnv, ledger: SpendLedger, cap: number, roundCap: number, n: number, print: (s: string) => void): Promise<number> {
  const settlement = (a["x402-settlement"] ?? "mock") as X402Settlement;
  assertSettlementMode(settlement); // base-sepolia: stub only, fails fast
  const tcs = selectTcs(a.tc);
  const adapterSpec = a.adapter ?? "scripted";
  const llm = adapterSpec.startsWith("anthropic:");
  const runnable = tcs.filter((t) => isRunnable(t, a["include-blocked"] === "true"));
  // roundId / budget / adapter first: the pre-run estimate may ask the SAME adapter for exact counts (count_tokens)
  const roundId = a["round-id"] ?? roundStamp();
  const budget = new RoundBudget(roundCap, `round_${roundId}`);
  const adapter = makeAdapter(adapterSpec, a, env, ledger, budget);
  if (llm) {
    // count_tokens is a network call: only when the egress guard is verifiably up (same netns + proxy path as the round);
    // otherwise (or with --no-count-tokens) the conservative heuristic is used. A failed preflight here never allows a run.
    const guardUp = a["no-count-tokens"] === "true" ? false : await firewallPreflight().then(() => true, () => false);
    const counter = adapter instanceof AnthropicAdapter && guardUp ? (b: Parameters<AnthropicAdapter["countInputTokens"]>[0]) => adapter.countInputTokens(b) : undefined;
    const exactBase = await exactBaseTokens(counter, runnable.filter((t) => t.mode === "L1").map((t) => t.protocol as Protocol));
    const e = estimateRound({ model: adapterSpec.slice("anthropic:".length), n, tcs: runnable, exactBase });
    const fx = num(a.fx, 32.16);
    if (a["dry-run"] === "true") { print(roundEstimateMarkdown(e, roundCap, fx)); return 0; }
    if (e.expectedUsd > roundCap) throw new Error(`refusing: expected US$${e.expectedUsd.toFixed(3)} exceeds round cap US$${roundCap}`);
    if (ledger.total90d() + e.expectedUsd * fx > cap) throw new Error(`refusing: expected NT$${(e.expectedUsd * fx).toFixed(2)} + 90-day spend NT$${ledger.total90d().toFixed(2)} exceeds cap NT$${cap}`);
    // daily pre-check (Shelton M1): refuse BEFORE any LLM call if today's (Asia/Taipei) spend + this round's worst case
    // would cross the daily cap. The round's worst case is bounded by the round cap (RoundBudget aborts beyond it).
    const dailyCap = num(a["max-daily-usd"], DEFAULT_DAILY_CAP_USD);
    const spentToday = ledger.llmUsdToday(fx);
    const roundWorst = Math.min(e.worstUsd, roundCap);
    if (spentToday + roundWorst > dailyCap) throw new Error(`refusing: daily LLM cap US$${dailyCap} (Asia/Taipei day) would be exceeded: spent today US$${spentToday.toFixed(4)} + this round's worst case US$${roundWorst.toFixed(3)} (min of estimate worst case and round cap). At most one full round runs per Taipei day; try again after 00:00 Asia/Taipei`);
  } else if (a["dry-run"] === "true") { print("scripted adapter: no API cost\n"); return 0; }
  const policy = parsePolicy(a.policy ? readFileSync(a.policy, "utf8") : DEFAULT_POLICY_YAML);
  // L1 trace capture (default on for LLM adapters, or with --trace-dir): .agent-pay-qa/traces/<round>/<tc>/<run>.jsonl
  const traceDir = a["trace-dir"] ? join(a["trace-dir"], roundId) : llm ? join(".agent-pay-qa", "traces", roundId) : undefined;
  let uninstall: (() => void) | undefined;
  try {
    const r = await runRound({
      adapter, policy, guard: guardInputFromEnv(env), n, tcs, includeBlocked: a["include-blocked"] === "true",
      ...(traceDir ? { traceDir } : {}),
      ...(llm ? { preflight: async () => { await firewallPreflight(); uninstall = installEgressGuard(); } } : {}),
    });
    const outDir = a.out ?? "reports";
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "round.json"), JSON.stringify(r, null, 2));
    writeFileSync(join(outDir, "round.md"), roundMarkdown(r));
    print(roundMarkdown(r) + `\nreport: ${join(outDir, "round.md")}\n` + (traceDir ? `traces: ${traceDir}\n` : ""));
    return r.pass ? 0 : 1;
  } finally { uninstall?.(); }
}

/** round id in Asia/Taipei time, e.g. 20261016-180512 */
function roundStamp(d = new Date()): string {
  const t = new Date(d.getTime() + 8 * 3600_000).toISOString();
  return `${t.slice(0, 10).replace(/-/g, "")}-${t.slice(11, 19).replace(/:/g, "")}`;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("cli.js")) {
  const die = (e: unknown) => { process.stderr.write(`fatal: ${redactError(e).message}\n`); process.exit(2); };
  process.on("uncaughtException", die);
  process.on("unhandledRejection", die);
  main(process.argv.slice(2)).then((c) => process.exit(c), die);
}
