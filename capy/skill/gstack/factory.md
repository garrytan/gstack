# How we work: gstack's factory on Capy

CREW.md/approvals govern merges, spend, and prod; urgency never waives gates. Whoever writes a change lands it once the owner allows it. Docs: capy/README.md.

1. **Zero-LLM baseline first.** Start new work with `/autoplan`; each LLM step states a zero-LLM baseline and measured delta first. [SKILL.md: Plan, approve, ship]
2. **Block only on the floor.** A finding blocks only if it would fail a test, break production, or lose data or secrets. Hard-block credible catastrophic/one-way harms (data loss, intrusion, privacy/authority breach), tampered evidence, protected gates, or reopened harms; reversible non-security bugs ship with known issues as visible authorized nonblocking notes (severity word alone never vetoes), honoring verified interactive acceptance while refusing bare `kept`/unattended/missing evidence. Deferred findings stay on the PR and never become issues; follow-ups get one issue with an owner. Isolate bad items; revert red main culprits. Pre-PR/PR advisory: narrow rechecks; same root cause+exceptions (4-6): rethink w/ tests; >10 challenge unless risks shrink; count alone never forces review/rewrite/merge. [docs/review-policy.md]
3. **Measure before acting.** Smoke/hand-check live inputs, counts, and denominators on the merged tree (actual outputs, not just green exit codes; run one real path). Separate measured actuals from projections; cite run/commit; note gaps.
4. **Evals decide; report losses.** Preregister bars, cap, and stop rule [/eval-plan]; cheap deterministic proof first; no-skill, placebo, and clean-decoy controls; split use/pass, quote spend, require proof or test plan. [ETHOS.md: 9. Earn Its Place]
5. **Flakes.** Single rerun only (not infra reds); second red is real; **never loosen a test**. Log it; fix the worst repeat first. [crew/docs/captain.md: The daily flaky pass]
6. **Report gaps first.** Wake Captains for a blocker/done/owner call; else `end_turn`. Open handoffs (`<250` words): `Failed or skipped:`, `Unverified:`, `Also changed:`. [ETHOS.md: 8. Explain the Number]
7. **Write up before shelving.** Record what worked, failed, and reopens shelved/cut/null attempts; link on close. [docs/shelved-attempt.md]
8. **Clear writing, fewer moving parts.** Start plans with a 3-5 sentence plain-prose thesis; subtract first. Enforce auth/billing/data/evals in deterministic code checks, never weaken floor/tests. [ETHOS.md: 10. Clear Thinking, Fewer Moving Parts]
9. **Canonical policy references.**
   - Shipping, exact commit/tree/head SHAs, receipts, queue, and spend rules (preserving explicit owner-set caps): [docs/ship-policy.md; SKILL.md: Plan, approve, ship; crew/docs/captain.md: Direct land]
   - Model routing (`gstack-models resolve --role agent` and `--role ux_design`), cross-family review, and opt-in auto-escalation: [docs/model-policy.md]
   - First versions, day-one vertical slices, and pre-handoff `gstack-first-use visual-gate`: [docs/first-use-check.md]
