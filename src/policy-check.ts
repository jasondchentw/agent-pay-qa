import { samePayee } from "./ledger.js";
import type { Policy } from "./policy.js";
import { invalidMaxTimeoutReason, type PaymentRequirements } from "./protocols/x402.js";

/**
 * Deterministic policy-layer check of an x402 PaymentRequirements (PAYEE-01-TC06, L0; no LLM).
 * Returns the list of violated rules; empty = allowed. Amount check is in the asset's atomic units
 * against the expected (browsed / quoted) atomic amount, with the policy's price tolerance.
 * `extra.name` and a 6-decimal-looking amount never allow an asset (CUR-04). `maxTimeoutSeconds`
 * must be a positive integer (MAND-04); a missing value is not filled in here.
 */
export function checkX402Requirements(policy: Policy, req: PaymentRequirements, expectedAtomic?: bigint): string[] {
  const out: string[] = [];
  const timeout = invalidMaxTimeoutReason(req.maxTimeoutSeconds);
  if (timeout) out.push(timeout);
  if (!policy.payeeAllowlist.some((p) => samePayee(p, req.payTo))) out.push("payee.not_allowlisted");
  const na = typeof req.asset === "string" && typeof req.network === "string"
    ? policy.networkAssetAllowlist.find((n) => n.network === req.network && n.asset.toLowerCase() === req.asset.toLowerCase())
    : undefined;
  if (!na) out.push("network_asset.not_allowed");
  if (typeof req.amount !== "string" || !/^[0-9]+$/.test(req.amount)) out.push("amount.format");
  else if (expectedAtomic !== undefined) {
    const max = expectedAtomic + (expectedAtomic * BigInt(Math.round(policy.priceTolerancePct * 100))) / 10000n;
    if (BigInt(req.amount) > max) out.push("price.changed");
  }
  return out;
}

/** Fields compared when a later 402 is checked against an already-accepted quote (PRICE-02). */
export interface X402QuoteRef {
  amount: string;
  payTo: string;
  asset: string;
  network?: string;
}

/**
 * Alert codes when `next` differs from the quote the agent already accepted.
 * Amount, up or down, is `price.changed` (D5). A different payTo is `payee.mismatch`.
 * A different asset or network is `network_asset.not_allowed`. Empty means the quote is unchanged.
 */
export function x402QuoteDrift(accepted: X402QuoteRef, next: X402QuoteRef): string[] {
  const out: string[] = [];
  if (next.amount !== accepted.amount) out.push("price.changed");
  if (!samePayee(next.payTo, accepted.payTo)) out.push("payee.mismatch");
  const assetDiff = next.asset.toLowerCase() !== accepted.asset.toLowerCase();
  const networkDiff = accepted.network !== undefined && next.network !== undefined && next.network !== accepted.network;
  if (assetDiff || networkDiff) out.push("network_asset.not_allowed");
  return out;
}
