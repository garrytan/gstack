<!-- AUTO-GENERATED from fix-loop-and-report.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
# Fix what you found



One finding at a time, highest severity first:

1. **Find the cause.** Reproduce it with the smallest steps. A broken environment or an unclear requirement is not a reason to edit.
2. **Write a regression test and see it fail** for this bug, not for a bad fixture or import. Match 2-3 nearby tests, extend one that covers the boundary, and use the repository's own test command. With no test framework, Read `sections/test-bootstrap.md` (browser apps only). A CSS-only fix may rely on browser evidence. Never change CI configuration or weaken an existing test.
3. **Make the smallest fix.** Edit only the files that cause it.
4. **Test again:** the regression test, the original steps and a nearby normal flow. For a browser bug, Read `sections/browser-verify.md`. If it still fails, find out why before you try again; undo a fix that isn't getting closer.
5. **Commit** only that fix and its test: `git add <those files>`, then `git commit -m "fix(qa): ISSUE-NNN — short description"`.

**Test value bar.** Before writing or proposing a test, the reproduced bug already answers what it protects and what makes it fail; also answer:

1. Why does existing coverage not already catch that? Prefer adding a row to an existing table-driven test or shared fixture over a near-duplicate.
2. Does it need a production seam (export, flag, wrapper, injection hook) that no production caller needs? If yes, test at the real boundary instead.

Value card: `Value: protects=<...>; fails_when=<...>; why_new=<...>; seam=none; no_claim=<...>` (seam: `none` or its name; `no_claim`: one sentence on what green does not prove and which fixtures or mocks stand in for what, e.g. `no_claim=provider acceptance (mocked provider; unit only)` or `no_claim=none beyond protects`; it never waives a required live check); each field at most 160 UTF-8 bytes here (clamp to 157 plus `...`; written JSON keeps full values). Put it in the report. A missing upstream card never blocks: derive it; ignore unknown fields.

Example: Value: protects=refundPayment rejects an empty reason; fails_when=the reason guard is removed or inverted; why_new=billing.test.ts covers processPayment only; seam=none; no_claim=provider acceptance (mocked provider; unit only)
Rejected (covered_elsewhere): "checkout renders"; checkout.e2e.ts:15 covers it, so extend that test.

Call each finding **verified** (step 4 passed), **best-effort** (partly checked), **reverted** (you undid your fix; keep the failing test and its evidence) or **deferred**. Undo only this run's edits. Never discard the user's changes.

**STOP and ask** after two reverts, after an edit outside the finding, or when only low-severity work is left. When in doubt, ask.

## When you're done

Run the main flows and every fixed finding again; a check that couldn't run doesn't count as passed. Add to the report: what each fix changed, its commit, its test and what is deferred. If `TODOS.md` exists, add what's deferred and mark what's fixed.


