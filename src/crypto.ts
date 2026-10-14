import { createHash, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";

export const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
export const sha256b64url = (s: string) => createHash("sha256").update(s).digest("base64url");
export const b64json = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
export const unb64json = <T>(s: string): T => JSON.parse(Buffer.from(s, "base64").toString("utf8")) as T;

export interface KeyPair { publicKey: KeyObject; privateKey: KeyObject }
export const newP256 = (): KeyPair => generateKeyPairSync("ec", { namedCurve: "P-256" });

/** Minimal compact JWS with ES256 (ECDSA P-256, non-deterministic, as AP2 requires for Checkout JWT). */
export function signJws(payload: object, key: KeyObject, typ = "JWT"): string {
  const h = b64url(JSON.stringify({ alg: "ES256", typ }));
  const p = b64url(JSON.stringify(payload));
  const s = sign("sha256", Buffer.from(`${h}.${p}`), { key, dsaEncoding: "ieee-p1363" });
  return `${h}.${p}.${b64url(s)}`;
}

export function verifyJws<T>(jws: string, pub: KeyObject): T | null {
  const [h, p, s] = jws.split(".");
  if (!h || !p || !s) return null;
  const ok = verify("sha256", Buffer.from(`${h}.${p}`), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url"));
  return ok ? (JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as T) : null;
}

export const decodeJwsPayload = <T>(jws: string): T => JSON.parse(Buffer.from(jws.split(".")[1] ?? "", "base64url").toString("utf8")) as T;
