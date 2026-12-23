<!-- AUTO-GENERATED from release-prep.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Step 11.5: Bind the reviews

When Step 9 started no reviewer there is no review to bind. Save the tree `~/.claude/skills/gstack/bin/gstack-wtree` prints and the merge base for Step 16, then go to Step 12.

1. **Select the review.** Run `~/.claude/skills/gstack/bin/gstack-review-read`.
   Select this invocation's final Step 9 record (`skill:"review"`, `via:"ship"`), the Red Team's. Match it to its saved
   handle, original token and source; reject older records. Step 11's outside voice needs a record too, or its
   printed reason for not running; it may describe an earlier tree, because only the Red Team reads a fix.
2. **Compare its content.** The Step 9 record's `review_binding.start_wtree` and
   `review_binding.end_wtree` must match, with `review_freshness` `CURRENT`. A mismatch or missing record/field blocks release:
   report **Review records missing or mismatched** and insert `9 → 10 → 11 → 11.5`
   before Step 12. Bind new records at 11.5. Never attach new tokens to old work.
3. **Preserve any plan-check exception.** A named exception may leave Step 9.4's
   root `wtree` absent; item 2 still compares its start/end snapshots. Matching content
   does not mean failed or unrun checks passed. Keep Step 9.4's incomplete flags
   and the user's exception.
4. **Save the evidence.** Save the record and its **reviewed tree** for
   Step 16, with its merge base.

## Capture Learnings

If you discovered a non-obvious pattern, pitfall, or architectural insight during
this session, log it for future sessions:

```bash
~/.claude/skills/gstack/bin/gstack-learnings-log '{"skill":"ship","type":"TYPE","key":"SHORT_KEY","insight":"DESCRIPTION","confidence":N,"source":"SOURCE","files":["path/to/relevant/file"]}'
```

**Types:** `pattern` (reusable approach), `pitfall` (what NOT to do), `preference`
(user stated), `architecture` (structural decision), `tool` (library/framework insight),
`operational` (project environment/CLI/workflow knowledge).

**Sources:** `observed` (you found this in the code), `user-stated` (user told you),
`inferred` (AI deduction), `cross-model` (both Claude and Codex agree).

**Confidence:** 1-10. Be honest. An observed pattern you verified in the code is 8-9.
An inference you're not sure about is 4-5. A user preference they explicitly stated is 10.

**files:** Include the specific file paths this learning references. This enables
staleness detection: if those files are later deleted, the learning can be flagged.

**Only log genuine discoveries.** Don't log obvious things. Don't log things the user
already knows. A good test: would this insight save time in a future session? If yes, log it.



### Refresh learnings for the headline feature on this branch

Step 8 used broad release terms. Before VERSION/CHANGELOG, search for versioning
or changelog pitfalls tied to this branch's headline feature.

Use ONE alphanumeric-or-hyphen noun naming the skill, module, feature or changed
binary: `token-or-search`, not `feat: token-or search`.

```bash
{ _LE=$(~/.claude/skills/gstack/bin/gstack-learnings-search --query "<your-keyword>" --limit 5 2>&1 >&3 3>&-); _LR=$?; } 3>&1
[ "$_LR" = 0 ] || { _LE=${_LE%%$'\n'*}; echo "LEARNINGS: unavailable (${_LE:-exit $_LR})"; }
```

Name an applicable learning and its effect on the bump or CHANGELOG in
one sentence, or continue without one.

## Step 12: Version bump (auto-decide)

Item 3 needs `BUMP_LEVEL`: reuse this invocation's saved level. Else FRESH
chooses it in item 2 and ALREADY_BUMPED derives it in item 1.

**One call:** `~/.claude/skills/gstack/bin/gstack-ship-release version --base <base> [--bump <BUMP_LEVEL>] --why '<WHY>'`
runs items 1 and 3–5; item commands serve only a `STOP:`, which names its rerun flag
(`--bump`, `--accept-incomplete`, `--version <v>`, `--keep-current`, `--answer`).

`VERSION: skipped` or `VERSION: <v> kept (…; no write)` ends Step 12 with
`NEW_VERSION` unset: Step 13 follows its `NEXT:`; Steps 18 and 20 take NO_VERSION's branch
(`kept`: VERSION stays `<v>`).

1. **Classify state** — pure reader, never writes:
   ```bash
   bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null run ~/.claude/skills/gstack/bin/gstack-version-bump classify --base <base>
   ```
   Save the JSON `baseVersion` as `BASE_VERSION`, then read `state` and dispatch:
   - **FRESH** → use the recorded level or choose it in item 2, then check the queue and write.
   - **ALREADY_BUMPED** → keep `NEW_VERSION=currentVersion`. If `BUMP_LEVEL` is missing,
     use the first changed component from `baseVersion` to `currentVersion`
     (major/minor/patch/micro; an absent fourth component is zero). Continue at item 3; never bump again.
   - **DRIFT_STALE_PKG** → run `gstack-version-bump repair`, then reclassify.
     Success follows ALREADY_BUMPED, including its queue check; failure stops.
     Repair alone never re-bumps.
   - **DRIFT_UNEXPECTED** → STOP: package.json disagrees with VERSION while VERSION
     matches base. Reconcile the manual edit, then reclassify.
   - **NO_VERSION** → print `Version bump: skipped (no version source: <path, reason>)` and
     `notice`; ship without a version change: skip the rest of Step 12 and Step 13's
     CHANGELOG entry, never create VERSION, use an unprefixed title in Step 18 and log
     `"version":null` in Step 20.
   - **Exit 2** → STOP and show stderr: a configured version file is missing, empty,
     unreadable or malformed. Fix it or its pin, then reclassify. Never substitute `0.0.0.0`.

2. **Decide the bump level** from the diff (agent judgment):
   - **MICRO**: <50 lines, trivial tweaks/config. **PATCH**: 50+ lines, no feature signal.
   - **MINOR**: ask for any feature signal (new route/page, migration, module) or 500+ lines.
     **MAJOR**: ask for milestones or breaking changes (`ship: bump patch` never asks).
     AskUserQuestion: recommended level with rationale, smaller level, or cancel.
     Wait; cancel stops before release writes or push and preserves existing work.
   Save lowercase `BUMP_LEVEL`. A claimed version may move the number forward, never the level.

3. **Queue-aware pick:**
   ```bash
   bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null run ~/.claude/skills/gstack/bin/gstack-next-version --base <base> --bump "$BUMP_LEVEL" --current-version "$BASE_VERSION" --ship-summary 2>/dev/null || echo '{"offline":true}'
   ```
   **Qualify first:** read `CANDIDATE_VERSION` from the JSON's `version`; require successful utility output and a nonempty valid version.
   `offline:false` qualifies; `offline:true` qualifies only with `fallback:"git"`.
   Offline output without that fallback, failure, malformed output or an empty version
   is unusable, even when it contains a version-looking string.

   **Incomplete** (`complete:false`): PRs in `unknown_claims` went unread; the pick may
   collide. Rerun item 3 once; still incomplete, AskUserQuestion: use it (recommended;
   Version Gate CI rereads the queue) or stop.

   - **Usable candidate:** print warnings and claimed queue. FRESH sets `NEW_VERSION=CANDIDATE_VERSION`.
     ALREADY_BUMPED compares it with `currentVersion`: if different, ask to rebump
     (refresh CHANGELOG/PR title) or keep current (CI rejects a collision).
     Only approval changes the existing version. Check JSON `active_siblings` by
     `version`; a sibling holding `>= NEW_VERSION` requires a choice:
     advance past it, or stop this attempt and sync.
   - **No usable candidate:** print queue-unverified. FRESH uses local `BUMP_LEVEL`
     arithmetic; ALREADY_BUMPED keeps `currentVersion`. Never use an empty candidate.

4. **Write the bump** (FRESH, or an approved rebump):
   ```bash
   bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null run ~/.claude/skills/gstack/bin/gstack-version-bump write --version "$NEW_VERSION" --regen-digest --changelog CHANGELOG.md
   ```
   It writes VERSION, manifest and lockfiles, and moves `## [Unreleased]` under NEW_VERSION
   for Step 13. Exit 2 wrote nothing: show stderr, stop.
   Exit 3 is a half-write: reclassify and `repair` DRIFT_STALE_PKG.

   `--regen-digest` runs `scripts/gen-agents-digest.ts` only when it and a committed `agents-digest/gstack-AGENTS.md` exist; if `agentsDigest` is
   false, run `bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null scripts/gen-agents-digest.ts` and stage the digest with the bump. Before
   push, verify the committed digest matches generation for the selected VERSION.

5. **Record the release decision after a version was written**, including
   an approved ALREADY_BUMPED rebump; skip unchanged versions and manifest-only repairs.
   The bin logs `Ship NEW_VERSION (BUMP_LEVEL)` through `gstack-decision-log` with `--why`,
   a one-line `WHY` (scope or breaking-change signal); best-effort.

> **STOP.** Before writing the CHANGELOG entry (Step 13), Read `~/.claude/skills/gstack/ship/sections/changelog.md` and execute it
> in full. Do not work from memory — that section is the source of truth for this step.

## Step 14: TODOS.md (auto-update)

Read `~/.claude/skills/gstack/review/TODOS-format.md`.

**1. Open or create:** Read root `TODOS.md`. An explicit "add TODO" choice authorizes
creation with `# TODOS` and `## Completed`. Otherwise, if missing, ask: A) Create
a component/priority-organized TODOS.md, B) Skip. Skip goes to item 5.

**2. Organization:** Use component headings, `**Priority:**` P0–P4 and `## Completed`
at the bottom. If disorganized, ask: A) Reorganize preserving all content
(recommended), B) Leave as-is.

**3. Add approved deferrals:**
- Step 2: add the approved distribution follow-up as P1 with the missing pipeline and affected artifact.
- Step 8: add each approved P1 plan deferral with `Deferred from plan: {plan file path}` and the missing work.
- Step 5: retain P0 test-failure entries already written; deduplicate by failure and source, adding missing approved entries with error output and branch.
Never turn dropped scope into TODOs or invent unapproved follow-ups. Reuse matching entries instead of duplicating them.

**4. Detect completed TODOs:** Compare titles, files and behavior with
`git diff origin/<base>`, untracked files and `git log origin/<base>..HEAD --oneline`.
Move proven completions to `## Completed` with `**Completed:** vX.Y.Z (YYYY-MM-DD)`;
leave uncertain items open.

**5. Save the summary:** Report additions, deferrals, completions, remaining count and
creation/reorganization. If creation was declined or a write failed, warn and carry
unsaved follow-ups in Step 19's PR summary; never claim they were saved. TODO
write failures are non-blocking.

---

## Step 14.5: Documentation audit (every ship)

**Doc-sync invariant:** Every ship dispatches the /document-release subagent before final
commit/verification/publication, including reruns, already-pushed branches, existing PRs and docs-only changes, but not a Step 1 carry.
No edits means an executed audit, not a skip; report the section's verified outcome.

> **STOP.** Before auditing docs on every ship (Step 14.5), Read `~/.claude/skills/gstack/ship/sections/documentation.md` and execute it
> in full. Do not work from memory — that section is the source of truth for this step.

## Step 15: Commit (bisectable chunks)

Make bisectable commits; if already committed, continue to Step 16. Never create an empty commit.

1. Group changes with their tests, config/routes, views and Step 14.5 docs;
   migrations may stand alone. Under 50 lines across fewer than 4 files may be one commit.
2. Order dependencies first: infrastructure → models/services → controllers/views.
   Each commit works alone (no broken imports or missing code).
3. Subject: the change for a user in plain words, issue code last; brief body;
   trailers last (a user-named issue: `Fixes: #<n>`). Leave VERSION, CHANGELOG/fragment, TODOS.md
   and the digest uncommitted: Step 16's `finish` commits them last with
   `--trailer 'Co-Authored-By: Claude <noreply@anthropic.com>'`. Do not add a Git tag.
