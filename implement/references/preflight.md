# Plan-lint: the testable-acceptance-criteria preflight

The whole frozen-test mechanism assumes each task's acceptance criteria can become a
pass/fail test. Plan-lint verifies that **before** the run starts. A vague criterion
silently produces a meaningless frozen test — a rubber stamp that blesses whatever the
model wrote — which is exactly the slop `/implement` exists to prevent. Catching it at
preflight is cheap; catching it after a task is built on a guess is not.

## The testability checklist

A criterion is testable when you can write a specific assertion that passes or fails
without guessing intent. Check all four:

1. **Observable behavior.** It says what the system *does* — something a test can
   observe — not how it *feels*. "Works well", "robust", "clean", "fast" (unqualified)
   fail this.
2. **Falsifiable.** You can name a concrete case where the test FAILS. If you cannot
   imagine a failing case, the criterion is not testable.
3. **Concrete input/output.** Inputs, outputs, and the transformation are named or
   clearly implied. "Returns X for Y" is testable; "handles input correctly" is not.
4. **No hidden judgment.** Verifying it does not require a subjective quality call. If
   it does, either split it into objective sub-criteria or flag it for a human.

## Testable vs. not

| ❌ Untestable | ✅ Testable |
|---|---|
| "The CLI works well." | "The CLI exits 0 and prints the report to stdout on valid input; exits non-zero with a message on stderr on invalid input." |
| "Parsing is robust." | "`parse()` returns `null` for an empty string and throws `ParseError` on malformed JSON." |
| "It's fast." | "The query returns in under 100 ms for 10k rows." (a measurable bound) |
| "Good error handling." | "A 500 from the upstream API surfaces as a retryable error the caller can catch." |

Scenario grammar and the mechanical decomposition gate (validator script) live in
`sections/validation.md` — the rendered runtime contract. This file is the
repo-side extended doc for the judgment layer.

## What to do with an untestable criterion

- **Bounce it — never invent a meaning.** Do not guess intent and freeze a test on the
  guess; that manufactures the rubber stamp plan-lint exists to prevent.
- Ask the user to sharpen the criterion, or — if the plan is the only source and there
  is no one to ask — halt (this is deviation trigger (a): criteria untestable).
- Record the sharpened criterion in the task's `acceptance_criteria` (tasks.json)
  *before* the SPEC phase freezes a test from it.

## When plan-lint runs

Once, at preflight, over every task in the canonical list — before the first SPEC
phase. A task whose criteria pass plan-lint is eligible to run; one that does not is
bounced back to the plan and stays `pending` until sharpened. Re-run it (and the
decomposition gate — validator script in `sections/validation.md`) after any
amendment to `tasks.json`.

## Recording the promise inventory

The behavioral promises plan-lint surfaces (error semantics, compatibility
constraints, CLI/UX conventions, exported-API safety) are recorded in
`tasks.json` (`behavioral_promises`): each promise's id, its one-line statement,
the task ids whose acceptance criteria enforce it, and the closure test that will
prove it across the cumulative tree (`closure_verified_at` stays null until
run-end validation). The closure test is written by the first task that enforces
the promise and extended by every repair of it — it enumerates the consumers of
the cumulative tree, not the ones one task happened to touch. Run-end validation
re-runs each closure test at the run head before the final Result line, and the
family rule (a third+ repair of one promise must consolidate, never add another
pointwise guard) lives in `sections/validation.md`. A promise closed against a
stale consumer list is a false closure — the on-demand re-verifier re-runs the
closure test at the recorded sha and catches it.

## Resolving the project's gates

The per-task gates are the **target project's own** deterministic commands — never
another project's tooling. Resolve them once, at preflight, in this order; the first
match wins per gate role:

1. **The plan or task names them.** An approved plan that states the test or typecheck
   command is authoritative; record it verbatim.
2. **The project's own config.** Read the repo's manifests and CI: `package.json`
   scripts (bun/TS), `pyproject.toml` / `Makefile` / `tox.ini` / `setup.cfg` (Python),
   `Cargo.toml` (Rust), `go.mod` + `Makefile` (Go), CI workflow files. Map the three
   gate roles — typecheck, tests, slop/lint — to the commands the project actually
   defines.
3. **A gstack checkout.** The gstack repo itself: `bun run typecheck`, the
   project's test runner with the task's frozen test files run explicitly by
   path (a selection-based quick runner can exit green without running a newly
   frozen test), and the slop scan of the working tree's changed files
   (fail-closed on a missing or invalid `slop-scan`).

Record the resolved commands in the run state (`gates` in `tasks.json`) and use them
verbatim on every task. Rules:

- A role the project genuinely has no command for (a Python repo with no type
  checker, a repo with no linter) is `n/a` with the reason — recorded in every
  receipt, never silent and never a vacuous pass.
- A role the project has, whose command cannot run, fails closed and blocks the task.
- A stack you cannot resolve, or a command you would have to guess, is halt-and-ask —
  never substitute another project's tooling and never invent a command.