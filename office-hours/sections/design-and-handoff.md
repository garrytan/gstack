<!-- AUTO-GENERATED from design-and-handoff.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Phase 4.5: Founder Signal Synthesis

Synthesize the founder signals you observed during the session. They appear in the design doc ("What I noticed") and in the closing conversation (Phase 6).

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
- `mode`: "startup", or "builder" if it was for fun
- `project_slug`: the SLUG value
- `signal_count`: number of signals counted above
- `signals`: array of signal names observed (e.g., `["named_users", "pushback", "taste"]`)
- `design_doc`: path to the design doc you saved; in a memo session leave it empty and put the memo path in `memo`
- `assignment`: the assignment in the design doc's "The Assignment" section
- `resources_shown`: empty array `[]` for now (populated after resource selection in Phase 6)
- `topics`: array of 2-3 topic keywords that describe what this session was about

```bash
~/.claude/skills/gstack/bin/gstack-developer-profile --log-session '{"date":"TIMESTAMP","mode":"MODE","project_slug":"SLUG","signal_count":N,"signals":SIGNALS_ARRAY,"design_doc":"DOC_PATH","assignment":"ASSIGNMENT_TEXT","resources_shown":[],"topics":TOPICS_ARRAY}' 2>/dev/null || true
```

Phase 6 (Founder Resources) appends a second `mode: "resources"` entry.

**If the page has a kill or success line they agreed to,** record it, so the next session starts with it:
`~/.claude/skills/gstack/bin/gstack-developer-profile --log-session '{"date":"TIMESTAMP","mode":"commitment","project_slug":"SLUG","kill_date":"YYYY-MM-DD","kill_test":"THE_TEST"}' 2>/dev/null || true` (JSON-escape THE_TEST; `'` → `'\''`)



---

## Phase 6: Handoff — The Relationship Closing

Once they agreed and the doc is saved, deliver the closing sequence. After a memo, restate the one action and its date ("Come back on <date> and we'll check it together") and skip the next-skill recommendations. The closing adapts based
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

2. Use AskUserQuestion to offer opening the resources:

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

### Next-skill recommendations

One review fits next: `/plan-ceo-review` when they might be building too little or the wrong thing, `/plan-eng-review` when it's clear what to build or you're unsure, `/plan-design-review` when it's mostly about screens.

**Filter by installed availability first.** Check your available-skills list and never offer to launch or invoke a skill that isn't in it. `/plan-design-review` isn't part of a default install: name one of the other two, and say that `./setup --add-include plan-design-review` adds it without replacing what's installed.

**If `PROACTIVE` is `false` or `off`, OR `CONDUCTOR_SESSION: true`:** do NOT auto-launch. Name the review in one line and stop.

**Otherwise** ask with AskUserQuestion: run it now (recommended), run the other one, or not now. When they pick one, log it, then start it with the Skill tool. It finds the design doc by itself. Replace `SESSION_ID` with the value the skill start printed:

```bash
~/.claude/skills/gstack/bin/gstack-telemetry-log --event-type handoff --skill office-hours --outcome accepted --session-id "SESSION_ID" 2>/dev/null || true
```

On "Not now", log that and stop:

```bash
~/.claude/skills/gstack/bin/gstack-telemetry-log --event-type handoff --skill office-hours --outcome declined --session-id "SESSION_ID" 2>/dev/null || true
```

The design doc at `~/.gstack/projects/` is automatically discoverable by downstream skills — they will read it during their pre-review system audit.

---

## Before telemetry: confirm this run's design doc

Check the `~/.gstack` copy this run wrote, by its exact path (never the newest file in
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

Replace DESIGN_DOC_PATH with that path, or with nothing if no doc was written. In host plan mode, set HOST_PLAN_PATH to the absolute path of the plan file holding this doc, else nothing; its edits are written through to the doc, the source of truth. After `PLAN_COPY: written through`, rewrite any repo copy from the doc (scan it first, as when you saved it). OUTCOME is `success`
only after `DESIGN_DOC: ok`; otherwise use `abort` if the user ended the session, else `error`.

