// worker for the cross-process reservation test: reserves `k` times, prints how many succeeded
import { SpendLedger } from "../../src/llm/spend.js";
const [path, k, worst, startAt] = process.argv.slice(2);
const l = new SpendLedger(path!, () => new Date(), 20_000, 3);
while (Date.now() < Number(startAt)) { /* start barrier: all workers race at once */ }
let ok = 0;
for (let i = 0; i < Number(k); i++) { try { l.reserve({ worstUsd: Number(worst), fx: 32, dailyCapUsd: 5, totalCapTwd: 10_000 }); ok++; } catch (e) { if ((e as Error).name !== "DailyLlmCapExceeded") throw e; } }
process.stdout.write(String(ok));
