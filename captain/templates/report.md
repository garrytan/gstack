# <thread code>: <title>

Written by the lane when it finishes. The controller reads this before chat.

## Outcome

<first a `Failed or skipped:` line naming each test, check or step that failed or never ran, or none, and an `Also changed:` line for config, CI or files outside the ask, or none; then what shipped, in two or three sentences; what was out of scope and where it went; for work that closed as failed, shelved, cut, null or not now, the link to its write-up (docs/shelved-attempt.md)>

Unverified: <none | each claim above that the lane did not check itself, and why>

## PR

| PR | Head (full SHA) | Version | Checks | Train |
|---|---|---|---|---|
| #<n> | <sha40> | <unstamped or vX> | <passed=… failed=0 pending=0> | <nonce slot i, or waiting> |

READY block sent: <yes, date> · SHIP_RECEIPT: pr=<n> head=<sha12 of the pin, as the tool prints it> · screen: <choice and why>

Open work: <none | each open PR and issue this thread still owns, with the live thread that takes it
or the issue that carries its trigger (crew/docs/captain.md, No orphaned work)>

Before going idle (unfinished work): <safe remaining work from current evidence or `unknown`, or honest `none` (no invented busywork; explicit stops, foreign owners, or `unknown` state always override suggesting side work; no repeats unless relevant state changed; no implicit permission, new authority, or auto-wakes); always retain the original existing resumer (never appoint a new owner; write `unknown` if unclear) and trigger event even when a safe side task is identified — "What useful work can still be done safely while you wait? If none, who will resume this task, and what event will trigger it?">

## Needs

<"nothing", or the owner's decisions in the ask format (gstack crew/docs/captain.md): one lettered line each, "A1 to take recommendation">

## Cost

<paid runs with their spend, reruns listed separately with their spend; machine hours if tracked; optional observational operational metrics for crew reporting/retro (no mandatory gate): approval wait, repeat defects, time to first usable result, owner interruptions>

## Lesson

<one lesson the next lane should know, one paragraph>

## Approvals

| Date | Asked | Owner's words | Relayed by | Covers | Pending |
|---|---|---|---|---|---|
| <date> | <what was asked> | "<exact words>" | <who> | <scope> | <what is still open> |

Render this table with `gstack-approvals render`; never type rows by hand.
