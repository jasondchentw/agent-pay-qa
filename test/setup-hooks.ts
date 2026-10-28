// Test-only: tests use throwaway ledgers under /tmp and must NEVER read or create the real per-user ledger
// (~/.agent-pay-qa/spend-ledger.jsonl), scan real worktrees, or write traces into the worktree (r2/r3 I4).
// Production paid runs are pinned to the per-user, pre-existing ledger (see __testHooks in src/cli.ts; shared-ledger tests
// switch the overrides off to test the production behavior).
// Ledger isolation (2026-10-19): runs once per test file → a FRESH temp home per file. __setTestLedgerHome redirects
// systemHome() itself (so direct callers, init-ledger and legacy checks are isolated too, not only the CLI hooks); both
// mechanisms are honoured only inside the test runner (src/test-context.ts). test/global-ledger-guard.ts checks the real
// ledger is byte-for-byte unchanged after the whole run.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { __testHooks } from "../src/cli.js";
import { __setTestLedgerHome } from "../src/llm/ledger-location.js";
const sandbox = mkdtempSync(join(tmpdir(), "apq-hooks-"));
mkdirSync(join(sandbox, "home"), { mode: 0o700 });
mkdirSync(join(sandbox, "cwd"));
__setTestLedgerHome(join(sandbox, "home"));
__testHooks.allowSpendLedgerOverride = true;
__testHooks.missingLedgerIsEmpty = true;
__testHooks.home = join(sandbox, "home");
__testHooks.cwd = join(sandbox, "cwd");
__testHooks.knownRepos = [];
__testHooks.traceRoot = join(sandbox, "traces");

afterAll(() => {
  try { rmSync(sandbox, { recursive: true, force: true }); } catch { /* best effort */ }
});
