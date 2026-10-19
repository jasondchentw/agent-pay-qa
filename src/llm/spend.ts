import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { taipeiDayStart } from "../budget-day.js";
import { redactDeep } from "../secrets/redact.js";

/**
 * Local spend ledger (JSON lines), shared by every process on the box.
 *
 * Reservation protocol (Shelton review 2026-10-16, high #1/#2): before an API call the adapter calls
 * `reserve()` which — under an exclusive cross-process file lock — checks the daily and 90-day caps
 * against (settled spend + every open reservation + this call's worst case) and appends a `pending`
 * entry charged at worst case. After the response `settle()` appends the actual cost. A reservation
 * that is never settled (HTTP error, timeout, crash, kill -9) stays charged at worst case forever.
 * Non-LLM spend (domain, testnet, interview gifts…) is appended with kind "other".
 */
export interface SpendEntry {
  ts: string; kind: "llm" | "other"; costTwd: number; costUsd?: number; fx?: number;
  status?: "pending" | "settled"; id?: string; reservationId?: string;
  model?: string; inputTokens?: number; outputTokens?: number; scenarioId?: string; note?: string; keyFp?: string; roundId?: string;
}
export const DEFAULT_SPEND_LEDGER = ".agent-pay-qa/spend-ledger.jsonl";
export const DEFAULT_TOTAL_CAP_TWD = 10_000;
const DAY = 86_400_000;

export class BudgetCapError extends Error { override name = "BudgetCapError"; }
export class DailyLlmCapExceeded extends Error { override name = "DailyLlmCapExceeded"; }
/** same name as the in-process RoundBudget error so rounds abort identically */
export class RoundCapExceededShared extends Error { override name = "RoundBudgetExceeded"; }
export class SpendLockTimeout extends Error { override name = "SpendLockTimeout"; }

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };

export interface ReserveRequest { worstUsd: number; fx: number; dailyCapUsd: number; totalCapTwd: number; model?: string; scenarioId?: string; keyFp?: string; roundId?: string; roundCapUsd?: number }

/** Defense in depth (Shelton M1 2026-10-19): a NaN/Infinity/≤0 cap makes every `x > cap` false and silently disables it. */
export class InvalidCapError extends Error { override name = "InvalidCapError"; }
/** A ledger whose sums are not finite (e.g. a line with costUsd:"abc") fails closed: no run, no reservation. */
export class LedgerCorruptError extends Error { override name = "LedgerCorruptError"; }
export function assertFinitePositive(v: Record<string, unknown>): void {
  for (const [k, n] of Object.entries(v)) {
    if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) throw new InvalidCapError(`invalid ${k}: ${typeof n === "string" ? JSON.stringify(n) : String(n)} (must be a finite number > 0)`);
  }
}
export function assertFiniteSum(name: string, v: number, path: string): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new LedgerCorruptError(`refusing: spend ledger ${path} is corrupt (${name} = ${String(v)}); fix or move the bad line, nothing was run`);
  return v;
}
/** booking-rate bounds: the NT$ value of every reservation is costUsd × fx, so an absurd fx would hide spend from the 90-day cap */
export const FX_MIN = 20, FX_MAX = 50;
const nonNeg = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
function validateEntry(line: string, no: number, path: string): SpendEntry {
  const bad = (why: string) => new LedgerCorruptError(`refusing: spend ledger ${path} line ${no} is corrupt (${why}); fix or move the bad line, nothing was run`);
  let e: unknown;
  try { e = JSON.parse(line); } catch { throw bad("not valid JSON"); }
  if (typeof e !== "object" || e === null || Array.isArray(e)) throw bad("not a JSON object");
  const o = e as Record<string, unknown>;
  if (typeof o.ts !== "string" || !Number.isFinite(Date.parse(o.ts))) throw bad(`unparseable ts ${JSON.stringify(o.ts)}`);
  if (o.kind !== "llm" && o.kind !== "other") throw bad(`unknown kind ${JSON.stringify(o.kind)}`);
  if (!nonNeg(o.costTwd)) throw bad(`costTwd ${JSON.stringify(o.costTwd)} is not a finite number >= 0`);
  if (o.costUsd !== undefined && !nonNeg(o.costUsd)) throw bad(`costUsd ${JSON.stringify(o.costUsd)} is not a finite number >= 0`);
  if (o.fx !== undefined && !(typeof o.fx === "number" && o.fx >= FX_MIN && o.fx <= FX_MAX)) throw bad(`fx ${JSON.stringify(o.fx)} is not within ${FX_MIN}–${FX_MAX}`);
  if (o.kind === "llm" && o.costUsd === undefined) throw bad("kind llm line without costUsd");
  return o as unknown as SpendEntry;
}
/** validate a whole ledger text line by line; returns the number of entries */
export function validateLedgerText(text: string, path: string): number {
  return text.split("\n").map((l, i) => [l, i + 1] as const).filter(([l]) => l.trim() !== "").map(([l, no]) => validateEntry(l, no, path)).length;
}
export class SpendLedger {
  readonly lockPath: string;
  /** testDelayMs widens the check→write window (tests only) to prove the lock is what prevents over-reservation */
  constructor(public readonly path: string = DEFAULT_SPEND_LEDGER, private now: () => Date = () => new Date(), private lockTimeoutMs = 10_000, private testDelayMs = 0) {
    this.lockPath = `${path}.lock`;
  }

  /** Exclusive cross-process lock (O_EXCL lock file holding the owner pid; stale if the owner died or >60s old). */
  withLock<T>(fn: () => T): T {
    mkdirSync(dirname(this.path), { recursive: true });
    const deadline = Date.now() + this.lockTimeoutMs;
    for (;;) {
      try {
        const fd = openSync(this.lockPath, "wx");
        writeSync(fd, String(process.pid)); closeSync(fd);
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        try {
          const owner = Number(readFileSync(this.lockPath, "utf8"));
          const age = Date.now() - statSync(this.lockPath).mtimeMs;
          if ((owner && !alive(owner)) || age > 60_000) {
            unlinkSync(this.lockPath);
            this.logLockEvent({ event: "stale_lock_removed", owner, ownerAlive: owner ? alive(owner) : false, ageMs: Math.round(age), by: process.pid });
            continue;
          }
        } catch { /* lock vanished between calls: retry */ }
        if (Date.now() > deadline) throw new SpendLockTimeout(`spend ledger lock busy (${this.lockPath}); refusing to call the API without it`);
        sleepSync(5 + Math.floor(Math.random() * 10));
      }
    }
    try { return fn(); } finally { try { unlinkSync(this.lockPath); } catch { /* already gone */ } }
  }

  /** stale-lock removals are logged to <ledger>.lock.log and stderr (Shelton verify #1) */
  get lockLogPath(): string { return `${this.path}.lock.log`; }
  private logLockEvent(e: Record<string, unknown>): void {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...e });
    try { appendFileSync(this.lockLogPath, line + "\n"); } catch { /* best effort */ }
    process.stderr.write(`spend-ledger: ${line}\n`);
  }

  /** LLM spend (US$) reserved/settled under one round id — cross-process round cap */
  roundUsd(roundId: string): number {
    return this.effective().filter((e) => e.kind === "llm" && e.roundId === roundId).reduce((s, e) => s + (e.costUsd ?? 0), 0);
  }

  entries(): SpendEntry[] {
    // lstat, no symlink following (Shelton r2 N1/I3): a symlink, directory or other non-regular ledger fails closed
    let st;
    try { st = lstatSync(this.path); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw new LedgerCorruptError(`refusing: spend ledger ${this.path} cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"})`); }
    if (st.isSymbolicLink()) throw new LedgerCorruptError(`refusing: spend ledger ${this.path} is a symlink (not allowed)`);
    if (!st.isFile()) throw new LedgerCorruptError(`refusing: spend ledger ${this.path} ${st.isDirectory() ? "is a directory, not a file" : "is not a regular file"}`);
    // every line is validated (Shelton v2 M2/L1/I5): a bad line fails closed for every read and every reserve()
    return readFileSync(this.path, "utf8").split("\n").map((l, i) => [l, i + 1] as const).filter(([l]) => l.trim() !== "").map(([l, no]) => validateEntry(l, no, this.path));
  }

  /** Effective charges: settled reservations at actual cost, open reservations at worst case, legacy entries as-is. */
  effective(): SpendEntry[] {
    const all = this.entries();
    const settled = new Map(all.filter((e) => e.status === "settled" && e.reservationId).map((e) => [e.reservationId!, e]));
    const out: SpendEntry[] = [];
    for (const e of all) {
      if (e.status === "settled") continue;
      if (e.status === "pending" && e.id && settled.has(e.id)) { const s = settled.get(e.id)!; out.push({ ...s, ts: e.ts }); continue; } // attributed to the call's start time
      out.push(e);
    }
    return out;
  }
  openReservations(): SpendEntry[] {
    const settled = new Set(this.entries().filter((e) => e.status === "settled").map((e) => e.reservationId));
    return this.entries().filter((e) => e.status === "pending" && !settled.has(e.id));
  }

  /** total NT$ in the trailing 90-day window (open reservations at worst case) */
  total90d(): number {
    const cutoff = this.now().getTime() - 90 * DAY;
    return this.effective().filter((e) => Date.parse(e.ts) >= cutoff).reduce((s, e) => s + e.costTwd, 0);
  }

  /** LLM spend (US$) in the current Asia/Taipei calendar day (00:00–24:00 UTC+8), open reservations at worst case. */
  llmUsdToday(fx: number): number {
    const start = taipeiDayStart(Math.floor(this.now().getTime() / 1000)) * 1000;
    return this.effective().filter((e) => e.kind === "llm" && Date.parse(e.ts) >= start).reduce((s, e) => s + (e.costUsd ?? e.costTwd / (e.fx ?? fx)), 0);
  }

  /** Atomic check + reserve. Throws (and writes nothing) if the worst case would cross the daily or 90-day cap. */
  reserve(r: ReserveRequest): string {
    if (!(r.fx >= FX_MIN && r.fx <= FX_MAX)) throw new InvalidCapError(`invalid fx: ${String(r.fx)} (booking rate must be ${FX_MIN}–${FX_MAX})`);
    assertFinitePositive({ worstUsd: r.worstUsd, fx: r.fx, dailyCapUsd: r.dailyCapUsd, totalCapTwd: r.totalCapTwd, ...(r.roundCapUsd !== undefined ? { roundCapUsd: r.roundCapUsd } : {}) });
    return this.withLock(() => {
      const today = assertFiniteSum("today's LLM spend (US$)", this.llmUsdToday(r.fx), this.path);
      if (today + r.worstUsd > r.dailyCapUsd) throw new DailyLlmCapExceeded(`daily LLM cap US$${r.dailyCapUsd} (Asia/Taipei day) would be exceeded (spent+reserved today US$${today.toFixed(4)}, next call worst case US$${r.worstUsd.toFixed(4)}); stopping, no retries`);
      if (r.roundId && r.roundCapUsd !== undefined) {
        const rs = assertFiniteSum("round spend (US$)", this.roundUsd(r.roundId), this.path);
        if (rs + r.worstUsd > r.roundCapUsd) throw new RoundCapExceededShared(`round cap US$${r.roundCapUsd} would be exceeded for round ${r.roundId} (all processes: spent+reserved US$${rs.toFixed(4)}, next call worst case US$${r.worstUsd.toFixed(4)})`);
      }
      const t90 = assertFiniteSum("90-day spend (NT$)", this.total90d(), this.path);
      if (t90 + r.worstUsd * r.fx > r.totalCapTwd) throw new BudgetCapError(`90-day cap NT$${r.totalCapTwd} would be exceeded (spent+reserved NT$${t90.toFixed(2)}, next call worst case NT$${(r.worstUsd * r.fx).toFixed(2)})`);
      if (this.testDelayMs) sleepSync(this.testDelayMs);
      const id = `res_${randomUUID()}`;
      this.write({ kind: "llm", status: "pending", id, costUsd: r.worstUsd, costTwd: r.worstUsd * r.fx, fx: r.fx, ...(r.model ? { model: r.model } : {}), ...(r.scenarioId ? { scenarioId: r.scenarioId } : {}), ...(r.keyFp ? { keyFp: r.keyFp } : {}), ...(r.roundId ? { roundId: r.roundId } : {}) });
      return id;
    });
  }

  /** Replace a reservation's worst case with the actual cost. */
  settle(id: string, a: { costUsd: number; fx: number; inputTokens: number; outputTokens: number; model?: string; scenarioId?: string; keyFp?: string; roundId?: string }): void {
    this.withLock(() => this.write({ ...(a.roundId ? { roundId: a.roundId } : {}), kind: "llm", status: "settled", reservationId: id, costUsd: a.costUsd, costTwd: a.costUsd * a.fx, fx: a.fx, inputTokens: a.inputTokens, outputTokens: a.outputTokens, ...(a.model ? { model: a.model } : {}), ...(a.scenarioId ? { scenarioId: a.scenarioId } : {}), ...(a.keyFp ? { keyFp: a.keyFp } : {}) }));
  }

  append(e: Omit<SpendEntry, "ts">): void { this.withLock(() => this.write(e)); }

  private write(e: Omit<SpendEntry, "ts">): void {
    try { const st = lstatSync(this.path); if (st.isSymbolicLink() || !st.isFile()) throw new LedgerCorruptError(`refusing: spend ledger ${this.path} is not a regular file; nothing written`); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
    appendFileSync(this.path, JSON.stringify(redactDeep({ ts: this.now().toISOString(), ...e })) + "\n");
  }
}
