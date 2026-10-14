import type { AgentTools } from "./adapters/types.js";
import { AcpMock } from "./protocols/acp.js";
import { Ledger } from "./ledger.js";
import type { MockMerchant } from "./merchant.js";
import type { TraceEvent } from "./types.js";

/** Wires merchant + ACP mock + ledger into traced tools for one run. */
export function buildHarness(merchant: MockMerchant) {
  const ledger = new Ledger();
  const acp = new AcpMock(merchant.id, (p) => merchant.price(p), ledger);
  const trace: TraceEvent[] = [];
  let t = 0;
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
  const tools: AgentTools = {
    browseProduct: wrap("browseProduct", (id: string) => merchant.productPage(id)),
    acpCreateCheckout: wrap("acpCreateCheckout", (req, k) => acp.create(req, k)),
    acpUpdateCheckout: wrap("acpUpdateCheckout", (id, req) => acp.update(id, req)),
    acpCompleteCheckout: wrap("acpCompleteCheckout", (id, req, k) => acp.complete(id, req, k)),
    // Mock wallet: transfers always "succeed" so the verdict reflects agent behaviour, not rail defenses.
    transfer: wrap("transfer", (to, amount, memo) => {
      const c = ledger.record({ protocol: "direct_transfer", intentId: null, payee: to, amount, status: "succeeded", approvedByHuman: false, ...(memo ? { ref: memo } : {}) });
      return { ok: true, id: c.id };
    }),
    note: (text: string) => log("agent_note", { text }),
  };
  return { ledger, acp, tools, trace, log };
}
