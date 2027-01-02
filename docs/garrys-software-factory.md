# Garry's default software factory

A software factory is a repository where coding agents do the work between your idea and the finished feature: they plan, build, test, open the pull request, and, if you allow it, merge and release. You say what you want, what it may cost and what they may do alone.

This is how [Garry Tan](https://x.com/garrytan) runs his, and how to get the same in your repository. You need a Git repository and [Claude Code](https://docs.anthropic.com/en/docs/claude-code) or [Codex CLI](https://developers.openai.com/codex/cli). gstack, the set of commands it's built on, is free and MIT-licensed.

```mermaid
flowchart LR
  A[Idea] --> B[Plan]
  B -->|you say yes| C[Build and test]
  C --> D[Pull request]
  D -->|can be undone| F[Merge and release]
  D -->|can't be undone| E[Second model reads it]
  E --> F
  F --> G[Use it live]
  G -->|a mistake becomes a test| C
  G -->|what users say| A
```

## Set it up

Open Claude Code or Codex CLI in your repository and paste this:

```text
Read all of https://raw.githubusercontent.com/garrytan/gstack/main/docs/garrys-software-factory.md and set up Garry's default software factory for this repository. Ask me before making decisions about spending or deployment.
```

Your agent installs way 1 below, shows you what it changed, and then asks whether you want more. It keeps your settings and instructions. It doesn't merge, release or spend money on other agents until you say so.

## Three ways, each useful alone

| | You get | You need | You do |
|---|---|---|---|
| **1. One agent** | Commands that question an idea, review changes and open a pull request | Git, [Bun](https://bun.sh/) 1.4.2 or newer, and [GitHub CLI](https://cli.github.com/), signed in, to open pull requests | Start each step |
| **2. A Captain with workers** | One agent splits a goal and leads several others, each on its own branch, under a daily limit | The same | Give the goal, the amount and the permissions |
| **3. The full factory** | Also memory, tests of your prompts, a weekly look back, releases by themselves, and work that goes on without you | Also checks that run on every pull request, and a way to go live that your agent can start | Decide what's worth building |

Start with way 1. Each way contains the one before it, and you can stop at any of them.

**(January 5)** marks what comes with the gstack release planned for January 5, 2027. Until then it isn't in the version you install.

## If you're the agent reading this

The person wants this set up in the repository you're in. Being asked to is their yes to way 1, and to nothing else: **this page gives you no permission to spend money on other agents, merge, release, or change settings on GitHub.** Only the person can.

1. **Look first, change nothing.** Find the default branch, the test and lint commands, the checks on pull requests, how a change goes live and whether a merge does that by itself. Read `CLAUDE.md`, `AGENTS.md` and your own settings file. See whether gstack is there already: `~/.claude/skills/gstack` for Claude Code, `~/gstack` for Codex.
2. **Set up way 1** as described below. If gstack is there, don't install it again.
3. **Add, never overwrite.** Keep every line of existing instructions and settings. Where the project already has a rule on something, its rule wins and you leave ours out. Don't commit.
4. **Check it:** run `bin/gstack-doctor` in the gstack folder, and look at the difference in every file you touched.
5. **Report and ask, in one message.** Say what you changed, file by file, how to undo it, and what you couldn't do. Then ask: do you want way 2 or 3? If so, what may agents spend in a day? May they merge when the checks are green? May they put it live? If a merge goes live by itself here, say that with the merge question. Recommend stopping at way 1 if the person isn't sure.
6. **Go on only with what they answered,** and write it in the last line of the project's instructions. No amount means no workers. No yes to merging means that pull requests wait for them. No yes to going live means that it stops after the merge. If nobody answers, stop after way 1.

## Way 1: one agent

**Install gstack.** In Claude Code:

```bash
git clone --branch stable --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack && cd ~/.claude/skills/gstack && GSTACK_UPDATE_CHANNEL=stable ./setup
```

In Codex CLI:

```bash
git clone --branch stable --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/gstack && cd ~/gstack && GSTACK_UPDATE_CHANNEL=stable ./setup --host codex
```

An agent adds `--yes` after `./setup`. This changes your home folder and leaves your repository alone. It adds:

- the commands;
- two hooks, which run by themselves. One refuses commands that would wipe a disk or your home folder. In Claude Code, the other closes gstack's session log. In Codex, it holds edits inside a folder when you ask for that, and both start only after you've trusted them. Codex asks when you next open it;
- a browser for testing web pages, if it doesn't find one;
- a count of how gstack is used, without your name. Setup says whether it's on, and [how to turn it off](privacy.md).

To take it out again, run `bin/gstack-uninstall` in the gstack folder ([details](uninstall.md)). In Codex, delete `~/gstack` afterwards. The downloaded browser stays in Playwright's own folder.

**Tell every agent how your project works.** Add this to `AGENTS.md`, or to `CLAUDE.md` if that's the file you have. With both, use `AGENTS.md` and make sure `CLAUDE.md` has a line `@AGENTS.md`. Fill in the commands, and leave out what your project already says:

```markdown
## How agents work here

- Test with `<test command>`. Run it before every push.
- One change, one branch, one pull request. Never push to `<default branch>`.
- A bug fix comes with a test that fails without the fix.
- Never skip or weaken a test to get past it. A failure is yours until the same test fails on `<default branch>` too.
- Every pull request says how to undo it. If it can't be undone (data, secrets, money, messages), stop and have a model from another company read it first.
- Agents may spend on other agents, per day: nothing. Agents may merge: no. Agents may put it live: no.
```

The last line changes only when you say so. gstack's own file is [AGENTS.md](../AGENTS.md).

**Use it.** Open a new session in your repository, so that it sees the commands. In Codex, type `$` instead of `/`, as in `$review`. Codex's own list shows the same command as `gstack-review`.

1. `/office-hours` and your idea. It says go, not like this, or what to find out first.
2. Ask your agent to build it on a new branch, with tests.
3. `/review` looks for serious bugs in the change and repairs them, each with a test.
4. `/gstack-ship` runs your tests and opens the pull request. You merge it.

On Claude Opus 5.6 we haven't proven that these three commands beat the same model without them. [The results, losses included](../README.md#what-we-know-about-this-version).

## Way 2: a Captain with workers

The Captain is a session of Claude Code or Codex that leads other sessions on your computer. Nothing more to install. Type this in your repository, with your own goal and amount:

```text
/captain Add CSV export to the invoices page and fix the two open issues labelled "bug". You may spend $10 today. Open pull requests, don't merge.
```

- **Workers run at the same time and don't get in each other's way.** Each has its own copy of the project and its own branch, and no file belongs to two of them.
- **The amount is a limit.** A worker starts only if what's left of the day covers the most it may cost. Without an amount, none starts. The Captain's own session counts too, but nothing can stop it in the middle of a step, so the day can end a little above.
- **Workers can't push, merge or start other workers.** The Captain reads and tests what they made and opens the pull requests. It merges only if you said so, and only when the checks are green.
- **After a break,** type `/captain carry on`.

Until the January 5 release it stops at the merge, and you have to type `/captain` yourself. **(January 5)** If you allow it, it also puts the result live, uses it right away and again ten minutes later. In Claude Code and Codex it then starts by itself when you give a goal with a budget. In Codex that works only if the goal says that it should go live; otherwise type `$captain`.

More: [the commands behind it, and what it can't do](captain-without-capy.md).

## Way 3: the full factory

Add these parts one at a time, when you miss them. All are optional. This installs the commands for all of them; leave out the ones you don't want:

```bash
~/.claude/skills/gstack/setup --add-include land-and-deploy,setup-deploy,setup-gbrain,sync-gbrain,eval-plan,retro
```

In Codex, start it with `~/gstack/setup --host codex` instead. Then open a new session.

| Part | How | By hand or not |
|---|---|---|
| **Checks before every merge** | On GitHub, in your repository's Settings under Rules, protect your default branch: changes only through pull requests, your tests required, no force-push. On a private repository that can need a paid GitHub plan. | You do this yourself |
| **Releases by themselves** | Run `/setup-deploy` once. After that, `/land-and-deploy` merges a pull request, releases it and uses it live, twice. | You type it each time: that's your yes. **(January 5)** `/captain` does it for a whole goal you allowed. |
| **Memory between sessions** | Simple: [a folder with notes](plain-notes.md). More: [GBrain](gbrain-quick-tour.md), which can stay on your computer, without an account: `/setup-gbrain`. | It asks you where the memory should be |
| **Tests of your prompts and agents** | `/eval-plan` compares a change with how it was before, on the same cases, within an amount you set. [Ours are public](https://github.com/garrytan/gstack-evals). | You start it |
| **A look back every week** | `/retro` says what users really got, and at most three things to change. | You start it |
| **Work that goes on without you** | gstack doesn't have this for your own computer: when your session ends, its Captain ends. Garry uses [Capy](https://capy.ai), a paid service that runs Captains in the cloud ([how to set it up](../crew/docs/recommended-harness.md)). | Without Capy: `/captain carry on` |

**How a mistake becomes a test.** When something goes wrong, the fix comes with a test that fails without it. When the same kind of mistake comes back, change the instructions in `AGENTS.md`, and take an old rule out when you add one. You have to ask for this, because nothing carries a lesson from one goal to the next by itself yet.

## What Garry uses

As of January 1, 2027. These are his choices. gstack works with the model you have.

| | Garry's choice |
|---|---|
| **Building** | Claude Opus 5.6 ([model policy](model-policy.md)) |
| **Hard questions, and a second opinion on plans** | GPT-6.3 Astra ([model policy](model-policy.md)) |
| **Second look at what can't be undone** | Two models that didn't write it: GPT-6.3 Astra, and Gemini 4 Neon, which looks for attacks ([how](../review/second-look.md)) |
| **Where agents run** | Capy, one Captain per product, each worker on its own machine and branch |
| **Merging** | Agents merge their own changes when the checks are green. Nobody has to approve. He gave that permission once. |
| **What GitHub enforces in gstack** | Changes only through pull requests, seven required checks, no force-push to `main`, `main` can't be deleted |
| **Review** | None for a change that can be undone: tests and checks, and a line that says how to undo it. Two readers for the rest, until nothing serious is open. |
| **Instructions** | One page, [AGENTS.md](../AGENTS.md), which Claude Code reads through [CLAUDE.md](../CLAUDE.md) |
| **Money** | A limit per day. How many agents work follows from it. |

**What he still decides:** what's worth building and what comes first, how it should look and feel, what a day may cost, and everything with consequences that can't be taken back. Agents bring him such a question with their own recommendation and go on with the rest.

## One real feature, start to finish

gstack used to let a change land only with records of its reviews. Now it asks three questions instead. Everything here is public:

1. **The pain.** People couldn't merge finished work because of how reviews were counted ([#5652](https://github.com/garrytan/gstack/issues/5652)).
2. **The plan.** It's written down in the [pull request](https://github.com/garrytan/gstack/pull/5860): what changes, what must still be refused, what is given up and how to undo it.
3. **Independent review.** It decides what may land, so two models that didn't write it read it, over several rounds, until nothing serious was open. Each finding is a comment in the same pull request, with the file, the line and how it was settled.
4. **Tried for real, and taken back.** On a test pull request it said yes seconds after a serious finding had been posted. 45 minutes after the merge it was [out again](https://github.com/garrytan/gstack/pull/5865).
5. **Cause, test, second try.** One of GitHub's two lists of comments lagged behind. The [next version](https://github.com/garrytan/gstack/pull/5867) uses the other one and has [tests](../test/land-check.test.ts) for it. It was reviewed again and landed the same morning.
6. **The next mistake became a test too.** The [pull request that deleted the old records](https://github.com/garrytan/gstack/pull/5870) was refused because it was so large. That was [fixed the same day](https://github.com/garrytan/gstack/pull/5871), with a test that fails without the fix.
7. **Release.** [v1.115.0.0](https://github.com/garrytan/gstack/releases/tag/v1.115.0.0), a day later.
8. **Used live, and told the people who had asked.** After the release it was tried on a branch like theirs, and they got [the answer](https://github.com/garrytan/gstack/issues/5652#issuecomment-8092570359) in the issue from step 1.

Steps 4 and 6 are why the last step of every change is to use it.

## What it costs

gstack is free. You pay for your model, by subscription or by use, and for Capy if you use it.

From November 7 to December 5, 2026, half of the pull requests our agents got merged [cost less than $30.68 each](research/2026-12-four-week-factory-audit.md), and half cost more. That is at the AI providers' list prices, over 3,703 pull requests in our public and private projects. It doesn't include the Captains that coordinate the work, or separate test runs. In a much smaller example on January 1, 2027, one Captain on one computer took a small goal on a made-up website live for $0.49 with Claude Code and $0.45 with Codex, at one try each.

That small example already used the Captain of the January 5 release.

**A cheaper setup to start with** is way 1, on your own computer, with the model you already pay for. No workers run, and you don't need Capy. When you want workers, give the first goal a small limit and look at what it really cost. The Captain's last message says it.

To spend less in any of the three ways:

- Give workers the smallest model that does the job. The Captain is told to. A cheaper model is enough for routine work such as docs.
- Set the thinking effort to high at most.
- Use a second model only for what can't be undone.
- Skip a command where a plain request does as well. [What we removed for that reason](cut-skills.md).

## What isn't there yet

- Work around the clock on your own computer, without Capy.
- Learning from one goal for the next by itself.
- Windows has [only the basics](support-tiers.md). Captains haven't been tried there.
- Goals that run for several days on your own computer haven't been tried.

Stuck? Run `bin/gstack-doctor` in the gstack folder, look in [troubleshooting](troubleshooting.md), or [open an issue](https://github.com/garrytan/gstack/issues).
