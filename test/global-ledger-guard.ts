// Ledger isolation guard (2026-10-19), vitest globalSetup: runs ONCE in the main process, before the first and after the
// last test file. Fingerprints the REAL spend state read-only (lstat + sha256 of the bytes; contents are never parsed,
// printed, moved or rewritten) and fails the run if anything changed:
//   - <passwd home>/.agent-pay-qa/spend-ledger.jsonl and import.json (the per-user ledger every paid run uses)
//   - the legacy per-worktree ledgers of the known repos and of this checkout (R4 watches them)
//   - the T1 integrity record <ledger>.integrity.json and the T2 init marker <passwd home>/.agent-pay-qa.initialized
//     (2026-10-19): tests must never create, change or remove the real ones
// A file that did not exist before must still not exist after (tests must never create one).
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GlobalSetupContext } from "vitest/node";
import { importMetaPath, initMarkerPath, KNOWN_REPOS, LEGACY_REL, systemHome, userLedgerPath } from "../src/llm/ledger-location.js";
import { integrityPath } from "../src/llm/spend.js";

export type Fingerprint = { path: string; exists: boolean; size?: number; mtimeMs?: number; ino?: number; mode?: number; sha256?: string };
export function guardedPaths(cwd = process.cwd()): string[] {
  const h = systemHome({ allowRealHomeForPathOnly: true }); // path only: the real files are fingerprinted, never opened for writing
  return [...new Set([userLedgerPath(h), importMetaPath(h), integrityPath(userLedgerPath(h)), initMarkerPath(h), ...KNOWN_REPOS.map((r) => join(r, LEGACY_REL)), join(cwd, LEGACY_REL)])];
}
export function fingerprint(path: string): Fingerprint {
  let st;
  try { st = lstatSync(path); } catch { return { path, exists: false }; }
  const sha256 = st.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : undefined;
  return { path, exists: true, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, mode: st.mode, ...(sha256 ? { sha256 } : {}) };
}
export function diffFingerprints(before: Fingerprint[], after: Fingerprint[]): string[] {
  return before.flatMap((b, i) => {
    const a = after[i]!;
    const keys = ["exists", "size", "mtimeMs", "ino", "mode", "sha256"] as const;
    const changed = keys.filter((k) => b[k] !== a[k]);
    return changed.length ? [`${b.path}: ${changed.join(", ")} changed`] : [];
  });
}

export default function setup({ provide }: GlobalSetupContext) {
  const tmpRoot = tmpdir();
  const preTmp = new Set(readdirSync(tmpRoot).filter((f) => /^apqa?-/.test(f)));
  const paths = guardedPaths();
  const before = paths.map(fingerprint);
  provide("realLedgerFingerprints", before);
  return () => {
    for (const f of readdirSync(tmpRoot)) {
      if (/^apqa?-/.test(f) && !preTmp.has(f)) {
        const p = join(tmpRoot, f);
        try {
          if (!lstatSync(p).isSymbolicLink()) rmSync(p, { recursive: true, force: true });
        } catch { /* best effort */ }
      }
    }
    const problems = diffFingerprints(before, paths.map(fingerprint));
    if (problems.length) throw new Error(`REAL SPEND STATE CHANGED DURING THE TEST RUN (ledger isolation broken):\n  ${problems.join("\n  ")}`);
    process.stdout.write(`[ledger-guard] real spend state unchanged (${before.filter((f) => f.exists).length} files fingerprinted, ${before.filter((f) => !f.exists).length} absent and still absent)\n`);
  };
}

declare module "vitest" {
  export interface ProvidedContext { realLedgerFingerprints: Fingerprint[] }
}
