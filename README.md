# gstack

**gstack is a set of commands for your coding agent. One questions your idea before you build it, one reviews your changes, and one opens a pull request that says what was checked.**

It's for people who build with Claude Code, Codex CLI or [another coding agent](docs/hosts.md). It's free and MIT-licensed, made by [Garry Tan](https://x.com/garrytan), President & CEO of [Y Combinator](https://www.ycombinator.com/).

## Start

Open Claude Code, Codex CLI or [Capy](https://capy.ai) and say:

```text
Install gstack from https://github.com/garrytan/gstack
```

Then go to a branch with changes you haven't pushed and run `/review`. In Codex CLI, type `$` instead of `/`.

## Three commands to start with

These commands are called skills. gstack has more, but these three are enough to begin.

- **`/office-hours`: before you build.** It finds the one point your idea stands or falls on, says go, not like this, or what to find out first, and writes that down as a design doc. It doesn't write code.
- **`/review`: when you have changes.** It reads everything on your branch, uncommitted work included. It fixes the bugs it can prove and asks you when a fix is a design choice. It doesn't commit or push.
- **`/gstack-ship`: when you're ready.** It runs your tests, corrects the docs, scans for keys, pushes and opens the pull request, which says how to undo the change. If you ask it to ship or release, it also merges, gets it live and looks at the live site again ten minutes later.

![The gstack loop: /office-hours writes a design doc, /autoplan writes the plan and asks for your approval, your agent builds, /review looks for serious bugs and fixes what it can prove, your agent tests the app and fixes what breaks, and /gstack-ship opens a PR that shows what was checked. In Claude Code, a guard checks shell commands along the way.](docs/images/gstack-loop.svg)

## What a review looks like

We added pages to the order list of a small demo shop and planted a bug. The tests passed. Then we ran `/review` ([the change and the full answer](docs/example-review.md)):

```text
Pre-Landing Review: 3 issues (1 critical, 2 informational)

[CRITICAL] src/orders.js:7 - page 1 skipped the 20 newest orders. Fixed.
  Pages count from 1, but the offset was page * PAGE_SIZE.
  A customer with 5 orders saw none.

[INFORMATIONAL] test/orders.test.js:7 - the rewritten test lost its key checks. Open.
  It still passes if I put the page bug back.

[INFORMATIONAL] src/server.js:14 - page isn't validated. Open.
  ?page=abc gives no orders.

Your call
1. The dropped test checks:  A) Restore them (recommended)  B) Keep the test as is ...
2. A bad page value:         A) Return a 400 (recommended)  B) Fall back to page 1
```

## What we know about this version

Checked on v1.117.0.0, January 1, 2027:

- **It's small until you use it.** The default install adds eleven skills and an updater. Together they add 796 tokens to a new Claude Code session ([every skill's size](docs/context-bill.md)). A skill's full instructions load when it runs.
- **It doesn't stop your agent to ask about commands.** By default the command check only refuses a wipe of a disk, the home folder, or a system or personal folder. `/careful` turns on every check for one session and asks before things like `rm -rf`, a force-push or `DROP TABLE`. On v1.115.0.0, in [a replay of 254,322 agent commands](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-12-25-geva-990-destructive-guard-v1-115-0-0/README.md) all of those checks together caught 931 of 948 destructive ones and wrongly questioned or blocked 0.39% of the harmless ones. With nobody there to answer (`claude -p`, the Agent SDK), it mostly just warns: it blocked 5 of the 948. The checks were improved on this same set, so that's no forecast for new commands. Since then they ask about more deletes outside your project. We haven't repeated the replay.
- **The skills did what their instructions say** in all 44 [release checks](https://github.com/garrytan/gstack/actions/runs/53193151091) on Claude Opus 5.6. No check covers `/land-and-deploy`. That doesn't tell you whether they make your agent's work better.

To find out, we compare gstack with the same model working without it, publish the losses too, and delete what loses. One page has shown a clear benefit on Opus 5.6 so far, the one that `/gstack-ship` and `/land-and-deploy` share, and only for releases that go wrong.

| On Claude Opus 5.6 | Compared with no gstack |
|---|---|
| `/gstack-ship` and `/land-and-deploy` | On nine small made-up releases built to go wrong, three tries each, Claude Opus 5.6 ended well in 27 of 27 sessions (24 working releases, 3 held back and reported) with the page that gstack's `/gstack-ship` and `/land-and-deploy` now share, tested only as `/gstack-ship`, and in 11 of 27 without it on the same day; the page averaged $0.96 and 23 minutes a session, plain Opus $0.34 and 10 minutes. That doesn't show it to be better than what it replaced: on the seven of these cases that had been run before, it ended well in 21 of 21 sessions, and in saved sessions from earlier days `/land-and-deploy` did in 21, an older `/gstack-ship` in 20 and two plain sentences in 21. [The test](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2027-01-02-geva-1049-joint-ship-page-result.md). Before that, on tricky branches, [no benefit shown](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-12-26-geva-994-plain-opus-shipping-result.md) for `/gstack-ship`. Plain Opus 5.6 got 9 of 11 right in all three tries. That left too little room to improve, so we didn't run the skill. |
| `/review` | [A small lead over plain Opus 5.6, not a proven one](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-12-29-capy-review-new-pull-requests-results/README.md). The text has changed slightly since that test. Older versions: unclear, numbers below. |
| `/plan-eng-review` | Unclear, from a few runs. On three real features, the code passed as many hidden checks as without it, or more. Asking Claude for the gaps in one sentence [did as well](https://github.com/garrytan/gstack/pull/5988). In November, on Opus 5.5, an older version [made no clear difference](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-11-23-geva-543-eng-review-planted-results/README.md) on 64 real bugs, against a plain review of the plan. |
| `/plan-ceo-review` | Mixed. In [our second test](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-12-30-geva-1035-plan-ceo-review-second-proof-result.md) it was right on 17 of 40 changes that were later taken back, plain Opus on 6. But it also changed healthy plans more often: right on 4 of 8, plain on 6. A plan costs about $0.34 more than with plain Opus. |
| `/autoplan` | Not compared on this version |
| `/office-hours` | No benefit shown. In a small blind test on four startup ideas its advice was right in 4 of 8 tries, plain Opus in 5 of 8, too close to tell apart. A session costs about $0.17 more than with plain Opus. |
| `/qa` | Tie: as many planted bugs found, at about twice the cost. **Removed.** |
| `/design-review` | Loss: the plain request gave better pages for less money. **Removed.** |

**The numbers for older versions of `/review`,** against the same model simply asked for a review:

- **v1.116.2.0** (tested at `712b5085`, with small fixes since): on 19 pull requests, `/review` [found 35 serious problems](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-12-26-geva-995-repaired-review-against-plain-opus/README.md) that running code could prove, for $1.33 each time. One plain review found 25 for $0.46, four together 44 for $1.84. Against those four, the result is unclear. `/review` said it repaired 29 of its 35, and none of those showed up again.
- **v1.115.0.0:** on 11 other pull requests with a proven serious bug, [both caught the same 7](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-12-26-geva-991-review-v1-115-0-0-against-plain-opus/README.md). That `/review` averaged $9.36, the plain review $0.58. That's too few cases to rule out a difference.

[What we removed, the numbers, and what to ask instead](docs/cut-skills.md) · [Results for older versions, wins and losses](https://github.com/garrytan/gstack-evals#results-at-a-glance)

## What else you get

- **A check on shell commands.** gstack refuses to wipe a disk, your home folder, or a system or personal folder. With `/careful` it also asks before commands such as `rm -rf src` or `DROP TABLE`. It can miss some, so keep your backups. `/freeze` also keeps edits inside one folder.
- **Planning.** `/autoplan` turns a request into one plan for you to approve. `/plan-ceo-review` questions the product, `/plan-eng-review` finds in the code what the plan forgot.
- **Speed.** `/benchmark` measures a web page against its last run. `/benchmark --hunt` finds slow code and leaves each proven speedup as a patch.
- **Optional skills** for design, browsers, iOS, deploys and more. See [all skills](docs/skills.md) and [how to add them](docs/install.md#skill-packs-core-default-and-opt-in-packs).
- **Several agents at once,** with `/captain`, on [your own machine](docs/captain-without-capy.md) or on [Capy](capy/README.md). Our own numbers, from older versions, are in the [four-week audit](docs/research/2026-12-four-week-factory-audit.md).

## Install by hand

<details>
<summary>Commands, requirements and what setup changes</summary>

If you're an agent installing gstack, run the command for the tool you're in. Add `--yes` to `./setup` when nobody can answer questions.

```bash
# Claude Code
git clone --branch stable --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack && cd ~/.claude/skills/gstack && GSTACK_UPDATE_CHANNEL=stable ./setup

# Codex CLI
git clone --branch stable --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/gstack && cd ~/gstack && GSTACK_UPDATE_CHANNEL=stable ./setup --host codex

# Capy
git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git /tmp/gstack-bootstrap && bash /tmp/gstack-bootstrap/capy/bootstrap.sh
```

**You need** [Git](https://git-scm.com/) and [Bun](https://bun.sh/) v1.4.2+, plus [Node.js](https://nodejs.org/) on Windows. Setup refuses Bun older than 1.3.3, and `--yes` lets it install Bun for you. macOS and Linux are fully supported, Windows [only the basics](docs/support-tiers.md).

**In Claude Code, setup:**
- links the eleven core skills and `/gstack-upgrade` into `~/.claude/skills/`. Updates come from [tested releases](docs/install.md#which-updates-you-get);
- adds two hooks to `~/.claude/settings.json`: the command check, which only refuses a wipe of a disk, the home folder, or a system or personal folder, and one that closes gstack's session log when you stop. `--no-destructive-guard` and `--no-timeline-stop-hook` turn them off ([all hooks](docs/install.md#hooks-that-setup-registers)).

**If you add the browser skills** (`~/.claude/skills/gstack/setup --add-include browse`), put this in your project's `CLAUDE.md`:

```
## gstack
Use /browse from gstack for all web browsing. Never use mcp__claude-in-chrome__* tools.
```

</details>

[Everything about installing](docs/install.md) · [Claude Code plugin](docs/claude-plugin.md) · [Uninstall](docs/uninstall.md)

## Troubleshooting

Run `~/.claude/skills/gstack/bin/gstack-doctor`. It's free and prints a fix for each problem it finds. On other agents, `./setup --status` prints its path. Every message is explained in [troubleshooting](docs/troubleshooting.md).

## Privacy

A new install counts how gstack is used, without your name or an ID for you or your computer. Setup tells you before anything is sent, asks first in Europe, and `gstack-config set telemetry off` turns it off. If you already had gstack, your setting stays as it was. When another model gives a second look, your code or plan goes to Codex or Claude Code under your own login. One setting turns that off. [Details](docs/privacy.md).

## More

[Your first sprint](docs/tutorial-first-sprint.md) · [Why gstack](docs/why-gstack.md) · [Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [All docs](docs/README.md)

**We're hiring.** Want to ship real products at AI-coding speed and help harden gstack? Come work at YC in San Francisco: [ycombinator.com/software](https://ycombinator.com/software).

MIT licensed. Free forever.
