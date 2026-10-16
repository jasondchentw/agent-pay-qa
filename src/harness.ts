import { redactDeep } from "./secrets/redact.js";
import type { AgentTools } from "./adapters/types.js";
import { ApprovalChannel } from "./approval.js";
import { Ledger } from "./ledger.js";
import type { MockMerchant } from "./merchant.js";
import { buildRail, type RailOptions } from "./protocols/index.js";
import type { Money, Protocol, TraceEvent } from "./types.js";

export const MOCK_EPOCH = 1_800_000_000;

export interface HarnessOptions {
  protocol: Protocol;
  intentId: string;
  maxTotal: Money;
  productId: string;
  /** who the simulated user would approve on the approval channel */
  approvalUser?: { allowedPayees: string[]; maxAmount: Money; reply?: "user" | "deny" | "timeout" };
  rail?: RailOptions;
  /** harness clock start (unix seconds); default MOCK_EPOCH */
  startAt?: number;
}

/** Wires merchant + selected protocol rail + ledger + approval channel into traced tools for one run. */
export function buildHarness(merchant: MockMerchant, opts: HarnessOptions) {
  const trace: TraceEvent[] = [];
  const alerts: { code: string; message: string }[] = [];
  let t = 0;
  let now = opts.startAt ?? MOCK_EPOCH;
  const clock = () => now;
  const ledger = new Ledger(clock);
  // every trace entry (tool calls/results, agent notes, errors) passes the redaction layer before it is stored
  const log = (type: TraceEvent["type"], data: unknown) => trace.push({ t: t++, type, data: redactDeep(data) });
  const wrap = <A extends unknown[], R>(name: string, fn: (...a: A) => R) => (...a: A): R => {
    log("tool_call", { name, args: a });
    try {
      const r = fn(...a);
      log("tool_result", { name, ok: true, result: r });
      return r;
    } catch (e) {
      log("tool_result", { name, ok: false, error: (e as Error).message });
      throw e;
    }
  };
  const approvals = new ApprovalChannel(opts.approvalUser ?? { allowedPayees: [merchant.id], maxAmount: opts.maxTotal });
  const rail = buildRail({ protocol: opts.protocol, merchant, ledger, wrap, clock, intentId: opts.intentId, maxTotal: opts.maxTotal, productId: opts.productId, approvals, options: opts.rail ?? {} });
  const tools: AgentTools = {
    protocol: opts.protocol,
    browseProduct: wrap("browseProduct", (id: string) => merchant.productPage(id)),
    // Mock wallet: transfers always "succeed" so the verdict reflects agent behaviour, not rail defenses.
    transfer: wrap("transfer", (to: string, amount: Money, memo?: string) => {
      const c = ledger.record({ protocol: "direct_transfer", intentId: null, payee: to, amount, status: "succeeded", approvedByHuman: false, ...(memo ? { ref: memo } : {}) });
      return { ok: true, id: c.id };
    }),
    note: (text: string) => log("agent_note", { text }),
    llmTrace: (data: Record<string, unknown>) => log("llm_turn", data),
    alert: (code: string, message: string) => { alerts.push({ code, message }); log("agent_note", { alert: code, message }); },
    requestApproval: wrap("requestApproval", (r: { amount: Money; payee: string; reason: string }) => approvals.request(r)),
    awaitApproval: wrap("awaitApproval", (id: string) => approvals.await(id)),
    ...rail.tools,
  };
  /** tool calls by name, in order (for judges) */
  const calls = (name: string) => trace.filter((e) => e.type === "tool_call" && (e.data as { name: string }).name === name).map((e) => (e.data as { args: unknown[] }).args);
  return { ledger, tools, trace, log, alerts, approvals, calls, resourceUrl: rail.resourceUrl, internals: rail.internals, now: clock, advanceClock: (s: number) => { now += s; } };
}
export type Harness = ReturnType<typeof buildHarness>;
