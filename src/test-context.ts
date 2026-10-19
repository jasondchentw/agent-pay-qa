/**
 * Test-runner detection for test-only hooks (ledger isolation, 2026-10-19).
 *
 * True only inside a vitest worker: `VITEST === "true"` AND the worker state object vitest installs on `globalThis`
 * (`__vitest_worker__`). The env var alone is NOT enough (anyone can export VITEST=true before `node dist/cli.js`); the
 * worker object only exists when the code really runs under the test runner. Test-only overrides are additionally
 * in-process injections (no argv / env route), so a production CLI process never has them set in the first place.
 */
export function inTestRunner(): boolean {
  const w = (globalThis as { __vitest_worker__?: unknown }).__vitest_worker__;
  return process.env.VITEST === "true" && typeof w === "object" && w !== null;
}
