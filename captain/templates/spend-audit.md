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
| `SNAPSHOT` | `<absolute path in the controller's drive for yesterday's figures, ending handoffs/spend-audit-snapshot.json>` |

## The program

On Capy, run this inside one `execute` program. It reads the crew's threads, changes no
thread, and writes only `SNAPSHOT`, through the shell so it runs on every lane. Each
thread's cost is a running total, so the window's spend is today's total minus the
snapshot's, over the hours since that snapshot was taken (the output's `window_hours`). The
snapshot holds every live crew thread, so a thread that was quiet
yesterday still has a line; a thread with no line is new since the last run. Keep
`SNAPSHOT` at an absolute path in the controller's drive, because each automation thread
starts on a fresh machine. With no snapshot file, the run records a baseline and the top
five and reread sections wait for tomorrow; a snapshot that cannot be parsed stops the run
instead of being overwritten, and a failed write stops it too. The run writes
`SNAPSHOT.next`; move it over `SNAPSHOT` only after the report is saved, so a run that
dies first keeps yesterday's figures. Crew list rows carry tokens with subagents included,
so confirm a 250M flag with `tools.thread.get` (`cost.own.tokens`) and check the 3-day
side by hand.

```js
const CONTROLLER = "<controller thread code>";
const SNAPSHOT = "<absolute path in the controller's drive>";
const WINDOW_HOURS = 24, REREAD_RATIO = 100, STALL_HOURS = 8;
const usd = s => Number(String(s).replace(/[$,]/g, ""));
const q = s => "'" + s.replaceAll("'", "'\\''") + "'";
const sh = async command => {
  const r = await tools.capy.bash({ command, description: "Spend audit snapshot" });
  if (r.exit_code !== 0) throw new Error("snapshot command failed: " + r.output.slice(-300));
  return r.output;
};
const raw = await sh("if test -f " + q(SNAPSHOT) + "; then base64 -w0 " + q(SNAPSHOT) + "; else echo MISSING; fi");
const snap = raw.trim() === "MISSING" ? null : JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(raw.trim()), c => c.charCodeAt(0))));
const prev = snap?.totals ?? null, taken_at = new Date(await now()).toISOString();
const since = snap?.taken_at ?? new Date((await now()) - WINDOW_HOURS * 3600e3).toISOString();
const list = async extra => {
  const out = []; let cursor;
  do {
    const page = await tools.thread.list({ captain: CONTROLLER, limit: 100, cursor, ...extra });
    for (const t of page.items) {
      if (!t.cost?.token_kinds) throw new Error(`no cost on ${t.code}: run this from the controller or name CONTROLLER`);
      out.push(t);
    }
    cursor = page.cursor;
  } while (cursor);
  return out;
};
const live = await list({});
const active = [...await list({ updated_since: since, include_archived: true }), await tools.thread.get({ thread_id: CONTROLLER })];
const totals = t => { const k = t.cost.token_kinds; return [usd(t.cost.dollars), (k.uncached_input ?? 0) + (k.cache_write ?? 0), k.cache_read ?? 0, k.output ?? 0]; };
const rows = active.map(t => {
  const cur = totals(t), d = cur.map((v, i) => v - (prev?.[t.code]?.[i] ?? 0));
  return { code: t.code, title: t.title, spent: Math.round(d[0] * 100) / 100, uncached: d[1], cache_read: d[2], output: d[3], new_since_snapshot: !!prev && !prev[t.code] };
});
const snapshot = JSON.stringify({ taken_at, totals: Object.fromEntries([...live, ...active].map(t => [t.code, totals(t)])) }).replaceAll('],"', '],\n"');
await sh("mkdir -p \"$(dirname " + q(SNAPSHOT) + ")\" && printf %s " + q(btoa(String.fromCharCode(...new TextEncoder().encode(snapshot)))) + " | base64 -d > " + q(SNAPSHOT + ".next"));
const stalled = live.filter(t => t.status !== "working" && (t.idle_seconds ?? 0) >= STALL_HOURS * 3600)
  .map(t => ({ code: t.code, status: t.status, idle_h: Math.round(t.idle_seconds / 3600), open_prs: t.open_pull_requests.map(p => p.repo + "#" + p.number) }));
const check_250m = live.filter(t => t.cost.tokens > 250e6).map(t => t.code);
if (!prev) return { baseline_only: true, threads: live.length, check_250m, stalled };
return {
  window_hours: Math.round((Date.parse(taken_at) - Date.parse(since)) / 360e3) / 10,
  top5: [...rows].sort((a, b) => b.spent - a.spent).slice(0, 5).map(({ code, title, spent, new_since_snapshot }) => ({ code, title, spent, new_since_snapshot })),
  reread: rows.filter(r => r.output > 0).map(r => ({ code: r.code, ratio: Math.round(r.uncached / r.output), uncached: r.uncached, cache_read: r.cache_read, output: r.output }))
    .sort((a, b) => b.ratio - a.ratio).slice(0, 10).map(r => ({ ...r, flag: r.ratio > REREAD_RATIO })),
  check_250m,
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

## Weekly CI & runner spend audit (every Monday + monthly invoice close)

Owner: `<Captain name>` (reviews the Monday `ci-audit-weekly.yml` tracking issue and runs monthly `--billing-csv` reconciliation).

- Weekly alarm (`CI-00`): `<pass | +X% jump [estimated_minutes_only | billed_csv]>` — link to Monday `ci-audit-weekly.yml` issue/run.
- Top runtime findings (`CI-01..CI-09`): `<list Critical/High findings, deduplicated savings opportunity, and assigned lane, or none>`.
- Monthly billing CSV reconciliation (`gstack-ci-audit run --billing-csv <path>`): `<last reconciled period YYYY-MM-DD..YYYY-MM-DD, Account Total = Matched + Unallocated + Adjustments, any effective rate multiplier >= 1.15x, or due on next invoice close>`.
- Ephemeral VM & alert check (`CI-09b` / `CI-09c`): `<aged VMs reviewed / billing_alert.verified_at date>`.
