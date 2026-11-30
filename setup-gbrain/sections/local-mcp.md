<!-- AUTO-GENERATED from local-mcp.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
### Paths 1, 2a, 2b, 3 (Local stdio)

Register at **user scope** with an **absolute path** to the gbrain
binary. User scope makes the MCP available in every Claude Code session on
this machine, not just the current workspace. Absolute path avoids PATH
resolution issues when Claude Code spawns `gbrain serve` as a subprocess.

When gbrain has `gbrain setup` (its help lists `--no-hooks`), let gbrain write
the entry: `gbrain setup claude-code --no-hooks` registers the MCP server and
records it as gbrain's own, so a later `gbrain setup claude-code --capture`
finds it current. An entry written by `claude mcp add` is not gbrain's, and
gbrain refuses to touch it (`setup_owner_conflict`, reason `unowned_entry`).
The fence replaces such an entry (from an older /setup-gbrain, or a remote one
from Path 4) once. `--no-hooks` installs no session hooks; gbrain also adds
its short brain-first note to Claude Code's user-level instructions file.

On Windows (Git Bash/MSYS) the `gbrain.exe` binstub starts bun in a new
console, so every Claude Code session would open a visible terminal for the
MCP. Register `bun.exe` with gbrain's entry instead, which attaches to Claude
Code's hidden console. Without them, register `gbrain.exe` by its full name,
because Claude Code does not add `.exe` to a stored path. Windows keeps this
`claude mcp add` form, so there a later `gbrain setup claude-code` still
reports `unowned_entry`.

```bash
GBRAIN_BIN=$(command -v gbrain)
[ -z "$GBRAIN_BIN" ] && GBRAIN_BIN="$HOME/.bun/bin/gbrain"
claude_drop() { claude mcp remove gbrain -s user 2>/dev/null || true; claude mcp remove gbrain 2>/dev/null || true; }
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    claude_drop
    BUN_ROOT="${BUN_INSTALL:-$HOME/.bun}"
    GBRAIN_ENTRY="$BUN_ROOT/install/global/node_modules/gbrain/src/cli.ts"
    if [ -f "$BUN_ROOT/bin/bun.exe" ] && [ -f "$GBRAIN_ENTRY" ]; then
      claude mcp add --scope user gbrain -- "$BUN_ROOT/bin/bun.exe" "$GBRAIN_ENTRY" serve
    else
      claude mcp add --scope user gbrain -- "$BUN_ROOT/bin/gbrain.exe" serve
    fi
    ;;
  *)
    case "$("$GBRAIN_BIN" setup --help 2>/dev/null)" in
      *'gbrain setup claude-code'*'--no-hooks'*)
        SETUP_OUT=$("$GBRAIN_BIN" setup claude-code --no-hooks --json 2>&1) || case "$SETUP_OUT" in
          *unowned_entry*|*setup_hosted_connection*)
            claude_drop
            SETUP_OUT=$("$GBRAIN_BIN" setup claude-code --no-hooks --json 2>&1) || {
              printf '%s\n' "$SETUP_OUT"
              claude mcp add --scope user gbrain -- "$GBRAIN_BIN" serve
            } ;;
          *) printf '%s\n' "$SETUP_OUT" ;;
        esac
        ;;
      *)
        claude_drop
        claude mcp add --scope user gbrain -- "$GBRAIN_BIN" serve
        ;;
    esac
    ;;
esac
claude mcp list | grep gbrain  # verify: should show "✓ Connected"
```

If the fence printed gbrain's JSON, read its `error`. On reason `live_serve`
from the first call, another Claude Code session's gbrain holds the local
brain, so nothing was written and the earlier entry stays. If the retry after
removing an old entry fails, the fence registers the `claude mcp add` form
again so the agent keeps gbrain, and that entry is still not gbrain's. Either
way relay gbrain's `user_message`, mark MCP `WARN` in Step 10, and say
re-running `/setup-gbrain` after quitting that session finishes it. Any other
error: surface it and continue.

On a local PGLite brain, `claude mcp list` can show `Failed to connect`
while an open Claude Code session's gbrain holds the database's single-writer
lock. If `mcp__gbrain__*` tools work in that session, the registration is
fine.

**Codex (local stdio):** the same ownership rule, through
`gbrain setup codex --no-hooks` (`[mcp_servers.gbrain]` in
`$CODEX_HOME/config.toml`). With `--no-hooks` it writes no hooks, so it
writes no Codex hook trust entries either; never write those yourself.

```bash
if command -v codex >/dev/null 2>&1; then
  GBRAIN_BIN=$(command -v gbrain)
  [ -z "$GBRAIN_BIN" ] && GBRAIN_BIN="$HOME/.bun/bin/gbrain"
  case "$("$GBRAIN_BIN" setup --help 2>/dev/null)" in
    *'gbrain setup codex'*'--no-hooks'*)
      SETUP_OUT=$("$GBRAIN_BIN" setup codex --no-hooks --json 2>&1) || case "$SETUP_OUT" in
        *unowned_entry*|*setup_hosted_connection*)
          codex mcp remove gbrain >/dev/null 2>&1 || true
          SETUP_OUT=$("$GBRAIN_BIN" setup codex --no-hooks --json 2>&1) || {
            printf '%s\n' "$SETUP_OUT"
            codex mcp add gbrain -- "$GBRAIN_BIN" serve
          } ;;
        *) printf '%s\n' "$SETUP_OUT" ;;
      esac
      ;;
    *)
      codex mcp remove gbrain >/dev/null 2>&1 || true
      codex mcp add gbrain -- "$GBRAIN_BIN" serve
      ;;
  esac
  codex mcp list | grep gbrain
fi
```
