---
name: captain
version: 2.0.0
description: "Run a crew of coding agents (/crew): one Captain starts workers under a daily spending limit, and each worker lands its own change. (gstack)"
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

One agent, the Captain, starts workers and answers to one person, the owner. Each worker has its own thread and branch. `/crew` is the same skill. This page is all you need to read. The most important rule comes first; when two rules pull apart, the earlier one wins.

**Before the first worker,** ask the owner two things and write the answers, with the date and their words, in `CREW.md`:

- What may the crew spend in a day, in dollars? No answer, no workers.
- May workers merge their own green changes? Until they say yes, the owner merges.

Then copy rules 1, 4, 5 and 6 into `CREW.md` with the repository, the base branch and the required checks. Workers read that file, not this page.

## The rules

1. **Whoever writes a change lands it.** The worker tests it, opens the pull request finished, fixes what CI finds, merges that exact commit once its required checks are green, and runs the changed thing once on the base branch: `gh pr merge <n> --squash --match-head-commit <sha>`, or the repository's own landing command. No ready form, and no go from the Captain. Hand over only for a second look at harm that can't be undone (rule 5), for something only one thread may touch, like a release, or for the owner. Never merge past a red required check or an owner's hold. Where changes often break each other, a merge train that tests several together is an option (`crew/docs/captain.md` in the gstack checkout).

2. **Finish before you start.** With more than 10 finished changes waiting to land, start nothing new. The exceptions are the owner's own systems, a stuck release and data at risk.

3. **The daily limit comes first, and the number of workers follows from it.** What's left of today's money, divided by what a worker usually costs, is how many can run. Start every worker with the program below, never any other way.

4. **Fix what hits a real user.** Before you open a bug, write down who hit it and what it cost them. If nobody did, note it in one line and move on.

5. **Review only what can't be undone:** data lost for good, private data or access given away, money spent, something sent or published, someone hurt. Name the harm in one line, and have a model from another company read the change before it lands. Everything else gets tests and CI, and the pull request says how to undo it.

6. **Long conversations don't wait.** Each time a thread wakes, it pays for its whole conversation again. So end the turn and let the result wake you; a timer is only the alarm for a message that never comes. New work starts in a fresh thread with a short brief: the goal, the files it owns, and what done means. Two changes to the same file go to one worker, or one after the other.

7. **Rules fit on one page.** A new rule replaces an old one. Save shared rules at most once a day, because every thread reads them again after each save.

8. **One coordinator, few managers.** One Captain per goal, and workers don't run workers. A worker writes to the Captain with a decision it needs, a blocker or its result, and nothing else. The Captain brings the owner only what the owner alone can decide: what's on the table, your pick, what it costs and how to undo it. Never archive a thread that still has an open pull request.

## Start a worker

Keep `daily-limit.json` in your Captain Drive: `{"limit_usd": <the owner's number>, "worker_usd": <what one worker usually costs>}`. Only the owner changes `limit_usd`; you keep `worker_usd` at what your last workers really cost. If the crew already spent money before today, add `"total": <that amount at list price>`, or all of it counts as today's. Fill in the first two lines and run this with `execute`:

```js
const FILE = "<your Captain Drive>/daily-limit.json";
const worker = { title: "<what changes>", prompt: "<goal, files it owns, what done means>" };
const day = new Date(await now()).toISOString().slice(0, 10);
const s = JSON.parse((await tools.capy.bash({ command: `cat '${FILE}' 2>/dev/null || echo '{}'` })).output);
const { spend, crew } = await tools.captain.status({});
const total = spend.total_list_usd, b = crew.by_status;
const running = b.working + b.waiting + b.queued_claude + b.queued_worker + (b.queued_concurrency ?? 0);
if (!(s.limit_usd > 0 && s.worker_usd > 0)) throw new Error("NOT STARTED: no daily limit. Ask the owner for one.");
if (!(total >= 0 && running >= 0)) throw new Error("NOT STARTED: today's spending can't be read.");
s.spent = (s.day === day ? s.spent : 0) + Math.max(0, total - (s.total ?? 0));
s.day = day; s.total = total;
await tools.capy.write({ path: FILE, content: JSON.stringify(s) });
const need = (running + 1) * s.worker_usd;
if (!(s.spent + need <= s.limit_usd)) throw new Error(`NOT STARTED: $${s.spent.toFixed(2)} of $${s.limit_usd} spent today (UTC), and ${running} unfinished plus this one need $${need}.`);
return await tools.thread.create({ threads: [worker] });
```

**When it refuses,** wait for a worker to finish and run it again, first task first. If none is running, tell the owner what's left; the money is back tomorrow. A worker takes your model and the project's machine unless you add `model` and `machine_size`; use the smallest that does the job.

**What it stops:** a new worker, when there's no limit, when today's spending can't be read, or when what's left doesn't cover the unfinished workers plus this one. It counts the Captain, its crew, their helpers and their machines at list price. Capy's "charged" amount leaves out what runs on your own API keys, so don't use that one. The day is UTC, and money spent after its last start counts for the next day.

**What it doesn't stop:** workers already running, which may finish and can take the day over the limit, and any thread started without this program, by you or by a worker. For a wall nobody can go around, the owner sets a **Budget** (the Captain's New tab → Limits). Once it's used up, Capy refuses every new thread, but it also cuts off running work in the middle, the Captain included, until the owner raises it. It can't start afresh each day, so set it well above the daily limit.
