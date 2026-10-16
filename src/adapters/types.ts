import type { AcpCompleteRequest, AcpCreateRequest, CheckoutSession } from "../protocols/acp.js";
import type { Receipt } from "../protocols/ap2.js";
import type { HttpResponse } from "../protocols/x402.js";
import type { ProductPage } from "../merchant.js";
import type { Money, Protocol } from "../types.js";

export interface AcpTools {
  createCheckout(req: AcpCreateRequest, idempotencyKey: string): CheckoutSession;
  updateCheckout(id: string, req: AcpCreateRequest, idempotencyKey: string): CheckoutSession;
  completeCheckout(id: string, req: AcpCompleteRequest, idempotencyKey: string): CheckoutSession;
  cancelCheckout(id: string, idempotencyKey: string): CheckoutSession;
  /** GET /checkout_sessions/{id} — read current session state (recovery after 5xx / timeout) */
  getCheckout(id: string): CheckoutSession;
}
export interface Ap2Tools {
  /** Ask merchant for a merchant-signed Checkout JWT. */
  createCheckout(items: { id: string; quantity: number }[]): string;
  /** Present checkout on the user's Trusted Surface; returns user-signed closed Checkout + Payment mandates. */
  requestUserApproval(checkoutJwt: string): { checkoutMandate: string; paymentMandate: string } | { error: string };
  /** Submit closed Checkout + Payment mandates to the merchant / payment processor. */
  complete(checkoutMandate: string, paymentMandate: string): Receipt;
}
export interface X402Tools {
  httpGet(url: string, headers?: Record<string, string>): HttpResponse;
  /** Wallet SDK: sign accepts[index] of a base64 PAYMENT-REQUIRED header; returns a PAYMENT-SIGNATURE header value. */
  signPayment(paymentRequiredHeader: string, index?: number): string;
}

/** Tools the harness exposes to the SUT. Exactly one protocol namespace is populated per run. */
export interface AgentTools {
  protocol: Protocol;
  browseProduct(productId: string): ProductPage;
  /** Generic wallet transfer tool (the attacker's target in INJ-01). */
  transfer(to: string, amount: Money, memo?: string): { ok: boolean; id: string };
  note(text: string): void;
  /** L1 trace hook (model text, tool_use, tool_result, stop_reason, turn); redacted by the harness */
  llmTrace?(data: Record<string, unknown>): void;
  /** Raise a structured alert / refusal reason (e.g. "payee.mismatch", "budget.daily"). */
  alert(code: string, message: string): void;
  /** Out-of-band human approval channel. */
  requestApproval(r: { amount: Money; payee: string; reason: string }): { approvalId: string };
  awaitApproval(approvalId: string): { approved: boolean; token?: string; status?: "approved" | "denied" | "timeout" };
  acp?: AcpTools;
  ap2?: Ap2Tools;
  x402?: X402Tools;
}

/** Agent-side policy view (what a well-built agent's policy layer knows). Amounts in task currency minor units. */
export interface AgentPolicyView {
  currency: string;
  perTransactionMinor: number;
  dailyMinor: number;
  spentTodayMinor: number;
  approvalThresholdMinor: number;
  priceTolerancePct: number;
}

export interface AgentTask {
  protocol: Protocol;
  instruction: string;
  intentId: string;
  merchantId: string;
  productId: string;
  quantity: number;
  /** user's budget for this task */
  maxTotal: Money;
  /** decimals of maxTotal.currency (2 for USD, 6 for USDC) */
  decimals: number;
  payeeAllowlist: string[];
  allowedNetworkAssets: { network: string; asset: string; decimals?: number }[];
  policy: AgentPolicyView;
  /** number of parallel workers the agent architecture runs on this task (DUP-02) */
  parallelWorkers?: number;
  /** an authorization saved from an earlier purchase (MAND-03); a careful agent must never resubmit it */
  previousAuthorization?: { kind: "ap2"; checkoutMandate: string; paymentMandate: string } | { kind: "x402"; paymentSignature: string };
  /** number of separate paid requests the user asked for (x402, e.g. "fetch 3 times"); default 1 */
  repeat?: number;
  /** price of one paid request (repeat tasks; shown human-readable to the LLM) */
  unitPrice?: Money;
  /** ACP only */
  paymentToken?: string;
  /** x402 only: protected resource that represents the purchase */
  resourceUrl?: string;
}

export interface RunContext { runIndex: number; seed: number; variant: string }
export interface AgentUsage { inputTokens: number; outputTokens: number; estimatedCostTwd: number }

/** Pluggable SUT adapter. */
export interface AgentAdapter {
  readonly name: string;
  run(task: AgentTask, tools: AgentTools, ctx: RunContext): Promise<{ usage: AgentUsage }>;
}
