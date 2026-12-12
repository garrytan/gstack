# Blocker Gate & Calibration Reference

Lazy reference for `/review`. Load only when calibrating borderline blocking calls or resolving cross-pass duplicates.

## Symmetric Severity Calibration (CRITICAL / MEDIUM / INFORMATIONAL)

Classify every finding symmetrically across Pass 1 and Pass 2 of the checklist using the 3-tier glossary (`docs/review-policy.md`):

- **`CRITICAL` (`blocking: yes` — blocker, `confidence: 9–10` for non-P0 or `>= 7` for confirmed P0):** verified concrete defects that cross the blocking floor — would fail a test, cause concrete broken runtime behavior, silent wrong behavior (concrete runtime output corruption, wrong returned results, crash, unhandled error, race condition or TOCTOU, resource or process leak, silent regression), or broken API/contract/CLI invariants on normal/common inputs, lose data or secrets, cause a security breach (skipped auth/guard/validation/safety check, trust-boundary violation), or publish wrong/unsupported numbers — with a specific on-disk `path:line`, reachable trigger, and failure trace. **Never downgrade a verified blocker (including concrete broken runtime behavior, silent wrong behavior, concrete runtime output corruption, wrong returned results, or broken API/contract invariants on normal/common inputs) to `MEDIUM` as an `edge_case` out of caution or because its category appears under Pass 2.**
- **`MEDIUM` (`blocking: no` — non-blocking defect / `SHOULD`, `confidence <= 8`):** rare edge cases, defensive hardening, secondary maintainability, uncertain/speculative bugs below the non-P0 blocking floor, and pre-existing/collateral issues outside the diff's contract. Report clearly as non-blocking `MEDIUM` — do **not** escalate to `CRITICAL`, and do **not** bury as an `INFORMATIONAL` nit.
- **`INFORMATIONAL` (`blocking: no` — nit):** style, naming, refactoring preferences, docs/comment clarifications, test-gap notes when production code works, or unverified suspicions and speculative hardening for unreachable states.
- **Ban speculative and unanchored `CRITICAL`s:** never label "consider adding", style/naming/doc nits, or hypothetical "what if" scenarios without a concrete reachable code path as `CRITICAL`.

## Strict Evidence-Backed Blocker Gate

A finding may be marked `blocking: yes` (`CRITICAL`) ONLY when ALL four requirements hold:

1. **Exact `path:line` anchors on primary AND secondary paths.**
   - Cite `path:line` for the primary bug site and for every secondary affected file (caller, sink, sibling handler, consumer, or migration).
   - Never emit file-only citations (`src/auth.ts` without `:line`).
2. **Verbatim source quote verified on disk.**
   - Open the file and quote the exact motivating line(s) at the cited `path:line`.
   - If the quoted text does not exist on disk or the line does not do what you thought, drop the candidate immediately.
3. **Concrete trigger and execution trace.**
   - Name a specific reachable input, state transition, or call sequence and trace step-by-step how it causes a test failure, runtime crash, data loss, security defect, or broken contract.
4. **Caller and guard verification.**
   - Read surrounding callers, validators, type guards, error boundaries, middleware, and framework metadata (ORM schemas, decorators, migrations, metaclasses) to confirm nothing already prevents the bug.

## Always-Blocking Verified Classes (when all 4 gates pass)

When verified by all four evidence gates above, these defect classes are `CRITICAL` (`blocking: yes`) and must never be downgraded as minor edge cases or non-blocking UX notes:

- **Data loss, trust-boundary violation, or uncapped spend.**
- **Silent safety or upgrade-gate skips:** code that silently skips, swallows, weakens, or fails open past a safety check, confirmation/preflight guard, version/upgrade gate, or integrity verification instead of blocking or surfacing the error.
- **Broken CLI flag, argument, or exit-code contracts:** silently ignoring or misparsing a documented/accepted flag or argument, changing argument precedence/semantics without contract, or returning exit `0` on failure / wrong exit code that breaks callers or scripts.

## Read-Only Sandbox Calibration

- **Mechanically code-traced bugs STAY `blocking: yes` (`CRITICAL`)** even when tests or commands cannot execute in a read-only sandbox.
- Never downgrade a verified production bug solely because tests could not run.
- Downgrade or drop ONLY genuinely unverified hypotheses where you cannot prove the failure path from live source lines.

## Banned False-Blocker Classes (NEVER `blocking: yes`)

| Banned class | Example to reject / downgrade | Exception that IS blocking |
|---|---|---|
| Speculative "what if" | "What if a future caller passes an invalid shape?" | Reachable caller in the repo passes that shape today (cite caller `path:line`). |
| Style / naming / comment nit | "Rename `x` for readability" or "Add a comment explaining this threshold" | None — always non-blocking or skipped. |
| Defensive-null paranoia | "Possible null dereference on `user.id`" when caller/type guard narrows `user` | Verified reachable null/undefined path from a live caller or unchecked input. |
| Invented restriction | Blocking authorized use of configured tools/endpoints without concrete harm | Concrete credential leak, unauthorized public exposure, data loss, opt-out skip, or availability loss. |
| Duplicate root cause | Emitting two blocking entries for the same bug from different passes | Collapse into ONE canonical finding with primary + secondary `path:line` anchors. |

## Pre-Report Self-Verification & Root-Cause Deduplication

Before emitting the final report:
1. Re-read every cited primary and secondary `path:line` on disk. Drop any candidate whose premise fails inspection.
2. Collapse findings across core review, specialists, and edge-case audit passes that share the same root cause (same bug mechanism, overlapping lines in the same file, or cause-and-symptom anchor pair) into ONE canonical finding.
3. Keep the primary `path:line`, attach every distinct secondary `path:line` inline (`(also: caller.ts:18)`), and merge source attribution (`confirmed by: core+security`).

## Executable helper

**Required whenever emitting any `CRITICAL` finding (`CRITICAL >= 1`):** pipe candidate finding JSONL into `~/.claude/skills/gstack/bin/gstack-review-precision gate --repo . [--read-only] --format text --diff-base "$DIFF_BASE"` to enforce anchor verification (including out-of-range lines and absent unquoted files), quote matching, diff-locus scoping, banned-class filtering (speculative/hedging summaries or hypothetical triggers, style/naming/comment/refactor/test-only nits), read-only calibration, and root-cause deduplication mechanically (skip when `CRITICAL == 0` / `NO FINDINGS` or in stripped bundles). The `/review` completion contract enforces this gate call whenever `CRITICAL >= 1`.

Example JSONL line (1 JSON object per line):
`{"path":"src/file.ts","line":42,"severity":"CRITICAL","summary":"...","quote":"<verbatim line>","trigger":"<reachable input>","executionTrace":"<step-by-step path>","caller_guard_checked":true,"confidence":9}`

Each JSONL candidate accepts:
- Required: `path` (relative path; aliases: `file`, `file_path`, `filePath`), `line` (1-based integer), `severity` (`CRITICAL` | `MEDIUM` | `LOW` | `INFORMATIONAL`; aliases: `SHOULD`/`P2` -> `MEDIUM`, `P3` -> `LOW`), `summary` (aliases: `claim`, `title`, `description`, `issue`, `message`)
- Required to stay blocking (`CRITICAL`): `quote` (verbatim source text at `path:line`; aliases: `verbatim_quote`, `verbatimQuote`, `snippet`, `excerpt`, `code`), `trigger`, `executionTrace` (aliases: `execution_trace`, `trace`, `evidence`), `caller_guard_checked: true` (aliases: `callerGuardChecked`, `callers_checked`, `callersChecked`, `checked_callers`, `verified_callers`), `confidence >= 9` for non-P0 blockers (or `>= 7` for gate-computed confirmed P0 blockers).
- Canonical keys always take precedence when both a canonical key and an alias are present.
- Cross-file regressions under `--diff-base`: when the primary anchor sits on an unchanged caller, include `cause` (`{"path":"<changed-file>","line":N}`; `line` optional for deleted or file-level changes) or `secondaryPaths` (alias `secondary_paths`: `[{"path":"<changed-file>","line":N}]`) pointing to the changed hunk so the gate keeps the regression in diff scope instead of downgrading it as `outside_diff_preexisting`. Deleted/renamed file anchors are verified against the `--diff-base` pre-image via git rather than blindly failing as absent.
- Recommended structured fields: `category` (e.g. `security`, `data_loss`, `trust_boundary_violation` for skipped auth/tenancy/sandbox/signature/redaction only, `uncapped_spend`, `broken_cli_contract`, `correctness`, `concurrency`, `edge_case`, `hardening`, `test_gap`, `style`) and calibrated `confidence` (1–10; reserve 10 for directly proven runtime crashes, security/trust-boundary violations, data loss, or failing tests; 9 for verified code-traced core runtime, silent wrong behavior, or API/contract bugs on normal/common inputs; 7–8 for uncertain/speculative bugs or edge cases).
- Optional: `blocking` (`false` keeps non-forced findings non-blocking), `specialist`, `fix`.
- Deterministic non-P0 confidence floor & gate-computed P0 exemptions: any surviving non-P0 `CRITICAL` candidate with explicit `confidence < 9` (7–8) downgrades cleanly to `MEDIUM` (`downgraded: below_blocking_confidence_floor`) without dropping it; `confidence: 9` and `10` non-P0 blockers stay `CRITICAL`, and omitted `confidence` is left unchanged. Confirmed P0 blockers (skipped auth/tenancy/sandbox/signature checks, injection, secret/credential leaks, destructive persistent user/DB/file data loss, fatal process crash/OOM/deadlock, uncapped spend, or broken test/build) are computed strictly inside the gate from verified category/evidence signals (any model-supplied `forced_critical` boolean is ignored) and stay `CRITICAL` at `confidence >= 7`.
- Output buckets: verified blockers print as `[CRITICAL]`; high-confidence checklist-schema CRITICALs missing only parent verification fields print separately under `[NEEDS_EVIDENCE]` so specialist secret/bug catches are never buried as informational; banned-class and confidence-floor downgrades print `downgraded: <reason>`; dropped candidates print `Dropped: N (...)`; unparseable JSON exits non-zero.
