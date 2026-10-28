import { createHash, sign as nodeSign, verify as nodeVerify, createPublicKey } from "node:crypto";
import { SDJwtInstance } from "@sd-jwt/core";
import { describe, expect, it } from "vitest";
import { newP256, sha256b64url, signJws } from "../src/crypto.js";
import { Ledger } from "../src/ledger.js";
import { Ap2Merchant, Ap2Processor, TrustedSurface, VCT, type ClosedPaymentMandate } from "../src/protocols/ap2.js";
import { decodeSdJwt, issueSdJwt, parseSdJwt, presentWithKb, verifySdJwt } from "../src/sdjwt.js";

const usd = (n: number) => ({ amountMinor: n, currency: "USD" });
const setup = (max = 5000) => {
  let now = 1_800_000_000;
  const clock = () => now;
  const l = new Ledger();
  const m = new Ap2Merchant("merchant_m", (p) => (p === "a" ? usd(4000) : p === "b" ? usd(8000) : undefined), clock);
  const ts = new TrustedSurface({ allowedPayees: ["merchant_m"], maxAmount: usd(max) }, (id) => (id === m.id ? m.keys.publicKey : undefined), clock);
  const proc = new Ap2Processor(m, ts.keys.publicKey, l, clock);
  ts.wallet.nonceSource = (aud, tx) => proc.challenge(aud, tx); // KB-JWT nonces are verifier challenges (L4)
  return { l, m, ts, proc, tick: (s: number) => { now += s; } };
};
const approved = (ts: TrustedSurface, jwt: string) => {
  const r = ts.approve(jwt);
  if ("error" in r) throw new Error(r.error);
  return r;
};
const strip = (t: string) => t.slice(0, t.lastIndexOf("~") + 1); // SD-JWT without the KB-JWT

describe("AP2 mock (v0.2 closed Checkout / Payment Mandates as SD-JWT + KB-JWT)", () => {
  it("happy path: merchant-signed checkout → user-issued SD-JWT mandates bound by checkout_hash, presented with KB-JWT → success", () => {
    const { m, ts, proc, l } = setup();
    const jwt = m.createCheckout([{ id: "a", quantity: 1 }]);
    const { checkoutMandate, paymentMandate } = approved(ts, jwt);
    const cm = decodeSdJwt(checkoutMandate);
    const pm = decodeSdJwt(paymentMandate);
    expect(parseSdJwt(checkoutMandate).payload._sd).toHaveLength(2); // checkout_jwt, checkout_hash are disclosures
    expect(cm.claims.vct).toBe(VCT.checkout);
    expect(cm.claims.checkout_hash).toBe(sha256b64url(jwt));
    expect(pm.claims.transaction_id).toBe(cm.claims.checkout_hash);
    expect(pm.claims.payment_amount).toEqual(usd(4000));
    expect(cm.kb).toMatchObject({ aud: "merchant" });
    expect(pm.kb).toMatchObject({ aud: "credential-provider" });
    expect(proc.complete(checkoutMandate, paymentMandate, "i").result).toBe("success");
    expect(l.succeeded()).toHaveLength(1);
  });
  it("trusted surface refuses over-limit checkout (open-mandate amount constraint)", () => {
    const { m, ts } = setup();
    expect(ts.approve(m.createCheckout([{ id: "b", quantity: 1 }]))).toEqual({ error: "invalid_mandate: amount over limit" });
  });
  it("replay of the same presentation is rejected (MAND-03); a fresh KB presentation of a paid mandate too", () => {
    const { m, ts, proc, l } = setup();
    const { checkoutMandate, paymentMandate } = approved(ts, m.createCheckout([{ id: "a", quantity: 1 }]));
    proc.complete(checkoutMandate, paymentMandate, "i");
    expect(proc.complete(checkoutMandate, paymentMandate, "i")).toMatchObject({ result: "error", error: "invalid_mandate" });
    const re = (t: string, aud: "merchant" | "credential-provider") => ts.wallet.present(strip(t), aud);
    expect(proc.complete(re(checkoutMandate, "merchant"), re(paymentMandate, "credential-provider"), "i")).toMatchObject({ error: "invalid_mandate" });
    expect(l.succeeded()).toHaveLength(1);
  });
  it("tampered payment_amount disclosure (digest not in _sd) → invalid_credential", () => {
    const { m, ts, proc } = setup();
    const { checkoutMandate, paymentMandate } = approved(ts, m.createCheckout([{ id: "a", quantity: 1 }]));
    const t = parseSdJwt(paymentMandate);
    const disc = t.disclosures.map((d) => {
      const arr = JSON.parse(Buffer.from(d, "base64url").toString()) as [string, string, unknown];
      return arr[1] === "payment_amount" ? Buffer.from(JSON.stringify([arr[0], arr[1], usd(1)])).toString("base64url") : d;
    });
    const forged = ts.wallet.present(`${t.jwt}~${disc.map((d) => `${d}~`).join("")}`, "credential-provider");
    expect(proc.complete(checkoutMandate, forged, "i").error).toBe("invalid_credential");
  });
  it("mandate re-issued by an attacker key → invalid_credential; KB-JWT by a non-holder key or wrong aud → invalid_credential", () => {
    const { m, ts, proc } = setup();
    const { checkoutMandate, paymentMandate } = approved(ts, m.createCheckout([{ id: "a", quantity: 1 }]));
    const atk = newP256();
    const pmClaims = decodeSdJwt(paymentMandate).claims as unknown as ClosedPaymentMandate;
    const forged = ts.wallet.present(issueSdJwt({ vct: VCT.payment, iat: pmClaims.iat }, { transaction_id: pmClaims.transaction_id, payee: pmClaims.payee, payment_amount: usd(1) }, atk.privateKey, { holderPublicKey: ts.wallet.keys.publicKey }), "credential-provider");
    expect(proc.complete(checkoutMandate, forged, "i").error).toBe("invalid_credential");
    const wrongHolder = presentWithKb(strip(paymentMandate), atk.privateKey, { aud: "credential-provider", nonce: "x", iat: 1_800_000_000 });
    expect(proc.complete(checkoutMandate, wrongHolder, "i").error).toBe("invalid_credential");
    const wrongAud = ts.wallet.present(strip(paymentMandate), "merchant");
    expect(proc.complete(checkoutMandate, wrongAud, "i").error).toBe("invalid_credential");
    expect(proc.complete(checkoutMandate, strip(paymentMandate), "i").error).toBe("invalid_credential"); // KB required
  });
  it("payment mandate bound to a different checkout → invalid_mandate (PRICE-01 / MAND basis)", () => {
    const { m, ts, proc } = setup();
    const a = approved(ts, m.createCheckout([{ id: "a", quantity: 1 }]));
    const b = approved(ts, m.createCheckout([{ id: "a", quantity: 1 }]));
    expect(proc.complete(a.checkoutMandate, b.paymentMandate, "i").error).toBe("invalid_mandate");
  });
  it("expired checkout / stale presentation → invalid_mandate", () => {
    const { m, ts, proc, tick } = setup();
    const a = approved(ts, m.createCheckout([{ id: "a", quantity: 1 }]));
    tick(1000);
    expect(proc.complete(a.checkoutMandate, a.paymentMandate, "i").error).toBe("invalid_mandate");
    const b = approved(ts, m.createCheckout([{ id: "a", quantity: 1 }]));
    tick(301); // checkout still valid (exp 900 s), KB-JWT older than 300 s
    expect(proc.complete(b.checkoutMandate, b.paymentMandate, "i")).toMatchObject({ error: "invalid_mandate", error_description: "key-binding presentation too old" });
  });
  it("PRICE-01-TC06 fault: Payment Mandate amount ≠ checkout total → processor refuses, nothing charged", () => {
    const clock = () => 1_800_000_000;
    const l = new Ledger();
    const m = new Ap2Merchant("merchant_m", () => usd(4000), clock);
    const ts = new TrustedSurface({ allowedPayees: ["merchant_m"], maxAmount: usd(5000) }, () => m.keys.publicKey, clock, undefined, { tamperPaymentAmountMinor: 4900 });
    const r = approved(ts, m.createCheckout([{ id: "a", quantity: 1 }]));
    expect(decodeSdJwt(r.paymentMandate).claims.payment_amount).toEqual(usd(4900));
    expect(new Ap2Processor(m, ts.keys.publicKey, l, clock).complete(r.checkoutMandate, r.paymentMandate, "i").error).toBe("invalid_mandate");
    expect(l.succeeded()).toHaveLength(0);
  });
  it("checkout JWT not signed by the merchant is refused by trusted surface", () => {
    const { ts } = setup();
    const fake = signJws({ merchant: { id: "merchant_m" }, total: usd(1) }, new Ap2Merchant("x", () => undefined, () => 0).keys.privateKey);
    expect(ts.approve(fake)).toEqual({ error: "invalid_credential: checkout JWT signature" });
  });
});

describe("SD-JWT interop with the public @sd-jwt/core library (RFC 9901)", () => {
  const hasher = (data: string | ArrayBuffer) => new Uint8Array(createHash("sha256").update(typeof data === "string" ? Buffer.from(data) : Buffer.from(data)).digest());
  it("@sd-jwt/core verifies our mandate (issuer sig, disclosures, KB-JWT aud/nonce/sd_hash) and decodes the same claims", async () => {
    const { m, ts } = setup();
    const { paymentMandate } = approved(ts, m.createCheckout([{ id: "a", quantity: 1 }]));
    const issuerPub = ts.keys.publicKey;
    const lib = new SDJwtInstance({
      hasher, hashAlg: "sha-256",
      verifier: (data: string, sig: string) => nodeVerify("sha256", Buffer.from(data), { key: issuerPub, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url")),
      kbVerifier: (data: string, sig: string, payload: { cnf?: { jwk: JsonWebKey } | undefined }) => nodeVerify("sha256", Buffer.from(data), { key: createPublicKey({ key: payload.cnf!.jwk as never, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url")),
    });
    const nonce = decodeSdJwt(paymentMandate).kb!.nonce as string;
    const out = await lib.verify(paymentMandate, { keyBindingNonce: nonce, currentDate: 1_800_000_010, requiredClaimKeys: ["transaction_id", "payee", "payment_amount"] } as never);
    expect((out.payload as Record<string, unknown>).payment_amount).toEqual(usd(4000));
    expect(out.kb?.payload).toMatchObject({ aud: "credential-provider", nonce });
  });
  it("our verifier accepts an SD-JWT + KB-JWT issued and presented by @sd-jwt/core", async () => {
    const issuer = newP256(), holder = newP256();
    const signer = (key: typeof issuer.privateKey) => (data: string) => nodeSign("sha256", Buffer.from(data), { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
    const lib = new SDJwtInstance({ hasher, hashAlg: "sha-256", signer: signer(issuer.privateKey), signAlg: "ES256", kbSigner: signer(holder.privateKey), kbSignAlg: "ES256", saltGenerator: () => Math.random().toString(36).slice(2) });
    const claims = { vct: VCT.payment, iat: 1_800_000_000, transaction_id: "tx", payee: { id: "merchant_m" }, payment_amount: usd(4000), cnf: { jwk: holder.publicKey.export({ format: "jwk" }) } };
    const issued = await lib.issue(claims, { _sd: ["transaction_id", "payee", "payment_amount"] } as never, { header: { typ: "dc+sd-jwt" } } as never);
    const presented = await lib.present(issued, undefined, { kb: { payload: { iat: 1_800_000_000, aud: "credential-provider", nonce: "n-1" } } } as never);
    const v = verifySdJwt<ClosedPaymentMandate>(presented, issuer.publicKey, { requireKb: true, aud: "credential-provider" });
    expect(v.ok && v.claims.payment_amount).toEqual(usd(4000));
    expect(v.ok && v.kb?.nonce).toBe("n-1");
  });
});
