<!-- AUTO-GENERATED from design-and-handoff.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Phase 4.5: Founder Signal Synthesis

Before writing the design doc, synthesize the founder signals you observed during the session. These will appear in the design doc ("What I noticed") and in the closing conversation (Phase 6).

Track which of these signals appeared during the session:
- Articulated a **real problem** someone actually has (not hypothetical)
- Named **specific users** (people, not categories — "Sarah at Acme Corp" not "enterprises")
- **Pushed back** on premises (conviction, not compliance)
- Their project solves a problem **other people need**
- Has **domain expertise** — knows this space from the inside
- Showed **taste** — cared about getting the details right
- Showed **agency** — actually building, not just planning
- **Defended premise with reasoning** against cross-model challenge (kept original premise when Codex disagreed AND articulated specific reasoning for why — dismissal without reasoning does not count)

Count the signals; Phase 6 uses the count to pick the closing tier.

### Builder Profile Read (before this session is logged)

Read the profile before the append below: a read after it counts this session as history, so a
first-timer gets the welcome-back closing about an assignment they haven't been given yet.

```bash
~/.claude/skills/gstack/bin/gstack-builder-profile 2>/dev/null || echo "PROFILE_READ: failed"
```

Write this line in your reply (it must survive context compaction until Phase 6):
`Builder profile before this session: PROFILE_READ=ok SESSION_TIER=<TIER> PRIOR_SESSION_COUNT=<SESSION_COUNT> LAST_PROJECT=<LAST_PROJECT> LAST_ASSIGNMENT=<LAST_ASSIGNMENT> CROSS_PROJECT=<true|false>`
CROSS_PROJECT is true only when LAST_PROJECT is non-empty and differs from this session's SLUG
(the output's own CROSS_PROJECT compares the two previous sessions). If the output says
`PROFILE_READ: failed` or has no `TIER:` line, write `PROFILE_READ=failed SESSION_TIER=introduction
PRIOR_SESSION_COUNT=0` with the rest empty or false.

### Builder Profile Append

After the read above, append a session entry to the builder profile. This is the single
source of truth for all closing state (tier, resource dedup, journey tracking).

Append one JSON line with these fields (substitute actual values from this session):
- `date`: current ISO 8601 timestamp
- `mode`: "startup" or "builder" (from Phase 1 mode selection)
- `project_slug`: the SLUG value from the preamble
- `signal_count`: number of signals counted above
- `signals`: array of signal names observed (e.g., `["named_users", "pushback", "taste"]`)
- `design_doc`: path to the design doc that will be written in Phase 5 (construct it now); in a memo session leave it empty and put the memo path in `memo`
- `assignment`: the assignment you will give in the design doc's "The Assignment" section
- `resources_shown`: empty array `[]` for now (populated after resource selection in Phase 6)
- `topics`: array of 2-3 topic keywords that describe what this session was about

```bash
~/.claude/skills/gstack/bin/gstack-developer-profile --log-session '{"date":"TIMESTAMP","mode":"MODE","project_slug":"SLUG","signal_count":N,"signals":SIGNALS_ARRAY,"design_doc":"DOC_PATH","assignment":"ASSIGNMENT_TEXT","resources_shown":[],"topics":TOPICS_ARRAY}' 2>/dev/null || true
```

Phase 6 (Founder Resources) appends a second `mode: "resources"` entry.

---

## Phase 5: Design Doc

Write the design document to the project directory.

```bash
GSTACK_STATE_ROOT=$(~/.claude/skills/gstack/bin/gstack-paths --get GSTACK_STATE_ROOT); : "${GSTACK_STATE_ROOT:?gstack-paths failed; reinstall with ./setup or /gstack-upgrade}"
SLUG=$(~/.claude/skills/gstack/bin/gstack-slug --get SLUG 2>/dev/null) && mkdir -p "$GSTACK_STATE_ROOT/projects/$SLUG" && echo "PROJECT_DIR: $GSTACK_STATE_ROOT/projects/$SLUG"
BRANCH=$(~/.claude/skills/gstack/bin/gstack-slug --get BRANCH 2>/dev/null)
RAW_BRANCH=$(git symbolic-ref --short HEAD 2>/dev/null || git rev-parse --abbrev-ref HEAD 2>/dev/null || true)
[ -n "$RAW_BRANCH" ] || RAW_BRANCH="$BRANCH"
USER=$(whoami)
DATETIME=$(date +%Y%m%d-%H%M%S)
echo "BRANCH_SLUG=$BRANCH RAW_BRANCH=$RAW_BRANCH"
setopt +o nomatch 2>/dev/null || true  # zsh compat
PRIOR=$(ls -t "$GSTACK_STATE_ROOT/projects/$SLUG/$USER-$BRANCH-design-"[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9].md 2>/dev/null | head -1)
if [ -n "$PRIOR" ]; then echo "PRIOR=$PRIOR"; fi
```

**Design lineage:** If `$PRIOR` was printed above, add a `Supersedes:` field referencing it so design revisions chain across office hours sessions.

Write to `<PROJECT_DIR>/{user}-{branch}-design-{datetime}.md` (`PROJECT_DIR` and sanitized filename slug `$BRANCH` printed above). Keep the doc's `Branch:` header line set to the raw git branch name (`$RAW_BRANCH`, preserving slashes like `feature/cart` separately from the sanitized filename slug `feature-cart`) so downstream `gstack-design-doc-find` ranks exact branch matches cleanly.

**Memo session:** write `<PROJECT_DIR>/{user}-{branch}-memo-{datetime}.md` from the decision memo template below instead; its repo copy goes to `docs/memos/{topic-slug}.md`, never `docs/designs/`, so plan reviews never read it as a design. `Supersedes:` links design docs only.

**Repo copy (dual-write).** When the session runs inside a git
repository, ALSO write the doc to `docs/designs/{topic-slug}.md` in the repo —
visible, committable, team-shareable. The `~/.gstack` copy is still written
(memory ingest and cross-session discovery depend on it); the repo copy is
what teammates and plan reviews read. Rules:

1. **Scan at sink first.** The repo copy leaves the private store, so scan the
   EXACT bytes before writing: write to a temp file, run
   `~/.claude/skills/gstack/bin/gstack-redact --from-file <tmp>`; exit 3
   (HIGH) blocks the repo copy (keep the ~/.gstack copy, tell the user why);
   exit 2 (MEDIUM) confirms per finding before writing.
2. **Fallback is never blocking.** Read-only checkout, non-git directory, a
   failed write, or an unconfirmed MEDIUM → keep the `~/.gstack` copy and say
   in one line why the repo copy was skipped. The handoff continues either way.
3. **Name the repo path** in the handoff line and any approval questions when
   the repo copy exists — that's the copy the user can open and commit.
4. **Customer privacy.** Every repo write and rewrite names customers by role or
   initials and leaves out deal amounts unless the founder says they can be
   shared; the scan in rule 1 still runs on the exact bytes.

**Decision-record concision.** The doc is a decision record, not a
transcript: one bullet per decision with its why; an approach the user ruled
out DURING the session gets one line (name + rejection reason), never a
resurrected full section that re-argues the case; omit template sections that
are empty or that restate what's already settled. No page cap — extra length
must come from genuinely open questions, not template completeness.

**Theory of Mind (cold-consumer check).** Before drafting, model the next
consumer who will open this design doc cold — `/plan-eng-review`, a teammate,
or a fresh agent session with zero chat history:
1. Who is this for, and when will they see it?
2. What context ships with the doc, and what stayed trapped in this conversation?
3. How do we make sure the doc makes complete sense on its own?

**Write for the target system's current state, not session chronology:** put
the settled design, invariants, and concrete decisions up front; do not narrate
how the conversation wandered, earlier pivots, or why deleted draft ideas used
to exist. **After drafting (before spec review):** re-read the finished doc as
a cold consumer and cut anything that only makes sense to someone who watched
the chat — dangling references ("as we discussed", "the earlier option"),
unexplained shorthand or acronyms, or chat-history artifacts.

After writing, tell the user:
**"Design doc saved to: {repo path if written, else ~/.gstack path}{when both: ' (cross-session copy in ~/.gstack)'}. Other skills (/plan-ceo-review, /plan-eng-review) will find it automatically."**

### Startup mode design doc template:

```markdown
# Design: {title}

Generated by /office-hours on {date}
Branch: {RAW_BRANCH}
Repo: {owner/repo}
Status: DRAFT
Mode: Startup
Supersedes: {prior filename — omit this line if first design on this branch}

## Problem Statement
{from Phase 2A}

## Demand Evidence
{from Q1 — specific quotes, numbers, behaviors demonstrating real demand}

## Status Quo
{from Q2 — concrete current workflow users live with today}

## Target User & Narrowest Wedge
{from Q3 + Q4 — the specific human and the smallest version worth paying for}

## Constraints
{from Phase 2A}

## Premises
{from Phase 3}

## Cross-Model Perspective
{If second opinion ran in Phase 3.5 (Codex or Claude subagent): independent cold read — steelman, key insight, challenged premise, prototype suggestion. Verbatim or close paraphrase. If second opinion did NOT run (skipped or unavailable): omit this section entirely — do not include it.}

## Approaches Considered
### Approach A: {name}
{from Phase 4}
### Approach B: {name}
{from Phase 4}

## Recommended Approach
{chosen approach with rationale}

## Open Questions
{any unresolved questions from the office hours}

## Success Criteria
{measurable criteria from Phase 2A}

## Distribution Plan
{how users get the deliverable — binary download, package manager, container image, web service, etc.}
{CI/CD pipeline for building and publishing — GitHub Actions, manual release, auto-deploy on merge?}
{omit this section if the deliverable is a web service with existing deployment pipeline}

## Dependencies
{blockers, prerequisites, related work}

## The Assignment
{one concrete real-world action with a date and a number — not "go build it"}

## Kill or Success Line
{KILL/CONTINUE line if nobody has paid yet; SUCCESS line with a date if they have}

## What I noticed about how you think
{observational, mentor-like reflections referencing specific things the user said during the session. Quote their words back to them — don't characterize their behavior. 2-4 bullets.}
```

### Builder mode design doc template:

```markdown
# Design: {title}

Generated by /office-hours on {date}
Branch: {RAW_BRANCH}
Repo: {owner/repo}
Status: DRAFT
Mode: Builder
Supersedes: {prior filename — omit this line if first design on this branch}

## Problem Statement
{from Phase 2B}

## What Makes This Cool
{the core delight, novelty, or "whoa" factor}

## Constraints
{from Phase 2B}

## Premises
{from Phase 3}

## Cross-Model Perspective
{If second opinion ran in Phase 3.5 (Codex or Claude subagent): independent cold read — coolest version, key insight, existing tools, prototype suggestion. Verbatim or close paraphrase. If second opinion did NOT run (skipped or unavailable): omit this section entirely — do not include it.}

## Approaches Considered
### Approach A: {name}
{from Phase 4}
### Approach B: {name}
{from Phase 4}

## Recommended Approach
{chosen approach with rationale}

## Open Questions
{any unresolved questions from the office hours}

## Success Criteria
{what "done" looks like}

## Distribution Plan
{how users get the deliverable — binary download, package manager, container image, web service, etc.}
{CI/CD pipeline for building and publishing — or "existing deployment pipeline covers this"}

## Next Steps
{concrete build tasks — what to implement first, second, third}

## What I noticed about how you think
{observational, mentor-like reflections referencing specific things the user said during the session. Quote their words back to them — don't characterize their behavior. 2-4 bullets.}
```

---

### Decision memo template (memo sessions):

```markdown
# Decision memo: {title}

Generated by /office-hours on {date}
Branch: {RAW_BRANCH}
Repo: {owner/repo}
Status: DRAFT
Mode: Discovery | Pivot

## What we learned
{the reality check's answer and the diagnostic evidence, 3-5 bullets}

## The decision
{continue, narrow or change direction, and why; for a pivot, love vs. size and the ceiling check}

## The one action
{one action with a date and a number}

## KILL/CONTINUE
By {date}, if {behavior or dollar test} is not true, change direction.

## First week
{3-5 concrete steps}

## Wedge spec
{only when the action is a build: one user, one workflow, what ships, what is flagged for later}

## What I noticed about how you think
{2-4 bullets quoting their words}
```

---

Memo session: skip the spec review below and go straight to showing the memo.

## Spec Review Loop

Run an adversarial review before presenting the final document to the user.
Follow the calling workflow's approval steps.
The reviewer's saved JSON is the complete verdict. A prose summary is not a second
finding inventory: the report helper preserves every problem/remedy and counts the
records mechanically. Do not rewrite, condense, deduplicate, or recount its blocks.

**Step 1: Prepare and dispatch the reviewer**

Create a fresh review directory next to the design:

```bash
mktemp -d "<design-path>.review.XXXXXX"
```
Keep these evidence files with the design. Maximum 3 iterations total. Before EACH dispatch, generate the complete prompt using
all preceding valid round files in order (omit them for round 1):

```bash
~/.claude/skills/gstack/bin/gstack-office-hours-review prepare --design "<design-path>" --out-dir "<review-directory>" "<round-1.json if present>" "<round-2.json if present>"
```

Omit absent arguments rather than passing placeholders. Users get 3 rounds; only
when a caller sets a lower review round limit, add `--max-rounds <N>` with that
same value to every prepare, check, and finalize command. The helper chooses the next
round and writes `round-N.prompt.md`. It includes the full finding schema, all five
review dimensions (Completeness, Consistency, Clarity, Scope, Feasibility), the
office-hours coaching contract, and the COMPLETE preceding JSON verdict. It also
saves the design as reviewed (`round-N.design.md`). Round 1 is a full review;
rounds 2 and 3 are delta re-reviews of the exact design diff since the last round,
so prepare every round in the same review directory and do not edit the design
between prepare and its review.

Use the Agent tool with `run_in_background: false` when available and its returned `dispatch`
string unchanged as the prompt. A launch receipt means it went background: await its completion notice. The reviewer must Read the entire prepared prompt
file before reviewing the design. Do not recreate the prompt, copy selected fields,
or summarize prior findings. A parent Read does not deliver the file to the reviewer.
The reviewer has fresh context and cannot see the brainstorming conversation.
Its prepared contract requires a complete JSON Write, sealed by the dispatch's
`Seal:` command, and a one-line `OFFICE_HOURS_VERDICT` receipt as its entire response.
It protects the required coaching and Assignment sections, distinguishes unknown
customer facts from committed behavior, and requires evidence for every prior status.

**Step 2: Check stop conditions, then fix and re-dispatch**

After each verdict, BEFORE fixing any findings or dispatching again, validate the
saved files with the helper. Pass the reviewer's entire response unchanged as the
receipt (a lone `OFFICE_HOURS_VERDICT` line; with a quote, backtick, `$` or `\` it is
malformed) and list every completed round in order:

```bash
~/.claude/skills/gstack/bin/gstack-office-hours-review check --receipt "<receipt line>" "<round-1.json>" "<round-2.json if present>" "<round-3.json if present>"
```

A missing, malformed, or mismatched receipt fails the check: that attempt is a failed review.

**Convergence guard and stopping rules:** Each finding is blocking or minor. Only
blocking findings require another round. Read its stop reason:
- PASS: no blocking findings remain. Any minor findings are recorded, not fixed,
  and never justify another round; proceed to Step 3.
- CONVERGENCE: the reviewer explicitly marked a blocking prior obligation
  persisting with a concrete prior/current finding pair and document evidence.
  Stop even if new findings appear. Shared topic labels or new refinements alone
  are insufficient.
- MAX_ITERATIONS: round 3 completed (or the caller's lower round limit); stop.
- CONTINUE: fix only the blocking findings in the design, then return to Step 1
  to prepare and dispatch the next review. Do not edit for minor findings
  mid-loop: they stay recorded for the user, and new text only gives the next
  diff more to review. Its reviewer checks every prior finding and raises new
  blocking findings only for problems your changes introduced or exposed.

On a stop, do not fix again or re-dispatch. Run the finalizer before approval:

```bash
~/.claude/skills/gstack/bin/gstack-office-hours-review finalize --design "<design-path>" "<round-1.json>" "<round-2.json if present>" "<round-3.json if present>"
```

It installs the complete `## Reviewer Concerns` section directly from the JSON.
Recording concerns does not mark them fixed. Do not edit that generated section.
At the cap (MAX_ITERATIONS or CONVERGENCE) it lists the unresolved blocking findings
as numbered gaps. Never launch a fourth reviewer or re-review unchanged input. Either
apply the listed fixes first and add `--fixes <fixes.json>`
(`[{"id":"<finding id>","applied_text":"<verbatim new excerpt>"}]`): it records
`issues verified: k of N` deterministically (new text present, snapshot lacks it),
never a review verdict; or finalize without it and carry its
`N fixes unconfirmed — decision: spec not re-verified` into the approval step, which
stays blocked until the owner accepts it explicitly.
Then proceed to Step 3 and the existing user approval.

If the subagent fails, times out, or is unavailable — stop the loop and present the
document unreviewed. Tell the user: "Spec review unavailable — presenting unreviewed doc."
A missing or invalid verdict is an explicit review failure, never PASS. Preserve the
failed output and its error. Finalize with `--unreviewed "<actual failure cause>"`
and only the preceding valid round files (none if round 1 failed); their known
concerns remain visible. Do not fabricate JSON or hide a completed verdict behind
UNREVIEWED. The independent review remains a quality bonus, not an approval gate.

**Step 3: Report and persist metrics**

The finalizer prints the exact Spec Review block, quality score, and metrics. Tell the user the
result using that block; link the design and saved verdicts for details. Confirmed
resolutions require explicit later reviewer evidence; attempted fix rounds are never
described as successful fixes.

When writing a completion report, write its other sections normally, then run the
same finalizer with `--report "<report-path>"` after the report exists. This installs
its authoritative `## Spec Review` section and Disposition mechanically. Do not
summarize or replace that section afterward; refer to it elsewhere instead of
inventing duplicate counts. Preserve the Assignment, coaching, approval, and Handoff.

Append the helper's actual metrics to the existing analytics log (telemetry is
best-effort and must not block approval):
```bash
GSTACK_STATE_ROOT=$(~/.claude/skills/gstack/bin/gstack-paths --get GSTACK_STATE_ROOT); : "${GSTACK_STATE_ROOT:?gstack-paths failed; reinstall with ./setup or /gstack-upgrade}"
mkdir -p "$GSTACK_STATE_ROOT/analytics"
echo '{"skill":"office-hours","ts":"'$(date -u +%Y-%m-%dT%H:%M:%SZ)'","iterations":ITERATIONS,"issues_found":FOUND,"issues_fixed":FIXED,"remaining":REMAINING,"quality_score":SCORE}' >> "$GSTACK_STATE_ROOT/analytics/spec-review.jsonl" 2>/dev/null || true
```
Use iterations, issues_found, issues_fixed, remaining, and quality_score from the
helper; its remaining_blocking and remaining_minor split the remaining count. FOUND counts finding observations across rounds; FIXED counts only
reviewer-confirmed resolutions. An unavailable score is null, never invented.

---

**Before asking for approval, output the full design doc inline.**

Print the complete contents of the design doc as direct assistant text in the
conversation — do NOT ask the user to open the file, and do NOT rely on a
`Bash cat` or `Read` tool call to show it. Tool outputs are frequently
collapsed in the Claude Code UI, which leaves the user approving a document
they cannot actually see. The one place the full doc is guaranteed to render
is the assistant message itself.

Format: a short preamble (`Here is the design doc saved to {path} — please
review before approving:`) followed by the verbatim document body. Then
proceed to the AskUserQuestion below.

Present the reviewed design doc to the user via AskUserQuestion:
- A) Approve — mark Status: APPROVED (in both ~/.gstack and repo copy if written) and proceed to handoff
- B) Revise — specify which sections need changes (loop back to revise those sections)
- C) Start over — return to Phase 2 (the unapproved file stays Status: DRAFT and will not shadow an earlier Status: APPROVED doc)

**After APPROVED, with a KILL/CONTINUE or SUCCESS line:** record the approved line, never a draft:
`~/.claude/skills/gstack/bin/gstack-developer-profile --log-session '{"date":"TIMESTAMP","mode":"commitment","project_slug":"SLUG","kill_date":"YYYY-MM-DD","kill_test":"THE_TEST"}' 2>/dev/null || true` (JSON-escape THE_TEST; `'` → `'\''`)



## Brain Calibration Write-Back (gated)

Skip unless `BRAIN_CALIBRATION_WRITEBACK` is set and the preamble/brain-health
output or gstack config shows `brain_trust_policy@<endpoint-hash>=personal`.
If unknown, skip. If both gates pass, record one durable
typed prediction with `mcp__gbrain__takes_add`; if unavailable, use
`mcp__gbrain__put_page` with a gstack:takes fence block.

Take frontmatter:
```yaml
kind: bet
holder: <user identity from whoami>
claim: <one-line prediction the skill is making>
weight: 0.9
since_date: <today's date>
expected_resolution: <date in 1-3 months depending on skill>
source_skill: office-hours
```

After write, invalidate affected digests:

```bash
SLUG=$(~/.claude/skills/gstack/bin/gstack-slug --get SLUG 2>/dev/null) || true
  ~/.claude/skills/gstack/bin/gstack-brain-cache invalidate product --project "$SLUG" 2>/dev/null || true
  ~/.claude/skills/gstack/bin/gstack-brain-cache invalidate goals --project "$SLUG" 2>/dev/null || true
  ~/.claude/skills/gstack/bin/gstack-brain-cache invalidate competitive-intel --project "$SLUG" 2>/dev/null || true
```

## Brain Cache Background Refresh

After the skill's work completes (and telemetry has logged), kick a
background refresh of any cache digest that's getting close to its TTL.
This is non-blocking — the user doesn't wait. Next invocation benefits
from the warm cache.

```bash
SLUG=$(~/.claude/skills/gstack/bin/gstack-slug --get SLUG 2>/dev/null) || true
(~/.claude/skills/gstack/bin/gstack-brain-cache refresh --project "$SLUG" 2>/dev/null &) || true
```


---

## Phase 6: Handoff — The Relationship Closing

Once the design doc is APPROVED, deliver the closing sequence. After a memo, restate the one action and its KILL/CONTINUE date ("Come back on <date> and we'll check it together") and skip the next-skill recommendations. The closing adapts based
on how many times this user has done office hours, creating a relationship that deepens
over time.

### Step 1: Builder Profile

Use SESSION_TIER, PRIOR_SESSION_COUNT, LAST_PROJECT, LAST_ASSIGNMENT and CROSS_PROJECT from the
`Builder profile before this session:` line you wrote in Phase 4.5. This is session
PRIOR_SESSION_COUNT + 1. If that line says `PROFILE_READ=failed` or is gone, use the introduction
tier and tell the user: "I couldn't read your builder profile, so I'm treating this as your first
office hours session."

Then read the running totals, which now include this session:

```bash
~/.claude/skills/gstack/bin/gstack-builder-profile 2>/dev/null || echo "PROFILE_READ: failed"
```

Use only its DESIGN_COUNT, DESIGN_TITLES, ACCUMULATED_SIGNALS, TOTAL_SIGNAL_COUNT, NUDGE_ELIGIBLE
and RESOURCES_SHOWN(_COUNT); never its TIER, SESSION_COUNT, LAST_* or CROSS_PROJECT.

### Step 2: Follow the Tier Path

Follow ONE tier path below based on `SESSION_TIER`. Do not mix tiers.

---

### If TIER = introduction (first session)

This is the full introduction. The user has never done office hours before.

**Beat 1: Signal Reflection + Golden Age**

One paragraph that weaves specific session callbacks with the golden age framing. Reference actual things the user said, quote their words back to them.

**Anti-slop rule, show, don't tell:**
- GOOD: "You didn't say 'small businesses,' you said 'Sarah, the ops manager at a 50-person logistics company.' That specificity is rare."
- BAD: "You showed great specificity in identifying your target user."
- GOOD: "You pushed back when I challenged premise #2. Most people just agree."
- BAD: "You demonstrated conviction and independent thinking."

Example: "The way you think about this problem, [specific callback], that's founder thinking. A year ago, building what you just designed would have taken a team of 5 engineers three months. Today you can build it this weekend with Claude Code. The engineering barrier is gone. What remains is taste, and you just demonstrated that."

**Beat 2: "One more thing."**

Output a separator and "One more thing." This resets attention and signals the genre shift.

---

One more thing.

**Beat 3: Garry's Personal Plea**

Use the founder signal count from Phase 4.5 to select the right sub-tier. First, name the signals you counted and when each showed up. Stick strictly to facts and quotes stated in the session: do not add unstated details (such as whether interest was unsolicited or how someone heard about it) or count signals that did not occur.

- **Top tier** (3+ signals AND named a specific user, revenue, or demand evidence):

> A personal note from me, Garry Tan, the creator of GStack: what you just experienced is about 10% of the value you'd get working with a YC partner at Y Combinator. The other 90% is the network of founders who've done it before you, the batch pressure that makes you ship faster than you thought possible, weekly dinners where people who built billion-dollar companies tell you exactly what to do next, and a partner who knows your business deeply and pushes you every single week.
>
> GStack thinks you are among the top people who could do this.

Then use AskUserQuestion: "Would you consider applying to Y Combinator?"
- If yes: run `open https://ycombinator.com/apply?ref=gstack` and say: "Bring this design doc to your YC interview. It's better than most pitch decks."
- If no: respond warmly: "Totally fair. The design doc is yours either way, and the offer stands if you ever change your mind." No pressure, no guilt, no re-ask.

- **Middle tier** (1-2 signals, or builder whose project solves a real problem):

> A personal note from me, Garry Tan, the creator of GStack: what you just experienced, the premise challenges, the forced alternatives, the narrowest-wedge thinking, is about 10% of what working with a YC partner is like. The other 90% is a network, a batch of peers building alongside you, and partners who push you every week to find the truth faster.
>
> You're building something real. If you keep going and find that people actually need this, and I think they might, please consider applying to Y Combinator. Thank you for using GStack.
>
> **ycombinator.com/apply?ref=gstack**

- **Base tier** (everyone else):

> A personal note from me, Garry Tan, the creator of GStack: the skills you're demonstrating right now, taste, ambition, agency, the willingness to sit with hard questions about what you're building, those are exactly the traits we look for in YC founders. You may not be thinking about starting a company today, and that's fine. But founders are everywhere, and this is the golden age. A single person with AI can now build what used to take a team of 20.
>
> If you ever feel that pull, an idea you can't stop thinking about, a problem you keep running into, users who won't leave you alone, please consider applying to Y Combinator. Thank you for using GStack. I mean it.
>
> **ycombinator.com/apply?ref=gstack**

Then proceed to Founder Resources below.

---

### If TIER = welcome_back (sessions 2-4)

Lead with recognition. The magical moment is immediate.

Use LAST_ASSIGNMENT, LAST_PROJECT and CROSS_PROJECT from Step 1 (the Phase 4.5 values).

If CROSS_PROJECT is false (same project as last time):
"Welcome back. Last time you were working on [LAST_ASSIGNMENT]. How's it going?"

If CROSS_PROJECT is true (different project):
"Welcome back. Last time we talked about [LAST_PROJECT]. Still on that, or onto something new?"

If the value a greeting names (LAST_ASSIGNMENT or LAST_PROJECT) is empty, skip that clause and
its question and say only "Welcome back." Backfilled profiles can have a tier without them.

Then: "No pitch this time. You already know about YC. Let's talk about your work."

**Tone examples (prevent generic AI voice):**
- GOOD: "Welcome back. Last time you were designing that task manager for ops teams. Still on that?"
- BAD: "Welcome back to your second office hours session. I'd like to check in on your progress."
- GOOD: "No pitch this time. You already know about YC. Let's talk about your work."
- BAD: "Since you've already seen the YC information, we'll skip that section today."

After the check-in, deliver signal reflection (same anti-slop rules as introduction tier).

Then: Design doc trajectory. Read DESIGN_TITLES from the profile.
"Your first design was [first title]. Now you're on [latest title]."

Then proceed to Founder Resources below.

---

### If TIER = regular (sessions 5-8)

Lead with recognition and session count.

"Welcome back. This is session [PRIOR_SESSION_COUNT + 1]. Last time: [LAST_ASSIGNMENT]. How'd it go?"
If LAST_ASSIGNMENT is empty, skip the "Last time" clause and its question.

**Tone examples:**
- GOOD: "You've been at this for 5 sessions now. Your designs keep getting sharper. Let me show you what I've noticed."
- BAD: "Based on my analysis of your 5 sessions, I've identified several positive trends in your development."

After the check-in, deliver arc-level signal reflection. Reference patterns ACROSS sessions, not just this one.
Example: "In session 1, you described users as 'small businesses.' By now you're saying 'Sarah at Acme Corp.' That specificity shift is a signal."

Design trajectory with interpretation:
"Your first design was broad. Your latest narrows to a specific wedge, that's the PMF pattern."

**Accumulated signal visibility:** Read ACCUMULATED_SIGNALS from the profile.
"Across your sessions, I've noticed: you've named specific users [N] times, pushed back on premises [N] times, shown domain expertise in [topics]. These patterns mean something."

**Builder-to-founder nudge** (only if NUDGE_ELIGIBLE is true from profile):
"You started this as a side project. But you've named specific users, pushed back when challenged, and your designs keep getting sharper each time. I don't think this is a side project anymore. Have you thought about whether this could be a company?"
This must feel earned, not broadcast. If the evidence doesn't support it, skip entirely.

**Builder Journey Summary** (session 5+): Auto-generate `builder-journey.md` in the
gstack state root (`$GSTACK_STATE_ROOT`, resolved by the block below) with a narrative
arc (not a data table). The arc tells the STORY of their journey in second person,
referencing specific things they said across sessions. Then open it:
```bash
GSTACK_STATE_ROOT=$(~/.claude/skills/gstack/bin/gstack-paths --get GSTACK_STATE_ROOT); : "${GSTACK_STATE_ROOT:?gstack-paths failed; reinstall with ./setup or /gstack-upgrade}"
open "$GSTACK_STATE_ROOT/builder-journey.md"
```

Then proceed to Founder Resources below.

---

### If TIER = inner_circle (sessions 9+)

"You've done [PRIOR_SESSION_COUNT + 1] sessions. You've iterated [DESIGN_COUNT] designs. Most people who show this pattern end up shipping."

The data speaks. No pitch needed.

Full accumulated signal summary from the profile.

Auto-generate updated `$GSTACK_STATE_ROOT/builder-journey.md` with narrative arc (resolve the state root and open it as in the regular tier).

Then proceed to Founder Resources below.

---

### Founder Resources (all tiers)

**Standing opt-out check — run FIRST:**

```bash
~/.claude/skills/gstack/bin/gstack-config get founder_resources 2>/dev/null || echo "true"
```

If the value is `false`, **skip this entire section silently** — no resources,
no "skipped as requested" mention. The user said never; config outlives
session context and memory instructions, so never means never. (Re-enable:
`gstack-config set founder_resources true`.)

Share 2-3 resources from the pool below. For repeat users, resources compound by matching
to accumulated session context, not just this session's category.

**After sharing, close with the standing choice** (one line, not a ceremony):

> Want these? I can open any of them — or say "never show me these again" and
> this section disappears for good.

If the user opts out (any clear phrasing of never/stop showing these): run
`~/.claude/skills/gstack/bin/gstack-config set founder_resources false`, then
VERIFY the write (`gstack-config get founder_resources` must read back
`false`) before promising anything — if the write failed, say so and skip for
this session only. On success confirm in one line with the re-enable command
and continue the handoff.

**Resource pool and dedup check:** Print the resources this user hasn't been shown yet (it
reads `RESOURCES_SHOWN` from the builder profile itself), grouped by category, each as
`N. "Title" (length) — blurb. URL`:

```bash
~/.claude/skills/gstack/bin/gstack-founder-resources
```

If it prints `RESOURCES: exhausted`, skip this section entirely (all resources shown).

**Selection rules:**
- Pick 2-3 resources. Mix categories — never 3 of the same type.
- Pick only from the list above; it already leaves out everything shown before.
- Match to session context (what came up matters more than random variety):
  - Hesitant about leaving their job → "My $200M Startup Mistake" or "Should You Quit Your Job At A Unicorn?"
  - Building an AI product → "The New Way To Build A Startup" or "Vertical AI Agents Could Be 10X Bigger Than SaaS"
  - Struggling with idea generation → "How to Get Startup Ideas" (PG) or "How to Get and Evaluate Startup Ideas" (Jared)
  - Builder who doesn't see themselves as a founder → "The Bus Ticket Theory of Genius" (PG) or "You Weren't Meant to Have a Boss" (PG)
  - Worried about being technical-only → "Tips For Technical Startup Founders" (Diana Hu)
  - Doesn't know where to start → "Before the Startup" (PG) or "Why to Not Not Start a Startup" (PG)
  - Overthinking, not shipping → "Why Startup Founders Should Launch Companies Sooner Than They Think"
  - Looking for a co-founder → "How To Find A Co-Founder"
  - First-time founder, needs full picture → "Unconventional Advice for Founders" (the magnum opus)
- If all resources in a matching context have been shown before, pick from a different category the user hasn't seen yet.

**Format each resource as:**

> **{Title}** ({duration or "essay"})
> {1-2 sentence blurb — direct, specific, encouraging. Match Garry's voice: tell them WHY this one matters for THEIR situation.}
> {url}

**After presenting resources — log to builder profile and offer to open:**

1. Log the selected resource URLs to the builder profile (single source of truth).
Append a resource-tracking entry:
```bash
SLUG=$(~/.claude/skills/gstack/bin/gstack-slug --get SLUG 2>/dev/null) || true
~/.claude/skills/gstack/bin/gstack-developer-profile --log-session '{"date":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'","mode":"resources","project_slug":"'"${SLUG:-unknown}"'","signal_count":0,"signals":[],"design_doc":"","assignment":"","resources_shown":["URL1","URL2","URL3"],"topics":[]}' 2>/dev/null || true
```

2. Log the selection to analytics:
```bash
GSTACK_STATE_ROOT=$(~/.claude/skills/gstack/bin/gstack-paths --get GSTACK_STATE_ROOT); : "${GSTACK_STATE_ROOT:?gstack-paths failed; reinstall with ./setup or /gstack-upgrade}"
mkdir -p "$GSTACK_STATE_ROOT"/analytics
echo '{"skill":"office-hours","event":"resources_shown","count":NUM_RESOURCES,"categories":"CAT1,CAT2","ts":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'"}' >> "$GSTACK_STATE_ROOT"/analytics/skill-usage.jsonl 2>/dev/null || true
```

3. Use AskUserQuestion to offer opening the resources:

Present the selected resources and ask: "Want me to open any of these in your browser?"

Options:
- A) Open all of them (I'll check them out later)
- B) [Title of resource 1] — open just this one
- C) [Title of resource 2] — open just this one
- D) [Title of resource 3, if 3 were shown] — open just this one
- E) Skip — I'll find them later

If A: run `open URL1 && open URL2 && open URL3` (opens each in default browser).
If B/C/D: run `open` on the selected URL only.
If E: proceed to next-skill recommendations.

### Next-skill recommendations — hand the user into the loop

Don't just list options. Offer to launch the next review NOW so the design doc flows
straight into a structured review. Map the design-doc mode to the recommended option
(default `/plan-eng-review` when ambiguous — it has the broadest real-world use and the
strongest retention).

**Filter by installed availability first.** Check your available-skills list before
recommending or offering to launch a skill — never offer to launch or invoke a skill
that is not installed (for example, `/plan-design-review` is in the opt-in `design`
pack and is absent on a default Core-10 install). When a mode-mapped skill is not
installed, omit it from the launch options, recommend an installed alternative
(`/plan-eng-review` or `/plan-ceo-review`), and note how to add it without replacing
saved packs: `./setup --add-include plan-design-review`.

**If `PROACTIVE` is `false` or `off`, OR `CONDUCTOR_SESSION: true`:** do NOT auto-launch.
Recommend in one line (installed skills only) and stop; the user invokes:
- EXPANSION / ambitious → "Next: `/plan-ceo-review` to pressure-test scope and find the 10-star product."
- well-scoped → "Next: `/plan-eng-review` to lock architecture, tests, and edge cases."
- visual/UX-heavy → if `/plan-design-review` is installed: "Next: `/plan-design-review` for a visual/UX pass." Otherwise: "Next: `/plan-eng-review` to lock architecture, tests, and edge cases (or add `/plan-design-review` without replacing saved packs: `./setup --add-include plan-design-review`)."

**Otherwise**, offer via AskUserQuestion (D<N> format from the preamble), including only
options whose skill is in your available-skills list (omit any uninstalled skill and
re-letter remaining options cleanly):

D<N> — Run the next review now?
Project/branch/task: the design doc you just wrote for this feature.
ELI10: You just wrote a design doc. The natural next step is a structured review that
catches scope and architecture problems before you build. I can launch it right now, or
you can run it later yourself.
Stakes if we pick wrong: skipping review means problems surface mid-build, costing rework.
Recommendation: the installed mode-mapped option (`/plan-eng-review` if unsure or if
`/plan-design-review` is not installed) because it locks the plan before any code is written.
Completeness: /plan-eng-review=10/10, /plan-ceo-review=9/10, /plan-design-review=8/10 (when installed), Not now=3/10 (match the option letters shown)
Pros / cons:
A) Run /plan-eng-review now (recommended)
  ✅ Locks architecture, tests, and edge cases before a line of code is written
  ❌ Adds ~15 min CC now (human: 1-2 hrs of review compressed)
B) Run /plan-ceo-review now
  ✅ Pressure-tests ambition and scope — finds the 10-star version of the product
  ❌ Lower value when the scope is already tight and well understood
C) Run /plan-design-review now (only when `/plan-design-review` is installed; otherwise omit C and note `./setup --add-include plan-design-review`)
  ✅ Catches visual/UX problems while they are still cheap plan-stage changes
  ❌ Little value for backend-only or non-visual features
D) Not now — I'll run a review later
  ✅ Keeps you in flow if you want to start building immediately
  ❌ Review gaps compound; problems get more expensive after code exists
Net: 15 minutes of structured review now against rework risk later.

On the user's SELECTION of an installed launch option (not on invocation success), log the handoff, then invoke
the chosen skill via the **Skill tool** (it auto-discovers the design doc). In both log
commands, replace `SESSION_ID` with the value the skill-start output echoed:
```bash
~/.claude/skills/gstack/bin/gstack-telemetry-log --event-type handoff --skill office-hours --outcome accepted --session-id "SESSION_ID" 2>/dev/null || true
```
On "Not now" (option D, or C when `/plan-design-review` is omitted), log declined and stop:
```bash
~/.claude/skills/gstack/bin/gstack-telemetry-log --event-type handoff --skill office-hours --outcome declined --session-id "SESSION_ID" 2>/dev/null || true
```

The design doc at `~/.gstack/projects/` is automatically discoverable by downstream skills — they will read it during their pre-review system audit.

---

## Before telemetry: confirm this run's design doc

Check the `~/.gstack` copy this run wrote in Phase 5, by its exact path (never the newest file in
the folder; another session may have written it):

```bash
GSTACK_STATE_ROOT=$(~/.claude/skills/gstack/bin/gstack-paths --get GSTACK_STATE_ROOT); : "${GSTACK_STATE_ROOT:?gstack-paths failed; reinstall with ./setup or /gstack-upgrade}"
DOC="DESIGN_DOC_PATH"
case "$DOC" in "$GSTACK_STATE_ROOT"/projects/*-design-*.md|"$GSTACK_STATE_ROOT"/projects/*-memo-*.md) [ -s "$DOC" ] && echo "DESIGN_DOC: ok" || echo "DESIGN_DOC: missing" ;; *) echo "DESIGN_DOC: missing" ;; esac
P="HOST_PLAN_PATH"
if [ -s "$DOC" ] && [ -f "$P" ]; then
  [ "$P" -nt "$DOC" ] && ! cmp -s "$P" "$DOC" && cp "$P" "$DOC" && echo "PLAN_COPY: written through"
  echo "$P" > "$DOC.plan-copy"
fi
```

Replace DESIGN_DOC_PATH with that path, or with nothing if no doc was written. In host plan mode, set HOST_PLAN_PATH to the absolute path of the plan file holding this doc, else nothing; its edits are written through to the doc, the source of truth. After `PLAN_COPY: written through`, rewrite any repo copy from the doc (Phase 5 scan rule). OUTCOME is `success`
only after `DESIGN_DOC: ok`; otherwise use `abort` if the user ended the session, else `error`
with FAILED_STEP `design_doc`.

---

## Capture Learnings

If you discovered a non-obvious pattern, pitfall, or architectural insight during
this session, log it for future sessions:

```bash
~/.claude/skills/gstack/bin/gstack-learnings-log '{"skill":"office-hours","type":"TYPE","key":"SHORT_KEY","insight":"DESCRIPTION","confidence":N,"source":"SOURCE","files":["path/to/relevant/file"]}'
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
