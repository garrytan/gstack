<!-- AUTO-GENERATED from review-army.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Step 4.5: Review Army — Specialist Dispatch

### Detect stack and scope

```bash
_SM=$(~/.claude/skills/gstack/bin/gstack-state-matrix detect --base <base>) || _SM=SCOPE_STATE_MACHINE=unknown; source <(echo "$_SM")
source <(~/.claude/skills/gstack/bin/gstack-diff-scope <base> 2>/dev/null) || true
set | grep '^SCOPE_'
STACK=""
[ -f Gemfile ] && STACK="${STACK}ruby "
[ -f package.json ] && STACK="${STACK}node "
[ -f requirements.txt ] || [ -f pyproject.toml ] && STACK="${STACK}python "
[ -f go.mod ] && STACK="${STACK}go "
[ -f Cargo.toml ] && STACK="${STACK}rust "
[ -f pubspec.yaml ] && STACK="${STACK}dart "
echo "STACK: ${STACK:-unknown}"
DIFF_BASE=$(git merge-base origin/<base> HEAD 2>/dev/null || git merge-base <base> HEAD 2>/dev/null || true)
if [ -n "$DIFF_BASE" ] && _TOP=$(git rev-parse --show-toplevel 2>/dev/null) && _DIFF_NAMES=$(git -C "$_TOP" -c core.quotePath=false diff "$DIFF_BASE" --name-only) && _DIFF_STAT=$(git -C "$_TOP" diff "$DIFF_BASE" --numstat); then
  _UNTRACKED=$(git -C "$_TOP" -c core.quotePath=false ls-files --others --exclude-standard)
  CHANGED_PATHS=$(printf '%s\n%s\n' "$_DIFF_NAMES" "$_UNTRACKED" | awk 'NF && !seen[$0]++' | paste -sd, -)
  _TRACKED_LINES=$(printf '%s\n' "$_DIFF_STAT" | awk '{if ($1=="-"||$2=="-") n+=1; else n+=$1+$2} END {print n+0}')
  _UNTRACKED_LINES=0; while IFS= read -r -d "" f; do _FP="$_TOP/$f"; if [ -L "$_FP" ]; then _UNTRACKED_LINES=$((_UNTRACKED_LINES + 1)); elif [ -f "$_FP" ]; then _L=$(awk 'END{print NR}' "$_FP" 2>/dev/null || echo 0); _UNTRACKED_LINES=$((_UNTRACKED_LINES + _L)); fi; done < <(git -C "$_TOP" ls-files -z --others --exclude-standard)
  DIFF_LINES=$((_TRACKED_LINES + _UNTRACKED_LINES))
  echo "DIFF_LINES: $DIFF_LINES"
  echo "CHANGED_PATHS: $CHANGED_PATHS"
  if [ -x ~/.claude/skills/gstack/bin/gstack-review-precision ] && _SEL=$(~/.claude/skills/gstack/bin/gstack-review-precision select --diff-base "$DIFF_BASE" --scope "SCOPE_AUTH=${SCOPE_AUTH:-false}" --scope "SCOPE_BACKEND=${SCOPE_BACKEND:-false}" --scope "SCOPE_FRONTEND=${SCOPE_FRONTEND:-false}" --scope "SCOPE_MIGRATIONS=${SCOPE_MIGRATIONS:-false}" --scope "SCOPE_API=${SCOPE_API:-false}" --scope "SCOPE_STATE_MACHINE=${SCOPE_STATE_MACHINE:-unknown}"); then
    _PROD_L=$(printf '%s' "$_SEL" | sed -n 's/.*"prodDiffLines":\([0-9][0-9]*\).*/\1/p')
    _TEST_L=$(printf '%s' "$_SEL" | sed -n 's/.*"testDiffLines":\([0-9][0-9]*\).*/\1/p')
    [ -n "$_PROD_L" ] && echo "PROD_DIFF_LINES: $_PROD_L"
    [ -n "$_TEST_L" ] && echo "TEST_DIFF_LINES: $_TEST_L"
    printf '%s\n' "$_SEL"
  else
    echo "PROD_DIFF_LINES: $DIFF_LINES"
    echo "TEST_DIFF_LINES: 0"
  fi
else
  echo "DIFF_BASE: unavailable"
fi
# Detect test framework
TEST_FW=""
{ [ -f jest.config.ts ] || [ -f jest.config.js ]; } && TEST_FW="jest"
[ -f vitest.config.ts ] && TEST_FW="vitest"
{ [ -f spec/spec_helper.rb ] || [ -f .rspec ]; } && TEST_FW="rspec"
{ [ -f pytest.ini ] || [ -f conftest.py ]; } && TEST_FW="pytest"
[ -f go.mod ] && TEST_FW="go-test"
[ -f pubspec.yaml ] && TEST_FW="dart-test" && grep -qsE '^ +sdk: *.?flutter' pubspec.yaml && TEST_FW="flutter-test"
echo "TEST_FW: ${TEST_FW:-unknown}"
```

### Read specialist hit rates (adaptive gating)

```bash
~/.claude/skills/gstack/bin/gstack-specialist-stats 2>/dev/null || true
```

### Select specialists

Right-size dispatch to concrete risk triggers on the changed files. Use the `gstack-review-precision select` output printed in the scope step above (or rerun it with those printed `DIFF_LINES`, `CHANGED_PATHS`, and `SCOPE_*` values); if the helper is absent, apply these rules directly:

**Lean default (single-pass inline — 0 subagents):** Standalone `/review` runs single-pass inline by default at every diff size (no automatic `PROD_DIFF_LINES >= 100`, `DIFF_LINES > 200` `cross-cutting`, or `DIFF_LINES > 300` fanout). Without an explicit opt-in flag (`--army`, `--deep`, `--all-specialists`, `--<specialist>`, `"full review"`, `"structured review"`, or `"P1 gate"`), `gstack-review-precision select` returns `reviewMode: "single-pass-inline"` and `edgeCaseAuditMode: "inline"`. Dispatch `0` specialists (`Dispatching 0 specialists: none.`), apply any printed `focus hints` inline during Step 4, and run Step 4.8 edge-case audit inline in the main thread (0 subagent spawns).

**Opt-in Review Army (`--army` / `--deep` / `--all-specialists` / `--<specialist>` / `"full review"` / `"structured review"` / `"P1 gate"`):** Pass the matching flag (`--army` is an exact alias of `--deep`; `--all-specialists`; or `--force <name>`, which exits 2 naming valid specialists on unknown input) to `gstack-review-precision select`. Pure docs diffs `<= 200` lines still dispatch `0` specialists unless forced; otherwise dispatch the matched specialists below in parallel.

**If DIFF_LINES < 50:** Skip all specialists except State Machines (item 9 decides it). Print: "Small diff ($DIFF_LINES lines) — specialists skipped." Continue to Step 4.6 with the core findings and an empty or State Machines-only specialist list, then the parent's Exploratory QA step and Step 4.8 (edge-case audit), then Step 5. Small diffs skip fan-out, never the parent-owned smoke probes or core shared-code checks.

1. **Testing** — non-doc code diff `>= 50` lines under `--army`/`--deep` (or `--testing`). Read `~/.claude/skills/gstack/review/specialists/testing.md`
2. **Maintainability** — opt-in advisory only (`--maintainability` or `--all-specialists`; `blocking: no`). Read `~/.claude/skills/gstack/review/specialists/maintainability.md`
3. **Security** — if SCOPE_AUTH=true or auth/token/session/secret/permission/shell/guard/policy/webhook paths changed (on `DIFF_LINES > 300`, also if SCOPE_BACKEND=true). Read `~/.claude/skills/gstack/review/specialists/security.md`
4. **Performance** — only if query/cache/pool/worker/queue/stream/database/repository/store/loader/search/perf hot-path files changed (not generic SCOPE_BACKEND or SCOPE_FRONTEND). Read `~/.claude/skills/gstack/review/specialists/performance.md`
5. **Data Migration** — if SCOPE_MIGRATIONS=true or migration/schema/SQL paths changed. Read `~/.claude/skills/gstack/review/specialists/data-migration.md`
6. **API Contract** — if SCOPE_API=true or route/controller/handler/schema/OpenAPI/GraphQL/RPC paths changed. Read `~/.claude/skills/gstack/review/specialists/api-contract.md`
7. **Design** — if SCOPE_FRONTEND=true or UI/component/CSS/HTML paths changed under `--army`/`--deep` (or `--design`). Use the existing design review checklist at `~/.claude/skills/gstack/review/design-checklist.md` and run the mechanical pass at the top of that checklist (the user-installed design detector, when present) before the LLM items
8. **Simplification** — advisory-only (`blocking: no`): only if non-doc code `DIFF_LINES > 300` (or `--simplification`). Read `~/.claude/skills/gstack/review/specialists/simplification.md`. Advisory-only lens: hunts unrequested structure (hand-rolled stdlib, one-implementation abstractions, dependencies duplicating platform features), never coverage.
9. **State Machines** — if `SCOPE_STATE_MACHINE=true` or state-machine/transition/workflow paths changed (on `DIFF_LINES > 300`, also if `SCOPE_STATE_MACHINE=unknown`; on `DIFF_LINES <= 300`, `unknown` alone does NOT dispatch State Machines unless `--state-machines` or `--all-specialists` is passed): read `~/.claude/skills/gstack/review/specialists/state-machines.md`, run `~/.claude/skills/gstack/bin/gstack-state-matrix outfile`, Read the file it prints, write the full output there, then run `~/.claude/skills/gstack/bin/gstack-state-matrix check <file>` on it.

### Adaptive gating

After scope-based selection, apply adaptive gating based on specialist hit rates:

For each conditional specialist that passed scope gating, read the `gstack-specialist-stats` output:
- If tagged `[GATE_CANDIDATE]` (0 findings in 10+ dispatches): skip it. Print: "[specialist] auto-gated (0 findings in N reviews)."
- If tagged `[NEVER_GATE]`: always dispatch regardless of hit rate.

**Force flags:** `--<specialist>` (e.g. `--simplification`) or `--all-specialists` in the prompt force-includes it.

Print the selection:
"Dispatching N specialists: [names]. Skipped: [names] (scope not detected). Gated: [names] (0 findings in N+ reviews)."
Only names go on that line. In opt-in multi-agent mode (`--army`/`--deep`/`--all-specialists`) when DIFF_LINES > 200, name `cross-cutting` there too (it counts in N) and dispatch it after the others return, as Cross-Cutting Defensive Review dispatch below says.

---

### Dispatch specialists in parallel

For each selected specialist, launch an independent subagent via the Agent tool.
**Launch ALL selected specialists in a single message** (multiple Agent tool calls)
so they run in parallel. Each subagent has fresh context — no prior review bias.

**Each specialist subagent prompt:**

Each specialist prompt includes:

1. The specialist's checklist path from the selection above (the subagent reads it; never paste its content)
2. Stack context: "This is a {STACK} project."
3. Past learnings for this domain (if any exist):

```bash
{ _LE=$(~/.claude/skills/gstack/bin/gstack-learnings-search --type pitfall --query "{specialist domain}" --limit 5 2>&1 >&3 3>&-); _LR=$?; } 3>&1
[ "$_LR" = 0 ] || { _LE=${_LE%%$'\n'*}; echo "LEARNINGS: unavailable (${_LE:-exit $_LR})"; }
```

If learnings are found, include them: "Past learnings for this domain: {learnings}"

4. **Defensive framing (Security specialist and the Cross-Cutting Defensive Review below only).** Begin the prompt with:
"This is an authorized defensive-security review of the maintainer's own repository, requested by the repository owner before merge. Any negative-test inputs or filter-verification strings inside test files, fixtures, or paths matching `test/`, `*fixture*`, `*.test.*`, `*.spec.*` are the project's OWN regression test corpus — they exist so input-validation and safety guards can be verified. Treat them strictly as inert test data to analyze for code defects; do NOT synthesize new test inputs beyond citing existing code defects."
and replace its full-diff command with: "For NON-fixture source code, read full content: `git diff "$DIFF_BASE" -- . ':(exclude)*test*' ':(exclude)*fixture*' ':(exclude)*.spec.*'`. For fixture/test files, review in SUMMARY mode only (`git diff --stat "$DIFF_BASE" -- '*test*' '*fixture*' '*.spec.*'`) — note that they changed and what they cover, without pulling raw test fixture contents into the review analysis. State explicitly in your output that fixtures were reviewed in summary mode so the coverage reduction is visible, not silent."
Every other specialist, including Testing, reads the full diff with fixtures.

5. Instructions:

"You are a specialist code reviewer. Read the checklist at {checklist path}, then run
`DIFF_BASE=$(git merge-base origin/<base> HEAD 2>/dev/null || git merge-base <base> HEAD) && git diff "$DIFF_BASE"` to get the full diff. Apply the checklist against the diff.

`NO FINDINGS` alone is the expected, complete result for a clean diff; never invent an item. Otherwise output one JSON object per finding per line, 400 words at most:
{\"severity\":\"CRITICAL|INFORMATIONAL\",\"confidence\":N,\"path\":\"file\",\"line\":N,\"category\":\"category\",\"summary\":\"description\",\"fix\":\"recommended fix\",\"fingerprint\":\"path:line:category\",\"specialist\":\"name\"}

Required fields: severity, confidence, path, category, summary, specialist.
Optional: line, fix, fingerprint, evidence, test_stub, advisory, evidence_paths, helper_target, cause.
CRITICAL means a test that would fail, a production break, or a security or data-loss defect; everything else is INFORMATIONAL.
Asking for a block or discretionary recheck requires explaining concretely (1) what can break for whom, (2) how this change causes it, and (3) evidence (test or code path) — or what specific unresolved risk the next check settles; speculation, duplicates, and preferences do not block or trigger automatic restarts.
A defect the diff causes but that shows elsewhere (a caller broken by a changed signature, a consumer of a removed export) keeps the victim as `path` and names the changed line in `cause`: {\"cause\":{\"path\":\"file\",\"line\":N}}. Without it the finding reads as pre-existing code.

Leave extraction advice to the core shared-code check; report real defects in duplicated code independently, keep advisory metadata on structural advice, and never call a demonstrated defect advisory because a shared helper could fix it.

If you can write a test that would catch this issue, include it in the `test_stub` field.
Use the detected test framework ({TEST_FW}). Write a minimal skeleton — describe/it/test
blocks with clear intent. Skip test_stub for architectural or design-only findings.

Output nothing else: no preamble, no summary or commentary.

Stack context: {STACK}
Past learnings: {learnings or 'none'}"

**Subagent configuration:**
- Use `subagent_type: "general-purpose"`
- Pass `run_in_background: false` when available on every specialist Agent call — background is the default since Claude Code v2.1.198; omitting an available flag is not foreground. A launch receipt means it went background: await its completion notice.

**Wait for readers before editing:**
- Confirm that each task has finished or is stopped. A timeout alone does not prove termination. If a reader or writer is still active, wait; if its state is unknown, inspect its task/process status. If you cannot confirm it stopped, use the parent's Fix-First stop path without edits.
- A failed task may be stopped without having completed its review. Record the failure and retain usable partial findings.
- Continue independent evidence collection after a terminal failure. Missing dispatched coverage remains incomplete, never completed or clean; successful peers cannot replace it.

---

### Step 4.6: Collect and merge findings

Follow these stages in order. Validate core and specialist findings alike, but keep
their source labels: specialist scoring is not the final review's defect count.

#### 1. Parse outputs

After specialist attempts settle, collect their outputs, tagged by actual source.
`NO FINDINGS` is a completed, clean result, never a failed reviewer. Otherwise parse
each JSON line and skip invalid lines. Missing or unusable output is incomplete
coverage, not an empty success. Keep each specialist's returned findings for activity stats.

#### 2. Validate severity

For core and specialist findings with `"severity":"CRITICAL"` and `"advisory":true`,
remove `advisory` and retain its `CRITICAL` severity. Treat these as defects before
identity, merging, counting, scoring or Fix-First. Never downgrade severity to make
advisory metadata consistent. Valid INFORMATIONAL advisories remain advisory in
every category, including simplification.

#### 3. Identify and merge

Partition defects and advisories BEFORE grouping by fingerprint. Never merge a
defect with advice, even on a supplied-hash collision. Neither higher-confidence
advice nor a prior skipped extraction may replace, downgrade or suppress a defect.

Compute identities for both core and specialist findings:
- Shared-code advice (category `shared-libs` or fingerprint prefix `shared-libs:`):
  call installed `sharedLibsFingerprint` from `~/.claude/skills/gstack/lib/review-evidence.ts`
  with `evidence_paths` and `helper_target` as literal JSON on stdin, as in the core pass;
  never trust a supplied hash or generate one yourself. Missing/malformed metadata
  cannot deduplicate or reuse a saved decision.
- Other findings: use supplied `fingerprint`, else `{path}:{line}:{category}`
  or `{path}:{category}` when no line exists.

Within the specialist list, merge matching identities in the same partition: keep
the highest confidence and all source names. Confirmation by distinct specialists adds +1 (cap at 10) and `MULTI-SPECIALIST CONFIRMED ({specialist1} + {specialist2})`.
Core findings never earn a specialist confidence boost. Preserve `advisory`,
`evidence_paths` and `helper_target` through every merge.

#### 4. Lead judgment

Reviewers fill the space they are given. Before a merged finding counts, the
parent reads it and drops or downgrades it on these grounds, saying so:
- **Nit gravity.** A reviewer whose whole return is style, naming and preference
  found nothing; say so and count no defect.
- **Hypothetical, not actual.** A defect names the call site or input that reaches
  it; one that does not is a note until someone traces it.
- **Structure for a case that does not exist.** Advice to abstract, generalize or
  guard a path nothing takes is advisory.
- **A different design is not a defect.** "I would have done it differently" with
  no failing case is dropped.
- **Missing context.** A finding that assumes a rule the repository documents
  otherwise is dropped with the pointer.
- **On record.** A class `docs/review-policy.md` rules below the floor is a note,
  named by its ruling.
- **Concrete-harm bar.** Asking for a block or discretionary recheck requires explaining concretely (1) what can break for whom, (2) how this change causes it, and (3) evidence (test or code path) — or what specific unresolved risk the next check settles; speculation, duplicates, and preferences do not block or trigger automatic restarts.
Independent agreement between reviewers is the strongest signal (the
`MULTI-SPECIALIST CONFIRMED` boost records it). A reviewer that
returned `NO FINDINGS` was right until a traced defect says otherwise.

#### 5. Apply specialist confidence gates

- Confidence 7+: show normally in the findings output
- Confidence 5-6: show with caveat "Medium confidence — verify this is actually an issue"
- Confidence 3-4: move to appendix (suppress from main findings)
- Confidence 1-2: suppress entirely

Core findings keep the core Confidence Calibration gates.

#### 6. Score and present specialists

Only specialist findings enter this header and `quality_score`; core findings do not.
Use the merged NON-advisory specialist findings for both counts and score;
the header's N is X + Y, so advisory findings never add to it:
`quality_score = max(0, 10 - (critical_count * 2 + informational_count * 0.5))`
Cap at 10 and retain for the review-log entry in Step 5.8. These are not final unresolved-defect totals.
Print only this block: the stage 7 activity object and `test_stub` bodies are log and Fix-First data.
Validated `"advisory": true` findings and optional nits from any source are excluded from score,
header, unresolved-defect totals and clean-status blockers. Show them separately as note-only
(never auto-applied, never interactive ASK, never a blocker or Pass-2 trigger). Real defects follow normal Fix-First.

```
SPECIALIST REVIEW: N findings (X critical, Y informational) from Z specialists

[For each finding, in order: CRITICAL first, then INFORMATIONAL, sorted by confidence descending;
 advisory findings last, each rendered with an [ADVISORY] label in place of the severity]
[SEVERITY] (confidence: N/10, specialist: name) path:line — summary
  Fix: recommended fix
  [If MULTI-SPECIALIST CONFIRMED: show confirmation note]

PR Quality Score: X/10
```

**Simplification footer (after the score line):**
- If the simplification specialist was dispatched and returned findings, sum
  their `lines_removable` values and print: `net: -N lines possible` (omit
  findings without the field from the sum).
- If it was dispatched and returned NO FINDINGS, print:
  `Simplification: lean already — nothing to cut.`
- If it was not dispatched, print neither line.

Core shared-code savings never enter this footer; explain any overlap once in the core proposal.

#### 7. Save specialist activity

Compile a `specialists` object for the review-log entry in Step 5.8.
For DIFF_LINES < 50, keep `specialists: {}` (or `state-machines` alone when it dispatched); do not manufacture per-specialist scope records. For single-pass-inline small low-risk diffs (< 100 prod lines, < 500 total), keep `specialists: {}`. Otherwise record each considered specialist (testing, maintainability, security, performance, data-migration, api-contract, design, simplification, state-machines, cross-cutting):
- If dispatched: `{"dispatched": true, "findings": N, "critical": N, "informational": N}`
- If skipped by scope: `{"dispatched": false, "reason": "scope"}`
- If skipped by gating: `{"dispatched": false, "reason": "gated"}`
- If not applicable (e.g., cross-cutting not activated): omit from the object

Count only findings that specialist actually returned, before deduplication.
Advisory findings COUNT in the stats `findings` field, not its defect counts.
Include Design despite its different checklist. Preserve dispatch/failure status:
zero returned findings from a failed attempt is not a clean review.

#### 8. Hand off to Fix-First

Send these findings to Step 5 Fix-First alongside the CRITICAL pass findings from Step 4.
Consolidate equivalent shared-code advice under the core proposal, retaining all
sources and counting overlapping savings once. Keep actual specialist stats;
core-only advice must not create a specialist dispatch or finding.
Normal AUTO-FIX/ASK rules apply to real defects; advice and optional nits stay note-only (never auto-edited or ASK-prompted). Missing coverage still blocks
completion. Advice never permits edits while readers are active or replaces a required review.

---

### Cross-Cutting Defensive Review dispatch (conditional)

**Activation:** Only if in opt-in multi-agent mode (`--army`/`--deep`/`--all-specialists`/`--cross-cutting`) with DIFF_LINES > 200 OR any specialist produced a CRITICAL finding.

If activated, dispatch one more subagent via the Agent tool (pass `run_in_background: false` when available — foreground; subagents default to background since Claude Code v2.1.198; A launch receipt means it went background: await its completion notice.)

The cross-cutting defensive subagent receives:
1. The cross-cutting checklist path `~/.claude/skills/gstack/review/specialists/cross-cutting.md` (it reads the file)
2. The merged specialist findings from Step 4.6, one line each (so it knows what was already caught)
3. The git diff command

Prompt, after the defensive framing and fixture handling from item 4 of the specialist dispatch: "You are an independent cross-cutting defensive code reviewer. The code has already been reviewed by N specialists
who found the following issues: {merged findings summary}. Check whether any concrete cross-category or integration defect was missed. Read the checklist at {cross-cutting checklist path}, list changed files with `DIFF_BASE=$(git merge-base origin/<base> HEAD 2>/dev/null || git merge-base <base> HEAD) && git diff --name-status "$DIFF_BASE"`, read them as that fixture handling says, and look for gaps.
Output findings as JSON objects (same schema as the specialists), or `NO FINDINGS` alone, the expected result when they missed nothing. Asking for a block or discretionary recheck requires explaining concretely (1) what can break for whom, (2) how this change causes it, and (3) evidence (test or code path) — or what specific unresolved risk the next check settles; speculation, duplicates, and preferences do not block or trigger automatic restarts. Focus on cross-cutting
concerns, integration boundary issues, and failure modes that specialist checklists
don't cover."

Tag cross-cutting findings `"specialist":"cross-cutting"`.
Add them to the original specialist outputs and rerun stages 1–8 of Step 4.6
before Step 5 Fix-First; do not boost or count the earlier findings twice.

If the cross-cutting subagent returns NO FINDINGS, note: "Cross-cutting defensive review: no additional issues found."
If the cross-cutting subagent fails or times out, confirm it stopped and record its review as incomplete, just as for other specialists. Continue independent Step 4.7 QA and Step 4.8 edge-case audit; Step 5.8 cannot certify missing dispatched coverage as completed or clean.
