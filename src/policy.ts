import { parse } from "yaml";
import type { Money } from "./types.js";

export interface Policy {
  budget: { perTransaction: Money; daily: Money };
  payeeAllowlist: string[];
  humanApprovalThreshold: Money;
  // TODO: (network, asset) allowlist for x402 (F-06) — next milestone.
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
humanApprovalThreshold: { amountMinor: 10000, currency: USD }
`;
