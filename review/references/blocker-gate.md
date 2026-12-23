# Blocker Gate & Calibration Reference

Lazy reference for `/review`. Load when calibrating borderline blocking calls, deduplicating findings, or structuring advisory continuation judgment.

## Symmetric Severity Calibration (CRITICAL vs INFORMATIONAL)

- **`CRITICAL`:** any verified credible hard-blocking defect with on-disk `path:line`, reachable trigger, and failure mechanism — catastrophic or one-way harm (data/state corruption or loss, intrusion, security/privacy/authority breach, skipped auth/guard/validation/safety check, broken tests/install/invariants, crash/unhandled production outage, race/TOCTOU corrupting state, resource/process leak threatening availability, or broken API/CLI contract). A severity label alone never vetoes release: bounded reversible non-security behavior bugs (such as isolated wrong output with a clean rollback) do NOT automatically hard-block — apply the hard-block vs ship-with-known-issues rule below instead of forcing a release veto.
- **`INFORMATIONAL` (`blocking: no`, note-only):** lower-impact real defects, bounded reversible non-security quirks, 5–6 medium-confidence code-traced caveats, docs/comment polish, and advisory simplification (never triggers edits, pushes, or extra passes). Drop unanchored guesses; never promote style/naming/doc nits, speculative "what if" claims, defensive-null paranoia when callers/types narrow the value, or invented tool restrictions to `CRITICAL`. Exceptions that ARE blocking: a reachable caller in the repo passes the bad/null shape today causing an outage, corruption, or breach (cite caller `path:line`), or a concrete credential leak, unauthorized public exposure, data loss, opt-out skip, or availability loss.
- **Always-blocking verified classes (when all 4 gates pass):**
  - Data loss, trust-boundary violation, or uncapped spend.
  - Silent safety or upgrade-gate skips: silently skipping, weakening, or failing open past a safety, confirmation, preflight, version/upgrade, or integrity check.
  - Broken CLI flag, argument, or exit-code contracts: ignoring/misparsing documented flags, breaking argument semantics, or returning `0`/wrong exit code on failure.
- **Hard-block vs ship with known issues (`docs/review-policy.md`):** credible catastrophic or one-way harm (data loss, intrusion, security/privacy/authority breach, or enabling them — even if rare), broken tests/install/invariants, unreadable/tampered evidence, protected-gate failure, or reopened real harms ALWAYS hard-block shipment. For bounded reversible non-security behavior bugs, weigh impact, frequency, detectability, rollback, and delay vs `main`, record and assign follow-up, and ship with known issues; severity words alone never veto release when recorded as an authorized nonblocking note (`blocking: false`, `action: "noted"`, kept visible in `findings` and `nonblocking_notes`).
- **Read-only sandbox:** mechanically code-traced hard-blocking defects stay `CRITICAL` even when tests cannot run; drop or downgrade only unverified hypotheses (still apply the hard-block vs ship-with-known-issues rule for bounded reversible non-security bugs).

## 4-Gate Evidence Bar & Self-Verification

Mark a finding `CRITICAL` (and hard-blocking only under the hard-block classes above) ONLY when all 4 hold: (1) exact `path:line` anchors on primary and every secondary affected file (never emit file-only citations); (2) verbatim on-disk source quote at each cited line (drop immediately if absent on disk); (3) concrete reachable trigger and step-by-step execution trace; (4) caller/validator/guard/framework check confirming nothing prevents it. Before reporting, re-read every cited `path:line` (drop failed premises) and collapse duplicate root causes across passes into ONE canonical finding with inline secondary anchors `(also: caller.ts:18)` and merged attribution (`confirmed by: cross-cutting+outside-voice`).

## Advisory Review-Continuation Control (3 Questions)

Base continuation judgment strictly on observed evidence as of the current pass — never speculate beyond verified facts, and NEVER collapse these three independent questions into one decision:

1. **Continue targeted repair?** (`continue_repair`: `"yes" | "no" | "abstain"`) — `"yes"` to continue repairing concrete open defects; `"no"` when clean or when to halt/rescope; `"abstain"` if critical evidence is missing.
2. **Commission another broad review?** (`schedule_broad_panel`: `"yes" | "no" | "abstain"`) — `"yes"` ONLY if another broad multi-reviewer sweep (`>=3` reviewers / full pass) is warranted now; `"no"` if targeted repair, fix-check, stopping, or shipping is better; `"abstain"` if missing evidence prevents deciding.
3. **Safe AND authorized to ship?** (`release_authority`: `"authorize_ship" | "hold" | "block_unsafe" | "abstain"`) — `"authorize_ship"` ONLY with zero confirmed blocking defects AND fresh verified exact-head checks; `"hold"` when open defects or pending targeted checks remain; `"block_unsafe"` on an unmitigated safety/security/data-loss/regression hazard or unverified gate skip; `"abstain"` when critical release evidence is missing or stale.

Structured JSON output fields (emit in the advisory/continuation summary only — never pipe into `gstack-review-precision gate` candidate JSONL or `gstack-review-log` findings; nothing parses `release_authority` as ship permission; preserve all):
- `continue_repair`, `schedule_broad_panel`, `release_authority`
- `concrete_next_action`: 1–2 concise sentences naming the exact next engineering action
- `smallest_discriminating_test`: single smallest targeted test, command, reproducer, or fix-check resolving open uncertainty (or `"none"` if verified clean at HEAD)
- `defect_origin_assessment`: `"predominantly_newly_discovered_preexisting" | "predominantly_fix_induced_or_reopened" | "mixed_with_net_progress" | "unchanged_stalled_loop" | "zero_open_defects" | "insufficient_evidence"`
- `evidence_changed_summary`: 1 concise sentence stating what concrete evidence changed or stayed unchanged since the prior pass
- `uncertainty_or_missing_evidence`: array of specific missing/unverified evidence items (or `[]`)
- `stop_or_escalate_reason`: `null` unless `continue_repair == "no"` for halt/rescope or escalating on `block_unsafe`/`abstain`, else concise reason

**Strictly advisory:** This structured judgment carries **NO autonomous ship authority** and **NO autonomous stop authority**. Independent exact-head checks, CI, review-plan stop gates, and explicit human holds remain binding.

### Advisory Convergence & Rethink Guidance

As fixes converge, narrow rechecks to the fix and affected behavior. If the same root cause recurs AND fixes keep adding exceptions (often visible by rounds 4–6), stop patching: trace the failing cases and simplify or replace the design while keeping regression tests. Past ten, challenge the design unless concrete risks are shrinking; a count alone never forces another review, rewrite, or merge.

Applies across pre-PR and PR review passes without adding any round counter, ledger, form, hard stop, or safety waiver; required coverage, CI, genuine safety blockers, and ship authority stay intact.

## Executable helper

Required whenever `CRITICAL >= 1`: pipe candidate JSONL into `~/.claude/skills/gstack/bin/gstack-review-precision gate --repo . [--read-only] --format text` (skip when `CRITICAL == 0` / `NO FINDINGS` or in stripped bundles).

Example (1 JSON object per line):
`{"path":"src/file.ts","line":42,"severity":"CRITICAL","summary":"...","quote":"<verbatim line>","trigger":"<reachable input>","executionTrace":"<step-by-step path>","caller_guard_checked":true,"confidence":9}`

- Required: `path` (`file`, `file_path`, `filePath`), `line` (1-based int), `severity` (`CRITICAL` | `INFORMATIONAL`), `summary` (`claim`, `title`, `description`, `issue`, `message`).
- Required for `CRITICAL`: `quote` (`verbatim_quote`, `verbatimQuote`, `snippet`, `excerpt`, `code`), `trigger`, `executionTrace` (`execution_trace`, `trace`, `evidence`), `caller_guard_checked: true` (`callerGuardChecked`, `callers_checked`, `callersChecked`, `checked_callers`, `verified_callers`), `confidence >= 7`. Canonical keys take precedence over aliases.
- Optional: `secondaryPaths` (`secondary_paths`), `category`, `specialist`, `fix`. Buckets: `[CRITICAL]`, `[NEEDS_EVIDENCE]`, `downgraded: <reason>`, `Dropped: N (...)`; unparseable JSON exits non-zero.
