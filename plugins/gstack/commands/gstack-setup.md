---
description: Install or repair gstack's compiled tools and skills in ~/.claude/skills/gstack using your normal gstack state root.
---

# Install or repair gstack

Set up gstack's compiled binaries, skills, and hooks in the user's standard Claude Code skills directory while keeping state in their normal gstack state root (never in `CLAUDE_PLUGIN_DATA`).

## Step 1: Check prerequisites and existing checkout

Run this read-only check first. Always clear `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA` before invoking gstack so plugin-session variables do not redirect gstack's state root.

```bash
unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA
command -v git && git --version || echo "MISSING: git"
command -v bun && bun --version || echo "MISSING: bun"
case "${OSTYPE:-}" in
  msys*|cygwin*|win32*) command -v node && node --version || echo "MISSING: node" ;;
esac
USER_HOME="${HOME:-${USERPROFILE:-}}"
INSTALL_DIR=""
if [ -n "${CLAUDE_CONFIG_DIR:-}" ] && [ -d "$CLAUDE_CONFIG_DIR/skills/gstack" ]; then
  INSTALL_DIR="$CLAUDE_CONFIG_DIR/skills/gstack"
elif [ -n "$USER_HOME" ] && [ -d "$USER_HOME/.claude/skills/gstack" ]; then
  INSTALL_DIR="$USER_HOME/.claude/skills/gstack"
elif [ -d "$PWD/.claude/skills/gstack" ]; then
  INSTALL_DIR="$PWD/.claude/skills/gstack"
fi
if [ -n "$INSTALL_DIR" ]; then
  echo "CHECKOUT=present"
  echo "INSTALL_DIR=$INSTALL_DIR"
else
  echo "CHECKOUT=missing"
  echo "INSTALL_DIR=$USER_HOME/.claude/skills/gstack"
fi
```

If `git` is missing, tell the user to install Git from https://git-scm.com and re-run `/gstack:gstack-setup`.
If `bun` is missing or older than `1.4.2`, tell the user to install Bun from https://bun.sh and re-run `/gstack:gstack-setup`.
On Windows, if `node` is missing, tell the user to install Node.js from https://nodejs.org and re-run `/gstack:gstack-setup`.
Stop if any prerequisite is missing.

## Step 2: Clone (if missing) and run `./setup`

Always unset `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA` in the same shell before running `./setup`, so config and state go to the user's normal state root (`~/.gstack`, or `GSTACK_HOME` if they configured one).

If `CHECKOUT=missing`, run:

```bash
unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA
git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack && cd ~/.claude/skills/gstack && ./setup
```

If `CHECKOUT=present`, do not delete or reset the existing directory. Run `./setup` inside the detected `INSTALL_DIR`:

```bash
unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA
cd "<INSTALL_DIR>" && ./setup
```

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
