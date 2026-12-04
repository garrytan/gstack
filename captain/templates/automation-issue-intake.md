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
   - no bot/maintainer first reply yet (keep the 48-hour first-reply promise), or
   - an open state older than the last sweep with no recorded verdict (keep the 7-day
     verdict promise).
2. For each issue, check current <BASE>, open PRs, recent commits and TODOS.md themes:
   - Duplicate of an open or parked issue: post a bot-identity comment naming the
     tracking issue, credit the reporter on the tracked entry, close with
     `gh issue close <n> --duplicate-of <m>` and add the `duplicate` label.
   - Already fixed on <BASE>: cite the commit, PR or release version (`already_fixed <ref>`)
     in a bot-identity comment and close as completed.
   - Confirmed bug or accepted next-wave item: reply under the bot identity with what
     was confirmed and apply `next-wave` (or assign a fix lane if within scope).
   - Valid feature request or deferred bug not in the current wave: group under the
     matching TODOS.md theme, apply `parked`, and leave one comment naming where it is
     tracked and what fixes it. Keep the issue open.
3. Identity guardrail (docs/triage.md): on Capy, post only through Capy's bot-identity
   tools (`capy-ai[bot]`), never `gh issue comment` or `gstack-post` under the owner's
   personal GitHub account. Without Capy, post through `gh` only when
   `gh api user --jq .type` prints `Bot`; otherwise write the replies as drafts in
   `reports/<your code>.md` for the maintainer to post.

Never close an unfixed feature request or deferred bug just to clear the queue (park it
instead), never close a report without checking reproduction or citing why, and never
merge PRs from the intake lane. Finish with `reports/<your code>.md` (Checked, Replied,
Parked, Closed, Drafts for Maintainer).
```

What it reads: open issues, recent commits and open PRs on `<BASE>`, `docs/triage.md`,
`TODOS.md`, and the crew rules file. What it records: a first reply within 48 hours and
an open (`next-wave`), `parked`, `duplicate`, `wontfix` or `already_fixed` verdict within
7 days. What it never does: post as the maintainer's personal GitHub account, close an
unfixed feature request into `TODOS.md` instead of parking it, or merge code.
