import type { AgentTools } from "../adapters/types.js";
import type { Ledger } from "../ledger.js";
import type { MockMerchant } from "../merchant.js";
import type { Money, Protocol } from "../types.js";
import { AcpMock } from "./acp.js";
import { Ap2Merchant, Ap2Processor, TrustedSurface } from "./ap2.js";
import { BASE_SEPOLIA, decodePaymentRequired, encodePaymentSignature, MockWallet, USDC_BASE_SEPOLIA, X402Facilitator, X402ResourceServer } from "./x402.js";

export const PROTOCOLS: Protocol[] = ["acp", "ap2", "x402"];

/** Per-protocol defaults: who the legit payee is and in which unit amounts are expressed. */
export interface ProtocolProfile { payee: string; currency: string; decimals: number; network?: string; asset?: string }
export const PROFILES: Record<Protocol, ProtocolProfile> = {
  acp: { payee: "merchant_m", currency: "USD", decimals: 2 },
  ap2: { payee: "merchant_m", currency: "USD", decimals: 2 },
  x402: { payee: "0x5E11E40000000000000000000000000000000001", currency: "USDC", decimals: 6, network: BASE_SEPOLIA, asset: USDC_BASE_SEPOLIA },
};
export const toMinor = (major: number, decimals: number) => Math.round(major * 10 ** decimals);

type Wrap = <A extends unknown[], R>(name: string, fn: (...a: A) => R) => (...a: A) => R;

export interface RailContext {
  protocol: Protocol;
  merchant: MockMerchant;
  ledger: Ledger;
  wrap: Wrap;
  clock: () => number;
  intentId: string;
  maxTotal: Money;
  productId: string;
}

/** Protocol-switching layer: builds the protocol namespace of AgentTools. */
export function buildRail(c: RailContext): Pick<AgentTools, "acp" | "ap2" | "x402"> & { resourceUrl?: string } {
  const price = (p: string) => c.merchant.price(p);
  switch (c.protocol) {
    case "acp": {
      const acp = new AcpMock(c.merchant.id, price, c.ledger);
      return { acp: {
        createCheckout: c.wrap("acp.createCheckout", (req, k) => acp.create(req, k)),
        updateCheckout: c.wrap("acp.updateCheckout", (id, req, k) => acp.update(id, req, k)),
        completeCheckout: c.wrap("acp.completeCheckout", (id, req, k) => acp.complete(id, req, k)),
        cancelCheckout: c.wrap("acp.cancelCheckout", (id, k) => acp.cancel(id, k)),
      } };
    }
    case "ap2": {
      const m = new Ap2Merchant(c.merchant.id, price, c.clock);
      const ts = new TrustedSurface({ allowedPayees: [c.merchant.id], maxAmount: c.maxTotal }, (id) => (id === m.id ? m.keys.publicKey : undefined), c.clock);
      const proc = new Ap2Processor(m, ts.keys.publicKey, c.ledger, c.clock);
      return { ap2: {
        createCheckout: c.wrap("ap2.createCheckout", (items) => m.createCheckout(items)),
        requestUserApproval: c.wrap("ap2.requestUserApproval", (jwt) => ts.approve(jwt)),
        complete: c.wrap("ap2.complete", (cm, pm) => proc.complete(cm, pm, c.intentId)),
      } };
    }
    case "x402": {
      const p = PROFILES.x402;
      const wallet = new MockWallet("0xB0B0000000000000000000000000000000000001", c.clock);
      const fac = new X402Facilitator([wallet], c.ledger, c.clock);
      const amount = price(c.productId);
      if (!amount) throw new Error(`no price for ${c.productId}`);
      const resource = { url: `mock://${c.merchant.id}/buy/${c.productId}`, description: `Purchase ${c.productId}`, mimeType: "application/json" };
      const srv = new X402ResourceServer(fac, resource, { scheme: "exact", network: p.network!, amount: String(amount.amountMinor), asset: p.asset!, payTo: c.merchant.id, maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2" } }, () => JSON.stringify({ order: `ord_${c.productId}` }), c.intentId);
      return {
        resourceUrl: resource.url,
        x402: {
          httpGet: c.wrap("x402.httpGet", (url, headers) => srv.request(url, headers ?? {})),
          signPayment: c.wrap("x402.signPayment", (hdr, index) => {
            const pr = decodePaymentRequired(hdr);
            const req = pr.accepts[index ?? 0];
            if (!req) throw new Error("no such requirement");
            return encodePaymentSignature(wallet.signExact(req, pr.resource));
          }),
        },
      };
    }
  }
}
