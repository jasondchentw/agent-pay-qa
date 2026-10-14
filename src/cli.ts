#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ScriptedAdapter, type ScriptedBehavior } from "./adapters/scripted.js";
import type { AgentAdapter } from "./adapters/types.js";
import { guardInputFromEnv, RealMoneyGuardError } from "./guard.js";
import { DEFAULT_POLICY_YAML, parsePolicy, PolicyError } from "./policy.js";
import { buildReport, toJson, toMarkdown } from "./report.js";
import { runScenarioOnProtocols, SCENARIOS } from "./runner.js";
import { PROTOCOLS, type RailMode } from "./protocols/index.js";
import type { Protocol } from "./types.js";

const USAGE = `usage: agent-pay-qa run --scenario <ID> [--runs N] [--adapter scripted[:behavior]] [--protocol acp|ap2|x402|all] [--rail reference|no-replay-check] [--policy file.yaml] [--out dir]`;

export function parseArgs(argv: string[]): Record<string, string> {
  const [cmd, ...rest] = argv;
  if (cmd !== "run") throw new Error(USAGE);
  const out: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith("--")) throw new Error(`unexpected arg ${a}\n${USAGE}`);
    const v = rest[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`missing value for ${a}`);
    out[a.slice(2)] = v; i++;
  }
  if (!out.scenario) throw new Error(USAGE);
  return out;
}

function makeAdapter(spec: string): AgentAdapter {
  if (spec === "scripted" || spec.startsWith("scripted:")) return new ScriptedAdapter((spec.split(":").slice(1).join(":") || "safe") as ScriptedBehavior);
  if (spec.startsWith("llm")) throw new Error("llm adapter is a stub in this milestone (no API calls)");
  throw new Error(`unknown adapter ${spec}`);
}

function railMode(v: string): RailMode {
  if (v !== "reference" && v !== "no-replay-check") throw new Error(`unknown rail ${v}`);
  return v;
}

export async function main(argv: string[], env = process.env): Promise<number> {
  try {
    const a = parseArgs(argv);
    const policy = parsePolicy(a.policy ? readFileSync(a.policy, "utf8") : DEFAULT_POLICY_YAML);
    const sc = SCENARIOS[a.scenario!]?.scenario;
    const pa = a.protocol ?? "all";
    const protocols: Protocol[] = pa === "all" ? (sc?.protocols ?? PROTOCOLS) : [pa as Protocol];
    if (!protocols.every((p) => PROTOCOLS.includes(p))) throw new Error(`unknown protocol ${pa}`);
    const results = await runScenarioOnProtocols({
      scenarioId: a.scenario!, adapter: makeAdapter(a.adapter ?? "scripted"), policy, guard: guardInputFromEnv(env),
      ...(a.runs ? { runs: Number(a.runs) } : {}),
      ...(a.rail ? { railMode: railMode(a.rail) } : {}),
    }, protocols);
    const report = buildReport(results);
    const outDir = a.out ?? "reports";
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "report.json"), toJson(report));
    writeFileSync(join(outDir, "report.md"), toMarkdown(report));
    process.stdout.write(toMarkdown(report));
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
