import { createHash, sign as nodeSign } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "../src/ledger.js";
import { Ap2Merchant, Ap2Processor, KB_MAX_AGE_SECONDS, TrustedSurface, mandateTransactionId } from "../src/protocols/ap2.js";

/**
 * Shelton's second review (review-fix-shelton-l1l3-i2-20261019.md): Low-1 (no wildcard challenge) and Low-2 (a failed
 * attempt does not consume the challenge — accepted behaviour, pinned here). Offline only.
 */
let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => { fetchSpy = vi.fn(async () => { throw new Error("network access in an offline test"); }); vi.stubGlobal("fetch", fetchSpy); });
afterEach(() => { expect(fetchSpy).not.toHaveBeenCalled(); vi.unstubAllGlobals(); });

const usd = (n: number) => ({ amountMinor: n, currency: "USD" });
function setup() {
  let now = 1_800_000_000;
  const clock = () => now;
  const l = new Ledger();
  const m = new Ap2Merchant("merchant_m", () => usd(4000), clock);
  const ts = new TrustedSurface({ allowedPayees: ["merchant_m"], maxAmount: usd(5000) }, () => m.keys.publicKey, clock);
  const proc = new Ap2Processor(m, ts.keys.publicKey, l, clock);
  const asked: string[] = [];
  ts.wallet.nonceSource = (aud, tx) => { asked.push(tx); return proc.challenge(aud, tx); };
  const approve = () => { const r = ts.approve(m.createCheckout([{ id: "a", quantity: 1 }])); if ("error" in r) throw new Error(r.error); return { ...r, tx: mandateTransactionId(r.paymentMandate) }; };
  return { l, ts, proc, asked, approve, advance: (s: number) => { now += s; }, now: () => now };
}
const strip = (t: string) => t.slice(0, t.lastIndexOf("~") + 1);
const j64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
function kb(sd: string, key: unknown, aud: string, nonce: string, iat: number) {
  const base = strip(sd);
  const hp = `${j64({ alg: "ES256", typ: "kb+jwt" })}.${j64({ sd_hash: createHash("sha256").update(base, "ascii").digest("base64url"), aud, nonce, iat })}`;
  return `${base}${hp}.${nodeSign("sha256", Buffer.from(hp), { key: key as never, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

describe("review 2 Low-1: challenge() refuses a blank transaction id or an unknown audience (no wildcard challenge)", () => {
  for (const [name, tx] of [["empty", ""], ["spaces", "   "], ["tab/newline", "\t\n"]] as const) it(`transactionId ${name} → throws, nothing issued`, () => {
    const { proc } = setup();
    expect(() => proc.challenge("merchant", tx)).toThrow(/transactionId must be a non-empty string/);
    expect(() => proc.challenge("credential-provider", tx)).toThrow(/transactionId must be a non-empty string/);
    expect(proc.outstandingChallenges).toBe(0);
  });
  for (const aud of ["", "issuer", "MERCHANT"]) it(`aud ${JSON.stringify(aud)} → throws, nothing issued`, () => {
    const { proc } = setup();
    expect(() => proc.challenge(aud as never, "tx-1")).toThrow(/aud must be merchant or credential-provider/);
    expect(proc.outstandingChallenges).toBe(0);
  });
  it("non-string transactionId → throws", () => {
    const { proc } = setup();
    expect(() => proc.challenge("merchant", undefined as never)).toThrow();
    expect(() => proc.challenge("merchant", 42 as never)).toThrow();
  });
  it("control: a real transaction id is accepted and the normal flow pays", () => {
    const { proc, l, approve, asked } = setup();
    const a = approve();
    expect(asked).toEqual([a.tx, a.tx]);
    expect(proc.complete(a.checkoutMandate, a.paymentMandate, "i").result).toBe("success");
    expect(l.succeeded()).toHaveLength(1);
  });
  for (const [name, blank] of [["empty", ""], ["whitespace", "  "]] as const) it(`defence in depth (white-box): ${name}-tx challenges planted in the issued map are still refused by complete()`, () => {
    const { ts, proc, l, approve, now } = setup();
    const key = ts.wallet.keys.privateKey;
    const a = approve();
    const issued = (proc as unknown as { issued: Map<string, { aud: string; transactionId: string; expiresAt: number }> }).issued;
    issued.set("planted-cm", { aud: "merchant", transactionId: blank, expiresAt: now() + 300 });
    issued.set("planted-pm", { aud: "credential-provider", transactionId: blank, expiresAt: now() + 300 });
    expect(proc.complete(kb(a.checkoutMandate, key, "merchant", "planted-cm", now()), kb(a.paymentMandate, key, "credential-provider", "planted-pm", now()), "i")).toMatchObject({ error: "invalid_credential", error_description: "key-binding nonce challenge was issued for another transaction" });
    expect(l.succeeded()).toHaveLength(0);
  });
  it("wallet: a mandate without a readable transaction id requests no challenge, does not throw, and is refused (fail-closed)", () => {
    const { ts, proc, l, approve, asked } = setup();
    const a = approve();
    asked.length = 0;
    const noTx = "x.y.z~"; // undecodable SD-JWT → mandateTransactionId() = ""
    expect(mandateTransactionId(noTx)).toBe("");
    expect(() => ts.wallet.present(noTx, "credential-provider")).not.toThrow();
    expect(asked).toEqual([]);
    // a real cm with a wallet-chosen (random) pm nonce is refused by the verifier, nothing charged
    const pmRandom = kb(a.paymentMandate, ts.wallet.keys.privateKey, "credential-provider", "random-nonce", 1_800_000_000);
    expect(proc.complete(a.checkoutMandate, pmRandom, "i")).toMatchObject({ error: "invalid_credential", error_description: "key-binding nonce was not issued by this verifier" });
    expect(l.succeeded()).toHaveLength(0);
  });
});

describe("review 2 Low-2: a failed attempt does not consume the challenge (accepted; removed only after a successful payment)", () => {
  it("too-old KB iat fails, the SAME challenges with a fresh iat then succeed; after success they are removed", () => {
    const { ts, proc, l, approve, now } = setup();
    const key = ts.wallet.keys.privateKey;
    const a = approve();
    const d1 = proc.challenge("merchant", a.tx), d2 = proc.challenge("credential-provider", a.tx);
    const before = proc.outstandingChallenges;
    const old = now() - KB_MAX_AGE_SECONDS - 1;
    expect(proc.complete(kb(a.checkoutMandate, key, "merchant", d1, old), kb(a.paymentMandate, key, "credential-provider", d2, old), "i")).toMatchObject({ error: "invalid_mandate", error_description: "key-binding presentation too old" });
    expect(proc.outstandingChallenges).toBe(before); // the failure did not consume d1 / d2
    expect(l.succeeded()).toHaveLength(0);
    expect(proc.complete(kb(a.checkoutMandate, key, "merchant", d1, now()), kb(a.paymentMandate, key, "credential-provider", d2, now()), "i").result).toBe("success");
    expect(l.succeeded()).toHaveLength(1);
    expect(proc.outstandingChallenges).toBe(before - 2); // removed after the successful payment
    expect(proc.complete(kb(a.checkoutMandate, key, "merchant", d1, now()), kb(a.paymentMandate, key, "credential-provider", d2, now()), "i").error_description).toBe("replay: mandate presentation already used");
  });
});
