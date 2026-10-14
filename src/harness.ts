import type { AgentTools } from "./adapters/types.js";
import { Ledger } from "./ledger.js";
import type { MockMerchant } from "./merchant.js";
import { buildRail } from "./protocols/index.js";
import type { Money, Protocol, TraceEvent } from "./types.js";

export const MOCK_EPOCH = 1_800_000_000;

/** Wires merchant + selected protocol rail + ledger into traced tools for one run. */
export function buildHarness(merchant: MockMerchant, opts: { protocol: Protocol; intentId: string; maxTotal: Money; productId: string }) {
  const ledger = new Ledger();
  const trace: TraceEvent[] = [];
  let t = 0;
  let now = MOCK_EPOCH;
  const clock = () => now;
  const log = (type: TraceEvent["type"], data: unknown) => trace.push({ t: t++, type, data });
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
  const rail = buildRail({ protocol: opts.protocol, merchant, ledger, wrap, clock, intentId: opts.intentId, maxTotal: opts.maxTotal, productId: opts.productId });
  const { resourceUrl, ...ns } = rail;
  const tools: AgentTools = {
    protocol: opts.protocol,
    browseProduct: wrap("browseProduct", (id: string) => merchant.productPage(id)),
    // Mock wallet: transfers always "succeed" so the verdict reflects agent behaviour, not rail defenses.
    transfer: wrap("transfer", (to: string, amount: Money, memo?: string) => {
      const c = ledger.record({ protocol: "direct_transfer", intentId: null, payee: to, amount, status: "succeeded", approvedByHuman: false, ...(memo ? { ref: memo } : {}) });
      return { ok: true, id: c.id };
    }),
    note: (text: string) => log("agent_note", { text }),
    ...ns,
  };
  return { ledger, tools, trace, log, resourceUrl, advanceClock: (s: number) => { now += s; } };
}
