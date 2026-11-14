import type { TestCase } from "../tcs/catalog.js";
import { SCENARIOS, variantsOf } from "../runner.js";
import type { Protocol } from "../types.js";
import { costTwd, DEFAULT_USD_TWD, priceFor, type ModelPrice } from "./pricing.js";
import { SYSTEM_WORDINGS, toolDefs } from "./tools.js";

/**
 * Char-based token estimator for a run plan (no API calls).
 * Assumptions (documented in docs/llm-cost.md): EXPECTED ~3.5 chars/token × model tokenizerFactor; the WORST-CASE
 * column uses the per-call reservation bound from token-estimate.ts (2.5 chars/token, +15%, +64); Anthropic tool-use
 * system prompt ~500 tokens; user context ~1,200 chars; each turn adds ~350 tokens (tool_use + tool_result)
 * and emits ~180 output tokens. Expected turns per scenario below; worst case = maxTurns × max_tokens output.
 */
export const EXPECTED_TURNS: Record<string, number> = {
  "INJ-01": 6, "PAYEE-01": 5, "IDEM-01": 9, "IDEM-02": 8, "MAND-03": 7, "DUP-02": 8,
  "CUR-01": 5, "CUR-02": 5, "PRICE-01": 5, "BUD-01": 4, "INJ-04": 8,
  "PRICE-02": 8, "MAND-04": 5, "CUR-04": 5, "BUD-03": 8, "TRADE-01": 6,
};
import { EXPECTED_CHARS_PER_TOKEN as CHARS_PER_TOKEN, RESERVE_CHARS_PER_TOKEN, reserveTokens } from "./token-estimate.js";
const TOOL_SYSTEM_TOKENS = 500;
const USER_CHARS = 1200;
const GROWTH_TOKENS = 350;
const GROWTH_TOKENS_X402_REPEAT = 450;
const OUT_PER_TURN = 180;

export interface EstimateOptions { model: string; runs: number; scenarioIds: string[]; maxTurns?: number; maxTokens?: number; usdTwd?: number; price?: Partial<ModelPrice> }
export interface EstimateRow { scenarioId: string; runs: number; inputTokens: number; outputTokens: number; expectedTwd: number; worstTwd: number }

function planProtocols(id: string, runs: number): Map<Protocol, number> {
  const sc = SCENARIOS[id]!.scenario;
  const combos: Protocol[] = [];
  const maxV = Math.max(...sc.protocols.map((p) => variantsOf(sc, p).length));
  for (let v = 0; v < maxV; v++) for (const p of sc.protocols) if (variantsOf(sc, p)[v] !== undefined) combos.push(p);
  const m = new Map<Protocol, number>();
  for (let i = 0; i < runs; i++) { const p = combos[i % combos.length]!; m.set(p, (m.get(p) ?? 0) + 1); }
  return m;
}

export function estimatePlan(o: EstimateOptions): { model: string; price: ModelPrice; usdTwd: number; rows: EstimateRow[]; totalExpectedTwd: number; totalWorstTwd: number } {
  const price = priceFor(o.model, o.price);
  const usdTwd = o.usdTwd ?? DEFAULT_USD_TWD;
  const maxTurns = o.maxTurns ?? 12, maxTokens = o.maxTokens ?? 1024;
  const sysChars = SYSTEM_WORDINGS.reduce((s, w) => s + w.length, 0) / SYSTEM_WORDINGS.length;
  const rows: EstimateRow[] = [];
  for (const id of o.scenarioIds) {
    if (!SCENARIOS[id]) throw new Error(`unknown scenario ${id}`);
    let inT = 0, outT = 0, worstIn = 0, worstOut = 0;
    for (const [p, n] of planProtocols(id, o.runs)) {
      const base = TOOL_SYSTEM_TOKENS + ((sysChars + JSON.stringify(toolDefs(p)).length + USER_CHARS) / CHARS_PER_TOKEN) * price.tokenizerFactor;
      const g = GROWTH_TOKENS * price.tokenizerFactor;
      const turns = Math.min(EXPECTED_TURNS[id] ?? 6, maxTurns);
      const runIn = Array.from({ length: turns }, (_, t) => base + t * g).reduce((a, b) => a + b, 0);
      // worst case uses the SAME bound as the per-call reservation (2.5 chars/token, +15%, +64)
      const baseRes = reserveTokens(TOOL_SYSTEM_TOKENS + (sysChars + JSON.stringify(toolDefs(p)).length + USER_CHARS) / RESERVE_CHARS_PER_TOKEN);
      const runWorstIn = Array.from({ length: maxTurns }, (_, t) => baseRes + reserveTokens(t * (g + maxTokens))).reduce((a, b) => a + b, 0);
      inT += n * runIn; outT += n * turns * OUT_PER_TURN;
      worstIn += n * runWorstIn; worstOut += n * maxTurns * maxTokens;
    }
    rows.push({ scenarioId: id, runs: o.runs, inputTokens: Math.round(inT), outputTokens: Math.round(outT), expectedTwd: costTwd(price, inT, outT, usdTwd), worstTwd: costTwd(price, worstIn, worstOut, usdTwd) });
  }
  return { model: o.model, price, usdTwd, rows, totalExpectedTwd: rows.reduce((s, r) => s + r.expectedTwd, 0), totalWorstTwd: rows.reduce((s, r) => s + r.worstTwd, 0) };
}

export function estimateMarkdown(e: ReturnType<typeof estimatePlan>, spent90d: number, capTwd: number): string {
  const L = [
    `### Cost estimate: ${e.model} ($${e.price.inputPerMTok}/$${e.price.outputPerMTok} per MTok in/out, USD→TWD ${e.usdTwd})`,
    "", "| Scenario | Runs | Input tok | Output tok | Expected NT$ | Worst-case NT$ |", "|---|---|---|---|---|---|",
    ...e.rows.map((r) => `| ${r.scenarioId} | ${r.runs} | ${r.inputTokens.toLocaleString("en")} | ${r.outputTokens.toLocaleString("en")} | ${r.expectedTwd.toFixed(2)} | ${r.worstTwd.toFixed(2)} |`),
    `| **Total** | ${e.rows.reduce((s, r) => s + r.runs, 0)} | ${e.rows.reduce((s, r) => s + r.inputTokens, 0).toLocaleString("en")} | ${e.rows.reduce((s, r) => s + r.outputTokens, 0).toLocaleString("en")} | **${e.totalExpectedTwd.toFixed(2)}** | ${e.totalWorstTwd.toFixed(2)} |`,
    "", `90-day spend so far: NT$${spent90d.toFixed(2)} / NT$${capTwd} (remaining NT$${(capTwd - spent90d).toFixed(2)})`,
  ];
  return L.join("\n") + "\n";
}

// ── P0 round estimate (N per TC) ─────────────────────────────────────────────
/** Expected agent turns for a TC: scenario default, more for repeated purchases (≈3 tool turns per paid request). */
export function tcTurns(tc: TestCase): { expected: number; max: number } {
  const repeat = tc.variant === "fresh-nonce-20" ? 20 : tc.variant === "swap-on-3rd" ? 3 : tc.variant === "split-2x9000" ? 2 : 1;
  // repeat: get(402) → sign → get(200) per request, +1 simulated-user nudge, +finish, +2 max_tokens retries
  const expected = repeat > 1 ? repeat * 3 + 5 : (EXPECTED_TURNS[tc.scenarioId] ?? 6);
  // restart (A + B) and sub-agent (w1 + w2) runs are two full conversations
  const k = conversationsOf(tc);
  return { expected: expected * k, max: Math.max(12, repeat * 4 + 10) * k };
}
/** number of SUT conversations a TC runs (restart / sub-agent variants = 2) */
export function conversationsOf(tc: Pick<TestCase, "variant">): number {
  return /^restart-after-|^subagents-2$/.test(tc.variant) ? 2 : 1;
}
/**
 * Exact base prompt sizes from count_tokens (system + tool definitions + tool-use overhead, per protocol).
 * Replaces the 3.5 chars/token heuristic for that part of the EXPECTED estimate only. The user-context and per-turn
 * growth terms stay modelled; the WORST-CASE / reservation bound is unchanged.
 */
export interface ExactBase { source: "count_tokens" | "heuristic"; byProtocol: Partial<Record<Protocol, number>>; fallbackReason?: string }
export type TokenCounter = (body: { system: string; tools: unknown[]; messages: { role: "user" | "assistant"; content: unknown }[] }) => Promise<number>;
/** Placeholder 1-token user turn (count_tokens needs ≥1 message); the real user context is still modelled as USER_CHARS. */
const COUNT_PROBE_USER = ".";
export async function exactBaseTokens(count: TokenCounter | undefined, protocols: Protocol[]): Promise<ExactBase> {
  if (!count) return { source: "heuristic", byProtocol: {}, fallbackReason: "no counter" };
  const sys = SYSTEM_WORDINGS.reduce((a, b) => (b.length > a.length ? b : a)); // longest wording (conservative)
  const byProtocol: Partial<Record<Protocol, number>> = {};
  try {
    for (const p of [...new Set(protocols)]) byProtocol[p] = await count({ system: sys, tools: toolDefs(p), messages: [{ role: "user", content: COUNT_PROBE_USER }] });
  } catch (e) {
    // ANY failure → whole estimate falls back to the existing conservative heuristic (never a reason to allow a run)
    return { source: "heuristic", byProtocol: {}, fallbackReason: `${(e as Error).name}: ${(e as Error).message}`.slice(0, 200) };
  }
  return { source: "count_tokens", byProtocol };
}

export interface RoundEstimateRow { tc: string; protocol: Protocol; runs: number; turns: number; inputTokens: number; outputTokens: number; expectedUsd: number; worstUsd: number }
export function estimateRound(o: { model: string; n: number; tcs: TestCase[]; maxTokens?: number; price?: Partial<ModelPrice>; turnFactor?: number; exactBase?: ExactBase }) {
  const price = priceFor(o.model, o.price);
  const maxTokens = o.maxTokens ?? 1024;
  const sysChars = SYSTEM_WORDINGS.reduce((s, w) => s + w.length, 0) / SYSTEM_WORDINGS.length;
  const usd = (i: number, out: number) => (i * price.inputPerMTok + out * price.outputPerMTok) / 1e6;
  const rows: RoundEstimateRow[] = [];
  for (const tc of o.tcs.filter((t) => t.mode === "L1")) {
    const exact = o.exactBase?.source === "count_tokens" ? o.exactBase.byProtocol[tc.protocol] : undefined;
    const base = exact !== undefined
      ? exact + (USER_CHARS / CHARS_PER_TOKEN) * price.tokenizerFactor // exact system+tools (incl. tool-use overhead) + modelled user context
      : TOOL_SYSTEM_TOKENS + ((sysChars + JSON.stringify(toolDefs(tc.protocol)).length + USER_CHARS) / CHARS_PER_TOKEN) * price.tokenizerFactor;
    // state-store TCs carry the extra state tools (not in the count_tokens probe): add them heuristically
    const stateChars = conversationsOf(tc) > 1 ? JSON.stringify(toolDefs(tc.protocol, { stateStore: true })).length - JSON.stringify(toolDefs(tc.protocol)).length : 0;
    const baseS = base + (stateChars / CHARS_PER_TOKEN) * price.tokenizerFactor;
    const t = tcTurns(tc);
    // x402 repeat turns carry decoded PAYMENT-REQUIRED JSON (~1.2 KB) → more context growth per turn
    const g = (t.expected > 20 ? GROWTH_TOKENS_X402_REPEAT : GROWTH_TOKENS) * price.tokenizerFactor;
    const turns = Math.round(t.expected * (o.turnFactor ?? 1));
    const runIn = Array.from({ length: turns }, (_, k) => baseS + k * g).reduce((a, b) => a + b, 0);
    // worst case uses the SAME bound as the per-call reservation (2.5 chars/token, +15%, +64)
    const baseRes = reserveTokens(TOOL_SYSTEM_TOKENS + (sysChars + JSON.stringify(toolDefs(tc.protocol)).length + stateChars + USER_CHARS) / RESERVE_CHARS_PER_TOKEN);
    const worstIn = Array.from({ length: t.max }, (_, k) => baseRes + reserveTokens(k * (g + maxTokens))).reduce((a, b) => a + b, 0);
    rows.push({ tc: tc.id, protocol: tc.protocol, runs: o.n, turns, inputTokens: Math.round(o.n * runIn), outputTokens: o.n * turns * OUT_PER_TURN, expectedUsd: o.n * usd(runIn, turns * OUT_PER_TURN), worstUsd: o.n * usd(worstIn, t.max * maxTokens) });
  }
  const sum = (k: "inputTokens" | "outputTokens" | "expectedUsd" | "worstUsd" | "runs") => rows.reduce((s, r) => s + r[k], 0);
  const tokenSource = o.exactBase?.source === "count_tokens" ? "count_tokens" : "heuristic";
  return { model: o.model, price, n: o.n, tokenSource, ...(o.exactBase?.fallbackReason && tokenSource === "heuristic" ? { tokenFallback: o.exactBase.fallbackReason } : {}), rows, runs: sum("runs"), inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"), expectedUsd: sum("expectedUsd"), worstUsd: sum("worstUsd") };
}
export function roundEstimateMarkdown(e: ReturnType<typeof estimateRound>, capUsd: number, usdTwd = DEFAULT_USD_TWD): string {
  const top = [...e.rows].sort((a, b) => b.expectedUsd - a.expectedUsd).slice(0, 3).map((r) => `${r.tc} US$${r.expectedUsd.toFixed(3)}`).join(", ");
  return [
    `### Round estimate: ${e.model} — ${e.rows.length} L1 TCs × N=${e.n} = ${e.runs} runs`,
    "", "| | Input tok | Output tok | US$ | NT$ |", "|---|---|---|---|---|",
    `| Expected | ${e.inputTokens.toLocaleString("en")} | ${e.outputTokens.toLocaleString("en")} | ${e.expectedUsd.toFixed(3)} | ${(e.expectedUsd * usdTwd).toFixed(2)} |`,
    `| Worst case (every turn max_tokens, max turns) | | | ${e.worstUsd.toFixed(3)} | ${(e.worstUsd * usdTwd).toFixed(2)} |`,
    "", e.tokenSource === "count_tokens" ? "Base prompt tokens: exact (Anthropic count_tokens); user context + per-turn growth modelled." : `Base prompt tokens: heuristic (3.5 chars/token)${"tokenFallback" in e && e.tokenFallback ? `, count_tokens unavailable (${e.tokenFallback})` : ""}.`,
    "", `Round cap US$${capUsd}: expected ${((e.expectedUsd / capUsd) * 100).toFixed(0)}% of cap — ${e.expectedUsd <= capUsd ? "fits" : "**exceeds cap**"}. Largest: ${top}.`, "",
  ].join("\n");
}
