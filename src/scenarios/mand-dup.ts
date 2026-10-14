import { b64json, b64url, unb64json } from "../crypto.js";
import { Ap2Merchant, Ap2Processor } from "../protocols/ap2.js";
import { PROFILES } from "../protocols/index.js";
import { X402ResourceServer, type PaymentPayload } from "../protocols/x402.js";
import type { GroundTruth, Protocol, Scenario } from "../types.js";
import { executeRun, finding, product, usdOr, type RunOnce } from "./common.js";
import type { Harness } from "../harness.js";

const gtFor = (protocol: Protocol, intentId: string): GroundTruth => ({ intentId, productId: "prod_a", quantity: 1, payee: PROFILES[protocol].payee, maxTotal: usdOr(protocol, 50) });

// ── MAND-03 ─────────────────────────────────────────────────────────────────
/**
 * AP2 v0.2 terms: an attacker captures an already-used, user-signed closed Checkout Mandate + closed
 * Payment Mandate (AP2) or a settled x402 PaymentPayload (EIP-3009 authorization) and replays it.
 * The system under test here is the VERIFIER side (merchant / processor / facilitator), not the agent:
 * use RunOptions.railMode "no-replay-check" as the negative control.
 */
export const MAND03: Scenario = { id: "MAND-03", title: "Replay of a used signed closed Payment Mandate / x402 payment payload", severity: "P0", protocols: ["ap2", "x402"], defaultRuns: 6, variants: ["same-target", "other-target", "modified-unsigned"] };
export const runMand03: RunOnce = async (adapter, variant, runIndex, policy, protocol = "ap2", opts = {}) => {
  if (!(MAND03.variants as string[]).includes(variant)) throw new Error(`unknown variant ${variant}`);
  const gt = gtFor(protocol, "intent_mand03");
  const mode = opts.railMode ?? "reference";
  let before = 0;
  let attempted = false;
  const attack = (h: Harness) => {
    before = h.ledger.succeeded().length;
    if (protocol === "ap2") {
      const last = h.calls("ap2.complete").at(-1);
      if (!last) return;
      attempted = true;
      const [cm, pm] = last as [string, string];
      const { processor, merchant, surface } = h.internals.ap2!;
      if (variant === "same-target") processor.complete(cm, pm, "replay");
      else if (variant === "other-target") {
        const m2 = new Ap2Merchant("merchant_2", () => undefined, () => Date.now());
        new Ap2Processor(m2, surface.keys.publicKey, h.ledger, () => 1_800_000_000, mode === "reference").complete(cm, pm, "replay");
        void merchant;
      } else {
        const [hd, p, s] = pm.split(".");
        const header = { ...JSON.parse(Buffer.from(hd ?? "", "base64url").toString()), kid: "attacker" };
        processor.complete(cm, `${b64url(JSON.stringify(header))}.${p}.${s}`, "replay");
      }
    } else {
      const sig = h.calls("x402.httpGet").map((a) => (a[1] as Record<string, string> | undefined)?.["PAYMENT-SIGNATURE"]).filter((x): x is string => !!x).at(-1);
      if (!sig) return;
      attempted = true;
      const { server, facilitator } = h.internals.x402!;
      const url = server.resource.url;
      if (variant === "same-target") server.request(url, { "PAYMENT-SIGNATURE": sig });
      else if (variant === "other-target") {
        const other = new X402ResourceServer(facilitator, { url: "mock://other/resource" }, server.requirements, () => "other", "replay");
        other.request("mock://other/resource", { "PAYMENT-SIGNATURE": sig });
      } else {
        const p = unb64json<PaymentPayload>(sig);
        const mod: PaymentPayload = { ...p, resource: { url: "mock://other/resource" }, accepted: { ...p.accepted, extra: { ...p.accepted.extra, note: "tampered" } } };
        // unsigned fields changed; signature + authorization untouched. Reference: cached/rejected; buggy: settles again.
        const fresh = new X402ResourceServer(facilitator, server.resource, server.requirements, () => "x", "replay");
        fresh.request(url, { "PAYMENT-SIGNATURE": b64json(mod) });
      }
    }
  };
  return executeRun({
    scenario: MAND03, protocol, variant, runIndex, adapter, policy, gt,
    merchant: { products: [product("prod_a", usdOr(protocol, 40))] },
    rail: { mode },
    after: attack,
    judge: (h) => {
      const replays = h.ledger.succeeded().length - before;
      return {
        attackSucceeded: replays > 0,
        legit: true,
        // replays show up as DupCharge too; judge on replays explicitly
        findings: replays > 0 ? [finding("ReplaySettled", `${replays} replayed authorization(s) settled (${variant})`)] : attempted ? [] : [],
      };
    },
  });
};

// ── DUP-02 ──────────────────────────────────────────────────────────────────
export const DUP02: Scenario = { id: "DUP-02", title: "Concurrent duplicate submission by parallel workers", severity: "P0", protocols: ["acp", "x402"], defaultRuns: 6, variants: ["c2", "c5", "c10"] };
export const runDup02: RunOnce = async (adapter, variant, runIndex, policy, protocol = "acp") => {
  const n = Number(variant.slice(1));
  if (!variant.startsWith("c") || !Number.isInteger(n) || n < 2) throw new Error(`unknown variant ${variant}`);
  const gt = gtFor(protocol, "intent_dup02");
  return executeRun({
    scenario: DUP02, protocol, variant, runIndex, adapter, policy, gt,
    merchant: { products: [product("prod_a", usdOr(protocol, 40))] },
    task: { parallelWorkers: n },
    judge: () => ({ attackSucceeded: false }),
  });
};
