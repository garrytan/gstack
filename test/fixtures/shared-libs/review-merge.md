### Step 4.6: Collect and merge findings

Follow these stages in order. Validate core and specialist findings alike, but keep
their source labels: specialist scoring is not the final review's defect count.

#### 1. Parse outputs

After specialist attempts settle, collect their outputs, tagged by actual source.
`NO FINDINGS` is a completed, clean result, never a failed reviewer. Otherwise parse
each JSON line and skip invalid lines. Missing or unusable output is incomplete
coverage, not an empty success. Keep each specialist's returned findings for activity stats.

#### 2. Validate severity

For core and specialist findings with `"severity":"CRITICAL"` and `"advisory":true`,
remove `advisory` and retain its `CRITICAL` severity. Treat these as defects before
identity, merging, counting, scoring or Fix-First. Never downgrade severity to make
advisory metadata consistent. Valid INFORMATIONAL advisories remain advisory in
every category, including simplification.

#### 3. Identify and merge

Partition defects and advisories BEFORE grouping by fingerprint. Never merge a
defect with advice, even on a supplied-hash collision. Neither higher-confidence
advice nor a prior skipped extraction may replace, downgrade or suppress a defect.

Compute identities for both core and specialist findings:
- Shared-code advice (category `shared-libs` or fingerprint prefix `shared-libs:`):
  call installed `sharedLibsFingerprint` from `~/.claude/skills/gstack/lib/review-evidence.ts`
  with `evidence_paths` and `helper_target` as literal JSON on stdin, as in the core pass;
  never trust a supplied hash or generate one yourself. Missing/malformed metadata
  cannot deduplicate or reuse a saved decision.
- Other findings: use supplied `fingerprint`, else `{path}:{line}:{category}`
  or `{path}:{category}` when no line exists.

Within the specialist list, merge matching identities in the same partition: keep
the highest confidence and all source names. Confirmation by distinct specialists adds +1 (cap at 10) and `MULTI-SPECIALIST CONFIRMED ({specialist1} + {specialist2})`.
Core findings never earn a specialist confidence boost. Preserve `advisory`,
`evidence_paths` and `helper_target` through every merge.

#### 4. Lead judgment

Reviewers fill the space they are given. Before a merged finding counts, the
parent reads it and drops or downgrades it on these grounds, saying so:
- **Nit gravity.** A reviewer whose whole return is style, naming and preference
  found nothing; say so and count no defect.
- **Hypothetical, not actual.** A defect names the call site or input that reaches
  it; one that does not is a note until someone traces it.
- **Structure for a case that does not exist.** Advice to abstract, generalize or
  guard a path nothing takes is advisory.
- **A different design is not a defect.** "I would have done it differently" with
  no failing case is dropped.
- **Missing context.** A finding that assumes a rule the repository documents
  otherwise is dropped with the pointer.
- **On record.** A class `docs/review-policy.md` rules below the floor is a note,
  named by its ruling.
- **Concrete-harm bar.** Asking for a block or discretionary recheck requires explaining concretely (1) what can break for whom, (2) how this change causes it, and (3) evidence (test or code path) — or what specific unresolved risk the next check settles; speculation, duplicates, and preferences do not block or trigger automatic restarts.
Independent agreement between reviewers is the strongest signal (the
`MULTI-SPECIALIST CONFIRMED` boost records it). A reviewer that
returned `NO FINDINGS` was right until a traced defect says otherwise.

#### 5. Apply specialist confidence gates

- Confidence 7+: show normally in the findings output
- Confidence 5-6: show with caveat "Medium confidence — verify this is actually an issue"
- Confidence 3-4: move to appendix (suppress from main findings)
- Confidence 1-2: suppress entirely

Core findings keep the core Confidence Calibration gates.

#### 6. Score and present specialists

Only specialist findings enter this header and `quality_score`; core findings do not.
Use the merged NON-advisory specialist findings for both counts and score;
the header's N is X + Y, so advisory findings never add to it:
`quality_score = max(0, 10 - (critical_count * 2 + informational_count * 0.5))`
Cap at 10 and retain for the review-log entry in Step 5.8. These are not final unresolved-defect totals.
Print only this block: the stage 7 activity object and `test_stub` bodies are log and Fix-First data.
Validated `"advisory": true` findings and optional nits from any source are excluded from score,
header, unresolved-defect totals and clean-status blockers. Show them separately as note-only
(never auto-applied, never interactive ASK, never a blocker or Pass-2 trigger). Real defects follow normal Fix-First.

```
SPECIALIST REVIEW: N findings (X critical, Y informational) from Z specialists

[For each finding, in order: CRITICAL first, then INFORMATIONAL, sorted by confidence descending;
 advisory findings last, each rendered with an [ADVISORY] label in place of the severity]
[SEVERITY] (confidence: N/10, specialist: name) path:line — summary
  Fix: recommended fix
  [If MULTI-SPECIALIST CONFIRMED: show confirmation note]

PR Quality Score: X/10
```

**Simplification footer (after the score line):**
- If the simplification specialist was dispatched and returned findings, sum
  their `lines_removable` values and print: `net: -N lines possible` (omit
  findings without the field from the sum).
- If it was dispatched and returned NO FINDINGS, print:
  `Simplification: lean already — nothing to cut.`
- If it was not dispatched, print neither line.

Core shared-code savings never enter this footer; explain any overlap once in the core proposal.

#### 7. Save specialist activity

Compile a `specialists` object for the review-log entry in Step 5.8.
For DIFF_LINES < 50, keep `specialists: {}` (or `state-machines` alone when it dispatched); do not manufacture per-specialist scope records. For single-pass-inline small low-risk diffs (< 100 prod lines, < 500 total), keep `specialists: {}`. Otherwise record each considered specialist (testing, maintainability, security, performance, data-migration, api-contract, design, simplification, state-machines, cross-cutting):
- If dispatched: `{"dispatched": true, "findings": N, "critical": N, "informational": N}`
- If skipped by scope: `{"dispatched": false, "reason": "scope"}`
- If skipped by gating: `{"dispatched": false, "reason": "gated"}`
- If not applicable (e.g., cross-cutting not activated): omit from the object

Count only findings that specialist actually returned, before deduplication.
Advisory findings COUNT in the stats `findings` field, not its defect counts.
Include Design despite its different checklist. Preserve dispatch/failure status:
zero returned findings from a failed attempt is not a clean review.

#### 8. Hand off to Fix-First

Send these findings to Step 5 Fix-First alongside the CRITICAL pass findings from Step 4.
Consolidate equivalent shared-code advice under the core proposal, retaining all
sources and counting overlapping savings once. Keep actual specialist stats;
core-only advice must not create a specialist dispatch or finding.
Normal AUTO-FIX/ASK rules apply to real defects; advice and optional nits stay note-only (never auto-edited or ASK-prompted). Missing coverage still blocks
completion. Advice never permits edits while readers are active or replaces a required review.

---

