#!/usr/bin/env bash
# SessionStart check for the gstack Claude Code installer plugin.
# Detects when ./setup has not been run yet and prints the one-step fix.
# Clears CLAUDE_PLUGIN_ROOT and CLAUDE_PLUGIN_DATA before calling gstack so
# plugin sessions always use the user's normal state root instead of splitting
# state into CLAUDE_PLUGIN_DATA.
set -u

unset CLAUDE_PLUGIN_ROOT CLAUDE_PLUGIN_DATA

MODE="hook"
if [ "${1:-}" = "--status" ]; then
  MODE="status"
fi

USER_HOME="${HOME:-}"
if [ -z "$USER_HOME" ]; then
  case "${OSTYPE:-}" in
    msys*|cygwin*|win32*) USER_HOME="${USERPROFILE:-}" ;;
  esac
fi

PROJECT_DIR="${CLAUDE_PROJECT_DIR:-$PWD}"

has_browse_binary() {
  [ -x "$1/browse/dist/browse" ] || [ -f "$1/browse/dist/browse.exe" ]
}

resolve_state_root() {
  _dir="$1"
  [ -f "$_dir/bin/gstack-paths" ] || return 1
  if [ -x "$_dir/bin/gstack-paths" ]; then
    (
      GSTACK_STATE_ROOT=$("$_dir/bin/gstack-paths" --get GSTACK_STATE_ROOT 2>/dev/null); : "${GSTACK_STATE_ROOT:?gstack-paths failed; reinstall with ./setup or /gstack-upgrade}"
      printf '%s' "$GSTACK_STATE_ROOT"
    ) 2>/dev/null
  else
    (
      GSTACK_STATE_ROOT=$(bash "$_dir/bin/gstack-paths" --get GSTACK_STATE_ROOT 2>/dev/null); : "${GSTACK_STATE_ROOT:?gstack-paths failed; reinstall with ./setup or /gstack-upgrade}"
      printf '%s' "$GSTACK_STATE_ROOT"
    ) 2>/dev/null
  fi
}

check_candidate() {
  _cand="$1"
  [ -d "$_cand" ] || return 1
  if has_browse_binary "$_cand" && [ -f "$_cand/bin/gstack-skill-start" ]; then
    _sr="$(resolve_state_root "$_cand" || true)"
    if [ -n "$_sr" ]; then
      READY_DIR="$_cand"
      READY_STATE_ROOT="$_sr"
      return 0
    fi
  fi
  if [ -z "$PARTIAL_DIR" ] && { [ -f "$_cand/setup" ] || [ -f "$_cand/bin/gstack-paths" ]; }; then
    PARTIAL_DIR="$_cand"
    PARTIAL_STATE_ROOT="$(resolve_state_root "$_cand" || true)"
  fi
  return 1
}

READY_DIR=""
READY_STATE_ROOT=""
PARTIAL_DIR=""
PARTIAL_STATE_ROOT=""

if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
  check_candidate "$CLAUDE_CONFIG_DIR/skills/gstack" || true
fi
if [ -z "$READY_DIR" ] && [ -n "$USER_HOME" ]; then
  check_candidate "$USER_HOME/.claude/skills/gstack" || true
fi
if [ -z "$READY_DIR" ] && [ -n "$PROJECT_DIR" ]; then
  check_candidate "$PROJECT_DIR/.claude/skills/gstack" || true
fi

if [ -n "$READY_DIR" ]; then
  if [ "$MODE" = "status" ]; then
    printf 'status=ready\ninstall_dir=%s\nstate_root=%s\n' "$READY_DIR" "$READY_STATE_ROOT"
  fi
  exit 0
fi

if [ -n "$PARTIAL_DIR" ]; then
  if [ "$MODE" = "status" ]; then
    printf 'status=needs-setup\ninstall_dir=%s\nstate_root=%s\n' "$PARTIAL_DIR" "$PARTIAL_STATE_ROOT"
    exit 0
  fi
  printf 'gstack is checked out at %s, but ./setup has not built its compiled tools yet. Run /gstack:gstack-setup (or run: cd "%s" && ./setup).\n' "$PARTIAL_DIR" "$PARTIAL_DIR"
  exit 0
fi

if [ "$MODE" = "status" ]; then
  printf 'status=not-installed\ninstall_dir=\nstate_root=\n'
  exit 0
fi

printf '%s\n' 'gstack plugin is active, but gstack is not installed yet. Run /gstack:gstack-setup (or run: git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack && cd ~/.claude/skills/gstack && ./setup).'
exit 0
