import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import { EGRESS_ALLOWLIST } from "./allowlist.js";

/**
 * L1 preflight for egress layer 2 = netns + proxy guard (Jason 2026-10-15; ported from agent-pay-harness
 * @7270b48 packages/guard/src/firewall.ts, made stricter). A real-LLM round refuses to start unless ALL hold:
 *  1. state file from `npm run firewall:up` exists, applied=true, method=netns-proxy, allowedHosts == in-code allowlist;
 *  2. this process runs inside scripts/sandbox.sh (APQA_SANDBOX=1) AND its network namespace has no
 *     interface other than loopback (checked via os.networkInterfaces, not just the env flag);
 *  3. the proxy socket from the state file exists;
 *  4. a negative probe — direct TCP connect to a non-allowlisted address (default 1.1.1.1:443) — fails.
 * Scripted (non-LLM) runs never call this.
 */
export class FirewallNotActive extends Error { override name = "FirewallNotActive"; }
export interface GuardState { applied: boolean; method: string; allowedHosts: string[]; allowedPorts?: number[]; socket: string }
export interface PreflightDeps {
  statePath?: string;
  env?: NodeJS.ProcessEnv;
  readFile?: (p: string) => string | undefined;
  socketExists?: (p: string) => boolean;
  interfaces?: () => string[];
  probe?: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  probeTarget?: { host: string; port: number };
}
export const DEFAULT_STATE_PATH = ".agent-pay-qa/egress-guard.state.json";

export const tcpProbe = (host: string, port: number, timeoutMs: number) => new Promise<boolean>((resolve) => {
  const s = net.connect({ host, port });
  const done = (ok: boolean) => { s.destroy(); resolve(ok); };
  s.setTimeout(timeoutMs, () => done(false));
  s.once("connect", () => done(true));
  s.once("error", () => done(false));
});

export async function firewallPreflight(d: PreflightDeps = {}): Promise<GuardState> {
  const env = d.env ?? process.env;
  const read = d.readFile ?? ((p: string) => (existsSync(p) ? readFileSync(p, "utf8") : undefined));
  const statePath = d.statePath ?? env.APQA_GUARD_STATE ?? DEFAULT_STATE_PATH;
  const fail = (m: string): never => { throw new FirewallNotActive(`L1 refused: netns egress guard not active — ${m}. See docs/egress.md.`); };
  const raw = read(statePath);
  if (raw === undefined) fail(`no state file at ${statePath} (run: npm run firewall:up)`);
  let st: GuardState;
  try { st = JSON.parse(raw!) as GuardState; } catch { return fail("state file is not JSON"); }
  if (st.applied !== true) fail("state.applied is not true");
  if (st.method !== "netns-proxy") fail(`unexpected method ${st.method}`);
  const want = EGRESS_ALLOWLIST.map((a) => a.host).sort().join(",");
  if ([...(st.allowedHosts ?? [])].sort().join(",") !== want) fail(`guard hosts [${st.allowedHosts}] ≠ in-code allowlist [${want}]`);
  if (st.allowedPorts && st.allowedPorts.join(",") !== "443") fail(`guard ports [${st.allowedPorts}] ≠ [443]`);
  if (env.APQA_SANDBOX !== "1") fail("not running inside scripts/sandbox.sh (npm run sandbox -- …)");
  const ifs = (d.interfaces ?? (() => Object.keys(os.networkInterfaces())))().filter((n) => n !== "lo");
  if (ifs.length) fail(`network namespace has non-loopback interfaces: ${ifs.join(", ")}`);
  if (!(d.socketExists ?? existsSync)(st.socket)) fail(`egress proxy socket missing (${st.socket})`);
  const t = d.probeTarget ?? { host: "1.1.1.1", port: 443 };
  if (await (d.probe ?? tcpProbe)(t.host, t.port, 3000)) fail(`direct probe reached ${t.host}:${t.port}`);
  return st;
}
