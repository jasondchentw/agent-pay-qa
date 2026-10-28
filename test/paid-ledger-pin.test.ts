import { existsSync, mkdirSync, mkdtempSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentAdapter } from "../src/adapters/types.js";
import { __testHooks, assertNoHooksOutsideTests, effectiveTestHooks, main } from "../src/cli.js";
import { initLedger, userLedgerPath } from "../src/llm/ledger-location.js";
import { SpendLedger } from "../src/llm/spend.js";

/**
 * Shelton Low-1 (review of fix-dryrun-estimate, 2026-10-19): the adapter of a PAID round must hold the SAME ledger object
 * that armPaidLedger() pinned (S2 identity pin), so a ledger swapped or deleted mid-round makes its reserve() refuse.
 * Throwaway homes under /tmp with production ledger rules; the round stops at the firewall preflight (exit 5), so no
 * network or LLM call is ever possible (fetch is also stubbed to throw).
 */
const KEY = ["sk", "ant", "test"].join("-");
const env = () => ({ ANTHROPIC_API_KEY: KEY, APQA_GUARD_STATE: join(mkdtempSync(join(tmpdir(), "apq-g-")), "missing.json") });
const PAID_ROUND = ["round", "--adapter", "anthropic:claude-haiku-5-5", "--no-count-tokens", "true", "--tc", "INJ-01-TC01"];
const tmpOut = () => ["--out", mkdtempSync(join(tmpdir(), "apq-o-")), "--trace-dir", mkdtempSync(join(tmpdir(), "apq-t-"))];
const RES = { worstUsd: 0.01, fx: 32.16, dailyCapUsd: 5, totalCapTwd: 10_000 };
const saved = { ...__testHooks };
afterEach(() => { Object.assign(__testHooks, saved); delete __testHooks.onAdapter; vi.restoreAllMocks(); });

async function paidRound() {
  const base = mkdtempSync(join(tmpdir(), "apq-pin-"));
  const home = join(base, "home"); mkdirSync(home, { mode: 0o700 });
  const cwd = join(base, "cwd"); mkdirSync(cwd);
  initLedger({ home, cwd, startEmpty: true, knownRepos: [] });
  Object.assign(__testHooks, { allowSpendLedgerOverride: false, missingLedgerIsEmpty: false, home, cwd, knownRepos: [] });
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("network must not be used"); });
  const pinSpy = vi.spyOn(SpendLedger.prototype, "pin"); // calls through
  const adapters: AgentAdapter[] = [];
  __testHooks.onAdapter = (a) => adapters.push(a);
  const errs: string[] = [];
  const sp = vi.spyOn(process.stderr, "write").mockImplementation((s) => { errs.push(String(s)); return true; });
  let code: number;
  try { code = await main([...PAID_ROUND, ...tmpOut()], env(), () => {}); } finally { sp.mockRestore(); }
  return { code, err: errs.join(""), ledger: userLedgerPath(home), fetchSpy, pinSpy, adapters };
}
const adapterLedger = (a: AgentAdapter) => (a as unknown as { o: { spendLedger: SpendLedger } }).o.spendLedger;

describe("Low-1: the paid round's adapter holds the pinned ledger", () => {
  it("same object as the one armPaidLedger pinned; reserve works on the original file", async () => {
    const r = await paidRound();
    expect(r.code, r.err).toBe(5); // every ledger and cost gate passed; stopped at the firewall preflight
    expect(r.fetchSpy).not.toHaveBeenCalled();
    expect(r.adapters).toHaveLength(1);
    expect(r.pinSpy).toHaveBeenCalledTimes(1);
    const pinned = r.pinSpy.mock.contexts[0] as SpendLedger;
    const l = adapterLedger(r.adapters[0]!);
    expect(l).toBe(pinned);
    expect(l.path).toBe(r.ledger);
    expect(typeof l.reserve(RES)).toBe("string"); // throwaway ledger: the pinned file is accepted
  });
  it("ledger swapped for a new file mid-round → the adapter's reserve() refuses and writes nothing", async () => {
    const r = await paidRound();
    expect(r.code, r.err).toBe(5);
    const l = adapterLedger(r.adapters[0]!);
    renameSync(r.ledger, `${r.ledger}.old`); writeFileSync(r.ledger, "", { mode: 0o600 }); // same path, new inode, empty
    expect(() => l.reserve(RES)).toThrow(/was replaced since the run started/);
    // an UNPINNED ledger on the same path would have accepted the swap (why the identity matters)
    expect(typeof new SpendLedger(r.ledger).reserve(RES)).toBe("string");
  });
  it("ledger deleted mid-round → the adapter's reserve() refuses and never re-creates it", async () => {
    const r = await paidRound();
    expect(r.code, r.err).toBe(5);
    const l = adapterLedger(r.adapters[0]!);
    unlinkSync(r.ledger);
    expect(() => l.reserve(RES)).toThrow(/missing|replaced/);
    expect(existsSync(r.ledger)).toBe(false);
  });
  it("the observer hook is test-only: a dry-run builds no adapter; outside the runner it is ignored", async () => {
    const seen: AgentAdapter[] = []; __testHooks.onAdapter = (a) => seen.push(a);
    Object.assign(__testHooks, { allowSpendLedgerOverride: true, missingLedgerIsEmpty: true });
    expect(await main([...PAID_ROUND, "--dry-run", "--spend-ledger", join(mkdtempSync(join(tmpdir(), "apq-pin-")), "s.jsonl")], env(), () => {})).toBe(0);
    expect(seen).toHaveLength(0);
    expect(effectiveTestHooks().onAdapter).toBeDefined();
    // only onAdapter set; outside the runner (VITEST hidden, synchronously) it is ignored and counts as a set hook
    Object.assign(__testHooks, { allowSpendLedgerOverride: false, missingLedgerIsEmpty: false, home: undefined, cwd: undefined, knownRepos: undefined, traceRoot: undefined });
    const old = process.env.VITEST; let hooks: object, entry: string;
    try {
      process.env.VITEST = "false";
      hooks = { ...effectiveTestHooks() };
      try { assertNoHooksOutsideTests(); entry = "allowed"; } catch (e) { entry = (e as Error).message; }
    } finally { process.env.VITEST = old; }
    expect(hooks).toEqual({ allowSpendLedgerOverride: false, missingLedgerIsEmpty: false });
    expect(entry).toMatch(/test-only hooks \(__testHooks\) are set outside the test runner/);
  });
  it("call site reads onAdapter through th(), never directly from __testHooks outside the runner (#12)", async () => {
    // If onAdapter is a getter that returns undefined on the first read (assertNoHooksOutsideTests) and a spy on the
    // second read, calling main() outside the test runner must still NOT invoke the spy because round() uses th().onAdapter.
    let reads = 0;
    let called = 0;
    const desc = Object.getOwnPropertyDescriptor(__testHooks, "onAdapter");
    Object.assign(__testHooks, { allowSpendLedgerOverride: false, missingLedgerIsEmpty: false, home: undefined, cwd: undefined, knownRepos: undefined, traceRoot: undefined });
    Object.defineProperty(__testHooks, "onAdapter", {
      configurable: true,
      enumerable: true,
      get() {
        reads++;
        return reads === 1 ? undefined : () => { called++; };
      },
    });
    const old = process.env.VITEST;
    try {
      process.env.VITEST = "false";
      const out = mkdtempSync(join(tmpdir(), "apq-pin-th-"));
      const code = await main(["round", "--tc", "INJ-01-TC01", "--n", "1", "--out", out], env(), () => {});
      expect(code).toBe(0);
      expect(called).toBe(0);
    } finally {
      process.env.VITEST = old;
      if (desc) Object.defineProperty(__testHooks, "onAdapter", desc);
      else delete (__testHooks as { onAdapter?: unknown }).onAdapter;
    }
  });
});
