# Automation: the daily issue-intake sweep

Schedule: once a day, early in the owner's quiet hours (for example 03:00 in the owner's
timezone), as a scheduled automation that starts one new lane. On Capy, create it with
the automation tool; without Capy, run it from a daily cron or scheduled runner session.
Run it as a thread in the crew so its report lands with the others.

Prompt:

```text
You are today's issue-intake lane for <REPO>. Read the crew rules file, docs/triage.md
and TODOS.md first.

1. List open issues filed outside the crew that have any of:
   - no bot or maintainer first reply yet (keep the 48-hour first-reply promise),
   - no recorded verdict at all yet (keep the 7-day verdict promise), or
   - new reporter activity after the last recorded verdict.
   Skip already-parked or needs-info issues with no new reporter activity so the sweep
   does not post duplicate replies. In draft-only mode (when step 2 cannot post under a
   bot identity), check the previous intake report's Maintainer Drafts list and note
   already-drafted issues with no new reporter activity once under `Still awaiting
   maintainer` instead of re-drafting them.
2. Identity guardrail first (docs/triage.md): never post comments under the maintainer's
   personal GitHub account, and never close or relabel an issue before its explanatory
   comment has been posted under a bot identity.
   - On Capy: comment only through Capy's bot-identity tools (`capy-ai[bot]`, such as
     `tools.pr.comment` on pull requests), never `gh pr comment`, `gh issue comment`,
     `gh api` or `gstack-post`. Because Capy has no bot-identity GitHub issue comment
     tool, leave GitHub issue state and labels unchanged and write both the comment text
     and the proposed label/close actions in the Maintainer Drafts section of your report.
   - Without Capy: post through `gh` only when `gh api user --jq .type` prints `Bot`;
     otherwise leave issue state and labels unchanged and write both the comments and the
     proposed label/close actions as maintainer drafts in your report.
3. For each selected issue, check current <BASE>, open PRs, recent commits and TODOS.md
   themes, then record one verdict (posting the comment and applying the state/label
   changes only when step 2 confirms a bot identity for that target; otherwise drafting
   both together for the maintainer):
   - Duplicate of an open or parked issue: post a bot-identity comment naming the
     tracking issue, credit the reporter on the tracked issue or TODOS.md entry, then
     close with `gh issue close <n> --duplicate-of <m>`, add the `duplicate` label
     (`gh issue edit <n> --add-label duplicate`), and remove `parked` if present
     (`gh issue edit <n> --remove-label parked`). If the tracked issue is already fixed,
     close this one as completed with the same fix reference instead.
   - Already fixed on <BASE>: post a bot-identity comment citing the commit, PR or
     release version (`already_fixed <ref>`), then close as completed and remove
     `parked` if present.
   - Confirmed bug or accepted next-wave item: reply under the bot identity with what
     was confirmed and what happens next, then apply `next-wave` (or hand off to the
     controller for a fix lane when in scope).
   - Valid feature request or deferred bug not in the current wave: post one comment
     naming where it is tracked (matching TODOS.md theme or tracking issue) and what
     fixes it, then apply `parked`. Keep the issue open.
   - Won't fix (out of scope, a different design was chosen, the premise no longer holds,
     or cannot reproduce on current <BASE> with no explaining commit): post a comment
     explaining why (for a non-repro, cite the version checked and invite reopening with
     a repro), then close as not planned, add `wontfix`, and remove `parked` if present.
   - Needs information: post one comment naming the concrete fact or reproduction step
     missing.

Never close or relabel an issue before its explanatory comment is posted under a bot
identity, never close an unfixed feature request or deferred bug just to clear the queue
(park it instead), never close a report without checking reproduction or citing the
reason, and never merge pull requests from the intake lane. Finish with
`reports/<your code>.md` (Outcome, PR, Needs, Cost, Lesson, Approvals), recording Checked,
Replied (posted), Drafted for Maintainer (separate from posted replies), Parked, and
Closed counts along with any pending comment and state-change drafts.
```

What it reads: open outside issues, recent commits and open PRs on `<BASE>`,
`docs/triage.md`, `TODOS.md`, and the crew rules file. What it records: a first reply
within 48 hours and an open (`next-wave` or needs-info), `parked`, `duplicate`,
`wontfix` or `already_fixed` verdict within 7 days (or bundled comment + state-change
drafts for the maintainer when no bot identity can post to the target). What it never
does: post comments as the maintainer's personal GitHub account, close or relabel an
issue without first posting its explanatory comment under a bot identity, close an
unfixed feature request into `TODOS.md` instead of parking it, or merge pull requests.
