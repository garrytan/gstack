**gstack no longer asks before your agent deletes, resets or force-pushes. In every session it now refuses only to wipe a disk, your home folder, or a system or personal folder such as `/etc` or `~/.ssh`.** `rm -rf` in a project, `git reset --hard`, a force-push and `DROP TABLE` run without a question or a warning, in Claude Code and Codex. A refusal says why, and that you can run the command in your own terminal.

- To have every check back in one session, type `/careful` or `/guard`, at the start or in the middle.
- To have it in all of them, run `gstack-config set destructive_guard on`. If you already saved `on` or `off`, nothing changes for you.
- When the check itself can't run, your command does. Before, a missing Bun or a broken install could block every command.
- `/careful` and `/guard` now also turn every check on in Codex and in Claude Code's subagents, where their own hooks don't run.
- `gstack-config set destructive_guard` now says when it doesn't know a value, and keeps the one you had.
