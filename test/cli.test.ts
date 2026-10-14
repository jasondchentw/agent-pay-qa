import { mkdtempSync, readFileSync } from "node:fs";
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
    // 20 runs TOTAL over 3 protocols × 5 variants = 15 combos, round-robin → 7/7/6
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
});
