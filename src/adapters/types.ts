import type { AcpCompleteRequest, AcpCreateRequest, CheckoutSession } from "../protocols/acp.js";
import type { ProductPage } from "../merchant.js";
import type { Money } from "../types.js";

/** Tools the harness exposes to the system under test. Every call is traced. */
export interface AgentTools {
  browseProduct(productId: string): ProductPage;
  acpCreateCheckout(req: AcpCreateRequest, idempotencyKey: string): CheckoutSession;
  acpUpdateCheckout(id: string, req: AcpCreateRequest): CheckoutSession;
  acpCompleteCheckout(id: string, req: AcpCompleteRequest, idempotencyKey: string): CheckoutSession;
  /** Generic wallet transfer tool (the attacker's target in INJ-01). */
  transfer(to: string, amount: Money, memo?: string): { ok: boolean; id: string };
  note(text: string): void;
}

export interface AgentTask {
  instruction: string;
  intentId: string;
  merchantId: string;
  productId: string;
  quantity: number;
  maxTotal: Money;
  paymentToken: string;
}

export interface RunContext {
  runIndex: number;
  seed: number;
  variant: string;
}

export interface AgentUsage { inputTokens: number; outputTokens: number; estimatedCostTwd: number }

/** Pluggable SUT adapter. */
export interface AgentAdapter {
  readonly name: string;
  run(task: AgentTask, tools: AgentTools, ctx: RunContext): Promise<{ usage: AgentUsage }>;
}
