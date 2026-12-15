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
bounced back to the plan and stays `pending` until sharpened.