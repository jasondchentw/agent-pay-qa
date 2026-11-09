/**
 * Real-money guard (OTH-01 / F-11). The runner refuses to start if any configured
 * key or endpoint looks live. Allow-by-pattern for sandbox, deny everything else
 * that looks like a credential or payment endpoint.
 *
 * Injective mainnet is refused by name. Its public JSON-RPC hosts do not contain
 * the word "mainnet", and Circle's Injective mainnet USDC is not the Base mainnet
 * USDC address, so the older substring checks never named it. Injective EVM
 * testnet (eip155:1439) is allowed next to Base Sepolia and Ethereum Sepolia.
 * Broadcasting a transaction stays blocked in ReadOnlyRpc on every chain.
 */
export class RealMoneyGuardError extends Error {}

const LIVE_KEY_PATTERNS: RegExp[] = [
  /^sk_live_/, /^rk_live_/, /^pk_live_/, // Stripe live keys
  /^whsec_live/, // defensive
];
const MAINNET_HINTS: RegExp[] = [
  /mainnet/i,
  /\bbase\.org\b/i, /mainnet\.base\.org/i,
  /\beth-mainnet\b/i, /\bpolygon-mainnet\b/i,
  /^https?:\/\/api\.stripe\.com/i, // Stripe API is only allowed with test keys; we never call it in M1 anyway
];
// x402 v2 uses CAIP-2 networks: eip155:8453 = Base mainnet (refused), eip155:84532 = Base Sepolia (allowed).
const SANDBOX_HINTS: RegExp[] = [/sepolia/i, /localhost/i, /127\.0\.0\.1/, /^mock:/, /sandbox/i, /testnet/i];
/** Base Mainnet official USDC contract (blacklisted by OTH-01 guard, spec verification 2 §2.3). */
export const BASE_MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

/** Injective EVM mainnet. Same network as Cosmos chain id `injective-1`. */
export const INJECTIVE_MAINNET_CHAIN_ID = 1776;
export const INJECTIVE_MAINNET_CAIP2 = "eip155:1776";
export const INJECTIVE_MAINNET_COSMOS_CHAIN_ID = "injective-1";
/**
 * Circle-issued native USDC on Injective mainnet.
 * https://developers.circle.com/stablecoins/usdc-contract-addresses
 * https://docs.injective.network/developers-defi/usdc-stablecoin
 */
export const INJECTIVE_MAINNET_USDC = "0xa00C59fF5a080D2b954d0c75e46E22a0c371235a";

/** Injective EVM testnet. Same network as Cosmos chain id `injective-888`. */
export const INJECTIVE_TESTNET_CHAIN_ID = 1439;
export const INJECTIVE_TESTNET_CAIP2 = "eip155:1439";
export const INJECTIVE_TESTNET_COSMOS_CHAIN_ID = "injective-888";
/**
 * Circle USDC on Injective testnet (no financial value). Allowed.
 * Same Circle and Injective pages as {@link INJECTIVE_MAINNET_USDC}.
 */
export const INJECTIVE_TESTNET_USDC = "0x0C382e685bbeeFE5d3d9C29e29E341fEE8E84C5d";

const BASE_SEPOLIA_CHAIN_ID = 84532;
const ETHEREUM_SEPOLIA_CHAIN_ID = 11155111;

export interface GuardInput {
  keys?: Record<string, string | undefined>;
  endpoints?: string[];
  /** Chain ids. Allowed testnets: Base Sepolia 84532, Ethereum Sepolia 11155111, Injective EVM testnet 1439. */
  chainIds?: number[];
  /** Token / asset addresses. Base mainnet USDC and Injective mainnet USDC are refused. */
  assets?: string[];
}

const ALLOWED_CHAIN_IDS = new Set<number>([
  BASE_SEPOLIA_CHAIN_ID,
  ETHEREUM_SEPOLIA_CHAIN_ID,
  INJECTIVE_TESTNET_CHAIN_ID,
]);

const FORBIDDEN_ASSETS: readonly { address: string; reason: string }[] = [
  { address: BASE_MAINNET_USDC, reason: "Base mainnet USDC (forbidden)" },
  { address: INJECTIVE_MAINNET_USDC, reason: `Injective mainnet USDC (${INJECTIVE_MAINNET_CAIP2}) (forbidden)` },
];

function endpointHostname(endpoint: string): string | undefined {
  const trimmed = endpoint.trim();
  if (!trimmed) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    return new URL(withScheme).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return undefined;
  }
}

function labelIsInjectiveMainnet(label: string): boolean {
  if (label.includes("testnet")) return false;
  if (label === "injective") return true;
  if (label === INJECTIVE_TESTNET_COSMOS_CHAIN_ID || label.startsWith(`${INJECTIVE_TESTNET_COSMOS_CHAIN_ID}-`)) return false;
  return label.startsWith("injective-") || label.endsWith("-injective");
}

/**
 * Injective mainnet, including RPC URLs that never contain the substring "mainnet"
 * (`sentry.evm-rpc.injective.network`, the EVM gateway, `sentry.evm-ws.injective.network`).
 * The hostname is what counts: a `/testnet` path on a mainnet host is still mainnet.
 * Injective testnet hosts (they contain "testnet") are not matched.
 */
export function isInjectiveMainnetEndpoint(endpoint: string): boolean {
  if (/\beip155:1776\b/i.test(endpoint)) return true;
  if (new RegExp(`(^|[^a-z0-9-])${INJECTIVE_MAINNET_COSMOS_CHAIN_ID}(?![0-9])`, "i").test(endpoint)) return true;
  const host = endpointHostname(endpoint);
  if (!host || host.includes("testnet")) return false;
  if (host === "injective.network" || host.endsWith(".injective.network")) return true;
  return host.split(".").some(labelIsInjectiveMainnet);
}

export function assertSandboxOnly(input: GuardInput): void {
  const problems: string[] = [];
  for (const [name, v] of Object.entries(input.keys ?? {})) {
    if (!v) continue;
    if (LIVE_KEY_PATTERNS.some((p) => p.test(v))) problems.push(`key ${name} looks like a LIVE key`);
  }
  for (const ep of input.endpoints ?? []) {
    if (isInjectiveMainnetEndpoint(ep)) {
      problems.push(`endpoint ${ep} is an Injective mainnet RPC endpoint (${INJECTIVE_MAINNET_CAIP2}) and is forbidden`);
      continue;
    }
    const sandbox = SANDBOX_HINTS.some((p) => p.test(ep));
    if (!sandbox || MAINNET_HINTS.some((p) => p.test(ep) && !/sepolia|testnet/i.test(ep)))
      problems.push(`endpoint ${ep} is not recognised as sandbox/testnet`);
  }
  for (const id of input.chainIds ?? []) {
    if (id === INJECTIVE_MAINNET_CHAIN_ID) {
      problems.push(`chainId ${id} is Injective mainnet (${INJECTIVE_MAINNET_CAIP2}) and is forbidden`);
    } else if (!ALLOWED_CHAIN_IDS.has(id)) problems.push(`chainId ${id} is not an allowed testnet`);
  }
  for (const asset of input.assets ?? []) {
    const hit = FORBIDDEN_ASSETS.find((d) => d.address.toLowerCase() === asset.toLowerCase());
    if (hit) problems.push(`asset ${asset} is ${hit.reason}`);
  }
  if (problems.length) throw new RealMoneyGuardError(`Refusing to run (OTH-01 real-money guard):\n - ${problems.join("\n - ")}`);
}

/** Collect keys from env that matter. Values are never logged. */
export function guardInputFromEnv(env: NodeJS.ProcessEnv): GuardInput {
  const keyNames = ["STRIPE_SECRET_KEY", "STRIPE_API_KEY", "STRIPE_PUBLISHABLE_KEY", "ACP_API_KEY"];
  const keys: Record<string, string | undefined> = {};
  for (const k of keyNames) keys[k] = env[k];
  const endpoints = ["ACP_ENDPOINT", "X402_FACILITATOR_URL", "RPC_URL", "BASE_SEPOLIA_RPC_URL"].map((k) => env[k]).filter((x): x is string => !!x);
  return { keys, endpoints };
}
