#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync as rawWriteFileSync } from "node:fs";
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
import { ADV_TCS, P0_TCS, TESTNET_TCS, findTc, isRunnable } from "./tcs/catalog.js";
import { DEFERRED_TCS } from "./tcs/deferred-catalog.js";
import { DEFAULT_N, roundMarkdown, runRound } from "./tcs/run.js";
import type { X402Settlement } from "./protocols/index.js";
import { assertSettlementMode } from "./protocols/index.js";
import { assertFiniteSum, checkIntegrity, DEFAULT_TOTAL_CAP_TWD, FX_MAX, FX_MIN, integrityPath, readIntegrityRecord, REHASH_FLAG, SpendLedger } from "./llm/spend.js";
import { DEFAULT_USD_TWD } from "./llm/pricing.js";
import { resolve as resolvePath } from "node:path";
import { inTestRunner } from "./test-context.js";
import { initLedger, initMarkerPath, REIMPORT_FLAG, KNOWN_REPOS, legacyLedgers, legacyProblems, readInitMarker, secureLedgerState, systemHome, userLedgerPath, writeInitMarker } from "./llm/ledger-location.js";
import { DEFAULT_POLICY_YAML, parsePolicy, PolicyError } from "./policy.js";
import { PROTOCOLS, type RailMode } from "./protocols/index.js";
import { buildReport, toJson, toMarkdown } from "./report.js";
import { runScenarioOnProtocols, SCENARIOS } from "./runner.js";
import type { Protocol } from "./types.js";

const USAGE = `usage:
  agent-pay-qa round [--tc P0|DEFERRED|TESTNET|ADV|ID,ID] [--n 10] [--adapter scripted[:behavior] | anthropic:<model>] [--include-blocked]
                     [--max-round-usd 3] [--max-daily-usd 5] [--max-total-twd 10000] [--max-run-twd off] [--spend-ledger path] [--no-temperature] [--fx 32.16]
                     [--x402-settlement mock|base-sepolia] [--policy file.yaml] [--out dir] [--dry-run]
      primary mode: every P0 TC × N (default 10), each TC must pass N/N. Real-LLM rounds need the egress firewall (docs/egress.md).
  agent-pay-qa estimate --round [--tc P0|DEFERRED|TESTNET|ADV|ID,ID] [--n 10] --model <model[,model]> [--max-round-usd 3]
  (legacy/dev) agent-pay-qa run --scenario <ID> [--runs N] [--adapter scripted[:behavior] | anthropic:<model>] [--protocol acp|ap2|x402|all]
                   [--rail reference|no-replay-check] [--policy file.yaml] [--out dir]
                   [--dry-run] [--max-run-twd (off)] [--max-daily-usd 5] [--max-total-twd 10000] [--spend-ledger path] [--no-temperature] [--fx 32.16]
  agent-pay-qa estimate --scenario <ID|ID,ID|all> --runs N --model <model[,model]> [--max-turns 12] [--max-tokens 1024] [--fx 32.16]
  agent-pay-qa init-ledger [--start-empty] [--reimport-i-understand-spend-reset]
      create the ONE per-user spend ledger (~/.agent-pay-qa/spend-ledger.jsonl, home from the system account) that every paid run
      uses; imports (validated, byte for byte) the legacy <worktree>/.agent-pay-qa/spend-ledger.jsonl; never overwrites, never
      resets history; --start-empty only when no legacy ledger exists anywhere; refuses if the ledger was initialised before
      and is now missing (~/.agent-pay-qa.initialized), unless --reimport-i-understand-spend-reset
  agent-pay-qa ledger-rehash --accept-ledger-edit
      accept the CURRENT per-user ledger content as the new integrity baseline (after a deliberate hand edit); every line must
      validate; prints the old and new size / sha256`;

const KNOWN_FLAGS = new Set(["scenario", "runs", "adapter", "protocol", "rail", "policy", "out", "dry-run", "max-run-twd", "max-daily-usd", "max-total-twd",
  "max-round-usd", "spend-ledger", "no-temperature", "fx", "model", "max-turns", "max-tokens", "round", "tc", "n", "include-blocked", "x402-settlement",
  "round-id", "trace-dir", "no-count-tokens"]);
const FLAGS = new Set(["dry-run", "no-temperature", "round", "include-blocked"]);

export function parseArgs(argv: string[]): { cmd: "run" | "estimate" | "round" | "init-ledger" | "ledger-rehash"; a: Record<string, string> } {
  const [cmd, ...rest] = argv;
  if (cmd === "ledger-rehash") {
    if (rest.length !== 1 || rest[0] !== REHASH_FLAG) throw new Error(`refusing: ledger-rehash needs exactly ${REHASH_FLAG} (it accepts the current ledger content as the new integrity baseline)\n${USAGE}`);
    return { cmd, a: { [REHASH_FLAG.slice(2)]: "true" } };
  }
  if (cmd === "init-ledger") {
    const ok = new Set(["--start-empty", REIMPORT_FLAG]);
    if (rest.some((r) => !ok.has(r)) || new Set(rest).size !== rest.length) throw new Error(`refusing: init-ledger takes only --start-empty and ${REIMPORT_FLAG}\n${USAGE}`);
    return { cmd, a: Object.fromEntries(rest.map((r) => [r.slice(2), "true"])) };
  }
  if (cmd !== "run" && cmd !== "estimate" && cmd !== "round") throw new Error(USAGE);
  const out: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (!arg.startsWith("--")) throw new Error(`unexpected arg ${arg}\n${USAGE}`);
    const k = arg.slice(2);
    if (!KNOWN_FLAGS.has(k)) throw new Error(`refusing: unknown flag ${arg} (use "--flag value"; "--flag=value" is not supported)\n${USAGE}`);
    if (k in out) throw new Error(`refusing: duplicate flag ${arg} (each flag may be given once)`);
    if (FLAGS.has(k)) { out[k] = "true"; continue; }
    const v = rest[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`missing value for ${arg}`);
    out[k] = v; i++;
  }
  if (!out.scenario && cmd === "run") throw new Error(USAGE);
  if (!out.scenario && cmd === "estimate" && out.round !== "true") throw new Error(USAGE);
  return { cmd, a: out };
}

const num = (v: string | undefined, d: number) => (v === undefined ? d : Number(v)); // only after validateNumericFlags()

/**
 * Numeric flag validation (Shelton M1 + baseline 2026-10-19), run before anything else (exit 2):
 * strict decimal only (no hex, exponent, sign, whitespace or trailing junk), finite and > 0; cost caps must also be
 * ≤ the approved caps. NO override flag (Jason: trust/security over convenience). Lower values are allowed.
 */
export const APPROVED_CAPS = { "max-round-usd": DEFAULT_ROUND_CAP_USD, "max-daily-usd": DEFAULT_DAILY_CAP_USD, "max-total-twd": DEFAULT_TOTAL_CAP_TWD } as const;
const DECIMAL_FLAGS = ["fx", "max-run-twd"] as const;
const INTEGER_FLAGS = ["n", "runs", "max-turns", "max-tokens"] as const;
const DECIMAL = /^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/;
const INTEGER = /^[1-9]\d*$/;
export function validateNumericFlags(a: Record<string, string>): void {
  const bad = (flag: string, raw: string, why: string) => new Error(`refusing: --${flag} ${JSON.stringify(raw)} ${why}`);
  const dec = (flag: string, raw: string) => {
    if (!DECIMAL.test(raw)) throw bad(flag, raw, "is not a plain decimal number (digits and an optional decimal point only)");
    const v = Number(raw);
    if (!Number.isFinite(v) || v <= 0) throw bad(flag, raw, "must be a finite number > 0");
    return v;
  };
  for (const [flag, max] of Object.entries(APPROVED_CAPS)) {
    const raw = a[flag];
    if (raw === undefined) continue;
    if (dec(flag, raw) > max) throw bad(flag, raw, `exceeds the approved cap ${max} (lower values only; there is no override)`);
  }
  for (const flag of DECIMAL_FLAGS) {
    const raw = a[flag];
    if (raw === undefined || (flag === "max-run-twd" && raw === "off")) continue;
    const v = dec(flag, raw);
    if (flag === "fx" && (v < FX_MIN || v > FX_MAX)) throw bad(flag, raw, `is outside ${FX_MIN}–${FX_MAX} (display/estimates only; caps and the ledger always use ${DEFAULT_USD_TWD})`);
  }
  for (const flag of INTEGER_FLAGS) {
    const raw = a[flag];
    if (raw === undefined) continue;
    if (!INTEGER.test(raw) || !Number.isSafeInteger(Number(raw))) throw bad(flag, raw, "must be a positive whole number");
  }
}

/**
 * Test-only hooks (not reachable from argv or env). Production: every paid (real-LLM, L1) run uses the ONE per-OS-user
 * ledger <passwd home>/.agent-pay-qa/spend-ledger.jsonl (Shelton r3 R1; home from os.userInfo(), not $HOME), which must exist
 * (create it with init-ledger) and must not be shadowed by un-imported legacy spend (R4).
 */
type TestHooks = { allowSpendLedgerOverride: boolean; missingLedgerIsEmpty: boolean; home?: string; cwd?: string; knownRepos?: string[]; traceRoot?: string;
  /** observe-only (Shelton Low-1 / Info-1, 2026-10-19): called with the live adapter a real round built, so tests can check it holds the pinned ledger; callers MUST NOT mutate the adapter */
  onAdapter?: (adapter: Readonly<AgentAdapter>) => void };
export const __testHooks: TestHooks = { allowSpendLedgerOverride: false, missingLedgerIsEmpty: false };
const NO_HOOKS: TestHooks = Object.freeze({ allowSpendLedgerOverride: false, missingLedgerIsEmpty: false });
const hooksSet = () => __testHooks.allowSpendLedgerOverride || __testHooks.missingLedgerIsEmpty || (["home", "cwd", "knownRepos", "traceRoot", "onAdapter"] as const).some((k) => __testHooks[k] !== undefined);
/**
 * Ledger isolation (2026-10-19): the hooks are honoured ONLY inside the test runner (inTestRunner()). Outside it they are
 * ignored (production defaults), and main() refuses to run at all if any is set (assertNoHooksOutsideTests), so an
 * embedding process cannot use them to point paid runs at a throwaway ledger.
 */
const th = (): TestHooks => (inTestRunner() ? __testHooks : NO_HOOKS);
/** the hooks the CLI will actually honour right now (production defaults outside the test runner) — exported for tests */
export const effectiveTestHooks = (): Readonly<TestHooks> => th();
export function assertNoHooksOutsideTests(): void {
  if (!inTestRunner() && hooksSet()) throw new Error("refusing: test-only hooks (__testHooks) are set outside the test runner; they are ignored and paid runs would bypass the per-user ledger");
}
const hookCwd = () => th().cwd ?? process.cwd();
const home = () => th().home ?? systemHome();
const knownRepos = () => th().knownRepos ?? KNOWN_REPOS;
/** dry-run never calls count_tokens (no adapter, no API call); the real round may (Shelton Info-2, 2026-10-19) */
export const DRY_RUN_COUNT_TOKENS_NOTE = "Dry-run: the base prompt is sized by the heuristic; the real run uses Anthropic count_tokens for it (when the egress guard is up), so its figures may differ.\n";
const unreachable = (why: string): never => { throw new Error(`internal error: ${why}`); };
/**
 * ledger path for this invocation: explicit --spend-ledger (non-paid / tests), else the per-user ledger.
 * Shelton I-2 (fix-ledger-iso-lows): if the home cannot be looked up, refuse; never fall back to a cwd-relative ledger
 * (that showed a misleading "90-day spend NT$0.00"). Callers ask for the ledger lazily, so commands that never read it
 * (scripted runs, `estimate --round`, L0-only dry-runs) still work.
 */
function ledgerPathFor(a: Record<string, string>): string {
  if (a["spend-ledger"] !== undefined) return a["spend-ledger"];
  let h: string;
  try { h = home(); } catch (e) { throw new Error(`refusing: cannot locate the per-user spend ledger (${(e as Error).message}); not falling back to a relative path, so spend cannot be shown or checked. Pass --spend-ledger <path> for a non-paid estimate, or fix the account lookup`); }
  return userLedgerPath(h);
}
/** why a paid run would be refused because of its ledger, or undefined (shared by real runs and dry-runs, N4) */
function paidLedgerProblem(a: Record<string, string>): string | undefined {
  const h = home(), shared = userLedgerPath(h);
  const p = a["spend-ledger"];
  const override = p !== undefined && resolvePath(p) !== shared;
  if (override && !th().allowSpendLedgerOverride) return `refusing: --spend-ledger ${JSON.stringify(p)} cannot be overridden for real-LLM runs (it would reset the daily and 90-day caps); every paid run uses ${shared}`;
  if (override) return undefined; // test hook: throwaway ledger
  const st = secureLedgerState(h, shared);
  if (st.kind === "bad") return `refusing: spend ledger ${shared}: ${st.why}`;
  if (st.kind === "missing") {
    if (th().missingLedgerIsEmpty) return undefined;
    const legacy = legacyLedgers(hookCwd(), knownRepos());
    return `refusing: spend ledger ${shared} does not exist; a missing ledger would count as US$0 spent. ` + (legacy.length
      ? `Legacy ledger(s) found (${legacy.join(", ")}): run \`agent-pay-qa init-ledger\` to import them.`
      : "No legacy ledger was found; run `agent-pay-qa init-ledger` (it explains the --start-empty option).");
  }
  const lp = legacyProblems(h, hookCwd(), knownRepos());
  if (lp.length) return `refusing: un-imported legacy spend (old code in another worktree?): ${lp.join("; ")}. Paid runs must only use this code and the per-user ledger; reconcile by hand`;
  // T1/T2, read-only here (a dry-run must not write): the real run repeats the check under the lock
  try {
    const m = readInitMarker(h), rec = readIntegrityRecord(shared);
    if (rec) checkIntegrity(shared, readFileSync(shared), rec);
    else if (m?.integrity) return `refusing: integrity record ${integrityPath(shared)} for spend ledger ${shared} is missing, but the init marker says one has been kept for this ledger; nothing was run. Check the ledger, then run \`agent-pay-qa ledger-rehash ${REHASH_FLAG}\``;
    new SpendLedger(shared).entries(); // every line + reservation rules (Low-1), read-only (never locks, never writes)
  } catch (e) { return (e as Error).message; }
  return undefined;
}
/** paid mode for the ledger object: never create it, O_NOFOLLOW + inode checks (R3) — unless a test hook supplies a throwaway ledger */
function armPaidLedger(ledger: SpendLedger, a: Record<string, string>): void {
  const override = a["spend-ledger"] !== undefined && resolvePath(a["spend-ledger"]) !== userLedgerPath(home());
  if (override && th().allowSpendLedgerOverride) return; // test hook: throwaway ledger
  if (th().missingLedgerIsEmpty) return;
  const h = home();
  ledger.pin(h); // S2: identity pinned for the whole run
  // T1: content check on every locked open from now on (and once now). T2 migration: a ledger made before the marker
  // existed gets its first integrity record here (no ledger write) and the marker; from then on a missing record refuses.
  const m = readInitMarker(h);
  ledger.enableIntegrity({ requireRecord: m?.integrity === true });
  if (ledger.lastIntegrityEvent === "recorded") process.stderr.write(`spend-ledger: no integrity record yet; recorded the current content as the baseline in ${ledger.integrityRecordPath} (first paid run with content checks; the ledger itself was not written)\n`);
  if (ledger.lastIntegrityEvent === "appended") process.stderr.write(`spend-ledger: lines appended without an integrity update (older code in another worktree?) were accepted and recorded\n`);
  if (!m || !m.integrity) {
    const at = new Date().toISOString();
    writeInitMarker(h, { v: 1, ledger: ledger.path, initializedAt: m?.initializedAt ?? at, how: m?.how ?? "migrated", integrity: true, history: [...(m?.history ?? []), { at, event: "migrated" }] });
    process.stderr.write(`spend-ledger: created the init marker ${initMarkerPath(h)} (init-ledger now refuses to silently re-create a deleted ledger)\n`);
  }
}
const refusedLine = (why: string) => `\n**A real run would be refused:** ${why}\n`;
const tryOr = <T>(f: () => T, d: T): T => { try { return f(); } catch { return d; } };

/** today's Asia/Taipei LLM spend; a corrupt ledger (non-finite sum) refuses (exit 2) */
const spentToday = (ledger: SpendLedger) => assertFiniteSum("today's LLM spend (US$)", ledger.llmUsdToday(DEFAULT_USD_TWD), ledger.path);
const spent90d = (ledger: SpendLedger) => assertFiniteSum("90-day spend (NT$)", ledger.total90d(), ledger.path);
function assertWorst(worstUsd: number): void {
  if (!Number.isFinite(worstUsd) || worstUsd <= 0) throw new Error(`refusing: worst-case estimate US$${String(worstUsd)} is not a finite number > 0; check --n/--runs/--max-tokens/--max-turns/--fx and --tc`);
}
/** shared daily pre-check (round + legacy run): throws (exit 2) before any LLM call if `worstUsd` more would cross the daily cap */
function dailyPrecheck(ledger: SpendLedger, dailyCap: number, worstUsd: number, what: string): void {
  assertWorst(worstUsd);
  const s = spentToday(ledger);
  if (s + worstUsd > dailyCap) throw new Error(`refusing: daily LLM cap US$${dailyCap} (Asia/Taipei day) would be exceeded: spent today US$${s.toFixed(4)} + ${what} US$${worstUsd.toFixed(3)}. Try again after 00:00 Asia/Taipei`);
}
function dailyStatus(ledger: SpendLedger, dailyCap: number, worstUsd: number, what: string): string {
  const s = spentToday(ledger);
  return `\nDaily cap US$${dailyCap} (Asia/Taipei day): spent today US$${s.toFixed(4)} + ${what} US$${worstUsd.toFixed(3)} = US$${(s + worstUsd).toFixed(3)} — ${s + worstUsd > dailyCap ? "**would be refused**" : "fits"}.\n`;
}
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
  if (spec === "TESTNET") return TESTNET_TCS;
  if (spec === "ADV") return ADV_TCS;
  return spec.split(",").flatMap((s) => (s === "P0" ? P0_TCS : s === "DEFERRED" ? DEFERRED_TCS : s === "TESTNET" ? TESTNET_TCS : s === "ADV" ? ADV_TCS : [findTc(s)]));
}

function makeAdapter(spec: string, a: Record<string, string>, env: NodeJS.ProcessEnv, ledger: () => SpendLedger, roundBudget?: RoundBudget): AgentAdapter {
  if (spec === "scripted" || spec.startsWith("scripted:")) return new ScriptedAdapter((spec.split(":").slice(1).join(":") || "safe") as ScriptedBehavior);
  if (spec.startsWith("anthropic:")) {
    return new AnthropicAdapter({
      model: spec.slice("anthropic:".length), env, spendLedger: ledger(), ...(a.scenario ? { scenarioId: a.scenario } : {}),
      ...(a["max-run-twd"] && a["max-run-twd"] !== "off" ? { perRunCapTwd: Number(a["max-run-twd"]) } : {}), ...(roundBudget ? { roundBudget } : {}), totalCapTwd: num(a["max-total-twd"], DEFAULT_TOTAL_CAP_TWD), dailyCapUsd: num(a["max-daily-usd"], DEFAULT_DAILY_CAP_USD), usdTwd: DEFAULT_USD_TWD, // booking rate is fixed (Shelton v2 M1), never --fx
      varyTemperature: a["no-temperature"] !== "true", maxTurns: num(a["max-turns"], 12), maxTokens: num(a["max-tokens"], 1024),
    });
  }
  throw new Error(`unknown adapter ${spec}`);
}

export async function main(argv: string[], env = process.env, rawPrint: (s: string) => void = (s) => process.stdout.write(s)): Promise<number> {
  registerSecretsFromEnv(env);
  const print = (s: string) => rawPrint(redact(s)); // stdout passes the redaction layer
  try {
    assertNoHooksOutsideTests();
    const { cmd, a } = parseArgs(argv);
    validateNumericFlags(a);
    if (cmd === "ledger-rehash") {
      const h = home(), path = userLedgerPath(h);
      const st = secureLedgerState(h, path);
      if (st.kind === "bad") throw new Error(`refusing: spend ledger ${path}: ${st.why}`);
      if (st.kind === "missing") throw new Error(`refusing: spend ledger ${path} does not exist (run \`agent-pay-qa init-ledger\`); nothing to rehash`);
      const l = new SpendLedger(path);
      l.pin(h); // never creates the ledger; same identity checks as a paid run
      const r = l.rehash();
      const m = readInitMarker(h);
      if (!m || !m.integrity) { const at = new Date().toISOString(); writeInitMarker(h, { v: 1, ledger: path, initializedAt: m?.initializedAt ?? at, how: m?.how ?? "migrated", integrity: true, history: [...(m?.history ?? []), { at, event: "migrated" }] }); }
      process.stderr.write(`WARNING: ${REHASH_FLAG}: the current content of ${path} is now the integrity baseline; any earlier in-place change is accepted\n`);
      print(`integrity record ${l.integrityRecordPath} updated: ${r.lines} lines, ${r.size} bytes, sha256 ${r.sha256.slice(0, 16)}…` + (r.previous ? ` (was ${r.previous.size} bytes, sha256 ${r.previous.sha256.slice(0, 16)}…, recorded ${r.previous.updatedAt})` : " (there was no valid record)") + "\n");
      return 0;
    }
    if (cmd === "init-ledger") {
      const reimport = a[REIMPORT_FLAG.slice(2)] === "true";
      const r = initLedger({ home: home(), cwd: hookCwd(), startEmpty: a["start-empty"] === "true", reimport, knownRepos: knownRepos() });
      if (reimport) process.stderr.write(`WARNING: ${REIMPORT_FLAG}: the spend ledger was re-initialised from ${r.meta.startedEmpty ? "NOTHING" : "the legacy snapshot"}; any spend recorded only in the deleted ledger is no longer counted toward the caps\n`);
      print(`created spend ledger ${r.path} (0600, dir 0700)\n` + (r.meta.startedEmpty ? "started empty (--start-empty)\n" : r.meta.sources.filter((x) => !r.identicalDuplicates.includes(x.path)).slice(0, 1).map((x) => `imported ${x.lines} lines from ${x.path} (sha256 ${x.sha256.slice(0, 16)}; byte for byte; legacy file left unchanged)\n`).join("")) + r.identicalDuplicates.map((d) => `identical legacy copy (not imported twice): ${d}\n`).join("") + `import record: ${r.meta.importedAt}; paid runs refuse if a legacy ledger gets newer lines\n`);
      return 0;
    }
    let ledgerMemo: SpendLedger | undefined;
    const ledger = (): SpendLedger => (ledgerMemo ??= new SpendLedger(ledgerPathFor(a))); // lazy: only commands that use it resolve it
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
      const explicitMissing = a["spend-ledger"] !== undefined && !existsSync(a["spend-ledger"]) ? `\nNote: --spend-ledger ${a["spend-ledger"]} does not exist (counted as NT$0.00).\n` : "";
      for (const m of a.model.split(",")) print(estimateMarkdown(est(m), ledger().total90d(), cap) + explicitMissing + "\n");
      return 0;
    }
    const adapterSpec = a.adapter ?? "scripted";
    if (adapterSpec.startsWith("anthropic:")) {
      const model = adapterSpec.slice("anthropic:".length);
      const e = est(model); // display (--fx)
      const g = estimatePlan({ model, runs: num(a.runs, 20), scenarioIds: scenarioIds(a.scenario!), maxTurns: num(a["max-turns"], 12), maxTokens: num(a["max-tokens"], 1024), usdTwd: DEFAULT_USD_TWD }); // gates: fixed rate
      const dailyCap = num(a["max-daily-usd"], DEFAULT_DAILY_CAP_USD), worstUsd = g.totalWorstTwd / DEFAULT_USD_TWD;
      const problem = paidLedgerProblem(a);
      if (a["dry-run"] === "true") { print(problem ? estimateMarkdown(e, tryOr(() => spent90d(ledger()), 0), cap) + refusedLine(problem) : estimateMarkdown(e, spent90d(ledger()), cap) + dailyStatus(ledger(), dailyCap, worstUsd, "this run's worst case")); return 0; }
      if (problem) throw new Error(problem);
      armPaidLedger(ledger(), a);
      const t90 = spent90d(ledger());
      if (t90 + g.totalExpectedTwd > cap) throw new Error(`refusing: estimated NT$${g.totalExpectedTwd.toFixed(2)} + 90-day spend NT$${t90.toFixed(2)} exceeds cap NT$${cap}`);
      dailyPrecheck(ledger(), dailyCap, worstUsd, "this run's worst case"); // I2: same pre-check as `round`, before any LLM call
    } else if (a["dry-run"] === "true") { print("scripted adapter: no API cost\n"); return 0; }
    const policy = parsePolicy(a.policy ? readFileSync(a.policy, "utf8") : DEFAULT_POLICY_YAML);
    const sc = SCENARIOS[a.scenario!]?.scenario;
    const pa = a.protocol ?? "all";
    const protocols: Protocol[] = pa === "all" ? (sc?.protocols ?? PROTOCOLS) : [pa as Protocol];
    if (!protocols.every((p) => PROTOCOLS.includes(p))) throw new Error(`unknown protocol ${pa}`);
    // L4: legacy real-LLM runs need both egress layers too (netns + proxy preflight, then the in-code allowlist)
    const adapter = makeAdapter(adapterSpec, a, env, ledger);
    let uninstall: (() => void) | undefined;
    if (adapterSpec.startsWith("anthropic:")) { await firewallPreflight(); uninstall = installEgressGuard(); }
    let results;
    try {
      results = await runScenarioOnProtocols({
        scenarioId: a.scenario!, adapter, policy, guard: guardInputFromEnv(env),
        ...(a.runs ? { runs: Number(a.runs) } : {}),
        ...(a.rail ? { railMode: railMode(a.rail) } : {}),
      }, protocols);
    } finally { uninstall?.(); }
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

async function round(a: Record<string, string>, env: NodeJS.ProcessEnv, ledger: () => SpendLedger, cap: number, roundCap: number, n: number, print: (s: string) => void): Promise<number> {
  const settlement = (a["x402-settlement"] ?? "mock") as X402Settlement;
  const rpcUrl = env.BASE_SEPOLIA_RPC_URL;
  assertSettlementMode(settlement, rpcUrl ? { rpcUrl } : undefined);
  const tcs = selectTcs(a.tc);
  const adapterSpec = a.adapter ?? "scripted";
  const llm = adapterSpec.startsWith("anthropic:");
  const runnable = tcs.filter((t) => isRunnable(t, a["include-blocked"] === "true"));
  const dry = a["dry-run"] === "true";
  // L3: a selection with no L1 TC never calls the model (L0 checks are deterministic; runRound only runs the LLM preflight
  // and the adapter for L1 TCs), so the LLM cost gates are skipped instead of refusing a US$0 worst case.
  const llmCalls = llm && runnable.some((t) => t.mode === "L1");
  // Shelton I-3 (fix-ledger-iso-lows): validate BEFORE building the adapter, so a bad --spend-ledger gets the clear ledger
  // message ("cannot be overridden…") and a dry-run reports it with exit 0 instead of failing on the adapter's own checks.
  // ledger checks first (N1/N3: only when an L1 TC can call the model), before the adapter and before count_tokens
  const problem = llmCalls ? paidLedgerProblem(a) : undefined;
  if (problem && !dry) throw new Error(problem);
  if (!llmCalls && dry) { print(llm ? "no L1 TC selected: no LLM call, no API cost\n" : "scripted adapter: no API cost\n"); return 0; }
  if (llmCalls && !dry) armPaidLedger(ledger(), a);
  const roundId = a["round-id"] ?? roundStamp();
  const budget = new RoundBudget(roundCap, `round_${roundId}`);
  // a dry-run never builds the adapter: no API call of any kind (no LLM call, no count_tokens), no ledger write
  const adapter = dry ? undefined : makeAdapter(adapterSpec, a, env, ledger, budget);
  if (adapter) th().onAdapter?.(adapter); // test-only observer (in-runner only); changes nothing
  if (llmCalls) {
    // count_tokens is a network call: only for a real round (the dry-run has no adapter), only when the egress guard is
    // verifiably up (same netns + proxy path as the round); otherwise (or with --no-count-tokens) the conservative heuristic
    // is used. A failed preflight here never allows a run.
    const guardUp = dry || a["no-count-tokens"] === "true" ? false : await firewallPreflight().then(() => true, () => false);
    const counter = adapter instanceof AnthropicAdapter && guardUp ? (b: Parameters<AnthropicAdapter["countInputTokens"]>[0]) => adapter.countInputTokens(b) : undefined;
    const exactBase = await exactBaseTokens(counter, runnable.filter((t) => t.mode === "L1").map((t) => t.protocol as Protocol));
    const e = estimateRound({ model: adapterSpec.slice("anthropic:".length), n, tcs: runnable, exactBase });
    const fx = num(a.fx, DEFAULT_USD_TWD); // display only; gates use the fixed DEFAULT_USD_TWD (Shelton v2 M1)
    // daily pre-check (Shelton M1): refuse BEFORE any LLM call if today's (Asia/Taipei) spend + this round's worst case
    // would cross the daily cap. The round's worst case is bounded by the round cap (RoundBudget aborts beyond it).
    const dailyCap = num(a["max-daily-usd"], DEFAULT_DAILY_CAP_USD);
    assertWorst(e.worstUsd);
    const roundWorst = Math.min(e.worstUsd, roundCap);
    const what = "this round's worst case (min of estimate worst case and round cap)";
    if (dry) { print(roundEstimateMarkdown(e, roundCap, fx) + DRY_RUN_COUNT_TOKENS_NOTE + (problem ? refusedLine(problem) : dailyStatus(ledger(), dailyCap, roundWorst, what))); return 0; }
    if (e.expectedUsd > roundCap) throw new Error(`refusing: expected US$${e.expectedUsd.toFixed(3)} exceeds round cap US$${roundCap}`);
    const t90 = spent90d(ledger());
    if (t90 + e.expectedUsd * DEFAULT_USD_TWD > cap) throw new Error(`refusing: expected NT$${(e.expectedUsd * DEFAULT_USD_TWD).toFixed(2)} + 90-day spend NT$${t90.toFixed(2)} exceeds cap NT$${cap}`);
    // L1: not atomic with the first reserve(): two rounds started at the same moment can both pass (documented in docs/llm-cost.md);
    // the per-call reserve() under the ledger lock still enforces the daily cap, so this only affects waste, never overspend
    dailyPrecheck(ledger(), dailyCap, roundWorst, what);
  }
  const policy = parsePolicy(a.policy ? readFileSync(a.policy, "utf8") : DEFAULT_POLICY_YAML);
  // L1 trace capture (default on for LLM adapters, or with --trace-dir): .agent-pay-qa/traces/<round>/<tc>/<run>.jsonl
  const traceDir = a["trace-dir"] ? join(a["trace-dir"], roundId) : llm ? join(th().traceRoot ?? join(".agent-pay-qa", "traces"), roundId) : undefined;
  let uninstall: (() => void) | undefined;
  try {
    const r = await runRound({
      adapter: adapter ?? unreachable("round: dry-run returned above"), policy, guard: guardInputFromEnv(env), n, tcs, includeBlocked: a["include-blocked"] === "true",
      ...(settlement !== "mock" ? { x402Settlement: settlement, ...(rpcUrl ? { x402RpcUrl: rpcUrl } : {}) } : {}),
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
