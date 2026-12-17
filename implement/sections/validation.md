<!-- AUTO-GENERATED from validation.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
# /implement validation contract

The mechanical gates of a run: the **decomposition gate** (before the first
task, and after every `tasks.json` write), **receipt validation** (at every
COMMIT), and **run-end validation** (promise closure, before the final Result
line). All fail closed. This file is the runtime contract — the installed
skill reads it from `sections/validation.md` relative to its SKILL.md
directory; it is self-contained by design.

## Scenario-shaped criteria

Every acceptance criterion is one condition and one observable outcome:

- **WHEN** <input/state/action> **THEN** <observable outcome> — "WHEN a line
  ends with CRLF THEN the output table aligns on escaped width"
- or a direct observable: **<unit> returns/exits/prints/raises/renders
  <observable thing>** — "`parse_rows()` returns None for an empty string"

One scenario = one assertion = one frozen test. The grammar OpenSpec's
requirement scenarios and Spec-Kit's user stories converged on, stripped to
what a test can assert. Vague criteria ("works well", "is robust") fail the
plan-lint judgment checklist and the mechanical check below alike.

## The decomposition gate

Fails closed on: a missing or empty `plan_source`; a task with no
`acceptance_criteria` or no `files` scope; a criterion with no observable
outcome (no WHEN…THEN pair and no observable verb); a dep naming no task in
the list; duplicate task ids; a task id that is not a safe path component
(brief and report files are named from it); a `repair_of` or `consolidates`
naming no behavioral promise; a third+ pointwise repair of one promise — the
gate forces consolidation from the third repair on.

Materialize and run (Python 3 is the most portable host; a `bun -e`/`jq`
equivalent must check the same fields):

```bash
python3 - "<run-state>/tasks.json" <<'PY'
import json, re, sys
doc = json.load(open(sys.argv[1]))
OBS = re.compile(r"\bWHEN\b.*\bTHEN\b|\b(returns?|exits?|prints?|writes?|raises?|throws?|renders?|errors?\s+(?:with|out|on|when|if)|emits?)\b", re.I)
errs = []
if not str(doc.get("plan_source") or "").strip(): errs.append("plan_source missing")
ids = [t.get("id") for t in doc.get("tasks", [])]
if len(ids) != len(set(ids)): errs.append("duplicate task ids")
for t in doc.get("tasks", []):
    tid = t.get("id", "?")
    if not re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]*$", str(tid)): errs.append(f"{tid}: task id is not a safe path component (letters/digits/._-, start alphanumeric)")
    if not str(t.get("description") or "").strip(): errs.append(f"{tid}: no description")
    ac = t.get("acceptance_criteria") or []
    if not ac: errs.append(f"{tid}: no acceptance criteria")
    for c in ac:
        if not OBS.search(str(c)): errs.append(f"{tid}: criterion not scenario-shaped: {str(c)[:60]}")
    if not t.get("files"): errs.append(f"{tid}: no files scope")
    for d in t.get("deps") or []:
        if d not in ids: errs.append(f"{tid}: dep {d} names no task")
promises = {p.get("id") for p in doc.get("behavioral_promises") or []}
repairs = {}
for t in doc.get("tasks", []):
    ro, cons = t.get("repair_of"), t.get("consolidates")
    if ro is not None:
        if not isinstance(ro, str) or ro not in promises: errs.append(f"{t.get('id','?')}: repair_of {ro!r} names no behavioral promise")
        else: repairs.setdefault(ro, []).append(str(t.get("id", "?")))
    if cons is not None and (not isinstance(cons, str) or cons not in promises): errs.append(f"{t.get('id','?')}: consolidates {cons!r} names no behavioral promise")
for pid, rids in sorted(repairs.items()):
    for tid in rids[2:]:
        t = next((x for x in doc.get("tasks", []) if str(x.get("id")) == tid), None)
        if not t or t.get("consolidates") != pid: errs.append(f"{pid}: repaired {len(rids)}x ({', '.join(rids)}) — {tid} must consolidate {pid} (consolidates field), not add another pointwise guard")
print("PLAN_LINT_VALIDATOR: " + ("FAIL" if errs else "PASS"))
for e in errs: print(" -", e)
sys.exit(1 if errs else 0)
PY
```

A FAIL halts the run: repair `tasks.json` from the plan (or ask), re-run until
PASS. Never proceed past a FAIL, and never edit the validator to make it pass.

## Receipt validation

Run at every COMMIT, before ticking the task in `tasks.json`. A receipt that
does not validate blocks the run like a red gate (hard rule 4).

1. **It parses** — `python3 -m json.tool receipts/<task-id>.json > /dev/null`.
   An unescaped backslash in prose is the classic failure; escape it or keep
   receipts ASCII-safe.
2. **Required fields** — `task_id`, `red_commit`, `green_commit`, `commit`
   (shas); `gates.tests.result` = `pass` (partial-green is not a result that
   exists — see the IMPL phase); `gates.typecheck` and `gates.slop_lint` =
   `pass` or `n/a` with the reason; `negative_control` with `recipe`,
   `red_confirmed: true`, `restored: true`; `criterion_fidelity` — one entry
   per acceptance criterion: the criterion, the test that enforces it, and
   how that test fails if the criterion is broken.
3. **The shas exist** — `git cat-file -e <sha>` for each recorded commit.
4. **The red commit carries the tests and fails on its own** —
   `git ls-tree <red_commit> -- <test file>` lists the frozen test file(s),
   and the implementation is not in it (`git diff --stat <red_commit>
   <green_commit>` shows implementation, not tests, changing). Then prove the
   failure mechanically: with a clean tree, record HEAD, `git checkout
   <red_commit>`, run the task's test command — the frozen tests must FAIL —
   and check the recorded HEAD back out. A red sha whose tests pass, or that
   were never run, fails validation: a test that never fails freezes nothing.
5. **Fidelity covers every criterion, quantifiers enforced completely** —
   a criterion with no `criterion_fidelity` entry fails validation. A
   criterion containing "each", "all", or "every" must cite a completeness
   assertion in its enforcing test — a count or enumerated set that fails
   when an input is silently skipped; threshold coverage ("at least N")
   fails: it licenses exactly the skip the criterion forbids.

A receipt that drifts from this contract (renamed fields, prose where a result
belongs) fails validation — fix the receipt, do not relax the check.

## Run-end validation (promise closure)

Run once, after the last task commits and before the run's final Result line.
Every behavioral promise must be closed at the run's head: for each promise,
run its `closure_test` with the project's own runner at the run head commit,
then record the head sha in the promise's `closure_verified_at` (tasks.json).
A closure test that enumerates consumers must enumerate the cumulative tree's
consumers — a promise closed against a stale consumer list is a false closure,
and the on-demand re-verifier (the closure test re-run at the recorded sha) is
what catches it.

Then materialize and run the shape check; it fails closed on a promise with no
declared closure test or no verification at the head:

```bash
python3 - "<run-state>/tasks.json" <<'PY'
import json, sys
doc = json.load(open(sys.argv[1]))
errs = []
for p in doc.get("behavioral_promises") or []:
    pid = p.get("id", "?")
    if not str(p.get("closure_test") or "").strip(): errs.append(f"{pid}: no closure test declared")
    if not str(p.get("closure_verified_at") or "").strip(): errs.append(f"{pid}: closure test not verified at the run head")
print("PROMISE_CLOSURE: " + ("FAIL" if errs else "PASS"))
for e in errs: print(" -", e)
sys.exit(1 if errs else 0)
PY
```

A FAIL is deviation trigger (g): the promise is not closed and the final
Result line may not be emitted. Repair it through a decomposition-repair task
(the family rule applies: a third+ repair of the same promise must consolidate,
not add another pointwise guard), re-run the closure test at the new head,
record the sha, and re-run this check until PASS.
