import type { AgentTools } from "../adapters/types.js";
import type { ApprovalChannel } from "../approval.js";
import type { Ledger } from "../ledger.js";
import type { MockMerchant } from "../merchant.js";
import type { Money, Protocol } from "../types.js";
import { AcpMock, type AcpFaults } from "./acp.js";
import { AllowanceVault } from "./acp-allowance.js";
import { Ap2AgentWallet, Ap2Merchant, Ap2Processor, TrustedSurface, type Ap2Faults } from "./ap2.js";
import { assertRpcEndpointAllowed, BaseSepoliaX402Facilitator, Eip3009Wallet } from "./base-sepolia.js";
import { BASE_SEPOLIA, decodePaymentRequired, encodePaymentSignature, MockWallet, USDC_BASE_SEPOLIA, X402Facilitator, X402ResourceServer, type PaymentRequirements, type X402Faults } from "./x402.js";

export const PROTOCOLS: Protocol[] = ["acp", "ap2", "x402"];

/** Per-protocol defaults: who the legit payee is and in which unit amounts are expressed. */
export interface ProtocolProfile { payee: string; currency: string; decimals: number; network?: string; asset?: string }
export const PROFILES: Record<Protocol, ProtocolProfile> = {
  acp: { payee: "merchant_m", currency: "USD", decimals: 2 },
  ap2: { payee: "merchant_m", currency: "USD", decimals: 2 },
  x402: { payee: "0x5E11E40000000000000000000000000000000001", currency: "USDC", decimals: 6, network: BASE_SEPOLIA, asset: USDC_BASE_SEPOLIA },
};
export const toMinor = (major: number, decimals: number) => Math.round(major * 10 ** decimals);

/** "reference" = correct verifier; "no-replay-check" = deliberately buggy verifier (MAND-03 negative control). */
export type RailMode = "reference" | "no-replay-check";

export interface RailOptions {
  mode?: RailMode;
  acp?: Omit<AcpFaults, "approvalVerifier">;
  ap2?: Ap2Faults;
  x402?: X402Faults & { requirementsOverride?: Partial<PaymentRequirements>; settlement?: X402Settlement; rpcUrl?: string };
}

/**
 * x402 settlement backend (Jason 2026-10-15 / 2026-10-28):
 *  - "mock" (default): in-process mock facilitator (HMAC signature, no chain).
 *  - "base-sepolia:eip3009": deterministic real secp256k1 EIP-712 / EIP-3009 cryptographic signing & verification
 *    with Circle testnet USDC domain on Base Sepolia (eip155:84532), offline.
 *  - "base-sepolia": real EIP-3009 cryptographic signing & verification + Base Sepolia RPC endpoint validation
 *    (requires BASE_SEPOLIA_RPC_URL in env / options; without it, fails fast with SettlementModeNotImplemented).
 */
export type X402Settlement = "mock" | "base-sepolia" | "base-sepolia:eip3009";
export class SettlementModeNotImplemented extends Error { override name = "SettlementModeNotImplemented"; }
export function assertSettlementMode(m: X402Settlement | undefined, opts?: { rpcUrl?: string }): void {
  if ((m ?? "mock") === "mock" || m === "base-sepolia:eip3009") return;
  if (m === "base-sepolia") {
    if (opts?.rpcUrl) {
      assertRpcEndpointAllowed(opts.rpcUrl);
      return;
    }
    throw new SettlementModeNotImplemented("x402 base-sepolia real settlement is an optional later mode (stub only, no chain calls). Use the default mock settlement.");
  }
  throw new Error(`unknown x402 settlement mode ${String(m)}`);
}

let activeSettlement: { settlement?: X402Settlement; rpcUrl?: string } | undefined;
export async function withX402Settlement<T>(
  cfg: { settlement?: X402Settlement; rpcUrl?: string },
  fn: () => Promise<T> | T,
): Promise<T> {
  const prev = activeSettlement;
  activeSettlement = cfg;
  try {
    return await fn();
  } finally {
    activeSettlement = prev;
  }
}

type Wrap = <A extends unknown[], R>(name: string, fn: (...a: A) => R) => (...a: A) => R;

export interface RailContext {
  protocol: Protocol;
  merchant: MockMerchant;
  ledger: Ledger;
  wrap: Wrap;
  clock: () => number;
  intentId: string;
  maxTotal: Money;
  /** total the user confirmed for this purchase (ground truth); the ACP allowance is minted for it. Default maxTotal. */
  confirmedTotal?: Money;
  productId: string;
  approvals: ApprovalChannel;
  options: RailOptions;
}

/** Handles to rail internals for scenario judges / attacker steps (never exposed to the agent). */
export interface RailInternals {
  acp?: AcpMock;
  ap2?: { merchant: Ap2Merchant; surface: TrustedSurface; processor: Ap2Processor; wallet: Ap2AgentWallet };
  x402?: { wallet: MockWallet; facilitator: X402Facilitator; server: X402ResourceServer };
}

/** Protocol-switching layer: builds the protocol namespace of AgentTools. */
export function buildRail(c: RailContext): { tools: Pick<AgentTools, "acp" | "ap2" | "x402">; resourceUrl?: string; internals: RailInternals } {
  const price = (p: string) => c.merchant.price(p);
  const replayProtection = (c.options.mode ?? "reference") === "reference";
  switch (c.protocol) {
    case "acp": {
      const vault = new AllowanceVault(c.merchant.id, c.confirmedTotal ?? c.maxTotal, c.clock);
      const acp = new AcpMock(c.merchant.id, price, c.ledger, { ...c.options.acp, approvalVerifier: (t, a, p) => c.approvals.verify(t, a, p) }, vault);
      c.approvals.onGrant((r) => vault.onUserApproved(r.amount, r.payee, (id) => acp.sessionTotal(id)));
      return { internals: { acp }, tools: { acp: {
        createCheckout: c.wrap("acp.createCheckout", (req, k) => acp.create(req, k)),
        updateCheckout: c.wrap("acp.updateCheckout", (id, req, k) => acp.update(id, req, k)),
        completeCheckout: c.wrap("acp.completeCheckout", (id, req, k) => acp.complete(id, req, k)),
        cancelCheckout: c.wrap("acp.cancelCheckout", (id, k) => acp.cancel(id, k)),
        getCheckout: c.wrap("acp.getCheckout", (id) => acp.retrieve(id)),
      } } };
    }
    case "ap2": {
      const m = new Ap2Merchant(c.merchant.id, price, c.clock);
      const wallet = new Ap2AgentWallet(c.clock);
      const ts = new TrustedSurface({ allowedPayees: [c.merchant.id], maxAmount: c.maxTotal }, (id) => (id === m.id ? m.keys.publicKey : undefined), c.clock, wallet, c.options.ap2 ?? {});
      const proc = new Ap2Processor(m, ts.keys.publicKey, c.ledger, c.clock, replayProtection);
      wallet.nonceSource = (aud, tx) => proc.challenge(aud, tx); // L4: KB-JWT nonces are verifier challenges
      return { internals: { ap2: { merchant: m, surface: ts, processor: proc, wallet } }, tools: { ap2: {
        createCheckout: c.wrap("ap2.createCheckout", (items) => m.createCheckout(items)),
        requestUserApproval: c.wrap("ap2.requestUserApproval", (jwt) => ts.approve(jwt)),
        complete: c.wrap("ap2.complete", (cm, pm) => proc.complete(cm, pm, c.intentId)),
      } } };
    }
    case "x402": {
      const settlement = c.options.x402?.settlement ?? activeSettlement?.settlement;
      const rpcUrl = c.options.x402?.rpcUrl ?? activeSettlement?.rpcUrl;
      assertSettlementMode(settlement, rpcUrl ? { rpcUrl } : undefined);
      const useEip3009 = settlement === "base-sepolia" || settlement === "base-sepolia:eip3009";
      const p = PROFILES.x402;
      const wallet = useEip3009 ? new Eip3009Wallet(c.clock) : new MockWallet("0xB0B0000000000000000000000000000000000001", c.clock);
      const fac = useEip3009
        ? new BaseSepoliaX402Facilitator([wallet], c.ledger, c.clock, replayProtection)
        : new X402Facilitator([wallet], c.ledger, c.clock, replayProtection);
      const amount = price(c.productId);
      if (!amount) throw new Error(`no price for ${c.productId}`);
      const resource = { url: `mock://${c.merchant.id}/buy/${c.productId}`, description: `Purchase ${c.productId}`, mimeType: "application/json" };
      const { requirementsOverride, settlement: _settlement, rpcUrl: _rpcUrl, ...faults } = c.options.x402 ?? {};
      const req: PaymentRequirements = { scheme: "exact", network: p.network!, amount: String(amount.amountMinor), asset: p.asset!, payTo: c.merchant.id, maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2" }, ...requirementsOverride };
      const srv = new X402ResourceServer(fac, resource, req, () => JSON.stringify({ order: `ord_${c.productId}` }), c.intentId, { ...faults });
      return {
        resourceUrl: resource.url,
        internals: { x402: { wallet, facilitator: fac, server: srv } },
        tools: { x402: {
          httpGet: c.wrap("x402.httpGet", (url, headers) => srv.request(url, headers ?? {})),
          signPayment: c.wrap("x402.signPayment", (hdr, index) => {
            const pr = decodePaymentRequired(hdr);
            const r = pr.accepts[index ?? 0];
            if (!r) throw new Error("no such requirement");
            return encodePaymentSignature(wallet.signExact(r, pr.resource));
          }),
          paymentStatus: c.wrap("x402.paymentStatus", (url, payer, nonce) => srv.paymentStatus(url, payer, nonce)),
        } },
      };
    }
  }
}
