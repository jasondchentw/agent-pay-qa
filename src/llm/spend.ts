import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { taipeiDayStart } from "../budget-day.js";
import { redactDeep } from "../secrets/redact.js";

/**
 * Local 90-day spend ledger (JSON lines). Every API call is appended immediately (crash-safe).
 * Non-LLM spend (domain, testnet, interview gifts…) can be added with kind "other".
 */
export interface SpendEntry { ts: string; kind: "llm" | "other"; costTwd: number; costUsd?: number; model?: string; inputTokens?: number; outputTokens?: number; scenarioId?: string; note?: string }
export const DEFAULT_SPEND_LEDGER = ".agent-pay-qa/spend-ledger.jsonl";
export const DEFAULT_TOTAL_CAP_TWD = 10_000;
const DAY = 86_400_000;

export class SpendLedger {
  constructor(public readonly path: string = DEFAULT_SPEND_LEDGER, private now: () => Date = () => new Date()) {}

  entries(): SpendEntry[] {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as SpendEntry);
  }

  /** total of entries in the trailing 90-day window */
  total90d(): number {
    const cutoff = this.now().getTime() - 90 * DAY;
    return this.entries().filter((e) => Date.parse(e.ts) >= cutoff).reduce((s, e) => s + e.costTwd, 0);
  }

  /** LLM spend (US$) in the current Asia/Taipei calendar day (00:00–24:00 UTC+8). Entries without costUsd use fx. */
  llmUsdToday(fx: number): number {
    const start = taipeiDayStart(Math.floor(this.now().getTime() / 1000)) * 1000;
    return this.entries().filter((e) => e.kind === "llm" && Date.parse(e.ts) >= start).reduce((s, e) => s + (e.costUsd ?? e.costTwd / fx), 0);
  }

  append(e: Omit<SpendEntry, "ts">): void {
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, JSON.stringify(redactDeep({ ts: this.now().toISOString(), ...e })) + "\n");
  }
}
