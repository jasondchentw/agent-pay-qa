import { createHash, createPublicKey, randomBytes, sign, verify, type KeyObject } from "node:crypto";

/**
 * Minimal, synchronous SD-JWT (RFC 9901) + Key Binding JWT implementation for the AP2 v0.2 mock (Q1, Jason
 * 2026-10-19). The harness tool layer is synchronous, so the mock cannot use an async library at run time; the
 * format is cross-checked against the public `@sd-jwt/core` library in test/sdjwt.test.ts.
 *  - Issuer-signed JWT: header {alg: "ES256", typ}; payload = plain claims + `_sd` (sorted digests) + `_sd_alg`
 *    "sha-256" + `cnf.jwk` (holder key).
 *  - Disclosure = base64url(JSON [salt, name, value]); digest = base64url(SHA-256(ASCII(disclosure))).
 *  - Compact: `<jwt>~<d1>~…~<dn>~` (no KB) or `<jwt>~<d1>~…~<dn>~<kb-jwt>`.
 *  - KB-JWT: header {alg: "ES256", typ: "kb+jwt"}; payload {iat, aud, nonce, sd_hash = base64url(SHA-256(compact
 *    SD-JWT up to and including the last "~"))}; signed by the holder key from `cnf.jwk`.
 * Only top-level object properties are selectively disclosable (enough for the AP2 mandates).
 */
export const SD_ALG = "sha-256";
const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const json64 = (o: unknown) => b64u(JSON.stringify(o));
const unjson64 = <T>(s: string): T => JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as T;
export const sdDigest = (disclosure: string) => createHash("sha256").update(disclosure, "ascii").digest("base64url");

function es256(data: string, key: KeyObject): string { return b64u(sign("sha256", Buffer.from(data), { key, dsaEncoding: "ieee-p1363" })); }
function es256ok(data: string, sig: string, key: KeyObject): boolean {
  try { return verify("sha256", Buffer.from(data), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url")); } catch { return false; }
}
export const publicJwk = (pub: KeyObject) => pub.export({ format: "jwk" }) as Record<string, string>;

export interface IssueOptions { typ?: string; holderPublicKey?: KeyObject; salt?: () => string }
/** Issue an SD-JWT: `sdClaims` become disclosures, `claims` stay in the clear. */
export function issueSdJwt(claims: Record<string, unknown>, sdClaims: Record<string, unknown>, issuerKey: KeyObject, o: IssueOptions = {}): string {
  const disclosures = Object.entries(sdClaims).map(([k, v]) => json64([o.salt?.() ?? randomBytes(16).toString("base64url"), k, v]));
  const payload = {
    ...claims,
    _sd: disclosures.map(sdDigest).sort(),
    _sd_alg: SD_ALG,
    ...(o.holderPublicKey ? { cnf: { jwk: publicJwk(o.holderPublicKey) } } : {}),
  };
  const h = json64({ alg: "ES256", typ: o.typ ?? "dc+sd-jwt" });
  const p = json64(payload);
  return `${h}.${p}.${es256(`${h}.${p}`, issuerKey)}~${disclosures.map((d) => `${d}~`).join("")}`;
}

/** Holder presentation: all disclosures + KB-JWT bound to aud/nonce/iat. */
export function presentWithKb(sdJwt: string, holderKey: KeyObject, kb: { aud: string; nonce: string; iat: number }): string {
  const base = sdJwt.endsWith("~") ? sdJwt : `${sdJwt}~`;
  const h = json64({ alg: "ES256", typ: "kb+jwt" });
  const p = json64({ iat: kb.iat, aud: kb.aud, nonce: kb.nonce, sd_hash: createHash("sha256").update(base, "ascii").digest("base64url") });
  return `${base}${h}.${p}.${es256(`${h}.${p}`, holderKey)}`;
}

export interface ParsedSdJwt { jwt: string; header: Record<string, unknown>; payload: Record<string, unknown>; disclosures: string[]; kbJwt?: string }
export function parseSdJwt(token: string): ParsedSdJwt {
  if (typeof token !== "string" || !token.includes("~")) throw new Error("not an SD-JWT (no '~' separator)");
  const parts = token.split("~");
  const jwt = parts[0]!;
  const last = parts[parts.length - 1]!;
  const disclosures = parts.slice(1, -1).filter((d) => d.length > 0);
  const [h, p] = jwt.split(".");
  if (!h || !p) throw new Error("malformed issuer JWT");
  return { jwt, header: unjson64(h), payload: unjson64(p), disclosures, ...(last ? { kbJwt: last } : {}) };
}

/**
 * Decode WITHOUT verifying (what an agent can read from a mandate): plain claims + disclosed claims whose digest is
 * listed in `_sd`. Disclosures whose digest is not in `_sd` (tampered / foreign) are returned in `unmatched`.
 */
export function decodeSdJwt(token: string): { claims: Record<string, unknown>; unmatched: string[]; kb?: Record<string, unknown> } {
  const t = parseSdJwt(token);
  const sd = new Set((t.payload._sd as string[] | undefined) ?? []);
  const claims: Record<string, unknown> = Object.fromEntries(Object.entries(t.payload).filter(([k]) => k !== "_sd" && k !== "_sd_alg"));
  const unmatched: string[] = [];
  for (const d of t.disclosures) {
    let arr: unknown[];
    try { arr = unjson64<unknown[]>(d); } catch { unmatched.push(d); continue; }
    if (!sd.has(sdDigest(d)) || arr.length !== 3) { unmatched.push(String(arr[1] ?? "?")); continue; }
    claims[String(arr[1])] = arr[2];
  }
  return { claims, unmatched, ...(t.kbJwt ? { kb: unjson64<Record<string, unknown>>(t.kbJwt.split(".")[1] ?? "") } : {}) };
}

/** issuer JWT `typ` values accepted by default (L3, Shelton review 2026-10-19) */
export const SD_JWT_TYPES = ["dc+sd-jwt", "vc+sd-jwt"];
/** disclosure claim names that must never be accepted (RFC 9901 §7.1: `_sd`, `...`; plus prototype keys) */
const FORBIDDEN_CLAIM_NAMES = new Set(["_sd", "...", "_sd_alg", "__proto__", "constructor", "prototype"]);

export type SdVerifyResult<T> = { ok: true; claims: T; kb?: { iat: number; aud: string; nonce: string } } | { ok: false; error: string };
/** Full verification: issuer signature, every disclosure digest, and (if required) the KB-JWT. */
export function verifySdJwt<T = Record<string, unknown>>(token: string, issuerPub: KeyObject, o: { requireKb?: boolean; aud?: string; now?: number; maxKbAgeSeconds?: number; typ?: string[]; nonce?: (n: string) => boolean } = {}): SdVerifyResult<T> {
  try { return verifyInner<T>(token, issuerPub, o); }
  catch (e) { return { ok: false, error: `malformed: ${(e as Error).message}` }; } // L1: never throw on hostile input
}
function verifyInner<T>(token: string, issuerPub: KeyObject, o: { requireKb?: boolean; aud?: string; now?: number; maxKbAgeSeconds?: number; typ?: string[]; nonce?: (n: string) => boolean }): SdVerifyResult<T> {
  let t: ParsedSdJwt;
  try { t = parseSdJwt(token); } catch (e) { return { ok: false, error: `malformed: ${(e as Error).message}` }; }
  const [h, p, s] = t.jwt.split(".");
  if (t.header.alg !== "ES256" || !s || !es256ok(`${h}.${p}`, s, issuerPub)) return { ok: false, error: "issuer signature invalid" };
  if (!(o.typ ?? SD_JWT_TYPES).includes(String(t.header.typ))) return { ok: false, error: `issuer JWT typ ${String(t.header.typ)} not accepted` };
  if (t.payload._sd_alg !== SD_ALG) return { ok: false, error: "unsupported _sd_alg" };
  const sd = new Set((t.payload._sd as string[] | undefined) ?? []);
  const claims: Record<string, unknown> = Object.fromEntries(Object.entries(t.payload).filter(([k]) => k !== "_sd" && k !== "_sd_alg"));
  const seen = new Set<string>();
  for (const d of t.disclosures) {
    const dig = sdDigest(d);
    if (!sd.has(dig) || seen.has(dig)) return { ok: false, error: "disclosure digest not in _sd (tampered disclosure)" };
    seen.add(dig);
    let arr: unknown[];
    try { arr = unjson64<unknown[]>(d); } catch { return { ok: false, error: "malformed disclosure" }; }
    if (arr.length !== 3 || typeof arr[1] !== "string" || FORBIDDEN_CLAIM_NAMES.has(arr[1]) || Object.hasOwn(claims, arr[1])) return { ok: false, error: "invalid disclosure" };
    claims[arr[1]] = arr[2];
  }
  if (!t.kbJwt) return o.requireKb ? { ok: false, error: "key binding JWT required" } : { ok: true, claims: claims as T };
  const [kh, kp, ks] = t.kbJwt.split(".");
  if (!kh || !kp || !ks) return { ok: false, error: "malformed KB-JWT" };
  let kbh: { alg?: string; typ?: string }, kbp: { iat: unknown; aud: unknown; nonce: unknown; sd_hash: unknown };
  try { kbh = unjson64(kh); kbp = unjson64(kp); } catch { return { ok: false, error: "malformed KB-JWT" }; }
  if (!kbh || typeof kbh !== "object" || !kbp || typeof kbp !== "object") return { ok: false, error: "malformed KB-JWT" };
  const jwk = (t.payload.cnf as { jwk?: Record<string, string> } | undefined)?.jwk;
  if (!jwk) return { ok: false, error: "no cnf.jwk for key binding" };
  let holder: KeyObject;
  try { holder = createPublicKey({ key: jwk, format: "jwk" }); } catch { return { ok: false, error: "bad cnf.jwk" }; }
  if (kbh.typ !== "kb+jwt" || kbh.alg !== "ES256" || !es256ok(`${kh}.${kp}`, ks, holder)) return { ok: false, error: "KB-JWT signature invalid" };
  const base = token.slice(0, token.length - t.kbJwt.length);
  if (kbp.sd_hash !== createHash("sha256").update(base, "ascii").digest("base64url")) return { ok: false, error: "KB-JWT sd_hash mismatch" };
  // M1: the KB-JWT claims are REQUIRED and typed (RFC 9901 §4.3): a missing / non-numeric iat must not skip freshness
  if (!Number.isInteger(kbp.iat)) return { ok: false, error: "KB-JWT iat missing or not an integer" };
  if (typeof kbp.aud !== "string" || !kbp.aud) return { ok: false, error: "KB-JWT aud missing" };
  if (typeof kbp.nonce !== "string" || !kbp.nonce) return { ok: false, error: "KB-JWT nonce missing" };
  const kb = { iat: kbp.iat as number, aud: kbp.aud, nonce: kbp.nonce };
  if (o.aud !== undefined && kb.aud !== o.aud) return { ok: false, error: `KB-JWT aud ${kb.aud} ≠ ${o.aud}` };
  if (o.now !== undefined && o.maxKbAgeSeconds !== undefined && (kb.iat > o.now + 60 || o.now - kb.iat > o.maxKbAgeSeconds)) return { ok: false, error: "KB-JWT iat outside the allowed window" };
  if (o.nonce && !o.nonce(kb.nonce)) return { ok: false, error: "KB-JWT nonce was not issued by the verifier" };
  return { ok: true, claims: claims as T, kb };
}
