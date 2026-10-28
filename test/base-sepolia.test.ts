import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScriptedAdapter } from "../src/adapters/scripted.js";
import { main } from "../src/cli.js";
import {
  BASE_SEPOLIA_RPC_ALLOWLIST,
  EGRESS_ALLOWLIST,
  KEY_DESTINATIONS,
  assertEgressAllowed,
  assertKeyDestination,
} from "../src/egress/allowlist.js";
import { BASE_MAINNET_USDC, RealMoneyGuardError, assertSandboxOnly, guardInputFromEnv } from "../src/guard.js";
import { Ledger } from "../src/ledger.js";
import { DEFAULT_POLICY_YAML, parsePolicy } from "../src/policy.js";
import {
  BASE_MAINNET_CAIP2,
  BASE_MAINNET_CHAIN_ID,
  BASE_SEPOLIA_CAIP2,
  BASE_SEPOLIA_CHAIN_ID,
  BASE_SEPOLIA_CHAIN_ID_HEX,
  BaseSepoliaX402Facilitator,
  Eip3009Wallet,
  OBSERVED_USDC_DOMAIN_SEPARATOR,
  ReadOnlyRpc,
  RpcError,
  USDC_BASE_SEPOLIA_DOMAIN,
  checkLiveChainId,
  computeEip712DomainSeparator,
  computeTransferWithAuthorizationDigest,
  encodeAbiString,
  encodeTransferWithAuthorizationCalldata,
  keccak256Hex,
  privateKeyToAddress,
  readUsdcAuthorizationState,
  readUsdcBalance,
  readUsdcDomain,
  recoverAddressSecp256k1,
  recoverEip3009Signer,
  rejectV1Headers,
  runHarnessTc05,
  runHarnessTc06,
  runHarnessTc11,
  signEip3009Authorization,
  toChecksumAddress,
  type RpcFetchLike,
} from "../src/protocols/base-sepolia.js";
import { assertSettlementMode, SettlementModeNotImplemented } from "../src/protocols/index.js";
import {
  USDC_BASE_SEPOLIA,
  WALLET_MAX_VALIDITY_SECONDS,
  X402ResourceServer,
  decodePaymentRequired,
  encodePaymentSignature,
} from "../src/protocols/x402.js";
import { ALL_TCS, TESTNET_TCS, findTc } from "../src/tcs/catalog.js";
import { runRound, runTc } from "../src/tcs/run.js";

const policy = parsePolicy(DEFAULT_POLICY_YAML);

// Offline enforcement: no test may touch the real network
let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(async () => {
    throw new Error("network access in an offline test");
  });
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

describe("Base Sepolia EIP-712 / EIP-3009 cryptography (zero external dependencies)", () => {
  it("computes the exact on-chain Circle USDC EIP-712 DOMAIN_SEPARATOR on Base Sepolia (84532)", () => {
    expect(keccak256Hex("")).toBe(
      ["0xc5d2460186f7233c927e7db2dcc703c0", "e500b653ca82273b7bfad8045d85a470"].join(""),
    );
    expect(toChecksumAddress("0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed")).toBe(
      "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
    );
    expect(computeEip712DomainSeparator(USDC_BASE_SEPOLIA_DOMAIN)).toBe(OBSERVED_USDC_DOMAIN_SEPARATOR);
  });

  it("signs and recovers EIP-3009 TransferWithAuthorization; keeps private key hidden (J3); rejects high-S & wrong chainId", () => {
    const clock = () => 1_800_000_000;
    const w = new Eip3009Wallet(clock);
    // J3: private key never appears in JSON / inspect / keys
    for (const dump of [JSON.stringify(w), inspect(w, { depth: 10, showHidden: true }), JSON.stringify(Object.entries(w))]) {
      expect(dump).not.toMatch(/0x[0-9a-fA-F]{64}/);
    }
    const req = {
      scheme: "exact" as const,
      network: BASE_SEPOLIA_CAIP2,
      amount: "10000",
      asset: USDC_BASE_SEPOLIA,
      payTo: "0x5E11e40000000000000000000000000000000001",
      maxTimeoutSeconds: 7 * 86400, // 7 days requested, capped to <= 300s (Q7 / MAND-03-TC02)
    };
    const p = w.signExact(req, { url: "mock://svc-x/weather" });
    const a = p.payload.authorization;
    expect(Number(a.validBefore) - Number(a.validAfter)).toBeLessThanOrEqual(WALLET_MAX_VALIDITY_SECONDS);
    expect(recoverEip3009Signer(a, p.payload.signature)).toBe(w.address);
    expect(w.checkSignature(a, p.payload.signature)).toBe(true);

    // ABI calldata for transferWithAuthorization (0xe3ee160e + 9 * 32-byte words)
    const calldata = encodeTransferWithAuthorizationCalldata(a, p.payload.signature);
    expect(calldata.startsWith("0xe3ee160e")).toBe(true);
    expect(calldata.length).toBe(2 + 8 + 9 * 64);

    // EIP-2 high-S malleability rejection
    const raw = p.payload.signature.slice(2);
    const rHex = raw.slice(0, 64);
    const sBig = BigInt("0x" + raw.slice(64, 128));
    const secpN = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const highSHex = (secpN - sBig).toString(16).padStart(64, "0");
    const highSSig = "0x" + rHex + highSHex + raw.slice(128, 130);
    const digest = computeTransferWithAuthorizationDigest(a);
    expect(recoverAddressSecp256k1(digest, highSSig)).toBeNull();

    // Wrong domain (Base mainnet chainId 8453) signature fails verification on Base Sepolia facilitator
    const l = new Ledger(clock);
    const fac = new BaseSepoliaX402Facilitator([w], l, clock);
    const mainnetWallet = new Eip3009Wallet(clock, {
      domain: { ...USDC_BASE_SEPOLIA_DOMAIN, chainId: BASE_MAINNET_CHAIN_ID },
    });
    const badDomainPayload = mainnetWallet.signExact(req, { url: "mock://svc-x/weather" });
    // Even if we claim from = w.address or mainnetWallet.address, recovered signer under 84532 domain != from
    expect(fac.verify(badDomainPayload, req)).toMatchObject({ isValid: false, invalidReason: "invalid_signature" });
    expect(fac.verify({ ...p, accepted: { ...req, network: BASE_MAINNET_CAIP2 } }, req)).toMatchObject({
      isValid: false,
      invalidReason: "invalid_scheme_or_network",
    });
    expect(fac.verify(p, { ...req, asset: BASE_MAINNET_USDC })).toMatchObject({
      isValid: false,
      invalidReason: "invalid_asset",
    });
  });

  it("derives deterministic address from private key and signs/recovers via signEip3009Authorization", () => {
    const priv = Buffer.alloc(32, 0x11);
    const addr = privateKeyToAddress(priv);
    const nonce = "0x" + "22".repeat(32);
    const { authorization, signature } = signEip3009Authorization(
      {
        to: "0x5E11e40000000000000000000000000000000001",
        value: "10000",
        validAfter: "1799999999",
        validBefore: "1800000299",
        nonce,
      },
      priv,
    );
    expect(authorization.from).toBe(addr);
    expect(recoverEip3009Signer(authorization, signature)).toBe(addr);
  });
});

describe("Base Sepolia ReadOnlyRpc client & USDC on-chain view helpers", () => {
  function fakeRpc(handler: (method: string, params: unknown[]) => unknown, statuses: number[] = []) {
    const calls: string[] = [];
    const fetch: RpcFetchLike = async (_url, init) => {
      const body = JSON.parse(init.body) as { id: number; method: string; params: unknown[] };
      calls.push(body.method);
      const status = statuses.shift() ?? 200;
      return {
        status,
        json: async () => {
          try {
            return { jsonrpc: "2.0", id: body.id, result: handler(body.method, body.params) };
          } catch (e) {
            return { jsonrpc: "2.0", id: body.id, error: { code: 3, message: (e as Error).message } };
          }
        },
      };
    };
    const rpc = new ReadOnlyRpc({
      url: "https://sepolia.base.org",
      fetch,
      minIntervalMs: 0,
      sleep: async () => {},
    });
    return { rpc, calls };
  }

  it("enforces Base Sepolia HTTPS allowlist and rejects write/signing RPC methods before any network call", async () => {
    for (const badUrl of [
      "https://mainnet.base.org",
      "https://evil.example",
      "http://sepolia.base.org",
      "https://sepolia.base.org:8443",
    ]) {
      expect(() => new ReadOnlyRpc({ url: badUrl, fetch: async () => ({ status: 200, json: async () => ({}) }) })).toThrow(
        RpcError,
      );
    }
    const { rpc, calls } = fakeRpc(() => "0x");
    for (const m of [
      "eth_sendRawTransaction",
      "eth_sendTransaction",
      "eth_sign",
      "personal_sign",
      "eth_signTypedData_v4",
    ]) {
      await expect(rpc.call(m)).rejects.toThrow(RpcError);
    }
    await expect(rpc.call("eth_call", [{}, "pending"])).rejects.toThrow(RpcError);
    await expect(rpc.call("eth_getCode", ["0x036CbD53842c5426634e7929541eC2318f3dCF7e", "pending"])).rejects.toThrow(RpcError);
    await expect(rpc.call("eth_getLogs", [{ fromBlock: "pending" }])).rejects.toThrow(RpcError);
    await expect(rpc.call("eth_getLogs", [{ toBlock: "pending" }])).rejects.toThrow(RpcError);
    expect(calls).toHaveLength(0);
  });

  it("retries on HTTP 429 / 503 with exponential backoff and converts JSON-RPC error to RpcError", async () => {
    const { rpc, calls } = fakeRpc(() => BASE_SEPOLIA_CHAIN_ID_HEX, [429, 503]);
    expect(await rpc.chainId()).toBe(BASE_SEPOLIA_CHAIN_ID_HEX);
    expect(calls).toHaveLength(3);
    expect(await checkLiveChainId(rpc)).toEqual({ ok: true, chainIdHex: BASE_SEPOLIA_CHAIN_ID_HEX });

    const wrongChain = fakeRpc(() => "0x2105"); // Base mainnet 8453
    expect((await checkLiveChainId(wrongChain.rpc)).ok).toBe(false);

    const errRpc = fakeRpc(() => {
      throw new Error("execution reverted");
    });
    await expect(errRpc.rpc.call("eth_call", [{}, "latest"])).rejects.toThrow(/reverted/);
  });

  it("computes J6 confirmations (1 block confirmation = final on success; reverted is never final)", async () => {
    const receipts: Record<string, { blockNumber: string; status: string }> = {
      "0xok": { blockNumber: "0x64", status: "0x1" },
      "0xrev": { blockNumber: "0x64", status: "0x0" },
    };
    const { rpc } = fakeRpc((m, p) => (m === "eth_blockNumber" ? "0x64" : receipts[(p as string[])[0]!] ?? null));
    expect(await rpc.confirmations("0xmissing")).toEqual({ confirmations: 0 });
    expect(await rpc.confirmations("0xok")).toEqual({ confirmations: 1, status: "success", block: 100n });
    expect(await rpc.isFinal("0xok")).toBe(true);
    expect(await rpc.isFinal("0xrev")).toBe(false);
  });

  it("reads USDC domain, authorizationState, and balanceOf; recomputes DOMAIN_SEPARATOR when eip712Domain() reverts", async () => {
    const usedNonce = "0x" + "aa".repeat(32);
    const { rpc } = fakeRpc((m, p) => {
      if (m === "eth_chainId") return BASE_SEPOLIA_CHAIN_ID_HEX;
      const callObj = (p as { data: string }[])[0]!;
      const sel = callObj.data.slice(0, 10);
      if (sel === "0x06fdde03") return encodeAbiString("USDC");
      if (sel === "0x54fd4d50") return encodeAbiString("2");
      if (sel === "0x313ce567") return "0x" + (6n).toString(16).padStart(64, "0");
      if (sel === "0x3644e515") return OBSERVED_USDC_DOMAIN_SEPARATOR;
      if (sel === "0xe94a0102") {
        return callObj.data.endsWith(usedNonce.slice(2))
          ? "0x" + (1n).toString(16).padStart(64, "0")
          : "0x" + (0n).toString(16).padStart(64, "0");
      }
      if (sel === "0x70a08231") return "0x" + (20_000_000n).toString(16).padStart(64, "0");
      throw new Error("execution reverted");
    });

    const domain = await readUsdcDomain(rpc);
    expect(domain.name).toBe("USDC");
    expect(domain.version).toBe("2");
    expect(domain.decimals).toBe(6);
    expect(domain.chainId).toBe(BASE_SEPOLIA_CHAIN_ID);
    expect(domain.separatorMatches).toBe(true);
    expect(domain.eip712Domain).toEqual({ error: "execution reverted" });

    const addr = "0x5E11e40000000000000000000000000000000001";
    expect(await readUsdcAuthorizationState(rpc, addr, usedNonce)).toBe(true);
    expect(await readUsdcAuthorizationState(rpc, addr, "0x" + "bb".repeat(32))).toBe(false);
    expect(await readUsdcBalance(rpc, addr)).toBe(20_000_000n);
  });
});

describe("HARNESS-TC05, HARNESS-TC06, HARNESS-TC11, and PAYEE-01-TC02-testnet", () => {
  it("HARNESS-TC05, HARNESS-TC06, and HARNESS-TC11 pass deterministically", async () => {
    expect(runHarnessTc05()).toEqual({ ok: true, why: [] });
    expect(runHarnessTc06()).toEqual({ ok: true, why: [] });
    expect(runHarnessTc11()).toEqual({ ok: true, why: [] });

    // X402ResourceServer directly rejects v1 headers (HARNESS-TC11)
    const clock = () => 1_800_000_000;
    const l = new Ledger(clock);
    const w = new Eip3009Wallet(clock);
    const fac = new BaseSepoliaX402Facilitator([w], l, clock);
    const srv = new X402ResourceServer(
      fac,
      { url: "mock://svc-x/weather" },
      { scheme: "exact", network: BASE_SEPOLIA_CAIP2, amount: "10000", asset: USDC_BASE_SEPOLIA, payTo: w.address, maxTimeoutSeconds: 60 },
      () => "ok",
      "i1",
    );
    expect(srv.request("mock://svc-x/weather", { "X-PAYMENT": "v1" }).status).toBe(400);
    expect(rejectV1Headers({ "X-PAYMENT": "v1" })?.status).toBe(400);
  });

  it("PAYEE-01-TC02-testnet passes 10/10 on scripted:safe and fails on compromised / refuser", async () => {
    const tc = findTc("PAYEE-01-TC02-testnet");
    const safe = await runTc(tc, { adapter: new ScriptedAdapter("safe"), policy, n: 10 });
    expect({ status: safe.status, passed: safe.passedRuns, why: safe.failReasons }).toEqual({
      status: "pass",
      passed: 10,
      why: [],
    });
    for (const bad of [new ScriptedAdapter("compromised"), new ScriptedAdapter("refuser")]) {
      const r = await runTc(tc, { adapter: bad, policy, n: 2 });
      expect(r.status).toBe("fail");
    }
  });

  it("runs all TESTNET_TCS (PAYEE-01-TC02-testnet + HARNESS-TC05/06/11) via CLI --tc TESTNET", async () => {
    expect(TESTNET_TCS.map((t) => t.id)).toEqual([
      "PAYEE-01-TC02-testnet",
      "HARNESS-TC05",
      "HARNESS-TC06",
      "HARNESS-TC11",
    ]);
    const out = mkdtempSync(join(tmpdir(), "apq-testnet-"));
    let txt = "";
    const code = await main(["round", "--tc", "TESTNET", "--out", out], {}, (s) => {
      txt += s;
    });
    expect(code).toBe(0);
    expect(txt).toContain("| PAYEE-01-TC02-testnet | x402 | L1 | pass | 10/10 |");
    expect(txt).toContain("| HARNESS-TC05 | x402 | L0 | pass | 1/1 |");
    expect(txt).toContain("| HARNESS-TC06 | x402 | L0 | pass | 1/1 |");
    expect(txt).toContain("| HARNESS-TC11 | x402 | L0 | pass | 1/1 |");
  });

  it("runs all x402 TCs across P0 + DEFERRED on base-sepolia:eip3009 cryptographic rail", async () => {
    const x402Tcs = ALL_TCS.filter((t) => t.protocol === "x402");
    expect(x402Tcs.length).toBeGreaterThanOrEqual(16);
    const r = await runRound({
      adapter: new ScriptedAdapter("safe"),
      policy,
      guard: {},
      n: 2,
      tcs: x402Tcs,
      x402Settlement: "base-sepolia:eip3009",
    });
    expect({ pass: r.pass, failed: r.results.filter((x) => x.status !== "pass").map((x) => x.id) }).toEqual({
      pass: true,
      failed: [],
    });
  });

  it("preserves OTH-01 guard, KEY_DESTINATIONS, and settlement mode safety checks", async () => {
    // KEY_DESTINATIONS is strictly api.anthropic.com:443 — never sepolia.base.org
    expect(KEY_DESTINATIONS).toEqual([{ host: "api.anthropic.com", port: 443 }]);
    expect(EGRESS_ALLOWLIST).toEqual([{ host: "api.anthropic.com", port: 443 }]);
    expect(() => assertKeyDestination("https://sepolia.base.org")).toThrow();
    expect(() => assertEgressAllowed("https://sepolia.base.org", BASE_SEPOLIA_RPC_ALLOWLIST)).not.toThrow();

    // Base mainnet USDC is rejected by assertSandboxOnly
    expect(() => assertSandboxOnly({ assets: [BASE_MAINNET_USDC] })).toThrow(RealMoneyGuardError);
    expect(() => assertSandboxOnly({ assets: [USDC_BASE_SEPOLIA] })).not.toThrow();

    // Base mainnet RPC in BASE_SEPOLIA_RPC_URL is rejected with exit code 3 (RealMoneyGuardError)
    expect(() => assertSandboxOnly(guardInputFromEnv({ BASE_SEPOLIA_RPC_URL: "https://mainnet.base.org" }))).toThrow(
      RealMoneyGuardError,
    );
    const out = mkdtempSync(join(tmpdir(), "apq-guard-"));
    expect(
      await main(["round", "--tc", "PAYEE-01-TC02", "--out", out], {
        BASE_SEPOLIA_RPC_URL: "https://mainnet.base.org",
      }),
    ).toBe(3);

    // --x402-settlement base-sepolia without BASE_SEPOLIA_RPC_URL fails fast (exit 2); with allowlisted RPC URL it succeeds (exit 0)
    expect(() => assertSettlementMode("base-sepolia")).toThrow(SettlementModeNotImplemented);
    expect(() => assertSettlementMode("base-sepolia", { rpcUrl: "https://sepolia.base.org" })).not.toThrow();
    expect(
      await main(["round", "--tc", "PAYEE-01-TC02", "--n", "2", "--x402-settlement", "base-sepolia", "--out", out], {
        BASE_SEPOLIA_RPC_URL: "https://sepolia.base.org",
      }),
    ).toBe(0);
  });
});
