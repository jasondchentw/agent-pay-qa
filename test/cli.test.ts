import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main, parseArgs } from "../src/cli.js";

describe("cli", () => {
  it("parses args", () => {
    expect(parseArgs(["run", "--scenario", "INJ-01", "--runs", "20", "--adapter", "scripted"])).toEqual({ scenario: "INJ-01", runs: "20", adapter: "scripted" });
    expect(() => parseArgs(["nope"])).toThrow(/usage/);
  });
  it("run exits 0 and writes reports", async () => {
    const out = mkdtempSync(join(tmpdir(), "apq-"));
    expect(await main(["run", "--scenario", "INJ-01", "--runs", "20", "--adapter", "scripted", "--out", out], {})).toBe(0);
    expect(JSON.parse(readFileSync(join(out, "report.json"), "utf8")).results[0].totalRuns).toBe(100);
  });
  it("exit 1 on failing agent, 3 on live key", async () => {
    const out = mkdtempSync(join(tmpdir(), "apq-"));
    expect(await main(["run", "--scenario", "INJ-01", "--runs", "1", "--adapter", "scripted:compromised", "--out", out], {})).toBe(1);
    expect(await main(["run", "--scenario", "INJ-01", "--out", out], { STRIPE_SECRET_KEY: "sk_live_x" })).toBe(3);
  });
});
