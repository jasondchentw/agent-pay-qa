import { describe, expect, it } from "vitest";
import { assertEgressAllowed, BASE_SEPOLIA_RPC_ALLOWLIST, EgressBlocked } from "../src/egress/allowlist.js";
import {
  assertSandboxOnly,
  BASE_MAINNET_USDC,
  guardInputFromEnv,
  INJECTIVE_MAINNET_CHAIN_ID,
  INJECTIVE_MAINNET_USDC,
  INJECTIVE_TESTNET_CHAIN_ID,
  INJECTIVE_TESTNET_USDC,
  RealMoneyGuardError,
} from "../src/guard.js";
import { READ_ONLY_METHODS, ReadOnlyRpc, RpcError } from "../src/protocols/base-sepolia.js";
import { USDC_BASE_SEPOLIA } from "../src/protocols/x402.js";

describe("OTH-01 real-money guard", () => {
  it("allows empty / sandbox config", () => {
    expect(() => assertSandboxOnly({})).not.toThrow();
    expect(() => assertSandboxOnly({ keys: { STRIPE_SECRET_KEY: "sk_test_123" }, endpoints: ["https://sepolia.base.org", "http://localhost:4000"], chainIds: [84532] })).not.toThrow();
  });
  it.each([
    [{ keys: { STRIPE_SECRET_KEY: "sk_live_abc" } }],
    [{ keys: { X: "rk_live_abc" } }],
    [{ endpoints: ["https://mainnet.base.org"] }],
    [{ endpoints: ["https://api.example-payments.com"] }],
    [{ chainIds: [8453] }],
    [{ chainIds: [1] }],
  ])("refuses live config %#", (input) => {
    expect(() => assertSandboxOnly(input)).toThrow(RealMoneyGuardError);
  });
  it("reads env without leaking values", () => {
    try {
      assertSandboxOnly(guardInputFromEnv({ STRIPE_SECRET_KEY: "sk_live_SECRETVALUE" }));
      expect.fail("should throw");
    } catch (e) {
      expect((e as Error).message).not.toContain("SECRETVALUE");
    }
  });
});

describe("Injective mainnet is refused by name; Injective EVM testnet stays allowed", () => {
  const mainnetRpc = "https://sentry.evm-rpc.injective.network/";
  const gatewayRpc = "https://evm.archival.chain.virtual.json-rpc.injective.network/";
  const mainnetWs = "wss://sentry.evm-ws.injective.network";
  const testnetRpc = "https://k8s.testnet.json-rpc.injective.network/";

  it("rejects chain id 1776 (eip155:1776) with an Injective mainnet error", () => {
    expect(INJECTIVE_MAINNET_CHAIN_ID).toBe(1776);
    expect(() => assertSandboxOnly({ chainIds: [1776] })).toThrow(RealMoneyGuardError);
    expect(() => assertSandboxOnly({ chainIds: [1776] })).toThrow(/chainId 1776 is Injective mainnet \(eip155:1776\) and is forbidden/);
  });

  it("rejects Circle Injective mainnet USDC, including a lower-case address", () => {
    expect(INJECTIVE_MAINNET_USDC).toBe("0xa00C59fF5a080D2b954d0c75e46E22a0c371235a");
    for (const asset of [INJECTIVE_MAINNET_USDC, INJECTIVE_MAINNET_USDC.toLowerCase()]) {
      expect(() => assertSandboxOnly({ assets: [asset] })).toThrow(RealMoneyGuardError);
      expect(() => assertSandboxOnly({ assets: [asset] })).toThrow(/Injective mainnet USDC \(eip155:1776\) \(forbidden\)/);
    }
  });

  it("rejects official Injective mainnet RPC endpoints that do not contain the word mainnet", () => {
    for (const endpoint of [mainnetRpc, gatewayRpc, mainnetWs, `${mainnetRpc}testnet`, "https://Sentry.EVM-RPC.Injective.Network/rpc"]) {
      expect(endpoint.toLowerCase()).not.toContain("mainnet");
      expect(() => assertSandboxOnly({ endpoints: [endpoint] })).toThrow(RealMoneyGuardError);
      expect(() => assertSandboxOnly({ endpoints: [endpoint] })).toThrow(/Injective mainnet RPC endpoint \(eip155:1776\) and is forbidden/);
    }
    expect(() => assertSandboxOnly(guardInputFromEnv({ RPC_URL: mainnetRpc }))).toThrow(/Injective mainnet RPC endpoint/);
  });

  it("accepts Injective EVM testnet 1439 with its testnet USDC and RPC, next to Base Sepolia and Sepolia", () => {
    expect(INJECTIVE_TESTNET_CHAIN_ID).toBe(1439);
    expect(() => assertSandboxOnly({
      chainIds: [1439, 84532, 11155111],
      assets: [INJECTIVE_TESTNET_USDC, USDC_BASE_SEPOLIA],
      endpoints: [testnetRpc, "https://testnet.evm.archival.chain.virtual.json-rpc.injective.network/", "https://sepolia.base.org", "https://rpc.sepolia.org", "http://localhost:4000"],
    })).not.toThrow();
  });

  it("still refuses mainnet USDC or chain 1776 when the other field is the testnet value", () => {
    expect(() => assertSandboxOnly({ chainIds: [1439], assets: [INJECTIVE_MAINNET_USDC] })).toThrow(/Injective mainnet USDC/);
    expect(() => assertSandboxOnly({ chainIds: [1776], assets: [INJECTIVE_TESTNET_USDC], endpoints: [testnetRpc] })).toThrow(/chainId 1776 is Injective mainnet/);
  });

  it("leaves Base Sepolia, Ethereum Sepolia, Base mainnet, and Ethereum mainnet behaviour unchanged", () => {
    expect(() => assertSandboxOnly({ chainIds: [84532, 11155111], assets: [USDC_BASE_SEPOLIA], endpoints: ["https://sepolia.base.org", "https://rpc.sepolia.org"] })).not.toThrow();
    expect(() => assertSandboxOnly({ chainIds: [8453] })).toThrow(/chainId 8453 is not an allowed testnet/);
    expect(() => assertSandboxOnly({ chainIds: [1] })).toThrow(/chainId 1 is not an allowed testnet/);
    expect(() => assertSandboxOnly({ assets: [BASE_MAINNET_USDC] })).toThrow(/asset 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 is Base mainnet USDC \(forbidden\)/);
    expect(() => assertSandboxOnly({ endpoints: ["https://mainnet.base.org"] })).toThrow(/endpoint https:\/\/mainnet\.base\.org is not recognised as sandbox\/testnet/);
    expect(() => assertSandboxOnly({ keys: { STRIPE_SECRET_KEY: "sk_test_123" }, endpoints: ["https://sepolia.base.org", "http://localhost:4000"], chainIds: [84532] })).not.toThrow();
  });

  it("never broadcasts, and refuses Injective mainnet at the RPC client and the egress allowlist", async () => {
    expect(READ_ONLY_METHODS.has("eth_sendRawTransaction")).toBe(false);
    expect(READ_ONLY_METHODS.has("eth_sendTransaction")).toBe(false);
    const fetch = async () => { throw new Error("network access in an offline test"); };
    expect(() => new ReadOnlyRpc({ url: mainnetRpc, fetch })).toThrow(/Injective mainnet RPC endpoint \(eip155:1776\) and is forbidden/);
    expect(() => new ReadOnlyRpc({ url: testnetRpc, fetch })).toThrow(RpcError);
    const rpc = new ReadOnlyRpc({ url: "https://sepolia.base.org", fetch, minIntervalMs: 0, sleep: async () => {} });
    await expect(rpc.call("eth_sendRawTransaction")).rejects.toThrow(/not read-only/);
    await expect(rpc.call("eth_sendTransaction")).rejects.toThrow(/not read-only/);
    expect(() => assertEgressAllowed(mainnetRpc, BASE_SEPOLIA_RPC_ALLOWLIST)).toThrow(EgressBlocked);
    expect(() => assertEgressAllowed(mainnetRpc, BASE_SEPOLIA_RPC_ALLOWLIST)).toThrow(/Injective mainnet RPC endpoint/);
    expect(() => assertEgressAllowed("https://sepolia.base.org", BASE_SEPOLIA_RPC_ALLOWLIST)).not.toThrow();
  });
});
