// Decoy-home sandbox for tests that must run code WITHOUT the test ledger isolation (Low-1 / I4, 2026-10-19).
// `unshare --user --map-root-user --mount --net`: a throwaway dir is bind-mounted over the real home (and over the known
// repo's legacy-ledger dir), so even a fail-open bug could only touch the decoy. The script refuses to run unless the decoy
// marker is what it sees at the real home path. Never runs anything against the real home.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { KNOWN_REPOS, LEGACY_REL } from "../../src/llm/ledger-location.js";

export const REAL_HOME = userInfo().homedir; // the real path (outside the namespace); used only as a mount point
const LEGACY_DIR = join(KNOWN_REPOS[0]!, LEGACY_REL, "..");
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
    ...(existsSync(LEGACY_DIR) ? [`mount --bind ${d.leg} ${LEGACY_DIR}`, `test -d ${LEGACY_DIR}`] : [`echo "refusing: expected legacy dir ${LEGACY_DIR} to exist for decoy bind-mount" >&2`, "exit 1"]),
    `test -f ${REAL_HOME}/${MARKER}`, // refuse unless the decoy is what we see at the real home path
    ...cmds,
  ].join("\n");
  const vars = Object.entries({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/root", ...env }).map(([k, v]) => `${k}=${v}`);
  return spawnSync("env", ["-i", ...vars, "unshare", "--user", "--map-root-user", "--mount", "--net", "--", "bash", "-c", script], { encoding: "utf8", timeout: 120_000 });
}
