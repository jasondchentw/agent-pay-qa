// Test-only: tests use throwaway ledgers under /tmp and must NEVER read or create the real per-user ledger
// (~/.agent-pay-qa/spend-ledger.jsonl), scan real worktrees, or write traces into the worktree (r2/r3 I4).
// Production paid runs are pinned to the per-user, pre-existing ledger (see __testHooks in src/cli.ts; shared-ledger tests
// switch the overrides off to test the production behavior).
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __testHooks } from "../src/cli.js";
const sandbox = mkdtempSync(join(tmpdir(), "apq-hooks-"));
mkdirSync(join(sandbox, "home"), { mode: 0o700 });
mkdirSync(join(sandbox, "cwd"));
__testHooks.allowSpendLedgerOverride = true;
__testHooks.missingLedgerIsEmpty = true;
__testHooks.home = join(sandbox, "home");
__testHooks.cwd = join(sandbox, "cwd");
__testHooks.knownRepos = [];
__testHooks.traceRoot = join(sandbox, "traces");
