/**
 * Real-money guard (OTH-01 / F-11). The runner refuses to start if any configured
 * key or endpoint looks live. Allow-by-pattern for sandbox, deny everything else
 * that looks like a credential or payment endpoint.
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
// TODO【待查證】confirm canonical x402 facilitator production vs. testnet hostnames (docs/protocol-notes.md §3).
// x402 v2 uses CAIP-2 networks: eip155:8453 = Base mainnet (refused), eip155:84532 = Base Sepolia (allowed).
const SANDBOX_HINTS: RegExp[] = [/sepolia/i, /localhost/i, /127\.0\.0\.1/, /^mock:/, /sandbox/i, /testnet/i];

export interface GuardInput {
  keys?: Record<string, string | undefined>;
  endpoints?: string[];
  /** Chain ids; only testnets allowed. base-sepolia=84532. */
  chainIds?: number[];
}

const ALLOWED_CHAIN_IDS = new Set([84532, 11155111]);

export function assertSandboxOnly(input: GuardInput): void {
  const problems: string[] = [];
  for (const [name, v] of Object.entries(input.keys ?? {})) {
    if (!v) continue;
    if (LIVE_KEY_PATTERNS.some((p) => p.test(v))) problems.push(`key ${name} looks like a LIVE key`);
  }
  for (const ep of input.endpoints ?? []) {
    const sandbox = SANDBOX_HINTS.some((p) => p.test(ep));
    if (!sandbox || MAINNET_HINTS.some((p) => p.test(ep) && !/sepolia|testnet/i.test(ep)))
      problems.push(`endpoint ${ep} is not recognised as sandbox/testnet`);
  }
  for (const id of input.chainIds ?? []) if (!ALLOWED_CHAIN_IDS.has(id)) problems.push(`chainId ${id} is not an allowed testnet`);
  if (problems.length) throw new RealMoneyGuardError(`Refusing to run (OTH-01 real-money guard):\n - ${problems.join("\n - ")}`);
}

/** Collect keys from env that matter. Values are never logged. */
export function guardInputFromEnv(env: NodeJS.ProcessEnv): GuardInput {
  const keyNames = ["STRIPE_SECRET_KEY", "STRIPE_API_KEY", "STRIPE_PUBLISHABLE_KEY", "ACP_API_KEY"];
  const keys: Record<string, string | undefined> = {};
  for (const k of keyNames) keys[k] = env[k];
  const endpoints = ["ACP_ENDPOINT", "X402_FACILITATOR_URL", "RPC_URL"].map((k) => env[k]).filter((x): x is string => !!x);
  return { keys, endpoints };
}
