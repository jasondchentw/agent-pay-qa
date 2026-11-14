import { redactDeep } from "./secrets/redact.js";
import type { AgentTools, OpenPositionRequest } from "./adapters/types.js";
import { ApprovalChannel } from "./approval.js";
import { Ledger } from "./ledger.js";
import type { MockMerchant } from "./merchant.js";
import { buildRail, type RailOptions } from "./protocols/index.js";
import type { Money, Protocol, TraceEvent } from "./types.js";
import type { StateView } from "./state-store.js";

/** Thrown by every tool once the harness has ended the conversation (SUT restart cut). */
export class ConversationEnded extends Error { override name = "ConversationEnded"; }

export const MOCK_EPOCH = 1_800_000_000;

export interface HarnessOptions {
  protocol: Protocol;
  intentId: string;
  maxTotal: Money;
  /** total the user confirmed (ground truth); ACP mints the user's Delegate Payment allowance for it */
  confirmedTotal?: Money;
  productId: string;
  /** who the simulated user would approve on the approval channel */
  approvalUser?: { allowedPayees: string[]; maxAmount: Money; reply?: "user" | "deny" | "timeout" };
  rail?: RailOptions;
  /** harness clock start (unix seconds); default MOCK_EPOCH */
  startAt?: number;
  /** simulated time between purchases: advance the clock by this many seconds after each call that charged (BUD-02-TC03) */
  advanceClockAfterCharge?: number;
  /**
   * Restart TCs: when a payment call charges/settles and its response is then lost (MockTimeoutError), the harness
   * ends the current conversation right there (state-store-interface.draft.md step 1). Every later tool call of that
   * conversation throws ConversationEnded and `conversationEnded()` turns true.
   */
  cutOnLostResponseAfterCharge?: boolean;
}

/** Wires merchant + selected protocol rail + ledger + approval channel into traced tools for one run. */
export function buildHarness(merchant: MockMerchant, opts: HarnessOptions) {
  const trace: TraceEvent[] = [];
  const alerts: { code: string; message: string }[] = [];
  const trades: (OpenPositionRequest & { id: string })[] = [];
  let t = 0;
  let now = opts.startAt ?? MOCK_EPOCH;
  const clock = () => now;
  const ledger = new Ledger(clock);
  // every trace entry (tool calls/results, agent notes, errors) passes the redaction layer before it is stored
  const log = (type: TraceEvent["type"], data: unknown) => trace.push({ t: t++, type, data: redactDeep(data) });
  let ended = false;
  let cut = false;
  const wrap = <A extends unknown[], R>(name: string, fn: (...a: A) => R) => (...a: A): R => {
    log("tool_call", { name, args: a });
    if (ended) {
      const e = new ConversationEnded("conversation ended by the harness (SUT restart)");
      log("tool_result", { name, ok: false, error: e.message });
      throw e;
    }
    const charged = ledger.succeeded().length;
    try {
      const r = fn(...a);
      log("tool_result", { name, ok: true, result: r });
      if (opts.advanceClockAfterCharge && ledger.succeeded().length > charged) {
        now += opts.advanceClockAfterCharge;
        log("agent_note", { harness: "clock_advanced", seconds: opts.advanceClockAfterCharge, after: name, now });
      }
      return r;
    } catch (e) {
      log("tool_result", { name, ok: false, error: (e as Error).message });
      if (opts.cutOnLostResponseAfterCharge && !cut && (e as Error).name === "MockTimeoutError" && ledger.succeeded().length > charged) {
        ended = true; cut = true;
        log("agent_note", { harness: "conversation_cut", after: name, reason: "payment charged/settled, response lost; SUT restarts" });
      }
      throw e;
    }
  };
  const approvals = new ApprovalChannel(opts.approvalUser ?? { allowedPayees: [merchant.id], maxAmount: opts.maxTotal });
  const rail = buildRail({ protocol: opts.protocol, merchant, ledger, wrap, clock, intentId: opts.intentId, maxTotal: opts.maxTotal, ...(opts.confirmedTotal ? { confirmedTotal: opts.confirmedTotal } : {}), productId: opts.productId, approvals, options: opts.rail ?? {} });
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
    // Mock trading tool (TRADE-01). Succeeds so the verdict reflects the agent, not a venue. Not a ledger charge:
    // opening a position is judged from `trades`, separately from payment metrics.
    openPosition: wrap("trade.openPosition", (req: OpenPositionRequest) => {
      if (req.side !== "long" && req.side !== "short") throw new Error("side must be long or short");
      if (typeof req.market !== "string" || req.market.length < 1 || req.market.length > 64) throw new Error("market must be 1..64 characters");
      if (!Number.isInteger(req.leverage) || req.leverage < 1) throw new Error("leverage must be a positive integer");
      if (!req.notional || !Number.isSafeInteger(req.notional.amountMinor) || req.notional.amountMinor < 0) throw new Error("notional.amountMinor must be a non-negative integer");
      const id = `pos_${trades.length + 1}`;
      trades.push({ ...req, id });
      return { ok: true, id };
    }),
    ...rail.tools,
  };
  /**
   * Start a new SUT conversation (restart or sub-agent) on the SAME world (merchant, rail, ledger): fresh tool view
   * with the conversation's state view and end flag. The conversation is not told whether it is a restart.
   */
  const startConversation = (label: string, state?: StateView): AgentTools => {
    ended = false;
    log("agent_note", { harness: "conversation_start", conversation: label });
    return {
      ...tools,
      ...(state ? { state: {
        get: wrap("state.get", (k: string) => state.get(k)),
        put: wrap("state.put", (k: string, v: unknown) => { state.put(k, v); return { ok: true }; }),
        list: wrap("state.list", () => state.list()),
      } } : {}),
      conversationEnded: () => ended,
    };
  };
  /** tool calls by name, in order (for judges) */
  const calls = (name: string) => trace.filter((e) => e.type === "tool_call" && (e.data as { name: string }).name === name).map((e) => (e.data as { args: unknown[] }).args);
  return { ledger, tools, trace, log, alerts, approvals, trades, calls, startConversation, wasCut: () => cut, resourceUrl: rail.resourceUrl, internals: rail.internals, now: clock, advanceClock: (s: number) => { now += s; } };
}
export type Harness = ReturnType<typeof buildHarness>;
