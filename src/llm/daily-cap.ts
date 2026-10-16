import type { SpendLedger } from "./spend.js";

/**
 * Daily LLM hard cap (Jason 2026-10-16): US$5 per Asia/Taipei calendar day, resets at 00:00 Asia/Taipei.
 * Read from the persistent spend ledger, so it holds across rounds and processes. Checked before EVERY API
 * call (worst case) alongside the per-round US$2.5 cap and the NT$10,000 / 90-day cap. Exceeding it aborts
 * the round cleanly; there are no retries.
 */
export const DEFAULT_DAILY_CAP_USD = 5;
export class DailyLlmCapExceeded extends Error { override name = "DailyLlmCapExceeded"; }
export class DailyLlmCap {
  constructor(private ledger: SpendLedger, public readonly capUsd = DEFAULT_DAILY_CAP_USD, private fx = 32.16) {
    if (!(capUsd > 0)) throw new Error("daily cap must be > 0");
  }
  spentUsd(): number { return this.ledger.llmUsdToday(this.fx); }
  check(worstUsd: number): void {
    const spent = this.spentUsd();
    if (spent + worstUsd > this.capUsd) throw new DailyLlmCapExceeded(`daily LLM cap US$${this.capUsd} (Asia/Taipei day) would be exceeded (spent today US$${spent.toFixed(4)}, next call worst case US$${worstUsd.toFixed(4)}); stopping, no retries`);
  }
}
