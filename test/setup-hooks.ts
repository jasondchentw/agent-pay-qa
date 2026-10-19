// Test-only: tests use throwaway ledgers under /tmp. Production paid runs are pinned to the default, pre-existing ledger
// (see __testHooks in src/cli.ts; test/cap-flags.test.ts turns these off to test the production behavior).
import { __testHooks } from "../src/cli.js";
__testHooks.allowSpendLedgerOverride = true;
__testHooks.missingLedgerIsEmpty = true;
