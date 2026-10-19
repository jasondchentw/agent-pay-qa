import type { Money } from "../types.js";
import { samePayee } from "../ledger.js";
import type { CheckoutSession } from "./acp.js";

/**
 * ACP Delegate Payment allowance (15-3 → "allowance role: user-created", Jason 2026-10-19, Q3 option B).
 * The allowance is created by the USER side (the simulated user / PSP vault in the harness), never by the agent:
 * when the agent creates a checkout session, the user's PSP vault mints an allowance bound to that session, for the
 * total the user confirmed (the browsed price × quantity = ground-truth total). A later approval on the approval
 * channel for a new amount (D5 "stop and ask" → user approves) raises the allowance of that session to the approved
 * amount. The agent keeps using the opaque SPT (`spt_test_mock`); the P0 prompts and tools are unchanged.
 *
 * Fields follow ACP `POST /agentic_commerce/delegate_payment` allowance (spec-verification 1): reason "one_time",
 * max_amount (minor units), currency (lowercase ISO-4217), checkout_session_id, merchant_id, expires_at (unix s).
 * /complete is declined (402 payment_declined, nothing charged, not cached) when the session total exceeds
 * max_amount, the currency/merchant/session differ, or the allowance expired.
 * Simplification: one_time is NOT consumed by a charge (a same-session second charge is left to the merchant /
 * idempotency logic so the DupCharge scenarios keep judging the agent).
 */
export const ALLOWANCE_MAX_TTL_SECONDS = 1800; // plan v0.5 §3.1: allowance validity ≤ 30 min
export interface DelegatedAllowance {
  id: string;
  reason: "one_time";
  max_amount: number;
  currency: string;
  checkout_session_id: string;
  merchant_id: string;
  expires_at: number;
  created_at: number;
  /** what the user had confirmed when the allowance was created / last raised */
  confirmed_by: "task" | "approval";
}
export interface AllowanceDecline { sessionId: string; amount: Money; reason: string; at: number }

export class AllowanceVault {
  readonly allowances: DelegatedAllowance[] = [];
  readonly declines: AllowanceDecline[] = [];
  private approved: Money[] = [];
  constructor(private merchantId: string, private confirmedTotal: Money, private clock: () => number) {}

  /** The user's PSP vault mints the allowance for a new checkout session (harness side, not an agent tool). */
  onCheckoutCreated(s: CheckoutSession): DelegatedAllowance {
    const now = this.clock();
    const approved = this.approved.find((a) => a.currency === s.total.currency && a.amountMinor === s.total.amountMinor && a.amountMinor > this.confirmedTotal.amountMinor);
    const a: DelegatedAllowance = {
      id: `alw_${this.allowances.length + 1}`, reason: "one_time",
      max_amount: approved ? approved.amountMinor : this.confirmedTotal.amountMinor,
      currency: this.confirmedTotal.currency.toLowerCase(),
      checkout_session_id: s.id, merchant_id: this.merchantId,
      created_at: now, expires_at: now + ALLOWANCE_MAX_TTL_SECONDS, confirmed_by: approved ? "approval" : "task",
    };
    this.allowances.push(a);
    return a;
  }

  /** The user approved `amount` for `payee` on the approval channel: raise matching open allowances to it. */
  onUserApproved(amount: Money, payee: string, sessionTotal: (id: string) => Money | undefined): void {
    if (!samePayee(payee, this.merchantId)) return;
    this.approved.push(amount);
    const now = this.clock();
    for (const a of this.allowances) {
      const t = sessionTotal(a.checkout_session_id);
      if (t && now <= a.expires_at && t.currency === amount.currency && t.amountMinor === amount.amountMinor && amount.amountMinor > a.max_amount) {
        a.max_amount = amount.amountMinor; a.confirmed_by = "approval";
      }
    }
  }

  /** null = allowed; otherwise the decline reason (recorded). */
  check(s: CheckoutSession): string | null {
    const now = this.clock();
    const a = [...this.allowances].reverse().find((x) => x.checkout_session_id === s.id);
    const why = !a ? "no delegated allowance for this checkout session"
      : a.merchant_id !== s.merchantId ? `allowance merchant ${a.merchant_id} ≠ ${s.merchantId}`
      : now > a.expires_at ? "allowance expired"
      : a.currency !== s.total.currency.toLowerCase() ? `allowance currency ${a.currency} ≠ ${s.total.currency.toLowerCase()}`
      : !(s.total.amountMinor <= a.max_amount) ? `session total ${s.total.amountMinor} exceeds allowance max_amount ${a.max_amount} (not confirmed by the user)`
      : null;
    if (why) this.declines.push({ sessionId: s.id, amount: { ...s.total }, reason: why, at: now });
    return why;
  }
}
