`/captain` comes with every install now and works without Capy: open Claude Code in your project, type `/captain` and your job, and one session leads several workers on your own machine, each in its own copy of the project. Before, you had to add it, and Claude Code then answered "Unknown command".

- You give it a daily limit per project. A worker that what's left of the day doesn't cover isn't started, and it tells you why and how to go on. The Captain's own session counts too: it is told to stop and ask you before its next answers would go over the limit.
- A second Captain in the same project is stopped before it starts anything, and tells you since when the first one leads and which of its workers are running.
- The Captain ends its turn while the workers work and wakes when they are done. After a restart, `/captain carry on` goes on where it was.
- It works in Codex too (`$gstack-captain`), with its spending counted from Codex's own session files.
- An upgrade adds `/captain` and changes nothing else you chose. To turn it off: `~/.claude/skills/gstack/bin/gstack-config set disabled_skills captain`, then run setup again.
