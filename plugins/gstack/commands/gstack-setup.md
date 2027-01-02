---
description: Install or repair gstack's compiled tools and skills in the user's Claude skills directory using their normal gstack state root.
---

# Install or repair gstack

Set up gstack's compiled binaries, skills, and hooks in the user's standard Claude Code skills directory (`${CLAUDE_CONFIG_DIR:-~/.claude}/skills/gstack`) while keeping state in their normal gstack state root (never in `CLAUDE_PLUGIN_DATA`).

Always target the user-scoped `INSTALL_DIR` resolved from `CLAUDE_CONFIG_DIR` or `HOME` inside each shell command below—never paste a literal path into double quotes, and never execute `./setup` or `bin/*` from a project-local `$PWD/.claude/skills/gstack` directory unless the user explicitly asks to install or repair that repository's local copy and confirms they trust it.

## Step 1: Check prerequisites and target directory

Run this read-only check first. Always clear `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA` before invoking gstack so plugin-session variables do not redirect gstack's state root.

```bash
set -e
unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA
command -v git && git --version || echo "MISSING: git"
command -v bun && bun --version || echo "MISSING: bun"
case "${OSTYPE:-}" in
  msys*|cygwin*|win32*) command -v node && node --version || echo "MISSING: node" ;;
esac
resolve_install_dir() {
  local _raw _base
  if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
    _raw="$CLAUDE_CONFIG_DIR"
  else
    _raw="${HOME:-}"
    if [ -z "$_raw" ] && [ -n "${USERPROFILE:-}" ]; then
      case "${OSTYPE:-}" in msys*|cygwin*|win32*) _raw="$USERPROFILE" ;; esac
    fi
  fi
  [ -n "$_raw" ] || { echo "ERROR: neither CLAUDE_CONFIG_DIR nor HOME is set" >&2; return 1; }
  local _check="${_raw}x"
  if [ "$(printf '%s' "$_check" | LC_ALL=C tr -d '\000-\037\177')" != "$_check" ]; then
    echo "ERROR: CLAUDE_CONFIG_DIR/HOME contains unsafe control characters" >&2; return 1
  fi
  _base="$_raw"
  case "${OSTYPE:-}" in
    msys*|cygwin*|win32*) command -v cygpath >/dev/null 2>&1 && _base="$(cygpath -u "$_base" 2>/dev/null || printf '%s' "$_base")" ;;
  esac
  while [ "${#_base}" -gt 1 ]; do
    case "$_base" in */) _base="${_base%/}" ;; *\\) _base="${_base%\\}" ;; *) break ;; esac
  done
  case "$_base" in
    /*) ;;
    [A-Za-z]:/*|[A-Za-z]:\\*) case "${OSTYPE:-}" in msys*|cygwin*|win32*) ;; *) echo "ERROR: CLAUDE_CONFIG_DIR/HOME must be an absolute path" >&2; return 1 ;; esac ;;
    *) echo "ERROR: CLAUDE_CONFIG_DIR/HOME must be an absolute path" >&2; return 1 ;;
  esac
  if [ -z "${CLAUDE_CONFIG_DIR:-}" ]; then
    [ "$_base" = "/" ] && _base="/.claude" || _base="$_base/.claude"
  fi
  [ "$_base" = "/" ] && INSTALL_DIR="/skills/gstack" || INSTALL_DIR="$_base/skills/gstack"
}
resolve_install_dir
if [ -f "$INSTALL_DIR/setup" ]; then
  echo "CHECKOUT=present"
elif [ -e "$INSTALL_DIR" ] || [ -L "$INSTALL_DIR" ]; then
  echo "CHECKOUT=incomplete"
else
  echo "CHECKOUT=missing"
fi
printf 'INSTALL_DIR=%s\n' "$INSTALL_DIR"
```

If Step 1 exits with an `ERROR:` (for example a relative `CLAUDE_CONFIG_DIR` or control characters in the path), report the error to the user and stop.
If `git` is missing, tell the user to install Git from https://git-scm.com and re-run `/gstack:gstack-setup`.
If `bun` is missing or older than `1.4.2`, tell the user to install Bun from https://bun.sh and re-run `/gstack:gstack-setup`.
On Windows, if `node` is missing, tell the user to install Node.js from https://nodejs.org and re-run `/gstack:gstack-setup`.
Stop if any prerequisite is missing.

## Step 2: Clone (if missing) and run `./setup`

Always unset `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA` and resolve `INSTALL_DIR` from the environment inside the same shell before running `./setup`, so config and state go to the user's normal state root (`~/.gstack`, or `GSTACK_HOME` if configured) and the subshell `( cd -- "$INSTALL_DIR" && ./setup )` leaves your session working directory unchanged.

If `CHECKOUT=missing`, run:

```bash
set -e
unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA
resolve_install_dir() {
  local _raw _base
  if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
    _raw="$CLAUDE_CONFIG_DIR"
  else
    _raw="${HOME:-}"
    if [ -z "$_raw" ] && [ -n "${USERPROFILE:-}" ]; then
      case "${OSTYPE:-}" in msys*|cygwin*|win32*) _raw="$USERPROFILE" ;; esac
    fi
  fi
  [ -n "$_raw" ] || { echo "ERROR: neither CLAUDE_CONFIG_DIR nor HOME is set" >&2; return 1; }
  local _check="${_raw}x"
  if [ "$(printf '%s' "$_check" | LC_ALL=C tr -d '\000-\037\177')" != "$_check" ]; then
    echo "ERROR: CLAUDE_CONFIG_DIR/HOME contains unsafe control characters" >&2; return 1
  fi
  _base="$_raw"
  case "${OSTYPE:-}" in
    msys*|cygwin*|win32*) command -v cygpath >/dev/null 2>&1 && _base="$(cygpath -u "$_base" 2>/dev/null || printf '%s' "$_base")" ;;
  esac
  while [ "${#_base}" -gt 1 ]; do
    case "$_base" in */) _base="${_base%/}" ;; *\\) _base="${_base%\\}" ;; *) break ;; esac
  done
  case "$_base" in
    /*) ;;
    [A-Za-z]:/*|[A-Za-z]:\\*) case "${OSTYPE:-}" in msys*|cygwin*|win32*) ;; *) echo "ERROR: CLAUDE_CONFIG_DIR/HOME must be an absolute path" >&2; return 1 ;; esac ;;
    *) echo "ERROR: CLAUDE_CONFIG_DIR/HOME must be an absolute path" >&2; return 1 ;;
  esac
  if [ -z "${CLAUDE_CONFIG_DIR:-}" ]; then
    [ "$_base" = "/" ] && _base="/.claude" || _base="$_base/.claude"
  fi
  [ "$_base" = "/" ] && INSTALL_DIR="/skills/gstack" || INSTALL_DIR="$_base/skills/gstack"
}
resolve_install_dir
mkdir -p -- "$(dirname -- "$INSTALL_DIR")"
git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git -- "$INSTALL_DIR"
( cd -- "$INSTALL_DIR" && ./setup )
```

If `CHECKOUT=present`, do not delete or reset the existing directory. Run `./setup` inside `$INSTALL_DIR`:

```bash
set -e
unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA
resolve_install_dir() {
  local _raw _base
  if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
    _raw="$CLAUDE_CONFIG_DIR"
  else
    _raw="${HOME:-}"
    if [ -z "$_raw" ] && [ -n "${USERPROFILE:-}" ]; then
      case "${OSTYPE:-}" in msys*|cygwin*|win32*) _raw="$USERPROFILE" ;; esac
    fi
  fi
  [ -n "$_raw" ] || { echo "ERROR: neither CLAUDE_CONFIG_DIR nor HOME is set" >&2; return 1; }
  local _check="${_raw}x"
  if [ "$(printf '%s' "$_check" | LC_ALL=C tr -d '\000-\037\177')" != "$_check" ]; then
    echo "ERROR: CLAUDE_CONFIG_DIR/HOME contains unsafe control characters" >&2; return 1
  fi
  _base="$_raw"
  case "${OSTYPE:-}" in
    msys*|cygwin*|win32*) command -v cygpath >/dev/null 2>&1 && _base="$(cygpath -u "$_base" 2>/dev/null || printf '%s' "$_base")" ;;
  esac
  while [ "${#_base}" -gt 1 ]; do
    case "$_base" in */) _base="${_base%/}" ;; *\\) _base="${_base%\\}" ;; *) break ;; esac
  done
  case "$_base" in
    /*) ;;
    [A-Za-z]:/*|[A-Za-z]:\\*) case "${OSTYPE:-}" in msys*|cygwin*|win32*) ;; *) echo "ERROR: CLAUDE_CONFIG_DIR/HOME must be an absolute path" >&2; return 1 ;; esac ;;
    *) echo "ERROR: CLAUDE_CONFIG_DIR/HOME must be an absolute path" >&2; return 1 ;;
  esac
  if [ -z "${CLAUDE_CONFIG_DIR:-}" ]; then
    [ "$_base" = "/" ] && _base="/.claude" || _base="$_base/.claude"
  fi
  [ "$_base" = "/" ] && INSTALL_DIR="/skills/gstack" || INSTALL_DIR="$_base/skills/gstack"
}
resolve_install_dir
( cd -- "$INSTALL_DIR" && ./setup )
```

If `CHECKOUT=incomplete` (an entry or broken symlink exists at `$INSTALL_DIR` without `./setup`), inspect it with `ls -ld -- "$INSTALL_DIR"` (resolving `INSTALL_DIR` the same way), tell the user what you found, and ask for explicit confirmation before moving or removing it and cloning fresh. Do not delete or overwrite it without confirmation.

## Step 3: Verify the installation and active state root

Confirm that `gstack-paths` resolves the user's normal state root (not `CLAUDE_PLUGIN_DATA`) and that `gstack-doctor` passes:

```bash
set -e
unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA
resolve_install_dir() {
  local _raw _base
  if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
    _raw="$CLAUDE_CONFIG_DIR"
  else
    _raw="${HOME:-}"
    if [ -z "$_raw" ] && [ -n "${USERPROFILE:-}" ]; then
      case "${OSTYPE:-}" in msys*|cygwin*|win32*) _raw="$USERPROFILE" ;; esac
    fi
  fi
  [ -n "$_raw" ] || { echo "ERROR: neither CLAUDE_CONFIG_DIR nor HOME is set" >&2; return 1; }
  local _check="${_raw}x"
  if [ "$(printf '%s' "$_check" | LC_ALL=C tr -d '\000-\037\177')" != "$_check" ]; then
    echo "ERROR: CLAUDE_CONFIG_DIR/HOME contains unsafe control characters" >&2; return 1
  fi
  _base="$_raw"
  case "${OSTYPE:-}" in
    msys*|cygwin*|win32*) command -v cygpath >/dev/null 2>&1 && _base="$(cygpath -u "$_base" 2>/dev/null || printf '%s' "$_base")" ;;
  esac
  while [ "${#_base}" -gt 1 ]; do
    case "$_base" in */) _base="${_base%/}" ;; *\\) _base="${_base%\\}" ;; *) break ;; esac
  done
  case "$_base" in
    /*) ;;
    [A-Za-z]:/*|[A-Za-z]:\\*) case "${OSTYPE:-}" in msys*|cygwin*|win32*) ;; *) echo "ERROR: CLAUDE_CONFIG_DIR/HOME must be an absolute path" >&2; return 1 ;; esac ;;
    *) echo "ERROR: CLAUDE_CONFIG_DIR/HOME must be an absolute path" >&2; return 1 ;;
  esac
  if [ -z "${CLAUDE_CONFIG_DIR:-}" ]; then
    [ "$_base" = "/" ] && _base="/.claude" || _base="$_base/.claude"
  fi
  [ "$_base" = "/" ] && INSTALL_DIR="/skills/gstack" || INSTALL_DIR="$_base/skills/gstack"
}
resolve_install_dir
"$INSTALL_DIR/bin/gstack-paths" --explain
"$INSTALL_DIR/bin/gstack-doctor"
```

## Step 4: Next steps for the user

1. Tell the user that gstack is installed with the default core skills (`/office-hours`, `/autoplan`, `/plan-ceo-review`, `/plan-eng-review`, `/review`, `/gstack-ship`, `/land-and-deploy`, `/captain`, `/benchmark`, `/ci-audit`, `/careful`, `/freeze`, `/unfreeze`) plus `/gstack-upgrade`, and show the active state root printed by `gstack-paths --explain`. Mention that specialized packs (`design`, `ios`, `browser`, `release`, `ops`, `dev-tools`, `gbrain`, or `full`) can be enabled anytime by reusing Step 2's shell prelude (unsetting `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA` and calling `resolve_install_dir` so `CLAUDE_CONFIG_DIR`, `HOME`, and Windows `USERPROFILE` resolve safely — never run bare `./setup` in an application repository): run `( cd -- "${INSTALL_DIR:?run resolve_install_dir first}" && ./setup --add-include <skill> )` to add a single skill without replacing saved packs, or `( cd -- "${INSTALL_DIR:?run resolve_install_dir first}" && ./setup --pack <name> )` to set the active pack list.
2. Let them know they can restart Claude Code if the newly linked skills do not appear in the slash-command menu yet.
3. Only if the user also installs `/browse` using that same Step 2 `resolve_install_dir` prelude (`( cd -- "${INSTALL_DIR:?run resolve_install_dir first}" && ./setup --add-include browse )` or `( cd -- "${INSTALL_DIR:?run resolve_install_dir first}" && ./setup --pack browser )`), ask whether they want to add gstack's two-line browsing rule to the current repository's `CLAUDE.md`:

```markdown
## gstack
Use /browse from gstack for all web browsing. Never use mcp__claude-in-chrome__* tools.
```

Do not edit `CLAUDE.md` unless the user confirms, and skip this browsing rule on a default core install where `/browse` is not installed.
