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

- **`/office-hours`: before you build.** It asks about your idea one question at a time, offers two or three ways to do it, and writes a design doc. It doesn't write code.
- **`/review`: when you have changes.** It reads everything on your branch, uncommitted work included. It fixes the bugs it can prove and asks you when a fix is a design choice. It doesn't commit or push.
- **`/gstack-ship`: when you're ready.** It merges the base branch into yours, runs your tests, checks the docs, pushes and opens the pull request, which says what was tested and how to undo the change. Merging is up to you.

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

Checked on v1.115.0.0, December 25, 2026:

- **It's small until you use it.** The default install adds nine skills and an updater. Together they add 710 tokens to a new Claude Code session ([every skill's size](docs/context-bill.md)). A skill's full instructions load when it runs.
- **The command guard catches most destructive commands, if you're there to answer.** In [a replay of 254,322 commands](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-12-25-geva-990-destructive-guard-v1-115-0-0/README.md) agents had run, it caught 931 of 948 destructive ones. With nobody there to answer (`claude -p`, the Agent SDK), its questions become warnings and the command runs: it blocked 5 of the 948. In the same replay it wrongly questioned or blocked 990 of 253,084 harmless ones (0.39%). gstack improved the guard on this same set, so that's no forecast for new commands.
- **The skills did what their instructions say** in all 79 release checks on Claude Opus 5.6, one of them on its second try ([test run](https://github.com/garrytan/gstack/actions/runs/51798067033)). That doesn't tell you whether they make your agent's work better.

To find out whether they do, we compare gstack with the same model working without it. We publish the losses too, and we delete what loses. For this version, no skill has shown a benefit yet, and `/review` is being tested again in [gstack-evals](https://github.com/garrytan/gstack-evals), so the answer is still open.

| On Claude Opus 5.6 | Compared with no gstack |
|---|---|
| `/review` | [Unclear so far](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-12-26-geva-991-review-v1-115-0-0-against-plain-opus/README.md). Same bugs caught, at a much higher cost, on too few cases to settle it. Numbers below. |
| `/gstack-ship` | [No benefit shown](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-12-26-geva-994-plain-opus-shipping-result.md). Plain Opus 5.6, simply asked to ship, handled 9 of 11 tricky branches correctly in all three tries. That left too little room to show whether the skill helps, so we didn't run it. |
| `/plan-eng-review`, `/autoplan` | Not compared on this version. In November, on Opus 5.5, an older version of their engineering review [made no clear difference](https://github.com/garrytan/gstack-evals/blob/main/wiki/board/2026-11-23-geva-543-eng-review-planted-results/README.md) to the code built on 64 real bugs, against a plain review of the plan. |
| `/plan-ceo-review`, `/office-hours` | Not compared on this version |
| `/qa` | Tie: as many planted bugs found, at about twice the cost. **Removed.** |
| `/design-review` | Loss: the plain request gave better pages for less money. **Removed.** |

**The `/review` numbers:** on 11 pull requests with a proven serious bug, `/review` and the same model simply asked for a review caught the same 7. `/review` averaged $9.36 and 24 minutes, the plain review $0.58 and 3 minutes. Eleven cases are too few to rule out a difference. `/review` also named more other problems, which we couldn't score. A version that costs less is being tested now.

[What we removed, the numbers, and what to ask instead](docs/cut-skills.md) · [Results for older versions, wins and losses](https://github.com/garrytan/gstack-evals#results-at-a-glance)

## What else you get

- **A check on shell commands.** In Claude Code, gstack asks before commands such as `rm -rf src` or `DROP TABLE` and refuses a force-push to `main`. It can miss some, so keep your backups. `/freeze` also keeps edits inside one folder.
- **Planning.** `/autoplan` turns a request into one plan for you to approve. `/plan-ceo-review` questions the product, `/plan-eng-review` the architecture and tests.
- **Optional skills** for design, browsers, iOS, deploys and more. See [all skills](docs/skills.md) and [how to add them](docs/install.md#skill-packs-core-default-and-opt-in-packs).
- **Several agents at once,** with `/captain` on [Capy](capy/README.md) or [local worktrees](docs/captain-without-capy.md). Our own numbers, from older versions, are in the [four-week audit](docs/research/2026-12-four-week-factory-audit.md).

## Install by hand

<details>
<summary>Commands, requirements and what setup changes</summary>

If you're an agent installing gstack, run the command for the tool you're in. Add `--yes` to `./setup` when nobody can answer questions.

```bash
# Claude Code
git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack && cd ~/.claude/skills/gstack && ./setup

# Codex CLI
git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/gstack && cd ~/gstack && ./setup --host codex

# Capy
git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git /tmp/gstack-bootstrap && bash /tmp/gstack-bootstrap/capy/bootstrap.sh
```

**You need** [Git](https://git-scm.com/) and [Bun](https://bun.sh/) v1.4.2+, plus [Node.js](https://nodejs.org/) on Windows. Setup refuses Bun older than 1.3.3, and `--yes` lets it install Bun for you. macOS and Linux are fully supported, Windows [only the basics](docs/support-tiers.md).

**In Claude Code, setup:**
- links the nine core skills and `/gstack-upgrade` into `~/.claude/skills/`. Updates come from [tested releases](docs/install.md#which-updates-you-get);
- adds two hooks to `~/.claude/settings.json`: the command check, and one that closes gstack's session log when you stop. `--no-destructive-guard` and `--no-timeline-stop-hook` turn them off ([all hooks](docs/install.md#hooks-that-setup-registers)).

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

gstack sends no usage data unless you opt in. When another model gives a second look, your code or plan goes to Codex or Claude Code under your own login. One setting turns that off. [Details](docs/privacy.md).

## More

[Your first sprint](docs/tutorial-first-sprint.md) · [Why gstack](docs/why-gstack.md) · [Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [All docs](docs/README.md)

**We're hiring.** Want to ship real products at AI-coding speed and help harden gstack? Come work at YC in San Francisco: [ycombinator.com/software](https://ycombinator.com/software).

MIT licensed. Free forever.
