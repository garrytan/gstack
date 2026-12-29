`/captain` now works without Capy: `./setup --add-include captain`, then type `/captain` and your job in Claude Code, and one session leads several workers on your own machine, each in its own copy of the project. Before, setup said it had installed `/captain` and Claude Code answered "Unknown command".

- You give it a daily limit per project. A worker that what's left of the day doesn't cover isn't started, and it tells you why and how to go on. The Captain's own session counts too, but isn't stopped.
- A second Captain in the same project is stopped before it starts anything, and is told since when the first one leads and which of its workers are running.
- The Captain ends its turn while the workers work and wakes when they are done. After a restart, `/captain carry on` goes on where it was.
- If your saved packs include `ops` or `full`, `/captain` appears with this upgrade.
