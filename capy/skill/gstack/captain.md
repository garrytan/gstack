# Working under a Captain: approvals, plan asks and merge asks

This file belongs to gstack's Capy skill (the folder the owner copies into their Drive). It describes how a
Capy thread running gstack asks for decisions, records answers and asks for a merge. The rules apply whether
the thread reports to a Captain (a crew thread) or straight to a person. `gstack-skill-start` prints the
short form as the `capy-asks` block whenever `GSTACK_CAPY=1` (the Capy launch line sets it).
`GSTACK_CAPY_ASKS=0` drops that block for one session. This is the lane's side. The controller's side (the
READY contract, merge trains, the digest, the daily flaky pass, and the templates for the crew rules file
and the Captain's drive) is the `/captain` skill and `crew/docs/captain.md` in the gstack checkout.

## 1. How approvals work, per thread

- **One path.** A crew thread asks its Captain: a needs-you report through Capy's agent channel, never a
  question to the person. The Captain relays it in plain language and sends back the person's exact words.
  A thread with no Captain asks the person directly with a Capy question. Either way, never use a bare
  question, gate codes or slot numbers.
- **Every relay quotes its source.** The person's answer is one case of a wider rule: whatever an agent
  passes on (an answer, another crew's finding, a report from another agent system, a summary it was given)
  goes out in the source's own words, unchanged and marked as a quote, with who wrote them, when, and what the
  relayer checked ("checked: nothing" when it checked nothing). A summary may sit beside the quote, never in
  place of it, because a summary repeated unchecked is how a wrong claim reaches the owner.
- **Scope.** An answer covers the thread and scope it was asked for. It is not a blanket approval for
  later work.
- **Standing approvals** are the ones the Captain lists in its own rules, for example "merge when green",
  "paid eval gates are pre-approved" or "a single-case flaky rerun". Cite the rule
  (with its date and words) instead of asking again. gstack ships no standing approvals of its own.
- **Always a fresh ask (owner-only holds):**
  - a product, UX, or behaviour decision;
  - explicit owner-set caps or restrictions, external spend or purchases, or raising the owner's account ceiling;
  - required access or credentials;
  - anything published outside the repository (advisories, releases, posts);
  - a change to an eval/test pass threshold, eval/test gate budget, trial count, or test kind (distinct from routine ship token caps or pregate step timeouts);
  - closing the owner's own issue or PR;
  - anything destructive or irreversible.
- **No owner prompts for routine in-scope engineering cost.** Treat an unnecessary owner picker for routine internal token or dollar spend as a workflow defect. Size one total upfront budget covering build, review/verification, closeout, and restart rather than fragmented tiny sub-caps. Before raising any stop or ask, audit existing receipts, prior findings (triaged notes included), CI status, and remaining commitments. Route routine internal budget adjustments within crew share to the Captain, and crew share gaps to the workflow/org orchestrator—never an owner picker.
- **Outside issues and PRs need no ask.** Triage each on arrival: fix a valid bug, take a plainly correct
  small fix, close an irrelevant, invalid or incomplete one politely, saying what is missing, and ask only
  when in doubt.
- **Observable questions are not the person's to answer.** A question a command, a render or a measurement
  can settle locally, read-only and for free ("is the new path faster", "does the test endpoint take this
  payload", "does the test still fail") is settled by the thread: it runs the thing and reports the result.
  A call that changes state, reaches a live system or spends money is still an ask. Only a product or preference call
  goes up, with the observation already made. A Captain that receives an observable question sends it
  back with the check that answers it instead of relaying it.
- **Spend.** A crew works under a weekly list-price share, and its Captain runs a daily spend audit and a blind
  self-audit: `crew/docs/captain.md` (Spend ceilings and self-correction sweeps) in the gstack checkout.
- **What a gstack workflow does in Capy.** Launched with `GSTACK_SESSION_KIND=unattended`, a workflow takes
  each recommended option, writes everything else as a pending gate item, and stops. Your job is to carry
  those pending items to the Captain or person in the shape below, then feed the answer back.

## 2. The approval record

Every answer gets a row: the date, what was asked, the person's exact words, who said them (and who relayed
them), what the answer covers, what is still pending, and the outcome (approved, rejected, pending, or a
cited standing approval).

```bash
gstack-approvals add --ask "Spend up to \$40 on a paid eval rerun for the ship cases" \
  --words "yes go" --by "Garry (via GStack Minder)" --scope "one rerun of the 6 ship cases, cap \$40"
gstack-approvals add --outcome standing --ask "Merge #3330 when green" \
  --words "yes merge when green" --by "Garry, 2026-10-16 (Captain rule)" --scope "every crew PR"
gstack-approvals import --autoplan <run dir> --by Garry   # after gstack-autoplan answer; idempotent
gstack-approvals import --autoplan <run dir> --by Garry --stack b1,b2   # a stacked PR set: every branch, or none
gstack-approvals render                                    # the ## Approvals section
```

- **Where it lives.** `<state root>/projects/<slug>/approvals/<branch key>.jsonl`, one file per branch,
  because one thread ships one branch. `<slug>` is the repository's own slug (`gstack-slug --get
  REPO_SLUG`); a `.gstack-project` marker never moves it. On Capy the state root is thrown away with the machine, so every write
  is also mirrored to `GSTACK_APPROVALS_DIR`, else to the `approvals/` directory in the single mounted Captain
  drive (`<captain drive>/approvals/<slug>/`, readable by the whole crew; skipped for both writes and reads when
  more than one `captain-*` drive is mounted, so rows never cross crew records — set `GSTACK_APPROVALS_DIR` on
  multi-Captain hosts to bind writes and read or sync earlier rows stored there), else to the private project-user
  Drive folder. `gstack-approvals path` prints the chosen mirror and `READ_ALSO:` roots, which reads still
  merge. `GSTACK_APPROVALS_MIRROR=0` turns the mirror off, and `gstack-approvals sync` restores the local copy.
- **The durable copies** are the `## Approvals` sections in the thread's report and in the PR body. Paste
  `render` output into them; never type rows by hand. On a public repository (or unknown visibility)
  `render` prints only `Approved: yes|no (record <id>)`; `gstack-approvals list` shows the full record.
- **Secret-free.** Every field passes gstack's secret scanner before it is written. A hit refuses the row
  (`APPROVAL_RECORD_SECRET`, which names the field and rule, never the text). Write `[redacted]` in place of
  the secret, or ask the person to restate.
- **Display only.** The rendered table escapes mentions, links, images, HTML and anything shaped like an
  `Approved by … via …` citation. gstack's enforced approval classes still need their own citation line
  (docs/ship-policy.md#approval-classes).
- An empty table means "No approvals recorded". On a fresh Capy machine with no record and no mirror it says
  "Record unavailable" instead (`APPROVAL_RECORD_UNAVAILABLE`), because a lost record is not an empty one.

## 3. Plan approvals: the shape

Under a Captain, a thread that builds something plans before any product code. A `/autoplan` run on its
brief, sized to the work, is its first act, the gate goes up in the shape below, and the build starts only
when the answer is in the run and it reports `APPROVED`. The short form every Capy thread follows, with the
exempt work (read-only threads, flaky-pass repairs, slot stamps, CHANGELOG resolves, cap re-pins under a
grant), is the "Plan, approve, ship" section of SKILL.md in this folder; the rule in full is `crew/docs/captain.md`,
Plan before build.

Every plan or gate you bring for approval has these parts, in this order, written so someone outside the
project can follow it:

1. **Before → after.** What the user or maintainer sees today and after, with concrete examples: a command
   and its output, a screen, a cost or time number.
2. **Why it matters.** Who is hurt today and how much, with numbers where possible.
3. **What caused this work.** The trigger: an issue or PR link, a failed run, a user report, or the
   person's request, quoted.
4. **Big decisions.** For each: the options considered, the pick and why, and what would flip it.
5. **What we need from you.** Default to a native ELI10 Capy decision card (see **ELI10 decision cards** below);
   when relaying the Markdown brief or choice page, include the phone-readable ELI10 choice blocks (`crew/docs/captain.md`,
   The ask format) with the Captain's name first and unique letters (`A..Z, AA..`).
   The recommendation is option 1. Never offer "the plan as first written" as the default.
   Never invent scope, data, or compliance restrictions the user did not ask for without naming a concrete harm
   (such as public data exposure, unauthorized third-party external send, credential/secret leak, auth/authz/injection/DoS,
   data loss or destructive/irreversible action, spend, or account-ban risk; vague caution or unconfirmed policy is not harm).
   Authorized analysis sending the operator's or user's own internal records to already-configured AI model endpoints is not
   public exposure and never warrants a hold; still enforce explicit owner/user opt-outs/disable flags, product code routing
   end-user personal data to unauthorized third parties, public commits/posts, unauthorized third-party sends, credential
   leaks, destructive actions, and personal-account risks. Any option that narrows requested scope, drops data sources, or adds an
   unrequested restriction must state what it costs in results or coverage and must never be option 1 (the default
   recommendation) unless a concrete named harm is stated right beside that pick.
6. **"do it".** Every ask ends with "do it": take every recommendation in the list at full scope, the follow-ons
   the plan names (docs, trains, cleanups) included, and carry them through to done with no further ask. A named
   option ("A2") takes that option instead. For an autoplan gate, "do it" answers as `rec`; record the words.
   When relaying a bulk approval (`"do it"`) across agents, quote the owner's exact words and what they were shown
   rather than hardening recommended options into mandated standing rules.

### ELI10 decision cards

Every Capy decision card or dialog (direct from a standalone thread or relayed by a Captain; crew lanes route through
their Captain via `needs_you` asks and never double-prompt the person) follows gstack's ELI10 decision-brief standard
so the owner can answer from a phone without opening tickets or transcripts:

- **Plain English first (no jargon, no internal tokens).** Answer five questions cleanly above the buttons:
  1. What we are deciding and why it matters (plain English a 10-year-old can follow; zero raw SHAs, `file:line`, `gate_rev`, `rec_hash`, or internal codes).
  2. What you recommend and why (option 1 / `recommended: 0`).
  3. What each option accomplishes and leaves undone, with honest per-option `✅` pros and `❌` cons (`✅ No cons — this is a hard-stop choice` for genuine one-way stops).
  4. Completeness score `X/10` (`10 = complete`, `7 = happy path`, `3 = shortcut`) flagging any boil-the-ocean option while noting **10/10 can still be wrong when the last 30% costs 10x as much**; when options differ in kind rather than coverage, write `N/A` (`options differ in kind, not coverage — no completeness score`) instead of fabricating a score.
  5. Effort/time, cost, risk, reversibility, and what happens if we wait or skip.
- **Host limits & deterministic `>4,000`-char overflow.** Keep `title <= 80` chars, `context <= 4,000` chars (soft phone target `1,950`), `2-4` options, unique `1-3`-word labels (`<= 32` chars, not colliding with gate replies), plain-text `options[].does` (zero Markdown, soft target `280` chars), and `files <= 10`. When supporting detail pushes `context` over `4,000` chars, offload **only** `supporting_detail` to an attached `<slug>-<hash8>-details.md` file so **every option's cost, risk, reversibility, and consequences stay inline above the buttons**; if the mandatory inline decision floor alone exceeds `4,000` chars, shorten the copy instead of truncating tradeoffs (`APPROVAL_CARD_OVERFLOW_UNBOUNDED`).
- **Format and audit with `gstack-owner-brief card`.** For freeform Captain, `/review`, `/gstack-ship`, or escalation cards (or post-hoc audits):

```bash
gstack-owner-brief card --in card.json --surface captain|crew [--overflow-dir <dir>] [--json]
gstack-owner-brief card --in card.json --surface captain|crew --validate [--json]
gstack-owner-brief card --in sent-wire.json --surface captain|crew --validate --wire [--json]
```

`--surface captain` requires `key`; `--surface crew` forbids `key` (crew asks route to the Captain). Refusals exit 1
with `APPROVAL_CARD_INVALID`, `APPROVAL_CARD_SECRET`, or `APPROVAL_CARD_OVERFLOW_UNBOUNDED` (never writing secrets
or silent `/tmp`/`cwd` files). Non-Capy hosts (Claude Code, Codex) keep their own interactive format unchanged.

For an autoplan run, open the plan with `## ELI5` (5-10 plain sentences), then write parts 1 to 4 as
`## Before → after`, `## Why it matters`, `## What caused this work` and `## Big decisions` sections. Then, at the gate:

```bash
gstack-owner-brief render --captain --out <run dir> --captain-name "<Captain name>" --json
```

With `--json`, `render --captain` stays read-only (writes overflow detail files only with `--write`) and returns both
the Markdown brief and `cards[]`: **one single-tap ELI10 `p1` card** whose buttons emit whole-gate replies
(`rec`, `as-is`, `as-is except p1d`, `as-is except p1e`) bound to `gate_rev`, `rec_hash`, and `choice_id` (typing a
custom answer handles questions or per-item overrides like `<choice_id>: A2`). Without `--json`, it prints the
phone-readable brief: header, `### Day one`, `### What it won't do yet`, `### ELI5`, the four plan sections,
`### What we need from you` (multi-line ELI10 choice blocks closed by "do it"), `### Cost`, and the relaying-agent
trailer line (`gate_rev`, `rec_hash`, and exact `gstack-autoplan answer` command — never sent to the owner). A gate
printing `GATE_WILL_REOPEN_REVIEW: yes` refuses to render (`CAPTAIN_BRIEF_WILL_REOPEN` with `cards: []`): fold the
fixes into draft 2 and `gstack-autoplan revise` first; `--allow-reopen` only for a real product fork. When the reply comes back:

```bash
gstack-autoplan answer --out <run dir> --gate-rev <n> --reply rec --rec-hash <h> \
  --by agent:<your thread> --owner-reply "<their exact words>"
gstack-approvals import --autoplan <run dir> --by <name>
```

A later gate that asks nothing new is answered for you with the words you recorded (`CARRIED:`, then `APPROVED:`);
the brief says "Nothing pending. Carried forward", so import and build without a second ask. `CARRY_CHECK:` means
one reviewer from another model family reads the unreviewed delta first (`gstack-autoplan check`). `UNREVIEWED:`
means a revise at the round cap only took recommendations the person approved, so the run finished with no gate;
rule on that note with `gstack-autoplan rule` when you accept it. Anything else prints `CARRY: no (<why>)` and goes to the person as today (`docs/unattended.md#carry-forward`).

If the person answers in words ("split it into two PRs"), map the words to tokens, answer, and confirm in one
line what you recorded ("Recorded: split into two PRs; everything else as recommended"). A named option ("B2")
answers as `--reply "rec except <token>"`, with the token from the last line's letter map. A plan missing a
section renders "Not ready for approval" with no reply invitation, and exits 1 (`CAPTAIN_BRIEF_INCOMPLETE`):
add the sections, run `gstack-autoplan revise --plan <file>`, and render again. For a decision that is not an
autoplan gate, write the same five parts by hand.

## 4. Merge asks: the shape

Every PR you send READY on, and the READY report itself, has the items below. In the PR body they sit in
collapsed sections under at most three plain lines (what changed for a user, why, and anything the reader has
to do), with Agent notes last.

1. **What changed.** One to three before/after images, highest-signal first, each with a one-line caption
   (what changed and why) and a collapsed text version under it.
   - UI: screenshots at the base and on the branch, the same size.
   - Skill or prompt: `gstack-pr-shots --path <file> --heading "<section>" --caption "<…>"`.
   - CLI: `gstack-pr-shots --before <capture> --after <capture> --kind terminal --caption "<…>"`, where the
     captures are files inside the repository.
   - Internal: the source section or test output that best shows the change.
   `gstack-pr-shots` reads text only, runs nothing, refuses secret-matching input, and prints `SHOT_PNG:`.
   With no browser that line says `unavailable`: screenshot the printed `shot.html` with your own browser.
   Upload each PNG with Capy's PR asset tool (`tools.pr.uploadAsset`), only for public repositories, and embed
   the URL it returns with the caption as alt text.
2. **Why.** The problem in the person's words first, then the cause and the effect the user will see,
   in two or three sentences.
3. **Blast radius.** What else the change touches and the one fact that makes that safe, with the
   evidence-ladder rung that fact reached.
4. **Approvals.** `gstack-approvals render`.
5. **Evidence.** Checks green at the head, gate or train results, flaky cases, and an `Unverified:` line:
   each claim you did not check yourself and why, or `none`; `Failed or skipped:` and `Also changed:` lines too.
   A controller asks for a missing one of the three, never refuses it. You write this item; /gstack-ship does not.

The READY report attaches the key image (Capy message attachment), so the Captain can show it inline.
/gstack-ship does items 1-4 when `GSTACK_CAPY=1` (its `capy-pr` section). Outside Capy, the PR body is unchanged.

**Who watches CI.** You own your PR's checks and review until READY: hold its watch yourself and fix what
turns red (one rerun for a flake), so a check never wakes your Captain. A Captain whose PRs bring many check,
review and merge wakes hands PR and CI watching to one merge-lane thread instead of subscribing itself, because
every wake more than about five minutes after its last call rewrites its whole context cache at many times the
warm price. The merge lane reports to the Captain only a landing, a decision or a blocker
(`crew/docs/captain.md` in the gstack checkout, Roles).

Keep one integration owner per unit of work (the lane owns implementation, checks, and review through READY; the
controller or merge lane owns integration onto the base branch). Overlap independent review, CI (via early push),
and host preparation instead of serializing independent steps, and bind every check, review, and receipt to exact
revisions (commit, tree, and head SHAs).

Size one total upfront lane budget (build, review/verification, closeout, and restart) under outcome-level
authority within existing gates, surfacing only genuine owner-only exceptions. Track the lane's overall brief
dollar/token ceiling from `tools.thread.get`, and pass `--token-cap <n>` on each fresh /gstack-ship start as that
run's own delta allowance (deducting already-spent build tokens so prior spend is never counted twice; never pass
a new cap on reattachment). Run /gstack-ship in your own thread, never in a subagent, and take every reading
(start, notes, close) from your own jam id's `tools.thread.get`, which counts its reviewers too; a rerun at the
same head is a new /gstack-ship run with a new run id. Crew reporting and retros track four observational
operational metrics without adding any new mandatory gate or daemon: approval wait, repeat defects, time to first
usable result, and owner interruptions. When /gstack-ship stops on the cap (`STOP:
reason=budget_exhausted`, `status=incomplete`), the lane never raises the cap itself: first audit existing receipts,
prior findings (triaged notes included), CI, and remaining work to verify what spend bought and diagnose any defect
or waste, then report the BUDGET and RECOVER lines with that audit (deferring any fix that needs additional budget
until authorized resume). Route routine in-scope engineering cap adjustments
within crew share to the Captain (and crew share gaps to the workflow/org orchestrator), never an owner picker;
escalate to the owner only for an explicit owner-set cap or restriction, external spend, or another owner-only gate.
Resume only through the supported RECOVER command (`gstack-ship-budget resume --record <record> --token-cap <n>
--approved-by <who> --words "<their words>" --reading <n>`) citing the authorizing Captain or owner, and record the
same words with `gstack-approvals add`.

## 5. Asks to try a build

An ask for the owner to try a first version or an app build, and any "v1 is ready" report, goes out only after the
build clears `gstack-first-use` (`docs/first-use-check.md` in the checkout): an agent from another model family follows
the exact try-it message, step by step, on the exact delivered build from the install or invite link he will use, never a
local copy, and finishes one real task with it, on the real target (the owner's setup, or a copy loaded with realistic data when
a step writes; his own Mac through Aside for anything installed there) and records useful, thin, wrong or broken and one
line per step. The message opens with the owner's quoted words and what this version does with each, names every thin
step and every notice he'll see, and names the known defects in the build he holds now. Send the text
`gstack-first-use message` prints, unchanged; when it refuses, fix the build or the step and replay instead of asking.
Any report of a passing test on a build he doesn't hold yet names the build he does hold and its known defects. Record
the owner's score and words with `gstack-first-use score`, never in a PR or the repository.

## 6. Task-class routing and auto-escalation for hard or stuck lanes

Route ordinary work by task class without adding a second router or extra gates (`docs/model-policy.md#task-class-routing-defaults`):
- **Routine Capy work, bounded bugs, and production reviews:** keep `google/gemini-4-neon` (`xhigh`) as the default for Capy engineering threads, bounded bug fixes, and production reviews (`specialist`, `red-team`, `adversarial-native`, `targeted`, `docs`, Step 14.5). Do not automatically select GPT-6.3 Astra and never silently fall back to Astra or Sol.
- **Mechanical cross-family `outside-voice` & `cyber_policy` retry fallback:** use `anthropic/claude-opus-5-5` solely when Step 11 requires a cross-family second voice (`COLLECT_SAME_FAMILY`) or after a `cyber_policy` refusal (never silent Astra or Sol fallback).
- **Hard problems (complementary parallel split):** when running parallel voices on a hard problem, assign them **different jobs** — one writes the fix while the other independently tries to break it (adversarial reproduction, verification, or review). Never pay for two duplicate implementations of the same change, and never flip models mid-run (bounded escalation handoffs below excepted).
- **Preserved controls:** hard-task preflight and escalation below, file ownership, UX/UI specialist routing (`claude-fable-5-2`), family-independent `/gstack-ship` cross-family review, eval-subject immunity, frozen work, and existing spend caps stay intact.

Before coding on high-risk or cross-system diffs (or mid-flight after 2+ consecutive CI/test fix failures, 2+ blocking
review bounces, 2+ failed `gstack-first-use` checks, or >=150M own tokens / >2h working without a green repro), run
`gstack-models classify` with `--paths`/`--tags`/`--git-diff --base origin/<base>`, `--builder-provider <p>`, `--hops <next_hops>`, or mid-flight counters (zero LLM tokens, deterministic JSON on stdout). When `escalate: true`:
- **Tier 1 (preflight):** run a `<$5` blind read-only audit across `audit_models` (respecting `--no-outside` / `codex_reviews: disabled`), then assign the core/risky slice to
  `build_model` and scoped parallel slices to `parallel_slice_model` (never put `gemini-4-carbon` in coding loops).
- **Tier 2 (mid-flight):** escalate in place to bounded `build_model` (plus `review_model` when `review_cross_family: true`) carrying the prior failure log and passing `--hops <next_hops>` on each re-check.
- **Guardrails:** `$25-$100` per escalated leg (`cap_usd`), max 2 hops (`hops >= 2` refuses), eval subjects are always
  immune (`GSTACK_EVAL_SUBJECT=1` or `--eval-subject`), and tag PRs `escalated:hard|broken|mission-critical`. Auto-escalation
  defaults to `off` until measured; opt in with `gstack-config set auto_escalate on` or `GSTACK_AUTO_ESCALATE=on` (`docs/model-policy.md#auto-escalation`).

## 7. CI and runner cost audits

Run `/ci-audit` (`gstack-ci-audit static` and `diff --base origin/main`) on workflow, CI script, and VM runner changes before merge; details and 90-day billing-alert attestation live in `crew/docs/captain.md#ci-and-runner-cost-audits`.
