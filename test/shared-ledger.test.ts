import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __testHooks, main } from "../src/cli.js";
import { __setTestLedgerHome, importMetaPath, initLedger, legacyLedgers, systemHome, testLedgerHomeInEffect, userLedgerPath } from "../src/llm/ledger-location.js";
import { SpendLedger } from "../src/llm/spend.js";

// Shelton r2/r3. Everything runs in throwaway homes and git repos under /tmp; the real home, the real repo and its legacy
// ledger are never touched. No API call is possible: all gates passed = exit 5 (firewall preflight); refused = exit 2.
const GENV = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const G = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore", env: GENV });
function repo() {
  const base = mkdtempSync(join(tmpdir(), "apq-repo-"));
  const main_ = join(base, "main"); mkdirSync(main_);
  G(main_, "init", "-q", "-b", "master"); writeFileSync(join(main_, ".gitignore"), ".agent-pay-qa/\n"); G(main_, "add", ".gitignore"); G(main_, "commit", "-qm", "init");
  const wt = join(base, "wt2"); G(main_, "worktree", "add", "-q", "-b", "b2", wt);
  const home = join(base, "home"); mkdirSync(home, { mode: 0o700 });
  return { base, main: main_, wt, home, ledger: userLedgerPath(home) };
}
const llmLine = (usd: number, ts = new Date()) => JSON.stringify({ ts: ts.toISOString(), kind: "llm", costUsd: usd, costTwd: usd * 32.16, fx: 32.16 }) + "\n";
const putLegacy = (wt: string, text: string) => { mkdirSync(join(wt, ".agent-pay-qa"), { recursive: true }); writeFileSync(join(wt, ".agent-pay-qa", "spend-ledger.jsonl"), text); return join(wt, ".agent-pay-qa", "spend-ledger.jsonl"); };
const env = () => ({ ANTHROPIC_API_KEY: ["sk", "ant", "test"].join("-"), APQA_GUARD_STATE: join(mkdtempSync(join(tmpdir(), "apq-g-")), "missing.json") });
const LLM_ROUND = ["round", "--adapter", "anthropic:claude-haiku-5-5", "--no-count-tokens", "true"];
const LLM_RUN = ["run", "--scenario", "INJ-01", "--runs", "1", "--adapter", "anthropic:claude-haiku-5-5"];
const tmpOut = () => ["--out", mkdtempSync(join(tmpdir(), "apq-o-")), "--trace-dir", mkdtempSync(join(tmpdir(), "apq-t-"))];
async function run(argv: string[]) {
  const errs: string[] = []; let out = "";
  const sp = vi.spyOn(process.stderr, "write").mockImplementation((s) => { errs.push(String(s)); return true; });
  try { return { code: await main(argv, env(), (s) => { out += s; }), err: errs.join(""), out }; } finally { sp.mockRestore(); }
}
const saved = { ...__testHooks };
/** production behavior inside a throwaway home + repo: no ledger override, missing ledger refused, legacy scan of `repos` */
const prod = (home: string, cwd: string, repos: string[] = []) => Object.assign(__testHooks, { allowSpendLedgerOverride: false, missingLedgerIsEmpty: false, home, cwd, knownRepos: repos });
afterEach(() => { Object.assign(__testHooks, saved); delete process.env.GIT_DIR; delete process.env.GIT_COMMON_DIR; delete process.env.GIT_WORK_TREE; });

describe("R1: one per-OS-user ledger, independent of git and $HOME", () => {
  it("location comes from the system account (os.userInfo), not $HOME", () => {
    const old = process.env.HOME;
    // ledger isolation: test the PRODUCTION resolution with the test override cleared (path computation only; no file access)
    const iso = testLedgerHomeInEffect();
    try { __setTestLedgerHome(undefined); process.env.HOME = "/tmp/evil-home"; expect(systemHome()).not.toBe("/tmp/evil-home"); expect(systemHome()).toBe(userInfo().homedir); expect(userLedgerPath(systemHome())).toBe(join(systemHome(), ".agent-pay-qa", "spend-ledger.jsonl")); } finally { process.env.HOME = old; __setTestLedgerHome(iso); }
    expect(systemHome()).toBe(iso);
  });
  it("worktree, fresh clone, nested git init and GIT_DIR all see the same spend (no reset)", async () => {
    const r = repo();
    putLegacy(r.main, llmLine(4.99));
    prod(r.home, r.wt, [r.main]);
    expect((await run(["init-ledger"])).code).toBe(0);
    const clone = join(r.base, "clone"); G(r.base, "clone", "-q", r.main, clone);
    const nested = join(r.main, "sub"); mkdirSync(nested); G(nested, "init", "-q");
    const bare = join(r.base, "fake.git"); G(r.base, "init", "-q", "--bare", bare);
    for (const cwd of [r.main, r.wt, clone, nested]) {
      prod(r.home, cwd, [r.main]);
      putLegacy(cwd === r.main ? join(r.base, "unused") : cwd, ""); // the old "fresh empty ledger" trick in the new place
      const x = await run([...LLM_ROUND, ...tmpOut()]);
      expect(x.code).toBe(2); expect(x.err).toMatch(/spent today US\$4\.9900/);
      expect((await run(["init-ledger", "--start-empty"])).code).toBe(2); // cannot start over
    }
    process.env.GIT_DIR = bare; process.env.GIT_COMMON_DIR = bare; process.env.GIT_WORK_TREE = r.base;
    prod(r.home, r.wt, [r.main]);
    expect(legacyLedgers(r.wt, [r.main])).toContain(join(r.main, ".agent-pay-qa", "spend-ledger.jsonl")); // GIT_* ignored by our git calls
    const x = await run([...LLM_ROUND, ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/spent today US\$4\.9900/);
  });
  it("init-ledger in a fresh clone with no legacy ledger refuses unless --start-empty; --start-empty refused when legacy exists", async () => {
    const r = repo();
    const clone = join(r.base, "clone"); G(r.base, "clone", "-q", r.main, clone);
    prod(r.home, clone, []);
    let x = await run(["init-ledger"]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/no legacy spend ledger found .*init-ledger --start-empty/); expect(existsSync(r.ledger)).toBe(false);
    putLegacy(clone, llmLine(1));
    x = await run(["init-ledger", "--start-empty"]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/--start-empty given but legacy spend ledger\(s\) exist/); expect(existsSync(r.ledger)).toBe(false);
    unlinkSync(join(clone, ".agent-pay-qa", "spend-ledger.jsonl"));
    x = await run(["init-ledger", "--start-empty"]);
    expect(x.code).toBe(0); expect(x.out).toMatch(/started empty \(--start-empty\)/); expect(readFileSync(r.ledger, "utf8")).toBe("");
    expect((await run(["init-ledger", "--bogus"])).code).toBe(2);
  });
});

describe("R2: secure path from the home down", () => {
  it("created with dir 0700 / file 0600", async () => {
    const r = repo(); putLegacy(r.main, llmLine(1)); prod(r.home, r.main, [r.main]);
    expect((await run(["init-ledger"])).code).toBe(0);
    expect(statSync(join(r.home, ".agent-pay-qa")).mode & 0o777).toBe(0o700);
    expect(statSync(r.ledger).mode & 0o777).toBe(0o600);
  });
  for (const kind of ["symlinked-dir", "symlinked-file-devnull", "dir-as-ledger", "group-writable-dir", "symlinked-home"] as const) {
    it(`${kind} → paid run refused (exit 2, clean message), dry-run reports it; init-ledger refuses`, async () => {
      const r = repo(); let home = r.home;
      const d = join(r.home, ".agent-pay-qa");
      if (kind === "symlinked-dir") { const elsewhere = join(r.base, "elsewhere"); mkdirSync(elsewhere, { mode: 0o700 }); writeFileSync(join(elsewhere, "spend-ledger.jsonl"), ""); symlinkSync(elsewhere, d); }
      if (kind === "symlinked-file-devnull") { mkdirSync(d, { mode: 0o700 }); symlinkSync("/dev/null", r.ledger); }
      if (kind === "dir-as-ledger") { mkdirSync(d, { mode: 0o700 }); mkdirSync(r.ledger); }
      if (kind === "group-writable-dir") { mkdirSync(d, { mode: 0o700 }); chmodSync(d, 0o777); writeFileSync(r.ledger, ""); }
      if (kind === "symlinked-home") { mkdirSync(d, { mode: 0o700 }); writeFileSync(r.ledger, ""); home = join(r.base, "homelink"); symlinkSync(r.home, home); }
      prod(home, r.main, []);
      const why = { "symlinked-dir": /\.agent-pay-qa is a symlink/, "symlinked-file-devnull": /spend-ledger\.jsonl is a symlink/, "dir-as-ledger": /is a directory, not a file/, "group-writable-dir": /group\/other-writable/, "symlinked-home": /homelink is a symlink/ }[kind];
      for (const cmd of [LLM_ROUND, LLM_RUN]) {
        const x = await run([...cmd, ...tmpOut()]);
        expect(x.code).toBe(2); expect(x.err).toMatch(why); expect(x.err).not.toMatch(/EISDIR|ELOOP/);
        const dr = await run([...cmd, "--dry-run"]);
        expect(dr.code).toBe(0); expect(dr.out).toMatch(/A real run would be refused:/); expect(dr.out).toMatch(why);
      }
      expect((await run(["init-ledger", "--start-empty"])).code).toBe(2);
    });
  }
});

describe("R3: reserve() never creates the ledger; O_NOFOLLOW + inode under the lock", () => {
  const base = { worstUsd: 0.1, fx: 32.16, dailyCapUsd: 5, totalCapTwd: 10_000 };
  it("ledger deleted mid-run → reserve refuses and does not re-create it", () => {
    const d = mkdtempSync(join(tmpdir(), "apq-")); const p = join(d, "l.jsonl"); writeFileSync(p, llmLine(4.99));
    const l = new SpendLedger(p); l.mustExist = true;
    expect(() => l.reserve({ ...base, worstUsd: 1 })).toThrow(/daily LLM cap/);
    unlinkSync(p);
    expect(() => l.reserve(base)).toThrow(/is missing \(it is never re-created mid-run\)/);
    expect(existsSync(p)).toBe(false);
    rmSync(d, { recursive: true });
    expect(() => l.reserve(base)).toThrow(/directory .* is missing/);
    expect(existsSync(d)).toBe(false);
  });
  it("swapped for a symlink mid-run → refused, nothing written through the link", () => {
    const d = mkdtempSync(join(tmpdir(), "apq-")); const p = join(d, "l.jsonl"); writeFileSync(p, "");
    const target = join(d, "t"); writeFileSync(target, "");
    const l = new SpendLedger(p); l.mustExist = true;
    expect(l.reserve(base)).toMatch(/^res_/);
    unlinkSync(p); symlinkSync(target, p);
    expect(() => l.reserve(base)).toThrow(/is a symlink/);
    expect(readFileSync(target, "utf8")).toBe("");
  });
  it("appends after a last line without a trailing newline (byte-exact imports stay valid)", () => {
    const d = mkdtempSync(join(tmpdir(), "apq-")); const p = join(d, "l.jsonl"); writeFileSync(p, llmLine(1).trimEnd());
    const l = new SpendLedger(p); l.mustExist = true;
    l.reserve(base);
    expect(l.entries()).toHaveLength(2);
  });
  it("default (non-paid) mode still creates the ledger on first reserve (tests/scripted behavior unchanged)", () => {
    const p = join(mkdtempSync(join(tmpdir(), "apq-")), "l.jsonl");
    expect(new SpendLedger(p).reserve(base)).toMatch(/^res_/); expect(existsSync(p)).toBe(true);
  });
});

describe("R4: legacy ledgers written by old code after the import are detected", () => {
  it("a legacy line newer than the import → paid run refused (path reported); dry-run reports it", async () => {
    const r = repo(); const legacy = putLegacy(r.main, llmLine(0.5, new Date(Date.now() - 3_600_000)));
    prod(r.home, r.wt, [r.main]);
    expect((await run(["init-ledger"])).code).toBe(0);
    expect((await run([...LLM_ROUND, "--tc", "INJ-01-TC01", ...tmpOut()])).code).toBe(5); // imported, nothing new
    writeFileSync(legacy, readFileSync(legacy, "utf8") + llmLine(0.2, new Date(Date.now() + 1000))); // old code appends
    const x = await run([...LLM_ROUND, "--tc", "INJ-01-TC01", ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toContain(`legacy ledger ${legacy} changed after the import`);
    const d = await run([...LLM_ROUND, "--tc", "INJ-01-TC01", "--dry-run"]);
    expect(d.out).toMatch(/A real run would be refused:.*changed after the import/);
  });
  it("a non-empty legacy ledger that was never imported (new worktree / clone) → refused", async () => {
    const r = repo(); putLegacy(r.main, llmLine(0.5, new Date(Date.now() - 3_600_000)));
    prod(r.home, r.main, [r.main]);
    expect((await run(["init-ledger"])).code).toBe(0);
    const other = putLegacy(r.wt, llmLine(0.1, new Date(Date.now() - 7_200_000)));
    const x = await run([...LLM_ROUND, "--tc", "INJ-01-TC01", ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toContain(`legacy ledger ${other} was never imported`);
  });
  it("missing import record → refused", async () => {
    const r = repo(); putLegacy(r.main, llmLine(1)); prod(r.home, r.main, [r.main]);
    expect((await run(["init-ledger"])).code).toBe(0);
    unlinkSync(importMetaPath(r.home));
    const x = await run([...LLM_ROUND, "--tc", "INJ-01-TC01", ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/import record .* is missing/);
  });
});

describe("init-ledger import (never resets history)", () => {
  it("byte for byte (no newline added), legacy unchanged, refuses a second init; history counts", async () => {
    const r = repo();
    const content = llmLine(4.5) + JSON.stringify({ ts: new Date().toISOString(), kind: "other", costTwd: 100 }); // no trailing \n
    const legacy = putLegacy(r.main, content);
    prod(r.home, r.wt, [r.main]);
    const x = await run(["init-ledger"]);
    expect(x.code).toBe(0); expect(x.out).toMatch(/imported 2 lines from .*main\/\.agent-pay-qa\/spend-ledger\.jsonl .*byte for byte; legacy file left unchanged/);
    expect(readFileSync(r.ledger, "utf8")).toBe(content);
    expect(readFileSync(legacy, "utf8")).toBe(content);
    const y = await run([...LLM_ROUND, ...tmpOut()]);
    expect(y.code).toBe(2); expect(y.err).toMatch(/spent today US\$4\.5000/);
    const z = await run(["init-ledger"]);
    expect(z.code).toBe(2); expect(z.err).toMatch(/already exists; init-ledger never overwrites it/);
    expect(readFileSync(r.ledger, "utf8")).toBe(content);
  });
  it("identical legacy copies imported once; different → refused, nothing written; corrupt / symlinked legacy → refused", async () => {
    const r = repo(); const t = llmLine(1, new Date("2026-10-01T00:00:00Z"));
    putLegacy(r.main, t); putLegacy(r.wt, t); prod(r.home, r.wt, [r.main]);
    let x = await run(["init-ledger"]);
    expect(x.code).toBe(0); expect(x.out).toMatch(/identical legacy copy \(not imported twice\)/);
    expect(readFileSync(r.ledger, "utf8")).toBe(t);
    const r2 = repo(); putLegacy(r2.main, llmLine(1)); putLegacy(r2.wt, llmLine(2)); prod(r2.home, r2.wt, [r2.main]);
    x = await run(["init-ledger"]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/2 different legacy spend ledgers exist; merge them by hand first \(nothing was written\)/); expect(existsSync(r2.ledger)).toBe(false);
    const r3 = repo(); putLegacy(r3.main, llmLine(1) + JSON.stringify({ ts: "x", kind: "llm", costUsd: 1, costTwd: 32.16 }) + "\n"); prod(r3.home, r3.main, [r3.main]);
    x = await run(["init-ledger"]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/line 2 is corrupt \(unparseable ts/); expect(existsSync(r3.ledger)).toBe(false);
    const r4 = repo(); mkdirSync(join(r4.main, ".agent-pay-qa")); symlinkSync("/dev/null", join(r4.main, ".agent-pay-qa", "spend-ledger.jsonl")); prod(r4.home, r4.main, [r4.main]);
    x = await run(["init-ledger"]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/legacy spend ledger .* is a symlink/); expect(existsSync(r4.ledger)).toBe(false);
  });
  it("initLedger API: a ledger created concurrently is never clobbered", () => {
    const r = repo(); putLegacy(r.main, llmLine(1)); mkdirSync(join(r.home, ".agent-pay-qa"), { mode: 0o700 }); writeFileSync(r.ledger, "x", { mode: 0o600 });
    expect(() => initLedger({ home: r.home, cwd: r.main, startEmpty: false, knownRepos: [] })).toThrow(/already exists/);
    expect(readFileSync(r.ledger, "utf8")).toBe("x");
  });
});

describe("paid-run gating with the per-user ledger", () => {
  it("--spend-ledger override refused (dry-run reports it); missing ledger refused with init-ledger hint; L0-only needs nothing", async () => {
    const r = repo(); prod(r.home, r.main, []);
    let x = await run([...LLM_ROUND, ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/does not exist; .*run `agent-pay-qa init-ledger`/); expect(x.err).not.toMatch(/touch/);
    putLegacy(r.main, llmLine(1)); prod(r.home, r.main, [r.main]);
    x = await run([...LLM_RUN, ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/Legacy ledger\(s\) found .*: run `agent-pay-qa init-ledger` to import them/);
    const other = join(r.base, "o.jsonl"); writeFileSync(other, "");
    x = await run([...LLM_ROUND, "--spend-ledger", other, ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/cannot be overridden for real-LLM runs/);
    const d = await run([...LLM_ROUND, "--spend-ledger", other, "--dry-run"]);
    expect(d.out).toMatch(/A real run would be refused:.*cannot be overridden/);
    expect((await run([...LLM_ROUND, "--tc", "MAND-03-TC04", ...tmpOut()])).code).toBe(0);
    expect(existsSync(r.ledger)).toBe(false);
  });
});

describe("I2: costUsd / costTwd consistency", () => {
  for (const [label, o] of [
    ["llm costUsd 4.99 costTwd 0", { kind: "llm", costUsd: 4.99, costTwd: 0, fx: 32.16 }],
    ["costTwd != costUsd × fx", { kind: "llm", costUsd: 1, costTwd: 1, fx: 32.16 }],
    ["no fx, implied rate 1", { kind: "llm", costUsd: 1, costTwd: 1 }],
    ["costUsd 0 but costTwd 5", { kind: "llm", costUsd: 0, costTwd: 5, fx: 32.16 }],
  ] as const) {
    it(label, () => {
      const p = join(mkdtempSync(join(tmpdir(), "apq-")), "l.jsonl"); writeFileSync(p, JSON.stringify({ ts: new Date().toISOString(), ...o }) + "\n");
      expect(() => new SpendLedger(p).entries()).toThrow(/line 1 is corrupt \(costTwd/);
    });
  }
  it("legacy lines without fx at 32.16 and float rounding are accepted", () => {
    const p = join(mkdtempSync(join(tmpdir(), "apq-")), "l.jsonl");
    writeFileSync(p, JSON.stringify({ ts: new Date().toISOString(), kind: "llm", costUsd: 0.0123, costTwd: 0.0123 * 32.16 }) + "\n" + llmLine(0.1 + 0.2));
    expect(new SpendLedger(p).entries()).toHaveLength(2);
  });
});
