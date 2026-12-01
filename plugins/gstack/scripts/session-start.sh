#!/usr/bin/env bash
# SessionStart check for the gstack Claude Code installer plugin.
# Detects when ./setup has not been run yet in the user's Claude skills
# directory and prints the one-step fix. Never scans or executes files from
# untrusted project repositories. Clears CLAUDE_PLUGIN_ROOT and
# CLAUDE_PLUGIN_DATA before calling gstack so plugin sessions always use the
# user's normal state root instead of splitting state into CLAUDE_PLUGIN_DATA.
set -u

unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA

MODE="hook"
if [ "${1:-}" = "--status" ]; then
  MODE="status"
fi

strip_trailing_slashes() {
  local _p="$1"
  while [ "${#_p}" -gt 1 ] && [ "${_p%/}" != "$_p" ]; do
    _p="${_p%/}"
  done
  printf '%s' "$_p"
}

has_unsafe_chars() {
  local _raw="${1}x"
  local _clean
  _clean="$(printf '%s' "$_raw" | LC_ALL=C tr -d '\000-\037\177')"
  [ "$_clean" != "$_raw" ]
}

sanitize_line() {
  printf '%s' "$1" | LC_ALL=C tr '\000-\037\177' ' '
}

shell_quote() {
  local _s="$1"
  local _out=""
  local _sq="'"
  while :; do
    case "$_s" in
      *"$_sq"*)
        _out="${_out}${_s%%"$_sq"*}'\\''"
        _s="${_s#*"$_sq"}"
        ;;
      *)
        _out="${_out}${_s}"
        break
        ;;
    esac
  done
  printf "'%s'" "$_out"
}

USER_HOME="${HOME:-}"
if [ -z "$USER_HOME" ] && [ -n "${USERPROFILE:-}" ]; then
  case "${OSTYPE:-}" in
    msys*|cygwin*|win32*)
      if command -v cygpath >/dev/null 2>&1; then
        USER_HOME="$(cygpath -u "$USERPROFILE" 2>/dev/null || printf '%s' "$USERPROFILE")"
      else
        USER_HOME="$USERPROFILE"
      fi
      ;;
  esac
fi

TARGET_BASE=""
if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
  TARGET_BASE="$(strip_trailing_slashes "$CLAUDE_CONFIG_DIR")"
elif [ -n "$USER_HOME" ]; then
  _uh="$(strip_trailing_slashes "$USER_HOME")"
  if [ "$_uh" = "/" ]; then
    TARGET_BASE="/.claude"
  else
    TARGET_BASE="$_uh/.claude"
  fi
fi

INSTALL_DIR=""
if [ -n "$TARGET_BASE" ]; then
  if [ "$TARGET_BASE" = "/" ]; then
    INSTALL_DIR="/skills/gstack"
  else
    INSTALL_DIR="$TARGET_BASE/skills/gstack"
  fi
fi

has_browse_binary() {
  local _dir="$1"
  case "${OSTYPE:-}" in
    msys*|cygwin*|win32*)
      [ -f "$_dir/browse/dist/browse.exe" ] || [ -x "$_dir/browse/dist/browse" ]
      ;;
    *)
      [ -x "$_dir/browse/dist/browse" ]
      ;;
  esac
}

has_linked_claude_skills() {
  local _cand="$1"
  local _skills_dir _entry _target
  _skills_dir="$(dirname "$_cand")"
  for _entry in "$_skills_dir"/*; do
    [ -e "$_entry" ] || [ -L "$_entry" ] || continue
    [ "$_entry" = "$_cand" ] && continue
    [ -f "$_entry/SKILL.md" ] || continue
    if [ -f "$_entry/.gstack-owned" ]; then
      return 0
    fi
    if [ -L "$_entry/SKILL.md" ]; then
      _target="$(readlink "$_entry/SKILL.md" 2>/dev/null || true)"
      case "$_target" in
        "$_cand/"*|*/gstack/*/SKILL.md|*/render/claude/*/SKILL.md) return 0 ;;
      esac
    elif [ -L "$_entry" ]; then
      _target="$(readlink "$_entry" 2>/dev/null || true)"
      case "$_target" in
        "$_cand/"*|*/gstack/*|gstack/*) return 0 ;;
      esac
    fi
  done
  return 1
}

resolve_state_root() {
  local _dir="$1"
  local _paths_bin="$_dir/bin/gstack-paths"
  [ -x "$_paths_bin" ] || return 1
  local _out
  _out="$(
    GSTACK_STATE_ROOT=$("$_paths_bin" --get GSTACK_STATE_ROOT 2>/dev/null); : "${GSTACK_STATE_ROOT:?gstack-paths failed; reinstall with ./setup or /gstack-upgrade}"
    printf '%s' "$GSTACK_STATE_ROOT"
  )" 2>/dev/null || return 1
  _out="$(printf '%s' "$_out" | tr -d '\r')"
  [ -n "$_out" ] || return 1
  if has_unsafe_chars "$_out"; then
    return 1
  fi
  printf '%s' "$_out"
}

if [ -z "$INSTALL_DIR" ]; then
  if [ "$MODE" = "status" ]; then
    printf 'status=not-installed\ninstall_dir=\nstate_root=\n'
    exit 0
  fi
  printf '%s\n' 'gstack plugin is active, but gstack is not installed yet. Run /gstack:gstack-setup to install gstack and build its compiled tools.'
  exit 0
fi

SAFE_INSTALL_DIR="$(sanitize_line "$INSTALL_DIR")"
UNSAFE_INSTALL_DIR=0
if has_unsafe_chars "$INSTALL_DIR"; then
  UNSAFE_INSTALL_DIR=1
fi

if [ "$UNSAFE_INSTALL_DIR" -eq 0 ] && [ -d "$INSTALL_DIR" ] \
  && has_browse_binary "$INSTALL_DIR" \
  && [ -f "$INSTALL_DIR/bin/gstack-skill-start" ] \
  && has_linked_claude_skills "$INSTALL_DIR"; then
  READY_STATE_ROOT="$(resolve_state_root "$INSTALL_DIR" || true)"
  if [ -n "$READY_STATE_ROOT" ]; then
    if [ "$MODE" = "status" ]; then
      printf 'status=ready\ninstall_dir=%s\nstate_root=%s\n' "$SAFE_INSTALL_DIR" "$(sanitize_line "$READY_STATE_ROOT")"
    fi
    exit 0
  fi
fi

if [ "$UNSAFE_INSTALL_DIR" -eq 0 ] && [ -f "$INSTALL_DIR/setup" ]; then
  if [ "$MODE" = "status" ]; then
    PARTIAL_STATE_ROOT="$(resolve_state_root "$INSTALL_DIR" || true)"
    printf 'status=needs-setup\ninstall_dir=%s\nstate_root=%s\n' "$SAFE_INSTALL_DIR" "$(sanitize_line "$PARTIAL_STATE_ROOT")"
    exit 0
  fi
  QUOTED_DIR="$(shell_quote "$INSTALL_DIR")"
  printf 'gstack is checked out at %s, but ./setup has not finished building and linking its Claude skills yet. Run /gstack:gstack-setup (or run: cd %s && ./setup).\n' "$SAFE_INSTALL_DIR" "$QUOTED_DIR"
  exit 0
fi

if [ "$UNSAFE_INSTALL_DIR" -eq 0 ] && [ -e "$INSTALL_DIR" ]; then
  if [ "$MODE" = "status" ]; then
    printf 'status=needs-setup\ninstall_dir=%s\nstate_root=\n' "$SAFE_INSTALL_DIR"
    exit 0
  fi
  printf 'An incomplete directory exists at %s without ./setup. Run /gstack:gstack-setup to inspect it and finish installing gstack.\n' "$SAFE_INSTALL_DIR"
  exit 0
fi

if [ "$MODE" = "status" ]; then
  printf 'status=not-installed\ninstall_dir=%s\nstate_root=\n' "$SAFE_INSTALL_DIR"
  exit 0
fi

if [ "$UNSAFE_INSTALL_DIR" -eq 1 ]; then
  printf '%s\n' 'gstack plugin is active, but gstack is not installed yet. Run /gstack:gstack-setup to install gstack and build its compiled tools.'
  exit 0
fi

QUOTED_DIR="$(shell_quote "$INSTALL_DIR")"
QUOTED_PARENT="$(shell_quote "$(dirname "$INSTALL_DIR")")"
printf 'gstack plugin is active, but gstack is not installed yet. Run /gstack:gstack-setup (or run: mkdir -p %s && git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git %s && cd %s && ./setup).\n' "$QUOTED_PARENT" "$QUOTED_DIR" "$QUOTED_DIR"
exit 0
