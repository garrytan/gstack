# Tutorial: your first sprint with gstack

You will install gstack with the default Core-10 skill set and take one real feature from rough idea to an open pull request in four commands: `/office-hours` → `/review` → `/qa` → `/gstack-ship`. Everything in this walkthrough works out of the box with `./setup` — no opt-in packs required.

## What you'll need

- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) (or another supported host; see [Running gstack on other agents](hosts.md))
- Git and [Bun](https://bun.sh/) v1.4.2 or newer (on Windows, also Node.js; see [Install details](install.md))
- Any git repository where you have a small feature or bug fix ready to build on a branch

## Step 1: Install gstack (Core-10 default)

Clone gstack and run `./setup`:

```bash
git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack && cd ~/.claude/skills/gstack && ./setup
```

Bare `./setup` installs the **Core-10** workflow skills (`/office-hours`, `/autoplan`, `/plan-ceo-review`, `/plan-eng-review`, `/review`, `/qa`, `/gstack-ship`, `/careful`, `/freeze`, `/unfreeze`) plus `/gstack-upgrade` so startup context stays small. Using Codex or another agent instead of Claude Code? Clone to `~/gstack` and run `./setup --host codex` (or your host name from [hosts.md](hosts.md)).

From the checkout where `./setup` just finished, confirm the install is healthy without making any API call:

```bash
./bin/gstack-doctor
```

Every core row (`install`, `state root`, `bun`, `hooks`) should report `ok` (or `not configured` for optional extras you have not set up yet). Restart Claude Code so it picks up the newly registered skills.

## Step 2: Frame the feature with `/office-hours`

Open your repository in Claude Code, create a feature branch, and start with a rough description of what you want to build:

```
/office-hours I want to add CSV export to the invoices page
```

Instead of jumping straight into code, `/office-hours` asks a short sequence of sharp questions to pin down the real problem:

- Who actually needs this output and what they do with it right after downloading it
- What already exists in the codebase that you can reuse instead of rebuilding
- What the narrowest useful version looks like for this sprint, and what stays out of scope

Answer plainly in a sentence or two per question. At the end, `/office-hours` writes a concrete design summary and saves it under your project's gstack state folder so later skills can check your implementation against what you agreed to build.

> **Want deeper architecture review before coding?** Core-10 also includes `/plan-ceo-review`, `/plan-eng-review`, and `/autoplan` for larger changes. For a focused first sprint, `/office-hours` is enough to start coding cleanly.

## Step 3: Build the slice

Implement the change in your normal Claude Code session using the design summary from Step 2.

If you want extra guardrails while editing — for example, when touching migrations, scripts, or a shared module — Core-10 includes two optional safety toggles:

- `/careful` warns before destructive commands like `rm -rf`, `git push --force`, or `DROP TABLE`.
- `/freeze src/invoices/` restricts edits to one directory until you run `/unfreeze`.

Commit your working changes on the feature branch (or leave them staged/unstaged in the branch) when the implementation looks solid.

## Step 4: Run `/review` before testing or shipping

Once the feature works locally, ask for a pre-landing review of your branch diff:

```
/review
```

`/review` reads your diff against the base branch and checks for real defects that slip past unit tests: unhandled edge cases, broken error paths, stale state, security or data-integrity bugs, and drift from the design doc you wrote in Step 2.

- Fix any blocking issues `/review` flags (for clear, mechanical fixes it asks before applying or applies and explains what changed).
- Review informational notes and decide which ones are worth fixing now versus leaving out of scope.
- Re-run your project's tests after applying fixes.

## Step 5: Verify real behavior with `/qa`

Next, test the change end to end as a real user would:

```
/qa
```

- **Web apps:** `/qa` opens your running dev server (using Aside on macOS 15+ when open, or gstack's bundled Chromium fallback on Linux, Windows, or macOS without Aside), exercises the flows your diff touched, checks console and network errors, fixes clear breaks with regression tests, and re-verifies.
- **CLIs, APIs, libraries, or background jobs:** `/qa` skips the browser and runs live commands, HTTP requests, or fixture checks against your real code. See [QA without a webpage](qa-without-a-webpage.md) for examples.

When `/qa` finishes, it reports what it exercised, any bugs it fixed, and any gaps it could not run (for example, if no dev server was running).

## Step 6: Open the PR with `/gstack-ship`

When your tests and `/qa` checks are green, hand off the release mechanics to `/gstack-ship`:

```
/gstack-ship
```

`/gstack-ship` walks through the final checklist in order:

1. Syncs your branch with the base branch so you catch merge conflicts before opening the PR.
2. Runs your test suite and audits test coverage for the code paths your diff changed.
3. Runs its pre-landing review gate so nothing unreviewed sneaks into the final commit.
4. Pushes your branch and opens a pull request with a concise, plain-English summary of what changed, why, and how it was verified.

You end the sprint with a clean, tested, reviewed PR ready for your teammates to merge.

## What you built

In one cycle using only the default Core-10 install, you:

- Verified your gstack install with `gstack-doctor`
- Turned a rough idea into a concrete design summary with `/office-hours`
- Caught structural and edge-case bugs before PR review with `/review`
- Verified the running feature end to end with `/qa`
- Synced, tested, and opened a clean pull request with `/gstack-ship`

## What to do next

- **Add specialized skills when you need them:** browse the opt-in packs (`design`, `browser`, `ios`, `release`, `ops`, `dev-tools`, `gbrain`) in [Install details](install.md#skill-packs-core-10-default-and-opt-in-packs) and add one with `~/.claude/skills/gstack/setup --pack <name>` or a single skill with `--add-include <skill>`.
- **Generate full docs for a feature:** try the [90-second documentation tutorial](tutorial-document-generate.md).
- **Explore every skill:** read [Skill deep dives](skills.md) for detailed workflows and examples.
- **Pick an update channel or upgrade later:** see [Releases and update channels](releases.md).
- **Hit a warning or error message?** Look up the exact fix in [Troubleshooting gstack messages](troubleshooting.md).
