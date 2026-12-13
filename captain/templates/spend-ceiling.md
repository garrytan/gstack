# Weekly spend ceiling (<CREW_NAME>)

Copy this file into the controller's drive as `spend-ceiling.md` and name it in
`CREW.md`'s `SPEND` parameter. The rules are in `crew/docs/captain.md` (Spend ceilings and
self-correction sweeps). Fill every `<PARAMETER>`. Figures in angle brackets are example
defaults for a team to edit, not advice for every team; the ceiling itself is the owner's
number and starts blank.

## Parameters

| Parameter | Value |
|---|---|
| `WEEK_RESET` | `<weekday, time and timezone when the week starts again>` |
| `ACCOUNT_CEILING` | `<weekly ceiling for the whole account, set by the owner>` |
| `CREW_SHARE` | `<this crew's share of it, in list-price dollars>` |
| `WARN_AT` | `<75%>` and `<100%>` of `CREW_SHARE` |
| `THREAD_HEADS_UP` | `<$5,000>` all-in for one thread |
| `COST_FIELD` | `<the host's list-price cost per thread; on Capy, cost.dollars>` |
| `SEAT_METERED` | `<models or routes the team expects to bill per seat, not per token>` |

## Rules

1. **List price only.** Every figure here is `COST_FIELD`, never a billed or charged figure:
   a bring-your-own-key or subscription route bills little or nothing and hides real spend.
2. **Observational tracking and awareness notices.** Cost tracking is observational by
   default: never impose agent-invented spend pauses, crew-share stops, or owner pickers
   for routine internal spend. When `CREW_SHARE` is explicitly configured as a reference
   benchmark, report one awareness line (week's spend, reference share, top three spenders)
   at `WARN_AT` to surface runaway loops or waste without halting useful work. Only an
   explicit owner-set ceiling that instructs stopping work halts new threads (severe
   hotfixes—security, data loss, a red main, a broken install—stay exempt).
3. **Reference share adjustments.** Reference allocations between crews adjust zero-sum
   through the workflow/org orchestrator (or the owner when no orchestrator exists) and are
   recorded in the table below. Only an explicit owner-set `ACCOUNT_CEILING`, external
   spend limit, or purchase goes to the owner.
4. **One big thread.** Give the owner a one-line heads-up (not an approval gate) before
   one thread passes `THREAD_HEADS_UP` all-in, subagents included. Below it, nobody asks
   the owner for routine internal engineering cost.
5. **Tripwire.** A `SEAT_METERED` model run on any route but the seat plan is reported to
   the owner the same day: it means a route or setting moved.

## The check

On Capy, run this inside one `execute` program from the controller or any thread in its
crew, naming the controller. It changes no thread and writes only `WEEK_SNAPSHOT`, through
the shell so it runs on every lane. It counts each crew thread's own list-price total,
archived threads included, because a crew rollup can drop threads once they are archived.
The first run after `WEEK_RESET` records every thread's total and reports
`BASELINE_TAKEN`, so schedule it at the reset (a late baseline misses what live threads
spent before it and counts threads archived before it in full, so that week is wrong both
ways); later runs add up what each thread spent
since then, and a thread with no baseline line is new this week.

```js
const CONTROLLER = "<controller thread code>";
const WEEK_RESET = "<ISO time the current week started>";
const WEEK_SNAPSHOT = "<absolute path in the controller's drive>";
const CREW_SHARE = 0;            // this crew's weekly share, list-price dollars
const WARN_AT = [75, 100];       // WARN_AT, in percent
const SEAT_METERED = [];         // e.g. ["<provider>/<model>"]
const usd = s => Number(String(s).replace(/[$,]/g, ""));
const q = s => "'" + s.replaceAll("'", "'\\''") + "'";
const sh = async command => {
  const r = await tools.capy.bash({ command, description: "Spend ceiling snapshot" });
  if (r.exit_code !== 0) throw new Error("snapshot command failed: " + r.output.slice(-300));
  return r.output.trim();
};
const list = async extra => {
  const out = []; let cursor;
  do {
    const page = await tools.thread.list({ captain: CONTROLLER, limit: 100, cursor, ...extra });
    out.push(...page.items); cursor = page.cursor;
  } while (cursor);
  return out;
};
const controller = await tools.thread.get({ thread_id: CONTROLLER });
const byCode = ts => new Map([...ts, controller].map(t => [t.code, t]));
const raw = await sh("if test -f " + q(WEEK_SNAPSHOT) + "; then base64 -w0 " + q(WEEK_SNAPSHOT) + "; else echo MISSING; fi");
const snap = raw === "MISSING" ? null : JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(raw), ch => ch.charCodeAt(0))));
if (!snap || snap.week_reset !== WEEK_RESET) {
  const totals = Object.fromEntries([...byCode(await list({}))].map(([code, t]) => [code, usd(t.cost.dollars)]));
  const body = btoa(JSON.stringify({ week_reset: WEEK_RESET, taken_at: new Date(await now()).toISOString(), totals }));
  await sh("mkdir -p \"$(dirname " + q(WEEK_SNAPSHOT) + ")\" && printf %s " + q(body) + " | base64 -d > " + q(WEEK_SNAPSHOT));
  return { level: "BASELINE_TAKEN", threads: Object.keys(totals).length };
}
const week = byCode(await list({ updated_since: WEEK_RESET, include_archived: true }));
const spent = [...week].reduce((sum, [code, t]) => sum + usd(t.cost.dollars) - (snap.totals[code] ?? 0), 0);
return {
  baseline_at: snap.taken_at,
  spent_list_usd: Math.round(spent * 100) / 100,
  share_pct: CREW_SHARE ? Math.floor(1000 * spent / CREW_SHARE) / 10 : null,
  level: !CREW_SHARE ? "OBSERVATIONAL" : spent * 100 >= CREW_SHARE * WARN_AT[1] ? "OVER_REFERENCE" : spent * 100 >= CREW_SHARE * WARN_AT[0] ? "WARN" : "OK",
  tripwire: [...week].flatMap(([code, t]) => (t.cost.routes ?? [])
    .filter(r => SEAT_METERED.includes(r.model) && r.route !== "subscription")
    .map(r => `${code} ${r.model} ${r.route} ${r.dollars}`)),
};
```

The tripwire lists every thread active this week that ran a `SEAT_METERED` model on any
route but the seat plan; compare it with the last check's line in the log below and report
anything new. Another host needs its own way to read list-price spend per thread; the rules
stay the same.

## Log

| Date | Week spend (list) | Share % | Level | Tripwire | Action |
|---|---|---|---|---|---|
| <date> | <$> | <%> | <OBSERVATIONAL \| OK \| WARN \| OVER_REFERENCE> | <none \| model and figure> | <what the controller did> |

## Share moves

| Date | From crew | To crew | Amount | Agreed by |
|---|---|---|---|---|
| <date> | <crew> | <crew> | <$> | <who, with their words> |
