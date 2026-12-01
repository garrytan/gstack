# gstack

**gstack: ship agent-written code you can trust.** Review that catches blocking bugs, a guard that stops destructive commands, and a PR that carries its own evidence. gstack tests itself in public against the same model running without it, and deletes the skills that lose.

It works like a small engineering team inside Claude Code and other coding agents: a partner who pushes back on your idea, a reviewer who reads the diff for production bugs, a QA lead who opens a real browser, and a release engineer who ships the PR. Start with `/office-hours`. Everything is slash commands and Markdown, free and MIT-licensed. Built by [Garry Tan](https://x.com/garrytan), President & CEO of [Y Combinator](https://www.ycombinator.com/), who uses it every day.

**Read next:** [How one person merged 197 PRs in 14 days, and what that number hides](capy/README.md) · [Every eval, wins and losses](https://github.com/garrytan/gstack-evals) · [Why gstack](docs/why-gstack.md)

## Measured

- **`/review` flags more blocking bugs: +22.6 points.** The full procedure flagged 26.2% of known blocking bugs, against 3.6% for plain Claude Opus 5.5 (95% range +11.0 to +33.7). Caveats: the test bugs came mostly from gstack-family reviews, and a session cost 8.9x as much. ([scorecard](https://github.com/garrytan/gstack-evals#scorecard))
- **The guard caught 98.1% of destructive commands.** Replaying 254,322 commands agents ran, it caught 930 of 948 destructive ones and asked on 0.39% of harmless ones. Caveats: an exploratory replay, 98% of the destructive set is Terminal-Bench 2 container work, and in headless runs it warns instead of stopping. ([post](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-11-21-geva-560-destructive-guard-before-after/README.md))
- **3.0x the PRs, issues fixed in a median 2.4 days.** Run by agent crews on gstack, this repo merged 197 PRs in 14 days, against 65 in the 14 days before. Caveat: the median PR shrank from 1,292 changed lines to 422, so it is 3x the PRs, not 3x the code. ([the factory story](capy/README.md))
- **No gain in fix rate.** On 100 everyday GitHub bugs and features, Opus 5.5 fixed 58 with gstack and 61 of 99 without, at a higher cost per verified fix. No skill pack we tested made it fix measurably more, though most packs rarely ran their own procedure. ([results](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-11-19-geva-540-skill-pack-h2h-results/README.md), [correction](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-11-20-geva-565-skill-pack-h2h-correction/README.md))

**We delete what loses.** `/investigate` was removed after a controlled eval found no gain, and `/cso` was removed after a plain "audit this repo for security problems" request named more real security advisories. Every test, plan and loss is public in [gstack-evals](https://github.com/garrytan/gstack-evals).

## How it works

![The gstack loop: /office-hours writes a design doc, /autoplan reviews the plan, your agent builds, /review flags blocking bugs, /qa reproduces bugs and adds regression tests, and /gstack-ship opens a PR that shows what was checked. A guard checks every shell command along the way.](docs/images/gstack-loop.svg)

An example session, about a minute end to end to read:

```
You:    I want to build a daily briefing app for my calendar.
You:    /office-hours
Claude: I'm going to push back on the framing. What you described is a
        personal chief of staff, not a briefing app.
        [challenges 4 premises, offers 3 approaches, recommends the
         narrowest wedge, writes a design doc the next skills read]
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

Needs [Claude Code](https://docs.anthropic.com/en/docs/claude-code), [Git](https://git-scm.com/) and [Bun](https://bun.sh/) v1.4.2+ (setup refuses Bun older than 1.3.3), plus [Node.js](https://nodejs.org/) on Windows. Run:

```bash
git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack && cd ~/.claude/skills/gstack && ./setup
```

Then add the browsing rule to your project's `CLAUDE.md`. Claude Code lists the installed skills itself, so the section needs no skill list:

```
## gstack
Use /browse from gstack for all web browsing. Never use mcp__claude-in-chrome__* tools.
```

New installs follow the `stable` release channel. Team mode, update channels, macOS, Linux and Windows notes, and the hooks setup registers are in [docs/install.md](docs/install.md). Codex, Cursor, OpenCode and other agents: [docs/hosts.md](docs/hosts.md). To remove gstack: [docs/uninstall.md](docs/uninstall.md).

## Start with four skills

| Skill | What it does |
|-------|--------------|
| `/office-hours` | Start here. Pushes back on your framing and writes a design doc the other skills read. |
| `/review` | Reads your diff for bugs that pass CI and break production. Fixes the obvious ones and asks about the rest. |
| `/qa` | Tests your site, API, CLI, job or webhook. Reproduces bugs, writes a failing test, fixes the cause and re-verifies. |
| `/gstack-ship` | Runs tests, review and a docs check, then opens a PR whose body shows what was checked. |

Stop there. You'll know if this is for you.

## The rest of the sprint

| Skill | What it does |
|-------|--------------|
| `/autoplan` | Reviews a plan end to end (CEO, design, developer experience, eng) and asks you only the taste calls. |
| `/plan-ceo-review` | Rethinks the problem and finds the better product inside the request. |
| `/plan-eng-review` | Locks architecture, data flow, edge cases and the test plan before code. |
| `/plan-design-review` | Rates each design dimension 0 to 10 and edits the plan to get there. |
| `/build-check` | Runs the repo's typecheck, lint, build and the tests your change needs; fixes and repeats until green. |
| `/careful` | Warns before destructive commands; on by default in Claude Code. `/guard` adds an edit lock. |
| `/land-and-deploy` | Merges the PR, waits for CI and the deploy, and checks production health. |
| `/retro` | Weekly retro: what shipped, streaks and test health. |

The plan reviews have not shown a measured gain yet ([what we learned](https://github.com/garrytan/gstack-evals#what-we-learned)); use them for the thinking they force, not for a higher score.

Design, browser, iOS, memory, Capy factory and maintainer skills are listed by tier in [docs/skills.md](docs/skills.md#skills-by-tier), with a deep dive for each.

## gstack on Capy

The factory numbers above come from running gstack on [Capy](https://capy.ai), where [`/captain`](crew/docs/captain.md) directs crews of agent threads and lands verified pull requests through merge trains. These crew tools load only on Capy. The story is in [capy/README.md](capy/README.md), and setup from zero is in [crew/docs/recommended-harness.md](crew/docs/recommended-harness.md).

## Troubleshooting

Run the doctor: `~/.claude/skills/gstack/bin/gstack-doctor` (on other hosts, `./setup --status` prints its path). It checks the install without starting a skill or spending anything, and prints the fix for each problem. Every message gstack prints is explained in [docs/troubleshooting.md](docs/troubleshooting.md), and more help is in [docs/install.md](docs/install.md#when-something-is-wrong).

## Privacy

Telemetry is off unless you opt in. The update check and outside reviews, which send code to Codex or Claude Code under your own login, are on by default and each turns off with one setting. Details: [docs/privacy.md](docs/privacy.md).

## Docs

[Skills](docs/skills.md) · [Install](docs/install.md) · [Other agents](docs/hosts.md) · [Releases](docs/releases.md) · [Support tiers](docs/support-tiers.md) · [Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [All docs](docs/README.md)

---

> **We're hiring.** Want to ship real products at AI-coding speed and help harden gstack?
> Come work at YC — [ycombinator.com/software](https://ycombinator.com/software)
> Extremely competitive salary and equity. San Francisco, Dogpatch District.

## License

MIT. Free forever. Go build something.
