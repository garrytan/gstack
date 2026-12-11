<!-- AUTO-GENERATED from browser-verify.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
# Browser repair verification

Use this section only for a browser defect. Re-run the original interaction and an
adjacent happy path. For exploratory runs, the Phase 5 evidence is the before (`issue-NNN-result.jpg` for an
interactive defect, the annotated `issue-NNN.png` for a static one); for worst-case runs (which skip exploratory Phase 5 and have no baseline score), compare the same fixture state and viewport width before and after against the worst-case pass screenshots/findings instead of requiring Phase 5 evidence or a score delta. Capture the after now.

Use the Phase 3 read/flow script in qa-patterns with `flow = true` for interaction bugs;
set its actions and waits to the original reproduction. For static defects use `flow = false`.
Keep the error hook, snapshot, console output and `GSTACK_STEP_OK` check. Run each flow
in one script from the affected URL; tabs do not survive the script.

Use fresh screenshot names, with `issue-NNN-after.jpg` for the result (add a suffix if it exists).
Read each `SAVED=` screenshot.
Compare the snapshot tree, `DIFF` and `CONSOLE_ERRORS=` with the before evidence.

## Per-requirement final-state check

Before marking a browser defect fixed, verify each requirement in the fix against
objective final state rather than narrative prose ("it worked", "looks fixed"):

| Requirement | Expected final state (DOM / API / network) | Observed value (`DIFF`, snapshot, status, or `CONSOLE_ERRORS=`) | Verdict |
|---|---|---|---|

- Every row needs a concrete observed value from the post-fix run (visible DOM text/state, HTTP status or response body, URL, or `CONSOLE_ERRORS=[]`), not a summary of actions taken.
- Any requirement lacking an observed final-state check stays `UNVERIFIED`, never `FIXED`.

On fallback, apply browser-setup's `$B` mapping to the same checks.
Functional repairs never load this section.
