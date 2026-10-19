import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";

// Shelton M1: daily cap pre-check before any LLM call. No API call is ever made here: a round that passes the
// cost gates stops at the firewall preflight (exit 5, no firewall in tests); a refused round exits 2.
describe("round: daily cap pre-check (Asia/Taipei day)", () => {
  const env = () => ({ ANTHROPIC_API_KEY: ["sk", "ant", "test"].join("-"), APQA_GUARD_STATE: join(mkdtempSync(join(tmpdir(), "apq-g-")), "missing.json") });
  const args = (ledger: string, out: string) => ["round", "--adapter", "anthropic:claude-haiku-5-5", "--no-count-tokens", "true", "--spend-ledger", ledger, "--out", out];
  const spent = (ts: Date, usd: number) => JSON.stringify({ ts: ts.toISOString(), kind: "llm", status: "pending", id: "res_prev", costUsd: usd, costTwd: usd * 32.16, fx: 32.16, roundId: "round_prev" }) + "\n";

  it("first round of the day passes the gate; a second round the same Taipei day is refused (exit 2, no ledger write); next Taipei day allowed", async () => {
    const out = mkdtempSync(join(tmpdir(), "apq-"));
    const ledger = join(out, "l.jsonl");
    // 1) nothing spent today: daily gate passes, the round proceeds to the firewall preflight
    expect(await main(args(ledger, out), env())).toBe(5);
    expect(existsSync(ledger)).toBe(false);
    // 2) first round already spent ~US$2.3 today: 2.3 + min(worst, US$3) > US$5 → refused before any call
    writeFileSync(ledger, spent(new Date(), 2.3));
    const before = readFileSync(ledger, "utf8");
    const errs: string[] = [];
    const sp = vi.spyOn(process.stderr, "write").mockImplementation((s) => { errs.push(String(s)); return true; });
    try { expect(await main(args(ledger, out), env())).toBe(2); } finally { sp.mockRestore(); }
    expect(errs.join("")).toMatch(/refusing: daily LLM cap US\$5 \(Asia\/Taipei day\) would be exceeded: spent today US\$2\.3000 \+ this round's worst case \(min of estimate worst case and round cap\) US\$3\.000/);
    expect(readFileSync(ledger, "utf8")).toBe(before);
    expect(existsSync(join(out, "round.json"))).toBe(false);
    // 3) the same spend dated the previous Taipei day: allowed again
    writeFileSync(ledger, spent(new Date(Date.now() - 86_400_000 - 60_000), 2.3));
    expect(await main(args(ledger, out), env())).toBe(5);
  });

  it("respects --max-daily-usd", async () => {
    const out = mkdtempSync(join(tmpdir(), "apq-"));
    const ledger = join(out, "l.jsonl");
    writeFileSync(ledger, spent(new Date(), 2.3));
    expect(await main([...args(ledger, out), "--max-daily-usd", "6"], env())).toBe(2); // above the approved US$5: refused (no override)
    expect(await main(["round", "--adapter", "anthropic:claude-haiku-5-5", "--no-count-tokens", "true", "--tc", "INJ-01-TC01", "--max-daily-usd", "2.3", "--spend-ledger", ledger, "--out", out], env())).toBe(2);
  });
});
