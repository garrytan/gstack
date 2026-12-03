# gstack

**gstack: ship agent-written code you can trust.** Review that catches blocking bugs, a guard that catches destructive commands, and a PR that carries its own evidence. gstack tests itself in public against the same model running without it, and deletes the skills that lose.

It works like a small engineering team inside Claude Code and other coding agents: a partner who pushes back on your idea, a reviewer who reads the diff for production bugs, a QA lead who opens a real browser, and a release engineer who ships the PR. Start with `/office-hours`. You run it with slash commands, and it is free and MIT-licensed. Built by [Garry Tan](https://x.com/garrytan), President & CEO of [Y Combinator](https://www.ycombinator.com/), who uses it every day.

**Read next:** [How one person's agent crews merged 197 PRs in 14 days, and what that number hides](capy/README.md) · [Every eval, wins and losses](https://github.com/garrytan/gstack-evals) · [Why gstack](docs/why-gstack.md)

## Measured

- **`/review` flags more blocking bugs: +22.6 points.** Given 42 known blocking bugs, each reviewed twice, the full procedure flagged 22 of 84 chances as blocking (26.2%), against 3 of 84 (3.6%) for plain Claude Opus 5.5 (95% range +11.0 to +33.7). Caveats: the test bugs came mostly from gstack-family reviews, most full reviews ran only after a gstack hook pushed the agent to run them, and a session cost 8.9x as much. ([scorecard](https://github.com/garrytan/gstack-evals#scorecard))
- **The guard caught 98.1% of destructive commands.** Replaying 254,322 commands agents ran, the guard in v1.102.1.0 caught 930 of 948 destructive ones and asked on or blocked 0.39% of harmless ones. Caveats: an exploratory replay, 98% of the destructive calls came from Terminal-Bench 2 container work, and in headless runs its asks become warnings; only its blocks still stop the agent. ([post](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-11-21-geva-560-destructive-guard-before-after/README.md))
- **3.0x the PRs, issues fixed in a median 2.4 days.** In the 14 days from the October 15 fix waves, when a controller started running crews of agent threads on gstack, this repo merged 197 PRs, against 65 in the 14 days before; the 52 issues closed by a PR in that window were fixed in a median 2.4 days. Caveats: agents wrote PRs in both windows, so this measures a workflow change, not agents against no agents, and the median PR shrank from 1,292 changed lines to 422, so it is 3x the PRs, not 3x the code. ([the factory story](capy/README.md))

**We delete what loses.** `/investigate` was removed after a controlled eval found no measurable gain, and `/cso` was removed after a plain "audit this repo for security problems" request named more real security advisories in three tries. See the [cut list](docs/cut-skills.md) for the numbers and alternatives, or browse every eval plan and result in [gstack-evals](https://github.com/garrytan/gstack-evals).

## How it works

![Captured /qa, /review, and /gstack-ship demo run on a billing app.](docs/images/hero-loop.gif)

*64-second run where `/qa` fixes a browser bug, `/review` flags a payout race with a second model, and `/gstack-ship` opens a PR with its check record ([re-record](docs/hero/README.md)).*

![The gstack loop: /office-hours writes a design doc, /autoplan reviews the plan, your agent builds, /review flags blocking bugs, /qa reproduces and fixes bugs, and /gstack-ship opens a PR that shows what was checked. In Claude Code, a guard checks shell commands along the way.](docs/images/gstack-loop.svg)

An example session:

```
You:    I want to build a daily briefing app for my calendar.
You:    /office-hours
Claude: I'm going to push back on the framing. What you described is a
        personal chief of staff, not a briefing app.
        [challenges your premises, writes a design doc the next skills read]
You:    /autoplan
        [CEO, design and eng reviews of the plan; asks you only taste calls]
You:    Approve plan. Build it.
You:    /review
        [AUTO-FIXED] 2 issues. [ASK] Race condition → you approve the fix.
You:    /qa https://staging.myapp.com
        [opens a real browser, reproduces a bug, fixes it, adds a test]
You:    /gstack-ship
        Tests: 42 → 51 (+9 new). PR opened with the tests and review results.
```

## Install — about 30 seconds

Needs [Claude Code](https://docs.anthropic.com/en/docs/claude-code), [Git](https://git-scm.com/) and [Bun](https://bun.sh/) v1.4.2+ (setup refuses Bun older than 1.3.3 and can auto-install pinned, checksum-verified Bun if missing), plus [Node.js](https://nodejs.org/) on Windows. Run:

```bash
git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack && cd ~/.claude/skills/gstack && ./setup
```

Or add the [Claude Code plugin](docs/claude-plugin.md) with `/plugin marketplace add garrytan/gstack` and `/plugin install gstack@gstack`.

If you install the opt-in `browser` pack (`~/.claude/skills/gstack/setup --add-include browse`, or `~/.claude/skills/gstack/setup --pack browser` to set your active pack list), add the browsing rule to your project's `CLAUDE.md`:

```
## gstack
Use /browse from gstack for all web browsing. Never use mcp__claude-in-chrome__* tools.
```

`./setup` installs the Core-10 skills plus `/gstack-upgrade` by default; add the rest anytime with `~/.claude/skills/gstack/setup --pack <name>` or `~/.claude/skills/gstack/setup --pack full` ([packs](docs/skills.md#default-install-core-10-and-opt-in-packs)).

New installs follow `stable`. Team mode, channels, platform notes and hooks live in [docs/install.md](docs/install.md). Codex CLI now has full support; other agents live in [docs/hosts.md](docs/hosts.md). Uninstall steps live in [docs/uninstall.md](docs/uninstall.md).

## Start with four skills

| Skill | What it does |
|-------|--------------|
| `/office-hours` | Start here. Pushes back on your framing and writes a design doc the other skills read. |
| `/review` | Reads your diff for bugs that pass CI and break production. Fixes the obvious ones and asks about the rest. |
| `/qa` | Tests your site, API, CLI, job or webhook. Reproduces bugs, fixes the cause, adds a regression test where it can and re-verifies. |
| `/gstack-ship` | Runs tests, review and a docs check, then opens a PR whose body shows what was checked. |

Stop there. You'll know if this is for you.

Turn on the opt-in [PR receipt footer](docs/pr-receipt.md) (`gstack-config set pr_receipt_footer true`) for a commit-bound check line; opted-in public PRs feed the [weekly public count](docs/pr-receipt.md#public-count).

<details>
<summary>Real PR check record</summary>

![Shipped check record from PR 4923 with commit SHA, tests, and second-model review.](docs/images/pr-receipt.png)

</details>

## The rest of the sprint

`/autoplan`, `/plan-ceo-review`, `/plan-eng-review`, and `/careful` (plus `/freeze` and `/unfreeze`) are installed by default in Core-10. `/plan-design-review`, `/build-check`, `/land-and-deploy`, `/retro`, and `/guard` are **not** installed by default — enable their opt-in packs or add them individually below.

| Skill | Pack | What it does |
|-------|------|--------------|
| `/autoplan` | Core-10 (default) | Runs the plan reviews that apply (CEO, design, developer experience, eng) and brings the taste and scope calls to you in one approval. |
| `/plan-ceo-review` | Core-10 (default) | Rethinks the problem and finds the better product inside the request. |
| `/plan-eng-review` | Core-10 (default) | Locks architecture, data flow, edge cases and the test plan before code. |
| `/plan-design-review` | `design` (opt-in) | Rates each design dimension 0 to 10 and edits the plan to get there. |
| `/build-check` | `release` (opt-in) | Runs the repo's typecheck, lint, build and the tests your change needs; fixes and reruns until green, or says why it could not verify. |
| `/careful` | Core-10 (default) | Warns before destructive commands; on by default in Claude Code. `/guard` (`dev-tools`, opt-in) adds an edit lock. |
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

The plan reviews have not shown a measured gain yet, and the tests so far left them little room to show one ([what we learned](https://github.com/garrytan/gstack-evals#what-we-learned)). Use them for the thinking they force.

Design, browser, iOS, memory, Capy factory and maintainer skills are listed by tier in [docs/skills.md](docs/skills.md#skills-by-tier), with a deep dive for each.

## Running parallel crews

The factory numbers above come from [Capy](https://capy.ai), where [`/captain`](crew/docs/captain.md) runs agent crews and lands verified PRs in merge trains ([setup](crew/docs/recommended-harness.md)). Without Capy, run local Claude Code or Codex CLI worktrees via `crew/bin/gstack-crew` ([Captain without Capy (local worktrees)](docs/captain-without-capy.md)).

<details>
<summary>Real 18-PR release</summary>

![v1.105.3.0 release notes showing 18 verified PRs landed together.](docs/images/merge-train.png)

</details>

## Troubleshooting

Run the doctor: `~/.claude/skills/gstack/bin/gstack-doctor` (on other hosts, `./setup --status` prints its path). It costs nothing and prints the fix for each problem. Every gstack message is explained in [docs/troubleshooting.md](docs/troubleshooting.md); more help is in [docs/install.md](docs/install.md#when-something-is-wrong).

## Privacy

Telemetry is off unless you opt in. The update check and outside reviews (which send code to Codex or Claude Code under your login) are on by default; each turns off with one setting ([docs/privacy.md](docs/privacy.md)).

## Docs

[Skills](docs/skills.md) · [Cut list](docs/cut-skills.md) · [Install](docs/install.md) · [Other agents](docs/hosts.md) · [PR receipt](docs/pr-receipt.md) · [Weekly digest](docs/weekly/) · [Releases](docs/releases.md) · [Support tiers](docs/support-tiers.md) · [Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [All docs](docs/README.md)

---

> **We're hiring.** Want to ship real products at AI-coding speed and help harden gstack?
> Come work at YC — [ycombinator.com/software](https://ycombinator.com/software)
> Extremely competitive salary and equity. San Francisco, Dogpatch District.

## License

MIT. Free forever. Go build something.
