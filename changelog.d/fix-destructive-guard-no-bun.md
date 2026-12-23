---
important: regression
---
**Headless sessions can run shell commands again when Bun is not on PATH.**

Since 1.113.2.0, gstack's destructive-command check blocked every shell command, even `echo test`, in a `claude -p`, Agent SDK, `codex exec` or CI session that could not find Bun. This affected Claude Code and Codex.

- The check now looks for Bun beyond PATH: the one `./setup` last ran with, then `$BUN_INSTALL/bin`, `~/.bun/bin` and `~/.local/bin`. Run `./setup` once to save the path.
- With no Bun at all, a headless session checks each command without it, using python3 or node. Harmless commands run and `rm -rf /` is still blocked.
- Without Bun on PATH, a headless session blocks `git push --force`, because it may hit the default branch. `git push --force-with-lease` still runs with a warning. A command that hides what it does, such as base64 piped to a shell, is blocked too.
- If that can't run either, the command is still blocked, and the message now says how to fix it: put Bun on PATH, run `./setup` again, or turn the check off with `gstack-config set destructive_guard off`.
