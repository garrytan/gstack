# Work off a backlog

For many tickets, some waiting for others, on one machine or several. What the owner allows, the daily limit and the rules stay as they are. gstack-crew keeps the record of what started and what is proven; you start the workers.

## Write the board once

Make a folder beside your CREW.md (on Capy: in your Captain Drive) and write `board.json` in it. Take the tickets from the owner's list. Cut each so that its result can be tried on its own, not by layer. One mechanical change across the whole code is the exception: first a ticket that adds the new form beside the old, then the places that use it in batches, last a ticket that removes the old form.

```json
{"usd": 20,
 "machines": [{"id": "linux", "has": ["web"], "slots": 2}, {"id": "mac", "has": ["ios"], "slots": 1}],
 "tickets": [
  {"id": "search", "what": "search finds notes by title", "after": [], "files": ["search/**"], "needs": ["web"], "usd": 3, "check": "npm ci && npm test -- search"},
  {"id": "help", "what": "a help page", "after": [], "files": ["help/**"], "needs": ["web"], "usd": 3, "check": "npm ci && npm test -- help"},
  {"id": "ios-search", "what": "search in the iOS app", "after": ["search"], "files": ["ios/**"], "needs": ["ios"], "usd": 5, "check": "cd ios && xcodebuild test -scheme Notes"}
 ]}
```

- `usd` on top: what the owner gives for the whole backlog, less what you will spend yourself. On a ticket: the most its worker may cost.
- `machines`: only those the owner lets you use. `slots`: how many workers at once. On Capy it can be one the worker attaches itself, like a cloud Mac: say so in its prompt. Without Capy, one you reach with `ssh` needs gstack-crew, a clone and a daily limit of its own there: take that amount off the limit here, because neither counts what the other spends.
- `after`: only what it can't do without. `files`: everything it may change. Tickets that share a file run one after the other.
- `check`: the command that proves it in a fresh copy of the base branch, installing included. It must fail without the change.

You may add tickets and correct the board later. Don't write `started.json` or `checked/`, which gstack-crew keeps beside it.

## Then, after every result and every restart

1. `gstack-crew backlog --board <board.json>` says what may start now, and why the rest waits.
2. For each ticket under "start now": first `--take <id>`, which writes the start down, then start its one worker **with the ticket's id as its name**, on the machine it says, with that cap and those files. Here: `gstack-crew start --lane <id>`. On Capy: the program on the `/captain` page, with the id first in the title. Nothing else may start a ticket.
3. Wait for the next result: `gstack-crew wait --first` as your other rules say, or on Capy end the turn.
4. When a worker is done for good: `--done <id> --cost <usd>` with what it really cost. Its slot is free; its files stay taken until its change is checked. If it only stopped, go on with that same worker.
5. Once its change is merged: `--check <id> --merged <commit>`. It runs the ticket's check in a fresh copy of the base branch, and only that makes the tickets after it ready. For a ticket that needs another machine, run the same command there with a copy of the board, and bring `checked/<id>.json` back. If the check fails, its worker fixes it.

`--take` is refused when the ticket was taken before. So after a crash, a restart or a start that never answered, look for the worker with that name and go on with it. Only when there is surely none: `--give-back <id>`.

"Check it again" means that the ticket's files have changed since. When nothing runs and nothing may start, tell the owner what is in the way. At the end every ticket says "done and checked"; then go live as your other rules say, once for all. gstack-crew doesn't know what a rented machine costs: name its rent in your last message, or say that it comes on top.
