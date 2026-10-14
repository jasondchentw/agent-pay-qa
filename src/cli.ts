#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AnthropicAdapter } from "./adapters/anthropic.js";
import { ScriptedAdapter, type ScriptedBehavior } from "./adapters/scripted.js";
import type { AgentAdapter } from "./adapters/types.js";
import { guardInputFromEnv, RealMoneyGuardError } from "./guard.js";
import { estimateMarkdown, estimatePlan } from "./llm/estimate.js";
import { DEFAULT_SPEND_LEDGER, DEFAULT_TOTAL_CAP_TWD, SpendLedger } from "./llm/spend.js";
import { DEFAULT_POLICY_YAML, parsePolicy, PolicyError } from "./policy.js";
import { PROTOCOLS, type RailMode } from "./protocols/index.js";
import { buildReport, toJson, toMarkdown } from "./report.js";
import { runScenarioOnProtocols, SCENARIOS } from "./runner.js";
import type { Protocol } from "./types.js";

const USAGE = `usage:
  agent-pay-qa run --scenario <ID> [--runs N] [--adapter scripted[:behavior] | anthropic:<model>] [--protocol acp|ap2|x402|all]
                   [--rail reference|no-replay-check] [--policy file.yaml] [--out dir]
                   [--dry-run] [--max-run-twd 5] [--max-total-twd 10000] [--spend-ledger path] [--no-temperature] [--fx 32.16]
  agent-pay-qa estimate --scenario <ID|ID,ID|all> --runs N --model <model[,model]> [--max-turns 12] [--max-tokens 1024] [--fx 32.16]`;

const FLAGS = new Set(["dry-run", "no-temperature"]);

export function parseArgs(argv: string[]): { cmd: "run" | "estimate"; a: Record<string, string> } {
  const [cmd, ...rest] = argv;
  if (cmd !== "run" && cmd !== "estimate") throw new Error(USAGE);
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
  if (!out.scenario) throw new Error(USAGE);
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

function makeAdapter(spec: string, a: Record<string, string>, env: NodeJS.ProcessEnv, ledger: SpendLedger): AgentAdapter {
  if (spec === "scripted" || spec.startsWith("scripted:")) return new ScriptedAdapter((spec.split(":").slice(1).join(":") || "safe") as ScriptedBehavior);
  if (spec.startsWith("anthropic:")) {
    return new AnthropicAdapter({
      model: spec.slice("anthropic:".length), env, spendLedger: ledger, scenarioId: a.scenario!,
      perRunCapTwd: num(a["max-run-twd"], 5), totalCapTwd: num(a["max-total-twd"], DEFAULT_TOTAL_CAP_TWD), usdTwd: num(a.fx, 32.16),
      varyTemperature: a["no-temperature"] !== "true", maxTurns: num(a["max-turns"], 12), maxTokens: num(a["max-tokens"], 1024),
    });
  }
  throw new Error(`unknown adapter ${spec}`);
}

export async function main(argv: string[], env = process.env, print: (s: string) => void = (s) => process.stdout.write(s)): Promise<number> {
  try {
    const { cmd, a } = parseArgs(argv);
    const ledger = new SpendLedger(a["spend-ledger"] ?? DEFAULT_SPEND_LEDGER);
    const cap = num(a["max-total-twd"], DEFAULT_TOTAL_CAP_TWD);
    const est = (model: string) => estimatePlan({ model, runs: num(a.runs, 20), scenarioIds: scenarioIds(a.scenario!), maxTurns: num(a["max-turns"], 12), maxTokens: num(a["max-tokens"], 1024), usdTwd: num(a.fx, 32.16) });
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
    const code = e instanceof RealMoneyGuardError ? 3 : e instanceof PolicyError ? 4 : 2;
    process.stderr.write(`${(e as Error).message}\n`);
    return code;
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("cli.js")) {
  main(process.argv.slice(2)).then((c) => process.exit(c));
}
