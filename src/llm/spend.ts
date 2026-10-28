import { closeSync, constants as FS, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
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
  /** settled line of a billed call whose response had no usable usage: costUsd is the reservation's worst case and the token
   * fields are its basis (estimated input, max_tokens), not billed counts. Optional; older readers ignore it. */
  usageMissing?: true;
}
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
  if ("usageMissing" in o && (o.usageMissing !== true || o.status !== "settled")) throw bad(`usageMissing ${JSON.stringify(o.usageMissing)} is only allowed as true on a settled line`);
  // costUsd / costTwd consistency (Shelton r3 I2): costTwd ≈ costUsd × fx; without fx the implied rate must be FX_MIN–FX_MAX
  if (typeof o.costUsd === "number") {
    const usd = o.costUsd, twd = o.costTwd as number;
    if (usd > 0 && !(twd > 0)) throw bad(`costTwd ${twd} inconsistent with costUsd ${usd}`);
    if (usd === 0 && twd !== 0) throw bad(`costTwd ${twd} inconsistent with costUsd 0`);
    if (usd > 0 && typeof o.fx === "number" && Math.abs(twd - usd * o.fx) > 1e-6 * Math.max(1, twd)) throw bad(`costTwd ${twd} != costUsd ${usd} × fx ${o.fx}`);
    if (usd > 0 && o.fx === undefined && !(twd / usd >= FX_MIN && twd / usd <= FX_MAX)) throw bad(`costTwd/costUsd = ${(twd / usd).toFixed(4)} is not within ${FX_MIN}–${FX_MAX}`);
  }
  return o as unknown as SpendEntry;
}
/** a corrupt line, with its byte range (so the error can say exactly what to remove and whether that needs ledger-rehash) */
export class LedgerLineError extends LedgerCorruptError {
  override name = "LedgerLineError";
  constructor(readonly ledgerPath: string, readonly line: number, readonly why: string, readonly start: number, readonly end: number, readonly tornTail: boolean) {
    super(LedgerLineError.text(ledgerPath, line, why, start, tornTail, ""));
  }
  static text(path: string, line: number, why: string, start: number, torn: boolean, hint: string): string {
    return torn
      ? `refusing: spend ledger ${path} line ${line} is corrupt (${why}; incomplete last line with no trailing newline, probably a crash mid-write); remove just that line with \`truncate -s ${start} ${path}\`, nothing was run.${hint}`
      : `refusing: spend ledger ${path} line ${line} is corrupt (${why}); fix or move the bad line, nothing was run.${hint}`;
  }
  /** same error, with the integrity-record hint (whether removing the line needs `ledger-rehash`) */
  withHint(hint: string): LedgerLineError { const e = new LedgerLineError(this.ledgerPath, this.line, this.why, this.start, this.end, this.tornTail); e.message = LedgerLineError.text(this.ledgerPath, this.line, this.why, this.start, this.tornTail, hint); return e; }
}
interface LedgerLine { no: number; start: number; end: number; complete: boolean; text: string }
/** split on "\n" at the BYTE level (offsets stay exact for multi-byte text); `end` includes the newline */
function ledgerLines(bytes: Buffer): LedgerLine[] {
  const out: LedgerLine[] = [];
  for (let start = 0, no = 1; start < bytes.length; no++) {
    const nl = bytes.indexOf(0x0a, start), complete = nl >= 0, end = complete ? nl + 1 : bytes.length;
    out.push({ no, start, end, complete, text: bytes.subarray(start, complete ? nl : end).toString("utf8") });
    start = end;
  }
  return out;
}
/**
 * Cross-line rules for reservations (Shelton Low-1, review of ledger-integrity-reinit, 2026-10-19). Before: the LAST settled
 * line for a reservation won, so appending a `costUsd: 0` settled line lowered the 90-day total, or zeroed a reservation
 * that was never settled. Now a reservation has at most one settled line, after its pending line:
 * a duplicate settled line, a settled line with no earlier pending line, or one without a reservationId is corruption.
 */
class ReservationCheck {
  private pending = new Set<string>();
  private settledAt = new Map<string, number>();
  /** returns the reason the entry breaks the rules, or undefined */
  add(e: SpendEntry, no: number): string | undefined {
    if (e.status === "pending" && e.id) this.pending.add(e.id);
    if (e.status !== "settled") return undefined;
    const id = e.reservationId;
    if (typeof id !== "string" || !id) return "settled line without a reservationId";
    const first = this.settledAt.get(id);
    if (first !== undefined) return `second settled line for reservation ${id} (the first is line ${first}; only one settlement per reservation is allowed)`;
    if (!this.pending.has(id)) return `settled line for reservation ${id} has no earlier pending line`;
    this.settledAt.set(id, no);
    return undefined;
  }
}
/** validate every line and the reservation rules; throws LedgerLineError at the first bad line */
export function scanLedger(bytes: Buffer, path: string): SpendEntry[] {
  const check = new ReservationCheck(), out: SpendEntry[] = [];
  for (const l of ledgerLines(bytes)) {
    if (l.text.trim() === "") continue;
    let e: SpendEntry;
    try { e = validateEntry(l.text, l.no, path); } catch (err) {
      const why = /is corrupt \((.*)\); fix or move/.exec((err as Error).message)?.[1] ?? (err as Error).message;
      throw new LedgerLineError(path, l.no, why, l.start, l.end, !l.complete);
    }
    const bad = check.add(e, l.no);
    if (bad) throw new LedgerLineError(path, l.no, bad, l.start, l.end, false);
    out.push(e);
  }
  return out;
}
/**
 * Shelton Low-2: how far the integrity record may be extended. Starting at `from` (the recorded size), only whole appended
 * lines that end in "\n" and pass every rule (each line + the reservation rules over the whole ledger) are folded in; the
 * fold stops before the first incomplete or bad line, so removing that tail later never trips "shorter than record".
 */
export function foldableEnd(bytes: Buffer, from: number, path: string): number {
  const check = new ReservationCheck();
  let cut = from;
  for (const l of ledgerLines(bytes)) {
    const appended = l.start >= from;
    if (appended && !l.complete) break;
    if (l.text.trim() !== "") {
      let ok: boolean;
      try { ok = check.add(validateEntry(l.text, l.no, path), l.no) === undefined; } catch { ok = false; }
      if (!ok) return appended ? cut : from; // a bad recorded line: fold nothing more (entries() refuses anyway)
    }
    if (appended) cut = l.end;
  }
  return cut;
}
/** validate a whole ledger text (every line + reservation rules); returns the number of entries */
export function validateLedgerText(text: string, path: string): number {
  return scanLedger(Buffer.from(text, "utf8"), path).length;
}
export class LedgerMissingError extends Error { override name = "LedgerMissingError"; }
function readAllBytes(fd: number): Buffer {
  const size = fstatSync(fd).size, buf = Buffer.alloc(size);
  let off = 0;
  while (off < size) { const n = readSync(fd, buf, off, size - off, off); if (n <= 0) break; off += n; }
  return buf.subarray(0, off);
}
const readAll = (fd: number): string => readAllBytes(fd).toString("utf8");

/**
 * Content integrity record (Shelton r5 T1, 2026-10-19). The identity pin (S2) only sees a swapped file or a shrink; an
 * in-place rewrite that keeps the length (e.g. a cost changed digit for digit) was invisible. The sidecar
 * `<ledger>.integrity.json` (next to the ledger, 0600) holds the size and sha256 of the ledger's bytes [0, size) as last
 * written by this code under the ledger lock. Every locked paid-mode open re-hashes that prefix and refuses on mismatch or
 * shrink. Bytes AFTER the recorded size are accepted as appends made without updating the record (older code in another
 * worktree, or a crash between the append and the record update) and are folded into the record under the lock.
 * Not a signature: anyone who can write the ledger can rewrite the sidecar too (r2 I1); it catches edits, not attackers.
 */
export interface IntegrityRecord { v: 1; size: number; sha256: string; updatedAt: string; history?: { at: string; event: "recorded" | "rehash"; previousSha256?: string; previousSize?: number; size: number }[] }
export class LedgerIntegrityError extends LedgerCorruptError { override name = "LedgerIntegrityError"; }
export const integrityPath = (ledgerPath: string) => `${ledgerPath}.integrity.json`;
export const REHASH_FLAG = "--accept-ledger-edit";
export const sha256Hex = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const rehashHint = (path: string) => `If the change was deliberate (e.g. you fixed a corrupt line by hand), check it, then run \`agent-pay-qa ledger-rehash ${REHASH_FLAG}\` to record the current content (see docs/llm-cost.md, "Content integrity")`;
/** read the sidecar: undefined if absent; a symlink / non-regular / malformed record fails closed */
export function readIntegrityRecord(ledgerPath: string): IntegrityRecord | undefined {
  const p = integrityPath(ledgerPath);
  let fd: number;
  try { fd = openSync(p, FS.O_RDONLY | FS.O_NOFOLLOW); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw new LedgerIntegrityError(`refusing: integrity record ${p} ${code === "ELOOP" ? "is a symlink (not allowed)" : `cannot be opened (${code ?? "error"})`}; nothing was run`);
  }
  let text: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new LedgerIntegrityError(`refusing: integrity record ${p} is not a regular file; nothing was run`);
    text = readAll(fd);
  } finally { closeSync(fd); }
  let r: Partial<IntegrityRecord>;
  try { r = JSON.parse(text) as Partial<IntegrityRecord>; } catch { r = {}; }
  if (r.v !== 1 || !Number.isSafeInteger(r.size) || (r.size as number) < 0 || typeof r.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(r.sha256)) throw new LedgerIntegrityError(`refusing: integrity record ${p} is malformed; nothing was run. ${rehashHint(ledgerPath)}`);
  return r as IntegrityRecord;
}
/** atomic replace: temp file in the same directory (O_EXCL, O_NOFOLLOW, 0600), fsync, rename over the record */
export function writeIntegrityRecord(ledgerPath: string, rec: IntegrityRecord): void {
  const p = integrityPath(ledgerPath), tmp = join(dirname(p), `.${basename(p)}.tmp-${process.pid}-${randomUUID()}`);
  const fd = openSync(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
  try { writeSync(fd, JSON.stringify(rec, null, 2) + "\n"); fsyncSync(fd); } catch (e) { closeSync(fd); try { unlinkSync(tmp); } catch { /* gone */ } throw e; }
  closeSync(fd);
  try { renameSync(tmp, p); } catch (e) { try { unlinkSync(tmp); } catch { /* gone */ } throw e; }
}
/** check `bytes` against a record; throws LedgerIntegrityError on a rewrite or shrink */
export function checkIntegrity(ledgerPath: string, bytes: Buffer, rec: IntegrityRecord): void {
  const p = integrityPath(ledgerPath);
  if (bytes.length < rec.size) throw new LedgerIntegrityError(`refusing: spend ledger ${ledgerPath} is shorter (${bytes.length} bytes) than its integrity record ${p} (${rec.size} bytes, recorded ${rec.updatedAt}): recorded spend was removed; nothing was run. ${rehashHint(ledgerPath)}`);
  const now = sha256Hex(bytes.subarray(0, rec.size));
  if (now !== rec.sha256) throw new LedgerIntegrityError(`refusing: spend ledger ${ledgerPath} was modified in place: its first ${rec.size} bytes no longer match the integrity record ${p} (recorded ${rec.updatedAt}: sha256 ${rec.sha256.slice(0, 16)}…, now ${now.slice(0, 16)}…). Recorded spend may have been changed or removed; nothing was run. ${rehashHint(ledgerPath)}`);
}
export class SpendLedger {
  readonly lockPath: string;
  /**
   * Paid-run mode (Shelton r3 R3): the ledger must already exist and is never created (no O_CREAT, no mkdir); every open is
   * O_NOFOLLOW + fstat(regular file); inside the lock all reads and the write go through ONE fd whose inode matches the path.
   */
  mustExist = false;
  private fd: number | undefined;
  /** S2: (dev, ino) of the ledger and of every directory from the pin root down, recorded at the first open */
  private pinned: { file: [number, number]; birth: number; minSize: number; dirs: [string, number, number][] } | undefined;
  /**
   * T1 content integrity (paid mode only, set by enableIntegrity()). `requireRecord`: the init marker says a record has been
   * kept, so a missing sidecar is refused (it may have been deleted to hide an edit) instead of being re-recorded.
   */
  private integrity: { requireRecord: boolean } | undefined;
  /** what the last locked open found: "recorded" (first record written, migration) or "appended" (unrecorded appends folded in) */
  lastIntegrityEvent: "ok" | "recorded" | "appended" | undefined;

  /**
   * Turn on the content check for every later locked open, and run it once now (under the lock). A ledger without a record
   * (created before this check existed) gets one on this first locked open, unless `requireRecord` (see above).
   */
  enableIntegrity(o: { requireRecord: boolean }): void {
    this.integrity = { requireRecord: o.requireRecord };
    this.withLock(() => undefined);
  }
  get integrityRecordPath(): string { return integrityPath(this.path); }

  /** paid mode: record the identity of the ledger and its directory chain now; every later open must match (Shelton r4 S2) */
  pin(root: string): void {
    this.mustExist = true;
    const fd = this.open(FS.O_RDONLY);
    try {
      const st = fstatSync(fd);
      const dirs: [string, number, number][] = [];
      for (let d = dirname(this.path); ; d = dirname(d)) {
        const ds = lstatSync(d);
        dirs.push([d, ds.dev, ds.ino]);
        if (d === root || dirname(d) === d) break;
      }
      this.pinned = { file: [st.dev, st.ino], birth: st.birthtimeMs, minSize: st.size, dirs };
    } finally { closeSync(fd); }
  }
  private verifyPinned(fd: number): void {
    if (!this.pinned) return;
    const st = fstatSync(fd);
    // inode numbers can be reused by a fresh file: also compare birth time and require append-only growth
    if (st.dev !== this.pinned.file[0] || st.ino !== this.pinned.file[1] || st.birthtimeMs !== this.pinned.birth || st.size < this.pinned.minSize) throw new LedgerCorruptError(`refusing: spend ledger ${this.path} was replaced since the run started (inode changed); nothing written`);
    if (st.mode & 0o077) throw new LedgerCorruptError(`refusing: spend ledger ${this.path} has mode ${(st.mode & 0o777).toString(8)} (must be 0600)`);
    for (const [d, dev, ino] of this.pinned.dirs) {
      let ds;
      try { ds = lstatSync(d); } catch { throw new LedgerMissingError(`refusing: spend ledger directory ${d} disappeared mid-run; nothing written`); }
      if (ds.isSymbolicLink() || ds.dev !== dev || ds.ino !== ino) throw new LedgerCorruptError(`refusing: spend ledger directory ${d} was replaced since the run started; nothing written`);
    }
  }
  /** testDelayMs widens the check→write window (tests only) to prove the lock is what prevents over-reservation */
  /** path is required (Shelton Low-2): no default, so nothing silently uses a cwd-relative ledger */
  constructor(public readonly path: string, private now: () => Date = () => new Date(), private lockTimeoutMs = 10_000, private testDelayMs = 0) {
    this.lockPath = `${path}.lock`;
  }

  /** Exclusive cross-process lock (O_EXCL lock file holding the owner pid; stale if the owner died or >60s old). */
  withLock<T>(fn: () => T): T {
    if (!this.mustExist) mkdirSync(dirname(this.path), { recursive: true });
    else if (!existsSync(dirname(this.path))) throw new LedgerMissingError(`refusing: spend ledger directory ${dirname(this.path)} is missing; nothing written`);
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
    try {
      if (this.fd !== undefined) return fn(); // re-entrant
      this.fd = this.open(FS.O_RDWR | FS.O_APPEND | (this.mustExist ? 0 : FS.O_CREAT));
      try {
        // the path must still name the inode we hold (no swap between open and use)
        const a = fstatSync(this.fd), b = lstatSync(this.path);
        if (a.ino !== b.ino || a.dev !== b.dev) throw new LedgerCorruptError(`refusing: spend ledger ${this.path} changed while opening; nothing written`);
        const rec = this.integrity ? this.verifyIntegrity(this.fd) : undefined;
        const out = fn();
        if (this.integrity) this.recordIntegrity(this.fd, rec);
        return out;
      } finally { closeSync(this.fd); this.fd = undefined; }
    } finally { try { unlinkSync(this.lockPath); } catch { /* already gone */ } }
  }

  /** under the lock: compare the ledger bytes with the sidecar (T1); returns the record (undefined: none yet, migration) */
  private verifyIntegrity(fd: number): IntegrityRecord | undefined {
    const rec = readIntegrityRecord(this.path);
    if (!rec) {
      if (this.integrity?.requireRecord) throw new LedgerIntegrityError(`refusing: integrity record ${this.integrityRecordPath} for spend ledger ${this.path} is missing, but the init marker says one has been kept for this ledger. It may have been deleted to hide an edit; nothing was run. ${rehashHint(this.path)}`);
      return undefined;
    }
    checkIntegrity(this.path, readAllBytes(fd), rec);
    return rec;
  }
  /** under the lock, after fn(): record the current bytes if they differ from the record (appends) or there is none yet */
  private recordIntegrity(fd: number, rec: IntegrityRecord | undefined): void {
    const bytes = readAllBytes(fd);
    if (rec && rec.size === bytes.length) { this.lastIntegrityEvent = "ok"; return; } // prefix verified + same size = identical
    // Low-2: fold only complete, valid appended lines; an incomplete / bad tail stays outside the record
    const cut = foldableEnd(bytes, rec?.size ?? 0, this.path);
    if (rec && cut === rec.size) { this.lastIntegrityEvent = "ok"; return; }
    const at = this.now().toISOString(), kept = bytes.subarray(0, cut);
    const history = [...(rec?.history ?? []), ...(rec ? [] : [{ at, event: "recorded" as const, size: cut }])].slice(-20);
    writeIntegrityRecord(this.path, { v: 1, size: cut, sha256: sha256Hex(kept), updatedAt: at, history });
    this.lastIntegrityEvent = rec ? "appended" : "recorded";
  }
  /**
   * `ledger-rehash --accept-ledger-edit`: deliberately accept the CURRENT content (after a hand edit) as the new baseline.
   * Under the lock; every line must validate; the old record (if any) is kept in the history.
   */
  rehash(): { previous: IntegrityRecord | undefined; size: number; sha256: string; lines: number } {
    return this.withLock(() => {
      const bytes = readAllBytes(this.fd!);
      const lines = validateLedgerText(bytes.toString("utf8"), this.path);
      let previous: IntegrityRecord | undefined;
      try { previous = readIntegrityRecord(this.path); } catch { previous = undefined; } // a malformed record is replaced
      const at = this.now().toISOString(), sha = sha256Hex(bytes);
      const history = [...(previous?.history ?? []), { at, event: "rehash" as const, ...(previous ? { previousSha256: previous.sha256, previousSize: previous.size } : {}), size: bytes.length }].slice(-20);
      writeIntegrityRecord(this.path, { v: 1, size: bytes.length, sha256: sha, updatedAt: at, history });
      return { previous, size: bytes.length, sha256: sha, lines };
    });
  }

  /** O_NOFOLLOW open + fstat regular-file check; ENOENT → LedgerMissingError (mustExist) */
  private open(flags: number): number {
    let fd: number;
    try { fd = openSync(this.path, flags | FS.O_NOFOLLOW, 0o600); } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") throw new LedgerMissingError(`refusing: spend ledger ${this.path} is missing${this.mustExist ? " (it is never re-created mid-run)" : ""}; nothing written`);
      if (code === "ELOOP" || code === "EMLINK") throw new LedgerCorruptError(`refusing: spend ledger ${this.path} is a symlink (not allowed)`);
      if (code === "EISDIR") throw new LedgerCorruptError(`refusing: spend ledger ${this.path} is a directory, not a file`);
      throw new LedgerCorruptError(`refusing: spend ledger ${this.path} cannot be opened (${code ?? "error"})`);
    }
    const st = fstatSync(fd);
    if (!st.isFile()) { closeSync(fd); throw new LedgerCorruptError(`refusing: spend ledger ${this.path} ${st.isDirectory() ? "is a directory, not a file" : "is not a regular file"}`); }
    try { this.verifyPinned(fd); } catch (e) { closeSync(fd); throw e; }
    return fd;
  }
  private readBytes(): Buffer {
    if (this.fd !== undefined) return readAllBytes(this.fd);
    let fd: number;
    try { fd = this.open(FS.O_RDONLY); } catch (e) { if (e instanceof LedgerMissingError && !this.mustExist) return Buffer.alloc(0); throw e; }
    try { return readAllBytes(fd); } finally { closeSync(fd); }
  }

  /** stale-lock removals are logged to <ledger>.lock.log and stderr (Shelton verify #1) */
  get lockLogPath(): string { return `${this.path}.lock.log`; }
  private logLockEvent(e: Record<string, unknown>): void {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...e });
    try { // r4 I2: never follow a symlink, only append to a regular file
      const fd = openSync(this.lockLogPath, FS.O_WRONLY | FS.O_APPEND | FS.O_CREAT | FS.O_NOFOLLOW, 0o600);
      try { if (fstatSync(fd).isFile()) writeSync(fd, line + "\n"); } finally { closeSync(fd); }
    } catch { /* best effort */ }
    process.stderr.write(`spend-ledger: ${line}\n`);
  }

  /** LLM spend (US$) reserved/settled under one round id — cross-process round cap */
  roundUsd(roundId: string): number {
    return this.effective().filter((e) => e.kind === "llm" && e.roundId === roundId).reduce((s, e) => s + (e.costUsd ?? 0), 0);
  }

  entries(): SpendEntry[] {
    // every line is validated (Shelton v2 M2/L1/I5) plus the reservation rules (Low-1); symlink / directory / non-regular
    // ledgers fail closed (O_NOFOLLOW + fstat)
    try { return scanLedger(this.readBytes(), this.path); } catch (e) {
      if (!(e instanceof LedgerLineError)) throw e;
      let rec: IntegrityRecord | undefined;
      try { rec = readIntegrityRecord(this.path); } catch { rec = undefined; }
      if (!rec) throw e;
      throw e.withHint(e.start >= rec.size
        ? ` The line was appended after the last integrity record (byte ${rec.size}), so removing it needs no ledger-rehash.`
        : ` The line is inside the content recorded at ${rec.updatedAt}: after fixing it, run \`agent-pay-qa ledger-rehash ${REHASH_FLAG}\`.`);
    }
  }

  /** Effective charges: settled reservations at actual cost, open reservations at worst case, legacy entries as-is. */
  effective(): SpendEntry[] {
    const all = this.entries();
    const settled = new Map<string, SpendEntry>();
    for (const e of all) if (e.status === "settled" && e.reservationId && !settled.has(e.reservationId)) settled.set(e.reservationId, e); // first settlement only (Low-1)
    // unreachable backstop: entries() (scanLedger) already refuses a second settled line, so "last settlement wins" can't occur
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
  settle(id: string, a: { costUsd: number; fx: number; inputTokens: number; outputTokens: number; model?: string; scenarioId?: string; keyFp?: string; roundId?: string; usageMissing?: true }): void {
    this.withLock(() => this.write({ ...(a.roundId ? { roundId: a.roundId } : {}), kind: "llm", status: "settled", reservationId: id, costUsd: a.costUsd, costTwd: a.costUsd * a.fx, fx: a.fx, inputTokens: a.inputTokens, outputTokens: a.outputTokens, ...(a.usageMissing ? { usageMissing: true as const } : {}), ...(a.model ? { model: a.model } : {}), ...(a.scenarioId ? { scenarioId: a.scenarioId } : {}), ...(a.keyFp ? { keyFp: a.keyFp } : {}) }));
  }

  append(e: Omit<SpendEntry, "ts">): void { this.withLock(() => this.write(e)); }

  /** only inside withLock: appends through the locked fd; separates from a last line lacking "\n" (byte-exact imports) */
  private write(e: Omit<SpendEntry, "ts">): void {
    if (this.fd === undefined) throw new Error("internal: SpendLedger.write outside the lock");
    const size = fstatSync(this.fd).size;
    let sep = "";
    if (size > 0) { const b = Buffer.alloc(1); readSync(this.fd, b, 0, 1, size - 1); if (b[0] !== 0x0a) sep = "\n"; }
    writeSync(this.fd, sep + JSON.stringify(redactDeep({ ts: this.now().toISOString(), ...e })) + "\n");
    if (this.pinned) this.pinned.minSize = fstatSync(this.fd).size;
  }

}
