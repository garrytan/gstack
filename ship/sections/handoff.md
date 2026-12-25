<!-- AUTO-GENERATED from handoff.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Step 18-H: Handoff without a PR (automation lanes)

Replaces the pr-body section when the run must not open a PR (`--no-pr`, an
automation lane, an unattended parent said so). Nothing here publishes. What an
unattended run may do is docs/unattended.md#what-an-unattended-session-may-do.

1. Find the issue links (with the pr-body section's Issue links flags; ask nothing):
   ```bash
   ~/.claude/skills/gstack/bin/gstack-issue-links --base <base> --out .gstack/tmp/issues.json
   ```
2. Send the completion message, identifiers first, in this order: `branch:` and `sha:` (`git rev-parse HEAD`),
   pushed or `not pushed`; `tests:` Step 16's pass, fail and skip counts per lane, naming `requires-remote` lanes;
   `undo:` Step 9's harm a revert won't undo, or how to undo the change; `inputs:` the plan or issue, the base SHA and the spend
   cap; `before/after:` one row per claimed metric, measured on base and on this
   SHA with the command used; `escalation:` the one condition that stops the merge
   (a `requires-remote` lane, an open gate finding, an unverified claim) or `none`.
   `issues:` its lines, unpromoted candidates and lookup failures.
   Full thread ids (`jam_…`) cross-thread.
3. Skip Steps 19 and 21. Run Step 20 with `"version":null` when NO_VERSION applied, then
   Step 22.

### Multi-lane runs

Lanes push a WIP commit after each step and gate a pushed SHA.
