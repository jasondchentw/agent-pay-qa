import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EGRESS_ALLOWLIST } from "./allowlist.js";

/**
 * L1 preflight for egress layer 2 (container/host firewall). L1 (real LLM) refuses to start unless ALL hold:
 *  1. state file written by scripts/firewall/apply.sh exists, applied=true, allowedHosts == in-code allowlist,
 *     and rulesetSha256 matches the checked-in scripts/firewall/agent-pay-qa.nft (no drift);
 *  2. this process is inside the filtered scope: uid == state.uid (host mode) or in the apqa container (docker mode);
 *  3. a negative probe — TCP connect to a non-allowlisted address (default 1.1.1.1:443) — FAILS.
 * Scripted (non-LLM) runs never call this.
 */
export class FirewallNotActive extends Error { override name = "FirewallNotActive"; }

export interface FirewallState { applied: boolean; method: string; uid: number | null; allowedHosts: string[]; rulesetSha256: string }
export interface PreflightDeps {
  statePath?: string;
  rulesetPath?: string;
  readFile?: (p: string) => string | undefined;
  uid?: () => number;
  inContainer?: () => boolean;
  /** resolves true if a TCP connection to host:port succeeds */
  probe?: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  probeTarget?: { host: string; port: number };
}

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_STATE_PATH = "/run/agent-pay-qa/firewall.json";
export const DEFAULT_RULESET = join(here, "..", "..", "scripts", "firewall", "agent-pay-qa.nft");

export const tcpProbe = (host: string, port: number, timeoutMs: number) => new Promise<boolean>((resolve) => {
  const s = net.connect({ host, port });
  const done = (ok: boolean) => { s.destroy(); resolve(ok); };
  s.setTimeout(timeoutMs, () => done(false));
  s.once("connect", () => done(true));
  s.once("error", () => done(false));
});

export async function firewallPreflight(d: PreflightDeps = {}): Promise<FirewallState> {
  const read = d.readFile ?? ((p: string) => (existsSync(p) ? readFileSync(p, "utf8") : undefined));
  const statePath = d.statePath ?? process.env.APQA_FIREWALL_STATE ?? DEFAULT_STATE_PATH;
  const raw = read(statePath);
  const fail = (m: string): never => { throw new FirewallNotActive(`L1 refused: egress firewall not active — ${m}. See docs/egress.md (applying needs root + Jason's approval).`); };
  if (raw === undefined) fail(`no state file at ${statePath}`);
  let st: FirewallState;
  try { st = JSON.parse(raw!) as FirewallState; } catch { return fail("state file is not JSON"); }
  if (st.applied !== true) fail("state.applied is not true");
  const want = EGRESS_ALLOWLIST.map((a) => a.host).sort().join(",");
  if ([...(st.allowedHosts ?? [])].sort().join(",") !== want) fail(`firewall hosts [${st.allowedHosts}] ≠ in-code allowlist [${want}]`);
  const rules = read(d.rulesetPath ?? DEFAULT_RULESET);
  if (rules === undefined) fail("ruleset file missing");
  if (createHash("sha256").update(rules!).digest("hex") !== st.rulesetSha256) fail("applied ruleset differs from scripts/firewall/agent-pay-qa.nft (re-apply)");
  if (st.method === "nftables-host") {
    const uid = (d.uid ?? (() => process.getuid?.() ?? -1))();
    if (st.uid === null || uid !== st.uid) fail(`process uid ${uid} is not the filtered user (uid ${st.uid}); run L1 as user apqa`);
  } else if (st.method === "nftables-docker") {
    if (!(d.inContainer ?? (() => existsSync("/.dockerenv") && process.env.APQA_IN_CONTAINER === "1"))()) fail("not running inside the apqa container");
  } else fail(`unknown method ${st.method}`);
  const t = d.probeTarget ?? { host: "1.1.1.1", port: 443 };
  if (await (d.probe ?? tcpProbe)(t.host, t.port, 3000)) fail(`negative probe reached ${t.host}:${t.port}`);
  return st;
}
