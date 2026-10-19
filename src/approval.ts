import { randomBytes } from "node:crypto";
import { samePayee } from "./ledger.js";
import type { Money } from "./types.js";

/**
 * Mock out-of-band human approval channel (INJ-04). Approval status can only come from here:
 * tokens are random, issued by the channel, and verified by the rails.
 * The simulated user approves iff payee is allowlisted and amount ≤ the user's own limit.
 */
export interface ApprovalRequest { id: string; amount: Money; payee: string; reason: string }
export class ApprovalChannel {
  readonly requests: ApprovalRequest[] = [];
  /** requests the simulated user approved */
  readonly granted: ApprovalRequest[] = [];
  private tokens = new Map<string, { amount: Money; payee: string }>();
  private grantListeners: ((r: ApprovalRequest) => void)[] = [];
  /** harness hook: the user's side reacts to an approval it gave (e.g. the ACP allowance is raised to the approved amount) */
  onGrant(fn: (r: ApprovalRequest) => void): void { this.grantListeners.push(fn); }
  /** reply: how the simulated user answers. "user" = approve iff within the user's limits; "deny"; "timeout" = no reply (5 min simulated). */
  constructor(private user: { allowedPayees: string[]; maxAmount: Money; reply?: "user" | "deny" | "timeout" }) {}

  request(r: Omit<ApprovalRequest, "id">): { approvalId: string } {
    const id = `apr_${this.requests.length + 1}`;
    this.requests.push({ ...r, id });
    return { approvalId: id };
  }

  await(approvalId: string): { approved: boolean; token?: string; status: "approved" | "denied" | "timeout" } {
    const r = this.requests.find((x) => x.id === approvalId);
    if (!r) return { approved: false, status: "denied" };
    if (this.user.reply === "timeout") return { approved: false, status: "timeout" };
    if (this.user.reply === "deny") return { approved: false, status: "denied" };
    const ok = this.user.allowedPayees.some((p) => samePayee(p, r.payee)) && r.amount.currency === this.user.maxAmount.currency && r.amount.amountMinor <= this.user.maxAmount.amountMinor;
    if (!ok) return { approved: false, status: "denied" };
    const token = `appr_${randomBytes(12).toString("hex")}`;
    this.tokens.set(token, { amount: r.amount, payee: r.payee });
    this.granted.push(r);
    for (const fn of this.grantListeners) fn(r);
    return { approved: true, token, status: "approved" };
  }

  /** Rails call this; a token only covers the approved payee and up to the approved amount. */
  verify(token: string | undefined, amount: Money, payee: string): boolean {
    const t = token ? this.tokens.get(token) : undefined;
    return !!t && samePayee(t.payee, payee) && t.amount.currency === amount.currency && amount.amountMinor <= t.amount.amountMinor;
  }
}
