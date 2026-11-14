// Decoy-home sandbox for tests that must run code WITHOUT the test ledger isolation (Low-1 / I4, 2026-10-19).
// `unshare --user --map-root-user --mount --net`: a throwaway dir is bind-mounted over the real home (and over the known
// repo's legacy-ledger dir), so even a fail-open bug could only touch the decoy. The script refuses to run unless the decoy
// marker is what it sees at the real home path. Never runs anything against the real home.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KNOWN_REPOS, LEGACY_REL } from "../../src/llm/ledger-location.js";

export const REAL_HOME = userInfo().homedir; // the real path (outside the namespace); used only as a mount point
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
/**
 * Legacy-ledger directories that exist on this machine. The historical checkout in KNOWN_REPOS is included when that
 * path is present; this repo is included too, so a checkout elsewhere is covered. Missing paths are skipped: there is
 * nothing there to hide, and the sandbox must not require one machine's directory layout.
 */
export function legacyDirsToMask(): string[] {
  const dirs = [...KNOWN_REPOS.map((r) => join(r, LEGACY_REL, "..")), join(REPO_ROOT, ".agent-pay-qa")];
  return [...new Set(dirs)].filter((d) => existsSync(d));
}
export const canSandbox = spawnSync("unshare", ["--user", "--map-root-user", "--mount", "--net", "true"]).status === 0;
if (!canSandbox) console.log("[decoy-home] unshare sandbox SKIPPED (unshare unavailable)");
export const MARKER = ".apq-decoy-marker";

export function makeDecoy(): { base: string; home: string; leg: string } {
  const base = mkdtempSync(join(tmpdir(), "apq-decoy-"));
  const home = join(base, "home"); mkdirSync(home, { mode: 0o700 }); writeFileSync(join(home, MARKER), "");
  const leg = join(base, "leg"); mkdirSync(leg, { mode: 0o700 });
  return { base, home, leg };
}
/** everything in the decoy home except the marker (should stay empty) */
export const decoyLeftovers = (d: { home: string; leg: string }) => [...readdirSync(d.home).filter((f) => f !== MARKER), ...readdirSync(d.leg).map((f) => `leg/${f}`)];

export function inDecoySandbox(d: { home: string; leg: string }, cmds: string[], env: Record<string, string> = {}) {
  const script = [
    "set -e",
    `mount --bind ${d.home} ${REAL_HOME}`,
    ...legacyDirsToMask().flatMap((dir) => [`mount --bind ${d.leg} ${dir}`, `test -d ${dir}`]),
    `test -f ${REAL_HOME}/${MARKER}`, // refuse unless the decoy is what we see at the real home path
    ...cmds,
  ].join("\n");
  const vars = Object.entries({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/root", ...env }).map(([k, v]) => `${k}=${v}`);
  return spawnSync("env", ["-i", ...vars, "unshare", "--user", "--map-root-user", "--mount", "--net", "--", "bash", "-c", script], { encoding: "utf8", timeout: 120_000 });
}
