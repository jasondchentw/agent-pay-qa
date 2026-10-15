// Entry point used by scripts/firewall-up.sh (runs on the normal network, outside the sandbox).
import { createEgressProxy, DEFAULT_SOCKET } from "./proxy.js";
const socketPath = process.env.APQA_EGRESS_SOCKET ?? DEFAULT_SOCKET;
const srv = await createEgressProxy({ socketPath, logPath: process.env.APQA_EGRESS_LOG ?? ".agent-pay-qa/egress-proxy.log" });
console.log(`egress-proxy listening on ${socketPath}`);
const stop = () => srv.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
