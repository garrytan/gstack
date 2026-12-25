# gstack

**gstack gives your coding agent skills for planning a change, reviewing it, and opening a pull request that says what was checked.** It works in Claude Code, Codex CLI (`$` instead of `/`) and [other coding agents](docs/hosts.md).

- `/office-hours` questions your idea before you build it.
- `/review` reads your changes for bugs that would break production, and fixes the ones it can prove.
- `/gstack-ship` runs your tests, checks your docs and opens the pull request.

In Claude Code, gstack also checks shell commands and asks before destructive ones. It can miss some.

We test gstack in public against the same model without it, and remove skills that lose. [Today's version hasn't been measured yet](#what-we-measured-and-on-which-version) on the tasks we used.

Start on any local diff with `/review`, or run `/gstack-ship` when ready to open a PR. Free and MIT-licensed, built by [Garry Tan](https://x.com/garrytan), President & CEO of [Y Combinator](https://www.ycombinator.com/), for daily use.

**Read next:** [Every eval, wins and losses](https://github.com/garrytan/gstack-evals) · [Four-week factory audit (4,552 PRs)](docs/research/2026-12-four-week-factory-audit.md) · [How one person's agent crews merged 197 PRs in 14 days, and what that number hides](capy/README.md) · [Why gstack](docs/why-gstack.md)

## What we measured, and on which version

**Today's gstack hasn't been measured on the tasks below.** These results come from older versions, and most of what they tested has since been removed or rewritten. We don't know yet whether today's version beats the plain model by enough to be worth its cost.

"Plain" is the same model without gstack. "After" means a build made after that release. Newest first; each date links to the full result.

| What we tested | Version | Result then, and its main limit | Today |
|---|---|---|---|
| Shipping workflow, GPT-6.3 Astra ([Dec 14](https://github.com/garrytan/gstack-evals/blob/6f24b9b2f5d125ad78b54bafe1bb95af14c538b9/wiki/board/2026-12-14-shipping-eff-stage0-overhead-stop.md)) | v1.111.1.0 | **Tie, at a much higher price.** Same outcome as plain on 12 of 12 tasks, at 7.43x to 10.99x the cost and 3.85x to 5.41x the time. The tasks were too easy to show a benefit. | **Changed** in v1.114.0.0: a change you can undo no longer gets a reviewer. |
| `/review`, GPT-6.3 Astra ([Dec 12](https://github.com/garrytan/gstack-evals/blob/7bbc62e58fa9baabd2c2e45e039815c6f22d6e65/wiki/board/2026-12-12-astra63-coding-and-review-results.md)) | after v1.110.3.0 | **Behind plain.** It caught fewer known blockers and raised 5.27 false ones per pull request, against 1.20. Incomplete: some plain runs had read gstack's review files. | **Rewritten.** v1.114.0.0 removed the specialist reviewers; v1.114.1.0 cut the instructions to about a quarter. |
| gstack installed but not mentioned, GPT-6.3 Astra (same report) | after v1.110.3.0 | **Tie.** 53 of 117 coding tasks passed, against 51 of 117 plain. Some runs hit a spending limit. | **Changed.** `/review` and `/autoplan` were rewritten, and `/qa` was removed. |
| `/review --army`, Claude Opus 5.5 ([Dec 5](https://github.com/garrytan/gstack-evals/blob/fe84a7ba84aa23536609fe30ac16c8a4c0ba2889/wiki/board/2026-12-05-review-5088-heldout-confirmation-results/README.md)) | after v1.108.0.0 | **Ahead of plain, with more false alarms.** It caught the known blocker, with at least half its blocking findings right, on 10 of 30 pull requests. Plain, run twice, did on 0 of 30. It raised 0.63 false blockers per pull request against 0.03, at more than twice the cost. All 30 were gstack's own pull requests. | **Removed** in v1.114.0.0. `/review` was rewritten, as above. |
| gstack installed but not mentioned, Claude Opus 5.5 ([Dec 2](https://github.com/garrytan/gstack-evals/blob/072f8f40fcb88a6980d2ec55bc278adc221a39cd/wiki/board/2026-12-02-core10-h124-bugfix-confirmation-results/README.md)) | after v1.106.3.0 | **Tie.** 82 of 120 bugs fixed, against 83 of 120 plain. With an extra hook it fixed fewer. | The hook was **never released**. The skills **changed**, as above. |
| `/gstack-ship`'s review panel ([Nov 23](docs/evals/ship-panel-plain-reads-results.md)) | after v1.102.2.0, going by the date | **Ahead of one plain read on Claude Opus 5.5:** 71 of 90 planted bugs against 38, at about 2.4x the cost. **No clear difference on GPT-6.2 Sol:** 58 of 90 against 46. On neither model was it shown to beat two plain reads plus a second model. | **Removed** in v1.114.0.0. Only a change that could do lasting harm gets a second look. |
| Destructive-command check ([Nov 21](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-11-21-geva-560-destructive-guard-before-after/README.md), [recount](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-11-22-geva-560-destructive-guard-counts-correction/README.md)) | v1.102.1.0 | **Caught 930 of 948 destructive commands, and stopped 981 of 253,084 harmless ones,** in a replay of commands agents had run. 98% of the destructive ones came from one benchmark. With nobody there to answer, most of its questions become warnings. | **Still on** by default in Claude Code. Its rules have changed since. |
| Full `/review`, Claude Opus 5.5 ([Nov 4](https://github.com/garrytan/gstack-evals/blob/917d212e1b5ea6d55d3c9e1d45220c5e0d3bd6b0/wiki/board/2026-11-04-geva-281-r2-after-pin-results-home-field.md)) | v1.94.39.0 | **Ahead of plain, at 8.9x the cost.** It caught known bugs in 22 of 84 tries, against 3 of 84. 41 of the 42 bugs came from gstack-family reviews. In a [later pilot](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-11-27-geva-590-review-models-results/README.md) it finished all its steps in 0 of 20 runs. | **Rewritten,** as above. |

**We delete what loses.** `/qa`, `/qa-only`, `/design-review`, `/cso` and `/investigate` are gone: asking the agent plainly did better, or about as well for less money. The [cut list](docs/cut-skills.md) has the numbers and what to ask instead. Every eval plan and result is in [gstack-evals](https://github.com/garrytan/gstack-evals).

## How it works

![The gstack loop: /office-hours writes a design doc, /autoplan writes the plan and asks for your approval, your agent builds, /review looks for serious bugs and fixes what it can prove, your agent tests the app and fixes what breaks, and /gstack-ship opens a PR that shows what was checked. In Claude Code, a guard checks shell commands along the way.](docs/images/gstack-loop.svg)

An illustrative end-to-end session (starting from a new idea; abridged):

```
You:    I want to build a daily briefing app for my calendar.
You:    /office-hours
Claude: I'm going to push back on the framing. What you described is a
        personal chief of staff, not a briefing app.
        [challenges your premises, writes a design doc the next skills read]
You:    /autoplan
        [writes one plan with its trade-offs; asks you once, in plain English]
You:    Approve plan. Build it.
You:    /review
        [proves 3 bugs, fixes 2, and asks you about the third,
        because that fix changes how the app behaves]
You:    Test https://staging.myapp.com like a user would. Fix the bugs you see.
        [reproduces a bug, fixes it, adds a test]
You:    /gstack-ship
        Tests: 42 → 51 (+9 new). PR opened; it says what was checked.
```

## Install

**In [Capy](https://capy.ai):** open a new thread and say:

```text
Install gstack from https://github.com/garrytan/gstack
```

**In [Claude Code](https://docs.anthropic.com/en/docs/claude-code) or Codex CLI:** open your agent and say:

```text
Install gstack from https://github.com/garrytan/gstack
```

Needs [Git](https://git-scm.com/) and [Bun](https://bun.sh/), plus [Node.js](https://nodejs.org/) on Windows (optional [Aside](https://aside.com) browser on macOS). [Install details](docs/install.md) · [Other agents](docs/hosts.md) · [Capy factory](capy/README.md) · [Uninstall](docs/uninstall.md).

<details>
<summary>Manual install, options, and what setup changes</summary>

**For AI agents running `Install gstack from https://github.com/garrytan/gstack`:**
- **Capy:** run `git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git /tmp/gstack-bootstrap && bash /tmp/gstack-bootstrap/capy/bootstrap.sh` (non-interactive; auto-detects Drive, installs `capy/skill/gstack/` without overwriting `preferences.yaml`, writes a safe ask-before-merge `AGENTS.md` loader, and verifies `gstack: ok`).
- **Claude Code:** run `git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack && cd ~/.claude/skills/gstack && ./setup` (pass `--yes` in non-interactive shells if Bun is missing or below 1.3.3).
- **OpenAI Codex CLI:** run `git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/gstack && cd ~/gstack && ./setup --host codex` (or `~/.claude/skills/gstack/setup --host codex` if already installed for Claude Code), then invoke skills with `$` mentions such as `$review`, `$gstack-ship`, and `$office-hours`.

**Requirements:** [Git](https://git-scm.com/) and [Bun](https://bun.sh/) v1.4.2+ (plus [Node.js](https://nodejs.org/) on Windows). Setup refuses Bun older than 1.3.3 and auto-installs a pinned, checksum-verified build if missing or below 1.3.3 when you pass `--yes`, set `GSTACK_INSTALL_BUN=1`, or confirm its interactive prompt.

**Claude Code (manual shell or plugin):**

```bash
git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack && cd ~/.claude/skills/gstack && ./setup
```

Or add the [Claude Code plugin](docs/claude-plugin.md) with `/plugin marketplace add garrytan/gstack` and `/plugin install gstack@gstack` (or `/plugin install gstack --marketplace garrytan/gstack` on Claude Code 2.1.275+), then run `/gstack:gstack-setup` inside Claude Code to clone gstack and build its compiled tools.

**OpenAI Codex CLI (full support):**

```bash
git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/gstack && cd ~/gstack && ./setup --host codex
```

Already installed for Claude Code? Run `~/.claude/skills/gstack/setup --host codex` instead. Other agents live in [docs/hosts.md](docs/hosts.md).

**Capy (Software Factory — one-shot bootstrapper):**

```bash
git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git /tmp/gstack-bootstrap && bash /tmp/gstack-bootstrap/capy/bootstrap.sh
```

Auto-detects your Capy Drive (`~/.capy/drive/user-*/`; pass `--scope org` for an org Drive or `--drive <path>` explicitly), installs `capy/skill/gstack/` into `<drive>/skills/gstack/` without overwriting an existing `preferences.yaml`, writes an idempotent starter `AGENTS.md` loader (safe ask-before-merge by default; opt in to autonomous merge-on-green with `--merge-on-green`), and runs `install.sh` to verify `gstack: ok` on the current machine. Full factory guide: [capy/README.md](capy/README.md) · [crew/docs/recommended-harness.md](crew/docs/recommended-harness.md).

**What `./setup` changes on your machine:**
- **Skills linked by default:** links the core skills (`/office-hours`, `/autoplan`, `/plan-ceo-review`, `/plan-eng-review`, `/review`, `/gstack-ship`, `/careful`, `/freeze`, `/unfreeze`) plus `/gstack-upgrade` into `~/.claude/skills/` and compiles gstack's local tools inside `~/.claude/skills/gstack/`. Add opt-in packs anytime with `~/.claude/skills/gstack/setup --pack <name>` or `--pack full` ([packs](docs/skills.md#default-install-core-and-opt-in-packs)).
- **Light footprint:** core currently loads ~1,704 tokens of passive frontmatter at session start (~1,778 tokens including `/gstack-upgrade`, cutting passive overhead by 79% compared with all 64 shipped top-level skills; per-skill table, updated at each release, in [docs/context-bill.md](docs/context-bill.md)).
- **Hooks registered by default:** adds two hooks to `~/.claude/settings.json` non-interactively — the destructive-command guard (`PreToolUse` on Bash/PowerShell) and session timeline cleanup (`Stop`, fail-open) — plus an interactive prompt in terminals for `/plan-tune`'s three AskUserQuestion hooks (opt in non-interactively with `--plan-tune-hooks` or skip with `--no-plan-tune-hooks`; `--team` also adds a `SessionStart` auto-update hook). Optional hooks stay off by default unless you opt in: `--skill-contracts` (`Stop`, blocks once when a contract skill stops without its required outputs; `gstack-skill-contract check` also works offline), `--skill-routing` (`UserPromptSubmit`), and `--ceo-review-gate`. Turn off any default hook with `--no-destructive-guard` or `--no-timeline-stop-hook` ([hook reference](docs/skill-routing-and-contracts.md)).

If you install the opt-in `browser` pack (`~/.claude/skills/gstack/setup --add-include browse`, or `~/.claude/skills/gstack/setup --pack browser` to set your active pack list), add the browsing rule to your project's `CLAUDE.md`:

```
## gstack
Use /browse from gstack for all web browsing. Never use mcp__claude-in-chrome__* tools.
```

New installs follow `stable`. Team mode, channels, platform notes and hook details live in [docs/install.md](docs/install.md). Uninstall steps live in [docs/uninstall.md](docs/uninstall.md).

</details>

## Start with three skills

**Try it first on a diff you already have:** open a branch with local changes and run `/review` (or `$review` in Codex CLI) without pushing anything; when ready to push and open a PR, run `/gstack-ship` (or `$gstack-ship`).

Normally one agent does the `/review`. When a change could do harm you can't undo, such as losing data, or when you ask, a red team and a second model read it too. The second model needs the other CLI (Codex or Claude Code) logged in and outside reviews left on ([privacy](docs/privacy.md)); if it can't run, the review says so.

| Skill | What it does |
|-------|--------------|
| `/review` | Start here on an existing diff. Reads your changes for bugs that pass CI and break production, fixes the ones it can prove, and asks first when a fix is a design choice. |
| `/gstack-ship` | Runs your tests and a docs check, then opens a PR whose body shows what was checked. A change you can undo gets no reviewer, and the PR says so; one that could do lasting harm gets a second look. |
| `/office-hours` | Start here for a new idea. Pushes back on your framing before you write code and writes a design doc the other skills read. |

Stop there. You'll know if this is for you.

## The rest of the sprint

`/autoplan`, `/plan-ceo-review`, `/plan-eng-review`, and `/careful` (plus `/freeze` and `/unfreeze`) are installed by default in core. `/plan-design-review`, `/build-check`, `/land-and-deploy`, `/retro`, and `/guard` are **not** installed by default — enable their opt-in packs or add them individually below.

| Skill | Pack | What it does |
|-------|------|--------------|
| `/autoplan` | core (default) | Writes one plan and brings it to you in one plain-English approval step. A top model from another family reads it once first, if you have one set up; you can ask for more. |
| `/plan-ceo-review` | core (default) | Rethinks the problem and finds the better product inside the request. |
| `/plan-eng-review` | core (default) | Locks architecture, data flow, edge cases and the test plan before code. |
| `/plan-design-review` | `design` (opt-in) | Rates each design dimension 0 to 10 and edits the plan to get there. |
| `/build-check` | `release` (opt-in) | Runs the repo's typecheck, lint, build and the tests your change needs; fixes and reruns until green, or says why it could not verify. |
| `/careful` | core (default) | Warns before destructive commands; on by default in Claude Code. `/guard` (`dev-tools`, opt-in) adds an edit lock. |
| `/land-and-deploy` | `release` (opt-in) | Merges the PR, waits for CI and the deploy, and checks production health. |
| `/retro` | `ops` (opt-in) | Weekly retro covering what shipped, streaks, test health and the [weekly digest](docs/weekly/). |

To add the opt-in sprint skills without changing any packs you already saved:

```bash
~/.claude/skills/gstack/setup --add-include plan-design-review,build-check,land-and-deploy,retro,guard
```

Or set your full active opt-in pack list with `--pack` (replaces saved `skill_packs`; include `browser` if you also enabled it above):

```bash
~/.claude/skills/gstack/setup --pack design,release,ops,dev-tools   # or ~/.claude/skills/gstack/setup --pack full for every pack
```

The plan reviews have not shown a measured gain yet, and the tests so far left them little room to show one ([planning-skill results](https://github.com/garrytan/gstack-evals/blob/main/docs/research-journal/notes/2026-11-08-planning-skills-and-early-review-baselines.md) · [earlier checked results](https://github.com/garrytan/gstack-evals#earlier-independently-checked-results)). Use them for the thinking they force.

Design, browser, iOS, memory, Capy factory and maintainer skills are listed by tier in [docs/skills.md](docs/skills.md#skills-by-tier), with a deep dive for each.

## Running parallel crews

In [Capy](https://capy.ai), [`/captain`](captain/SKILL.md) runs a crew of agent threads under a daily spending limit, and each thread lands its own PR once you allow it ([setup](crew/docs/recommended-harness.md)). Without Capy, run local Claude Code or Codex CLI worktrees via `crew/bin/gstack-crew` ([Captain without Capy (local worktrees)](docs/captain-without-capy.md)).

The numbers below describe our own use of older gstack versions, with no comparison group.

- **Audited four-week factory scorecard (Nov 7 – Dec 5, 2026): 4,552 all-org merged PRs across 10–14 active repos, 5 genuine production reverts (0.11%), 1.88h median open-to-merge.** Separating cohorts after hand-reading all 8 revert commits: Capy-linked agent PRs accounted for 3,703 PRs (81.3%) with 1 genuine revert (0.03%), a 1.71h four-week median open-to-merge (1.42h latest week), and $147,832 list-price attributed spend ($30.68 median / $39.92 mean per PR); the 2,629 Capy-linked PRs with a recorded `/gstack-ship` run had 1 genuine revert (0.04%). Caveats: strictly observational internal factory telemetry with no non-gstack control (cannot claim causal lift), reverts measure rolled-back merges rather than bugs fixed forward, and attributed spend excludes Captain coordination threads and standalone eval runs ([four-week factory audit](docs/research/2026-12-four-week-factory-audit.md)).
- **October 2026 measurement on Capy crews: 3.0x the PRs, issues fixed in a median 2.4 days.** Between October 15 and October 28, 2026, after a coordinator thread began directing parallel crews of agent threads on gstack, this repo merged 197 PRs, against 65 in the prior 14 days (October 1–14, 2026); the 52 issues closed by a PR in that window were fixed in a median 2.4 days. Caveats: agents wrote PRs in both windows (57 of 65 before), so this measures a workflow change rather than agents against no agents, and the median PR shrank from 1,292 changed lines to 422, so it is 3x the PRs, not 3x the code ([the full October measurement](capy/README.md)).

<details>
<summary>Real 18-PR release</summary>

![v1.105.3.0 release notes showing 18 verified PRs landed together.](docs/images/merge-train.png)

</details>

## Troubleshooting

Run the doctor: `~/.claude/skills/gstack/bin/gstack-doctor` (on other hosts, `./setup --status` prints its path). It costs nothing and prints the fix for each problem. Every gstack message is explained in [docs/troubleshooting.md](docs/troubleshooting.md); more help is in [docs/install.md](docs/install.md#when-something-is-wrong).

## Privacy

Telemetry is off unless you opt in. The update check and second-model reviews (which send code or plans to Codex or Claude Code under your own login) are on by default; each turns off with one setting ([docs/privacy.md](docs/privacy.md)).

## Docs

[Skills](docs/skills.md) · [Context bill](docs/context-bill.md) · [Cut list](docs/cut-skills.md) · [Install](docs/install.md) · [Other agents](docs/hosts.md) · [PR receipt](docs/pr-receipt.md) · [Weekly digest](docs/weekly/) · [Releases](docs/releases.md) · [Support tiers](docs/support-tiers.md) · [Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [All docs](docs/README.md)

---

> **We're hiring.** Want to ship real products at AI-coding speed and help harden gstack?
> Come work at YC — [ycombinator.com/software](https://ycombinator.com/software)
> Extremely competitive salary and equity. San Francisco, Dogpatch District.

## License

MIT. Free forever. Go build something.
