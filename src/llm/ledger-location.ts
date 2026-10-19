import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { LedgerCorruptError, validateLedgerText } from "./spend.js";

/**
 * ONE spend ledger for every worktree of the repo (Shelton r2 N1, 2026-10-19): <git common dir>/agent-pay-qa/spend-ledger.jsonl.
 * The legacy cwd-relative ledger (<worktree>/.agent-pay-qa/spend-ledger.jsonl) gave each worktree its own caps.
 * Paid runs refuse a symlink / non-regular ledger and a missing one (create it with `agent-pay-qa init-ledger`).
 */
export const LEGACY_REL = join(".agent-pay-qa", "spend-ledger.jsonl");
export const SHARED_REL = join("agent-pay-qa", "spend-ledger.jsonl");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}
/** absolute git common dir (shared by all worktrees); throws a clean error outside a git repo */
export function gitCommonDir(cwd: string): string {
  let out: string;
  try { out = git(cwd, ["rev-parse", "--git-common-dir"]); } catch { throw new Error(`refusing: ${cwd} is not inside a git repository; the shared spend ledger lives under the repo's git common dir`); }
  return resolve(cwd, out);
}
export const sharedLedgerPath = (commonDir: string) => join(commonDir, SHARED_REL);

/** worktree roots of the repo (main + linked), from `git worktree list --porcelain` (read-only) */
export function worktreeRoots(cwd: string): string[] {
  try { return git(cwd, ["worktree", "list", "--porcelain"]).split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length)); } catch { return []; }
}

export type LedgerFileState = { kind: "missing" } | { kind: "file" } | { kind: "bad"; why: string };
/** lstat (no symlink following): only a regular file is acceptable */
export function ledgerFileState(path: string): LedgerFileState {
  let st;
  try { st = lstatSync(path); } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "bad", why: `cannot stat (${(e as NodeJS.ErrnoException).code ?? "error"})` }; }
  if (st.isSymbolicLink()) return { kind: "bad", why: "is a symlink (not allowed)" };
  if (st.isDirectory()) return { kind: "bad", why: "is a directory, not a file" };
  if (!st.isFile()) return { kind: "bad", why: "is not a regular file" };
  return { kind: "file" };
}

/** legacy per-worktree ledgers that exist (regular file or not: a bad one is reported, never followed) */
export function legacyLedgers(cwd: string): string[] {
  const roots = [...new Set([...worktreeRoots(cwd), cwd])];
  return roots.map((r) => join(r, LEGACY_REL)).filter((p) => ledgerFileState(p).kind !== "missing");
}

export interface InitResult { path: string; imported: { from: string; lines: number; sha256: string }[]; identicalDuplicates: string[] }
/**
 * Create the shared ledger. NEVER resets history: if legacy ledger(s) exist their content is validated line by line and
 * copied (the legacy files are only read, never modified or deleted). Refuses if the shared ledger already exists, if a
 * legacy ledger is a symlink / not a regular file / corrupt, or if several legacy ledgers differ.
 */
export function initLedger(cwd: string, commonDir = gitCommonDir(cwd)): InitResult {
  const path = sharedLedgerPath(commonDir);
  const st = ledgerFileState(path);
  if (st.kind !== "missing") throw new Error(`refusing: shared spend ledger ${path} already exists${st.kind === "bad" ? ` and ${st.why}` : ""}; init-ledger never overwrites it`);
  const legacy = legacyLedgers(cwd).map((p) => {
    const s = ledgerFileState(p);
    if (s.kind === "bad") throw new LedgerCorruptError(`refusing: legacy spend ledger ${p} ${s.why}; not imported`);
    const text = readFileSync(p, "utf8");
    const lines = validateLedgerText(text, p); // throws LedgerCorruptError with the line number
    return { from: p, text, lines, sha256: createHash("sha256").update(text).digest("hex") };
  });
  const distinct = [...new Map(legacy.map((l) => [l.sha256, l])).values()];
  if (distinct.length > 1) {
    throw new Error(`refusing: ${distinct.length} different legacy spend ledgers exist; merge them by hand first (nothing was written):\n` + legacy.map((l) => `  ${l.from}: ${l.lines} lines, sha256 ${l.sha256.slice(0, 16)}`).join("\n"));
  }
  const src = distinct[0];
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "wx", 0o600); // exclusive create: never clobbers a ledger created concurrently
  try { if (src && src.text) writeSync(fd, src.text.endsWith("\n") ? src.text : src.text + "\n"); } finally { closeSync(fd); }
  return { path, imported: src ? [{ from: src.from, lines: src.lines, sha256: src.sha256 }] : [], identicalDuplicates: legacy.filter((l) => l !== src).map((l) => l.from) };
}
