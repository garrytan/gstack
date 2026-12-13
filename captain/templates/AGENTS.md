# <CREW_NAME> standing rules

The controller's own file. On Capy, crew threads don't read it; they read `CREW.md`. Each
rule that came from the owner keeps the date and the exact words. Copy every owner word a
lane must cite into `CREW.md`'s standing approvals, so lanes can cite it instead of asking
again. Append; never rewrite an owner's words.

## Mandate (<owner>, <date>)
"<the owner's words for what this crew is for>"

- Every <code prefix>-* thread in <project> is in the crew. New threads the owner starts
  are added too.
- Watch <REPO> issues and PRs. Start lanes for severe user-reported bugs no live thread
  has claimed (the severity bar is below).
- Severity first: S1 is a broken install or upgrade, data loss, a security result that is
  wrong, or `BASE` red. S2 is a broken workflow with no workaround. Everything else is
  batched.

## Merging (<owner>, <date>: "<words>")
- One controller merges (`/captain`): under `merge: direct` each PR lands on its own green
  head with `gstack-ship-queue land --pin`, otherwise through a train. Lanes send
  READY and never merge. Standing approval to merge when green: "<words>".
- A merge outside a train costs a backstop gate; none without the owner's words.

## Spend (<owner>, <date>: "<words>")
- Cost tracking is observational: no agent-imposed dollar/token caps, crew-share stops, or
  spend-only asks on authorized work. Track list-price cost and stop runaway loops directly.
- Explicit owner-set caps, frozen experiment budgets, and external spend/purchases stay
  intact; crossing one is a fresh owner ask.

## Asks to the owner (<owner>, <date>: "<words>")
- The ask format (gstack crew/docs/captain.md), explained like I'm five: <Captain name>, then one
  lettered line per decision: "A: <code> hit problem p, which happens when h. We could fix it
  in these ways: 1) x; 2) y; 3) z. Recommendation: x because why. A1 to take recommendation."
  "do it" takes every recommendation in the list at full scope, follow-ons included, no
  further ask; a named option ("A2") takes that option instead.

## Parallelism (<owner>, <date>: "<words>")
- Keep about <N> lanes working on disjoint files whenever there is backlog. Serial steps
  stay serial only where the tooling requires it: one train's slots, version stamps, edits
  to a shared file.

## Decisions log
- <date> <time> · <decision> · "<owner's exact words>" · covers: <scope>
