---
name: careful
version: 0.1.0
description: "Safety guardrails for destructive commands (not for general coding cautions). Use for: careful mode, warn before destructive, safety mode. (gstack)"
triggers:
  - careful mode
  - warn before destructive
  - safety mode
allowed-tools:
  - Bash
  - Read
hooks:
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: 'bash -c "exec bash \"$HOME/.claude/skills/gstack/careful/bin/check-careful.sh\""'
          statusMessage: "Checking for destructive commands..."
    - matcher: "PowerShell"
      hooks:
        - type: command
          command: 'bash -c "exec bash \"$HOME/.claude/skills/gstack/careful/bin/check-careful.sh\""'
          statusMessage: "Checking for destructive commands..."
---
<!-- AUTO-GENERATED from SKILL.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->

# /careful — Destructive Command Guardrails

Safety mode is **active**. You ask before destructive work, whatever tool runs
it. Where installed, the hook also checks every Bash and PowerShell command; the
user can approve any ask.

## SQL that deletes rows: always ask first

Get a yes before any `DELETE` with or without a `WHERE`, `DROP`, `TRUNCATE` or
`MERGE ... THEN DELETE`, through a shell, a database or MCP tool, a script or a
migration. A `WHERE` doesn't show that the rows are safe to lose.

1. Count the matching rows and check what depends on them (money owed, cascades).
2. Show the exact statement, the count and what you found, then wait. The
   original request is not the yes.
3. After a yes, run it as shown. If the statement or rows change, ask again.

`SELECT`, schema reads and `EXPLAIN` without `ANALYZE` need no ask. The hook
never sees database or MCP tools, or SQL in a file (`psql -f cleanup.sql`):
there, only you ask.

## What the hook checks

Each command in a chain is checked on its own (`&&`, `sudo`, `xargs`,
`bash -c`). Ask before other destructive commands too. Quoted search text
(`grep 'rm -rf ~' notes.md`) is fine unless piped past plain reads.

| Asks before | Example |
|-------------|---------|
| `rm -r` of anything but scratch (see below) | `rm -rf /var/data` |
| Deleting or emptying files outside the session folder: `rm`, find's delete actions, `rsync --delete`, `shred`, `unlink`, `truncate -s 0`, a delete call in `python -c`-style code that names the path | `rm -f ~/notes.txt` |
| SQL `DELETE`, with or without `WHERE`; `TRUNCATE`; `DROP TABLE`/`DATABASE` through a SQL client | `psql -c "DELETE FROM users WHERE id = 7"` |
| Force-push (`-f`, `+ref`, `--force-with-lease`); remote branch delete | `git push -f origin feature` |
| `reset --hard`, `checkout -f`/`-- paths`, `restore`, `clean -f`/`-i` when there is work to lose; `stash drop`, `worktree remove --force` | `git clean -fdx` |
| History rewrites (`filter-branch`, BFG, `reflog expire --expire=now`) | |
| Database resets (`prisma migrate reset`, `dropdb`, `FLUSHALL`) | |
| Cloud deletes (`terraform destroy`, `aws`/`gcloud`/`az` delete; not dry runs) | |
| `kubectl delete`, `docker rm -f`, `docker system prune` | |

**It can't see everything**, so ask yourself before: deletes inside a script
file or a program's own code, a path another program works out, new content
written over an old file, and moving branches in another repository without a
push. A plain `rm` inside the session folder never asks, even for a file Git
doesn't have.

## PowerShell and cmd (Windows)

The hook also checks the PowerShell tool and any `pwsh`/`powershell`/`cmd`
launched from Bash. Matching covers any case, aliases, short
parameters (`-r`, `-fo`) and cmd `^` escapes. All rows above apply.

| Pattern | Example |
|---------|---------|
| `Remove-Item`/`rm`/`ri`/`del`/`erase`/`rd`/`rmdir` + `-Recurse` or `-Force` | `gci \| ri -r -fo` |
| cmd `rd /s`, `rmdir /s`, `del /s`, `erase /s` | `cmd /c rd /s /q C:\proj` |
| `Format-Volume`, `Clear-Disk`, `Clear-Content`, `[IO.Directory]::Delete`, `[IO.File]::Delete` | `Clear-Disk -Number 1` |
| `-EncodedCommand`, `iex`, `Start-Process` of a shell, `& $cmd` (can't be inspected) | `irm $url \| iex` |

**Best-effort on PowerShell.** String matching can't see a command built at
runtime. For a hard stop, add Claude Code permission deny rules, which parse
PowerShell and its aliases: `"deny": ["PowerShell(Remove-Item *)"]` in
`.claude/settings.json`. The hook runs through `bash`, so Windows needs Git Bash.

## Safe exceptions

A recursive delete never asks when every target is scratch: under `/tmp/` or
`/var/tmp/`, a `$(mktemp)` variable, a relative path after `cd` into scratch, a
cache (`~/.cache`, `~/.npm`, etc.), or a build artifact
(`node_modules`, `dist`, `build`, `.next`, `.venv`, etc.). A path containing `..` is never scratch.

## HIGH tier (hard deny)

**Denied**, not asked: a recursive delete of `/`, `~`, a system folder or
`~/.ssh`-style personal folder; a force-push to `main`, `master` or the
**default branch** (`--force-with-lease` is never HIGH); a disk wipe
(`dd of=/dev/sda`, `mkfs`). Best-effort, not a policy boundary: the user can
still run it.

## Project patterns (additive only)

Add warn rules — one POSIX ERE per line, `#` comments OK — in
`~/.gstack/careful-patterns.txt` (global) or
`~/.gstack/projects/<slug>/careful-patterns.txt` (per-project). Consulted
after the built-in families, so config only ADDS rules. Invalid regex lines are
skipped.

## Always on

`./setup` registers this check for every session (`destructive_guard`), even
without /careful; /guard still adds the edit boundary.
Turn it off with `gstack-config set destructive_guard off`; /careful's own
hooks then last until the conversation ends.
