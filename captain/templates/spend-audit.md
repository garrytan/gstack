# Daily spend audit (<CREW_NAME>, <date>)

Copy this file for each day's audit and save it as `reports/spend-audit-<date>.md` in the
controller's drive. The rules are in `crew/docs/captain.md` (Spend ceilings and
self-correction sweeps). The controller, or an automation thread in its crew, runs the
program below, fills every section and acts on each line the same day. Figures are list
price, never billed.

## Parameters

| Parameter | Value |
|---|---|
| `WINDOW_HOURS` | `<24>` |
| `REREAD_RATIO` | `<100>` until the calibration week below sets the crew's own figure |
| `STALL_HOURS` | `<8>` |
| `STANDING_ROTATE` | 250M own tokens or 3 days ([Lane context](../../crew/docs/captain.md#lane-context) owns this rule) |
| `SNAPSHOT` | `<a drive path for yesterday's figures, such as handoffs/spend-audit-snapshot.json>` |

## The program

On Capy, run this inside one `execute` program. It reads the crew's threads, changes no
thread, and writes only `SNAPSHOT`. Each thread's cost is a running total, so the window's
spend is today's total minus the snapshot's; threads quiet today keep their old snapshot
line. Keep `SNAPSHOT` in the controller's drive whenever an automation runs the audit,
because each automation thread starts on a fresh machine. With no snapshot to read, the run
only records a baseline and the top five and reread sections wait for tomorrow. The
controller's own thread is not in its crew list: add its line by hand from
`tools.thread.get`. The program counts own tokens for the 250M side of rotation; the 3-day
side is checked by hand.

```js
const CONTROLLER = "<controller thread code>";
const SNAPSHOT = "<path>";
const WINDOW_HOURS = 24, REREAD_RATIO = 100, STALL_HOURS = 8;
const since = new Date((await now()) - WINDOW_HOURS * 3600e3).toISOString();
const usd = s => Number(String(s).replace(/[$,]/g, ""));
let prev = null;
try { prev = JSON.parse((await tools.capy.read({ path: SNAPSHOT })).content); } catch {}
const rows = []; let cursor;
do {
  const page = await tools.thread.list({ captain: CONTROLLER, updated_since: since, include_archived: true, limit: 100, cursor });
  for (const t of page.items) {
    if (!t.cost?.token_kinds) throw new Error(`no cost on ${t.code}: run this from the controller or name CONTROLLER`);
    const k = t.cost.token_kinds;
    const cur = [usd(t.cost.dollars), (k.uncached_input ?? 0) + (k.cache_write ?? 0), k.cache_read ?? 0, k.output ?? 0];
    const d = cur.map((v, i) => v - (prev?.[t.code]?.[i] ?? 0));
    rows.push({ code: t.code, title: t.title, cur, spent: Math.round(d[0] * 100) / 100, uncached: d[1], cache_read: d[2], output: d[3], own_tokens: t.cost.own?.tokens ?? t.cost.tokens });
  }
  cursor = page.cursor;
} while (cursor);
const stalled = []; cursor = undefined;
do {
  const page = await tools.thread.list({ captain: CONTROLLER, status: ["idle", "waiting", "failed"], limit: 100, cursor });
  for (const t of page.items) if ((t.idle_seconds ?? 0) >= STALL_HOURS * 3600)
    stalled.push({ code: t.code, status: t.status, idle_h: Math.round(t.idle_seconds / 3600), open_prs: t.open_pull_requests.map(p => p.repo + "#" + p.number) });
  cursor = page.cursor;
} while (cursor);
await tools.capy.write({ path: SNAPSHOT, content: JSON.stringify({ ...prev, ...Object.fromEntries(rows.map(r => [r.code, r.cur])) }) });
const past_250m = rows.filter(r => r.own_tokens > 250e6).map(r => r.code);
if (!prev) return { baseline_only: true, threads: rows.length, past_250m, stalled };
return {
  top5: [...rows].sort((a, b) => b.spent - a.spent).slice(0, 5).map(({ code, title, spent }) => ({ code, title, spent })),
  reread: rows.filter(r => r.output > 0).map(r => ({ code: r.code, ratio: Math.round(r.uncached / r.output), uncached: r.uncached, cache_read: r.cache_read, output: r.output }))
    .sort((a, b) => b.ratio - a.ratio).slice(0, 10).map(r => ({ ...r, flag: r.ratio > REREAD_RATIO })),
  past_250m,
  stalled,
};
```

## Top five by spend (last `WINDOW_HOURS`)

Every row gets exactly one verdict and one action. `waste`: the spend bought nothing the
crew keeps (a loop, a reread, a duplicate run). `fair price`: the result was worth about
what it cost. `expensive result`: the result is worth keeping but cost more than it should;
the action names the cheaper path for next time. "Fine" is not a verdict.

| Thread | Spend | What it bought | Verdict | Action |
|---|---|---|---|---|
| <code> | <$> | <one line> | <waste \| fair price \| expensive result> | <one action, or none for fair price> |

## Reread check

A thread whose uncached input (cache writes plus uncached reads) passed `REREAD_RATIO` times
its output over the window is flagged for a fresh-context restart. Cache reads are shown in
their own column and never added to uncached input: almost every cache-heavy agent thread
passes 100x once they are, so a folded figure flags everything.

| Thread | Uncached input | Cache reads (not counted) | Output | Ratio | Flag | Action |
|---|---|---|---|---|---|---|
| <code> | <n> | <n> | <n> | <x> | <yes \| no> | <restart fresh \| watch \| none> |

Calibration week: for the first 7 daily audits, record the top ten ratios without acting
on them. Then set `REREAD_RATIO` to the figure that separates the threads you would have
restarted from the rest, write the date and figure here, and act from then on.

Calibrated: `<date>`, `REREAD_RATIO = <n>`, from `<number>` thread-days.

## Standing threads past rotation

Merge lanes, watchers and an automation's standing thread rotate at 250M own tokens or 3
days, never in the middle of /gstack-ship or a merge ([Lane context](../../crew/docs/captain.md#lane-context)).

| Thread | Own tokens | Days active | Successor started |
|---|---|---|---|
| <code> | <n> | <n> | <code \| not yet: why> |

## Stalled threads (idle `STALL_HOURS` or more)

Each gets one label. A thread holding an open PR is never flagged for archiving: it stays
until every PR it holds merges or closes ([No orphaned work](../../crew/docs/captain.md#no-orphaned-work)).

| Thread | Idle hours | Open PRs | Label | Next step |
|---|---|---|---|---|
| <code> | <n> | <none \| repo#n> | <should have continued \| waiting on people \| parked on purpose> | <its next step \| who and for what \| what wakes it> |

## Weekly accountability (the last audit of each week)

- Self-plumbing share: <n> of <m> merged PRs changed only the team's own tooling (<%>).
  Counted by hand, or from the scorecard when it reports this field.
- First-use reactions: <each thing shipped to its owner this week, with the owner's reaction
  in their words, or "not tried yet">.
- Published product outcomes: <what users can now do, each with its link, or none>.
