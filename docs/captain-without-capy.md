# Running parallel agent workers locally without Capy

## The short way: `/captain`

`/captain` comes with gstack. Open Claude Code in your project and say what you want done, what it may cost, and whether it may merge and put it live. You don't have to type `/captain`: a goal with a budget starts it, a small request doesn't (with `gstack-config set proactive off` only typing it does). That session leads: it splits the job, starts one worker per piece, ends its turn while they work, wakes when they are done, and lands the pieces. Then it releases them together, uses what changed on the live site, and looks again ten minutes later, as `/gstack-ship` and `/land-and-deploy` do. Where you allowed less, it stops there: finished pull requests without your yes to merging, "merged, not live" without your yes to going live. It asks once for what you didn't say. A budget that is too small for the goal can end with work that is finished but not merged, or merged but not live: it stops while there is still money to tell you so. If it should go live, plan at least $2 even for a small goal: the release and looking at it twice alone take about $1 and 25 minutes, whatever the size. In our test, 40 cents for five pages wasn't enough for all of it. If you close it in the middle, open a new one and type `/captain carry on`.

It uses the tool below, which holds three lines for you:

- **A daily limit per project.** `gstack-crew limit --day 5` saves it; the day starts at midnight on your clock. A worker starts only when what is left covers its whole `--spend-cap`, and running workers' caps are held back, so workers alone can't take the day over it. Your Captain's own session counts too, from your message with the goal on. Nothing can stop it, but `gstack-crew` tells it to stop and ask you while there is still money to land what is done, tell you, and say no to one more job; no worker gets that money, and `gstack-crew status` says how much new workers can have. It sees that spending only when the Captain runs one of its commands. After it has stopped, every further message you send still costs something, and more after a break, when the whole conversation is read again at full price.

  After each turn Claude Code also guesses your next message. That reads the whole conversation again and isn't in the session file `gstack-crew` reads, so it adds the price of each guess. In seven sessions checked against Claude Code's own total, the count was within 1 cent. Other calls Claude Code makes for itself can still be missing until the session is closed, so trust `/cost` for the exact figure. To save the money for the guesses, turn off **Prompt suggestions** in `/config`. With no limit saved, `gstack-crew` runs as before and says that none is set.
- **One Captain per project.** A second open session that starts, resumes or stops workers is refused before anything happens, and it tells you since when the other one leads, what it has running and when it was last active. It recommends leaving the job to a Captain that is still at work, and taking over from one that has been quiet for ten minutes with no worker running. `--take-over` moves the lead. A closed session is replaced without a question, and commands you type in a terminal are never stopped.
- **Workers don't start workers.**

It works in Codex too, as `$captain`. The list that opens when you type `$` shows it as `gstack-captain` and puts `$captain` into your message. Typing `$gstack-captain` yourself isn't the same: Codex doesn't load the skill for it, though its model may open the page on its own. Since version 0.176 Codex shows its model only the names of the skills, so there it has a second name that says what it is for, `$use-when-goal-has-budget-or-spending-limit`; that one only leads to the same page. In Codex it starts by itself when your goal says what it may cost. For a goal without an amount, type `$captain`. The Captain's spending is counted from Codex's own session files at list price, and it keeps its turn open while the workers work, because Codex doesn't wake a session when a command ends. On Windows its process can't be found, so a second Captain isn't noticed there; it says so before anything starts.

### Many tickets

List the tickets, name one amount for all of them and say "with a board, one worker per ticket". Up to three small ones the Captain may do itself. For more it writes a board: each ticket with what it waits for, the files it may change, the kind of machine it needs, its cap and the command that proves it. `gstack-crew backlog` explains the format, and `gstack-crew backlog --board <board.json>` says what may start now and why the rest waits:

- The caps of all started tickets together stay within the amount. When a worker is done, its real cost counts instead. What the Captain itself spends isn't in there; the daily limit covers that.
- Two tickets that may change the same file never run together, and a finished ticket keeps its files until its change is merged and checked.
- `--take` writes a start down before it happens, so after a crash or a lost answer the same ticket isn't started twice.
- A ticket that waits for another starts only when `--check` has run that one's command in a fresh copy of the base branch and it passed. When its files change later, it has to be checked again.

On Capy workers can have machines of their own, such as a cloud Mac for an iOS ticket. Without Capy, a second machine you name and can reach with `ssh` works too, when gstack is installed there. It has a daily limit of its own, and its rent isn't counted anywhere.

## The tool
`crew/bin/gstack-crew` lets one local controller run multiple coding-agent workers in parallel on a single machine using plain **Claude Code** (`claude -p`) or **Codex CLI** (`codex exec`) inside isolated git worktrees. You do not need Capy, cloud threads, or external orchestration services.

This is **Phase 1 (local-only)**. Cloud worker backends such as Claude Code on the web and Codex cloud are intentionally out of scope until their task APIs stabilize; passing a cloud harness name is refused explicitly.

## Prerequisites

- **Git** with worktree support (Git 2.20+).
- **Bun >= 1.4.2** on `PATH` (runs `crew/bin/gstack-crew` and `bin/gstack-ship-queue`).
- At least one authenticated local coding CLI:
  - **Claude Code** (`claude` on `PATH`, or set `GSTACK_CLAUDE_BIN`), or
  - **Codex CLI** (`codex` on `PATH`, or set `GSTACK_CODEX_BIN`).
- **GitHub CLI (`gh`)** authenticated for the target repository if you hand finished branches off to `gstack-ship-queue`.

Run `gstack-crew` directly from your gstack checkout (for example `~/.claude/skills/gstack/crew/bin/gstack-crew`) or add `crew/bin` to your `PATH`.

## Safety bounds

Unattended local workers operate on your own machine, so `gstack-crew` enforces four hard limits on every worker, besides the daily limit:

1. **Scoped permissions — explicit worktree allowlist.**
   - **Claude Code (`claude -p`):** runs with `--permission-mode dontAsk`, `--setting-sources ""` (isolating user/project settings), explicit `--tools Read,Edit,Write,Glob,Grep,Bash`, `--strict-mcp-config`, hooks disabled, and a per-worktree `--allowedTools` allowlist (`Read`, `Edit`, `Write`, `Glob`, `Grep` restricted strictly to the worker's worktree path plus a small allowlist of local git and test commands). `--disallowedTools` explicitly blocks `mcp__*`, `WebFetch`, `WebSearch`, `git merge`, `gh pr merge`, force-push, `git -c`/`--output`/`--no-index`/`commit -F`, `sudo`, and network fetch commands. Passing `--allow-bash <prefix>` adds one safe command prefix (for example `vitest`); unrestricted shells, bare roots, path-qualified binaries, and merge/push/flag bypasses are refused. Note: allowlisted test runners (`bun test`, `npm test`, `bun run`, `npm run`) execute repo test scripts under your local user permissions unless you wrap the run in an OS sandbox.
   - **Codex CLI (`codex exec`):** always runs with `--sandbox workspace-write`, `-C <worktree>`, `approval_policy="never"`, `sandbox_workspace_write.network_access=false`, with your MCP servers, the apps of your ChatGPT account and Codex plugins switched off (`lib/codex-services.ts`; an external tool isn't held by the sandbox), and `-c model_reasoning_effort="high"` (pinned so unattended workers never inherit Persistent mode from `~/.codex/config.toml`; `persistent` is refused). Full-access and bypass flags are never emitted. Note: Codex's `workspace-write` sandbox keeps linked worktree `.git` metadata outside `-C <worktree>` read-only, so if a Codex worker leaves clean verified edits uncommitted, commit them in its worktree before running `ready` or `land`.
2. **Per-worker spend cap and wall-clock timeout.**
   - Every worker requires positive `--spend-cap <usd>` (default `$10`) and `--timeout <seconds>` (default `1800`s).
   - For **Claude Code**, `--max-budget-usd` is passed to the CLI and the controller parses streaming JSONL output in real time, terminating the process group as soon as accumulated spend reaches `--spend-cap`.
   - For **Codex CLI**, `codex exec --json` says what a turn cost only when the turn ends, so the controller reads each answer's tokens from Codex's own session file (`$CODEX_HOME/sessions`) once a second and stops the worker in the middle of its turn when they reach `--spend-cap`. Its helpers' sessions count too. An answer that is still being written isn't in that file yet, so a worker can go over by the price of one answer. When `--model` is omitted or absent from `lib/pricing.ts`, Codex token usage is priced conservatively at `gpt-6.3-astra` rates (`$8/$40` per MTok) so caps do not undercount pricier models.
   - Whenever elapsed time reaches `--timeout` or live spend reaches `--spend-cap`, the controller terminates the worker's entire process group (`SIGTERM`, grace period, then `SIGKILL`) and records the exact stop reason (`spend_cap` or `timeout`) in the state file.
3. **Merges only through `gstack-ship-queue`.**
   - Workers commit to their own worktree branch and never merge.
   - `gstack-crew land` validates that the worker is stopped and its worktree is clean, then delegates strictly to `bin/gstack-ship-queue land --pr <n> --pin <sha>`. `gstack-crew` never runs raw `git merge` or `gh pr merge`.
4. **Durable state and crash recovery.**
   - State lives under gstack's state root (`$GSTACK_STATE_ROOT/crew-local/<repo>-<hash>/state.json`, mode `0600`, written atomically under a file lock; override with `--state-dir`), alongside a shared spend file (`spend.json`), per-run stdout JSONL logs (`logs/<id>-<run_id>.jsonl`), and separate stderr logs (`logs/<id>-<run_id>.stderr.log`).
   - `gstack-crew status` checks OS process liveness for every running worker. If a worker was killed or crashed (OOM, SIGKILL, laptop sleep/reboot), `status` transitions it cleanly to `crashed`, recovers spend and session ID from its JSONL log, settles the open spend reservation, and leaves its worktree and branch intact.
   - `gstack-crew resume --lane <id>` picks up in that exact worktree and branch with the remaining budget (and passes `--resume <session_id>` for Claude Code unless `--fresh-session` is set).

## Quick start

Every worker, however it starts (`start`, `run` or `resume`, with or without `--detach`), gets all of your environment variables, API keys and tokens included, so start workers from a shell that holds only what they may see.

### 1. Start one local worker in its own worktree

```bash
crew/bin/gstack-crew start \
  --lane auth-retry \
  --harness claude \
  --planned "src/auth/**" --planned "test/auth.test.ts" \
  --spend-cap 5 \
  --timeout 900 \
  --prompt "Add exponential backoff to token refresh and cover it with unit tests."
```

Local `--harness codex --model gpt-6.3-astra` lanes run on a real Codex execution host with `model_reasoning_effort="high"` pinned (failing closed with `HARNESS_NOT_FOUND` when `codex` is absent rather than silently swapping), matching the bounded-bug route in [model-policy.md](model-policy.md#task-class-routing-defaults). To launch in the background so your shell returns immediately, add `--detach`:

```bash
crew/bin/gstack-crew start \
  --lane docs-api \
  --harness codex \
  --planned "docs/api.md" \
  --spend-cap 3 \
  --timeout 600 \
  --detach \
  --prompt "Document the v2 pagination query parameters in docs/api.md."
```

### 2. Run multiple disjoint workers in parallel from a manifest

Create `workers.json`:

```json
{
  "lanes": [
    {
      "lane": "auth-retry",
      "harness": "claude",
      "planned": ["src/auth/**", "test/auth.test.ts"],
      "spend_cap": 5,
      "timeout": 900,
      "prompt": "Add exponential backoff to token refresh and add tests."
    },
    {
      "lane": "docs-api",
      "harness": "codex",
      "planned": ["docs/api.md"],
      "spend_cap": 3,
      "timeout": 600,
      "prompt": "Document the v2 pagination query parameters in docs/api.md."
    }
  ]
}
```

Run them together:

```bash
crew/bin/gstack-crew run --manifest workers.json --concurrency 2
```

Before creating any worktree, `gstack-crew` checks every worker's `planned` paths against sibling workers and existing branch diffs (using `crew/lib/lane-ownership.ts`) and refuses to start if two workers claim overlapping files. Two patterns overlap when some file name could fit both, whether or not the file exists yet: `add*.py` and `list*.py` can run side by side, `a*` and `*b` can't. A pattern it can't read with certainty counts as overlapping, and upper and lower case count as the same.

### 3. Check status and recover a crashed or stopped worker

```bash
crew/bin/gstack-crew status
crew/bin/gstack-crew status --json
```

If a worker was killed (`status=crashed`) or hit a cap (`status=stopped`, `stop_reason=spend_cap` or `stop_reason=timeout`), resume it in the same worktree and branch:

```bash
# Recover a crashed worker with its remaining budget
crew/bin/gstack-crew resume --lane auth-retry

# Raise the cap to continue a worker that stopped at its spend limit
crew/bin/gstack-crew resume --lane auth-retry --spend-cap 10 --timeout 1200
```

### 4. Stop, hand off to `gstack-ship-queue`, and clean up

```bash
# Stop a running worker cleanly (keeps its worktree and branch)
crew/bin/gstack-crew stop --lane auth-retry

# Once the worker's branch has a PR with /gstack-ship verification:
crew/bin/gstack-crew ready --lane auth-retry --pr 42 --no-screen

# Land exclusively through gstack-ship-queue (dry-run first to inspect)
crew/bin/gstack-crew land --lane auth-retry --pr 42 --dry-run
crew/bin/gstack-crew land --lane auth-retry --pr 42

# Remove finished worktrees
crew/bin/gstack-crew clean --finished
```

## Command reference

| Command | Purpose |
|---|---|
| `start` | Create one git worktree and branch, persist state, and run a local `claude` or `codex` worker (foreground or `--detach`). |
| `run` | Validate pairwise file ownership across a JSON manifest and run workers in parallel up to `--concurrency`. |
| `captain` | What `/captain` follows without Capy, and where the crew stands; `--workers`: how it leads workers. |
| `limit` | Show what today has cost and what is left; `--day <usd>` saves the owner's daily limit. |
| `wait` | Return when every running worker is done, or as soon as one ends any other way, then print `status`. With `--first`, return when one more worker is done. Makes no model calls. |
| `backlog` | How to work off many tickets; with `--board <file>`: what may start now, and `--take`, `--done`, `--give-back`, `--check`. |
| `status` | Reconcile process liveness, recover crashed workers, and show worktree SHA, dirty state, spend vs cap, and stop reason. |
| `resume` | Restart a `crashed`, `stopped`, `failed`, or `completed` (non-landed) worker in its existing worktree and branch (reattaching the worktree from the branch if needed). |
| `stop` | Send `SIGTERM` then `SIGKILL` to one worker's process group (or `--all`), settle the current attempt's spend, and preserve its worktree and branch. |
| `ready` | Verify the worker is stopped and clean, run `gstack-ship-queue ready` from its worktree, and record the PR number and HEAD SHA on success. |
| `land` | Verify the worker is stopped and clean, then run `gstack-ship-queue land --pr <n> --pin <sha>`. |
| `clean` | Remove worktrees for `--lane <id>` or `--finished` (`completed` and `landed` only, preserving `crashed`/`stopped`/`failed` lanes); refuses live workers and dirty worktrees unless `--force` is passed (optional `--delete-branch`). |

Common flags supported on every command: `--repo <path>`, `--state-dir <dir>`, and `--json`.

## Phase 1 limits

- **Local machine only:** every worker runs as a local process in a local git worktree. Cloud execution backends are planned for Phase 2.
- **No automatic PR creation:** workers commit to their branch; open the PR and run `/gstack-ship` before calling `gstack-crew ready` and `gstack-crew land`.
- **Token-based spend estimation for Codex CLI:** when `codex exec --json` emits token counts without a direct dollar figure, spend is estimated from gstack's model price table (`lib/pricing.ts`).
