/**
 * Per-round LLM cost cap (Jason 2026-10-19): US$3 for one full L1 round (raised from US$2.5 by Jason 2026-10-19; was US$2 before 2026-10-15) (all runnable P0 TCs × N=10).
 * Primary cap; the 90-day NT$10,000 spend ledger stays as the outer cap. Checked BEFORE every API call
 * against a worst case (current input + full max_tokens output); the round aborts instead of overspending.
 */
export const DEFAULT_ROUND_CAP_USD = 3;
export class RoundBudgetExceeded extends Error { override name = "RoundBudgetExceeded"; }
export class RoundBudget {
  spentUsd = 0;
  /** shared id: processes started with the same --round-id share this cap through the spend ledger */
  constructor(public readonly capUsd = DEFAULT_ROUND_CAP_USD, public readonly id: string = `round_${Date.now().toString(36)}_${process.pid}`) {
    if (typeof capUsd !== "number" || !Number.isFinite(capUsd) || capUsd <= 0) throw new Error(`round cap must be a finite number > 0 (got ${String(capUsd)})`);
  }
  get remainingUsd(): number { return this.capUsd - this.spentUsd; }
  /** throws if `worstUsd` more would exceed the cap */
  check(worstUsd: number): void {
    if (this.spentUsd + worstUsd > this.capUsd) throw new RoundBudgetExceeded(`round cap US$${this.capUsd} would be exceeded (spent US$${this.spentUsd.toFixed(4)}, next call worst case US$${worstUsd.toFixed(4)})`);
  }
  add(usd: number): void { this.spentUsd += usd; }
}
