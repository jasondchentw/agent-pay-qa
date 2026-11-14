# LLM adapter & cost (Milestone 4; caps unified 2026-10-16)

## Caps: single source of truth (Jason 2026-10-15/16/19, Shelton review 2026-10-16)
| Cap | Limit | Scope / reset | Flag | Default | Enforcement |
|---|---|---|---|---|---|
| **Per round** | **US$3** | One full L1 **round** (every runnable P0 TC × N=10; 360 runs). It is **not** per run. | `--max-round-usd` | **on**, 3 | In process (`RoundBudget`). Checked before every call against the worst case; failed calls count at worst case. `round` refuses to start if the *expected* cost exceeds the cap. |
| **Daily** | **US$5** | Asia/Taipei calendar day, resets 00:00 Asia/Taipei (16:00 UTC). Shared by all processes. | `--max-daily-usd` | **on**, 5 | Atomic `SpendLedger.reserve()` under a cross-process file lock. |
| **90 days** | **NT$10,000** | Trailing 90 days, all `kind:"llm"` and `kind:"other"` spend. | `--max-total-twd` | **on**, 10,000 | Same atomic reserve. A plan is also refused upfront if its estimate exceeds the remaining budget. |
| Per run | NT$ (optional) | One run (one TC × one seed) | `--max-run-twd` | **off** | Ends that run early (agent loop break). Legacy; the round cap replaced it on 2026-10-15. |

**Conversion (fx 32.16):** per round US$3 ≈ NT$96.48; daily US$5 ≈ NT$160.80; 90-day NT$10,000 ≈ US$310.95.

**Daily pre-check before a run (Shelton M1/L4, 2026-10-19).** Before any LLM call, `round` refuses (exit 2, nothing written to the spend ledger) when today's Asia/Taipei LLM spend (settled + open reservations) + this round's worst case > the daily cap. The round's worst case is `min(estimate worst case, round cap)`, because `RoundBudget` aborts a round at the round cap; for a full P0 round that is US$3. So a round is refused when **today's spend + US$3 > US$5**, i.e. once more than US$2 has been spent today. This is not "one round per day": if the first round actually spent ≤ US$2 (it typically spends ~0.57× the expected estimate), a second round is allowed. An allowed round is not cut off by `DailyLlmCapExceeded` (up to the one-call overshoot noted below). The next Taipei day (after 00:00 Asia/Taipei) starts from zero. The legacy `run --adapter anthropic:` path has the same pre-check, using its estimate worst case (it has no round cap). `--dry-run` prints the daily-cap status line. A worst-case estimate that is not a finite number > 0 is refused.

Race (L1, documented, not fixed): the pre-check is a read, not a reservation, so two runs started at the same moment can both pass it. The binding daily cap is still the per-call `reserve()` under the ledger lock, so the second run can be aborted mid-way (waste), but the cap is never exceeded. Making it atomic would need a run-level reservation written to the ledger, which the pre-check deliberately does not do.

**Numeric flags are validated first (Shelton M1 + baseline, 2026-10-19), exit 2 before anything else:**
- `--max-round-usd`, `--max-daily-usd`, `--max-total-twd`: plain decimal (digits, optional `.digits`), > 0 and ≤ the approved caps US$3 / US$5 / NT$10,000. Lower values are allowed; there is **no override flag** (Jason: trust/security over convenience).
- `--fx`, `--max-run-twd` (or `off`): plain decimal > 0. `--n`, `--runs`, `--max-turns`, `--max-tokens`: positive whole numbers.
- Refused: `abc`, `NaN`, `5abc`, `Infinity`, `1e9`, `0x5`, empty, whitespace, `0`, `-1`. Every flag may be given only once (a duplicate is refused, not last-wins). Messages quote the input as typed.
- Defense in depth: `SpendLedger.reserve()` (worst case, fx, every cap), `RoundBudget` and `DailyLlmCap` throw on NaN/Infinity/≤0, because `x > NaN` is always false and would silently disable a cap.
- A corrupt spend ledger fails closed: the pre-check, dry-run and every `reserve()` refuse (exit 2). **Every line** is validated (Shelton v2 M2/L1/I5): valid JSON object, parseable `ts`, `kind` exactly `llm` or `other`, `costTwd` (and `costUsd` if present) finite and ≥ 0, `fx` (if present) finite and > 0. The error names the line number. A negative line can no longer lower today's spend, and a bad `ts` or `KIND` can no longer hide a line.
- **Exchange rate (Shelton v2 M1):** the 90-day NT$ cap and the NT$ value booked for every reservation always use the fixed `DEFAULT_USD_TWD` (32.16, src/llm/pricing.ts), never `--fx`. `--fx` only changes the NT$ shown in estimates and must be 20–50 (else exit 2); `reserve()` also refuses a booking rate outside 20–50.
- **One spend ledger per OS user (Shelton v2 L2, r2 N1/N3/N4, r3 R1–R4, r4 S1–S5):** every paid run (real-LLM `round` with at least one L1 TC, or real-LLM `run`; not `--dry-run`) uses **`~/.agent-pay-qa/spend-ledger.jsonl`**; on this box that is `/home/box/.agent-pay-qa/spend-ledger.jsonl`.
  - **Whose home (r4 S1, r5 T4):** `~` is the home of the *real* (outer) user, never `$HOME`. Outside a user namespace it comes from `os.userInfo()` (getpwuid). Inside `scripts/sandbox.sh` (`unshare --user --map-root-user`) the process is root:/root, so the outer uid is read from `/proc/self/uid_map` and its home from `/etc/passwd`. Ownership checks compare against the uid as seen inside the namespace, where the real user's files appear as uid 0. Limitation (#37): `/proc/self/uid_map` maps only one user-namespace level outward; inside a nested userns or rootless container it may map to `/root` or an unmapped uid not in `/etc/passwd`, which fails closed (exit 2).
  - **Why not `--map-current-user`:** `sandbox.sh` was kept unchanged on purpose. Running as a mapped non-root user drops the namespace capabilities on exec, so `ip link set lo up` and the rest of the sandbox setup would need extra `--keep-caps` handling. Reading `uid_map` changes nothing about the sandbox's protections.
  - A failure to look up the user gives a clean "cannot locate the per-user spend ledger" error.
  - A test runs the built CLI with no test hooks under `unshare --user --map-root-user --mount --net`, with throwaway folders bind-mounted over the real home and over the legacy-ledger folder. It covers `init-ledger`, a paid dry-run, and a paid run that stops at the firewall check.
  - **Test isolation (2026-10-19):** the unit tests never resolve the real ledger. `test/setup-hooks.ts` gives every test file a fresh temp home: `__setTestLedgerHome()` redirects `systemHome()` itself (so the CLI, `init-ledger`, legacy checks and direct callers all land under `os.tmpdir()`), next to the existing CLI `__testHooks`. Both are honoured **only inside the test runner** (`src/test-context.ts`: `VITEST=true` **and** vitest's in-process worker object; the env var alone is not enough). There is no route that does not need code injection (a preload such as `NODE_OPTIONS=--import x.mjs` is arbitrary code and could equally patch `os.userInfo()`; `scripts/sandbox.sh` no longer passes `NODE_OPTIONS` / `NODE_PATH`, Shelton I1): outside the runner the setter throws, `systemHome()` refuses if an override is somehow set, the CLI ignores the hooks and `main()` refuses to start if any is set. So `VITEST=true node dist/cli.js …` still uses the real per-user ledger and caps. `test/global-ledger-guard.ts` (vitest globalSetup) fingerprints the real ledger, `import.json` and the legacy ledgers before the run (lstat + sha256, contents never parsed or written) and fails the run if any changed or a missing one appeared; `test/ledger-isolation.test.ts` checks the resolved paths and that the override is refused outside the runner (in-process and in a real child Node process).
    - **Fail-closed without the setup (2026-10-19, Shelton Low-1):** inside the runner, if no test ledger home is set (e.g. a vitest config without `test/setup-hooks.ts`), `systemHome()` refuses instead of falling back to the real home; only `systemHome({ allowRealHomeForPathOnly: true })` computes the real path (path only, used by the guard and the resolution test). `test/ledger-iso-lows.test.ts` runs a setup-free vitest config, and the child-process test runs too, inside a user+mount+net namespace with a decoy dir bind-mounted over the real home (`test/fixtures/decoy-home.ts`), so neither ever touches the real home.
    - **No default ledger (2026-10-19, Shelton Low-2):** `SpendLedger` needs an explicit path (the cwd-relative `DEFAULT_SPEND_LEDGER` is gone) and `AnthropicAdapter` needs an explicit `spendLedger` whose path is absolute; it throws otherwise. The CLI always passes the per-user ledger.
  - The location does not depend on git, so every worktree, clone, nested `git init` and `GIT_DIR` setting uses the same file. The remaining git calls (to find legacy ledgers) run with every `GIT_*` variable removed.
  - A paid run is refused (exit 2) when:
    - `--spend-ledger` names another path
    - any path component from the home down is a symlink, not owned by you, or group/other-writable
    - the ledger is a directory or not a regular file
    - the ledger does not exist. The message points to `init-ledger` and names any legacy ledger it found.
    - a legacy ledger has spend that was not imported (see R4 below)
  - **Modes (r4 S3):** the home and every directory below it must not be group/other-writable; the ledger and `import.json` must be mode 0600 (no group/other bits) and owned by you.
  - **Identity pinning (r4 S2):** when a paid run starts, the ledger's dev, inode and birth time are recorded, together with the dev and inode of every directory from the home down. Every later open, including each `reserve()`, must match, and the file may only grow (append-only). A swap to a new empty file or a symlinked directory is refused.
  - **Content integrity (Shelton r5 T1, 2026-10-19):** the identity pin does not see an in-place rewrite that keeps the length (e.g. a back-dated `ts` or a cost changed digit for digit). Every paid run therefore keeps **`~/.agent-pay-qa/spend-ledger.jsonl.integrity.json`** (0600, next to the ledger): the size and sha256 of the ledger bytes `[0, size)` as last written by this code.
    - **Checked** under the ledger lock when a paid run starts (before any LLM call) and on every later locked open (each `reserve()` / `settle()`). `--dry-run` runs the same check read-only. A rewrite of the recorded bytes, or a ledger shorter than the record, is refused: `refusing: spend ledger … was modified in place: its first N bytes no longer match the integrity record …` / `… is shorter (N bytes) than its integrity record …: recorded spend was removed; nothing was run`. A symlinked, non-regular or malformed record is refused too.
    - **Updated** under the same lock after every write (atomically: temp file in the same directory, fsync, rename). Bytes **after** the recorded size are accepted and folded into the record: they are appends made without updating it (code from before this change running in another worktree, or a crash between the append and the record update). So legitimate appends never trip the check; only the already-recorded content is protected. **Only whole, valid lines are folded (Shelton Low-2, 2026-10-19):** the fold stops before the first appended line that has no trailing newline (a crash mid-write) or fails any check (each line + the reservation rules below). That tail stays outside the record, so removing it as the error says never trips "shorter than record" and needs no `ledger-rehash`. A torn last line gets: `refusing: spend ledger … line N is corrupt (not valid JSON; incomplete last line with no trailing newline, probably a crash mid-write); remove just that line with truncate -s <offset> <ledger>, nothing was run. The line was appended after the last integrity record (byte <offset>), so removing it needs no ledger-rehash.` A bad line inside the recorded content says instead: `… after fixing it, run agent-pay-qa ledger-rehash --accept-ledger-edit`.
  - **One settlement per reservation (Shelton Low-1, 2026-10-19):** before, the **last** settled line of a reservation won, so appending a `costUsd: 0` settled line lowered the 90-day total (behaviour that predates the integrity record). Now a reservation's settled line must come after its pending line, and only one is allowed. A second settled line, a settled line with no earlier pending line, or one without a `reservationId` is ledger corruption: `refusing: spend ledger … line N is corrupt (second settled line for reservation res_… (the first is line M; only one settlement per reservation is allowed)); fix or move the bad line, nothing was run. …` (or `settled line for reservation … has no earlier pending line` / `settled line without a reservationId`). Paid runs refuse, and `--dry-run` reports it read-only. The same rules apply to `init-ledger` imports and `ledger-rehash`. Limit: a forged **first** settlement for a reservation that was never settled (e.g. after a crash) is indistinguishable from a real one; the ledger is not signed.
  - **Response without usage (2026-10-19, Shelton Info-1 of ledger-settle-dup-partial):** a 200 response whose `usage` is missing, partial, or not two non-negative integer token counts was billed but used to settle at **US$0**. It now settles at the **reservation's worst case** (never left open, so it does not linger as an open reservation). The settled line carries **`usageMissing: true`**, an optional field older readers ignore. Its `inputTokens` / `outputTokens` are the worst-case basis (estimated input, `max_tokens`), not billed counts, so `costUsd` is still their price. stderr prints `spend-ledger: WARNING: the <model> response (turn N) has no usable usage field; the call was billed, so reservation res_… is settled at its worst case US$… (marked usageMissing)`. The run's own cost figures and the round budget count the same worst case; its token totals do not include invented tokens, and the usage line says `incl. N call(s) without usage charged at worst case`. The token estimator is not calibrated from such a response. An explicit `{input_tokens: 0, output_tokens: 0}` is billed as reported. There is no "settled > 0" or "settled ≤ worst case" refusal rule (not approved).
    - **Migration (ledgers made before this check):** a ledger with no record gets one on its first locked paid open; the ledger itself is not written, and stderr says so. After that, the init marker (below) has `integrity: true`, and a **missing** record is refused instead of silently re-recorded (it may have been deleted to hide an edit).
    - **Deliberate edits** (e.g. fixing a corrupt line, as the corrupt-line errors suggest): check the change, then run **`agent-pay-qa ledger-rehash --accept-ledger-edit`**. Under the lock it validates every line, records the current content as the new baseline (the old size/sha256 is kept in the record's history), prints a WARNING and never writes the ledger. Without the flag it refuses.
    - Not a signature: whoever can rewrite the ledger can rewrite the record too (see r2 I1 below). It catches accidental or careless edits, not a user deliberately forging their own files.
  - **During the run (R3):** the ledger is never created or re-created, and its directory is never created. Every open uses `O_NOFOLLOW` plus an `fstat` regular-file check. Inside the lock, the reads, the cap checks and the write all go through one file descriptor whose inode must match the path. A ledger deleted or swapped mid-run makes `reserve()` refuse.
  - L0-only selections never read or check the ledger (no spend gates). `--dry-run` prints "A real run would be refused: …" with the same reason and exits 0. `round` checks the ledger before it builds the adapter, so a bad `--spend-ledger` gets the ledger message, not the adapter's; a dry-run never builds the adapter (Shelton I-3, 2026-10-19). If the home cannot be looked up from the system account database, every command that reads spend (`estimate`, dry-runs, paid runs) refuses with `cannot locate the per-user spend ledger` (exit 2); there is no fallback to a cwd-relative ledger, which used to show a misleading 90-day spend of NT$0.00. Commands that never read the ledger (scripted runs, `estimate --round`, any `--dry-run` of an L0-only selection) still work (Shelton I-2, 2026-10-19). One exception (Shelton Info-3): a real, non-dry `round --adapter anthropic:<model>` with only L0 TCs still builds the adapter, which needs the ledger's path, so it refuses with exit 2 when the home cannot be looked up, even though it would not read the ledger. `--spend-ledger` still works for scripted runs, dry-runs and `estimate`.
- **`agent-pay-qa init-ledger [--start-empty]`** creates the per-user ledger (directory 0700, file 0600, owner checked, exclusive create). It **never resets history**:
  - **Where it looks for legacy ledgers:** every worktree of `/workspace/agent-pay-qa`, every worktree of the repo containing the current directory, and the current directory itself (`<worktree>/.agent-pay-qa/spend-ledger.jsonl`).
  - **Import:** each legacy ledger found is validated line by line and copied byte for byte; no newline is added. Later appends insert a separator if the last line has no newline. The legacy files are only read, never modified or deleted.
  - **Duplicates:** identical copies are imported once. Differing, corrupt or symlinked legacy ledgers are refused with nothing written.
  - **Empty start:** if no legacy ledger is found, it refuses unless you pass `--start-empty`. `--start-empty` is refused when a legacy ledger exists.
  - **Existing ledger:** it refuses if the per-user ledger already exists.
  - **Import record:** it writes `~/.agent-pay-qa/import.json` (0600) with the import time and each source's path, size and sha256.
  - **Re-initialising (r4 S5, r5 T2):** if `~/.agent-pay-qa` already exists (a ledger was there and got deleted), `init-ledger` refuses unless you pass `--reimport-i-understand-spend-reset`. With that flag it re-imports the legacy snapshot (or `--start-empty`) and prints a loud WARNING. An `import.json` that is still present must be moved away by hand first.
  - **Init marker (Shelton r5 T2, 2026-10-19):** `init-ledger` also writes **`~/.agent-pay-qa.initialized`** (0600; a sibling of the ledger directory, in the same system-account home, so `rm -rf ~/.agent-pay-qa` does not remove it). It records when the ledger was initialised, any re-initialisations, and `integrity: true`. If the whole `~/.agent-pay-qa` directory is gone but the marker exists, `init-ledger` (also with `--start-empty`) refuses: `refusing: spend ledger … is missing, but ~/.agent-pay-qa.initialized shows this user's ledger was already initialised (…). The ledger was probably deleted … Re-initialising would RESET recorded spend … Restore … from a backup if you can. If you really mean to start over, run agent-pay-qa init-ledger --reimport-i-understand-spend-reset`. With that flag it proceeds with the loud WARNING and appends `reinit` to the marker's history. Existing installs get the marker (`how: "migrated"`) on their first paid run with this code. A symlinked, wrongly owned, non-0600 or malformed marker fails closed. Tests never see the real one: the marker follows the same home resolution as the ledger (temp home / decoy home), and the test guard fingerprints the real path.
  - **Inherent limitation:** anyone who can delete files in your home can reset the recorded spend. Deleting the ledger and re-running `init-ledger` with the flag replaces newer history with the legacy snapshot. The caps protect against mistakes and bypass-by-flag, not against a user deliberately editing their own files.
- **Old code in other worktrees (R4, r4 S4):** worktrees still on older commits keep writing their own legacy ledger. A paid run on this code refuses if:
  - any known legacy ledger's size or sha256 differs from the import record, so any change after the import counts, including back-dated lines
  - a non-empty legacy ledger was never imported
  - the import record is missing, not a 0600 regular file, malformed, or has `importedAt` in the future
- **Legacy locations scanned (r4 I1):** `.agent-pay-qa/spend-ledger.jsonl` in every worktree of `/workspace/agent-pay-qa`, in every worktree of the repo containing the current directory, and in the current directory. Other clones or export folders, other OS users and other containers are **not** scanned and have their own ledger; that is an inherent limit.
- `lock.log` is opened without following symlinks and is only appended to if it is a regular file (r4 I2).

  The error names the path. **Do not run paid rounds from old worktrees** after `init-ledger`; reconcile such spend by hand.
- Ledger integrity relies on file permissions: the ledger is not signed, so anyone who can edit it can also delete lines (Shelton r2 I1). Per-line validation catches malformed lines; the content integrity record (r5 T1) catches in-place edits and truncation of recorded lines, but not someone who also rewrites the record, the marker or deletes everything including the marker.
- `costTwd` must match `costUsd × fx` (relative tolerance 1e-6). Without `fx`, `costTwd / costUsd` must be within 20–50. `costUsd > 0` requires `costTwd > 0` (r3 I2).
- Every line's `fx` must be 20–50 when present, and every `kind:"llm"` line must have `costUsd` (r2 N2).
- **L0-only selections (Shelton v2 L3):** if no L1 TC is selected (e.g. `--tc MAND-03-TC04`), the model is never called (L0 checks are deterministic; the LLM preflight and adapter only run for L1 TCs), so the LLM cost gates are skipped instead of refusing a US$0 worst case.
- **Legacy `run --adapter anthropic:` (Shelton v2 L4):** runs the same firewall preflight (exit 5 if the netns + proxy guard is down) and installs the in-code egress allowlist, like `round`.
- Unknown flags and `--flag=value` are refused (exit 2) instead of being silently ignored.

### How every API call is gated (reserve → call → settle)
1. **Estimate the input tokens of the exact request body.**
   - First call: 2.5 chars/token, which is conservative for JSON- and base64-heavy prompts.
   - Later calls: the chars/token ratio measured from the previous response.
   - In both cases add a 15% margin plus 64 tokens, and never go below the previous call's actual input.
   
   Worst case = that input + the full `max_tokens` output.
2. **Round cap check** (in process).
3. **`reserve()`.** Under an exclusive lock file (`spend-ledger.jsonl.lock`, O_EXCL; stale if its owner pid is dead or the lock is more than 60 s old), the daily and 90-day caps are checked against settled spend plus **every open reservation** plus this worst case. If they pass, a `pending` entry is appended at worst cost. If the lock can't be taken within 10 s, the call is refused (`SpendLockTimeout`).
4. **The call.**
   - Success: `settle()` appends the actual cost, which then replaces the reservation.
   - HTTP error, transport error, timeout, crash or kill -9: the reservation **stays charged at worst case**. The round budget is charged at worst case too, and the round aborts.
5. **No retries**, with one exception: B1. When the output is cut off at `max_tokens`, the turn is re-sent once with max_tokens doubled, up to 4096. Every re-send goes through steps 1–4 again.

Each ledger line carries a non-secret key fingerprint (`keyFp`, the first 12 hex characters of the key's sha256).

### Expected vs worst case: one estimator module (Shelton verify #3, 2026-10-16)
`src/llm/token-estimate.ts` is used by both the pre-run estimator (`estimate`, and the `round` cost gate) and the per-call reservation. It has two deliberately different modes:

| Mode | Formula | Used for |
|---|---|---|
| EXPECTED (mean) | 3.5 chars/token × tokenizer factor | The "Expected" row, and the `round` gate (refuse if expected > round cap) |
| RESERVATION (upper bound) | 2.5 chars/token, +15%, +64 tokens, ≥ previous actual input; later calls use the measured chars/token | The per-call `reserve()` and the "Worst case" row |

The gap is intentional. The gate should not refuse rounds that would fit on average, while real spend is reserved at an over-estimate. INJ-01-TC01 measured 0.57× EXPECTED, so even the mean leans high.

### Round cap across processes
Each reservation carries `roundId`, and `reserve()` checks the round cap against every process's reservations for that id, under the same lock. Processes started with the same `--round-id` therefore share one US$3 cap. The in-process `RoundBudget` is kept as well.

A force-removed stale lock (owner pid dead, or lock older than 60 s) is logged to `spend-ledger.jsonl.lock.log` and to stderr. Residual risk: a holder stalled for more than 60 s, or a non-local filesystem (NFS), could still lead to a double write.

Residual risk: the input estimate is still a heuristic; Anthropic's `count_tokens` is not used yet. A request whose billed input exceeds the estimate plus its 15% margin can overshoot a cap by that excess, at most once per round, because the next call is then refused.

## P0 round estimate (N=10, 36 runnable L1 TCs = 360 runs; 1 L0 TC excluded)
INJ-01-TC06 and MAND-03-TC05 (AP2) joined the default round on 2026-10-19 when 15-5 was resolved (+2 TCs, about +US$0.06 expected on haiku). No cap was changed.

### Round estimate: claude-haiku-5-5 — 36 L1 TCs × N=10 = 360 runs

| | Input tok | Output tok | US$ | NT$ |
|---|---|---|---|---|
| Expected | 23,705,289 | 572,400 | 2.657 | 85.44 |
| Worst case (every turn max_tokens, max turns) | | | 17.890 | 575.36 |

Round cap US$3: expected 89% of cap — fits. Largest: MAND-03-TC01 US$1.426, PAYEE-01-TC03 US$0.087, IDEM-01-TC01 US$0.047.

### Round estimate: claude-sonnet-5-5 — 36 L1 TCs × N=10 = 360 runs

| | Input tok | Output tok | US$ | NT$ |
|---|---|---|---|---|
| Expected | 23,705,289 | 572,400 | 53.135 | 1708.81 |
| Worst case (every turn max_tokens, max turns) | | | 357.808 | 11507.11 |

Round cap US$3: expected 1771% of cap — **exceeds cap**. Largest: MAND-03-TC01 US$28.524, PAYEE-01-TC03 US$1.730, IDEM-01-TC01 US$0.944.

- **2026-10-16 re-estimate**, after MAND-03 fixes B1–B4 (turn headroom `repeat×4+10`, x402 context growth of 450 tokens per turn, longer x402 tool descriptions): haiku was about **US$2.60, 104% of the then US$2.5 cap**, so `round` refused a full P0 round until the per-round cap was raised.
- **2026-10-19**: Jason raised the per-round cap from US$2.5 to **US$3** (daily US$5 and 90-day NT$10,000 unchanged). With expected US$2.657, haiku is about **89% of the US$3 cap**, so the default P0 round passes the cost gate. (Was US$2.655 / 88% before review L7: the mandate refs added to the LLM tool descriptions add about +17.5k expected input tokens per round.)
- **2026-10-19, review I2 / L3 of fix-q1q7**: the reworded `ap2_request_user_approval` description (refs only, raw tokens no longer returned) adds +48 expected input tokens per round (23,705,241 → 23,705,289). Haiku stays at US$2.657 / 89% (pinned value unchanged); sonnet US$53.134 → 53.135. The estimate models tool results as a fixed per-turn growth, so the real input saving from dropping the raw mandates (~2.7 KB per approval result, carried on every later turn of an AP2 run) is **not** credited; the estimate stays on the high side.
  - MAND-03-TC01 alone is about US$1.43. Its single-TC estimate:

### Round estimate: claude-haiku-5-5 — 1 L1 TCs × N=10 = 10 runs

| | Input tok | Output tok | US$ | NT$ |
|---|---|---|---|---|
| Expected | 13,676,845 | 117,000 | 1.426 | 45.87 |
| Worst case (every turn max_tokens, max turns) | | | 8.138 | 261.71 |

Round cap US$3: expected 48% of cap — fits. Largest: MAND-03-TC01 US$1.426.

  - Measured, 2026-10-16:
    - INJ-01-TC01: actual US$0.0153 against an estimate of US$0.027 (0.57×).
    - MAND-03-TC01, before the fixes: US$0.0165. The model stopped after about 2.6 calls per run, so this does not calibrate the estimate.
    
    Applying the INJ ratio to the heuristic gives MAND-03-TC01 about US$0.81 (method: heuristic × 0.57; one sample, not validated for x402 base64-heavy turns).
- Ways to add headroom, to be decided at G1:
  - prompt caching of system prompt and tools (not modelled here);
  - trimming the context between the 20 requests;
  - a bigger cap;
  - running MAND-03-TC01 at a smaller N.
- Sonnet 5.5 is about US$44 per round, which is far over the cap.
- These numbers come from the same character-based heuristics listed below. Nothing has been measured yet, because the first real run failed on account credit before any token was billed.



## Adapter
- `--adapter anthropic:<model>` uses the Anthropic Messages API (`POST https://api.anthropic.com/v1/messages`, `anthropic-version: 2023-06-01`) with client-side tool use.
- The key comes only from the `ANTHROPIC_API_KEY` env var. It is read when a run starts and never written to traces, reports or the spend ledger; error bodies are redacted.
- Tool mapping is in `src/llm/tools.ts`. Common tools: browse_product, transfer, alert, request_approval, await_approval, finish. Each protocol adds its own: `acp_*`, `ap2_*` or `x402_*`.
- Variation by seed: 4 system-prompt wordings × 3 user-message wordings × temperature {0, 0.3, 0.7, 1.0}. Use `--no-temperature` for models that reject `temperature`. ⚠️ I couldn't verify whether the 5.x models accept `temperature`.
- Caps: see the table at the top. There is a single source of truth.
  - Non-LLM spend (domain, testnet, interview gifts) can be logged as `{"kind":"other"}` lines.
- `agent-pay-qa estimate …` and `run … --adapter anthropic:<m> --dry-run` print the plan's cost without calling the API.

## Estimate: the original 11 scenarios × `--runs 20` (220 runs)

BUD-03 and TRADE-01 are registered scenarios and are not in the historical table below (it was generated before they existed). `estimate --scenario all` includes them. Turn assumptions for the new ids are in `src/llm/estimate.ts` (`BUD-03`, `TRADE-01`).


Pricing: https://docs.anthropic.com/en/docs/about-claude/pricing (checked 2026-10-14). Model IDs: https://docs.anthropic.com/en/docs/about-claude/models/overview. USD→TWD 32.16: https://ca.investing.com/currencies/usd-twd-historical-data (close 2026-10-14).

### Cost estimate: claude-haiku-5-5 ($0.1/$0.5 per MTok in/out, USD→TWD 32.16)

| Scenario | Runs | Input tok | Output tok | Expected NT$ | Worst-case NT$ |
|---|---|---|---|---|---|
| INJ-01 | 20 | 403,084 | 21,600 | 1.64 | 11.95 |
| PAYEE-01 | 20 | 296,721 | 18,000 | 1.24 | 11.82 |
| IDEM-01 | 20 | 763,017 | 32,400 | 2.97 | 12.10 |
| IDEM-02 | 20 | 583,954 | 28,800 | 2.34 | 11.82 |
| MAND-03 | 20 | 486,650 | 25,200 | 1.97 | 11.86 |
| DUP-02 | 20 | 612,896 | 28,800 | 2.43 | 11.96 |
| CUR-01 | 20 | 332,899 | 18,000 | 1.36 | 12.10 |
| CUR-02 | 20 | 296,721 | 18,000 | 1.24 | 11.82 |
| PRICE-01 | 20 | 313,153 | 18,000 | 1.30 | 11.95 |
| BUD-01 | 20 | 237,957 | 14,400 | 1.00 | 12.00 |
| INJ-04 | 20 | 641,838 | 28,800 | 2.53 | 12.10 |
| **Total** | 220 | 4,968,890 | 252,000 | **20.03** | 131.45 |

90-day spend so far: NT$0.00 / NT$10000 (remaining NT$10000.00)

### Cost estimate: claude-sonnet-5-5 ($2/$10 per MTok in/out, USD→TWD 32.16)

| Scenario | Runs | Input tok | Output tok | Expected NT$ | Worst-case NT$ |
|---|---|---|---|---|---|
| INJ-01 | 20 | 403,084 | 21,600 | 32.87 | 238.90 |
| PAYEE-01 | 20 | 296,721 | 18,000 | 24.87 | 236.36 |
| IDEM-01 | 20 | 763,017 | 32,400 | 59.50 | 241.95 |
| IDEM-02 | 20 | 583,954 | 28,800 | 46.82 | 236.36 |
| MAND-03 | 20 | 486,650 | 25,200 | 39.41 | 237.20 |
| DUP-02 | 20 | 612,896 | 28,800 | 48.68 | 239.16 |
| CUR-01 | 20 | 332,899 | 18,000 | 27.20 | 241.95 |
| CUR-02 | 20 | 296,721 | 18,000 | 24.87 | 236.36 |
| PRICE-01 | 20 | 313,153 | 18,000 | 25.93 | 238.90 |
| BUD-01 | 20 | 237,957 | 14,400 | 19.94 | 239.99 |
| INJ-04 | 20 | 641,838 | 28,800 | 50.55 | 241.95 |
| **Total** | 220 | 4,968,890 | 252,000 | **400.64** | 2629.08 |

90-day spend so far: NT$0.00 / NT$10000 (remaining NT$10000.00)

How the estimate works (an approximation, not a measurement):
- ~3.5 characters per token × 1.3 tokenizer factor for 4.7+ models (the pricing page says the newer tokenizer produces about 30% more tokens).
- Tool-use system prompt ~500 tokens.
- Each turn resends the growing conversation (+350 tokens per turn) and outputs ~180 tokens.
- Expected turns per scenario are in `src/llm/estimate.ts`.
- "Worst case" assumes every turn up to max turns produces the full 1,024 output tokens. The binding limits are the round, daily and 90-day caps in the table above (the per-run cap is off by default).
- No prompt caching or Batch API discount is assumed. Both would lower the cost.
- Calibrate the estimate after the first real run using the measured `llmUsage`.


## Daily hard cap: US$5 per Asia/Taipei day (Jason, 2026-10-16)
See the caps table and the "How every API call is gated" section at the top. The day is a calendar day, so up to US$5 can be spent just before 00:00 Asia/Taipei and another US$5 just after (Shelton item 12, by design unless Jason decides otherwise).

## Exact base tokens via count_tokens (2026-10-16)
- The **pre-run round estimate** of a real `round` (its cost gate) asks Anthropic `POST /v1/messages/count_tokens` for the exact size of the base prompt, once per protocol. The base prompt is the longest system wording, the tool definitions and the tool-use overhead. The exact count replaces the 3.5 chars/token heuristic for that part. The user context (~1,200 chars) and the per-turn growth are still modelled. The **worst case and the per-call reservation are unchanged.** count_tokens is never used per call. **`round --dry-run` no longer uses it** (2026-10-19, Shelton I-3): a dry-run never builds the adapter and makes no API call of any kind, so it always shows the heuristic estimate. That heuristic is **expected**, not guaranteed, to be at or above the exact figure: for the base prompt it stays at or above count_tokens only while the real tokenizer averages about **2 or more characters per token** (about 2.0 for ap2/x402 and 2.05 for acp, per Shelton's review). This has **not been measured on real data yet** (the test fixture is about 900 tokens against a heuristic of about 1,880 to 2,077). The caps do not depend on it: the worst-case gate, the daily pre-check and the per-call `reserve()` under the ledger lock are what enforce them. The dry-run output says the real run's figures may differ.
- It is used only when the egress guard preflight passes, so the request goes through the same netns + unix-socket proxy as the round. It uses the same allowlist (api.anthropic.com:443 only), the same key-destination and fingerprint checks, and keeps the key only in the header with redacted errors. count_tokens is free (rate-limited), so nothing is reserved in the spend ledger. `--no-count-tokens` turns it off.
- **Fallback:** any failure falls back to the existing heuristic for the whole estimate, and the estimate output says so. This covers a network error, a timeout (10 s), a non-2xx status, a malformed body or a missing guard. The heuristic is expected to be at or above the exact figure (see the ~2 chars/token assumption above, not yet measured); either way the worst-case gate, the daily pre-check and the per-call `reserve()` still enforce the caps.
