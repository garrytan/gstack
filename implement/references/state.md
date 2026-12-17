# /implement run state and receipts

Durable state for one run. It lives outside the repo so it survives sessions and a
crash loses no progress; receipts reference repo commits, state references those shas.
This is the seed for a later resume-anywhere phase — v1 writes state a future session
can read, it does not yet orchestrate resuming.

## Location

```
$GSTACK_STATE_ROOT/projects/$SLUG/implement-runs/$RUN_ID/
```

- `GSTACK_STATE_ROOT` — `"$GSTACK_ROOT/bin/gstack-paths" --get GSTACK_STATE_ROOT`.
- `SLUG` — `"$GSTACK_ROOT/bin/gstack-slug" --get SLUG`.
- `RUN_ID` — one per plan execution; use `<YYYYMMDD-HHMMSS>-<feature-slug>` so runs
  are sortable and distinct. Create the dir and `receipts/` before the first task.
- Dispatch mode adds `briefs/` (the mechanically rendered child briefs) and
  `reports/` (the children's returned reports, saved verbatim) beside them —
  the run state stays the single durable record either way.

## tasks.json

The canonical task list, written at preflight and ticked as tasks complete.

```json
{
  "run_id": "20260101-120000-example",
  "mode": "dispatch | pruned",
  "plan_source": "docs/designs/example.md or the /autoplan artifact",
  "gates": {
    "typecheck": "mypy src/ (resolved at preflight; or n/a with the reason)",
    "tests": "pytest test/test_parser.py",
    "slop_lint": "n/a — the project has no linter gate"
  },
  "behavioral_promises": [
    {
      "id": "P1",
      "promise": "an acknowledged exchange order is never released, retried or double-written",
      "tasks": ["T2", "T23"],
      "closure_test": "test/promises/acknowledged_order.test.ts",
      "closure_verified_at": null
    }
  ],
  "tasks": [
    {
      "id": "T1",
      "description": "one line: what the task does",
      "acceptance_criteria": ["WHEN <input> THEN <observable outcome>", "..."],
      "traceability": "the plan section or story this task implements",
      "deps": ["T0"],
      "status": "pending",
      "commit": null,
      "files": ["src/path.ts", "test/path.test.ts"],
      "repair_of": null,
      "consolidates": null
    }
  ]
}
```

- `acceptance_criteria` are scenario-shaped (see `preflight.md`); the decomposition
  gate rejects a task with none.
- `traceability` links the task to the plan artifact — every task cites what it
  implements; a task that cites nothing is decomposed wrong.
- `files` is the task's declared scope; the SPEC phase freezes only tests that can
  go green inside it. A change outside it is deviation trigger (b) — halt-and-
  escalate, do not widen silently.
- `status` transitions: `pending → spec` (test frozen) `→ impl` (green + gates)
  `→ gated` (negative control passed) `→ committed`.
- `gates` is the project's own commands, resolved at preflight (checklist in
  `references/preflight.md`); each receipt records what its task actually ran.
- `behavioral_promises` is the preflight promise inventory: every behavioral promise
  the plan makes, each with the task ids whose criteria enforce it and the closure
  test that proves it across the cumulative tree. The closure test is written by the
  first task that enforces the promise and extended by every repair of it — it
  enumerates the consumers of the cumulative tree, not the ones one task happened to
  touch. `closure_verified_at` is set at run-end validation: the head sha the closure
  test ran green at. The run cannot emit its final Result line over an open promise.
- `repair_of` — set on a decomposition-repair task that repairs an existing promise:
  the promise id it repairs. The decomposition gate counts repairs per promise; from
  the third repair on, a pointwise guard fails the gate — the task must be a
  consolidation (`consolidates`), not another path-local guard.
- `consolidates` — set on a task that collapses a promise's enforcement into a single
  chokepoint (one predicate every consumer consults) and extends the promise's closure
  test to enumerate every consumer. Mandatory for a third+ repair of the same promise;
  it is also the shape a run-end closure failure takes its repair in.
- `mode` — `dispatch` when the run's tasks execute in fresh sub-agent contexts
  (see the skill's separate-context section), `pruned` when one session runs
  the cycle with the pruning discipline. Resolved at preflight, recorded here;
  a dispatch fallback to `pruned` is recorded as the change, loudly.

## receipts/<task-id>.json

One receipt per committed task. Hard rule 4: the next task does not start until this
is written **and validates**.

```json
{
  "task_id": "T1",
  "red_commit": "sha — test authored from criteria and watched to fail",
  "green_commit": "sha — implementation passes the frozen test",
  "gates": {
    "typecheck": { "command": "the resolved typecheck command, or n/a with the reason", "result": "pass" },
    "tests": { "command": "the task's test command", "result": "pass" },
    "slop_lint": { "command": "slop-scan of the task's working-tree files (staged, unstaged, untracked), the project's linter, or n/a with the reason", "result": "pass" }
  },
  "negative_control": {
    "recipe": "the mutation the spec hat authored, in plain terms",
    "red_confirmed": true,
    "restored": true
  },
  "criterion_fidelity": [
    {
      "criterion": "the acceptance criterion, verbatim",
      "enforcing_test": "the test (file + name) that enforces it",
      "fails_when_broken": "how that test fails if the criterion is violated"
    }
  ],
  "commit": "final atomic commit sha",
  "verified": null
}
```

- `criterion_fidelity` is the dual of `negative_control`: the control proves the
  test bites a broken implementation; fidelity proves the test encodes its
  criterion — a test that stays green while its criterion is broken does not
  encode it. One entry per acceptance criterion, no gaps. Criteria containing
  "each", "all", or "every" cite a completeness assertion (discovered count or
  enumerated set equals expected), never threshold coverage ("at least N"),
  which licenses the silent skip the criterion forbids.

- Each gate records the command it ran and a result: `pass`, `fail`, or `n/a` with
  the reason. A gate the project has is `fail` — never a silent `pass` — when its
  tool is missing or its output invalid; in a gstack checkout `slop_lint` is `pass`
  only when `slop-scan` actually ran and returned valid output with zero findings
  on the changed files. A gate role the project genuinely lacks is `n/a` with the
  reason, recorded in every receipt — never silent, never a vacuous pass.
- `red_commit` is the committed frozen-test state: its tree contains the test
  file(s), no implementation, and fails. `green_commit` is the implementation
  commit. The two commits are the task's unit — one combined commit cannot
  satisfy both fields, so never fold them.
- `verified` stays `null` until the receipt verifier re-checks it; it then records
  `pass` or the finding.

## Receipt validation (at COMMIT, before the next task)

The validation checklist lives in `sections/validation.md` — the rendered runtime
contract. In short: the receipt must parse (an unescaped backslash is the classic
failure), carry the required fields with the right shape (`gates.tests.result` =
`pass`; partial-green is not a result that exists; `criterion_fidelity` covers
every criterion with quantifiers enforced by completeness assertions), and its
shas must exist in the repo. Validate before ticking the task; a receipt that
drifts from the schema fails validation — fix the receipt, do not relax the check.

## run-log.md

A human-readable narrative — one line per state transition, newest last:

```
2026-01-01T12:00:00Z T1 pending→spec: froze test/path.test.ts from criteria; watched it fail
2026-01-01T12:04:10Z T1 spec→impl→gated: green; typecheck/tests/slop_lint pass; negative control red-confirmed then restored
2026-01-01T12:05:00Z T1 gated→committed: abc1234
2026-01-01T12:20:00Z run-end: PROMISE_CLOSURE PASS — P1 closed at abc1234 (closure test green at head)
```

Keep it append-only; it is the audit trail a reviewer or a future session reads first.