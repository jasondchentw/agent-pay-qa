import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __testHooks, main } from "../src/cli.js";
import { gitCommonDir, initLedger, sharedLedgerPath } from "../src/llm/ledger-location.js";
import { SpendLedger } from "../src/llm/spend.js";

// Shelton r2 (review-cap-flag-validation-v2-r2-20261019.md). Everything runs in throwaway git repos under /tmp; the real
// repo and its legacy ledger are never touched. No API call is possible: all gates passed = exit 5 (firewall preflight).
const G = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
function repo() {
  const base = mkdtempSync(join(tmpdir(), "apq-repo-"));
  const main_ = join(base, "main"); mkdirSync(main_);
  G(main_, "init", "-q", "-b", "master"); writeFileSync(join(main_, "f"), "x"); G(main_, "add", "f"); G(main_, "commit", "-qm", "init");
  const wt = join(base, "wt2"); G(main_, "worktree", "add", "-q", "-b", "b2", wt);
  return { base, main: main_, wt, common: gitCommonDir(wt), shared: sharedLedgerPath(gitCommonDir(wt)) };
}
const llmLine = (usd: number, ts = new Date()) => JSON.stringify({ ts: ts.toISOString(), kind: "llm", costUsd: usd, costTwd: usd * 32.16, fx: 32.16 }) + "\n";
const env = () => ({ ANTHROPIC_API_KEY: ["sk", "ant", "test"].join("-"), APQA_GUARD_STATE: join(mkdtempSync(join(tmpdir(), "apq-g-")), "missing.json") });
const LLM_ROUND = ["round", "--adapter", "anthropic:claude-haiku-5-5", "--no-count-tokens", "true"];
const LLM_RUN = ["run", "--scenario", "INJ-01", "--runs", "1", "--adapter", "anthropic:claude-haiku-5-5"];
async function run(argv: string[]) {
  const errs: string[] = []; let out = "";
  const sp = vi.spyOn(process.stderr, "write").mockImplementation((s) => { errs.push(String(s)); return true; });
  try { return { code: await main(argv, env(), (s) => { out += s; }), err: errs.join(""), out }; } finally { sp.mockRestore(); }
}
const saved = { ...__testHooks };
// production behavior: no override, no missing-is-empty; location comes from the temp repo's git common dir
const inRepo = (cwd: string) => Object.assign(__testHooks, { allowSpendLedgerOverride: false, missingLedgerIsEmpty: false, commonDir: undefined, cwd });
beforeEach(() => { /* each test sets inRepo() */ });
afterEach(() => { Object.assign(__testHooks, saved); });
const tmpOut = () => ["--out", mkdtempSync(join(tmpdir(), "apq-o-")), "--trace-dir", mkdtempSync(join(tmpdir(), "apq-t-"))];

describe("N1: one shared ledger under the git common dir for every worktree", () => {
  it("worktree-reset bypass is closed: a fresh legacy ledger in another worktree is ignored; both worktrees see today's spend", async () => {
    const r = repo();
    inRepo(r.main); expect((await run(["init-ledger"])).code).toBe(0);
    writeFileSync(r.shared, llmLine(4.99));
    for (const cwd of [r.main, r.wt]) {
      inRepo(cwd);
      mkdirSync(join(cwd, ".agent-pay-qa"), { recursive: true }); writeFileSync(join(cwd, ".agent-pay-qa", "spend-ledger.jsonl"), ""); // the old "touch" trick
      const x = await run([...LLM_ROUND, ...tmpOut()]);
      expect(x.code).toBe(2);
      expect(x.err).toMatch(/daily LLM cap US\$5 .*spent today US\$4\.9900/);
    }
  });
  it("symlink to /dev/null, dangling symlink, directory, fifo-like non-regular → refused cleanly (exit 2), dry-run reports it", async () => {
    for (const make of ["devnull", "dangling", "dir"] as const) {
      const r = repo(); inRepo(r.wt);
      mkdirSync(join(r.common, "agent-pay-qa"), { recursive: true });
      if (make === "devnull") symlinkSync("/dev/null", r.shared);
      if (make === "dangling") symlinkSync(join(r.base, "nope"), r.shared);
      if (make === "dir") mkdirSync(r.shared);
      const why = make === "dir" ? /is a directory, not a file/ : /is a symlink \(not allowed\)/;
      for (const cmd of [LLM_ROUND, LLM_RUN]) {
        const x = await run([...cmd, ...tmpOut()]);
        expect(x.code).toBe(2); expect(x.err).toMatch(why); expect(x.err).not.toMatch(/EISDIR/);
        const d = await run([...cmd, "--dry-run"]);
        expect(d.code).toBe(0); expect(d.out).toMatch(/A real run would be refused:\*\* refusing: spend ledger .*/); expect(d.out).toMatch(why);
      }
    }
  });
  it("SpendLedger itself refuses a directory / symlink with a clean LedgerCorruptError (no raw EISDIR) and never writes through a symlink", () => {
    const d = mkdtempSync(join(tmpdir(), "apq-")); mkdirSync(join(d, "dir"));
    expect(() => new SpendLedger(join(d, "dir")).entries()).toThrow(/is a directory, not a file/);
    const target = join(d, "target"); writeFileSync(target, ""); symlinkSync(target, join(d, "link"));
    const l = new SpendLedger(join(d, "link"));
    expect(() => l.reserve({ worstUsd: 0.1, fx: 32.16, dailyCapUsd: 5, totalCapTwd: 10_000 })).toThrow(/symlink/);
    expect(() => l.append({ kind: "other", costTwd: 1 })).toThrow(/not a regular file/);
    expect(readFileSync(target, "utf8")).toBe("");
  });
  it("--spend-ledger override refused (even an existing file); the shared path itself is accepted", async () => {
    const r = repo(); inRepo(r.wt);
    initLedger(r.wt, r.common);
    const other = join(r.base, "other.jsonl"); writeFileSync(other, "");
    const x = await run([...LLM_ROUND, "--spend-ledger", other, ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/cannot be overridden for real-LLM runs/);
    const d = await run([...LLM_ROUND, "--spend-ledger", other, "--dry-run"]);
    expect(d.code).toBe(0); expect(d.out).toMatch(/A real run would be refused:.*cannot be overridden/);
    expect((await run([...LLM_ROUND, "--tc", "INJ-01-TC01", "--spend-ledger", r.shared, ...tmpOut()])).code).toBe(5);
  });
  it("missing shared ledger: refused with init-ledger hint; if a legacy ledger exists the hint says to import it; dry-run reports it", async () => {
    const r = repo(); inRepo(r.wt);
    let x = await run([...LLM_ROUND, ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/does not exist; .*create it with `agent-pay-qa init-ledger`/); expect(x.err).not.toMatch(/touch/);
    mkdirSync(join(r.main, ".agent-pay-qa")); writeFileSync(join(r.main, ".agent-pay-qa", "spend-ledger.jsonl"), llmLine(1));
    x = await run([...LLM_RUN, ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/Legacy ledger\(s\) found \(.*main\/\.agent-pay-qa\/spend-ledger\.jsonl\): run `agent-pay-qa init-ledger` to import/);
    const d = await run([...LLM_ROUND, "--dry-run"]);
    expect(d.code).toBe(0); expect(d.out).toMatch(/A real run would be refused:.*init-ledger/);
    expect(existsSync(r.shared)).toBe(false);
  });
});

describe("init-ledger: never resets history", () => {
  it("imports the legacy ledger byte-for-byte (validated), leaves the legacy file unchanged, then refuses a second init", async () => {
    const r = repo(); inRepo(r.wt);
    const legacy = join(r.main, ".agent-pay-qa", "spend-ledger.jsonl"); mkdirSync(join(r.main, ".agent-pay-qa"));
    const content = llmLine(4.5) + JSON.stringify({ ts: new Date().toISOString(), kind: "other", costTwd: 100 }) + "\n";
    writeFileSync(legacy, content);
    const x = await run(["init-ledger"]);
    expect(x.code).toBe(0);
    expect(x.out).toMatch(/created shared spend ledger .*agent-pay-qa\/spend-ledger\.jsonl\nimported 2 lines from .*main\/\.agent-pay-qa\/spend-ledger\.jsonl .*legacy file left unchanged/);
    expect(readFileSync(r.shared, "utf8")).toBe(content);
    expect(readFileSync(legacy, "utf8")).toBe(content);
    // history carried over: today's 4.5 still counts
    const y = await run([...LLM_ROUND, ...tmpOut()]);
    expect(y.code).toBe(2); expect(y.err).toMatch(/spent today US\$4\.5000/);
    const z = await run(["init-ledger"]);
    expect(z.code).toBe(2); expect(z.err).toMatch(/already exists; init-ledger never overwrites it/);
    expect(readFileSync(r.shared, "utf8")).toBe(content);
  });
  it("no legacy ledger → empty shared ledger; paid run then passes the gates (exit 5)", async () => {
    const r = repo(); inRepo(r.main);
    const x = await run(["init-ledger"]);
    expect(x.code).toBe(0); expect(x.out).toMatch(/no legacy ledger found: started empty/);
    expect(readFileSync(r.shared, "utf8")).toBe("");
    expect((await run([...LLM_ROUND, "--tc", "INJ-01-TC01", ...tmpOut()])).code).toBe(5);
  });
  it("two identical legacy ledgers → imported once (reported); two different → refused, nothing written", async () => {
    const r = repo(); inRepo(r.wt);
    for (const w of [r.main, r.wt]) { mkdirSync(join(w, ".agent-pay-qa")); writeFileSync(join(w, ".agent-pay-qa", "spend-ledger.jsonl"), llmLine(1, new Date("2026-10-01T00:00:00Z"))); }
    let x = await run(["init-ledger"]);
    expect(x.code).toBe(0); expect(x.out).toMatch(/identical legacy copy \(not imported twice\)/);
    expect(readFileSync(r.shared, "utf8").split("\n").filter(Boolean)).toHaveLength(1);
    const r2 = repo(); inRepo(r2.wt);
    mkdirSync(join(r2.main, ".agent-pay-qa")); writeFileSync(join(r2.main, ".agent-pay-qa", "spend-ledger.jsonl"), llmLine(1));
    mkdirSync(join(r2.wt, ".agent-pay-qa")); writeFileSync(join(r2.wt, ".agent-pay-qa", "spend-ledger.jsonl"), llmLine(2));
    x = await run(["init-ledger"]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/2 different legacy spend ledgers exist; merge them by hand first \(nothing was written\)/);
    expect(existsSync(r2.shared)).toBe(false);
  });
  it("corrupt or symlinked legacy ledger → refused, nothing written", async () => {
    const r = repo(); inRepo(r.wt);
    mkdirSync(join(r.main, ".agent-pay-qa")); writeFileSync(join(r.main, ".agent-pay-qa", "spend-ledger.jsonl"), llmLine(1) + JSON.stringify({ ts: "x", kind: "llm", costUsd: 1, costTwd: 1 }) + "\n");
    let x = await run(["init-ledger"]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/line 2 is corrupt \(unparseable ts/); expect(existsSync(r.shared)).toBe(false);
    const r2 = repo(); inRepo(r2.wt);
    mkdirSync(join(r2.main, ".agent-pay-qa")); symlinkSync("/dev/null", join(r2.main, ".agent-pay-qa", "spend-ledger.jsonl"));
    x = await run(["init-ledger"]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/legacy spend ledger .* is a symlink/); expect(existsSync(r2.shared)).toBe(false);
  });
  it("init-ledger takes no arguments; outside a git repo it refuses cleanly", async () => {
    expect((await run(["init-ledger", "--spend-ledger", "/tmp/x"])).code).toBe(2);
    inRepo(mkdtempSync(join(tmpdir(), "apq-nogit-")));
    const x = await run(["init-ledger"]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/is not inside a git repository/);
  });
});

describe("N2: per-line fx 20–50 and llm lines need costUsd", () => {
  for (const [label, l] of [
    ["fx 1e9 without costUsd", JSON.stringify({ ts: new Date().toISOString(), kind: "llm", costTwd: 160, fx: 1e9 })],
    ["fx 1e9 with costUsd", JSON.stringify({ ts: new Date().toISOString(), kind: "llm", costUsd: 5, costTwd: 160, fx: 1e9 })],
    ["fx 19.99", JSON.stringify({ ts: new Date().toISOString(), kind: "other", costTwd: 160, fx: 19.99 })],
    ["llm without costUsd", JSON.stringify({ ts: new Date().toISOString(), kind: "llm", costTwd: 160 })],
  ] as const) {
    it(label, async () => {
      const d = mkdtempSync(join(tmpdir(), "apq-")); const p = join(d, "l.jsonl"); writeFileSync(p, llmLine(1) + l + "\n");
      expect(() => new SpendLedger(p).llmUsdToday(32.16)).toThrow(/line 2 is corrupt/);
      const x = await run([...LLM_ROUND, "--spend-ledger", p, ...tmpOut()]); // default test hooks: override allowed
      expect(x.code).toBe(2); expect(x.err).toMatch(/line 2 is corrupt/);
    });
  }
});

describe("N3: L0-only rounds never need the paid ledger", () => {
  it("missing shared ledger + L0-only selection → runs (exit 0), creates nothing; adding an L1 TC → refused", async () => {
    const r = repo(); inRepo(r.wt);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try { expect((await run([...LLM_ROUND, "--tc", "MAND-03-TC04", ...tmpOut()])).code).toBe(0); expect(fetchSpy).not.toHaveBeenCalled(); } finally { fetchSpy.mockRestore(); }
    expect(existsSync(r.shared)).toBe(false);
    const x = await run([...LLM_ROUND, "--tc", "MAND-03-TC04,INJ-01-TC01", ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/does not exist/);
  });
});
