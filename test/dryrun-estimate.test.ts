import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { __testHooks, main } from "../src/cli.js";
import { initLedger, userLedgerPath } from "../src/llm/ledger-location.js";
import { canSandbox, decoyLeftovers, inDecoySandbox, makeDecoy } from "./fixtures/decoy-home.js";

// Shelton review of fix-ledger-iso-lows (2026-10-19), Info I-3 and I-2. Throwaway homes under /tmp only; the tests that
// make the home lookup fail run only in the decoy-home namespace (test/fixtures/decoy-home.ts).
const KEY = ["sk", "ant", "test"].join("-");
const env = () => ({ ANTHROPIC_API_KEY: KEY, APQA_GUARD_STATE: join(mkdtempSync(join(tmpdir(), "apq-g-")), "missing.json") });
const LLM_ROUND = ["round", "--adapter", "anthropic:claude-haiku-5-5", "--tc", "INJ-01-TC01"];
const tmpOut = () => ["--out", mkdtempSync(join(tmpdir(), "apq-o-")), "--trace-dir", mkdtempSync(join(tmpdir(), "apq-t-"))];
async function run(argv: string[]) {
  const errs: string[] = []; let out = "";
  const sp = vi.spyOn(process.stderr, "write").mockImplementation((s) => { errs.push(String(s)); return true; });
  try { return { code: await main(argv, env(), (s) => { out += s; }), err: errs.join(""), out }; } finally { sp.mockRestore(); }
}
const saved = { ...__testHooks };
afterEach(() => { Object.assign(__testHooks, saved); vi.restoreAllMocks(); });
/** production ledger rules in a throwaway home (no override, missing ledger refused) */
function prodHome(init = true) {
  const base = mkdtempSync(join(tmpdir(), "apq-dre-"));
  const home = join(base, "home"); mkdirSync(home, { mode: 0o700 });
  const cwd = join(base, "cwd"); mkdirSync(cwd);
  if (init) initLedger({ home, cwd, startEmpty: true, knownRepos: [] });
  Object.assign(__testHooks, { allowSpendLedgerOverride: false, missingLedgerIsEmpty: false, home, cwd, knownRepos: [] });
  return { base, home, ledger: userLedgerPath(home) };
}
/** a RELATIVE --spend-ledger that resolves under a fresh temp dir (never inside the worktree) */
const relTmpLedger = () => { const d = mkdtempSync(join(tmpdir(), "apq-rel-")); return { abs: join(d, "s.jsonl"), rel: relative(process.cwd(), join(d, "s.jsonl")) }; };
const noNetwork = () => vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("network must not be used"); });

describe("I-3: round validates the ledger before building the adapter; dry-run never builds it", () => {
  it("relative --spend-ledger, dry-run: exit 0 with the clear 'would be refused … cannot be overridden' line; no network, nothing written", async () => {
    prodHome(); const f = noNetwork(); const l = relTmpLedger();
    expect(l.rel.startsWith("/")).toBe(false);
    const d = await run([...LLM_ROUND, "--spend-ledger", l.rel, "--dry-run"]);
    expect(d.code, d.err).toBe(0);
    expect(d.out).toMatch(/A real run would be refused:.*cannot be overridden for real-LLM runs/);
    expect(d.err).not.toMatch(/must be absolute/);
    expect(f).not.toHaveBeenCalled(); expect(existsSync(l.abs)).toBe(false);
  });
  it("relative --spend-ledger, paid: exit 2 with the ledger message (not the adapter's 'must be absolute')", async () => {
    prodHome(); const f = noNetwork(); const l = relTmpLedger();
    const x = await run([...LLM_ROUND, "--spend-ledger", l.rel, ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/cannot be overridden for real-LLM runs/); expect(x.err).not.toMatch(/must be absolute/);
    expect(f).not.toHaveBeenCalled(); expect(existsSync(l.abs)).toBe(false);
  });
  it("dry-run does not build the adapter: a ledger only the adapter would refuse (relative, test override on) still gives exit 0", async () => {
    Object.assign(__testHooks, { allowSpendLedgerOverride: true, missingLedgerIsEmpty: true });
    const f = noNetwork(); const l = relTmpLedger();
    const d = await run([...LLM_ROUND, "--spend-ledger", l.rel, "--dry-run"]);
    expect(d.code, d.err).toBe(0); expect(d.out).toMatch(/heuristic/); expect(d.out).toMatch(/Daily cap/i);
    expect(f).not.toHaveBeenCalled(); expect(existsSync(l.abs)).toBe(false); // no ledger write
    // …while the same ledger on a real round still reaches the adapter, which refuses it (Low-2 intact): exit 2, no call
    const x = await run([...LLM_ROUND, "--spend-ledger", l.rel, ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/spend ledger path .* must be absolute/);
    expect(f).not.toHaveBeenCalled(); expect(existsSync(l.abs)).toBe(false);
  });
  it("paid path still refuses a missing or bad per-user ledger (exit 2); dry-run reports it with exit 0", async () => {
    let h = prodHome(false);
    let x = await run([...LLM_ROUND, ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/does not exist; .*init-ledger/);
    let d = await run([...LLM_ROUND, "--dry-run"]);
    expect(d.code).toBe(0); expect(d.out).toMatch(/A real run would be refused:.*does not exist/);
    h = prodHome(); chmodSync(h.ledger, 0o644);
    x = await run([...LLM_ROUND, ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/refusing: spend ledger .* has mode 644 \(must be 0600\)/);
    d = await run([...LLM_ROUND, "--dry-run"]);
    expect(d.code).toBe(0); expect(d.out).toMatch(/A real run would be refused:.* has mode 644 \(must be 0600\)/);
    expect(existsSync(h.ledger)).toBe(true);
  });
});

/**
 * I-2: when the home lookup fails, nothing falls back to a cwd-relative ledger. Forcing the lookup to fail needs the REAL
 * resolution (no test hooks), so this runs the built CLI only inside the decoy-home namespace, with a fake /etc/passwd
 * (no entry for the outer uid) bind-mounted over the real one. The real home is never resolved or touched.
 */
describe("I-2: home lookup fails -> clear refusal, never a relative ledger (decoy namespace only)", () => {
  let dist = "";
  beforeAll(() => {
    const out = mkdtempSync(join(tmpdir(), "apq-dist-dre-"));
    execFileSync(join(process.cwd(), "node_modules", ".bin", "tsc"), ["-p", "tsconfig.json", "--outDir", join(out, "dist")], { cwd: process.cwd() });
    symlinkSync(join(process.cwd(), "node_modules"), join(out, "node_modules"));
    writeFileSync(join(out, "package.json"), JSON.stringify({ type: "module" }));
    dist = join(out, "dist");
  }, 60_000);
  it.skipIf(!canSandbox)("estimate refuses with a clear message (no 'NT$0.00'); commands that never read the ledger still work; nothing written", () => {
    const d = makeDecoy();
    const t = mkdtempSync(join(tmpdir(), "apq-dre-ns-"));
    const cwd = join(t, "cwd"); mkdirSync(cwd); // empty cwd: the old fallback read ./.agent-pay-qa/spend-ledger.jsonl here
    const passwd = join(t, "passwd"); writeFileSync(passwd, "root:x:0:0:root:/root:/bin/bash\nnobody:x:65534:65534::/nonexistent:/usr/sbin/nologin\n");
    const cli = join(dist, "cli.js");
    const cmds: Record<string, string> = {
      probe: `node --input-type=module -e 'const L = await import(${JSON.stringify(join(dist, "llm", "ledger-location.js"))}); try { console.log("HOME=" + L.systemHome()); } catch (e) { console.log("HOME_LOOKUP_FAILED " + e.message); }'`,
      estimate: `node ${cli} estimate --scenario INJ-01 --model claude-haiku-5-5`,
      estimateRound: `node ${cli} estimate --round --model claude-haiku-5-5`,
      scriptedRoundDry: `node ${cli} round --adapter scripted --tc MAND-03-TC04 --dry-run`,
      scriptedRunDry: `node ${cli} run --scenario INJ-01 --runs 1 --adapter scripted --dry-run`,
      llmRoundDry: `node ${cli} round --adapter anthropic:claude-haiku-5-5 --no-count-tokens true --tc INJ-01-TC01 --dry-run`,
    };
    const lines = [`mount --bind ${passwd} /etc/passwd`, `cd ${cwd}`, ...Object.entries(cmds).map(([k, c]) => `${c} > ${t}/${k}.out 2> ${t}/${k}.err && echo 0 > ${t}/${k}.code || echo $? > ${t}/${k}.code`)];
    const p = inDecoySandbox(d, lines, { APQA_GUARD_STATE: "/nonexistent" });
    expect(p.status, p.stdout + p.stderr).toBe(0);
    const r = (k: string) => ({ code: Number(readFileSync(join(t, `${k}.code`), "utf8")), out: readFileSync(join(t, `${k}.out`), "utf8"), err: readFileSync(join(t, `${k}.err`), "utf8") });
    expect(r("probe").out).toMatch(/^HOME_LOOKUP_FAILED .*uid \d+ has no entry in \/etc\/passwd/); // the lookup really fails here
    const e = r("estimate");
    expect(e.code).toBe(2);
    expect(e.err).toMatch(/refusing: cannot locate the per-user spend ledger .*not falling back to a relative path/);
    expect(e.out).not.toMatch(/NT\$0\.00|90-day|90 天/);
    expect(r("estimateRound").code).toBe(0); expect(r("estimateRound").out).toMatch(/Round cap US\$3/); // never reads the ledger
    expect(r("scriptedRoundDry")).toMatchObject({ code: 0, out: expect.stringMatching(/scripted adapter: no API cost/) });
    expect(r("scriptedRunDry")).toMatchObject({ code: 0, out: expect.stringMatching(/scripted adapter: no API cost/) });
    const l = r("llmRoundDry"); expect(l.code).toBe(2); expect(l.err).toMatch(/refusing: .*uid \d+ has no entry in \/etc\/passwd/);
    expect(readdirSync(cwd)).toEqual([]); // no relative .agent-pay-qa created or needed
    expect(decoyLeftovers(d)).toEqual([]);
  }, 120_000);
});

describe("Info-2: the dry-run says the real run uses count_tokens", () => {
  it("round --dry-run prints the note (with and without a ledger problem); a real round does not", async () => {
    const NOTE = /Dry-run: the base prompt is sized by the heuristic; the real run uses Anthropic count_tokens for it \(when the egress guard is up\), so its figures may differ\./;
    prodHome(); noNetwork();
    let d = await run([...LLM_ROUND, "--dry-run"]);
    expect(d.code).toBe(0); expect(d.out).toMatch(NOTE); expect(d.out).toMatch(/Daily cap/i);
    d = await run([...LLM_ROUND, "--spend-ledger", relTmpLedger().rel, "--dry-run"]); // with a problem
    expect(d.code).toBe(0); expect(d.out).toMatch(NOTE); expect(d.out).toMatch(/A real run would be refused:/);
    const x = await run([...LLM_ROUND, "--no-count-tokens", "true", ...tmpOut()]);
    expect(x.code).toBe(5); expect(x.out + x.err).not.toMatch(NOTE);
  });
});
