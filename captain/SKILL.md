---
name: captain
version: 2.0.0
description: |
  Use when given a goal and its budget, or asked for a crew of agents (/crew): takes
  it live within that limit; not for one small change. (gstack)
triggers:
  - captain
  - crew
  - run the crew
  - set up a captain
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Glob
  - Grep
  - AskUserQuestion
---
<!-- AUTO-GENERATED from SKILL.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->

# /captain: run a crew of agents

One agent, the Captain, starts workers and answers to one person, the owner. Each worker has its own thread and branch. `/crew` is the same skill. Read only this page. When two rules pull apart, the earlier one wins.

**Not on Capy** (no `tools.capy`)? Run this now, and follow what it prints instead of "Start a worker":

```bash
~/.claude/skills/gstack/crew/bin/gstack-crew captain
```

**Many tickets, or several machines?** `~/.claude/skills/gstack/crew/bin/gstack-crew backlog` says how.

**Before the first worker,** write what the owner allows in `CREW.md`, with the date and their words. Ask only for what they haven't said:

- What may the crew spend in a day, in dollars? No answer, no workers.
- May workers merge their own green changes? Until they say yes, the owner merges.

Then copy rules 1, 4, 5 and 6 into `CREW.md` with the repository, the base branch and the required checks. Workers read that file, not this page.

## The rules

1. **Whoever writes a change lands it.** The worker tests it, opens the pull request finished, fixes what CI finds, merges that exact commit once its required checks are green, and uses the changed thing once on the base branch, by the repository's `verify` page. If there is none, work out once how to run the real thing and save it as `docs/VERIFY.md`. Merge with `gh pr merge <n> --squash --match-head-commit <sha>`, or the repository's own landing command, with no go from the Captain. Hand over only for a second look at harm that can't be undone (rule 5), for something only one thread may touch, like a release, or for the owner. Never merge past a red required check or an owner's hold. Where changes often break each other, a merge train can test several together (`crew/docs/captain.md` in the gstack checkout).

2. **Finish before you start.** With more than 10 finished changes waiting to land, start nothing new. Exceptions: the owner's own systems, a stuck release and data at risk: add `exception: "<why it can't wait>"` after `worker` in the last line of the program.

3. **The daily limit comes first, and the number of workers follows from it.** What's left of today's money, divided by what a worker usually costs, is how many can run. Start every worker with the program below, never any other way.

4. **Fix what hits a real user.** Before you open a bug, write down who hit it and what it cost them. If nobody did, note it in one line and move on. Upkeep work gets a number to reach and an end, or it isn't started.

5. **Review only what can't be undone:** data lost for good, private data or access given away, money spent, something sent or published, someone hurt. Name the harm, and have a model from another company read the change before it lands. Everything else gets tests and CI, and the pull request says how to undo it.

6. **Long conversations don't wait.** Each time a thread wakes, it pays for its whole conversation again. So end the turn and let the result wake you; a timer is only the alarm for a message that never comes. New work starts in a fresh thread with a short brief: the goal, the files it owns, and what done means. Two changes to the same file go to one worker, or one after the other.

7. **Rules fit on one page.** A new rule replaces an old one. Save shared rules at most once a day, because every thread reads them again after each save.

8. **One coordinator, few managers.** One Captain per goal, and workers don't run workers. A worker writes to the Captain only with a decision it needs, a blocker or its result. The Captain brings the owner only what the owner alone can decide: what's on the table, your pick, what it costs and how to undo it. Ask early, in your message, and go on with everything the answer doesn't touch: a question box would hold all of it up. Never archive a thread that still has an open pull request.

## Start a worker

Keep `daily-limit.json` in your Captain Drive: `{"limit_usd": <the owner's number>, "worker_usd": <what one worker usually costs>}`. Only the owner changes `limit_usd`; you keep `worker_usd` at what your last workers really cost. If the crew already spent money before today, add `"total": <that amount at list price>`, or all of it counts as today's. If something of yours already notes each crew's total before the day starts, name that file in `"meter"`: `{"base_at": <time>, "base": {"<your code>": <total>}}`. Fill in the first two lines and run this with `execute`:

```js
const DIR = "<your Captain Drive>", GSTACK = "<the gstack checkout this page is in>";
const worker = { title: "<what changes>", prompt: "<goal, files it owns, what done means>" };
const { output } = await tools.capy.bash({ command: `cp '${GSTACK}/runaway-stopper/check.js' '${DIR}/money-check.js' 2>/dev/null; cat '${DIR}/money-check.js'` });
if (!output.includes("daily-limit.json")) throw new Error("NOT STARTED: the money check is missing.");
return await new (async () => {}).constructor("tools", "now", "args", output)(tools, now, { dir: DIR, worker });
```

**When it says `MAYBE STARTED`,** look for the worker before you try again. **When it refuses** over money, wait for a worker to finish and run it again, first task first. If none is running, tell the owner what's left; the money is back tomorrow. When it warns or refuses over waste, take the way out it names first. A worker takes your model and the project's machine unless you add `model` and `machine_size`; use the smallest that does the job.

**What it stops:** a new worker, when there's no limit, when today's spending can't be read, when what's left doesn't cover this one plus what the unfinished workers usually still cost, or when money still goes to waste an hour after it told you; the owner hears of that too. It counts the Captain, its crew, their helpers and their machines at list price. Capy's "charged" amount leaves out what runs on your own API keys, so don't use that one. The day starts at midnight UTC, or at the hour in `"day_starts"`. The first start also starts "Hourly money check", a small thread that runs the same check without you (`/runaway-stopper`).

**What it doesn't stop:** workers already running, which can take the day over the limit, paid model calls outside Capy, and any thread started without this program. For a wall nobody can go around, the owner sets a **Budget** (the Captain's New tab → Limits), well above the daily limit: it doesn't start afresh each day, and once it's used up Capy cuts off running work too, the Captain included, until the owner raises it.
