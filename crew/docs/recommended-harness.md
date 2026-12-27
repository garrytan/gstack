# The recommended harness: gstack + Capy, from zero to a crew

How a crew works is one page, [/captain](../../captain/SKILL.md): a daily limit, and whoever writes a
change lands it. This guide sets up what that page needs, then covers the release and the
scorecard. Every path and check name below is configurable; nothing here depends on gstack's own
repository.

## Day 0: install

### 1. The user-scope gstack skill (Capy)

Run the one-shot bootstrapper from a fresh Capy thread (no manual copying or
hand-pasting `AGENTS.md` needed):

```bash
git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git /tmp/gstack-bootstrap && bash /tmp/gstack-bootstrap/capy/bootstrap.sh
```

`capy/bootstrap.sh` auto-detects `~/.capy/drive/user-*/` (pass `--scope org`
for an org Drive or `--drive <path>` when multiple drives exist), installs all
tracked files from `capy/skill/gstack/` (`SKILL.md`, `captain.md`,
`factory.md`, `lane-card.md`, `scripts/install.sh` with `+x`) into
`<drive>/skills/gstack/` without clobbering an existing `preferences.yaml`,
and idempotently inserts a marked starter block
(`<!-- gstack-capy-bootstrap:start -->` / `<!-- gstack-capy-bootstrap:end -->`)
into `<drive>/AGENTS.md`. By default the starter block enforces safe
ask-before-merge; pass `--merge-on-green` only when opting in to autonomous
merge-on-green. It then runs `scripts/install.sh --check` (installing gstack
on the machine first if absent, unless `--check-only` or `--skip-check` is
passed) and prints `CAPY_BOOTSTRAP: ok ...` along with the next steps to ask
about merge-on-green and set up a Captain.

What that buys you: every thread runs `bash scripts/install.sh --check
[--for <skill>]` first and reports exactly one trailer, `gstack: ok <revision>
for=<skill>` or `gstack: fail <ids>`. The install is about 30 seconds cold
and prints the `GSTACK_LAUNCH:` assignments every later command needs
([docs/capy-install.md](../../docs/capy-install.md)). A thread that runs `/gstack-ship` installs
with `--for ship`; a planning-only verdict (`SKIP pins (planning-only)`) does
not admit `/gstack-ship` or `/review`.

Two things the first week taught every crew:

- **Most threads never install.** The rule installs right before the first
  workflow, so a thread that does not plan one never gets `/review`
  either. If most threads in a project run a workflow, bake
  gstack into the project's Capy Setup snapshot instead
  ([capy-install.md#bake-into-a-capy-snapshot](../../docs/capy-install.md#bake-into-a-capy-snapshot)):
  each session then pays only the check.
- **One revision per thread.** Subagents on fresh machines install
  separately and can land one patch apart. Put the minimum revision your crew
  needs in the crew rules and have every first report quote the trailer, so a
  lane that is behind says so.

### 2. The repository

The harness reads four files from the repository. A team can adopt them one at
a time; each is independent.

| File | Why | Without it |
|---|---|---|
| `.gstack/pregate.json` | Maps changed paths to test lanes, so `/gstack-ship` runs the tests that cover the diff and the remote gate selects correctly ([docs/pregate.md](../../docs/pregate.md)) | `/gstack-ship` warns on every touched file with no test lane (`PREGATE_NO_POLICY`) and prints a starter policy; the selected tests still run. A policy that sets only `timeout_s` or other keys without `dependencies`, `empty_lanes`, `selection` or `local` behaves the same. Write it once, from one owner, before the crew starts. |
| `.gstack/ship-policy.json` | `queue_mode`, the `train` block (gate and free workflow names, the full-gate check, the train size and fill wait), the stamp files ([docs/ship-policy.md](../../docs/ship-policy.md)) | Per-PR queue; `train …` refuses with `QUEUE_TRAIN_OFF`. |
| `CHANGELOG.md` + `VERSION` | A stamp per merge and a twice-weekly release with notes ([docs/releases.md](../../docs/releases.md)) | Skip the version and changelog steps; the train still works on the tree receipt. |
| How to test and land, in a short `AGENTS.md` | Focused checks while working, everything known fixed before one push, a failure is yours until `main` fails the same way | Threads retry blindly and report passes from older revisions. |

Merge trains are optional. They need one thing, a `.github/workflows` gate the train can
dispatch: a workflow that accepts `workflow_dispatch` with the
train nonce and publishes a check (`full_gate_check`) and a record artifact on
the train head. gstack's own `evals.yml` is the reference; a repository with a
plain test workflow sets `gate_workflow` to it and gets a train without paid
cases.

### 3. The Captain (Capy)

Create a Captain from the Capy app (New Captain) or with `tools.captain.create`, and give it
[/captain](../../captain/SKILL.md). It asks you for a daily limit and whether workers may merge
green changes, and writes your answers in `CREW.md` on its Drive, which every crew thread reads.
Set a Budget too (the Captain's New tab → Limits): Capy enforces that one itself.

Questions to you come as [approval cards](../../capy/skill/gstack/captain.md#the-approval-card).
The landing commands, merge trains and the archive check are in [captain.md](captain.md).

## The stable release

`.github/workflows/weekly-release.yml` ("Stable release") runs
`crew/scripts/release-cut.ts --daily` every day at 14:00 UTC: a regular cut on Monday
and Thursday, an important change's cut after 24 hours and a forced cut when
`stable` is a week old ([the daily check](release-cut.md#the-daily-check)). It never
moves `stable` more than once in 72 hours otherwise, except for a verified
security or regression fix (`--security` or `--regression`, with `--ref`): it takes the newest green commit on main's first-parent history
(its required check succeeded, the backstop check succeeded, every check run
completed and none failed, no active freeze), tags it `v<VERSION>`, publishes a
GitHub Release whose notes list every change in the CHANGELOG versions since
the previous release, one line each with the pull request that made it
([release notes](release-cut.md#release-notes)), and fast-forwards `stable`. New installs and team-mode installs
follow `stable`; `gstack-config set update_channel main` follows every merge. A
hotfix is `--ref <sha on main>`, held by the same floor. Details, the floor's
refusal codes and the "nothing green in the window" failure mode:
[crew/docs/release-cut.md](release-cut.md) (update channels live in [docs/releases.md](../../docs/releases.md)). A repository adopting this
copies the workflow, sets its required check and backstop check names
(`REQUIRED_CHECK`, `BACKSTOP_CHECK`), and keeps the CHANGELOG headline
convention ([docs/CHANGELOG_STYLE.md](../../docs/CHANGELOG_STYLE.md)).

Watch for release starvation: when trains merge faster than the backstop
settles, most main commits are superseded before they are gated and the week
can end with no candidate. The fix is in tooling (accept a commit a green train
record covers), not in holding slots by hand.

## The factory scorecard

`bin/gstack-factory-scorecard` reads one window (default 7 days) from GitHub
through `gh` and prints a Markdown table plus a CSV; `/retro` runs it as
Step 7.5 when `gh` is authenticated. Read-only, no paid work; it downloads the
small verdict and flake artifacts, so a busy repository takes a few minutes
(`--max-artifact-runs` caps that). Every line prints its counting rule, and a
line whose input could not be read says `unavailable (<reason>)` rather than 0.

```bash
gstack-factory-scorecard --repo owner/name --since-days 7 \
  [--crew login,login] [--gate-workflow evals.yml] [--free-workflow free-tests.yml] \
  [--train-prefix train/] [--ready-marker 'READY #\d+|SHIP_RECEIPT:'] [--pass-marker '"passes": (\d+)|passes=(\d+)'] \
  [--plumbing-paths <glob,glob>] [--out-dir .context/factory-scorecard] [--now <iso>]
```

`--repo` defaults to the origin remote's owner/name on github.com (or
`GH_HOST`) and is required without one. Each run writes this window's `scorecard.md` and `scorecard.csv`
to `--out-dir` and appends the same rows to `trend.csv` there, so a weekly
retro accumulates its own trend without renaming files.

The window is `[now - since-days, now)`: `--now` (default: the current time)
sets its end, and every line counts only items inside it, so a past week
measured later does not count anything that happened after that week.

| Line | How it is counted | What one of the best software factories would show |
|---|---|---|
| Merged PRs | `merged_at` in the window, base = default branch; crew by `--crew` logins, else author association OWNER/MEMBER/COLLABORATOR | several merges a day, every day; outside contributions land in the same week |
| Lead time, created → merged | PR `created_at` to `merged_at`, median and p90 | median under 24h, p90 under 3 days (DORA "elite" change lead time is under a day) |
| Lead time, READY → merged | first PR comment matching `--ready-marker` at or before `merged_at`; PRs with no such comment are left out and counted | under 2h; every merged PR carries a READY comment |
| Review passes per PR | the largest count `--pass-marker` captures in the PR body (the ship receipt's `"passes": N` once /gstack-ship writes it) or a PR comment (`passes=N`, `REVIEW_PASSES: N`), median and p90 | median 1 pass |
| Gate runs green / red / cancelled | completed runs of the gate workflow (`workflow_dispatch` by default; `--gate-event any`); cost from the run's `report-verdict-a*` artifact (`collector-outcomes.json` `.verdict.costUsd`), else the `**$N** rule/judge cost` or `cost=$N` line of the PR's verdict comment | green on 95%+ of runs, cancelled near 0, cost known for every run |
| Known gate cost per merged PR | known cost / merged PRs; unknown-cost runs make it a floor | known, stable or falling week over week |
| Red-train rate | distinct head branches starting with `--train-prefix`, each counted once, since a train's bisect and rebuild run on its own `train/<nonce>` branch; cancelled runs excluded, and a branch with only cancelled runs left out; a train is red when any of its non-cancelled runs did not succeed, even if a later rebuild did; red backstops and screens shown beside it | under 5% (each red train is a bisect plus a rebuild, about two gates) |
| Flaky events | `flake-records-a*` records of the newest gate runs (count, known rerun spend) and `flake-ledger-*` entries of free runs on the default branch; a run whose artifacts cannot be read is counted and named, never scored 0, and a main push that reused its pull request's run (no shard artifacts, `reuse` job green) is left out and named | 0 repeat cases; under 1 flaky case per 10 gates; free retries under 1% of runs |
| Issues opened / closed | GitHub search, created and closed in the window | closed ≥ opened; nothing severe older than a week |
| Releases cut | releases published in the window, drafts excluded | at least one tagged release a week, on schedule |
| Self-plumbing PR share | off by default (`not configured`); with `--plumbing-paths <glob,glob>` (for example `bin/gstack-pregate*,bin/gstack-review-*,bin/gstack-ship-*,scripts/**,.github/**,crew/**`), merged PRs whose every non-neutral changed path (and a rename's old path; ignoring `changelog.d/**` and `docs/**` when other paths exist) matches one of the comma-separated globs (`*` stays inside a folder, `**` crosses folders); any other path or a PR touching only neutral paths counts as product, and turning it on reads each merged PR's changed-file list | a small share that falls over time: most merges change the product, not the tooling that builds it |

The third column is a bar, not a boast: it is what DORA's elite band and the
best-run open source projects show, and it is in the table so a reader sees
the gap next to the number.

### Where gstack's own numbers stand

Measured on gstack's repository with this tool for the week of 2026-10-19
through 2026-10-25, UTC (`--now 2026-10-26T00:00:00Z --since-days 7`; the first
full week of trains and `/gstack-ship`-before-READY; 83 merged PRs, 54 gate runs,
artifacts read for all 54):

| Line | gstack, that week | Against the bar |
|---|---|---|
| Merged PRs | 83 (crew 80, outside 3) | volume is there; the 3 outside PRs are bot PRs (2 from github-actions, 1 from dependabot), and outside contributions are ported by the crew rather than merged from forks |
| Lead time, created to merged | median 6.5h, p90 20.0h | inside the bar on both |
| Lead time, READY to merged | no number: 0 of 83 PRs had a READY comment | the crew reported in-thread; the line needs a READY comment on the PR |
| Review passes per PR | no number: 0 of 83 PRs carried a pass count | the receipt's `passes` field lands with /gstack-ship's convergence rule; until then crews record the count in the READY block, and the marker reads it from a PR comment |
| Gate runs | 52 green / 2 red / 0 cancelled; known cost $1,361.94 on 52 of 54 runs | green rate 96%; cost unknown only on the 2 red runs (the red train and the red screen) |
| Known gate cost per merged PR | $16.41 (a floor) | trains averaged $32.48 each for up to 5 PRs (21 trains with a known cost), screens $21.18 each (29 with a known cost) |
| Red-train rate | 5% (1 red of 22 trains; 0 red backstop, 1 red screen) | the tool rounds 1 of 22 (4.5%) to 5%, so this is just under the 5% bar; the 1 red screen is counted separately from trains |
| Flaky events | 17 paid flake records across 11 cases, each passing its one rerun (rerun spend $7.20); 17 free-suite retries in 17 of 83 runs | above the bar on all three: 0.31 flake records per gate against 0.1, 4 cases that flaked more than once against 0, and 20% of free runs retried against 1%. One case (`ship-docsync-current`) did it four times in three days |
| Issues opened / closed | 28 / 51 | inside the bar |
| Releases cut | 0 | none inside the week: the first weekly release, v1.91.242.0, was published at 12:01 UTC on 2026-10-26, just after the window closed (see the starvation caveat above) |

Read the gap honestly: lead time and throughput are where they should be, the
gate is green and its cost is mostly known, and flakiness is the line that is
not. The scorecard's job is to
show next week whether it moved. The inventory lane's per-PR baseline CSV in
the Captain's Drive holds the longer history behind these numbers; from here on
`trend.csv` in `--out-dir` carries the weeks.

## What is Capy-specific and what is not

| Concern | Harness-generic (any host) | Capy-specific |
|---|---|---|
| Install and health | `./setup`, `gstack-doctor`, `gstack-upgrade` | the user-scope skill folder, `scripts/install.sh --check` and its trailer, the project Setup snapshot |
| Running a workflow | the SKILL.md files, `GSTACK_SESSION_KIND=unattended`, `GSTACK_RESULT:` lines | the `GSTACK_LAUNCH` assignments, `GSTACK_CAPY=1` and the `capy-asks` block, no enforced hooks (safety skills are advisory) |
| Approvals | `gstack-approvals`, `gstack-owner-brief render --captain`, the `## Approvals` table | the Captain relay (`needs_you`), the Captain drive `approvals/` mirror |
| Pull requests | `/gstack-ship`, the ship receipt, `gstack-pr-shots` | `tools.pr.create` (callbacks), `tools.pr.uploadAsset` (before/after images) |
| Merging | `gstack-ship-queue` (`ready`, `land`, optional trains), `gh pr merge --match-head-commit` | nothing: the thread that wrote the change lands it |
| Flaky pass | the rerun rule, `flake-records-a*` and `flake-ledger-*` artifacts, `test:health` | a scheduled thread |
| Release | `release-cut`, `weekly-release.yml`, the `stable` channel | nothing |
| Scorecard | `gstack-factory-scorecard`, `/retro` Step 7.5 | nothing (the CSV can be kept in the Captain's Drive) |
| Memory | `reports/<code>.md` | the Drive scopes they live in |

## Where things live

| What | Path |
|---|---|
| The user-scope skill and the Captain guide | `capy/skill/gstack/SKILL.md`, `capy/skill/gstack/captain.md`, `capy/skill/gstack/scripts/install.sh` |
| How a crew works, and its commands | `captain/SKILL.md`, `crew/docs/captain.md` |
| Install on Capy, snapshots, the launch line | `docs/capy-install.md` |
| Ship policy, queue and trains | `docs/ship-policy.md`, `lib/ship-queue*.ts`, `crew/lib/ship-queue-*.ts` (trains and waves), `bin/gstack-ship-queue`, `bin/gstack-restamp` |
| Pregate and lanes | `docs/pregate.md`, `bin/gstack-pregate` |
| Flaky reruns and records | `docs/TESTING_INTERNALS.md#flaky-reruns`, `scripts/lib/paid-rerun.ts`, `scripts/lib/ci-history.ts` |
| Stable release | `crew/docs/release-cut.md`, `docs/releases.md`, `crew/scripts/release-cut.ts`, `.github/workflows/weekly-release.yml` |
| Scorecard | `bin/gstack-factory-scorecard`, `lib/factory-scorecard.ts`, `retro/SKILL.md.tmpl` Step 7.5, `test/factory-scorecard.test.ts` |
