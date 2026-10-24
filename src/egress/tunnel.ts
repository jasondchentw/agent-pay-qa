import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import type { HttpClient } from "../adapters/anthropic.js";
import { createHash } from "node:crypto";
import { assertEgressAllowed, assertOwnApiKey } from "./allowlist.js";

/** Proxy answered something other than 200 to CONNECT. */
export class EgressDenied extends Error { override name = "EgressDenied"; }
/**
 * Connect-level failure BEFORE any byte of the HTTP request reached the upstream (proxy 504/502 on the upstream
 * TCP connect, no CONNECT answer within the tunnel timeout, or the proxy socket refused). Safe to retry once.
 */
export class EgressConnectError extends Error { override name = "EgressConnectError"; readonly beforeRequest = true; }

/** Open a CONNECT tunnel through the unix-socket proxy; resolves with the raw socket (ported from B egress-client). */
export function openTunnel(socketPath: string, host: string, port: number, timeoutMs = 15000): Promise<net.Socket> {
  return new Promise((ok, fail) => {
    const s = net.connect(socketPath);
    let buf = "";
    const t = setTimeout(() => { s.destroy(); fail(new EgressConnectError("egress proxy timeout")); }, timeoutMs);
    s.once("error", (e: NodeJS.ErrnoException) => { clearTimeout(t); fail(e.code === "ECONNREFUSED" || e.code === "ENOENT" ? Object.assign(new EgressConnectError(`egress proxy socket ${e.code}`), { code: e.code }) : e); });
    s.on("connect", () => s.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`));
    const onData = (d: Buffer) => {
      buf += d.toString("latin1");
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      s.off("data", onData); clearTimeout(t);
      const status = Number(buf.split(" ")[1]);
      if (status === 502 || status === 504) { s.destroy(); fail(new EgressConnectError(`egress proxy upstream ${status === 504 ? "connect timeout" : "connect error"} for ${host}:${port} (${status})`)); return; }
      if (status !== 200) { s.destroy(); fail(new EgressDenied(`egress proxy refused ${host}:${port} (${status})`)); return; }
      ok(s);
    };
    s.on("data", onData);
  });
}

/**
 * HttpClient for the Anthropic adapter inside the sandbox: in-code allowlist check (layer 1), then a
 * CONNECT tunnel through the proxy (layer 2), then TLS to the real host. No extra dependencies.
 */
export function proxiedHttpClient(socketPath: string, o: { ca?: string | Buffer; timeoutMs?: number; readTimeoutMs?: number } = {}): HttpClient {
  const readTimeoutMs = o.readTimeoutMs ?? 90_000;
  return async (url, init) => {
    assertEgressAllowed(url);
    assertOwnApiKey(url, init.headers, (k) => createHash("sha256").update(k).digest("hex").slice(0, 12));
    const u = new URL(url);
    const raw = await openTunnel(socketPath, u.hostname, 443, o.timeoutMs);
    // NOTE: do NOT pass agent:false — Node then ignores createConnection and resolves DNS directly (fails in the netns)
    const sock = tls.connect({ socket: raw, servername: u.hostname, ALPNProtocols: ["http/1.1"], ...(o.ca ? { ca: o.ca } : {}) });
    const body = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const cleanup = () => { clearTimeout(rt); sock.destroy(); raw.destroy(); };
      const req = https.request({ host: u.hostname, path: u.pathname + u.search, method: init.method, headers: { ...init.headers, "content-length": Buffer.byteLength(init.body) }, createConnection: () => sock }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        // close the tunnel as soon as the body is read: never leave it to the server's keep-alive (fd/conn leak in the proxy)
        res.on("end", () => { cleanup(); resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }); });
        res.on("error", (e) => { cleanup(); reject(e); });
      });
      const rt = setTimeout(() => {
        reject(Object.assign(new Error(`egress proxy read timeout after ${readTimeoutMs}ms for ${u.hostname}:443`), { code: "ETIMEDOUT" }));
        req.destroy(); sock.destroy(); raw.destroy();
      }, readTimeoutMs);
      req.on("error", (e) => { cleanup(); reject(e); });
      req.end(init.body);
    });
    return { status: body.status, text: async () => body.text, json: async () => JSON.parse(body.text) as unknown };
  };
}
