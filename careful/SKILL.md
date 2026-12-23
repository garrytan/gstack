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

Each command in a chain is checked on its own (after `&&`, `sudo`, `xargs`,
inside `bash -c`). Ask before destructive commands missing from this table too.
The quoted pattern of a `grep`, `rg` or `git grep` is only text, so
`grep 'rm -rf ~' notes.md` runs. It still counts if it holds SQL, if the output
goes to a file, or if any other program on the line isn't a plain read
(`| sh`, `| xargs`).

| Asks before | Example |
|-------------|---------|
| `rm -r` of anything but scratch (see below) | `rm -rf /var/data` |
| Deleting outside the session folder: `rm`, find's delete actions, `rsync --delete`, `shred`, `unlink` | `rm -f ~/notes.txt` |
| SQL `DELETE`, with or without `WHERE`; `TRUNCATE`; `DROP TABLE`/`DATABASE` through a SQL client | `psql -c "DELETE FROM users WHERE id = 7"` |
| Force-push (`-f`, `+ref`, `--force-with-lease`); remote branch delete | `git push -f origin feature` |
| `reset --hard`, `checkout -f`/`-- paths`, `restore`, `clean -f` when there is work to lose; `stash drop`, `worktree remove --force` | `git clean -fdx` |
| History rewrites (`filter-branch`, BFG, `reflog expire --expire=now`) | |
| Database resets (`prisma migrate reset`, `dropdb`, `FLUSHALL`) | |
| Cloud deletes (`terraform destroy`, `aws`/`gcloud`/`az` delete; not dry runs) | |
| `kubectl delete`, `docker rm -f`, `docker system prune` | |

## PowerShell and cmd (Windows)

The hook also checks the PowerShell tool and any `pwsh`/`powershell`/`cmd`
launched from Bash. Matching ignores case, covers aliases, accepts parameter
prefixes (`-r`, `-fo`) and strips cmd `^` escapes. All rows above apply too.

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
cache (`~/.cache`, `~/.npm` and the like), or a build artifact
(`node_modules`, `dist`, `build`, `.next`, `.venv` and the like). A path containing `..` is never scratch.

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
