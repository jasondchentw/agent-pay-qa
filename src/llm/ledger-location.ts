import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { closeSync, constants as FS, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { inTestRunner } from "../test-context.js";
import { LedgerCorruptError, sha256Hex, validateLedgerText, writeIntegrityRecord } from "./spend.js";

/**
 * ONE spend ledger per OS user (Shelton r3 R1, 2026-10-19): <passwd home>/.agent-pay-qa/spend-ledger.jsonl.
 * The home comes from the system account (os.userInfo() → getpwuid), NOT $HOME, and the location does not depend on git,
 * so clones, nested `git init`, GIT_DIR and worktrees all share it. Legacy per-worktree ledgers
 * (<worktree>/.agent-pay-qa/spend-ledger.jsonl) are imported once by `init-ledger` and then watched (R4).
 */
export const LEGACY_REL = join(".agent-pay-qa", "spend-ledger.jsonl");
export const USER_DIR = ".agent-pay-qa";
export const KNOWN_REPOS = ["/workspace/agent-pay-qa"];
/**
 * Real (outer) OS user (Shelton r4 S1): paid runs execute in scripts/sandbox.sh (`unshare --user --map-root-user`), where
 * os.userInfo() is root:/root. Inside a user namespace /proc/self/uid_map gives the outer uid; its home comes from
 * /etc/passwd. Outside a namespace (identity map) os.userInfo() (getpwuid) is used. Never $HOME.
 */
export function outerUid(uidMap = "/proc/self/uid_map", inside = typeof process.getuid === "function" ? process.getuid() : -1): number {
  let text: string;
  try { text = readFileSync(uidMap, "utf8"); } catch { return inside; }
  const rows = text.trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number)).filter((r) => r.length === 3 && r.every(Number.isFinite));
  if (rows.length === 1 && rows[0]![0] === 0 && rows[0]![1] === 0 && rows[0]![2] === 4294967295) return inside; // initial namespace
  for (const [ins, out, n] of rows as [number, number, number][]) if (inside >= ins && inside < ins + n) return out + (inside - ins);
  throw new Error(`refusing: cannot map uid ${inside} to the outer user via ${uidMap}`);
}
export function passwdHome(uid: number, passwd = "/etc/passwd"): string {
  let text: string;
  try { text = readFileSync(passwd, "utf8"); } catch (e) { throw new Error(`refusing: cannot read ${passwd} to find the home of uid ${uid} (${(e as NodeJS.ErrnoException).code ?? "error"})`); }
  for (const line of text.split("\n")) { const f = line.split(":"); if (f.length >= 7 && Number(f[2]) === uid && f[5]) return f[5]; }
  throw new Error(`refusing: uid ${uid} has no entry in ${passwd}; cannot locate the per-user spend ledger`);
}
/**
 * Test-only ledger home (ledger isolation, 2026-10-19). Set by test/setup-hooks.ts to a fresh temp dir for every test file,
 * so EVERY consumer of systemHome() (CLI, init-ledger, legacy checks, direct calls in tests) resolves the per-user ledger
 * and import.json under that temp dir instead of the real <passwd home>/.agent-pay-qa.
 * Safety: settable only inside the test runner (inTestRunner(): VITEST=true AND vitest's worker object), only to an
 * absolute directory under os.tmpdir() that never overlaps the real system home; there is no route that does not require code injection. If it is ever found set outside the test runner,
 * systemHome() refuses instead of using it, so it can never point real (paid) runs at an empty ledger.
 */
let testLedgerHome: string | undefined;
export function __setTestLedgerHome(dir: string | undefined): void {
  if (!inTestRunner()) throw new Error("refusing: the test ledger home can only be set inside the test runner");
  if (dir !== undefined) {
    if (!isAbsolute(dir)) throw new Error(`refusing: test ledger home ${JSON.stringify(dir)} must be absolute`);
    const tmp = realpathSync(tmpdir()), real = realpathSync(dir);
    if (!(real + sep).startsWith(tmp + sep) || real === tmp) throw new Error(`refusing: test ledger home ${dir} must be a directory under ${tmp}`);
    let sysHome: string | undefined;
    try { sysHome = realpathSync(realSystemHome()); } catch { sysHome = undefined; }
    if (sysHome && (real === sysHome || (real + sep).startsWith(sysHome + sep) || (sysHome + sep).startsWith(real + sep))) {
      throw new Error(`refusing: test ledger home ${dir} must not be or overlap the real system home ${sysHome}`);
    }
  }
  testLedgerHome = dir;
}
/** the test ledger home in effect (undefined outside tests) */
export function testLedgerHomeInEffect(): string | undefined { return inTestRunner() ? testLedgerHome : undefined; }
/**
 * Low-1 (Shelton review of test-ledger-isolation): inside the test runner the real home is NEVER resolved implicitly. If no
 * test ledger home is set (e.g. a custom vitest config without test/setup-hooks.ts), systemHome() refuses (fail-closed)
 * instead of silently falling back to the real per-user ledger.
 * `allowRealHomeForPathOnly` is the explicit opt-out for code that only COMPUTES the real path (the production-resolution
 * test, the globalSetup guard's fingerprint list); it must never be used to open the ledger for writing. Outside the test
 * runner the flag changes nothing (production always resolves the real home).
 */
export function systemHome(opts: { allowRealHomeForPathOnly?: boolean } = {}): string {
  if (opts.allowRealHomeForPathOnly) return realSystemHome();
  if (testLedgerHome !== undefined) {
    if (!inTestRunner()) throw new Error("refusing: a test-only ledger home is set outside the test runner; the per-user spend ledger cannot be redirected");
    return testLedgerHome;
  }
  if (inTestRunner()) throw new Error("refusing: running inside the test runner with no test ledger home set (test/setup-hooks.ts not loaded?); the real per-user spend ledger is never used by tests");
  return realSystemHome();
}
function realSystemHome(): string {
  const inside = typeof process.getuid === "function" ? process.getuid() : -1;
  const outer = outerUid();
  if (outer !== inside) return passwdHome(outer);
  try { return userInfo().homedir; } catch (e) { throw new Error(`refusing: cannot look up the home of uid ${inside} from the system account database (${(e as Error).message}); cannot locate the per-user spend ledger`); }
}
export const userLedgerPath = (home: string) => join(home, USER_DIR, "spend-ledger.jsonl");
export const importMetaPath = (home: string) => join(home, USER_DIR, "import.json");
/**
 * Init marker (Shelton r5 T2, 2026-10-19): `<home>/.agent-pay-qa.initialized`, a sibling of the ledger directory, so
 * `rm -rf ~/.agent-pay-qa` does not remove it. Written by init-ledger, or on the first paid run of a ledger created before
 * the marker existed ("migrated"). init-ledger refuses to create a ledger while the marker exists (the ledger was lost, not
 * never made) unless REIMPORT_FLAG is given. Same home resolution as the ledger, so tests (temp home / decoy home) never
 * touch the real one.
 */
export const INIT_MARKER = ".agent-pay-qa.initialized";
export const initMarkerPath = (home: string) => join(home, INIT_MARKER);
export interface InitMarker { v: 1; ledger: string; initializedAt: string; how: "init-ledger" | "migrated"; integrity: boolean; history: { at: string; event: "init" | "reinit" | "migrated" }[] }
/** undefined if absent; a symlink, wrong owner/mode, or malformed marker fails closed (never treated as "absent") */
export function readInitMarker(home: string): InitMarker | undefined {
  const p = initMarkerPath(home);
  const st = secureLedgerState(home, p);
  if (st.kind === "missing") return undefined;
  if (st.kind === "bad") throw new Error(`refusing: init marker ${p}: ${st.why}; fix it by hand (it records that this user's spend ledger was initialised)`);
  let m: Partial<InitMarker>;
  try { m = JSON.parse(readFileSync(p, "utf8")) as Partial<InitMarker>; } catch { m = {}; }
  if (m.v !== 1 || typeof m.initializedAt !== "string" || !Array.isArray(m.history)) throw new Error(`refusing: init marker ${p} is malformed; fix it by hand (it records that this user's spend ledger was initialised)`);
  return m as InitMarker;
}
/** atomic replace (temp file in the home, O_EXCL + O_NOFOLLOW, 0600, fsync, rename) */
export function writeInitMarker(home: string, m: InitMarker): void {
  const p = initMarkerPath(home), tmp = join(home, `${INIT_MARKER}.tmp-${process.pid}-${randomUUID()}`);
  const fd = openSync(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
  try { writeSync(fd, JSON.stringify(m, null, 2) + "\n"); fsyncSync(fd); } catch (e) { closeSync(fd); try { unlinkSync(tmp); } catch { /* gone */ } throw e; }
  closeSync(fd);
  try { renameSync(tmp, p); } catch (e) { try { unlinkSync(tmp); } catch { /* gone */ } throw e; }
}

/** git with every GIT_* variable removed (GIT_DIR / GIT_COMMON_DIR / GIT_WORK_TREE … cannot redirect it) */
function git(cwd: string, args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}
/** worktree roots of the repo containing `cwd` (main + linked); [] outside a repo */
export function worktreeRoots(cwd: string): string[] {
  try { return git(cwd, ["worktree", "list", "--porcelain"]).split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length)); } catch { return []; }
}

const uid = () => (typeof process.getuid === "function" ? process.getuid() : -1);
/**
 * R2: every path component from the home directory down to the ledger must be a real directory (no symlink) owned by
 * this user and not group/other-writable; the ledger itself a regular file owned by this user.
 */
export function secureLedgerState(home: string, path: string): { kind: "missing" | "file" } | { kind: "bad"; why: string } {
  const rel = relative(home, path);
  if (rel.startsWith("..") || resolve(home, rel) !== resolve(path)) return { kind: "bad", why: `is not under the user's home ${home}` };
  const parts = rel.split(sep);
  let cur = home;
  for (let i = -1; i < parts.length; i++) {
    if (i >= 0) cur = join(cur, parts[i]!);
    const last = i === parts.length - 1;
    let st;
    try { st = lstatSync(cur); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT" && i >= 0) return { kind: "missing" };
      return { kind: "bad", why: `cannot stat ${cur} (${(e as NodeJS.ErrnoException).code ?? "error"})` };
    }
    if (st.isSymbolicLink()) return { kind: "bad", why: `${cur} is a symlink (not allowed)` };
    if (uid() >= 0 && st.uid !== uid()) return { kind: "bad", why: `${cur} is not owned by uid ${uid()}` };
    if (!last) {
      if (!st.isDirectory()) return { kind: "bad", why: `${cur} is not a directory` };
      if (st.mode & 0o022) return { kind: "bad", why: `${cur} is group/other-writable` };
    } else {
      if (st.isDirectory()) return { kind: "bad", why: `${cur} is a directory, not a file` };
      if (!st.isFile()) return { kind: "bad", why: `${cur} is not a regular file` };
      if (st.mode & 0o077) return { kind: "bad", why: `${cur} has mode ${(st.mode & 0o777).toString(8)} (must be 0600)` };
    }
  }
  return { kind: "file" };
}

/** lstat-only state of a legacy ledger file */
export function plainFileState(p: string): "missing" | "file" | string {
  try { const st = lstatSync(p); return st.isSymbolicLink() ? "is a symlink" : st.isDirectory() ? "is a directory" : st.isFile() ? "file" : "is not a regular file"; } catch { return "missing"; }
}
/** legacy per-worktree ledgers: every worktree of the known repos + of cwd's repo + cwd itself */
export function legacyLedgers(cwd: string, knownRepos = KNOWN_REPOS): string[] {
  const roots = new Set<string>([cwd]);
  for (const r of [...knownRepos, cwd]) for (const w of worktreeRoots(r)) roots.add(w);
  return [...roots].map((r) => join(r, LEGACY_REL)).filter((p) => plainFileState(p) !== "missing");
}

export interface ImportMeta { importedAt: string; sources: { path: string; lines: number; size: number; sha256: string }[]; startedEmpty: boolean; history?: { importedAt: string; reimport: boolean }[] }
export interface InitResult { path: string; meta: ImportMeta; identicalDuplicates: string[] }
const sha = (t: string) => createHash("sha256").update(t).digest("hex");

function mkdirSecure(dir: string): void {
  try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
}
function writeExclusive(path: string, text: string): void {
  const fd = openSync(path, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
  try { if (text) writeSync(fd, text); if (uid() >= 0 && fstatSync(fd).uid !== uid()) throw new Error(`refusing: ${path} not owned by uid ${uid()}`); } finally { closeSync(fd); }
}

/**
 * Create the per-user ledger. NEVER resets history: legacy ledgers are validated line by line and copied byte for byte (the
 * legacy files are only read). Refuses if the ledger exists, if a legacy ledger is a symlink / not a regular file / corrupt,
 * if several legacy ledgers differ, if none is found without --start-empty, or if one is found with --start-empty.
 */
export const REIMPORT_FLAG = "--reimport-i-understand-spend-reset";
export function initLedger(o: { home: string; cwd: string; startEmpty: boolean; reimport?: boolean; knownRepos?: string[]; now?: () => Date }): InitResult {
  const path = userLedgerPath(o.home);
  const st = secureLedgerState(o.home, path);
  if (st.kind === "file") throw new Error(`refusing: spend ledger ${path} already exists; init-ledger never overwrites it`);
  if (st.kind === "bad") throw new Error(`refusing: spend ledger ${path}: ${st.why}`);
  // T2: the marker outside ~/.agent-pay-qa survives `rm -rf ~/.agent-pay-qa`: a ledger existed before and was lost
  // (when the directory itself is still there, the S5 check below reports it, with the import history)
  const marker = readInitMarker(o.home);
  if (marker && !o.reimport && plainFileState(join(o.home, USER_DIR)) === "missing") {
    const when = marker.history.map((h) => `${h.event} ${h.at}`).join(", ") || marker.initializedAt;
    throw new Error(`refusing: spend ledger ${path} is missing, but ${initMarkerPath(o.home)} shows this user's ledger was already initialised (${when}). The ledger was probably deleted (e.g. \`rm -rf ~/${USER_DIR}\`). Re-initialising would RESET recorded spend (today's and the 90-day total) to the legacy snapshot or to zero, so the caps would stop counting it; nothing was written. Restore ${join(o.home, USER_DIR)} from a backup if you can. If you really mean to start over, run \`agent-pay-qa init-ledger ${REIMPORT_FLAG}\` (see docs/llm-cost.md, "Re-initialising")`);
  }
  // S5: the ledger directory already exists (a ledger or import record was there and got deleted): re-initialising would
  // replace the newer history with the legacy snapshot / nothing. Only with the explicit flag, and loudly.
  const dir = join(o.home, USER_DIR);
  let previous: ImportMeta["history"] = [];
  if (plainFileState(dir) !== "missing") {
    try { const m = JSON.parse(readFileSync(importMetaPath(o.home), "utf8")) as ImportMeta; previous = [...(m.history ?? []), { importedAt: m.importedAt, reimport: false }]; } catch { /* record gone too */ }
    if (!o.reimport) throw new Error(`refusing: ${dir} already exists (a previous ledger${previous.length ? ` imported at ${previous.map((h) => h.importedAt).join(", ")}` : ""} was deleted?). Re-initialising would RESET recorded spend to the legacy snapshot or to zero. If you really mean it, run \`agent-pay-qa init-ledger ${REIMPORT_FLAG}\` (see docs/llm-cost.md)`);
    for (const f of [importMetaPath(o.home)]) if (plainFileState(f) !== "missing") throw new Error(`refusing: ${f} still exists; move it away by hand before re-importing`);
  }
  const legacy = legacyLedgers(o.cwd, o.knownRepos).map((p) => {
    const s = plainFileState(p);
    if (s !== "file") throw new LedgerCorruptError(`refusing: legacy spend ledger ${p} ${s}; not imported`);
    const text = readFileSync(p, "utf8");
    return { path: p, text, lines: validateLedgerText(text, p), size: Buffer.byteLength(text), sha256: sha(text) };
  });
  if (legacy.length === 0 && !o.startEmpty) throw new Error("refusing: no legacy spend ledger found (searched the worktrees of " + [...(o.knownRepos ?? KNOWN_REPOS), o.cwd].join(", ") + "). If you are sure no LLM spend was ever recorded for this user, run `agent-pay-qa init-ledger --start-empty`");
  if (legacy.length > 0 && o.startEmpty) throw new Error(`refusing: --start-empty given but legacy spend ledger(s) exist (${legacy.map((l) => l.path).join(", ")}); run init-ledger without --start-empty to import them`);
  const distinct = [...new Map(legacy.map((l) => [l.sha256, l])).values()];
  if (distinct.length > 1) throw new Error(`refusing: ${distinct.length} different legacy spend ledgers exist; merge them by hand first (nothing was written):\n` + legacy.map((l) => `  ${l.path}: ${l.lines} lines, sha256 ${l.sha256.slice(0, 16)}`).join("\n"));
  const src = distinct[0];
  mkdirSecure(join(o.home, USER_DIR));
  const again = secureLedgerState(o.home, path); // re-check the directory we may have just created
  if (again.kind === "bad") throw new Error(`refusing: spend ledger ${path}: ${again.why}`);
  const meta: ImportMeta = { importedAt: (o.now ?? (() => new Date()))().toISOString(), sources: legacy.map((l) => ({ path: l.path, lines: l.lines, size: l.size, sha256: l.sha256 })), startedEmpty: !src, history: [...(previous ?? []), ...(o.reimport ? [{ importedAt: "(this import)", reimport: true }] : [])] };
  writeExclusive(path, src ? src.text : ""); // byte for byte (no newline added; later appends add a separator if needed)
  writeExclusive(importMetaPath(o.home), JSON.stringify(meta, null, 2) + "\n");
  // T1: integrity baseline of the bytes just written; T2: the marker (kept history on a deliberate re-init)
  const bytes = Buffer.from(src ? src.text : "", "utf8");
  writeIntegrityRecord(path, { v: 1, size: bytes.length, sha256: sha256Hex(bytes), updatedAt: meta.importedAt, history: [{ at: meta.importedAt, event: "recorded", size: bytes.length }] });
  writeInitMarker(o.home, { v: 1, ledger: path, initializedAt: marker?.initializedAt ?? meta.importedAt, how: marker?.how ?? "init-ledger", integrity: true,
    history: [...(marker?.history ?? []), { at: meta.importedAt, event: (marker || o.reimport ? "reinit" : "init") as "reinit" | "init" }].slice(-20) });
  return { path, meta, identicalDuplicates: legacy.filter((l) => src && l !== src && l.sha256 === src.sha256).map((l) => l.path) };
}

/**
 * R4: old code in other worktrees still writes legacy ledgers. A paid run refuses if a legacy ledger was never imported
 * (and is non-empty), or has a line newer than the import time, so spend recorded there cannot be hidden.
 */
export function legacyProblems(home: string, cwd: string, knownRepos = KNOWN_REPOS, now = new Date()): string[] {
  const mp = importMetaPath(home);
  const st = secureLedgerState(home, mp); // S4: no symlink, regular file, owner, 0600, secure dir chain
  if (st.kind === "missing") return [`import record ${mp} is missing`];
  if (st.kind === "bad") return [`import record ${mp}: ${st.why}`];
  let meta: ImportMeta;
  try { meta = JSON.parse(readFileSync(mp, "utf8")) as ImportMeta; } catch { return [`import record ${mp} is unreadable`]; }
  const t0 = Date.parse(meta.importedAt);
  if (!Number.isFinite(t0) || !Array.isArray(meta.sources)) return [`import record ${mp} is malformed`];
  if (t0 > now.getTime() + 60_000) return [`import record ${mp} has importedAt ${meta.importedAt} in the future`];
  const out: string[] = [];
  for (const p of legacyLedgers(cwd, knownRepos)) {
    const s = plainFileState(p);
    if (s !== "file") { out.push(`legacy ledger ${p} ${s}`); continue; }
    const text = readFileSync(p, "utf8");
    const rec = meta.sources.find((x) => resolve(x.path) === resolve(p));
    if (rec) {
      if (Buffer.byteLength(text) !== rec.size || sha(text) !== rec.sha256) out.push(`legacy ledger ${p} changed after the import at ${meta.importedAt} (size/sha256 differ)`);
    } else if (text.trim()) out.push(`legacy ledger ${p} was never imported`);
  }
  return out;
}
export { dirname };
