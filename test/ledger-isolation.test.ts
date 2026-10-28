import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, sep } from "node:path";
import { beforeAll, describe, expect, inject, it, vi } from "vitest";
import { __testHooks, effectiveTestHooks, main } from "../src/cli.js";
import { __setTestLedgerHome, importMetaPath, systemHome, testLedgerHomeInEffect, userLedgerPath } from "../src/llm/ledger-location.js";
import { inTestRunner } from "../src/test-context.js";
import { diffFingerprints, fingerprint } from "./global-ledger-guard.js";
import { canSandbox, decoyLeftovers, inDecoySandbox, makeDecoy, REAL_HOME } from "./fixtures/decoy-home.js";

/**
 * Ledger isolation (2026-10-19). The real per-user ledger is only fingerprinted (lstat + sha256), never parsed or written.
 * "Outside the test runner" is simulated in-process (hiding VITEST or vitest's worker object) and checked for real in a
 * child Node process that is NOT a vitest worker but has VITEST=true in its environment.
 */
const TMP = realpathSync(tmpdir());
const REAL_LEDGER = userLedgerPath(userInfo().homedir); // path only
const under = (p: string, dir: string) => (realpathSync(p) + sep).startsWith(dir + sep);
const LLM_DRY = ["round", "--adapter", "anthropic:claude-haiku-5-5", "--no-count-tokens", "true", "--tc", "INJ-01-TC01", "--dry-run"];
async function run(argv: string[]) {
  const errs: string[] = []; let out = "";
  const sp = vi.spyOn(process.stderr, "write").mockImplementation((s) => { errs.push(String(s)); return true; });
  try { return { code: await main(argv, { APQA_GUARD_STATE: "/nonexistent" }, (s) => { out += s; }), out: out + errs.join("") }; } finally { sp.mockRestore(); }
}
/** run fn with the test-runner marker hidden; values are captured and asserted AFTER the marker is restored */
function outside<T>(how: "env" | "worker", fn: () => T): T {
  const g = globalThis as { __vitest_worker__?: unknown };
  const savedEnv = process.env.VITEST, savedWorker = g.__vitest_worker__;
  if (how === "env") delete process.env.VITEST; else g.__vitest_worker__ = undefined;
  try { return fn(); } finally { if (how === "env") process.env.VITEST = savedEnv; else g.__vitest_worker__ = savedWorker; }
}
const attempt = (f: () => unknown) => { try { return { ok: true, v: f() }; } catch (e) { return { ok: false, err: (e as Error).message }; } };

describe("inside the test runner: the ledger resolves into a fresh temp dir", () => {
  it("systemHome(), the per-user ledger and import.json resolve under os.tmpdir(), never the real home", () => {
    expect(inTestRunner()).toBe(true);
    const h = systemHome();
    expect(h).toBe(testLedgerHomeInEffect());
    expect(h).toBe(__testHooks.home);
    expect(under(h, TMP)).toBe(true);
    expect(h).toMatch(/apq-hooks-[^/]+\/home$/); // the per-file sandbox from test/setup-hooks.ts
    expect(userLedgerPath(h).startsWith(h + sep)).toBe(true);
    expect(importMetaPath(h).startsWith(h + sep)).toBe(true);
    expect(userLedgerPath(h)).not.toBe(REAL_LEDGER);
  });
  it("the CLI (init-ledger) creates the ledger and import.json in the temp home", async () => {
    const fresh = mkdtempSync(join(tmpdir(), "apq-iso-")); mkdirSync(join(fresh, "home"), { mode: 0o700 });
    const saved = { ...__testHooks }, savedHome = testLedgerHomeInEffect();
    try {
      __setTestLedgerHome(join(fresh, "home"));
      Object.assign(__testHooks, { home: undefined, cwd: fresh, knownRepos: [] }); // only the systemHome() override is left
      const r = await run(["init-ledger", "--start-empty"]);
      expect(r.code).toBe(0);
      expect(r.out).toContain(`created spend ledger ${join(fresh, "home", ".agent-pay-qa", "spend-ledger.jsonl")}`);
      expect(fingerprint(join(fresh, "home", ".agent-pay-qa", "import.json")).exists).toBe(true);
    } finally { Object.assign(__testHooks, saved); __setTestLedgerHome(savedHome); }
  });
  it("the real spend state still matches the pre-suite fingerprint (read-only check mid-run)", () => {
    const before = inject("realLedgerFingerprints");
    expect(before.length).toBeGreaterThan(0);
    expect(diffFingerprints(before, before.map((f) => fingerprint(f.path)))).toEqual([]);
  });
  it("the override only accepts an absolute directory under os.tmpdir()", () => {
    const savedHome = testLedgerHomeInEffect();
    try {
      expect(() => __setTestLedgerHome("relative/home")).toThrow(/must be absolute/);
      expect(() => __setTestLedgerHome(userInfo().homedir)).toThrow(/must be a directory under/);
      expect(() => __setTestLedgerHome(TMP)).toThrow(/must be a directory under/);
      const d = mkdtempSync(join(tmpdir(), "apq-link-")); symlinkSync(userInfo().homedir, join(d, "h"));
      expect(() => __setTestLedgerHome(join(d, "h"))).toThrow(/must be a directory under/); // symlink to the real home
      // #6: even if TMPDIR is set to an ancestor of the real home (e.g. /home), setting testLedgerHome to the real home or its parent/child is refused
      const oldTmp = process.env.TMPDIR;
      try {
        process.env.TMPDIR = "/home";
        expect(() => __setTestLedgerHome(userInfo().homedir)).toThrow(/must not be or overlap the real system home/);
      } finally {
        if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp;
      }
    } finally { __setTestLedgerHome(savedHome); }
    expect(systemHome()).toBe(savedHome);
  });
});

describe("outside the test runner the override is ignored and refused", () => {
  for (const how of ["env", "worker"] as const) {
    it(`${how === "env" ? "VITEST unset" : "VITEST=true but no vitest worker object"}: systemHome refuses, setter refuses, CLI refuses before touching any ledger`, async () => {
      const r = outside(how, () => ({
        inRunner: inTestRunner(),
        home: attempt(() => systemHome()),
        inEffect: testLedgerHomeInEffect(),
        set: attempt(() => __setTestLedgerHome(mkdtempSync(join(tmpdir(), "apq-x-")))),
        hooks: { ...effectiveTestHooks() },
      }));
      expect({ ...effectiveTestHooks() }).toMatchObject({ home: __testHooks.home, missingLedgerIsEmpty: true }); // honoured inside
      expect(r.hooks).toEqual({ allowSpendLedgerOverride: false, missingLedgerIsEmpty: false }); // ignored outside (production defaults)
      expect(r.inRunner).toBe(false);
      expect(r.home).toMatchObject({ ok: false, err: expect.stringMatching(/test-only ledger home is set outside the test runner/) });
      expect(r.inEffect).toBeUndefined();
      expect(r.set).toMatchObject({ ok: false, err: expect.stringMatching(/only be set inside the test runner/) });
      // main() is async: hide the marker only around the synchronous entry check by calling it inside outside()
      let pending: Promise<{ code: number; out: string }> | undefined;
      outside(how, () => { pending = run(LLM_DRY); });
      const cli = await pending!;
      expect(cli.code).toBe(2);
      expect(cli.out).toMatch(/test-only hooks \(__testHooks\) are set outside the test runner/);
    });
  }
});

describe("a real non-vitest Node process (VITEST=true exported) cannot use the override", () => {
  let dist = "";
  beforeAll(() => {
    const out = mkdtempSync(join(tmpdir(), "apq-dist-iso-"));
    execFileSync(join(process.cwd(), "node_modules", ".bin", "tsc"), ["-p", "tsconfig.json", "--outDir", join(out, "dist")], { cwd: process.cwd() });
    symlinkSync(join(process.cwd(), "node_modules"), join(out, "node_modules"));
    writeFileSync(join(out, "package.json"), JSON.stringify({ type: "module" }));
    dist = join(out, "dist");
  }, 60_000);
  // I4 (Shelton review): the child is a real, hook-free process, so it resolves "the real home"; it now runs in a decoy-home
  // namespace (test/fixtures/decoy-home.ts) so that path is a throwaway dir, and the decoy must stay empty.
  it.skipIf(!canSandbox)("systemHome() is the (decoy) real home path, the setter throws, and main() refuses when hooks are set", () => {
    const fake = mkdtempSync(join(tmpdir(), "apq-fake-"));
    const d = makeDecoy();
    const script = `
      const L = await import(${JSON.stringify(join(dist, "llm", "ledger-location.js"))});
      const C = await import(${JSON.stringify(join(dist, "cli.js"))});
      const T = await import(${JSON.stringify(join(dist, "test-context.js"))});
      const r = { inRunner: T.inTestRunner(), home: L.systemHome() };
      try { L.__setTestLedgerHome(${JSON.stringify(fake)}); r.set = "accepted"; } catch (e) { r.set = e.message; }
      r.homeAfter = L.systemHome();
      Object.assign(C.__testHooks, { home: ${JSON.stringify(fake)}, allowSpendLedgerOverride: true, missingLedgerIsEmpty: true });
      let out = ""; const errs = [];
      const w = process.stderr.write.bind(process.stderr); process.stderr.write = (s) => { errs.push(String(s)); return true; };
      r.code = await C.main(${JSON.stringify(LLM_DRY)}, { APQA_GUARD_STATE: "/nonexistent" }, (s) => { out += s; });
      process.stderr.write = w; r.out = out + errs.join("");
      console.log(JSON.stringify(r));`;
    const file = join(fake, "child.mjs"); writeFileSync(file, script);
    const p = inDecoySandbox(d, [`${process.execPath} ${file}`], { VITEST: "true", VITEST_WORKER_ID: "1", VITEST_POOL_ID: "1" });
    expect(p.status, p.stderr).toBe(0);
    const r = JSON.parse(p.stdout.trim().split("\n").pop()!) as { inRunner: boolean; home: string; set: string; homeAfter: string; code: number; out: string };
    expect(r.inRunner).toBe(false);
    expect(r.home).toBe(REAL_HOME); // the real home PATH, which inside the namespace is the decoy
    expect(r.set).toMatch(/only be set inside the test runner/);
    expect(r.homeAfter).toBe(REAL_HOME);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/test-only hooks \(__testHooks\) are set outside the test runner/);
    expect(decoyLeftovers(d)).toEqual([]);
  });
});
