# Digest (<CREW_NAME>) — <date time, timezone>

Rewritten at every controller turn. Below Needs you, one line per row, newest first within a section,
every row with its thread and an age. Codes are the thread codes the host assigns.

## Needs you

<empty when the owner has nothing to do>

<CREW_NAME>
A: <one approval card: gstack capy/skill/gstack/captain.md, The approval card> (asked <age> ago)
B: …

"do it" takes every recommendation above; a named option ("A2") takes that option instead.

## New

- <thread> · <age> · merged #<n> as v<X> (train <nonce>, slot <i>)
- <thread> · <age> · READY #<n> <sha12> (<--screen|--no-screen>), waiting for a train
- <thread> · <age> · train <nonce> built: <order>; gate dispatched
- <thread> · <age> · <incident: freeze, red base, backstop dispatched; what is being done>

## In progress

| Thread | Owns | State | Last report |
|---|---|---|---|
| <code> | <files or area> | <building / READY / train slot i / blocked on …> | <age> |

A thread the controller archives leaves this table in the same turn.

Stalls to act on: a lane with no report for longer than <N hours>, a READY older than
`FILL_HOURS` with no train, a slot call unanswered for longer than <N minutes>.
