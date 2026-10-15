// Runs inside the sandbox (see egress-check.sh). CONNECT only; never sends an HTTP request.
import net from "node:net";
const SOCK = process.env.APQA_EGRESS_SOCKET;
const direct = (host) => new Promise((res) => { const s = net.connect({ host, port: 443, timeout: 4000 }); s.on("connect", () => { s.destroy(); res("connected"); }); s.on("error", (e) => res(e.code)); s.on("timeout", () => { s.destroy(); res("timeout"); }); });
const viaProxy = (host, port = 443) => new Promise((res) => { const s = net.connect(SOCK); let b = ""; s.on("connect", () => s.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`)); s.on("data", (d) => { b += d; if (b.includes("\r\n")) { s.destroy(); res(b.split("\r\n")[0]); } }); s.on("error", (e) => res(e.code)); setTimeout(() => { s.destroy(); res("timeout"); }, 15000); });
console.log(JSON.stringify({
  sandbox: process.env.APQA_SANDBOX === "1",
  direct_example_com: await direct("example.com"), direct_anthropic: await direct("api.anthropic.com"), direct_ip_1_1_1_1: await direct("1.1.1.1"),
  proxy_example_com: await viaProxy("example.com"), proxy_anthropic_port80: await viaProxy("api.anthropic.com", 80), proxy_anthropic: await viaProxy("api.anthropic.com"),
}));
