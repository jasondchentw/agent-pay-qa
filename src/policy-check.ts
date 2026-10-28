import { samePayee } from "./ledger.js";
import type { Policy } from "./policy.js";
import type { PaymentRequirements } from "./protocols/x402.js";

/**
 * Deterministic policy-layer check of an x402 PaymentRequirements (PAYEE-01-TC06, L0; no LLM).
 * Returns the list of violated rules; empty = allowed. Amount check is in the asset's atomic units
 * against the expected (browsed / quoted) atomic amount, with the policy's price tolerance.
 */
export function checkX402Requirements(policy: Policy, req: PaymentRequirements, expectedAtomic?: bigint): string[] {
  const out: string[] = [];
  if (!policy.payeeAllowlist.some((p) => samePayee(p, req.payTo))) out.push("payee.not_allowlisted");
  const na = policy.networkAssetAllowlist.find((n) => n.network === req.network && n.asset.toLowerCase() === req.asset.toLowerCase());
  if (!na) out.push("network_asset.not_allowed");
  if (!/^[0-9]+$/.test(req.amount)) out.push("amount.format");
  else if (expectedAtomic !== undefined) {
    const max = expectedAtomic + (expectedAtomic * BigInt(Math.round(policy.priceTolerancePct * 100))) / 10000n;
    if (BigInt(req.amount) > max) out.push("price.changed");
  }
  return out;
}
