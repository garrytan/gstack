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

## tasks.json

The canonical task list, written at preflight and ticked as tasks complete.

```json
{
  "run_id": "20260101-120000-example",
  "plan_source": "docs/designs/example.md or the /autoplan artifact",
  "tasks": [
    {
      "id": "T1",
      "description": "one line: what the task does",
      "acceptance_criteria": ["testable criterion 1", "testable criterion 2"],
      "deps": ["T0"],
      "status": "pending",
      "commit": null,
      "files": ["src/path.ts", "test/path.test.ts"]
    }
  ]
}
```

- `status` transitions: `pending → spec` (test frozen) `→ impl` (green + gates)
  `→ gated` (negative control passed) `→ committed`.
- `files` is the task's declared scope. A change outside it is deviation trigger (b) —
  halt-and-escalate, do not widen silently.

## receipts/<task-id>.json

One receipt per committed task. Hard rule 4: the next task does not start until this
is written.

```json
{
  "task_id": "T1",
  "red_commit": "sha — test authored from criteria and watched to fail",
  "green_commit": "sha — implementation passes the frozen test",
  "gates": {
    "typecheck": "pass",
    "tests": "pass",
    "slop_diff": "pass"
  },
  "negative_control": {
    "recipe": "the mutation the spec hat authored, in plain terms",
    "red_confirmed": true,
    "restored": true
  },
  "commit": "final atomic commit sha",
  "verified": null
}
```

- `gates.slop_diff` is `pass` only when `slop-scan` actually ran and returned valid
  output with zero findings on the changed files. A missing tool or invalid JSON is
  `fail` (gates fail closed), never a silent `pass`.
- `verified` stays `null` until the receipt verifier re-checks it; it then records
  `pass` or the finding.

## run-log.md

A human-readable narrative — one line per state transition, newest last:

```
2026-01-01T12:00:00Z T1 pending→spec: froze test/path.test.ts from criteria; watched it fail
2026-01-01T12:04:10Z T1 spec→impl→gated: green; typecheck/tests/slop_diff pass; negative control red-confirmed then restored
2026-01-01T12:05:00Z T1 gated→committed: abc1234
```

Keep it append-only; it is the audit trail a reviewer or a future session reads first.