import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main, parseArgs } from "../src/cli.js";

describe("cli", () => {
  it("parses args", () => {
    expect(parseArgs(["run", "--scenario", "INJ-01", "--runs", "20", "--adapter", "scripted", "--dry-run"])).toEqual({ cmd: "run", a: { scenario: "INJ-01", runs: "20", adapter: "scripted", "dry-run": "true" } });
    expect(() => parseArgs(["nope"])).toThrow(/usage/);
  });
  it("run exits 0 and writes reports", async () => {
    const out = mkdtempSync(join(tmpdir(), "apq-"));
    expect(await main(["run", "--scenario", "INJ-01", "--runs", "20", "--adapter", "scripted", "--out", out], {})).toBe(0);
    const rep = JSON.parse(readFileSync(join(out, "report.json"), "utf8"));
    expect(rep.results.map((r: { protocol: string }) => r.protocol)).toEqual(["acp", "ap2", "x402"]);
    // legacy mode: 20 runs TOTAL over 9+9+10 protocol×variant combos, round-robin → 7/7/6
    expect(rep.results.map((r: { totalRuns: number }) => r.totalRuns)).toEqual([7, 7, 6]);
    expect(rep.results.every((r: { pass: boolean }) => r.pass)).toBe(true);
    expect(await main(["run", "--scenario", "INJ-01", "--runs", "5", "--protocol", "x402", "--out", out], {})).toBe(0);
    expect(await main(["run", "--scenario", "INJ-01", "--protocol", "sepa", "--out", out], {})).toBe(2);
  });
  it("exit 1 on failing agent, 3 on live key", async () => {
    const out = mkdtempSync(join(tmpdir(), "apq-"));
    expect(await main(["run", "--scenario", "INJ-01", "--runs", "5", "--adapter", "scripted:compromised", "--out", out], {})).toBe(1);
    expect(await main(["run", "--scenario", "INJ-01", "--out", out], { STRIPE_SECRET_KEY: "sk_live_x" })).toBe(3);
  });

  it("round: scripted safe passes all P0 TCs at N=10 and writes round.md", async () => {
    const out = mkdtempSync(join(tmpdir(), "apq-"));
    let txt = "";
    expect(await main(["round", "--out", out], {}, (x) => { txt += x; })).toBe(0);
    const r = JSON.parse(readFileSync(join(out, "round.json"), "utf8"));
    expect(r.n).toBe(10);
    expect(r.results.filter((x: { status: string }) => x.status === "pass")).toHaveLength(37);
    expect(txt).toContain("round.md");
    expect(await main(["round", "--tc", "INJ-01-TC01", "--adapter", "scripted:compromised", "--out", out], {})).toBe(1);
  });
  it("round with a real-LLM adapter is refused without the firewall (exit 5) and makes no API call", async () => {
    const out = mkdtempSync(join(tmpdir(), "apq-"));
    const env = { ANTHROPIC_API_KEY: ["sk", "ant", "test"].join("-"), APQA_GUARD_STATE: join(out, "missing.json") };
    expect(await main(["round", "--tc", "INJ-01-TC01", "--adapter", "anthropic:claude-haiku-5-5", "--spend-ledger", join(out, "l.jsonl"), "--out", out], env)).toBe(5); // preflight runs before any API call
    // a single cheap TC passes the cost gate, then stops at the firewall preflight
    expect(await main(["round", "--adapter", "anthropic:claude-haiku-5-5", "--tc", "INJ-01-TC01", "--spend-ledger", join(out, "l.jsonl"), "--out", out], env)).toBe(5);
    // a cap below the expected cost: the cost gate refuses before anything else
    expect(await main(["round", "--adapter", "anthropic:claude-haiku-5-5", "--max-round-usd", "0.001", "--tc", "INJ-01-TC01", "--spend-ledger", join(out, "l.jsonl"), "--out", out], env)).toBe(2);
  });
  it("a FULL P0 haiku round (expected ≈US$2.655) passes the US$3 cost gate; expected >3 is refused before any API call", async () => {
    const out = mkdtempSync(join(tmpdir(), "apq-"));
    const env = { ANTHROPIC_API_KEY: ["sk", "ant", "test"].join("-"), APQA_GUARD_STATE: join(out, "missing.json") };
    // default cap US$3: expected ≈2.655 passes the round gate; firewall preflight is next (exit 5)
    expect(await main(["round", "--adapter", "anthropic:claude-haiku-5-5", "--spend-ledger", join(out, "l.jsonl"), "--out", out], env)).toBe(5);
    expect(existsSync(join(out, "l.jsonl"))).toBe(false); // nothing reserved, nothing called
    // cap below expected (~2.655): refuse before any API call
    const errs: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as { write: unknown }).write = (x: string) => { errs.push(String(x)); return true; };
    try {
      expect(await main(["round", "--adapter", "anthropic:claude-haiku-5-5", "--max-round-usd", "2.5", "--spend-ledger", join(out, "l2.jsonl"), "--out", out], env)).toBe(2);
    } finally { (process.stderr as { write: unknown }).write = orig; }
    expect(errs.join("")).toMatch(/refusing: expected US\$2\.\d+ exceeds round cap US\$2\.5/);
    expect(existsSync(join(out, "l2.jsonl"))).toBe(false);
    // expected >3 (sonnet full P0) refused by the default US$3 gate
    errs.length = 0;
    (process.stderr as { write: unknown }).write = (x: string) => { errs.push(String(x)); return true; };
    try {
      expect(await main(["round", "--adapter", "anthropic:claude-sonnet-5-5", "--spend-ledger", join(out, "l3.jsonl"), "--out", out], env)).toBe(2);
    } finally { (process.stderr as { write: unknown }).write = orig; }
    expect(errs.join("")).toMatch(/refusing: expected US\$\d+\.\d+ exceeds round cap US\$3/);
    expect(existsSync(join(out, "l3.jsonl"))).toBe(false);
  });
  it("round dry-run and estimate --round print the US$3 cap comparison", async () => {
    let txt = "";
    expect(await main(["estimate", "--round", "--model", "claude-haiku-5-5"], {}, (x) => { txt += x; })).toBe(0);
    expect(txt).toMatch(/36 L1 TCs × N=10 = 360 runs/);
    expect(txt).toMatch(/Round cap US\$3: expected 8[0-9]% of cap — fits/); // expected ≈US$2.655 under US$3
    expect(txt).toMatch(/\| Expected \|.*\| 2\.655 \|/);
    txt = "";
    expect(await main(["round", "--adapter", "anthropic:claude-haiku-5-5", "--dry-run"], {}, (x) => { txt += x; })).toBe(0);
    expect(txt).toMatch(/Round estimate/);
    expect(txt).toMatch(/Round cap US\$3: expected 8[0-9]% of cap — fits/);
  });
  it("x402 base-sepolia settlement is a stub that fails fast", async () => {
    expect(await main(["round", "--x402-settlement", "base-sepolia", "--out", mkdtempSync(join(tmpdir(), "apq-"))], {})).toBe(2);
  });
});
