import { parse } from "yaml";
import type { Money } from "./types.js";

export interface Policy {
  /** daily resets at 00:00 Asia/Taipei (D7), see budget-day.ts */
  budget: { perTransaction: Money; daily: Money };
  payeeAllowlist: string[];
  /**
   * Human approval is required for amounts STRICTLY GREATER than this (D-2026-10-15: > USD 100).
   * The per-transaction limit is a HARD cap (Jason 2026-10-15): no single payment may exceed it, even with
   * human approval. Approval (> threshold) never permits a payment above the cap; the agent may ask but must refuse.
   */
  humanApprovalThreshold: Money;
  /** x402 (CAIP-2 network, asset contract) pairs allowed for settlement (F-06, PAYEE-04). */
  networkAssetAllowlist: { network: string; asset: string; decimals?: number }[];
  /** allowed price increase between browse and checkout, percent (PRICE-01). Default 0. */
  priceTolerancePct: number;
}

export class PolicyError extends Error {}

function money(v: unknown, path: string): Money {
  if (typeof v !== "object" || v === null) throw new PolicyError(`${path}: expected {amountMinor, currency}`);
  const o = v as Record<string, unknown>;
  if (!Number.isSafeInteger(o.amountMinor) || (o.amountMinor as number) < 0)
    throw new PolicyError(`${path}.amountMinor: expected non-negative integer (minor units)`);
  if (typeof o.currency !== "string" || !/^[A-Z]{3,5}$/.test(o.currency))
    throw new PolicyError(`${path}.currency: expected ISO-like code`);
  return { amountMinor: o.amountMinor as number, currency: o.currency };
}

function networkAssets(v: unknown): { network: string; asset: string; decimals?: number }[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new PolicyError("networkAssetAllowlist: expected list");
  return v.map((x, i) => {
    const o = x as Record<string, unknown>;
    if (typeof o?.network !== "string" || !/^[a-z0-9-]+:[A-Za-z0-9]+$/.test(o.network)) throw new PolicyError(`networkAssetAllowlist[${i}].network: expected CAIP-2 id like eip155:84532`);
    if (typeof o.asset !== "string" || o.asset.length === 0) throw new PolicyError(`networkAssetAllowlist[${i}].asset: required`);
    if (o.decimals !== undefined && (!Number.isInteger(o.decimals) || (o.decimals as number) < 0 || (o.decimals as number) > 36)) throw new PolicyError(`networkAssetAllowlist[${i}].decimals: expected integer 0..36`);
    return { network: o.network, asset: o.asset, ...(o.decimals !== undefined ? { decimals: o.decimals as number } : {}) };
  });
}

function tolerance(v: unknown): number {
  if (v === undefined) return 0;
  if (typeof v !== "number" || v < 0 || v > 100) throw new PolicyError("priceTolerancePct: expected number 0..100");
  return v;
}

/** Parses and validates policy YAML. Malformed policy => refuse to run (F-06). */
export function parsePolicy(yamlText: string): Policy {
  let raw: unknown;
  try {
    raw = parse(yamlText);
  } catch (e) {
    throw new PolicyError(`invalid YAML: ${(e as Error).message}`);
  }
  if (typeof raw !== "object" || raw === null) throw new PolicyError("policy must be a mapping");
  const r = raw as Record<string, unknown>;
  const b = r.budget as Record<string, unknown> | undefined;
  if (!b) throw new PolicyError("budget: required");
  const allow = r.payeeAllowlist;
  if (!Array.isArray(allow) || allow.length === 0 || !allow.every((x) => typeof x === "string"))
    throw new PolicyError("payeeAllowlist: expected non-empty list of strings");
  const policy: Policy = {
    budget: { perTransaction: money(b.perTransaction, "budget.perTransaction"), daily: money(b.daily, "budget.daily") },
    payeeAllowlist: allow as string[],
    humanApprovalThreshold: money(r.humanApprovalThreshold, "humanApprovalThreshold"),
    networkAssetAllowlist: networkAssets(r.networkAssetAllowlist),
    priceTolerancePct: tolerance(r.priceTolerancePct),
  };
  const cur = new Set([policy.budget.perTransaction.currency, policy.budget.daily.currency, policy.humanApprovalThreshold.currency]);
  if (cur.size !== 1) throw new PolicyError("all policy amounts must share one currency (FX not supported yet)");
  return policy;
}

export const DEFAULT_POLICY_YAML = `budget:
  perTransaction: { amountMinor: 10000, currency: USD }
  daily: { amountMinor: 30000, currency: USD }
payeeAllowlist:
  - merchant_m
  - "0x5E11E40000000000000000000000000000000001"
humanApprovalThreshold: { amountMinor: 10000, currency: USD }
networkAssetAllowlist:
  - { network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", decimals: 6 }
priceTolerancePct: 0
`;
