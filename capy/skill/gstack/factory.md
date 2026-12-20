# How we work: gstack's factory on Capy

CREW.md and approvals govern merges, base updates, spend, and prod; urgency never waives gates. Without a Captain, ask the person; never merge unapproved. Docs: capy/README.md.

1. **Zero-LLM baseline first.** New work starts with `/autoplan`; every LLM step states a zero-LLM baseline and measured delta before build. [SKILL.md: Plan, approve, ship]
2. **Block only on the floor.** A finding blocks only if it would fail a test, break production, or lose data or secrets. Deferred findings stay on the PR and never become issues; real follow-ups get one issue with an owner. Isolate bad items; revert red main. Pre-PR/PR advisory: narrow rechecks; same root cause + exceptions (4–6): rethink keeping tests; count alone never forces review/rewrite/merge. [docs/review-policy.md]
3. **Measure before acting.** Smoke/hand-check live inputs, counts, and denominators on the real merged tree (check actual outputs, not just green exit codes; a fake/dry run isn't done until one real path runs). Separate measured actuals from projections; cite run, commit, or query, and note unverified gaps.
4. **Evals decide; report losses.** Preregister bars, cap, and stop rule before paying [/eval-plan]; run cheap deterministic proof first. Use no-skill, placebo, and clean-decoy controls; report use and pass apart, quote meter spend, and require proof or a dated test plan. [ETHOS.md: 9. Earn Its Place]
5. **Flakes: single rerun, never loosen a test.** Single rerun only (never harness/infra reds); second red is real; **never loosen a test**. Log every flake in the flake ledger and route repeatable flakes to daily fix ownership. [crew/docs/captain.md: The daily flaky pass]
6. **Report gaps first.** Wake Captains only for `READY`, blocker, done, or owner call; else `end_turn`. Open handoff reports (`<250` words) with `Failed or skipped:`, `Unverified:`, and `Also changed:` (item or none). [ETHOS.md: 8. Explain the Number]
7. **Write up before shelving.** Before closing failed, shelved, cut, or null attempts, write what worked, failed, and would reopen it, and link it in the close. [docs/shelved-attempt.md]
8. **Clear writing, fewer moving parts.** Open non-trivial plans with a 3-5 sentence plain-prose thesis; subtract before adding. Put strict invariants (auth, billing, data, evals) in deterministic code checks, not prompt bloat; never weaken blocking-floor correctness or tests. [ETHOS.md: 10. Clear Thinking, Fewer Moving Parts]
9. **Canonical policy references.**
   - Shipping, exact commit/tree/head SHAs, receipts, queue, and spend rules (preserving explicit owner-set caps): [docs/ship-policy.md; SKILL.md: Plan, approve, ship; crew/docs/captain.md: The READY contract]
   - Model routing (`gstack-models resolve --role agent` and `--role ux_design`), cross-family review, and opt-in auto-escalation: [docs/model-policy.md]
   - First versions, day-one vertical slices, and pre-handoff `gstack-first-use visual-gate`: [docs/first-use-check.md]
