import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { __testHooks, main } from "../src/cli.js";
import { importMetaPath, outerUid, passwdHome, userLedgerPath } from "../src/llm/ledger-location.js";
import { SpendLedger } from "../src/llm/spend.js";
import { legacyDirsToMask } from "./fixtures/decoy-home.js";

// Shelton r4. Throwaway homes/repos under /tmp only; the real home and the real legacy ledger are never touched.
const llmLine = (usd: number, ts = new Date()) => JSON.stringify({ ts: ts.toISOString(), kind: "llm", costUsd: usd, costTwd: usd * 32.16, fx: 32.16 }) + "\n";
const env = () => ({ ANTHROPIC_API_KEY: ["sk", "ant", "test"].join("-"), APQA_GUARD_STATE: join(mkdtempSync(join(tmpdir(), "apq-g-")), "missing.json") });
const LLM_ROUND = ["round", "--adapter", "anthropic:claude-haiku-5-5", "--no-count-tokens", "true"];
const tmpOut = () => ["--out", mkdtempSync(join(tmpdir(), "apq-o-")), "--trace-dir", mkdtempSync(join(tmpdir(), "apq-t-"))];
async function run(argv: string[]) {
  const errs: string[] = []; let out = "";
  const sp = vi.spyOn(process.stderr, "write").mockImplementation((s) => { errs.push(String(s)); return true; });
  try { return { code: await main(argv, env(), (s) => { out += s; }), err: errs.join(""), out }; } finally { sp.mockRestore(); }
}
const saved = { ...__testHooks };
afterEach(() => { Object.assign(__testHooks, saved); });
/** throwaway home + cwd (not a repo) + optional legacy dir scanned as a "known repo" worktree root */
function setup(legacyText?: string) {
  const base = mkdtempSync(join(tmpdir(), "apq-r4-"));
  const home = join(base, "home"); mkdirSync(home, { mode: 0o700 });
  const cwd = join(base, "cwd"); mkdirSync(cwd);
  if (legacyText !== undefined) { mkdirSync(join(cwd, ".agent-pay-qa")); writeFileSync(join(cwd, ".agent-pay-qa", "spend-ledger.jsonl"), legacyText); }
  Object.assign(__testHooks, { allowSpendLedgerOverride: false, missingLedgerIsEmpty: false, home, cwd, knownRepos: [] });
  return { base, home, cwd, ledger: userLedgerPath(home), legacy: join(cwd, ".agent-pay-qa", "spend-ledger.jsonl") };
}

describe("S1: outer user inside a user namespace", () => {
  it("outerUid maps through uid_map; identity map = no namespace; unmapped refused", () => {
    const d = mkdtempSync(join(tmpdir(), "apq-"));
    const f = (t: string) => { writeFileSync(join(d, "m"), t); return join(d, "m"); };
    expect(outerUid(f("         0       1000          1\n"), 0)).toBe(1000);
    expect(outerUid(f("0 0 4294967295\n"), 1000)).toBe(1000);
    expect(outerUid(f("0 100000 65536\n"), 5)).toBe(100005);
    expect(() => outerUid(f("0 1000 1\n"), 7)).toThrow(/cannot map uid 7/);
    writeFileSync(join(d, "p"), "root:x:0:0::/root:/bin/sh\nbox:x:1000:1000::/home/box:/bin/bash\n");
    expect(passwdHome(1000, join(d, "p"))).toBe("/home/box");
    expect(() => passwdHome(4242, join(d, "p"))).toThrow(/uid 4242 has no entry/);
  });

  // REAL test, no hooks: the built CLI under the same `unshare --user --map-root-user --net` as scripts/sandbox.sh (+ --mount, so
  // a throwaway dir can be bind-mounted over the real home and over the real legacy-ledger dir; the real ones stay invisible).
  const realHome = userInfo().homedir;
  const can = spawnSync("unshare", ["--user", "--map-root-user", "--mount", "--net", "true"]).status === 0;
  let dist = "";
  beforeAll(() => {
    if (!can) return;
    const out = mkdtempSync(join(tmpdir(), "apq-dist-"));
    execFileSync(join(process.cwd(), "node_modules", ".bin", "tsc"), ["-p", "tsconfig.json", "--outDir", join(out, "dist")], { cwd: process.cwd() });
    symlinkSync(join(process.cwd(), "node_modules"), join(out, "node_modules"));
    writeFileSync(join(out, "package.json"), JSON.stringify({ type: "module" }));
    dist = join(out, "dist", "cli.js");
  }, 60_000);
  function sandboxed(home: string, leg: string, cwd: string, cmds: string[]) {
    const script = [
      "set -e",
      `mount --bind ${home} ${realHome}`,
      // Hide any real legacy dir that exists here (historical KNOWN_REPOS path, or this checkout). A missing path is not an error.
      ...(legacyDirsToMask().map((dir) => `mount --bind ${leg} ${dir}`)),
      `test -f ${realHome}/.apq-throwaway-marker`, // refuse to run unless the throwaway home is what we see
      `cd ${cwd}`,
      ...cmds,
    ].join("\n");
    return spawnSync("env", ["-i", `PATH=${process.env.PATH}`, "HOME=/root", "APQA_SANDBOX=1", "APQA_GUARD_STATE=/nonexistent", "unshare", "--user", "--map-root-user", "--mount", "--net", "--", "bash", "-c", script], { encoding: "utf8" });
  }
  it.skipIf(!can)("init-ledger + paid dry-run + paid run work inside the sandbox namespace (root inside, real user outside)", () => {
    const base = mkdtempSync(join(tmpdir(), "apq-ns-"));
    const home = join(base, "home"); mkdirSync(home, { mode: 0o700 }); writeFileSync(join(home, ".apq-throwaway-marker"), "");
    const leg = join(base, "leg"); mkdirSync(leg, { mode: 0o700 }); const legText = llmLine(1.25); writeFileSync(join(leg, "spend-ledger.jsonl"), legText);
    // The legacy file also lives in a temp git repo used as cwd. init-ledger scans that worktree, so the import does not
    // depend on the historical /workspace/agent-pay-qa directory existing. When that directory does exist it is masked
    // with the same bytes (identical duplicate, still one import).
    const cwd = mkdtempSync(join(tmpdir(), "apq-r4-repo-"));
    const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
    execFileSync("git", ["init", "-q", "-b", "master"], { cwd, env: gitEnv, stdio: "ignore" });
    mkdirSync(join(cwd, ".agent-pay-qa"));
    writeFileSync(join(cwd, ".agent-pay-qa", "spend-ledger.jsonl"), legText);
    const r = sandboxed(home, leg, cwd, [
      `node ${dist} init-ledger`,
      `node ${dist} round --adapter anthropic:claude-haiku-5-5 --no-count-tokens true --dry-run`,
      `set +e; ANTHROPIC_API_KEY=x node ${dist} round --adapter anthropic:claude-haiku-5-5 --no-count-tokens true --tc INJ-01-TC01 --out ${base}/o --trace-dir ${base}/t; echo "exit=$?"`,
    ]);
    expect(r.stderr).not.toMatch(/\/root\/\.agent-pay-qa|not owned by uid/);
    expect(r.stdout).toContain(`created spend ledger ${realHome}/.agent-pay-qa/spend-ledger.jsonl`);
    expect(r.stdout).toMatch(/imported 1 lines from/);
    expect(r.stdout).toMatch(/Daily cap US\$5 \(Asia\/Taipei day\): spent today US\$1\.2500/);
    expect(r.stdout).not.toMatch(/A real run would be refused/);
    expect(r.stdout).toMatch(/exit=5/); // all ledger gates passed; stops at the firewall preflight (no proxy in tests): no API call
    expect(readFileSync(join(home, ".agent-pay-qa", "spend-ledger.jsonl"), "utf8")).toBe(legText); // imported byte for byte into the THROWAWAY home
    expect(statSync(join(home, ".agent-pay-qa", "spend-ledger.jsonl")).uid).toBe(process.getuid!()); // owned by the real user outside
  });
  it.skipIf(!can)("start-empty inside the sandbox when no legacy ledger is visible", () => {
    const base = mkdtempSync(join(tmpdir(), "apq-ns-"));
    const home = join(base, "home"); mkdirSync(home, { mode: 0o700 }); writeFileSync(join(home, ".apq-throwaway-marker"), "");
    const leg = join(base, "leg"); mkdirSync(leg, { mode: 0o700 });
    const cwd = join(base, "cwd"); mkdirSync(cwd);
    const r = sandboxed(home, leg, cwd, [`node ${dist} init-ledger --start-empty`, `node ${dist} round --adapter anthropic:claude-haiku-5-5 --no-count-tokens true --dry-run`]);
    expect(r.stdout).toMatch(/started empty/);
    expect(r.stdout).toMatch(/spent today US\$0\.0000/);
    expect(r.stdout).not.toMatch(/A real run would be refused/);
  });
  it("reports whether the namespace test ran", () => { console.log(`[ledger-r4] unshare sandbox test ${can ? "RAN" : "SKIPPED (unshare unavailable)"}`); expect(true).toBe(true); });
});

describe("S2: ledger and directory identity pinned for the whole run", () => {
  const base = { worstUsd: 0.5, fx: 32.16, dailyCapUsd: 5, totalCapTwd: 10_000 };
  function pinned() {
    const s = setup(); mkdirSync(join(s.home, ".agent-pay-qa"), { mode: 0o700 }); writeFileSync(s.ledger, llmLine(4.4), { mode: 0o600 });
    const l = new SpendLedger(s.ledger); l.pin(s.home); return { ...s, l };
  }
  it("swap to a new empty file mid-run → refused", () => {
    const { l, ledger } = pinned();
    expect(() => l.reserve({ ...base, worstUsd: 1 })).toThrow(/daily LLM cap/);
    unlinkSync(ledger); writeFileSync(ledger, "", { mode: 0o600 });
    expect(() => l.reserve(base)).toThrow(/was replaced since the run started \(inode changed\)/);
    expect(readFileSync(ledger, "utf8")).toBe("");
  });
  it("~/.agent-pay-qa replaced by a symlinked dir holding an empty ledger → refused", () => {
    const { l, home, base: b } = pinned();
    const other = join(b, "other"); mkdirSync(other, { mode: 0o700 }); writeFileSync(join(other, "spend-ledger.jsonl"), "", { mode: 0o600 });
    renameSync(join(home, ".agent-pay-qa"), join(b, "moved")); symlinkSync(other, join(home, ".agent-pay-qa"));
    expect(() => l.reserve(base)).toThrow(/symlink|replaced/);
    expect(readFileSync(join(other, "spend-ledger.jsonl"), "utf8")).toBe("");
  });
  it("chmod 0644 mid-run → refused", () => {
    const { l, ledger } = pinned(); chmodSync(ledger, 0o644);
    expect(() => l.reserve(base)).toThrow(/must be 0600/);
  });
});

describe("S3: modes", () => {
  for (const [label, prep, why] of [
    ["ledger 0666", (s: ReturnType<typeof setup>) => chmodSync(s.ledger, 0o666), /mode 666 \(must be 0600\)/],
    ["ledger 0640", (s: ReturnType<typeof setup>) => chmodSync(s.ledger, 0o640), /mode 640/],
    ["home 0777", (s: ReturnType<typeof setup>) => chmodSync(s.home, 0o777), /home is group\/other-writable/],
    ["import.json 0644", (s: ReturnType<typeof setup>) => chmodSync(importMetaPath(s.home), 0o644), /import record .* mode 644/],
  ] as const) {
    it(`${label} → paid run refused`, async () => {
      const s = setup(llmLine(1, new Date(Date.now() - 3_600_000)));
      expect((await run(["init-ledger"])).code).toBe(0);
      prep(s);
      const x = await run([...LLM_ROUND, "--tc", "INJ-01-TC01", ...tmpOut()]);
      expect(x.code).toBe(2); expect(x.err).toMatch(why);
      chmodSync(s.home, 0o700);
    });
  }
});

describe("S4: legacy compared by size + sha256; import record hardened", () => {
  it("legacy grows by a back-dated line → refused", async () => {
    const s = setup(llmLine(0.5, new Date(Date.now() - 3_600_000)));
    expect((await run(["init-ledger"])).code).toBe(0);
    expect((await run([...LLM_ROUND, "--tc", "INJ-01-TC01", ...tmpOut()])).code).toBe(5);
    writeFileSync(s.legacy, readFileSync(s.legacy, "utf8") + llmLine(4.5, new Date("2026-01-01T00:00:00Z")));
    const x = await run([...LLM_ROUND, "--tc", "INJ-01-TC01", ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toContain(`legacy ledger ${s.legacy} changed after the import`);
  });
  it("importedAt in the future → refused; import.json symlink → refused", async () => {
    const s = setup(llmLine(0.5, new Date(Date.now() - 3_600_000)));
    expect((await run(["init-ledger"])).code).toBe(0);
    const mp = importMetaPath(s.home); const m = JSON.parse(readFileSync(mp, "utf8"));
    writeFileSync(mp, JSON.stringify({ ...m, importedAt: "2099-01-01T00:00:00.000Z" }), { mode: 0o600 });
    let x = await run([...LLM_ROUND, "--tc", "INJ-01-TC01", ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/importedAt 2099-01-01T00:00:00\.000Z in the future/);
    const real = join(s.base, "real.json"); writeFileSync(real, JSON.stringify(m), { mode: 0o600 }); unlinkSync(mp); symlinkSync(real, mp);
    x = await run([...LLM_ROUND, "--tc", "INJ-01-TC01", ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/import record .* is a symlink/);
  });
});

describe("S5: re-initialisation after deleting the ledger requires an explicit flag", () => {
  it("delete ledger + import.json → init-ledger refused; with the flag: allowed with a loud warning", async () => {
    const s = setup(llmLine(0.5, new Date(Date.now() - 3_600_000)));
    expect((await run(["init-ledger"])).code).toBe(0);
    const before = readFileSync(s.ledger, "utf8") + llmLine(4.49); writeFileSync(s.ledger, before, { mode: 0o600 }); // spend recorded later
    unlinkSync(s.ledger); unlinkSync(importMetaPath(s.home));
    let x = await run(["init-ledger"]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/already exists .*would RESET recorded spend .*--reimport-i-understand-spend-reset/);
    expect((await run(["init-ledger", "--start-empty"])).code).toBe(2);
    x = await run(["init-ledger", "--reimport-i-understand-spend-reset"]);
    expect(x.code).toBe(0); expect(x.err).toMatch(/WARNING: --reimport-i-understand-spend-reset: .*no longer counted/);
  });
  it("ledger deleted but import.json left → refused even with the flag until moved by hand", async () => {
    const s = setup(llmLine(0.5, new Date(Date.now() - 3_600_000)));
    expect((await run(["init-ledger"])).code).toBe(0);
    unlinkSync(s.ledger);
    let x = await run(["init-ledger"]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/previous ledger imported at .* was deleted\?/);
    x = await run(["init-ledger", "--reimport-i-understand-spend-reset"]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/import\.json still exists; move it away by hand/);
  });
  it("unknown / duplicate init-ledger flags refused", async () => {
    expect((await run(["init-ledger", "--reimport"])).code).toBe(2);
    expect((await run(["init-ledger", "--start-empty", "--start-empty"])).code).toBe(2);
  });
});

describe("Info", () => {
  it("lock.log never follows a symlink (ledger not corrupted)", () => {
    const d = mkdtempSync(join(tmpdir(), "apq-")); const p = join(d, "l.jsonl"); writeFileSync(p, llmLine(0.1));
    const l = new SpendLedger(p);
    symlinkSync(p, l.lockLogPath);
    writeFileSync(l.lockPath, "999999999"); // dead owner → stale lock removed → logged
    const sp = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try { l.reserve({ worstUsd: 0.1, fx: 32.16, dailyCapUsd: 5, totalCapTwd: 10_000 }); } finally { sp.mockRestore(); }
    expect(l.entries()).toHaveLength(2); // still a valid ledger: the log line did not go into it
  });
  it("os.userInfo()/passwd failures give a clean message", () => {
    expect(() => passwdHome(1000, "/nonexistent/passwd")).toThrow(/cannot read \/nonexistent\/passwd to find the home of uid 1000/);
  });
  it("cleanup", () => { rmSync(mkdtempSync(join(tmpdir(), "apq-")), { recursive: true }); });
});
