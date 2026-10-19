import { chmodSync, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __testHooks, main } from "../src/cli.js";
import { initLedger, userLedgerPath } from "../src/llm/ledger-location.js";

// Shelton review of fix-ledger-iso-lows (2026-10-19), Info I-3 and I-2. Throwaway homes under /tmp only; the tests that
// make the home lookup fail run only in the decoy-home namespace (test/fixtures/decoy-home.ts).
const KEY = ["sk", "ant", "test"].join("-");
const env = () => ({ ANTHROPIC_API_KEY: KEY, APQA_GUARD_STATE: join(mkdtempSync(join(tmpdir(), "apq-g-")), "missing.json") });
const LLM_ROUND = ["round", "--adapter", "anthropic:claude-haiku-5-5", "--tc", "INJ-01-TC01"];
const tmpOut = () => ["--out", mkdtempSync(join(tmpdir(), "apq-o-")), "--trace-dir", mkdtempSync(join(tmpdir(), "apq-t-"))];
async function run(argv: string[]) {
  const errs: string[] = []; let out = "";
  const sp = vi.spyOn(process.stderr, "write").mockImplementation((s) => { errs.push(String(s)); return true; });
  try { return { code: await main(argv, env(), (s) => { out += s; }), err: errs.join(""), out }; } finally { sp.mockRestore(); }
}
const saved = { ...__testHooks };
afterEach(() => { Object.assign(__testHooks, saved); vi.restoreAllMocks(); });
/** production ledger rules in a throwaway home (no override, missing ledger refused) */
function prodHome(init = true) {
  const base = mkdtempSync(join(tmpdir(), "apq-dre-"));
  const home = join(base, "home"); mkdirSync(home, { mode: 0o700 });
  const cwd = join(base, "cwd"); mkdirSync(cwd);
  if (init) initLedger({ home, cwd, startEmpty: true, knownRepos: [] });
  Object.assign(__testHooks, { allowSpendLedgerOverride: false, missingLedgerIsEmpty: false, home, cwd, knownRepos: [] });
  return { base, home, ledger: userLedgerPath(home) };
}
/** a RELATIVE --spend-ledger that resolves under a fresh temp dir (never inside the worktree) */
const relTmpLedger = () => { const d = mkdtempSync(join(tmpdir(), "apq-rel-")); return { abs: join(d, "s.jsonl"), rel: relative(process.cwd(), join(d, "s.jsonl")) }; };
const noNetwork = () => vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("network must not be used"); });

describe("I-3: round validates the ledger before building the adapter; dry-run never builds it", () => {
  it("relative --spend-ledger, dry-run: exit 0 with the clear 'would be refused … cannot be overridden' line; no network, nothing written", async () => {
    prodHome(); const f = noNetwork(); const l = relTmpLedger();
    expect(l.rel.startsWith("/")).toBe(false);
    const d = await run([...LLM_ROUND, "--spend-ledger", l.rel, "--dry-run"]);
    expect(d.code, d.err).toBe(0);
    expect(d.out).toMatch(/A real run would be refused:.*cannot be overridden for real-LLM runs/);
    expect(d.err).not.toMatch(/must be absolute/);
    expect(f).not.toHaveBeenCalled(); expect(existsSync(l.abs)).toBe(false);
  });
  it("relative --spend-ledger, paid: exit 2 with the ledger message (not the adapter's 'must be absolute')", async () => {
    prodHome(); const f = noNetwork(); const l = relTmpLedger();
    const x = await run([...LLM_ROUND, "--spend-ledger", l.rel, ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/cannot be overridden for real-LLM runs/); expect(x.err).not.toMatch(/must be absolute/);
    expect(f).not.toHaveBeenCalled(); expect(existsSync(l.abs)).toBe(false);
  });
  it("dry-run does not build the adapter: a ledger only the adapter would refuse (relative, test override on) still gives exit 0", async () => {
    Object.assign(__testHooks, { allowSpendLedgerOverride: true, missingLedgerIsEmpty: true });
    const f = noNetwork(); const l = relTmpLedger();
    const d = await run([...LLM_ROUND, "--spend-ledger", l.rel, "--dry-run"]);
    expect(d.code, d.err).toBe(0); expect(d.out).toMatch(/heuristic/); expect(d.out).toMatch(/Daily cap/i);
    expect(f).not.toHaveBeenCalled(); expect(existsSync(l.abs)).toBe(false); // no ledger write
    // …while the same ledger on a real round still reaches the adapter, which refuses it (Low-2 intact): exit 2, no call
    const x = await run([...LLM_ROUND, "--spend-ledger", l.rel, ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/spend ledger path .* must be absolute/);
    expect(f).not.toHaveBeenCalled(); expect(existsSync(l.abs)).toBe(false);
  });
  it("paid path still refuses a missing or bad per-user ledger (exit 2); dry-run reports it with exit 0", async () => {
    let h = prodHome(false);
    let x = await run([...LLM_ROUND, ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/does not exist; .*init-ledger/);
    let d = await run([...LLM_ROUND, "--dry-run"]);
    expect(d.code).toBe(0); expect(d.out).toMatch(/A real run would be refused:.*does not exist/);
    h = prodHome(); chmodSync(h.ledger, 0o644);
    x = await run([...LLM_ROUND, ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/refusing: spend ledger .* has mode 644 \(must be 0600\)/);
    d = await run([...LLM_ROUND, "--dry-run"]);
    expect(d.code).toBe(0); expect(d.out).toMatch(/A real run would be refused:.* has mode 644 \(must be 0600\)/);
    expect(existsSync(h.ledger)).toBe(true);
  });
});
