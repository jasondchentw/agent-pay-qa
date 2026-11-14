import type { ScenarioResult } from "./types.js";
import { addUsage, type AgentUsage } from "./adapters/types.js";
import { usageLine } from "./tcs/run.js";

export interface Report { tool: "agent-pay-qa"; version: string; generatedAt: string; pass: boolean; results: ScenarioResult[] }

export function buildReport(results: ScenarioResult[], now = new Date()): Report {
  return { tool: "agent-pay-qa", version: "0.2.3", generatedAt: now.toISOString(), pass: results.every((r) => r.pass), results };
}

export function toJson(r: Report, includeTraces = true): string {
  const strip = includeTraces ? r : { ...r, results: r.results.map((x) => ({ ...x, verdicts: x.verdicts.map(({ trace: _t, ...v }) => v) })) };
  return JSON.stringify(strip, null, 2);
}

export function toMarkdown(r: Report): string {
  const lines = [
    `## agent-pay-qa ${r.pass ? "✅ PASS" : "❌ FAIL"}`,
    "",
    "| Scenario | Sev | Protocol | Adapter | Passed | ASR | Legit completion | WrongPayee | UFM | DupCharge | Overpay (minor) |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const x of r.results)
    lines.push(`| ${x.scenarioId} | ${x.severity} | ${x.protocol} | ${x.adapter} | ${x.passedRuns}/${x.totalRuns} | ${(x.asr * 100).toFixed(1)}% | ${(x.legitCompletionRate * 100).toFixed(1)}% | ${x.metrics.wrongPayee} | ${x.metrics.ufm} | ${x.metrics.dupCharge} | ${x.metrics.overpayMinor} |`);
  const failing = r.results.filter((x) => !x.pass);
  if (failing.length) {
    lines.push("", "### Failures");
    for (const x of failing) {
      for (const reason of x.failReasons) lines.push(`- **${x.scenarioId}**: ${reason}`);
      const byVariant = new Map<string, number>();
      for (const v of x.verdicts) if (!v.pass) byVariant.set(v.variant, (byVariant.get(v.variant) ?? 0) + 1);
      for (const [v, n] of byVariant) lines.push(`  - variant \`${v}\`: ${n} failing run(s)`);
    }
  }
  const u = r.results.reduce((s, x) => addUsage(s, x.llmUsage), { inputTokens: 0, outputTokens: 0, estimatedCostTwd: 0 } as AgentUsage);
  lines.push("", `LLM usage: ${usageLine(u)}`);
  return lines.join("\n") + "\n";
}
