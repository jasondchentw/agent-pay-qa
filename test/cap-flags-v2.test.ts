import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __testHooks, main, parseArgs } from "../src/cli.js";
import { LedgerCorruptError, SpendLedger, InvalidCapError } from "../src/llm/spend.js";
import { priceFor } from "../src/llm/pricing.js";

// Shelton review v2 (review-cap-flag-validation-v2-20261019.md). No API call is possible: passing every gate = exit 5
// (firewall preflight, no firewall in tests); refusal = exit 2.
const env = () => ({ ANTHROPIC_API_KEY: ["sk", "ant", "test"].join("-"), APQA_GUARD_STATE: join(mkdtempSync(join(tmpdir(), "apq-g-")), "missing.json") });
const LLM_ROUND = ["round", "--adapter", "anthropic:claude-haiku-5-5", "--no-count-tokens", "true"];
const LLM_RUN = ["run", "--scenario", "INJ-01", "--runs", "1", "--adapter", "anthropic:claude-haiku-5-5"];
async function run(argv: string[]) {
  const errs: string[] = [];
  const sp = vi.spyOn(process.stderr, "write").mockImplementation((s) => { errs.push(String(s)); return true; });
  try { return { code: await main(argv, env(), () => {}), err: errs.join("") }; } finally { sp.mockRestore(); }
}
const line = (o: Record<string, unknown>) => JSON.stringify({ ts: new Date().toISOString(), kind: "llm", costUsd: 1, costTwd: 32.16, fx: 32.16, ...o }) + "\n";
function tmp() { const out = mkdtempSync(join(tmpdir(), "apq-")); return { out, ledger: join(out, "l.jsonl") }; }
afterEach(() => { __testHooks.allowSpendLedgerOverride = true; __testHooks.missingLedgerIsEmpty = true; });

describe("M1: --fx cannot weaken the 90-day NT$ cap or the NT$ booking", () => {
  const nt9950 = () => JSON.stringify({ ts: new Date(Date.now() - 3 * 86_400_000).toISOString(), kind: "other", costTwd: 9950 }) + "\n";
  for (const fx of ["0.0001", "1", "19.99", "50.01", "1000"]) {
    it(`--fx ${fx} is outside 20–50 → exit 2 (round and legacy run)`, async () => {
      const { out, ledger } = tmp();
      writeFileSync(ledger, nt9950());
      for (const cmd of [LLM_ROUND, LLM_RUN]) {
        const r = await run([...cmd, "--fx", fx, "--spend-ledger", ledger, "--out", out]);
        expect(r.code).toBe(2);
        expect(r.err).toContain(`--fx "${fx}" is outside 20–50`);
      }
    });
  }
  it("with 90-day spend NT$9,950 the gate uses the fixed 32.16 rate: --fx 20 or 50 still refused", async () => {
    const { out, ledger } = tmp();
    writeFileSync(ledger, nt9950()); const before = readFileSync(ledger, "utf8");
    for (const fx of ["20", "50"]) {
      const r = await run([...LLM_ROUND, "--fx", fx, "--spend-ledger", ledger, "--out", out]); // full P0: expected ≈US$2.66 ≈ NT$85 > NT$50 left
      expect(r.code).toBe(2);
      expect(r.err).toMatch(/90-day spend NT\$9950\.00 exceeds cap NT\$10000/);
    }
    expect(readFileSync(ledger, "utf8")).toBe(before);
  });
  it("--fx only changes the displayed NT$ in a dry-run", async () => {
    let a = "", b = "";
    await main([...LLM_ROUND, "--dry-run"], env(), (s) => { a += s; });
    await main([...LLM_ROUND, "--dry-run", "--fx", "40"], env(), (s) => { b += s; });
    expect(a).toMatch(/US\$3\.000 = US\$3\.000 — fits/); expect(b).toMatch(/US\$3\.000 = US\$3\.000 — fits/);
    expect(a).not.toBe(b);
  });
  it("reserve() rejects a booking fx outside 20–50 (defense in depth)", () => {
    const l = new SpendLedger(tmp().ledger);
    for (const fx of [0.0001, 1, 19.99, 50.01]) expect(() => l.reserve({ worstUsd: 0.1, fx, dailyCapUsd: 5, totalCapTwd: 10_000 })).toThrow(InvalidCapError);
    expect(existsSync(l.path)).toBe(false);
  });
});

describe("M2/L1/I5: every ledger line is validated; a bad line fails closed", () => {
  const cases: [string, string][] = [
    ["costUsd -3", line({ costUsd: -3, costTwd: 0 })],
    ["costTwd -1", line({ costTwd: -1 })],
    ["costUsd \"abc\"", line({ costUsd: "abc" })],
    ["costTwd missing", line({ costTwd: undefined })],
    ["costUsd Infinity (1e309)", line({}).replace('"costUsd":1', '"costUsd":1e309')],
    ["fx 0", line({ fx: 0 })],
    ["ts not-a-date", line({ ts: "not-a-date" })],
    ["ts missing", line({ ts: undefined })],
    ["kind LLM (wrong case)", line({ kind: "LLM" })],
    ["kind missing", line({ kind: undefined })],
    ["not JSON", "{oops\n"],
    ["JSON array", "[1,2]\n"],
  ];
  for (const [label, bad] of cases) {
    it(`${label} → round, legacy run and dry-run refuse (exit 2), ledger untouched; reserve() throws`, async () => {
      const { out, ledger } = tmp();
      const content = line({ costUsd: 4.99, costTwd: 4.99 * 32.16 }) + bad;
      writeFileSync(ledger, content);
      for (const cmd of [LLM_ROUND, LLM_RUN, [...LLM_ROUND, "--dry-run"]]) {
        const r = await run([...cmd, "--spend-ledger", ledger, "--out", out]);
        expect(r.code).toBe(2);
        expect(r.err).toMatch(/spend ledger .* line 2 is corrupt/);
      }
      expect(() => new SpendLedger(ledger).reserve({ worstUsd: 0.01, fx: 32.16, dailyCapUsd: 5, totalCapTwd: 10_000 })).toThrow(LedgerCorruptError);
      expect(readFileSync(ledger, "utf8")).toBe(content);
    });
  }
  it("valid lines (incl. trailing blank line, kind other, costTwd-only legacy entries) are accepted", () => {
    const { ledger } = tmp();
    writeFileSync(ledger, line({ costUsd: 0.5, costTwd: 16.08 }) + JSON.stringify({ ts: new Date().toISOString(), kind: "other", costTwd: 100 }) + "\n\n");
    expect(new SpendLedger(ledger).llmUsdToday(32.16)).toBeCloseTo(0.5);
  });
});

describe("L2: paid runs are pinned to the default, pre-existing spend ledger", () => {
  it("--spend-ledger override is refused for real-LLM round and legacy run (exit 2)", async () => {
    __testHooks.allowSpendLedgerOverride = false;
    const { out, ledger } = tmp();
    writeFileSync(ledger, "");
    for (const cmd of [LLM_ROUND, LLM_RUN]) {
      const r = await run([...cmd, "--spend-ledger", ledger, "--out", out]);
      expect(r.code).toBe(2);
      expect(r.err).toMatch(/--spend-ledger .* cannot be overridden for real-LLM runs/);
    }
    // scripted and dry-run are unaffected (no paid call)
    expect((await run(["round", "--tc", "INJ-01-TC01", "--n", "1", "--spend-ledger", ledger, "--out", out])).code).toBe(0);
    expect((await run([...LLM_ROUND, "--dry-run", "--spend-ledger", ledger])).code).toBe(0);
  });
  it("a missing ledger is refused for paid runs with instructions to create it", async () => {
    __testHooks.missingLedgerIsEmpty = false;
    const { out, ledger } = tmp();
    for (const cmd of [LLM_ROUND, LLM_RUN]) {
      const r = await run([...cmd, "--spend-ledger", ledger, "--out", out]);
      expect(r.code).toBe(2);
      expect(r.err).toMatch(/spend ledger .* does not exist; .*touch \.agent-pay-qa\/spend-ledger\.jsonl/);
    }
    expect(existsSync(ledger)).toBe(false);
    writeFileSync(ledger, ""); // created explicitly → gates pass, stops at the firewall preflight
    expect((await run([...LLM_ROUND, "--tc", "INJ-01-TC01", "--spend-ledger", ledger, "--out", out])).code).toBe(5);
  });
});

describe("L4: legacy run --adapter anthropic: runs the firewall preflight before any call", () => {
  it("no firewall → exit 5, no fetch, no ledger write", async () => {
    const { out, ledger } = tmp();
    writeFileSync(ledger, "");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try { expect((await run([...LLM_RUN, "--spend-ledger", ledger, "--out", out])).code).toBe(5); expect(fetchSpy).not.toHaveBeenCalled(); } finally { fetchSpy.mockRestore(); }
    expect(readFileSync(ledger, "utf8")).toBe("");
  });
});

describe("Info: unknown flags and --k=v refused; price error message", () => {
  it("unknown flag / --flag=value → exit 2", async () => {
    expect(() => parseArgs(["round", "--foo", "1"])).toThrow(/unknown flag --foo/);
    expect(() => parseArgs(["round", "--max-round-usd=0.1"])).toThrow(/unknown flag --max-round-usd=0\.1/);
    expect((await run([...LLM_ROUND, "--max-round-usd=0.1", "junk"])).code).toBe(2);
  });
  it("unknown model error does not mention nonexistent flags", () => {
    expect(() => priceFor("gpt-x")).toThrow(/price table in src\/llm\/pricing\.ts/);
    expect(() => priceFor("gpt-x")).not.toThrow(/--price-in/);
  });
});
