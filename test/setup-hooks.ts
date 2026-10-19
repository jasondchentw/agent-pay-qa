// Test-only: tests use throwaway ledgers under /tmp and must NEVER read or create the real shared ledger
// (<git common dir>/agent-pay-qa/spend-ledger.jsonl) or look at real worktrees. Production paid runs are pinned to the
// shared, pre-existing ledger (see __testHooks in src/cli.ts; cap-flags-v2/ledger-location tests switch these off/override them).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __testHooks } from "../src/cli.js";
const sandbox = mkdtempSync(join(tmpdir(), "apq-hooks-"));
__testHooks.allowSpendLedgerOverride = true;
__testHooks.missingLedgerIsEmpty = true;
__testHooks.commonDir = join(sandbox, "git-common");
__testHooks.cwd = join(sandbox, "cwd");
