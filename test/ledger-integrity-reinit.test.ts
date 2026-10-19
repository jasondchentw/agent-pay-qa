import { execFileSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, ftruncateSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { __testHooks, main } from "../src/cli.js";
import { INIT_MARKER, initLedger, initMarkerPath, readInitMarker, REIMPORT_FLAG, USER_DIR, userLedgerPath } from "../src/llm/ledger-location.js";
import { integrityPath, LedgerIntegrityError, readIntegrityRecord, REHASH_FLAG, sha256Hex, SpendLedger } from "../src/llm/spend.js";
import { canSandbox, inDecoySandbox, makeDecoy, REAL_HOME } from "./fixtures/decoy-home.js";
import { guardedPaths } from "./global-ledger-guard.js";

/**
 * Shelton r5 T1 / T2 (2026-10-19). T1: an in-place, same-length rewrite of the ledger is refused (integrity sidecar
 * <ledger>.integrity.json, checked and updated under the ledger lock). T2: after `rm -rf ~/.agent-pay-qa`, init-ledger
 * refuses (marker <home>/.agent-pay-qa.initialized) unless the explicit re-import flag is given.
 * Every home here is a throwaway dir under TMPDIR (or the decoy home in a namespace); the real files are never touched
 * (test/global-ledger-guard.ts fingerprints the real ledger, import.json, sidecar and marker paths).
 */
const KEY = ["sk", "ant", "test"].join("-");
const env = () => ({ ANTHROPIC_API_KEY: KEY, APQA_GUARD_STATE: join(mkdtempSync(join(tmpdir(), "apq-g-")), "missing.json") });
const PAID_ROUND = ["round", "--adapter", "anthropic:claude-haiku-5-5", "--no-count-tokens", "true", "--tc", "INJ-01-TC01"];
const tmpOut = () => ["--out", mkdtempSync(join(tmpdir(), "apq-o-")), "--trace-dir", mkdtempSync(join(tmpdir(), "apq-t-"))];
const RES = { worstUsd: 0.01, fx: 32.16, dailyCapUsd: 5, totalCapTwd: 10_000 };
const saved = { ...__testHooks };
afterEach(() => { Object.assign(__testHooks, saved); vi.restoreAllMocks(); });

function freshHome(init = true) {
  const base = mkdtempSync(join(tmpdir(), "apq-int-"));
  const home = join(base, "home"); mkdirSync(home, { mode: 0o700 });
  const cwd = join(base, "cwd"); mkdirSync(cwd);
  if (init) initLedger({ home, cwd, startEmpty: true, knownRepos: [] });
  Object.assign(__testHooks, { allowSpendLedgerOverride: false, missingLedgerIsEmpty: false, home, cwd, knownRepos: [] });
  return { home, cwd, ledger: userLedgerPath(home), sidecar: integrityPath(userLedgerPath(home)), marker: initMarkerPath(home) };
}
/** paid-mode ledger object, as armPaidLedger builds it */
function armed(home: string, requireRecord = true) {
  const l = new SpendLedger(userLedgerPath(home));
  l.pin(home);
  l.enableIntegrity({ requireRecord });
  return l;
}
async function run(argv: string[]) {
  const out: string[] = [], errs: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("network must not be used"); });
  const sp = vi.spyOn(process.stderr, "write").mockImplementation((s) => { errs.push(String(s)); return true; });
  let code: number;
  try { code = await main(argv, env(), (s) => { out.push(s); }); } finally { sp.mockRestore(); }
  return { code, out: out.join(""), err: errs.join("") };
}
const snap = (p: string) => (existsSync(p) ? { sha: sha256Hex(readFileSync(p)), size: statSync(p).size, mtime: statSync(p).mtimeMs } : "absent");
/** same-length in-place rewrite of the first occurrence of `from` (no truncate, no new inode) */
function rewriteInPlace(path: string, from: string, to: string) {
  expect(to.length).toBe(from.length);
  const text = readFileSync(path, "utf8"), at = Buffer.byteLength(text.slice(0, text.indexOf(from)));
  expect(text.includes(from)).toBe(true);
  const fd = openSync(path, "r+"); try { writeSync(fd, to, at); } finally { closeSync(fd); }
}

describe("T1: content integrity record", () => {
  it("init-ledger writes the baseline; normal reserve / settle / append keep it current (several ledger objects)", () => {
    const h = freshHome();
    expect(readIntegrityRecord(h.ledger)).toMatchObject({ v: 1, size: 0, sha256: sha256Hex("") });
    expect(lstatSync(h.sidecar).mode & 0o777).toBe(0o600);
    const a = armed(h.home);
    for (let i = 0; i < 3; i++) { const id = a.reserve(RES); a.settle(id, { costUsd: 0.004, fx: 32.16, inputTokens: 10, outputTokens: 5 }); }
    a.append({ kind: "other", costTwd: 12, note: "domain" });
    const b = armed(h.home); // a second process / run on the same ledger
    b.reserve(RES);
    const bytes = readFileSync(h.ledger), rec = readIntegrityRecord(h.ledger)!;
    expect(rec.size).toBe(bytes.length);
    expect(rec.sha256).toBe(sha256Hex(bytes));
    expect(b.entries()).toHaveLength(8);
    expect(b.lastIntegrityEvent).toBe("appended");
  });

  it("same-length in-place rewrite (a back-dated ts hides spend from the 90-day window) → refused, nothing written", () => {
    const h = freshHome();
    armed(h.home).reserve(RES);
    const year = readFileSync(h.ledger, "utf8").match(/"ts":"(\d{4})-/)![1]!;
    rewriteInPlace(h.ledger, `"ts":"${year}-`, `"ts":"${Number(year) - 1}-`);
    const before = [snap(h.ledger), snap(h.sidecar)];
    expect(() => armed(h.home)).toThrow(LedgerIntegrityError);
    expect(() => armed(h.home)).toThrow(/was modified in place: its first \d+ bytes no longer match the integrity record .*\.integrity\.json.*nothing was run.*ledger-rehash --accept-ledger-edit/);
    expect([snap(h.ledger), snap(h.sidecar)]).toEqual(before);
  });

  it("rewrite mid-run (after the run armed the ledger) → the next reserve() refuses and writes nothing", () => {
    const h = freshHome();
    const l = armed(h.home);
    l.reserve(RES);
    rewriteInPlace(h.ledger, '"costUsd":0.01', '"costUsd":0.00');
    const before = snap(h.ledger);
    expect(() => l.reserve(RES)).toThrow(/modified in place/);
    expect(snap(h.ledger)).toEqual(before);
  });

  it("truncated (shorter than recorded) → refused on the next run", () => {
    const h = freshHome();
    armed(h.home).reserve(RES);
    const fd = openSync(h.ledger, "r+"); try { ftruncateSync(fd, 10); } finally { closeSync(fd); }
    expect(() => armed(h.home)).toThrow(/is shorter \(10 bytes\) than its integrity record .*recorded spend was removed/);
  });

  it("lines appended without updating the record (older code in another worktree) are accepted and folded in", () => {
    const h = freshHome();
    armed(h.home).reserve(RES);
    appendFileSync(h.ledger, JSON.stringify({ ts: new Date().toISOString(), kind: "other", costTwd: 5 }) + "\n");
    const l = armed(h.home);
    expect(l.lastIntegrityEvent).toBe("appended");
    expect(readIntegrityRecord(h.ledger)!.size).toBe(statSync(h.ledger).size);
  });

  it("migration: a ledger without a record gets one on the first locked open; the ledger itself is not written", () => {
    const h = freshHome();
    armed(h.home).reserve(RES);
    unlinkSync(h.sidecar); unlinkSync(h.marker); // = a ledger made before this change
    const before = snap(h.ledger);
    const l = armed(h.home, false);
    expect(l.lastIntegrityEvent).toBe("recorded");
    expect(snap(h.ledger)).toEqual(before);
    expect(readIntegrityRecord(h.ledger)).toMatchObject({ size: statSync(h.ledger).size, sha256: sha256Hex(readFileSync(h.ledger)), history: [{ event: "recorded" }] });
  });

  it("record missing while the marker says one is kept → refused (no silent re-record); malformed / symlinked record → refused", () => {
    const h = freshHome();
    unlinkSync(h.sidecar);
    expect(() => armed(h.home, true)).toThrow(/integrity record .* is missing, but the init marker says one has been kept/);
    expect(existsSync(h.sidecar)).toBe(false);
    writeFileSync(h.sidecar, "{not json", { mode: 0o600 });
    expect(() => armed(h.home)).toThrow(/integrity record .* is malformed/);
    unlinkSync(h.sidecar); symlinkSync("/dev/null", h.sidecar);
    expect(() => armed(h.home)).toThrow(/integrity record .* is a symlink/);
  });

  it("CLI: tampered ledger → paid round exit 2, dry-run reports it (exit 0); ledger-rehash needs the flag, then the round passes", async () => {
    const h = freshHome();
    expect((await run([...PAID_ROUND, ...tmpOut()])).code).toBe(5); // all ledger and cost gates passed; stops at the firewall preflight
    armed(h.home).append({ kind: "other", costTwd: 40, note: "gift" });
    rewriteInPlace(h.ledger, '"costTwd":40', '"costTwd":10');
    const before = [snap(h.ledger), snap(h.sidecar)];
    let x = await run([...PAID_ROUND, ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/was modified in place/);
    x = await run([...PAID_ROUND, "--dry-run", ...tmpOut()]);
    expect(x.code).toBe(0); expect(x.out).toMatch(/A real run would be refused:.*was modified in place/);
    expect([snap(h.ledger), snap(h.sidecar)]).toEqual(before);
    expect((await run(["ledger-rehash"])).code).toBe(2);
    expect((await run(["ledger-rehash", "--yes"])).code).toBe(2);
    expect([snap(h.ledger), snap(h.sidecar)]).toEqual(before);
    x = await run(["ledger-rehash", REHASH_FLAG]);
    expect(x.code, x.err).toBe(0);
    expect(x.err).toMatch(/WARNING: --accept-ledger-edit/);
    expect(x.out).toMatch(/integrity record .* updated: 1 lines/);
    expect(snap(h.ledger)).toEqual(before[0]); // rehash never writes the ledger
    expect(readIntegrityRecord(h.ledger)!.history!.at(-1)).toMatchObject({ event: "rehash", previousSha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect((await run([...PAID_ROUND, ...tmpOut()])).code).toBe(5);
  });

  it("CLI migration: a pre-existing install (no record, no marker) gets both on its first paid run; nothing else changes", async () => {
    const h = freshHome();
    armed(h.home).reserve(RES);
    unlinkSync(h.sidecar); unlinkSync(h.marker);
    const before = snap(h.ledger);
    const x = await run([...PAID_ROUND, ...tmpOut()]);
    expect(x.code, x.err).toBe(5);
    expect(x.err).toMatch(/no integrity record yet; recorded the current content as the baseline/);
    expect(x.err).toMatch(/created the init marker .*\.agent-pay-qa\.initialized/);
    expect(snap(h.ledger)).toEqual(before);
    expect(readInitMarker(h.home)).toMatchObject({ how: "migrated", integrity: true, history: [{ event: "migrated" }] });
    unlinkSync(h.sidecar); // from now on a missing record is refused
    const y = await run([...PAID_ROUND, ...tmpOut()]);
    expect(y.code).toBe(2); expect(y.err).toMatch(/integrity record .* is missing, but the init marker says one has been kept/);
  });
});

describe("T2: init marker outside ~/.agent-pay-qa", () => {
  it("init-ledger writes the marker next to (not inside) the ledger directory, 0600, in the TEST home", async () => {
    const h = freshHome(false);
    expect((await run(["init-ledger", "--start-empty"])).code).toBe(0);
    expect(dirname(h.marker)).toBe(h.home);
    expect(h.marker.startsWith(join(h.home, USER_DIR) + "/")).toBe(false);
    expect(lstatSync(h.marker).mode & 0o777).toBe(0o600);
    expect(readInitMarker(h.home)).toMatchObject({ v: 1, ledger: h.ledger, how: "init-ledger", integrity: true, history: [{ event: "init" }] });
  });

  it("rm -rf ~/.agent-pay-qa → init-ledger refused (also with --start-empty), nothing created; the explicit flag works, loudly", async () => {
    const h = freshHome();
    armed(h.home).reserve(RES);
    rmSync(join(h.home, USER_DIR), { recursive: true });
    for (const argv of [["init-ledger"], ["init-ledger", "--start-empty"]]) {
      const x = await run(argv);
      expect(x.code).toBe(2);
      expect(x.err).toMatch(/spend ledger .* is missing, but .*\.agent-pay-qa\.initialized shows this user's ledger was already initialised \(init .*\)\. The ledger was probably deleted .*would RESET recorded spend.*nothing was written.*init-ledger --reimport-i-understand-spend-reset/);
      expect(existsSync(join(h.home, USER_DIR))).toBe(false);
    }
    const paid = await run([...PAID_ROUND, ...tmpOut()]);
    expect(paid.code).toBe(2); expect(paid.err).toMatch(/does not exist/); // and no paid run without a ledger
    const y = await run(["init-ledger", "--start-empty", REIMPORT_FLAG]);
    expect(y.code, y.err).toBe(0);
    expect(y.err).toMatch(/WARNING: --reimport-i-understand-spend-reset/);
    expect(readInitMarker(h.home)!.history.map((e) => e.event)).toEqual(["init", "reinit"]);
    expect(readIntegrityRecord(h.ledger)).toMatchObject({ size: 0 });
    expect((await run([...PAID_ROUND, ...tmpOut()])).code).toBe(5);
  });

  it("a symlinked or malformed marker fails closed (init-ledger and paid run)", async () => {
    const h = freshHome(false);
    symlinkSync("/dev/null", h.marker);
    let x = await run(["init-ledger", "--start-empty"]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/init marker .*is a symlink/);
    unlinkSync(h.marker); writeFileSync(h.marker, "[]", { mode: 0o600 });
    x = await run(["init-ledger", "--start-empty"]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/init marker .* is malformed/);
    expect(existsSync(h.ledger)).toBe(false);
  });

  it("the real sidecar and marker paths are under the global guard, and are never what tests resolve", () => {
    const g = guardedPaths();
    expect(g).toContain(join(REAL_HOME, INIT_MARKER));
    expect(g).toContain(integrityPath(userLedgerPath(REAL_HOME)));
    const h = freshHome(false);
    expect(h.marker).not.toBe(join(REAL_HOME, INIT_MARKER));
  });

  describe.skipIf(!canSandbox)("built CLI, no test hooks, decoy home bound over the real home (production paths)", () => {
    let dist = "";
    beforeAll(() => {
      const out = mkdtempSync(join(tmpdir(), "apq-dist-"));
      execFileSync(join(process.cwd(), "node_modules", ".bin", "tsc"), ["-p", "tsconfig.json", "--outDir", join(out, "dist")], { cwd: process.cwd() });
      symlinkSync(join(process.cwd(), "node_modules"), join(out, "node_modules"));
      writeFileSync(join(out, "package.json"), JSON.stringify({ type: "module" }));
      dist = join(out, "dist", "cli.js");
    }, 60_000);
    it("init → rm -rf ~/.agent-pay-qa → init refused → explicit flag; the marker lands in the decoy", () => {
      const d = makeDecoy();
      const cwd = mkdtempSync(join(tmpdir(), "apq-cwd-"));
      const p = inDecoySandbox(d, [
        `cd ${cwd}`,
        `node ${dist} init-ledger --start-empty`,
        `test -f ${REAL_HOME}/${INIT_MARKER}`,
        `rm -rf ${REAL_HOME}/${USER_DIR}`,
        `set +e; node ${dist} init-ledger --start-empty; echo "REINIT_EXIT=$?"; set -e`,
        `test ! -e ${REAL_HOME}/${USER_DIR}`,
        `node ${dist} init-ledger --start-empty ${REIMPORT_FLAG}`,
      ], { APQA_GUARD_STATE: "/nonexistent" });
      expect(p.status, p.stdout + p.stderr).toBe(0);
      expect(p.stdout).toMatch(/REINIT_EXIT=2/);
      expect(p.stderr).toMatch(/already initialised .*init-ledger --reimport-i-understand-spend-reset/);
      expect(p.stderr).toMatch(/WARNING: --reimport-i-understand-spend-reset/);
      expect(readInitMarker(d.home)!.history.map((e) => e.event)).toEqual(["init", "reinit"]); // decoy, not the real home
      expect(existsSync(integrityPath(userLedgerPath(d.home)))).toBe(true);
    }, 120_000);
  });
});
