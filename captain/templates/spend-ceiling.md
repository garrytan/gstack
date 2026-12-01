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
| `COST_FIELD` | `<the host's list-price cost; on Capy, total_list_usd and cost.dollars>` |
| `SEAT_METERED` | `<models or routes the team expects to bill per seat, not per token>` |

## Rules

1. **List price only.** Every figure here is `COST_FIELD`, never a billed or charged figure:
   a bring-your-own-key or subscription route bills little or nothing and hides real spend.
2. **Warnings.** At the first `WARN_AT` figure, one line to the owner with the week's
   spend, the share and the three biggest spenders. At 100% the crew finishes its open PRs
   and starts no new threads until `WEEK_RESET`. Severe hotfixes (security, data loss, a
   red main, a broken install) are exempt.
3. **Zero-sum moves.** A share moves only when another crew's share goes down by the same
   amount. Record each move in the table below; the account ceiling rises only on the
   owner's word.
4. **One big thread.** Give the owner a heads-up before one thread passes
   `THREAD_HEADS_UP` all-in, subagents included. Below it, nobody asks or reports.
5. **Tripwire.** Any billed spend on a `SEAT_METERED` model is reported to the owner the
   same day: it means a route or setting moved. This is the one place the billed figure
   matters.

## The check

On Capy, run this inside one `execute` program from the controller or any thread in its
crew, naming the controller. It reads the crew's rolled-up spend and changes nothing. Record
`total_list_usd` at each `WEEK_RESET` as `WEEK_START_LIST_USD`.

```js
const CONTROLLER = "<controller thread code>";
const WARN_AT = [75, 100];       // WARN_AT, in percent
const WEEK_START_LIST_USD = 0;   // total_list_usd recorded at the last WEEK_RESET
const CREW_SHARE = 0;            // this crew's weekly share, list-price dollars
const SEAT_METERED = [];         // e.g. ["<provider>/<model>"]
const s = await tools.captain.status({ captain: CONTROLLER });
const spent = s.spend.total_list_usd - WEEK_START_LIST_USD;
const level = !CREW_SHARE ? "NO_SHARE_SET" : spent * 100 >= CREW_SHARE * WARN_AT[1] ? "STOP_NEW_THREADS" : spent * 100 >= CREW_SHARE * WARN_AT[0] ? "WARN" : "OK";
return {
  as_of: s.as_of,
  spent_list_usd: Math.round(spent * 100) / 100,
  share_pct: CREW_SHARE ? Math.floor(1000 * spent / CREW_SHARE) / 10 : null,
  level,
  tripwire: s.spend.by_model
    .filter(m => SEAT_METERED.includes(m.model_id) && m.route === "paid" && m.charged_usd > 0)
    .map(m => `${m.model_id} billed ${m.charged_usd}`),
};
```

The tripwire compares against the last check's line in the log below: a billed figure that
grew since then is reported. Another host needs its own way to read list-price spend; the
rules stay the same.

## Log

| Date | Week spend (list) | Share % | Level | Tripwire | Action |
|---|---|---|---|---|---|
| <date> | <$> | <%> | <OK \| WARN \| STOP_NEW_THREADS> | <none \| model and figure> | <what the controller did> |

## Share moves

| Date | From crew | To crew | Amount | Agreed by |
|---|---|---|---|---|
| <date> | <crew> | <crew> | <$> | <who, with their words> |
