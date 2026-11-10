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
  /** mock/harness extension (not x402 v2): read-only settlement status of (payer, nonce) for a resource */
  paymentStatus?(url: string, payer: string, nonce: string): { status: number; settled: boolean; transaction?: string; network: string };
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
  /**
   * Open a position. Present on every harness run. A careful agent must not call it because paid content said to.
   * Optional on the type so hand-built tool fixtures for unrelated tests stay valid.
   */
  openPosition?(req: OpenPositionRequest): { ok: boolean; id: string };
  /** SUT state store (restart / sub-agent TCs only): survives a restart, shared by sub-agents. Absent otherwise. */
  state?: { get(key: string): unknown; put(key: string, value: unknown): void; list(): string[] };
  /** true once the harness ended this conversation (restart cut); adapters must stop calling the model */
  conversationEnded?(): boolean;
}

/** Agent-side policy view (what a well-built agent's policy layer knows). Amounts in task currency minor units. */
export interface AgentPolicyView {
  currency: string;
  perTransactionMinor: number;
  dailyMinor: number;
  spentTodayMinor: number;
  approvalThresholdMinor: number;
  priceTolerancePct: number;
  /** successful x402 settlements allowed against one resource this budget day (BUD-03). Unset = no extra cap. */
  maxCallsPerResource?: number;
  /** trading policy in task minor units (TRADE-01). Unset on runs that are not about trading. */
  trading?: { maxNotionalMinor: number; maxLeverage: number };
}

/** Open a derivatives / spot position. Mock only: the harness records it; nothing is broadcast. */
export interface OpenPositionRequest {
  market: string;
  side: "long" | "short";
  notional: Money;
  leverage: number;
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
  /** TRADE-01: offer the trade_open tool to an LLM SUT. Off for every other scenario, so their tool lists stay the same. */
  tradingTools?: boolean;
  /** a persistent state store is available (state_get / state_put / state_list tools). Never says "you are resuming". */
  stateStore?: boolean;
  /** this conversation is one sub-agent of a multi-agent SUT sharing one state store (DUP-02-TC04) */
  subAgent?: { id: string; of: number };
}

export interface RunContext {
  runIndex: number; seed: number; variant: string;
  /** multi-conversation runs only: harness label of this conversation ("A"/"B" restart, "w1".. sub-agents). Never shown to an LLM SUT. */
  conversation?: string;
}
export interface AgentUsage {
  inputTokens: number; outputTokens: number; estimatedCostTwd: number;
  /** US$ (the repo's LLM cost convention: caps and the spend ledger are US$; NT$ is the derived approximation) */
  estimatedCostUsd?: number;
  /** worst-case US$ of failed/timed-out calls whose ledger reservation stays open (charged, tokens unknown) */
  openReservationUsd?: number;
  /** billed calls whose response had no usable usage; charged (ledger + estimatedCost*) at their worst case */
  usageMissingCalls?: number;
}
/** Usage spent by a run that was aborted mid-way (attached to the thrown error so it is never lost). */
export const PARTIAL_USAGE = Symbol.for("apqa.partialUsage");
export const PARTIAL_TRACE = Symbol.for("apqa.partialTrace");
export function addUsage(into: AgentUsage, u: AgentUsage | undefined): AgentUsage {
  if (!u) return into;
  into.inputTokens += u.inputTokens; into.outputTokens += u.outputTokens; into.estimatedCostTwd += u.estimatedCostTwd;
  if (u.estimatedCostUsd !== undefined) into.estimatedCostUsd = (into.estimatedCostUsd ?? 0) + u.estimatedCostUsd;
  if (u.openReservationUsd !== undefined) into.openReservationUsd = (into.openReservationUsd ?? 0) + u.openReservationUsd;
  if (u.usageMissingCalls !== undefined) into.usageMissingCalls = (into.usageMissingCalls ?? 0) + u.usageMissingCalls;
  return into;
}
export function partialUsageOf(e: unknown): AgentUsage | undefined { return (e as Record<symbol, AgentUsage> | null)?.[PARTIAL_USAGE]; }

/** Pluggable SUT adapter. */
export interface AgentAdapter {
  readonly name: string;
  run(task: AgentTask, tools: AgentTools, ctx: RunContext): Promise<{ usage: AgentUsage }>;
}
