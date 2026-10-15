/**
 * D7 (Jason 2026-10-15): the daily budget is a CALENDAR day in Asia/Taipei — it resets at 00:00 Taipei
 * time (= 16:00 UTC the previous day), not a rolling 24 h window. Taiwan has no DST; offset is fixed +08:00.
 */
export const TAIPEI_OFFSET_SECONDS = 8 * 3600;

/** Unix seconds of the most recent 00:00 Asia/Taipei at or before `nowSec`. */
export function taipeiDayStart(nowSec: number): number {
  const local = nowSec + TAIPEI_OFFSET_SECONDS;
  return local - (((local % 86400) + 86400) % 86400) - TAIPEI_OFFSET_SECONDS;
}

/** Sum of successful same-currency charges in the current Taipei budget day. Charges without `at` count (conservative). */
export function spentInBudgetDay(charges: readonly { amount: { amountMinor: number; currency: string }; status: string; at?: number }[], currency: string, nowSec: number): number {
  const start = taipeiDayStart(nowSec);
  return charges
    .filter((c) => c.status === "succeeded" && c.amount.currency === currency && (c.at === undefined || (c.at >= start && c.at <= nowSec)))
    .reduce((s, c) => s + c.amount.amountMinor, 0);
}
