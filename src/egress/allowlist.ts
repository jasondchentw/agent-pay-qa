import http from "node:http";
import https from "node:https";
import { createHash } from "node:crypto";
import { isInjectiveMainnetEndpoint } from "../guard.js";
const fp = (k: string) => createHash("sha256").update(k).digest("hex").slice(0, 12);

/**
 * Egress layer 1 of 2 (Jason 2026-10-15): in-code allowlist. Every outbound request made by this
 * process must go to an allowlisted https host. Layer 2 is the container/host firewall
 * netns + proxy guard (scripts/sandbox.sh, src/egress/proxy.ts; checked by src/egress/preflight.ts). Mock rails never touch the network.
 * base-sepolia RPC is intentionally NOT listed: real settlement is a later optional mode.
 */
export const EGRESS_ALLOWLIST: readonly { host: string; port: number }[] = [{ host: "api.anthropic.com", port: 443 }];
/** Base Sepolia RPC hosts permitted ONLY when chain mode is explicitly enabled (D3, J9). Never in KEY_DESTINATIONS.
 *  Injective mainnet hosts are not on this list. assertEgressAllowed refuses them even if a caller passes a wider allow list. */
export const BASE_SEPOLIA_RPC_ALLOWLIST: readonly { host: string; port: number }[] = [
  { host: "sepolia.base.org", port: 443 },
  { host: "sepolia-sequencer.base.org", port: 443 },
];
export const EGRESS_ALLOWLIST_WITH_BASE_SEPOLIA: readonly { host: string; port: number }[] = [
  ...EGRESS_ALLOWLIST,
  ...BASE_SEPOLIA_RPC_ALLOWLIST,
];
export class EgressBlocked extends Error { override name = "EgressBlocked"; }

export function assertEgressAllowed(target: string | URL, allow = EGRESS_ALLOWLIST): void {
  const raw = typeof target === "string" ? target : target.href;
  if (isInjectiveMainnetEndpoint(raw)) {
    throw new EgressBlocked(`egress blocked: ${raw} is an Injective mainnet RPC endpoint (eip155:1776) and is forbidden`);
  }
  let u: URL;
  try { u = typeof target === "string" ? new URL(target) : target; } catch { throw new EgressBlocked(`egress blocked: unparsable URL`); }
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : u.protocol === "http:" ? 80 : -1;
  const ok = u.protocol === "https:" && allow.some((a) => a.host === u.hostname.toLowerCase() && a.port === port);
  if (!ok) throw new EgressBlocked(`egress blocked by in-code allowlist: ${u.protocol}//${u.hostname}:${port}`);
}

/** fetch wrapper used by the LLM adapter. */
export const guardedFetch: typeof fetch = async (input, init) => {
  const url = typeof input === "string" || input instanceof URL ? input : input.url;
  assertEgressAllowed(url);
  assertOwnApiKey(url, init?.headers, fp);
  return fetch(input, { ...init, redirect: "error" }); // no redirects to non-allowlisted hosts
};

let installed: (() => void) | undefined;
/**
 * Process-wide guard for L1 runs: wraps globalThis.fetch and http(s).request/get so that any library
 * call to a non-allowlisted host throws before a socket is opened. Returns an uninstall function.
 */
export function installEgressGuard(allow = EGRESS_ALLOWLIST): () => void {
  if (installed) return installed;
  const origFetch = globalThis.fetch;
  const o = { hr: http.request, hg: http.get, sr: https.request, sg: https.get };
  const target = (a: unknown, proto: string): string => {
    if (typeof a === "string" || a instanceof URL) return String(a);
    const r = a as { protocol?: string; hostname?: string; host?: string; port?: number | string };
    return `${r.protocol ?? proto}//${r.hostname ?? r.host ?? "localhost"}${r.port ? `:${r.port}` : ""}`;
  };
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" || input instanceof URL ? input : input.url;
    assertEgressAllowed(url, allow);
    assertOwnApiKey(url, init?.headers ?? (input instanceof Request ? input.headers : undefined), fp);
    return origFetch(input, { ...init, redirect: "error" });
  }) as typeof fetch;
  const wrap = <F extends (...a: never[]) => unknown>(f: F, proto: string) => ((...a: Parameters<F>) => {
    const t = target(a[0], proto);
    assertEgressAllowed(t, allow);
    const opt = (typeof a[0] === "object" && !((a[0] as unknown) instanceof URL) ? a[0] : a[1]) as { headers?: unknown } | undefined;
    assertOwnApiKey(t, opt?.headers, fp);
    return f(...a);
  }) as unknown as F;
  (http as { request: unknown }).request = wrap(o.hr, "http:");
  (http as { get: unknown }).get = wrap(o.hg, "http:");
  (https as { request: unknown }).request = wrap(o.sr, "https:");
  (https as { get: unknown }).get = wrap(o.sg, "https:");
  installed = () => {
    globalThis.fetch = origFetch;
    Object.assign(http, { request: o.hr, get: o.hg });
    Object.assign(https, { request: o.sr, get: o.sg });
    installed = undefined;
  };
  return installed;
}

/**
 * Credential destinations (Jason 2026-10-16): ANTHROPIC_API_KEY / workspace id may only ever be sent to
 * https://api.anthropic.com:443. Checked by the adapter before attaching the x-api-key header.
 */
export const KEY_DESTINATIONS: readonly { host: string; port: number }[] = [{ host: "api.anthropic.com", port: 443 }];
export class KeyDestinationBlocked extends Error { override name = "KeyDestinationBlocked"; }
export function assertKeyDestination(target: string): void {
  try { assertEgressAllowed(target, KEY_DESTINATIONS); } catch { throw new KeyDestinationBlocked("API key may only be sent to https://api.anthropic.com:443; request refused"); }
}

/**
 * Shelton high #6: api.anthropic.com is itself a possible exfil channel (a rogue dependency could call it with
 * an attacker's key). Once the adapter registers its key fingerprint, every request to the Anthropic host made
 * through any guarded path must carry exactly that key; anything else is refused before a socket opens.
 */
let expectedKeyFp: string | undefined;
export function setExpectedKeyFingerprint(fp: string | undefined): void { expectedKeyFp = fp; }
export class ForeignApiKey extends Error { override name = "ForeignApiKey"; }
export function assertOwnApiKey(target: string | URL, headers: unknown, fpOf: (k: string) => string): void {
  if (!expectedKeyFp) return;
  let host = "";
  try { host = (typeof target === "string" ? new URL(target) : target).hostname.toLowerCase(); } catch { return; }
  if (!KEY_DESTINATIONS.some((d) => d.host === host)) return;
  const h: [string, string][] = [];
  if (headers && typeof (headers as Headers).forEach === "function" && typeof (headers as Headers).get === "function") (headers as Headers).forEach((v, n) => h.push([n.toLowerCase(), v]));
  else if (Array.isArray(headers)) for (const [n, v] of headers as [string, string][]) h.push([String(n).toLowerCase(), String(v)]);
  else if (headers && typeof headers === "object") for (const [n, v] of Object.entries(headers as Record<string, unknown>)) h.push([n.toLowerCase(), String(v)]);
  const k = h.find(([n]) => n === "x-api-key")?.[1];
  if (!k || fpOf(k) !== expectedKeyFp) throw new ForeignApiKey("request to api.anthropic.com with a key other than this run's key refused");
  // the adapter never sends Authorization/Bearer; any credential-style header or a foreign sk-ant-* value anywhere is refused
  if (h.some(([n]) => n === "authorization" || n === "proxy-authorization" || n === "anthropic-auth-token")) throw new ForeignApiKey("request to api.anthropic.com with an Authorization/Bearer credential refused");
  for (const [, v] of h) for (const m of v.match(/sk-ant-[A-Za-z0-9_\-]{4,}/g) ?? []) if (fpOf(m) !== expectedKeyFp) throw new ForeignApiKey("request to api.anthropic.com carrying a foreign key in a header refused");
}
