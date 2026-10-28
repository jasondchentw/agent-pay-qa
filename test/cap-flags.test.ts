import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main, parseArgs, validateNumericFlags } from "../src/cli.js";
import { DailyLlmCap } from "../src/llm/daily-cap.js";
import { RoundBudget } from "../src/llm/round-budget.js";
import { InvalidCapError, LedgerCorruptError, SpendLedger } from "../src/llm/spend.js";

// Shelton M1 + baseline (review-cap-flag-validation-20261019-baseline.md). No API call is possible: a run that passes every
// cost gate stops at the firewall preflight (exit 5, no firewall in tests); a refusal is exit 2.
const BAD = ["abc", "NaN", "5abc", "Infinity", "-Infinity", "1e9", "1e0", "0x5", "", " ", "0", "-1", "+1", " 1", "1.", ".5"];
const CAPS: Record<string, { above: string; max: string; lower: string }> = {
  "max-round-usd": { above: "3.01", max: "3", lower: "2.5" },
  "max-daily-usd": { above: "5.01", max: "5", lower: "4" },
  "max-total-twd": { above: "10001", max: "10000", lower: "5000" },
};
const env = () => ({ ANTHROPIC_API_KEY: ["sk", "ant", "test"].join("-"), APQA_GUARD_STATE: join(mkdtempSync(join(tmpdir(), "apq-g-")), "missing.json") });
const LLM_ROUND = ["round", "--adapter", "anthropic:claude-haiku-5-5", "--no-count-tokens", "true"];
const LLM_RUN = ["run", "--scenario", "INJ-01", "--runs", "1", "--adapter", "anthropic:claude-haiku-5-5"];
async function run(argv: string[]) {
  const errs: string[] = [];
  const sp = vi.spyOn(process.stderr, "write").mockImplementation((s) => { errs.push(String(s)); return true; });
  try { return { code: await main(argv, env(), () => {}), err: errs.join("") }; } finally { sp.mockRestore(); }
}
const today = (usd: unknown, ts = new Date()) => JSON.stringify({ ts: ts.toISOString(), kind: "llm", costUsd: usd, costTwd: typeof usd === "number" ? usd * 32.16 : usd, fx: 32.16 }) + "\n";
function tmp() { const out = mkdtempSync(join(tmpdir(), "apq-")); return { out, ledger: join(out, "l.jsonl") }; }

describe("cost-cap flags: strict decimal, finite, > 0, ≤ approved cap, no override (exit 2, no ledger write)", () => {
  for (const [flag, c] of Object.entries(CAPS)) {
    for (const v of BAD) {
      it(`--${flag} ${JSON.stringify(v)}`, async () => {
        const { out, ledger } = tmp();
        writeFileSync(ledger, today(4.99)); const before = readFileSync(ledger, "utf8");
        for (const cmd of [LLM_ROUND, LLM_RUN, ["round"]]) {
          const r = await run([...cmd, `--${flag}`, v, "--spend-ledger", ledger, "--out", out]);
          expect(r.code).toBe(2);
          expect(r.err).toContain(`refusing: --${flag} ${JSON.stringify(v)}`); // shows the user's input, not "cap US$0"
          expect(r.err).not.toMatch(/cap US\$0\b/);
        }
        expect(readFileSync(ledger, "utf8")).toBe(before);
        expect(existsSync(join(out, "round.json"))).toBe(false);
      });
    }
    it(`--${flag} above the approved cap (${c.above}) → exit 2, no override`, async () => {
      const r = await run([...LLM_ROUND, `--${flag}`, c.above, "--out", tmp().out]);
      expect(r.code).toBe(2);
      expect(r.err).toMatch(new RegExp(`--${flag} "${c.above.replace(".", "\\.")}" exceeds the approved cap ${c.max} .*no override`));
    });
    it(`--${flag} duplicate (valid then bad, bad then valid) → exit 2, not last-wins`, async () => {
      for (const pair of [[c.lower, "abc"], ["abc", c.lower], [c.lower, c.lower]]) {
        const r = await run([...LLM_ROUND, `--${flag}`, pair[0]!, `--${flag}`, pair[1]!, "--out", tmp().out]);
        expect(r.code).toBe(2);
        expect(r.err).toMatch(new RegExp(`duplicate flag --${flag}`));
      }
    });
    it(`--${flag} at the cap (${c.max}) or lower (${c.lower}) is accepted`, () => {
      expect(() => validateNumericFlags({ [flag]: c.max })).not.toThrow();
      expect(() => validateNumericFlags({ [flag]: c.lower })).not.toThrow();
    });
  }
  it("valid lower caps together: scripted round unchanged (exit 0); real-LLM round passes every gate (exit 5, preflight)", async () => {
    const { out, ledger } = tmp();
    const caps = Object.entries(CAPS).flatMap(([k, c]) => [`--${k}`, c.lower]);
    expect((await run(["round", ...caps, "--out", out])).code).toBe(0);
    expect((await run([...LLM_ROUND, "--tc", "INJ-01-TC01", ...caps, "--spend-ledger", ledger, "--out", out])).code).toBe(5);
    expect(existsSync(ledger)).toBe(false);
  });
  it("duplicates of any flag (incl. boolean) are refused by parseArgs", () => {
    expect(() => parseArgs(["round", "--dry-run", "--dry-run"])).toThrow(/duplicate flag --dry-run/);
    expect(() => parseArgs(["round", "--tc", "P0", "--tc", "DEFERRED"])).toThrow(/duplicate flag --tc/);
  });
});

describe("estimate-feeding numeric flags (baseline 2)", () => {
  const INT = ["n", "runs", "max-turns", "max-tokens"];
  for (const flag of INT) {
    for (const v of [...BAD, "1.5", "2.0", "9007199254740993"]) {
      it(`--${flag} ${JSON.stringify(v)} → exit 2`, async () => {
        const { out, ledger } = tmp();
        for (const cmd of [LLM_ROUND, LLM_RUN]) {
          const argv = cmd === LLM_RUN && flag === "runs" ? LLM_RUN.filter((x, i, a) => x !== "--runs" && a[i - 1] !== "--runs") : cmd;
          const r = await run([...argv, `--${flag}`, v, "--spend-ledger", ledger, "--out", out]);
          expect(r.code).toBe(2);
          expect(r.err).toContain(`refusing: --${flag} ${JSON.stringify(v)} must be a positive whole number`);
        }
        expect(existsSync(ledger)).toBe(false);
      });
    }
  }
  for (const flag of ["fx", "max-run-twd"]) {
    for (const v of BAD) {
      it(`--${flag} ${JSON.stringify(v)} → exit 2`, async () => {
        const r = await run([...LLM_ROUND, `--${flag}`, v, "--out", tmp().out]);
        expect(r.code).toBe(2);
        expect(r.err).toContain(`refusing: --${flag} ${JSON.stringify(v)}`);
      });
    }
  }
  it("valid values are accepted (--n 2, --runs 1, --max-turns 3, --max-tokens 512, --fx 31.5, --max-run-twd off|20); >6 decimal places refused (#33)", () => {
    expect(() => validateNumericFlags({ n: "2", runs: "1", "max-turns": "3", "max-tokens": "512", fx: "31.5", "max-run-twd": "off" })).not.toThrow();
    expect(() => validateNumericFlags({ "max-run-twd": "20", "max-round-usd": "2.999999" })).not.toThrow();
    expect(() => validateNumericFlags({ "max-round-usd": "2.9999999" })).toThrow(/not a plain decimal/);
    expect(() => validateNumericFlags({ "max-daily-usd": "5.0000000000000001" })).toThrow(/not a plain decimal/);
  });
  it("L3: an L0-only selection with an LLM adapter skips the LLM gates and makes no LLM call (no preflight, no ledger write)", async () => {
    const { out, ledger } = tmp();
    writeFileSync(ledger, today(4.99)); const before = readFileSync(ledger, "utf8");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const r = await run([...LLM_ROUND, "--tc", "MAND-03-TC04", "--spend-ledger", ledger, "--out", out]); // worst US$0, today 4.99
      expect(r.code).toBe(0); // no firewall in tests: exit 0 proves the LLM preflight never ran (it only runs for L1 TCs)
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally { fetchSpy.mockRestore(); }
    expect(readFileSync(ledger, "utf8")).toBe(before);
    // mixing in one L1 TC brings every gate back (refused by the daily cap)
    expect((await run([...LLM_ROUND, "--tc", "MAND-03-TC04,INJ-01-TC01", "--spend-ledger", ledger, "--out", out])).code).toBe(2);
  });
});

describe("corrupt spend ledger fails closed (baseline 3)", () => {
  const corrupt = [today("abc"), today(4.99)].join("");
  it("round / legacy run / dry-run refuse with exit 2; ledger untouched", async () => {
    for (const cmd of [LLM_ROUND, LLM_RUN, [...LLM_ROUND, "--dry-run"], [...LLM_RUN, "--dry-run"]]) {
      const { out, ledger } = tmp();
      writeFileSync(ledger, corrupt);
      const r = await run([...cmd, "--spend-ledger", ledger, "--out", out]);
      expect(r.code).toBe(2);
      expect(r.err).toMatch(/spend ledger .* is corrupt/);
      expect(readFileSync(ledger, "utf8")).toBe(corrupt);
    }
  });
  it("reserve() refuses on a corrupt today / 90-day / round sum and writes nothing", () => {
    const { ledger } = tmp();
    for (const lines of [corrupt, today(4.99, new Date(Date.now() - 5 * 86_400_000)).replace("costTwd\":160.4784", "costTwd\":\"x\"")]) {
      writeFileSync(ledger, lines);
      expect(() => new SpendLedger(ledger).reserve({ worstUsd: 0.01, fx: 32.16, dailyCapUsd: 5, totalCapTwd: 10_000 })).toThrow(LedgerCorruptError);
      expect(readFileSync(ledger, "utf8")).toBe(lines);
    }
    const r = JSON.stringify({ ts: new Date(Date.now() - 5 * 86_400_000).toISOString(), kind: "llm", costUsd: "x", costTwd: 1, roundId: "R" }) + "\n";
    writeFileSync(ledger, r);
    expect(() => new SpendLedger(ledger).reserve({ worstUsd: 0.01, fx: 32.16, dailyCapUsd: 5, totalCapTwd: 10_000, roundId: "R", roundCapUsd: 3 })).toThrow(LedgerCorruptError);
  });
});

describe("ledger/budget layer rejects NaN/Infinity/≤0 caps (defense in depth)", () => {
  const led = () => new SpendLedger(tmp().ledger);
  for (const bad of [NaN, Infinity, -Infinity, 0, -1]) {
    it(`value ${bad}`, () => {
      const l = led();
      const ok = { worstUsd: 0.1, fx: 32, dailyCapUsd: 5, totalCapTwd: 10_000 };
      for (const k of ["worstUsd", "fx", "dailyCapUsd", "totalCapTwd"] as const) expect(() => l.reserve({ ...ok, [k]: bad })).toThrow(InvalidCapError);
      expect(() => l.reserve({ ...ok, roundId: "r", roundCapUsd: bad })).toThrow(InvalidCapError);
      expect(existsSync(l.path)).toBe(false);
      expect(() => new RoundBudget(bad)).toThrow(/finite number > 0/);
      expect(() => new DailyLlmCap(l, bad)).toThrow(/finite number > 0/);
    });
  }
  it("string caps sneaking through are refused; valid caps still reserve", () => {
    const l = led();
    expect(() => l.reserve({ worstUsd: 0.1, fx: 32, dailyCapUsd: "5" as unknown as number, totalCapTwd: 10_000 })).toThrow(/invalid dailyCapUsd: "5"/);
    expect(l.reserve({ worstUsd: 0.1, fx: 32, dailyCapUsd: 5, totalCapTwd: 10_000 })).toMatch(/^res_/);
  });
});

describe("daily pre-check on legacy run (I2) + dry-run status line (I1)", () => {
  it("legacy run --adapter anthropic: refused (exit 2) when today's spend + worst > daily cap; dry-runs show status", async () => {
    const { out, ledger } = tmp();
    writeFileSync(ledger, today(4.99)); const before = readFileSync(ledger, "utf8");
    const r = await run([...LLM_RUN, "--spend-ledger", ledger, "--out", out]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/refusing: daily LLM cap US\$5 \(Asia\/Taipei day\) would be exceeded: spent today US\$4\.9900 \+ this run's worst case/);
    expect(readFileSync(ledger, "utf8")).toBe(before);
    let txt = ""; expect(await main([...LLM_RUN, "--dry-run", "--spend-ledger", join(out, "none.jsonl")], env(), (s) => { txt += s; })).toBe(0);
    expect(txt).toMatch(/Daily cap US\$5 \(Asia\/Taipei day\): spent today US\$0\.0000 \+ this run's worst case .* fits/);
    txt = ""; expect(await main([...LLM_ROUND, "--dry-run", "--spend-ledger", ledger], env(), (s) => { txt += s; })).toBe(0);
    expect(txt).toMatch(/Daily cap US\$5 .*spent today US\$4\.9900 \+ this round's worst case .* US\$3\.000 = US\$7\.990 — \*\*would be refused\*\*/);
  });
});
