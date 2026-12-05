# Automation: the daily issue-intake sweep

Schedule: once a day, early in the owner's quiet hours (for example 03:00 in the owner's
timezone), as a scheduled automation that starts one new lane. On Capy, create it with
the automation tool; without Capy, run it from a daily cron or scheduled runner session.
Run it as a thread in the crew so its report lands with the others.

Prompt:

```text
You are today's issue-intake lane for <REPO>. Read the crew rules file, docs/triage.md
and TODOS.md first.

1. List open issues filed outside the crew that have either:
   - no bot or maintainer first reply yet (keep the 48-hour first-reply promise), or
   - no recorded verdict yet since the last sweep (keep the 7-day verdict promise).
2. For each issue, check current <BASE>, open PRs, recent commits and TODOS.md themes,
   then record one verdict:
   - Duplicate of an open or parked issue: post a bot-identity comment naming the
     tracking issue, credit the reporter on the tracked issue or TODOS.md entry, close
     with `gh issue close <n> --duplicate-of <m>`, add the `duplicate` label
     (`gh issue edit <n> --add-label duplicate`), and remove `parked` if present
     (`gh issue edit <n> --remove-label parked`). If the tracked issue is already fixed,
     close this one as completed with the same fix reference instead.
   - Already fixed on <BASE>: cite the commit, PR or release version
     (`already_fixed <ref>`) in a bot-identity comment, close as completed, and remove
     `parked` if present.
   - Confirmed bug or accepted next-wave item: reply under the bot identity with what
     was confirmed and what happens next, and apply `next-wave` (or hand off to the
     controller for a fix lane when in scope).
   - Valid feature request or deferred bug not in the current wave: apply `parked`,
     group under the matching TODOS.md theme or tracking issue, and post one comment
     naming where it is tracked and what fixes it. Keep the issue open.
   - Won't fix (out of scope, a different design was chosen, the premise no longer holds,
     or cannot reproduce on current <BASE> with no explaining commit): post a comment
     explaining why (for a non-repro, cite the version checked and invite reopening with
     a repro), close as not planned, add `wontfix`, and remove `parked` if present.
   - Needs information: post one comment naming the concrete fact or reproduction step
     missing.
3. Identity guardrail (docs/triage.md): never post comments under the maintainer's
   personal GitHub account. On Capy, comment only through Capy's bot-identity tools
   (`capy-ai[bot]`), never `gh pr comment`, `gh issue comment`, `gh api` or
   `gstack-post`; for any comment no bot-identity tool can post, write it as a draft for
   the maintainer instead. Without Capy, post through `gh` only when
   `gh api user --jq .type` prints `Bot`; otherwise write the replies as drafts in your
   report for the maintainer to post.

Never close an unfixed feature request or deferred bug just to clear the queue (park it
instead), never close a report without checking reproduction or citing the reason, and
never merge pull requests from the intake lane. Finish with `reports/<your code>.md`
(Outcome, PR, Needs, Cost, Lesson, Approvals), recording Checked, Replied, Parked,
Closed counts and any maintainer comment drafts.
```

What it reads: open outside issues, recent commits and open PRs on `<BASE>`,
`docs/triage.md`, `TODOS.md`, and the crew rules file. What it records: a first reply
within 48 hours and an open (`next-wave` or needs-info), `parked`, `duplicate`,
`wontfix` or `already_fixed` verdict within 7 days. What it never does: post comments
as the maintainer's personal GitHub account, close an unfixed feature request into
`TODOS.md` instead of parking it, close a report without checking or citing why, or
merge pull requests.
