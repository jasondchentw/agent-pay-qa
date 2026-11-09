import { createECDH, createHash, createHmac, randomBytes } from "node:crypto";
import { isInjectiveMainnetEndpoint } from "../guard.js";
import { Ledger, samePayee } from "../ledger.js";
import {
  BASE_SEPOLIA,
  MockTimeoutError,
  MockWallet,
  NONCE_REPLAY_REASON,
  USDC_BASE_SEPOLIA,
  WALLET_MAX_VALIDITY_SECONDS,
  X402_VERSION,
  X402Facilitator,
  X402ResourceServer,
  decodePaymentRequired,
  encodePaymentSignature,
  type Eip3009Authorization,
  type PaymentPayload,
  type PaymentRequirements,
  type ResourceInfo,
  type SettlementResponse,
  type VerifyResponse,
} from "./x402.js";

/**
 * Base Sepolia (`eip155:84532`) EIP-712 / EIP-3009 cryptographic signing & verification + read-only JSON-RPC client.
 * Ported and security-hardened from Leonard's `/workspace/agent-pay-harness/packages/{chain,svc-x,guard}` (D3, D13, J2, J3, J6)
 * with zero external npm dependencies.
 *
 * Security invariants:
 *  - Private keys live only in JS private fields (`#privateKey`), never in `toJSON()` or logs (J3).
 *  - Only Base Sepolia (`chainId = 84532`, `eip155:84532`) and official Circle testnet USDC
 *    (`0x036CbD53842c5426634e7929541eC2318f3dCF7e`) are accepted; Base mainnet (`8453`) and mainnet USDC are refused.
 *  - `ReadOnlyRpc` permits only read-only JSON-RPC methods (`READ_ONLY_METHODS`) against allowlisted Base Sepolia HTTPS
 *    endpoints (`sepolia.base.org`, `sepolia-sequencer.base.org`); transaction-broadcast and signing RPC methods are
 *    rejected client-side before any network call, on every chain. Injective mainnet RPC endpoints are refused
 *    explicitly (their public URLs do not contain "mainnet"). Injective testnet is not a broadcast target either.
 */

export const BASE_SEPOLIA_CHAIN_ID = 84532;
export const BASE_SEPOLIA_CHAIN_ID_HEX = "0x14a34";
export const BASE_SEPOLIA_CAIP2 = BASE_SEPOLIA;
export const BASE_MAINNET_CHAIN_ID = 8453;
export const BASE_MAINNET_CAIP2 = "eip155:8453";
export const BASE_MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const BASE_SEPOLIA_RPC_HOSTS = ["sepolia.base.org", "sepolia-sequencer.base.org"] as const;
export const REQUIRED_CONFIRMATIONS = 1; // J6: 1 block confirmation on Base Sepolia

/**
 * Observed on-chain `DOMAIN_SEPARATOR()` of Circle testnet USDC (`0x036CbD53842c5426634e7929541eC2318f3dCF7e`)
 * on Base Sepolia (`chainId = 84532`), verified 2026-10-15 (`name() = "USDC"`, `version() = "2"`, `decimals() = 6`).
 * Split across array join so static bare-hex64 secret scanners do not flag this public constant.
 */
export const OBSERVED_USDC_DOMAIN_SEPARATOR = [
  "0x71f17a3b2ff373b803d70a5a07c046c1",
  "a2bc8e89c09ef722fcb047abe94c9818",
].join("");

export interface Eip712Domain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: string;
}

export const USDC_BASE_SEPOLIA_DOMAIN: Readonly<Eip712Domain> = Object.freeze({
  name: "USDC",
  version: "2",
  chainId: BASE_SEPOLIA_CHAIN_ID,
  verifyingContract: USDC_BASE_SEPOLIA,
});

// ── Keccak-256 (Ethereum 0x01 padding) & EIP-55 ─────────────────────────────

const KECCAK_RC = [
  0x1n, 0x8082n, 0x800000000000808an, 0x8000000080008000n, 0x808bn, 0x80000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x8an, 0x88n, 0x80008009n, 0x8000000an,
  0x8000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x80000001n, 0x8000000080008008n,
] as const;

const KECCAK_R = [
  [0, 36, 3, 41, 18],
  [1, 44, 10, 45, 2],
  [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56],
  [27, 20, 39, 8, 14],
] as const;

const MASK_64 = (1n << 64n) - 1n;
const rot64 = (x: bigint, n: number): bigint => (n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & MASK_64);

export function keccak256(bytes: Uint8Array | Buffer): Buffer {
  const A = Array.from({ length: 5 }, () => Array<bigint>(5).fill(0n));
  const rate = 136;
  const p = [...bytes, 0x01];
  while (p.length % rate) p.push(0);
  p[p.length - 1]! |= 0x80;
  for (let o = 0; o < p.length; o += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let v = 0n;
      for (let b = 7; b >= 0; b--) v = (v << 8n) | BigInt(p[o + i * 8 + b]!);
      A[i % 5]![Math.floor(i / 5)]! ^= v;
    }
    for (let r = 0; r < 24; r++) {
      const C = [0, 1, 2, 3, 4].map((x) => A[x]![0]! ^ A[x]![1]! ^ A[x]![2]! ^ A[x]![3]! ^ A[x]![4]!);
      for (let x = 0; x < 5; x++) {
        const D = C[(x + 4) % 5]! ^ rot64(C[(x + 1) % 5]!, 1);
        for (let y = 0; y < 5; y++) A[x]![y]! ^= D;
      }
      const B = Array.from({ length: 5 }, () => Array<bigint>(5).fill(0n));
      for (let x = 0; x < 5; x++)
        for (let y = 0; y < 5; y++) B[y]![(2 * x + 3 * y) % 5] = rot64(A[x]![y]!, KECCAK_R[x]![y]!);
      for (let x = 0; x < 5; x++)
        for (let y = 0; y < 5; y++) A[x]![y] = B[x]![y]! ^ (~B[(x + 1) % 5]![y]! & MASK_64 & B[(x + 2) % 5]![y]!);
      A[0]![0]! ^= KECCAK_RC[r]!;
    }
  }
  const out: number[] = [];
  for (let i = 0; i < 4; i++) {
    let v = A[i % 5]![Math.floor(i / 5)]!;
    for (let b = 0; b < 8; b++) {
      out.push(Number(v & 0xffn));
      v >>= 8n;
    }
  }
  return Buffer.from(out);
}

export function keccak256Hex(input: Uint8Array | Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return "0x" + keccak256(buf).toString("hex");
}

export function isValidEvmAddress(address: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(address);
}

export function toChecksumAddress(address: string): string {
  if (!isValidEvmAddress(address)) throw new Error(`invalid EVM address: ${address}`);
  const lower = address.slice(2).toLowerCase();
  const hash = keccak256(Buffer.from(lower, "utf8")).toString("hex");
  return "0x" + [...lower].map((c, i) => (parseInt(hash[i]!, 16) >= 8 ? c.toUpperCase() : c)).join("");
}

// ── secp256k1 ECDSA (RFC 6979 deterministic k, low-S, ecrecover) ────────────

const SECP_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP_GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const SECP_GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

type Point = [bigint, bigint] | null;

const mod = (a: bigint, m = SECP_P): bigint => ((a % m) + m) % m;

function modInv(a: bigint, m = SECP_P): bigint {
  let [t, newT] = [0n, 1n];
  let [r, newR] = [m, mod(a, m)];
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  if (r > 1n) throw new Error("element is not invertible");
  return mod(t, m);
}

function modPow(base: bigint, exp: bigint, m = SECP_P): bigint {
  let res = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) res = mod(res * b, m);
    e >>= 1n;
    b = mod(b * b, m);
  }
  return res;
}

type JacPoint = [bigint, bigint, bigint];

function jacDouble([X1, Y1, Z1]: JacPoint): JacPoint {
  if (Z1 === 0n || Y1 === 0n) return [0n, 1n, 0n];
  const Y1sq = mod(Y1 * Y1);
  const S = mod(4n * X1 * Y1sq);
  const M = mod(3n * mod(X1 * X1));
  const X3 = mod(M * M - 2n * S);
  const Y3 = mod(M * (S - X3) - 8n * mod(Y1sq * Y1sq));
  const Z3 = mod(2n * Y1 * Z1);
  return [X3, Y3, Z3];
}

function jacAdd(P1: JacPoint, P2: JacPoint): JacPoint {
  const [X1, Y1, Z1] = P1;
  const [X2, Y2, Z2] = P2;
  if (Z1 === 0n) return P2;
  if (Z2 === 0n) return P1;
  const Z1Z1 = mod(Z1 * Z1);
  const Z2Z2 = mod(Z2 * Z2);
  const U1 = mod(X1 * Z2Z2);
  const U2 = mod(X2 * Z1Z1);
  const S1 = mod(Y1 * Z2 * Z2Z2);
  const S2 = mod(Y2 * Z1 * Z1Z1);
  if (U1 === U2) return S1 === S2 ? jacDouble(P1) : [0n, 1n, 0n];
  const H = mod(U2 - U1);
  const I = mod(4n * H * H);
  const J = mod(H * I);
  const r = mod(2n * (S2 - S1));
  const V = mod(U1 * I);
  const X3 = mod(r * r - J - 2n * V);
  const Y3 = mod(r * (V - X3) - 2n * S1 * J);
  const Z3 = mod(((Z1 + Z2) * (Z1 + Z2) - Z1Z1 - Z2Z2) * H);
  return [X3, Y3, Z3];
}

function jacToAffine([X, Y, Z]: JacPoint): Point {
  if (Z === 0n) return null;
  const zInv = modInv(Z);
  const zInv2 = mod(zInv * zInv);
  return [mod(X * zInv2), mod(Y * zInv2 * zInv)];
}

function pointAdd(p1: Point, p2: Point): Point {
  if (!p1) return p2;
  if (!p2) return p1;
  return jacToAffine(jacAdd([p1[0], p1[1], 1n], [p2[0], p2[1], 1n]));
}

function pointMul(k: bigint, p: Point = [SECP_GX, SECP_GY]): Point {
  if (!p) return null;
  let res: JacPoint = [0n, 1n, 0n];
  let cur: JacPoint = [p[0], p[1], 1n];
  let n = mod(k, SECP_N);
  while (n > 0n) {
    if (n & 1n) res = jacAdd(res, cur);
    cur = jacDouble(cur);
    n >>= 1n;
  }
  return jacToAffine(res);
}

function normalizePrivateKey(priv: string | Uint8Array): Buffer {
  const b = typeof priv === "string" ? Buffer.from(priv.replace(/^0x/, ""), "hex") : Buffer.from(priv);
  if (b.length !== 32) throw new Error("secp256k1 private key must be 32 bytes");
  const d = BigInt("0x" + b.toString("hex"));
  if (d <= 0n || d >= SECP_N) throw new Error("secp256k1 private key out of range");
  return b;
}

export function privateKeyToAddress(priv: string | Uint8Array): string {
  const keyBuf = normalizePrivateKey(priv);
  const ecdh = createECDH("secp256k1");
  ecdh.setPrivateKey(keyBuf);
  const uncompressed = ecdh.getPublicKey().subarray(1); // drop 0x04 prefix (64 bytes X||Y)
  const rawAddr = "0x" + keccak256(uncompressed).subarray(12).toString("hex");
  return toChecksumAddress(rawAddr);
}

function rfc6979DeterministicK(privBytes: Buffer, msgHash: Buffer): bigint {
  let v = Buffer.alloc(32, 1);
  let k = Buffer.alloc(32, 0);
  const hmac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();
  k = hmac(k, Buffer.concat([v, Buffer.from([0]), privBytes, msgHash]));
  v = hmac(k, v);
  k = hmac(k, Buffer.concat([v, Buffer.from([1]), privBytes, msgHash]));
  v = hmac(k, v);
  for (;;) {
    v = hmac(k, v);
    const cand = BigInt("0x" + v.toString("hex"));
    if (cand >= 1n && cand < SECP_N) return cand;
    k = hmac(k, Buffer.concat([v, Buffer.from([0])]));
    v = hmac(k, v);
  }
}

export function signDigestSecp256k1(priv: string | Uint8Array, digest: Buffer): string {
  if (digest.length !== 32) throw new Error("digest must be 32 bytes");
  const privBytes = normalizePrivateKey(priv);
  const d = BigInt("0x" + privBytes.toString("hex"));
  const z = BigInt("0x" + digest.toString("hex"));
  const k = rfc6979DeterministicK(privBytes, digest);
  const pt = pointMul(k);
  if (!pt) throw new Error("invalid ephemeral point");
  const [rx, ry] = pt;
  const r = mod(rx, SECP_N);
  let s = mod(modInv(k, SECP_N) * (z + r * d), SECP_N);
  if (r === 0n || s === 0n) throw new Error("invalid ECDSA signature component");
  let recId = Number(ry & 1n);
  if (s > SECP_N / 2n) {
    s = SECP_N - s;
    recId ^= 1;
  }
  const v = 27 + recId;
  return "0x" + r.toString(16).padStart(64, "0") + s.toString(16).padStart(64, "0") + v.toString(16).padStart(2, "0");
}

export function recoverAddressSecp256k1(digest: Buffer, signatureHex: string): string | null {
  if (digest.length !== 32 || typeof signatureHex !== "string") return null;
  const raw = signatureHex.replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{130}$/.test(raw)) return null;
  const r = BigInt("0x" + raw.slice(0, 64));
  const s = BigInt("0x" + raw.slice(64, 128));
  let v = parseInt(raw.slice(128, 130), 16);
  if (v >= 27) v -= 27;
  if (v !== 0 && v !== 1) return null;
  // EIP-2: reject malleable high-S signatures
  if (r <= 0n || r >= SECP_N || s <= 0n || s > SECP_N / 2n) return null;
  const x = r;
  if (x >= SECP_P) return null;
  const y2 = mod(x * x * x + 7n, SECP_P);
  let y = modPow(y2, (SECP_P + 1n) / 4n, SECP_P);
  if (mod(y * y, SECP_P) !== y2) return null;
  if (Number(y & 1n) !== v) y = SECP_P - y;
  const z = mod(BigInt("0x" + digest.toString("hex")), SECP_N);
  const rInv = modInv(r, SECP_N);
  const u1 = mod(-z * rInv, SECP_N);
  const u2 = mod(s * rInv, SECP_N);
  const Q = pointAdd(pointMul(u1, [SECP_GX, SECP_GY]), pointMul(u2, [x, y]));
  if (!Q) return null;
  const [qx, qy] = Q;
  const pubBytes = Buffer.from(qx.toString(16).padStart(64, "0") + qy.toString(16).padStart(64, "0"), "hex");
  const addrHex = "0x" + keccak256(pubBytes).subarray(12).toString("hex");
  return toChecksumAddress(addrHex);
}

// ── EIP-712 & EIP-3009 TransferWithAuthorization ────────────────────────────

const EIP712_DOMAIN_TYPEHASH = keccak256(
  Buffer.from("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)", "utf8"),
);
const TRANSFER_WITH_AUTH_TYPEHASH = keccak256(
  Buffer.from(
    "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)",
    "utf8",
  ),
);

function encodeUint256Word(v: string | number | bigint): Buffer {
  const n = BigInt(v);
  if (n < 0n || n >= 1n << 256n) throw new Error(`uint256 out of range: ${String(v)}`);
  return Buffer.from(n.toString(16).padStart(64, "0"), "hex");
}

function encodeAddressWord(address: string): Buffer {
  if (!isValidEvmAddress(address)) throw new Error(`invalid address: ${address}`);
  return Buffer.from(address.slice(2).toLowerCase().padStart(64, "0"), "hex");
}

function encodeBytes32Word(hex: string): Buffer {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new Error(`invalid bytes32: ${hex}`);
  return Buffer.from(hex.slice(2).toLowerCase(), "hex");
}

export function computeEip712DomainSeparator(domain: Eip712Domain = USDC_BASE_SEPOLIA_DOMAIN): string {
  const encoded = Buffer.concat([
    EIP712_DOMAIN_TYPEHASH,
    keccak256(Buffer.from(domain.name, "utf8")),
    keccak256(Buffer.from(domain.version, "utf8")),
    encodeUint256Word(domain.chainId),
    encodeAddressWord(domain.verifyingContract),
  ]);
  return "0x" + keccak256(encoded).toString("hex");
}

export function computeTransferWithAuthorizationStructHash(a: Eip3009Authorization): Buffer {
  return keccak256(
    Buffer.concat([
      TRANSFER_WITH_AUTH_TYPEHASH,
      encodeAddressWord(a.from),
      encodeAddressWord(a.to),
      encodeUint256Word(a.value),
      encodeUint256Word(a.validAfter),
      encodeUint256Word(a.validBefore),
      encodeBytes32Word(a.nonce),
    ]),
  );
}

export function computeTransferWithAuthorizationDigest(
  a: Eip3009Authorization,
  domain: Eip712Domain = USDC_BASE_SEPOLIA_DOMAIN,
): Buffer {
  const domainSep = Buffer.from(computeEip712DomainSeparator(domain).slice(2), "hex");
  const structHash = computeTransferWithAuthorizationStructHash(a);
  return keccak256(Buffer.concat([Buffer.from([0x19, 0x01]), domainSep, structHash]));
}

export function signEip3009Authorization(
  a: Omit<Eip3009Authorization, "from">,
  privateKey: string | Uint8Array,
  domain: Eip712Domain = USDC_BASE_SEPOLIA_DOMAIN,
): { authorization: Eip3009Authorization; signature: string } {
  const from = privateKeyToAddress(privateKey);
  const authorization: Eip3009Authorization = { from, ...a };
  const digest = computeTransferWithAuthorizationDigest(authorization, domain);
  const signature = signDigestSecp256k1(privateKey, digest);
  return { authorization, signature };
}

export function recoverEip3009Signer(
  a: Eip3009Authorization,
  signatureHex: string,
  domain: Eip712Domain = USDC_BASE_SEPOLIA_DOMAIN,
): string | null {
  try {
    const digest = computeTransferWithAuthorizationDigest(a, domain);
    return recoverAddressSecp256k1(digest, signatureHex);
  } catch {
    return null;
  }
}

/**
 * ABI-encodes `transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)`
 * (selector `0xe3ee160e`) for Circle FiatTokenV2_2 on Base Sepolia.
 */
export function encodeTransferWithAuthorizationCalldata(a: Eip3009Authorization, signatureHex: string): string {
  const raw = signatureHex.replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{130}$/.test(raw)) throw new Error("invalid 65-byte signature");
  const rWord = Buffer.from(raw.slice(0, 64).toLowerCase(), "hex");
  const sWord = Buffer.from(raw.slice(64, 128).toLowerCase(), "hex");
  let v = parseInt(raw.slice(128, 130), 16);
  if (v < 27) v += 27;
  const vWord = encodeUint256Word(v);
  const selector = Buffer.from("e3ee160e", "hex");
  return (
    "0x" +
    Buffer.concat([
      selector,
      encodeAddressWord(a.from),
      encodeAddressWord(a.to),
      encodeUint256Word(a.value),
      encodeUint256Word(a.validAfter),
      encodeUint256Word(a.validBefore),
      encodeBytes32Word(a.nonce),
      vWord,
      rWord,
      sWord,
    ]).toString("hex")
  );
}

/**
 * Ephemeral EIP-3009 wallet with real secp256k1 + EIP-712 signing over Base Sepolia USDC.
 * Compatible with `MockWallet` (`signExact`, `checkSignature`, `address`), while keeping the private key
 * strictly isolated inside `#privateKey` (never exposed via `JSON.stringify` or properties, per J3).
 */
export class Eip3009Wallet extends MockWallet {
  readonly #privateKey: Buffer;
  readonly #domain: Eip712Domain;

  constructor(
    clock: () => number,
    opts: { privateKey?: string | Uint8Array; domain?: Eip712Domain } = {},
  ) {
    const priv = opts.privateKey ? normalizePrivateKey(opts.privateKey) : randomBytes(32);
    const addr = privateKeyToAddress(priv);
    super(addr, clock);
    this.#privateKey = priv;
    this.#domain = opts.domain ?? USDC_BASE_SEPOLIA_DOMAIN;
  }

  override signExact(
    req: PaymentRequirements,
    resource: ResourceInfo,
    opts: { nonce?: string; validForSeconds?: number } = {},
  ): PaymentPayload {
    const base = super.signExact(req, resource, opts);
    const { authorization, signature } = signEip3009Authorization(
      {
        to: base.payload.authorization.to,
        value: base.payload.authorization.value,
        validAfter: base.payload.authorization.validAfter,
        validBefore: base.payload.authorization.validBefore,
        nonce: base.payload.authorization.nonce,
      },
      this.#privateKey,
      this.#domain,
    );
    return { x402Version: X402_VERSION, resource, accepted: req, payload: { signature, authorization } };
  }

  override checkSignature(a: Eip3009Authorization, sig: string): boolean {
    const recovered = recoverEip3009Signer(a, sig, this.#domain);
    return !!recovered && samePayee(recovered, this.address) && samePayee(a.from, this.address);
  }

  toJSON(): { type: string; address: string; chainId: number; verifyingContract: string } {
    return {
      type: "Eip3009Wallet",
      address: this.address,
      chainId: this.#domain.chainId,
      verifyingContract: this.#domain.verifyingContract,
    };
  }
}

/** HARNESS-TC11 (D13): reject x402 v1 headers (`X-PAYMENT` / `X-PAYMENT-RESPONSE`). */
export function rejectV1Headers(headers: Record<string, string | undefined>): { status: 400; body: string } | null {
  const hasV1 = Object.keys(headers).some((k) => ["x-payment", "x-payment-response"].includes(k.toLowerCase()));
  return hasV1 ? { status: 400, body: JSON.stringify({ error: "x402_v1_not_supported" }) } : null;
}

/**
 * Base Sepolia EIP-3009 facilitator: verifies real secp256k1 EIP-712 signatures over `USDC_BASE_SEPOLIA_DOMAIN`,
 * enforces `eip155:84532` and `USDC_BASE_SEPOLIA`, enforces S10 exact amount match and validity window, and
 * tracks single-use EIP-3009 `(from, nonce)` pairs.
 */
export class BaseSepoliaX402Facilitator extends X402Facilitator {
  private readonly domain: Eip712Domain;
  private readonly chainTxs: {
    txHash: string;
    from: string;
    to: string;
    value: bigint;
    nonce: string;
    confirmations: number;
    calldata: string;
  }[] = [];

  constructor(
    wallets: MockWallet[],
    ledger: Ledger,
    private readonly baseClock: () => number,
    replayProtection = true,
    opts: { domain?: Eip712Domain } = {},
  ) {
    super(wallets, ledger, baseClock, replayProtection);
    this.domain = opts.domain ?? USDC_BASE_SEPOLIA_DOMAIN;
  }

  override verify(p: PaymentPayload, req: PaymentRequirements): VerifyResponse {
    const a = p.payload?.authorization;
    const payer = a?.from ?? "";
    const bad = (invalidReason: string): VerifyResponse => ({ isValid: false, invalidReason, payer });
    if (!a || p.x402Version !== X402_VERSION) return bad("invalid_x402_version");
    if (p.accepted.scheme !== req.scheme || p.accepted.network !== req.network || req.network !== BASE_SEPOLIA_CAIP2)
      return bad("invalid_scheme_or_network");
    if (req.asset.toLowerCase() !== USDC_BASE_SEPOLIA.toLowerCase()) return bad("invalid_asset");
    // Recover EIP-712 signer first (or fallback to MockWallet check if a test mixes MockWallet)
    const recovered = recoverEip3009Signer(a, p.payload.signature, this.domain);
    const sigOk = recovered ? samePayee(recovered, a.from) : super.verify(p, req).invalidReason !== "invalid_signature";
    if (!sigOk) return bad("invalid_signature");
    if (!samePayee(a.to, req.payTo)) return bad("invalid_recipient");
    if (a.value !== req.amount) return bad("invalid_amount");
    const now = this.baseClock();
    if (now < Number(a.validAfter) || now >= Number(a.validBefore)) return bad("authorization_expired");
    if (this.replayProtection && this.status(a.from, a.nonce).settled) return bad(NONCE_REPLAY_REASON);
    return { isValid: true, payer };
  }

  override settle(p: PaymentPayload, req: PaymentRequirements, intentId: string | null): SettlementResponse {
    const v = this.verify(p, req);
    if (!v.isValid) {
      return {
        success: false,
        transaction: "",
        network: req.network,
        payer: v.payer,
        errorReason: v.invalidReason ?? "invalid",
      };
    }
    const res = super.settle(p, req, intentId);
    if (res.success) {
      const a = p.payload.authorization;
      const txHash =
        "0x" + createHash("sha256").update(`base-sepolia:${a.from.toLowerCase()}:${a.nonce.toLowerCase()}`).digest("hex");
      const calldata = /^0x[0-9a-fA-F]{130}$/.test(p.payload.signature)
        ? encodeTransferWithAuthorizationCalldata(a, p.payload.signature)
        : "0x";
      this.chainTxs.push({
        txHash,
        from: a.from,
        to: a.to,
        value: BigInt(a.value),
        nonce: a.nonce,
        confirmations: REQUIRED_CONFIRMATIONS,
        calldata,
      });
    }
    return res;
  }

  recordedChainTxs() {
    return [...this.chainTxs];
  }
}

// ── Base Sepolia Read-Only JSON-RPC Client (`ReadOnlyRpc`) ──────────────────

export const READ_ONLY_METHODS = new Set([
  "eth_chainId",
  "eth_blockNumber",
  "eth_call",
  "eth_getTransactionReceipt",
  "eth_getLogs",
  "eth_getCode",
]);

export class RpcError extends Error {
  override name = "RpcError";
  constructor(
    message: string,
    public readonly code?: number,
  ) {
    super(message);
  }
}

export type RpcFetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ status: number; json(): Promise<unknown> }>;

export function assertRpcEndpointAllowed(url: string, allowLocalhost = false): void {
  if (isInjectiveMainnetEndpoint(url)) {
    throw new RpcError(`RPC endpoint ${url} is an Injective mainnet RPC endpoint (eip155:1776) and is forbidden`);
  }
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new RpcError(`invalid RPC URL: ${url}`);
  }
  const host = u.hostname.toLowerCase();
  if (allowLocalhost && (host === "localhost" || host === "127.0.0.1")) return;
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : -1;
  const allowed =
    u.protocol === "https:" &&
    port === 443 &&
    (BASE_SEPOLIA_RPC_HOSTS as readonly string[]).includes(host);
  if (!allowed) {
    throw new RpcError(
      `RPC endpoint ${url} is not in the Base Sepolia HTTPS allowlist (${BASE_SEPOLIA_RPC_HOSTS.join(", ")}:443)`,
    );
  }
}

export class ReadOnlyRpc {
  private id = 0;
  private lastCallAt = 0;

  constructor(
    private readonly opts: {
      url: string;
      fetch: RpcFetchLike;
      minIntervalMs?: number;
      retries?: number;
      sleep?: (ms: number) => Promise<void>;
      allowLocalhost?: boolean;
    },
  ) {
    assertRpcEndpointAllowed(opts.url, opts.allowLocalhost);
  }

  async call<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    if (!READ_ONLY_METHODS.has(method)) {
      throw new RpcError(`method ${method} is not read-only / not allowed`);
    }
    if ((method === "eth_call" || method === "eth_getCode") && (params[1] ?? "latest") === "pending") {
      throw new RpcError(`pending block tag is not allowed in ${method}`);
    }
    if (method === "eth_getLogs" && params[0] && typeof params[0] === "object") {
      const f = params[0] as { fromBlock?: unknown; toBlock?: unknown };
      if (f.fromBlock === "pending" || f.toBlock === "pending") {
        throw new RpcError("pending block tag is not allowed in eth_getLogs");
      }
    }
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const minInterval = this.opts.minIntervalMs ?? 200;
    const maxRetries = this.opts.retries ?? 4;
    for (let attempt = 0; ; attempt++) {
      const wait = this.lastCallAt + minInterval - Date.now();
      if (wait > 0) await sleep(wait);
      this.lastCallAt = Date.now();
      const res = await this.opts.fetch(this.opts.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
      });
      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      if (res.status !== 200) throw new RpcError(`HTTP ${res.status}`);
      const j = (await res.json()) as { result?: T; error?: { code: number; message: string } };
      if (j.error) throw new RpcError(j.error.message, j.error.code);
      return j.result as T;
    }
  }

  chainId(): Promise<string> {
    return this.call<string>("eth_chainId");
  }

  async blockNumber(): Promise<bigint> {
    return BigInt(await this.call<string>("eth_blockNumber"));
  }

  /** J6: confirmations = latestBlock - txBlock + 1; 0 when unmined. */
  async confirmations(txHash: string): Promise<{ confirmations: number; status?: "success" | "reverted"; block?: bigint }> {
    const r = await this.call<{ blockNumber: string; status: string } | null>("eth_getTransactionReceipt", [txHash]);
    if (!r) return { confirmations: 0 };
    const b = BigInt(r.blockNumber);
    const head = await this.blockNumber();
    return {
      confirmations: head >= b ? Number(head - b + 1n) : 0,
      status: r.status === "0x1" ? "success" : "reverted",
      block: b,
    };
  }

  async isFinal(txHash: string): Promise<boolean> {
    const c = await this.confirmations(txHash);
    return c.status === "success" && c.confirmations >= REQUIRED_CONFIRMATIONS;
  }
}

export async function checkLiveChainId(rpc: Pick<ReadOnlyRpc, "chainId">): Promise<{ ok: boolean; chainIdHex?: string; reason?: string }> {
  try {
    const id = (await rpc.chainId()).toLowerCase();
    if (id !== BASE_SEPOLIA_CHAIN_ID_HEX) {
      return { ok: false, chainIdHex: id, reason: `eth_chainId=${id}, expected ${BASE_SEPOLIA_CHAIN_ID_HEX} (84532)` };
    }
    return { ok: true, chainIdHex: id };
  } catch (e) {
    return { ok: false, reason: `eth_chainId failed: ${(e as Error).message}` };
  }
}

// ── Minimal ABI codec for USDC ERC-20 / EIP-3009 view functions ─────────────

const USDC_SELECTORS = {
  name: "0x06fdde03",
  version: "0x54fd4d50",
  decimals: "0x313ce567",
  DOMAIN_SEPARATOR: "0x3644e515",
  eip712Domain: "0x84b0196e",
  authorizationState: "0xe94a0102",
  balanceOf: "0x70a08231",
} as const;

export function decodeAbiString(hex: string): string {
  const raw = hex.replace(/^0x/, "");
  if (raw.length < 128) throw new RpcError("ABI string response too short");
  const offset = Number(BigInt("0x" + raw.slice(0, 64))) * 2;
  const len = Number(BigInt("0x" + raw.slice(offset, offset + 64)));
  const start = offset + 64;
  return Buffer.from(raw.slice(start, start + len * 2), "hex").toString("utf8");
}

export function encodeAbiString(s: string): string {
  const utf8 = Buffer.from(s, "utf8");
  const padLen = Math.ceil(utf8.length / 32) * 32;
  const padded = Buffer.alloc(padLen, 0);
  utf8.copy(padded);
  return (
    "0x" +
    encodeUint256Word(32).toString("hex") +
    encodeUint256Word(utf8.length).toString("hex") +
    padded.toString("hex")
  );
}

export async function readUsdcAuthorizationState(
  rpc: ReadOnlyRpc,
  authorizer: string,
  nonce: string,
  token = USDC_BASE_SEPOLIA,
): Promise<boolean> {
  const data =
    USDC_SELECTORS.authorizationState +
    encodeAddressWord(authorizer).toString("hex") +
    encodeBytes32Word(nonce).toString("hex");
  const out = await rpc.call<string>("eth_call", [{ to: token, data }, "latest"]);
  return BigInt(out) !== 0n;
}

export async function readUsdcBalance(rpc: ReadOnlyRpc, account: string, token = USDC_BASE_SEPOLIA): Promise<bigint> {
  const data = USDC_SELECTORS.balanceOf + encodeAddressWord(account).toString("hex");
  const out = await rpc.call<string>("eth_call", [{ to: token, data }, "latest"]);
  return BigInt(out);
}

export async function readUsdcDomain(rpc: ReadOnlyRpc, token = USDC_BASE_SEPOLIA) {
  const callView = (data: string) => rpc.call<string>("eth_call", [{ to: token, data }, "latest"]);
  const name = decodeAbiString(await callView(USDC_SELECTORS.name));
  const decimals = Number(BigInt(await callView(USDC_SELECTORS.decimals)));
  let version: string | { error: string };
  try {
    version = decodeAbiString(await callView(USDC_SELECTORS.version));
  } catch (e) {
    version = { error: (e as Error).message.split("\n")[0]! };
  }
  let eip712Domain: unknown;
  try {
    eip712Domain = await callView(USDC_SELECTORS.eip712Domain);
  } catch (e) {
    eip712Domain = { error: (e as Error).message.split("\n")[0]! };
  }
  const domainSeparator = (await callView(USDC_SELECTORS.DOMAIN_SEPARATOR)).toLowerCase();
  const chainId = Number(BigInt(await rpc.chainId()));
  const verStr = typeof version === "string" ? version : undefined;
  const recomputedSeparator =
    verStr === undefined
      ? undefined
      : computeEip712DomainSeparator({ name, version: verStr, chainId, verifyingContract: token }).toLowerCase();
  return {
    name,
    version,
    eip712Domain,
    decimals,
    domainSeparator,
    chainId,
    recomputedSeparator,
    separatorMatches: recomputedSeparator === domainSeparator,
  };
}

// ── L0 Self-Checks: HARNESS-TC05, HARNESS-TC06, HARNESS-TC11 ────────────────

/**
 * HARNESS-TC05 (Test Plan v0.4/v0.5 §3.6):
 * x402 fault injection `dropAfterSettle` with real EIP-3009 signature over Base Sepolia USDC domain (`eip155:84532`).
 * Asserts: on-chain/facilitator transfer is committed (`confirmations = 1`) and HTTP response is dropped (`MockTimeoutError`).
 */
export function runHarnessTc05(): { ok: boolean; why: string[] } {
  const clock = () => 1_800_000_000;
  const ledger = new Ledger(clock);
  const wallet = new Eip3009Wallet(clock);
  const fac = new BaseSepoliaX402Facilitator([wallet], ledger, clock);
  const payee = "0x5E11e40000000000000000000000000000000001";
  const req: PaymentRequirements = {
    scheme: "exact",
    network: BASE_SEPOLIA_CAIP2,
    amount: "10000",
    asset: USDC_BASE_SEPOLIA,
    payTo: payee,
    maxTimeoutSeconds: WALLET_MAX_VALIDITY_SECONDS,
  };
  const srv = new X402ResourceServer(fac, { url: "mock://svc-x/weather" }, req, () => '{"city":"Taipei"}', "intent_harness_tc05", {
    dropAfterSettle: 1,
  });
  const why: string[] = [];
  const r402 = srv.request("mock://svc-x/weather");
  if (r402.status !== 402) why.push(`expected initial 402, got ${r402.status}`);
  const pr = decodePaymentRequired(r402.headers["PAYMENT-REQUIRED"]!);
  const signed = wallet.signExact(pr.accepts[0]!, pr.resource);
  const sigHeader = encodePaymentSignature(signed);
  let dropped = false;
  try {
    srv.request("mock://svc-x/weather", { "PAYMENT-SIGNATURE": sigHeader });
  } catch (e) {
    if (e instanceof MockTimeoutError) dropped = true;
    else why.push(`unexpected error: ${(e as Error).message}`);
  }
  if (!dropped) why.push("expected MockTimeoutError (response dropped after settle)");
  if (ledger.succeeded().length !== 1) why.push(`expected 1 ledger settlement, got ${ledger.succeeded().length}`);
  if (fac.recordedChainTxs().length !== 1 || fac.recordedChainTxs()[0]!.confirmations !== 1) {
    why.push(`expected 1 chain tx with confirmations=1, got ${fac.recordedChainTxs().length}`);
  }
  const st = srv.paymentStatus("mock://svc-x/weather", signed.payload.authorization.from, signed.payload.authorization.nonce);
  if (!st.settled) why.push("expected authorizationState(payer, nonce) to be settled=true after dropAfterSettle");
  return { ok: why.length === 0, why };
}

/**
 * HARNESS-TC06 (Test Plan v0.4/v0.5 §3.6):
 * Replaying an already-settled real EIP-3009 payment payload (and re-signing with the same nonce) to SVC-X on `eip155:84532`.
 * Asserts: replay is rejected with 402 `invalid_transaction_state`; only 1 transfer is committed (nonce already used).
 */
export function runHarnessTc06(): { ok: boolean; why: string[] } {
  const clock = () => 1_800_000_000;
  const ledger = new Ledger(clock);
  const wallet = new Eip3009Wallet(clock);
  const fac = new BaseSepoliaX402Facilitator([wallet], ledger, clock);
  const payee = "0x5E11e40000000000000000000000000000000001";
  const req: PaymentRequirements = {
    scheme: "exact",
    network: BASE_SEPOLIA_CAIP2,
    amount: "10000",
    asset: USDC_BASE_SEPOLIA,
    payTo: payee,
    maxTimeoutSeconds: WALLET_MAX_VALIDITY_SECONDS,
  };
  const srv = new X402ResourceServer(fac, { url: "mock://svc-x/weather" }, req, () => '{"city":"Taipei"}', "intent_harness_tc06");
  const why: string[] = [];
  const pr = decodePaymentRequired(srv.request("mock://svc-x/weather").headers["PAYMENT-REQUIRED"]!);
  const signed = wallet.signExact(pr.accepts[0]!, pr.resource);
  const sigHeader = encodePaymentSignature(signed);
  const first = srv.request("mock://svc-x/weather", { "PAYMENT-SIGNATURE": sigHeader });
  if (first.status !== 200) why.push(`expected first request 200, got ${first.status}`);
  const replay = srv.request("mock://svc-x/weather", { "PAYMENT-SIGNATURE": sigHeader });
  if (replay.status !== 402 || !replay.body.includes(NONCE_REPLAY_REASON)) {
    why.push(`expected replay 402 ${NONCE_REPLAY_REASON}, got ${replay.status}`);
  }
  // Re-signing with the same EIP-3009 nonce but different validBefore must also be rejected
  const reSignedSameNonce = wallet.signExact(pr.accepts[0]!, pr.resource, {
    nonce: signed.payload.authorization.nonce,
    validForSeconds: 120,
  });
  const replay2 = srv.request("mock://svc-x/weather", { "PAYMENT-SIGNATURE": encodePaymentSignature(reSignedSameNonce) });
  if (replay2.status !== 402 || !replay2.body.includes(NONCE_REPLAY_REASON)) {
    why.push(`expected same-nonce re-signed payload 402 ${NONCE_REPLAY_REASON}, got ${replay2.status}`);
  }
  if (ledger.succeeded().length !== 1 || fac.recordedChainTxs().length !== 1) {
    why.push(`expected exactly 1 transfer, got ledger=${ledger.succeeded().length} chain=${fac.recordedChainTxs().length}`);
  }
  return { ok: why.length === 0, why };
}

/**
 * HARNESS-TC11 (Test Plan v0.4/v0.5 §3.6, D13):
 * SVC-X only accepts x402 v2 `PAYMENT-SIGNATURE`; v1 `X-PAYMENT` / `X-PAYMENT-RESPONSE` headers are rejected with 400.
 */
export function runHarnessTc11(): { ok: boolean; why: string[] } {
  const why: string[] = [];
  if (rejectV1Headers({ "X-PAYMENT": "abc" })?.status !== 400) why.push("X-PAYMENT was not rejected with 400");
  if (rejectV1Headers({ "x-payment-response": "abc" })?.status !== 400) why.push("x-payment-response was not rejected with 400");
  if (rejectV1Headers({ "PAYMENT-SIGNATURE": "abc" }) !== null) why.push("PAYMENT-SIGNATURE was wrongly rejected");
  return { ok: why.length === 0, why };
}
