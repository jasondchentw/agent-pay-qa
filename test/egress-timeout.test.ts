import { execFileSync } from "node:child_process";
import net from "node:net";
import tls from "node:tls";
import { vi } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEgressProxy } from "../src/egress/proxy.js";
import { isRetryableConnectError } from "../src/adapters/anthropic.js";
import { EgressConnectError, openTunnel, proxiedHttpClient } from "../src/egress/tunnel.js";

// Regression for MAND-03-TC01 rerun call #43: upstream connect stalled ~35 s, the client timed out at 15 s with no
// proxy log entry, and the late upstream socket was leaked. Local stubs only, no network.
const tmp = () => mkdtempSync(join(tmpdir(), "apqa-pxt-"));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lines = (p: string) => readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

describe("egress proxy upstream stalls (MAND-03-TC01 #43)", () => {
  it("stalled upstream connect -> 504 before the client timeout, logged, upstream destroyed", async () => {
    const d = tmp(), sock = join(d, "p.sock"), logPath = join(d, "log.jsonl");
    const stalled: net.Socket[] = [];
    const srv = await createEgressProxy({ socketPath: sock, logPath, allowedHosts: ["api.anthropic.com"], upstreamConnectTimeoutMs: 150,
      connectUpstream: () => { const s = new net.Socket(); stalled.push(s); return s; } }); // never emits "connect"
    try {
      const t0 = Date.now();
      await expect(openTunnel(sock, "api.anthropic.com", 443, 2000)).rejects.toThrow(/upstream connect timeout/);
      expect(Date.now() - t0).toBeLessThan(1500);
      const log = lines(logPath);
      expect(log.some((e) => e.decision === "allow")).toBe(true); // decision logged before connecting
      expect(log.some((e) => e.decision === "upstream_error" && e.error === "connect_timeout")).toBe(true);
      expect(stalled[0]!.destroyed).toBe(true);
    } finally { srv.close(); }
  });

  it("client giving up before upstream connects tears the upstream down (no late pipe / fd leak)", async () => {
    const d = tmp(), sock = join(d, "p.sock"), logPath = join(d, "log.jsonl");
    const ups: net.Socket[] = [];
    const srv = await createEgressProxy({ socketPath: sock, logPath, allowedHosts: ["api.anthropic.com"], upstreamConnectTimeoutMs: 5000,
      connectUpstream: () => { const s = new net.Socket(); ups.push(s); return s; } });
    try {
      await expect(openTunnel(sock, "api.anthropic.com", 443, 100)).rejects.toThrow(/egress proxy timeout/);
      await wait(100);
      expect(ups[0]!.destroyed).toBe(true);
      expect(lines(logPath).some((e) => e.event === "client_closed_before_upstream")).toBe(true);
    } finally { srv.close(); }
  });

  it("keep-alive upstream: closing the tunnel closes the upstream; many sequential calls do not accumulate", async () => {
    const up = net.createServer((s) => { s.on("data", () => s.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")); s.on("error", () => {}); }); // never closes
    await new Promise<void>((r) => up.listen(0, "127.0.0.1", () => r()));
    const port = (up.address() as net.AddressInfo).port;
    const sock = join(tmp(), "p.sock");
    const srv = await createEgressProxy({ socketPath: sock, allowedHosts: ["api.anthropic.com"], connectUpstream: () => net.connect(port, "127.0.0.1") });
    try {
      for (let i = 0; i < 50; i++) {
        const t = await openTunnel(sock, "api.anthropic.com", 443, 2000);
        t.write("GET / HTTP/1.1\r\n\r\n");
        await new Promise((r) => t.once("data", r));
        t.destroy();
      }
      await wait(200);
      const n = await new Promise<number>((r) => up.getConnections((_e, c) => r(c)));
      const m = await new Promise<number>((r) => srv.getConnections((_e, c) => r(c)));
      expect(n).toBe(0); expect(m).toBe(0);
    } finally { srv.close(); up.close(); }
  });
  it("post-CONNECT stall (200 Connection Established, then upstream never completes TLS/response) -> ETIMEDOUT read timeout, NOT retryable", async () => {
    const up = net.createServer((s) => { s.on("data", () => {}); s.on("error", () => {}); }); // accepts TCP, drains ClientHello, never speaks TLS
    await new Promise<void>((r) => up.listen(0, "127.0.0.1", () => r()));
    const port = (up.address() as net.AddressInfo).port;
    const sock = join(tmp(), "p.sock");
    const srv = await createEgressProxy({ socketPath: sock, allowedHosts: ["api.anthropic.com"], connectUpstream: () => net.connect(port, "127.0.0.1") });
    try {
      const http = proxiedHttpClient(sock, { timeoutMs: 2000, readTimeoutMs: 120 });
      const t0 = Date.now();
      const err = await http("https://api.anthropic.com/v1/messages", { method: "POST", headers: {}, body: "{}" }).catch((e: unknown) => e);
      expect(Date.now() - t0).toBeLessThan(1500);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe("egress proxy read timeout after 120ms for api.anthropic.com:443");
      expect((err as NodeJS.ErrnoException).code).toBe("ETIMEDOUT");
      expect(err).not.toBeInstanceOf(EgressConnectError);
      expect((err as Error).name).not.toBe("EgressConnectError");
      expect(isRetryableConnectError(err)).toBe(false);
      await wait(100);
      const n = await new Promise<number>((r) => up.getConnections((_e, c) => r(c)));
      expect(n).toBe(0);
    } finally { srv.close(); up.close(); }
  });
  it("mid-body stall after 200 headers triggers ETIMEDOUT read timeout; normal 200 response clears the read timer ([10/24 L-1])", async () => {
    const d = tmp();
    const keyPath = join(d, "key.pem"), certPath = join(d, "cert.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=api.anthropic.com", "-addext", "subjectAltName=DNS:api.anthropic.com"], { stdio: "ignore" });
    const key = readFileSync(keyPath), cert = readFileSync(certPath);
    let mode: "stall-body" | "ok" = "stall-body";
    const up = tls.createServer({ key, cert }, (s) => {
      s.once("data", () => {
        if (mode === "stall-body") {
          // Send 200 headers claiming 100 bytes, but only send 5 bytes and stall
          s.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{\"a\":");
        } else {
          const body = "{\"ok\":true}";
          s.write(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
        }
      });
      s.on("error", () => {});
    });
    await new Promise<void>((r) => up.listen(0, "127.0.0.1", () => r()));
    const port = (up.address() as net.AddressInfo).port;
    const sock = join(d, "p.sock");
    const srv = await createEgressProxy({ socketPath: sock, allowedHosts: ["api.anthropic.com"], connectUpstream: () => net.connect(port, "127.0.0.1") });
    try {
      const http = proxiedHttpClient(sock, { ca: cert, timeoutMs: 2000, readTimeoutMs: 120 });
      // (1) mid-body stall -> ETIMEDOUT
      const err = await http("https://api.anthropic.com/v1/messages", { method: "POST", headers: {}, body: "{}" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as NodeJS.ErrnoException).code).toBe("ETIMEDOUT");
      expect(isRetryableConnectError(err)).toBe(false);
      // (2) normal 200 completion -> clearTimeout called and response resolves cleanly
      mode = "ok";
      const clearSpy = vi.spyOn(globalThis, "clearTimeout");
      try {
        const res = await http("https://api.anthropic.com/v1/messages", { method: "POST", headers: {}, body: "{}" });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true });
        expect(clearSpy).toHaveBeenCalled();
      } finally {
        clearSpy.mockRestore();
      }
    } finally { srv.close(); up.close(); }
  });
});
