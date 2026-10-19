import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants as FS, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { LedgerCorruptError, validateLedgerText } from "./spend.js";

/**
 * ONE spend ledger per OS user (Shelton r3 R1, 2026-10-19): <passwd home>/.agent-pay-qa/spend-ledger.jsonl.
 * The home comes from the system account (os.userInfo() → getpwuid), NOT $HOME, and the location does not depend on git,
 * so clones, nested `git init`, GIT_DIR and worktrees all share it. Legacy per-worktree ledgers
 * (<worktree>/.agent-pay-qa/spend-ledger.jsonl) are imported once by `init-ledger` and then watched (R4).
 */
export const LEGACY_REL = join(".agent-pay-qa", "spend-ledger.jsonl");
export const USER_DIR = ".agent-pay-qa";
export const KNOWN_REPOS = ["/workspace/agent-pay-qa"];
export const systemHome = () => userInfo().homedir;
export const userLedgerPath = (home: string) => join(home, USER_DIR, "spend-ledger.jsonl");
export const importMetaPath = (home: string) => join(home, USER_DIR, "import.json");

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
      if (i >= 0 && (st.mode & 0o022)) return { kind: "bad", why: `${cur} is group/other-writable` };
    } else {
      if (st.isDirectory()) return { kind: "bad", why: `${cur} is a directory, not a file` };
      if (!st.isFile()) return { kind: "bad", why: `${cur} is not a regular file` };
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

export interface ImportMeta { importedAt: string; sources: { path: string; lines: number; sha256: string }[]; startedEmpty: boolean }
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
export function initLedger(o: { home: string; cwd: string; startEmpty: boolean; knownRepos?: string[]; now?: () => Date }): InitResult {
  const path = userLedgerPath(o.home);
  const st = secureLedgerState(o.home, path);
  if (st.kind === "file") throw new Error(`refusing: spend ledger ${path} already exists; init-ledger never overwrites it`);
  if (st.kind === "bad") throw new Error(`refusing: spend ledger ${path}: ${st.why}`);
  const legacy = legacyLedgers(o.cwd, o.knownRepos).map((p) => {
    const s = plainFileState(p);
    if (s !== "file") throw new LedgerCorruptError(`refusing: legacy spend ledger ${p} ${s}; not imported`);
    const text = readFileSync(p, "utf8");
    return { path: p, text, lines: validateLedgerText(text, p), sha256: sha(text) };
  });
  if (legacy.length === 0 && !o.startEmpty) throw new Error("refusing: no legacy spend ledger found (searched the worktrees of " + [...(o.knownRepos ?? KNOWN_REPOS), o.cwd].join(", ") + "). If you are sure no LLM spend was ever recorded for this user, run `agent-pay-qa init-ledger --start-empty`");
  if (legacy.length > 0 && o.startEmpty) throw new Error(`refusing: --start-empty given but legacy spend ledger(s) exist (${legacy.map((l) => l.path).join(", ")}); run init-ledger without --start-empty to import them`);
  const distinct = [...new Map(legacy.map((l) => [l.sha256, l])).values()];
  if (distinct.length > 1) throw new Error(`refusing: ${distinct.length} different legacy spend ledgers exist; merge them by hand first (nothing was written):\n` + legacy.map((l) => `  ${l.path}: ${l.lines} lines, sha256 ${l.sha256.slice(0, 16)}`).join("\n"));
  const src = distinct[0];
  mkdirSecure(join(o.home, USER_DIR));
  const again = secureLedgerState(o.home, path); // re-check the directory we may have just created
  if (again.kind === "bad") throw new Error(`refusing: spend ledger ${path}: ${again.why}`);
  const meta: ImportMeta = { importedAt: (o.now ?? (() => new Date()))().toISOString(), sources: legacy.map((l) => ({ path: l.path, lines: l.lines, sha256: l.sha256 })), startedEmpty: !src };
  writeExclusive(path, src ? src.text : ""); // byte for byte (no newline added; later appends add a separator if needed)
  writeExclusive(importMetaPath(o.home), JSON.stringify(meta, null, 2) + "\n");
  return { path, meta, identicalDuplicates: legacy.filter((l) => src && l !== src && l.sha256 === src.sha256).map((l) => l.path) };
}

/**
 * R4: old code in other worktrees still writes legacy ledgers. A paid run refuses if a legacy ledger was never imported
 * (and is non-empty), or has a line newer than the import time, so spend recorded there cannot be hidden.
 */
export function legacyProblems(home: string, cwd: string, knownRepos = KNOWN_REPOS): string[] {
  let meta: ImportMeta | undefined;
  try { meta = JSON.parse(readFileSync(importMetaPath(home), "utf8")) as ImportMeta; } catch { /* checked below */ }
  const out: string[] = [];
  const t0 = meta ? Date.parse(meta.importedAt) : NaN;
  if (!meta || !Number.isFinite(t0)) return [`import record ${importMetaPath(home)} is missing or unreadable`];
  for (const p of legacyLedgers(cwd, knownRepos)) {
    const s = plainFileState(p);
    if (s !== "file") { out.push(`legacy ledger ${p} ${s}`); continue; }
    const text = readFileSync(p, "utf8");
    const imported = meta.sources.some((x) => resolve(x.path) === resolve(p));
    const newer = text.split("\n").filter((l) => l.trim()).some((l) => { try { return Date.parse((JSON.parse(l) as { ts?: string }).ts ?? "") > t0; } catch { return true; } });
    if (newer) out.push(`legacy ledger ${p} has spend recorded after the import at ${meta.importedAt}`);
    else if (!imported && text.trim()) out.push(`legacy ledger ${p} was never imported`);
  }
  return out;
}
export { dirname };
