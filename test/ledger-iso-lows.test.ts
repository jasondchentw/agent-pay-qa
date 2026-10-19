import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { systemHome, testLedgerHomeInEffect, userLedgerPath } from "../src/llm/ledger-location.js";
import { canSandbox, decoyLeftovers, inDecoySandbox, makeDecoy, REAL_HOME } from "./fixtures/decoy-home.js";

/**
 * Low-1 (Shelton review of test-ledger-isolation, 2026-10-19): inside the test runner, systemHome() refuses when no test
 * ledger home is set, instead of falling back to the real home. Checked in-process and with a vitest config that has NO
 * setupFiles / globalSetup, run inside a decoy-home namespace (never against the real home).
 */
const ROOT = process.cwd();

describe("Low-1: no implicit real home inside the test runner", () => {
  it("with the setup loaded, systemHome() is the test home; the explicit path-only flag gives the real path", () => {
    expect(systemHome()).toBe(testLedgerHomeInEffect());
    expect(systemHome({ allowRealHomeForPathOnly: true })).toBe(REAL_HOME); // path only
  });

  it.skipIf(!canSandbox)("a vitest config WITHOUT setup/guard: systemHome, a direct reserve and the CLI all refuse; nothing is written (decoy home)", () => {
    const d = makeDecoy();
    const t = mkdtempSync(join(tmpdir(), "apq-probe-"));
    symlinkSync(join(ROOT, "node_modules"), join(t, "node_modules"));
    writeFileSync(join(t, "probe.config.mjs"), `export default { test: { include: ["probe.test.ts"], root: ${JSON.stringify(t)}, cache: false } };\n`);
    const src = (p: string) => JSON.stringify(join(ROOT, "src", p));
    writeFileSync(join(t, "probe.test.ts"), `
      import { writeFileSync } from "node:fs";
      import { it } from "vitest";
      import { systemHome, userLedgerPath } from ${src("llm/ledger-location.js")};
      import { SpendLedger } from ${src("llm/spend.js")};
      import { main } from ${src("cli.js")};
      import { inTestRunner } from ${src("test-context.js")};
      it("probe", async () => {
        const r: Record<string, unknown> = { inRunner: inTestRunner() };
        try { r.home = systemHome(); } catch (e) { r.homeErr = (e as Error).message; }
        try { r.reserve = new SpendLedger(userLedgerPath(systemHome())).reserve({ worstUsd: 0.01, fx: 32.16, dailyCapUsd: 5, totalCapTwd: 10000 }); } catch (e) { r.reserveErr = (e as Error).message; }
        let out = ""; r.initCode = await main(["init-ledger", "--start-empty"], { APQA_GUARD_STATE: "/nonexistent" }, (s) => { out += s; }); r.initOut = out;
        writeFileSync(process.env.PROBE_OUT!, JSON.stringify(r));
      });`);
    const outFile = join(t, "result.json");
    const p = inDecoySandbox(d, [`cd ${t}`, `${join(ROOT, "node_modules", ".bin", "vitest")} run -c probe.config.mjs 2>&1`], { PROBE_OUT: outFile });
    expect(p.status, p.stdout + p.stderr).toBe(0);
    const r = JSON.parse(readFileSync(outFile, "utf8")) as { inRunner: boolean; home?: string; homeErr?: string; reserveErr?: string; initCode: number };
    expect(r.inRunner).toBe(true);
    expect(r.home).toBeUndefined();
    expect(r.homeErr).toMatch(/inside the test runner with no test ledger home set/);
    expect(r.reserveErr).toMatch(/inside the test runner with no test ledger home set/);
    expect(r.initCode).toBe(2);
    expect(decoyLeftovers(d)).toEqual([]); // fail-closed: nothing created at the (decoy) real home
  }, 120_000);

  it("the real per-user ledger path is never what tests resolve", () => {
    expect(userLedgerPath(systemHome())).not.toBe(userLedgerPath(REAL_HOME));
  });
});
