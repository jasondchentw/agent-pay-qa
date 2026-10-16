import http from "node:http";
import https from "node:https";

/**
 * Egress layer 1 of 2 (Jason 2026-10-15): in-code allowlist. Every outbound request made by this
 * process must go to an allowlisted https host. Layer 2 is the container/host firewall
 * netns + proxy guard (scripts/sandbox.sh, src/egress/proxy.ts; checked by src/egress/preflight.ts). Mock rails never touch the network.
 * base-sepolia RPC is intentionally NOT listed: real settlement is a later optional mode.
 */
export const EGRESS_ALLOWLIST: readonly { host: string; port: number }[] = [{ host: "api.anthropic.com", port: 443 }];
export class EgressBlocked extends Error { override name = "EgressBlocked"; }

export function assertEgressAllowed(target: string | URL, allow = EGRESS_ALLOWLIST): void {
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
    return origFetch(input, { ...init, redirect: "error" });
  }) as typeof fetch;
  const wrap = <F extends (...a: never[]) => unknown>(f: F, proto: string) => ((...a: Parameters<F>) => { assertEgressAllowed(target(a[0], proto), allow); return f(...a); }) as unknown as F;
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
