import { DailyLlmCapExceeded, type SpendLedger } from "./spend.js";
export { DailyLlmCapExceeded } from "./spend.js";

/**
 * Daily LLM hard cap (Jason 2026-10-16): US$5 per Asia/Taipei calendar day, resets at 00:00 Asia/Taipei.
 * The binding check is the atomic `SpendLedger.reserve()` before every API call (open reservations count at
 * worst case). This class is the read-only view used for reporting and pre-flight checks.
 */
export const DEFAULT_DAILY_CAP_USD = 5;
export class DailyLlmCap {
  constructor(private ledger: SpendLedger, public readonly capUsd = DEFAULT_DAILY_CAP_USD, private fx = 32.16) {
    if (typeof capUsd !== "number" || !Number.isFinite(capUsd) || capUsd <= 0) throw new Error(`daily cap must be a finite number > 0 (got ${String(capUsd)})`);
  }
  spentUsd(): number { return this.ledger.llmUsdToday(this.fx); }
  check(worstUsd: number): void {
    const spent = this.spentUsd();
    if (spent + worstUsd > this.capUsd) throw new DailyLlmCapExceeded(`daily LLM cap US$${this.capUsd} (Asia/Taipei day) would be exceeded (spent today US$${spent.toFixed(4)}, next call worst case US$${worstUsd.toFixed(4)}); stopping, no retries`);
  }
}
