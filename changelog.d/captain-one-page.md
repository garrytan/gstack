### Changed
- **`/captain` is now one short page for running several agents, with a daily spending limit that refuses to start another agent.** It used to be a guide with 18 template files behind it. Now you answer two questions (how much may they spend in a day, and may agents merge their own green changes), and the page is all the lead agent has to read.
- Whoever writes a change now lands it: the agent tests it, opens the pull request, merges the exact commit once its required checks are green, and sees it work. Until you say agents may merge, you do. Testing several changes together in a merge train is still there as an option, and its commands haven't changed.
- With more than 10 finished changes waiting to land, nothing new starts until they're in. The count used to warn at more than 6, and only asked for the oldest ones to be handed over.
- The page starts agents with a short program that adds up the day's spending at list price and refuses when what's left doesn't cover the unfinished ones plus one more. It can't stop agents that are already running, or a thread somebody starts without it. For that there's Capy's own Budget, which also cuts off running work.
- `crew/docs/captain.md` keeps only what you look up: the commands for landing, merge trains, checking a thread before you archive it, and outside contributions.

### Removed
- The files in `captain/templates/`. A setup you already have keeps its own copies and goes on working. To switch, answer the page's two questions and copy its rules 1, 4, 5 and 6 into your `CREW.md`.
