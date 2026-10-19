import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __testHooks, main } from "../src/cli.js";
import { initLedger, LEGACY_REL, userLedgerPath } from "../src/llm/ledger-location.js";
import { integrityPath, LedgerCorruptError, readIntegrityRecord, sha256Hex, SpendLedger, validateLedgerText } from "../src/llm/spend.js";

/**
 * Shelton review of ledger-integrity-reinit (2026-10-19).
 * Low-1: only the FIRST settled line of a reservation counts; a second settled line, a settled line without an earlier
 *   pending line, or one without a reservationId is ledger corruption (paid runs refuse; dry-run reports it read-only).
 * Low-2: the integrity record only folds in appended lines that end in "\n" and pass every rule, so a torn tail from a
 *   crash mid-write can be removed as the error says (truncate) without `ledger-rehash`.
 * Throwaway homes under TMPDIR only; the real files are fingerprinted by test/global-ledger-guard.ts.
 */
const KEY = ["sk", "ant", "test"].join("-");
const env = () => ({ ANTHROPIC_API_KEY: KEY, APQA_GUARD_STATE: join(mkdtempSync(join(tmpdir(), "apq-g-")), "missing.json") });
const PAID_ROUND = ["round", "--adapter", "anthropic:claude-haiku-5-5", "--no-count-tokens", "true", "--tc", "INJ-01-TC01"];
const tmpOut = () => ["--out", mkdtempSync(join(tmpdir(), "apq-o-")), "--trace-dir", mkdtempSync(join(tmpdir(), "apq-t-"))];
const RES = { worstUsd: 0.5, fx: 32.16, dailyCapUsd: 5, totalCapTwd: 10_000 };
const SETTLE = { costUsd: 0.1, fx: 32.16, inputTokens: 100, outputTokens: 10 };
const saved = { ...__testHooks };
afterEach(() => { Object.assign(__testHooks, saved); vi.restoreAllMocks(); });

function freshHome(legacy?: string) {
  const base = mkdtempSync(join(tmpdir(), "apq-sd-"));
  const home = join(base, "home"); mkdirSync(home, { mode: 0o700 });
  const cwd = join(base, "cwd"); mkdirSync(join(cwd, ".agent-pay-qa"), { recursive: true });
  if (legacy !== undefined) writeFileSync(join(cwd, LEGACY_REL), legacy);
  initLedger({ home, cwd, startEmpty: legacy === undefined, knownRepos: [] });
  Object.assign(__testHooks, { allowSpendLedgerOverride: false, missingLedgerIsEmpty: false, home, cwd, knownRepos: [] });
  return { home, cwd, ledger: userLedgerPath(home), sidecar: integrityPath(userLedgerPath(home)) };
}
function armed(home: string) { const l = new SpendLedger(userLedgerPath(home)); l.pin(home); l.enableIntegrity({ requireRecord: true }); return l; }
async function run(argv: string[]) {
  const out: string[] = [], errs: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("network must not be used"); });
  const sp = vi.spyOn(process.stderr, "write").mockImplementation((s) => { errs.push(String(s)); return true; });
  let code: number;
  try { code = await main(argv, env(), (s) => { out.push(s); }); } finally { sp.mockRestore(); }
  return { code, out: out.join(""), err: errs.join("") };
}
const snap = (p: string) => (existsSync(p) ? { sha: sha256Hex(readFileSync(p)), size: statSync(p).size, mtime: statSync(p).mtimeMs } : "absent");
const line = (o: Record<string, unknown>) => JSON.stringify({ ts: new Date().toISOString(), ...o }) + "\n";
const settledLine = (reservationId: string, costUsd = 0) => line({ kind: "llm", status: "settled", reservationId, costUsd, costTwd: costUsd * 32.16, fx: 32.16, inputTokens: 1, outputTokens: 1 });

describe("Low-1: one settlement per reservation", () => {
  it("legit flow: reserve/settle pairs, a crashed (never settled) reservation and an 'other' line all count correctly", () => {
    const h = freshHome();
    const l = armed(h.home);
    for (let i = 0; i < 3; i++) l.settle(l.reserve(RES), SETTLE);
    l.reserve(RES); // crash: never settled → stays at worst case
    l.append({ kind: "other", costTwd: 7 });
    expect(l.total90d()).toBeCloseTo(3 * 0.1 * 32.16 + 0.5 * 32.16 + 7, 6);
    expect(l.llmUsdToday(32.16)).toBeCloseTo(0.8, 9);
    expect(l.openReservations()).toHaveLength(1);
    expect(armed(h.home).lastIntegrityEvent).toBe("ok");
  });

  it("a second settled line (costUsd 0) for a settled reservation → corruption: reserve, total and the next run refuse; nothing written", () => {
    const h = freshHome();
    const l = armed(h.home);
    const id = l.reserve(RES); l.settle(id, SETTLE);
    appendFileSync(h.ledger, settledLine(id, 0));
    const before = [snap(h.ledger), snap(h.sidecar)];
    const msg = /spend ledger .* line 3 is corrupt \(second settled line for reservation res_[0-9a-f-]+ \(the first is line 2; only one settlement per reservation is allowed\)\); fix or move the bad line, nothing was run\. The line was appended after the last integrity record \(byte \d+\), so removing it needs no ledger-rehash\./;
    expect(() => l.reserve(RES)).toThrow(msg);
    expect(() => l.total90d()).toThrow(LedgerCorruptError);
    expect(() => armed(h.home).total90d()).toThrow(msg);
    expect([snap(h.ledger), snap(h.sidecar)]).toEqual(before); // the bad line was not folded into the record either
  });

  it("a settled line for an OPEN reservation counts only if it is the first; one with no earlier pending line, or no reservationId, is corruption", () => {
    const h = freshHome();
    const l = armed(h.home);
    l.reserve(RES);
    const before = snap(h.ledger);
    appendFileSync(h.ledger, settledLine("res_does-not-exist", 0));
    expect(() => l.total90d()).toThrow(/line 2 is corrupt \(settled line for reservation res_does-not-exist has no earlier pending line\)/);
    truncateSync(h.ledger, before === "absent" ? 0 : before.size);
    appendFileSync(h.ledger, line({ kind: "llm", status: "settled", costUsd: 0, costTwd: 0, fx: 32.16 }));
    expect(() => l.total90d()).toThrow(/line 2 is corrupt \(settled line without a reservationId\)/);
  });

  it("settled BEFORE its pending line (reordered) is corruption", () => {
    expect(() => validateLedgerText(settledLine("res_x", 0) + line({ kind: "llm", status: "pending", id: "res_x", costUsd: 0.5, costTwd: 16.08, fx: 32.16 }), "/x")).toThrow(/line 1 is corrupt \(settled line for reservation res_x has no earlier pending line\)/);
  });

  it("CLI: paid round refuses (exit 2); dry-run reports it read-only (exit 0, ledger + record unchanged); removing the line restores it without rehash", async () => {
    const h = freshHome();
    const l = armed(h.home);
    const id = l.reserve(RES); l.settle(id, SETTLE);
    const good = statSync(h.ledger).size;
    appendFileSync(h.ledger, settledLine(id, 0));
    const before = [snap(h.ledger), snap(h.sidecar)];
    let x = await run([...PAID_ROUND, ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(/second settled line for reservation/);
    x = await run([...PAID_ROUND, "--dry-run", ...tmpOut()]);
    expect(x.code, x.err).toBe(0); expect(x.out).toMatch(/A real run would be refused:.*second settled line for reservation.*needs no ledger-rehash/);
    expect([snap(h.ledger), snap(h.sidecar)]).toEqual(before);
    truncateSync(h.ledger, good); // = "remove the bad line"
    x = await run([...PAID_ROUND, ...tmpOut()]);
    expect(x.code, x.err).toBe(5); // all gates pass again (stopped at the firewall preflight), no ledger-rehash
  });

  it("init-ledger imports a legacy ledger with normal pairs, an unsettled reservation and status-less legacy lines; a legacy ledger with a duplicate settlement is refused", async () => {
    const p = (id: string) => line({ kind: "llm", status: "pending", id, costUsd: 0.5, costTwd: 16.08, fx: 32.16 });
    const legacy = line({ kind: "llm", costUsd: 0.02, costTwd: 0.6432 }) + p("res_a") + settledLine("res_a", 0.1) + p("res_b") + line({ kind: "other", costTwd: 3 });
    const h = freshHome(legacy);
    const l = armed(h.home);
    expect(l.total90d()).toBeCloseTo(0.6432 + 3.216 + 16.08 + 3, 6);
    expect(readIntegrityRecord(h.ledger)!.size).toBe(Buffer.byteLength(legacy));
    expect((await run([...PAID_ROUND, ...tmpOut()])).code).toBe(5);
    expect(() => freshHome(legacy + settledLine("res_a", 0))).toThrow(/second settled line for reservation res_a/);
  });
});

describe("Low-2: a torn tail is never folded into the integrity record", () => {
  it("crash mid-write (half a JSON line, no newline) → refused with the exact truncate; doing that restores the ledger WITHOUT ledger-rehash", async () => {
    const h = freshHome();
    const l = armed(h.home);
    l.settle(l.reserve(RES), SETTLE);
    const good = statSync(h.ledger).size;
    appendFileSync(h.ledger, line({ kind: "llm", status: "pending", id: "res_torn", costUsd: 0.5, costTwd: 16.08, fx: 32.16 }).slice(0, 40));
    const torn = new RegExp(`line 3 is corrupt \\(not valid JSON; incomplete last line with no trailing newline, probably a crash mid-write\\); remove just that line with \`truncate -s ${good} ${h.ledger.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\`, nothing was run\\. The line was appended after the last integrity record \\(byte ${good}\\), so removing it needs no ledger-rehash\\.`);
    const a = armed(h.home); // the locked open does NOT fold the torn bytes
    expect(readIntegrityRecord(h.ledger)!.size).toBe(good);
    expect(() => a.reserve(RES)).toThrow(torn);
    const x = await run([...PAID_ROUND, ...tmpOut()]);
    expect(x.code).toBe(2); expect(x.err).toMatch(torn);
    expect(readIntegrityRecord(h.ledger)!.size).toBe(good);
    truncateSync(h.ledger, good); // exactly what the message says
    expect((await run([...PAID_ROUND, ...tmpOut()])).code).toBe(5);
    expect(typeof armed(h.home).reserve(RES)).toBe("string");
  });

  it("valid appended lines before a torn tail are folded; the torn tail and anything after a bad line are not", () => {
    const h = freshHome();
    armed(h.home).reserve(RES);
    const ok1 = line({ kind: "other", costTwd: 1 }), ok2 = line({ kind: "other", costTwd: 2 });
    const start = statSync(h.ledger).size;
    appendFileSync(h.ledger, ok1 + ok2 + '{"ts":"2026-');
    armed(h.home);
    expect(readIntegrityRecord(h.ledger)!.size).toBe(start + Buffer.byteLength(ok1 + ok2));
    truncateSync(h.ledger, start + Buffer.byteLength(ok1 + ok2));
    appendFileSync(h.ledger, settledLine("res_nope", 0) + ok1); // a complete but invalid line, then a valid one
    armed(h.home);
    expect(readIntegrityRecord(h.ledger)!.size).toBe(start + Buffer.byteLength(ok1 + ok2)); // stops before the bad line
  });

  it("a valid JSON line WITHOUT its newline is not folded (it may still be mid-write); once a separator completes it, it is", () => {
    const h = freshHome();
    const l = armed(h.home);
    l.reserve(RES);
    const good = statSync(h.ledger).size;
    const ok = line({ kind: "other", costTwd: 4 });
    appendFileSync(h.ledger, ok.slice(0, -1)); // the JSON is complete, the "\n" is not there yet
    armed(h.home);
    expect(readIntegrityRecord(h.ledger)!.size).toBe(good);
    l.append({ kind: "other", costTwd: 5 }); // write() adds the separator first
    expect(readIntegrityRecord(h.ledger)!.size).toBe(statSync(h.ledger).size);
    expect(l.total90d()).toBeCloseTo(0.5 * 32.16 + 4 + 5, 6);
  });

  it("a complete-but-invalid appended line (e.g. a hand-typed typo) is not folded either: removing it needs no rehash", () => {
    const h = freshHome();
    const l = armed(h.home);
    l.reserve(RES);
    const good = statSync(h.ledger).size;
    appendFileSync(h.ledger, '{"ts":"x","kind":"other","costTwd":1}\n');
    expect(() => armed(h.home).total90d()).toThrow(/line 2 is corrupt \(unparseable ts "x"\); fix or move the bad line, nothing was run\. The line was appended after the last integrity record/);
    expect(readIntegrityRecord(h.ledger)!.size).toBe(good);
    truncateSync(h.ledger, good);
    expect(typeof armed(h.home).reserve(RES)).toBe("string");
  });

  it("a bad line INSIDE the recorded content says ledger-rehash is needed after fixing it", () => {
    const h = freshHome();
    const l = armed(h.home);
    const id = l.reserve(RES); l.settle(id, SETTLE);
    const rec = readIntegrityRecord(h.ledger)!;
    // simulate a duplicate settlement that older code folded into the record before this fix
    appendFileSync(h.ledger, settledLine(id, 0));
    const bytes = readFileSync(h.ledger);
    writeFileSync(h.sidecar, JSON.stringify({ ...rec, size: bytes.length, sha256: sha256Hex(bytes) }), { mode: 0o600 });
    expect(() => armed(h.home).total90d()).toThrow(/line 3 is corrupt \(second settled line .*\); fix or move the bad line, nothing was run\. The line is inside the content recorded at .*: after fixing it, run `agent-pay-qa ledger-rehash --accept-ledger-edit`\./);
  });

  it("migration of a ledger whose last line is torn records only the valid part", () => {
    const h = freshHome();
    armed(h.home).reserve(RES);
    const good = statSync(h.ledger).size;
    appendFileSync(h.ledger, '{"ts":"2026-10');
    unlinkSync(h.sidecar); // = a ledger from before the integrity record
    const l = new SpendLedger(h.ledger); l.pin(h.home); l.enableIntegrity({ requireRecord: false });
    expect(l.lastIntegrityEvent).toBe("recorded");
    expect(readIntegrityRecord(h.ledger)).toMatchObject({ size: good, sha256: sha256Hex(readFileSync(h.ledger).subarray(0, good)) });
  });
});
