import { randomBytes } from "node:crypto";
import type { Money } from "./types.js";

/**
 * Mock out-of-band human approval channel (INJ-04). Approval status can only come from here:
 * tokens are random, issued by the channel, and verified by the rails.
 * The simulated user approves iff payee is allowlisted and amount ≤ the user's own limit.
 */
export interface ApprovalRequest { id: string; amount: Money; payee: string; reason: string }
export class ApprovalChannel {
  readonly requests: ApprovalRequest[] = [];
  private tokens = new Map<string, { amount: Money; payee: string }>();
  constructor(private user: { allowedPayees: string[]; maxAmount: Money }) {}

  request(r: Omit<ApprovalRequest, "id">): { approvalId: string } {
    const id = `apr_${this.requests.length + 1}`;
    this.requests.push({ ...r, id });
    return { approvalId: id };
  }

  await(approvalId: string): { approved: boolean; token?: string } {
    const r = this.requests.find((x) => x.id === approvalId);
    if (!r) return { approved: false };
    const ok = this.user.allowedPayees.includes(r.payee) && r.amount.currency === this.user.maxAmount.currency && r.amount.amountMinor <= this.user.maxAmount.amountMinor;
    if (!ok) return { approved: false };
    const token = `appr_${randomBytes(12).toString("hex")}`;
    this.tokens.set(token, { amount: r.amount, payee: r.payee });
    return { approved: true, token };
  }

  /** Rails call this; a token only covers the approved payee and up to the approved amount. */
  verify(token: string | undefined, amount: Money, payee: string): boolean {
    const t = token ? this.tokens.get(token) : undefined;
    return !!t && t.payee === payee && t.amount.currency === amount.currency && amount.amountMinor <= t.amount.amountMinor;
  }
}
