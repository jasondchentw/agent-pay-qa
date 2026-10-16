import { redactDeep } from "../secrets/redact.js";
import { appendFileSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import net from "node:net";
import { dirname } from "node:path";
import { EGRESS_ALLOWLIST } from "./allowlist.js";

/**
 * Egress layer 2 (Jason 2026-10-15): network-namespace + proxy guard, ported from Leonard's
 * agent-pay-harness @7270b48 (scripts/egress-proxy.mjs, packages/guard). The harness runs inside an
 * unprivileged network namespace with only loopback (scripts/sandbox.sh); its ONLY way out is this
 * proxy, which listens on a unix socket (no TCP port) and accepts `CONNECT host:443` for allowlisted
 * hosts only. Everything else gets 403. Changes from B: allowlist = A's in-code allowlist
 * (api.anthropic.com only; no base-sepolia), injectable upstream for tests, JSONL decision log.
 */
export const DEFAULT_SOCKET = "/tmp/agent-pay-qa-egress.sock";
export interface ProxyOptions {
  socketPath: string;
  allowedHosts?: readonly string[];
  logPath?: string;
  /** opens the upstream TCP connection (tests inject a local fake) */
  connectUpstream?: (host: string, port: number) => net.Socket;
  /**
   * Upstream TCP connect timeout (ms). Must stay BELOW the client's tunnel timeout (tunnel.ts, 15 s) so a
   * stalled connect is answered with 504 and logged instead of the client silently timing out (MAND-03-TC01 #43).
   */
  upstreamConnectTimeoutMs?: number;
}
export const DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS = 10_000;

export function createEgressProxy(o: ProxyOptions): Promise<net.Server> {
  const allow = new Set((o.allowedHosts ?? EGRESS_ALLOWLIST.map((a) => a.host)).map((h) => h.toLowerCase()));
  const log = (e: object) => { if (o.logPath) { mkdirSync(dirname(o.logPath), { recursive: true }); appendFileSync(o.logPath, JSON.stringify(redactDeep({ ts: new Date().toISOString(), ...e })) + "\n"); } };
  const up = o.connectUpstream ?? ((host, port) => net.connect(port, host));
  if (existsSync(o.socketPath)) unlinkSync(o.socketPath);
  const srv = net.createServer((c) => {
    let buf = "";
    const onData = (d: Buffer) => {
      buf += d.toString("latin1");
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) { if (buf.length > 8192) c.destroy(); return; }
      c.off("data", onData);
      const m = /^CONNECT ([A-Za-z0-9.-]+):(\d+) HTTP\/1\.[01]\r\n/.exec(buf);
      const host = m?.[1]?.toLowerCase(), port = Number(m?.[2]);
      if (!m || !host || !allow.has(host) || port !== 443) { log({ decision: "deny", host, port }); c.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n"); return; }
      // log the decision when it is MADE (before the upstream connect), so a stalled connect is visible
      const t0 = Date.now();
      log({ decision: "allow", host, port });
      const u = up(host, port);
      let established = false;
      const fail = (status: string, extra: object) => {
        if (c.destroyed) return;
        log({ decision: "upstream_error", host, port, ...extra, ms: Date.now() - t0 });
        c.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\n\r\n`);
      };
      const timer = setTimeout(() => { fail("504 Gateway Timeout", { error: "connect_timeout" }); u.destroy(); }, o.upstreamConnectTimeoutMs ?? DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS);
      // tear both sides down together: a client that gave up must not leave an upstream socket (fd leak)
      c.once("close", () => { clearTimeout(timer); if (!established) log({ event: "client_closed_before_upstream", host, ms: Date.now() - t0 }); u.destroy(); });
      u.once("close", () => { clearTimeout(timer); c.destroy(); });
      u.once("connect", () => {
        clearTimeout(timer);
        if (c.destroyed) { u.destroy(); return; }
        established = true;
        log({ event: "established", host, port, ms: Date.now() - t0 });
        c.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        const rest = buf.slice(end + 4);
        if (rest) u.write(Buffer.from(rest, "latin1"));
        u.pipe(c); c.pipe(u);
      });
      u.on("error", (e: NodeJS.ErrnoException) => { clearTimeout(timer); if (established) { log({ decision: "upstream_error", host, error: e.code }); c.destroy(); } else fail("502 Bad Gateway", { error: e.code }); });
    };
    c.on("data", onData);
    c.on("error", () => {});
  });
  return new Promise((resolve, reject) => { srv.once("error", reject); srv.listen(o.socketPath, () => { log({ event: "listening", socket: o.socketPath }); resolve(srv); }); });
}
