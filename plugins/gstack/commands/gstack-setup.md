---
description: Install or repair gstack's compiled tools and skills in the user's Claude skills directory using their normal gstack state root.
---

# Install or repair gstack

Set up gstack's compiled binaries, skills, and hooks in the user's standard Claude Code skills directory (`${CLAUDE_CONFIG_DIR:-~/.claude}/skills/gstack`) while keeping state in their normal gstack state root (never in `CLAUDE_PLUGIN_DATA`).

Always target the user-scoped `INSTALL_DIR` below. Never execute `./setup` or `bin/*` from a project-local `$PWD/.claude/skills/gstack` directory unless the user explicitly asks to install or repair that repository's local copy and confirms they trust it.

## Step 1: Check prerequisites and target directory

Run this read-only check first. Always clear `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA` before invoking gstack so plugin-session variables do not redirect gstack's state root.

```bash
unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA
command -v git && git --version || echo "MISSING: git"
command -v bun && bun --version || echo "MISSING: bun"
case "${OSTYPE:-}" in
  msys*|cygwin*|win32*) command -v node && node --version || echo "MISSING: node" ;;
esac
USER_HOME="${HOME:-}"
if [ -z "$USER_HOME" ] && [ -n "${USERPROFILE:-}" ]; then
  if command -v cygpath >/dev/null 2>&1; then
    USER_HOME="$(cygpath -u "$USERPROFILE" 2>/dev/null || printf '%s' "$USERPROFILE")"
  else
    USER_HOME="$USERPROFILE"
  fi
fi
if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
  TARGET_BASE="${CLAUDE_CONFIG_DIR%/}"
  [ -z "$TARGET_BASE" ] && TARGET_BASE="/"
elif [ -n "$USER_HOME" ]; then
  TARGET_BASE="${USER_HOME%/}/.claude"
else
  echo "ERROR: neither CLAUDE_CONFIG_DIR nor HOME/USERPROFILE is set"
  exit 1
fi
INSTALL_DIR="$TARGET_BASE/skills/gstack"
if [ -f "$INSTALL_DIR/setup" ]; then
  echo "CHECKOUT=present"
elif [ -e "$INSTALL_DIR" ]; then
  echo "CHECKOUT=incomplete"
else
  echo "CHECKOUT=missing"
fi
echo "INSTALL_DIR=$INSTALL_DIR"
```

If `git` is missing, tell the user to install Git from https://git-scm.com and re-run `/gstack:gstack-setup`.
If `bun` is missing or older than `1.4.2`, tell the user to install Bun from https://bun.sh and re-run `/gstack:gstack-setup`.
On Windows, if `node` is missing, tell the user to install Node.js from https://nodejs.org and re-run `/gstack:gstack-setup`.
Stop if any prerequisite is missing.

## Step 2: Clone (if missing) and run `./setup`

Always unset `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA` in the same shell before running `./setup`, so config and state go to the user's normal state root (`~/.gstack`, or `GSTACK_HOME` if they configured one). Use the exact `INSTALL_DIR` printed by Step 1 (never hardcode `~/.claude/skills/gstack`, so custom `CLAUDE_CONFIG_DIR` profiles and Windows `USERPROFILE` paths stay aligned).

If `CHECKOUT=missing`, run:

```bash
unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA
mkdir -p "$(dirname "<INSTALL_DIR>")" && git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git "<INSTALL_DIR>" && cd "<INSTALL_DIR>" && ./setup
```

If `CHECKOUT=present`, do not delete or reset the existing directory. Run `./setup` inside `<INSTALL_DIR>`:

```bash
unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA
cd "<INSTALL_DIR>" && ./setup
```

If `CHECKOUT=incomplete` (an entry exists at `<INSTALL_DIR>` without `./setup`), inspect what is there (`ls -la "<INSTALL_DIR>"`), tell the user what you found, and ask for explicit confirmation before moving or removing it and cloning fresh. Do not delete or overwrite it without confirmation.

## Step 3: Verify the installation and active state root

Confirm that `gstack-paths` resolves the user's normal state root (not `CLAUDE_PLUGIN_DATA`) and that `gstack-doctor` passes:

```bash
unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA
"<INSTALL_DIR>/bin/gstack-paths" --explain
"<INSTALL_DIR>/bin/gstack-doctor"
```

## Step 4: Next steps for the user

1. Tell the user that gstack is installed and show the active state root printed by `gstack-paths --explain`.
2. Let them know they can restart Claude Code if the newly linked skills (`/office-hours`, `/review`, `/qa`, `/gstack-ship`) do not appear in the slash-command menu yet.
3. Ask whether they also want to add gstack's two-line browsing rule to the current repository's `CLAUDE.md`:

```markdown
## gstack
Use /browse from gstack for all web browsing. Never use mcp__claude-in-chrome__* tools.
```

Do not edit `CLAUDE.md` unless the user confirms.
