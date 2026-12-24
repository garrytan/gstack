#!/usr/bin/env bash
# freeze-state.sh — the one writer of /freeze boundaries (/freeze, /guard and
# /unfreeze call it; check-freeze.sh and codex-freeze-hook.ts read them).
#
#   $STATE/freeze-sessions/<session id>.txt   binds that session only (#5636)
#   $STATE/freeze-dir.txt                     binds every session that has none
#                                             of its own
#
# The session id comes from the tool that runs this script: Claude Code sets
# CLAUDE_CODE_SESSION_ID (2.1.132 and later) and Codex sets CODEX_SESSION_ID,
# each the same value its hooks receive as session_id. With no id, or with
# signs of both tools (one started inside the other, where the outer one's
# variables are inherited), nothing says which session this is, so the shared
# file is used.
set -euo pipefail

_here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$_here/../../careful/bin/hook-extract.sh"
if ! command -v gstack_hook_state_root >/dev/null 2>&1 || ! command -v gstack_hook_session_id_ok >/dev/null 2>&1; then
  echo "FREEZE_ERROR: cannot resolve the gstack state root: $_here/../../bin/gstack-state-root.sh is missing or out of date. No boundary changed. Fix: reinstall with ./setup or /gstack-upgrade (docs/state-root.md)." >&2
  exit 1
fi
STATE_DIR="$(gstack_hook_state_root; printf x)"; STATE_DIR="${STATE_DIR%x}"
mkdir -p "$STATE_DIR"
STATE_DIR="$(cd "$STATE_DIR" && pwd -P && printf x)"; STATE_DIR="${STATE_DIR%$'\nx'}"
action="${1:-}"
case "$action" in acquire|set|release|clear) ;; *) echo 'Usage: freeze-state.sh acquire|set DIRECTORY | release OWNER | clear' >&2; exit 2 ;; esac

session=""
if [ -z "${CODEX_THREAD_ID:-}${CODEX_SESSION_ID:-}" ]; then
  session="${CLAUDE_CODE_SESSION_ID:-}"
elif [ -z "${CLAUDECODE:-}${CLAUDE_CODE_SESSION_ID:-}" ]; then
  session="${CODEX_SESSION_ID:-}"
fi
gstack_hook_session_id_ok "$session" || session=""
shared="$STATE_DIR/freeze-dir.txt"
sessions="$STATE_DIR/freeze-sessions"
state="$shared"
[ -z "$session" ] || state="$sessions/$session.txt"
mutex="$STATE_DIR/.freeze-mutation.lock"
exists() { [ -e "$1" ] || [ -L "$1" ]; }

. "$_here/../../bin/gstack-lock.sh" 2>/dev/null || { echo "FREEZE_ERROR: $_here/../../bin/gstack-lock.sh is missing. No boundary changed. Fix: reinstall with ./setup or /gstack-upgrade." >&2; exit 1; }
if ! gstack_lock_take "$mutex" pid "$$"; then
  echo 'FREEZE_BUSY: another writer or an interrupted mutation owns the state lock. Retry after it finishes; if abandoned, inspect it with the user before recovery. No boundary changed.' >&2
  exit 1
fi
temp=""
finish() {
  local rc=$?
  [ -z "$temp" ] || rm -f -- "$temp"
  rm -rf -- "$mutex"
  exit "$rc"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [ "$action" = acquire ] && { exists "$state" || exists "$shared"; }; then
  echo 'FREEZE_PRESERVED: an existing boundary belongs to the user or another run. Do not release it; use /freeze to re-establish an ambiguous legacy boundary with the user.'
  exit 0
fi
# /unfreeze removes the boundary that binds this session: its own, else the shared one.
if [ "$action" = clear ] && ! exists "$state"; then state="$shared"; fi
if [ "$action" != release ] && exists "$state" && { [ -L "$state" ] || [ ! -f "$state" ]; }; then
  echo 'FREEZE_PRESERVED: unexpected state type; inspect it with the user before recovery.' >&2
  exit 1
fi
case "$action" in
  acquire|set)
    boundary="$(cd -- "${2:?Directory required}" && pwd -P && printf x)"; boundary="${boundary%$'\nx'}"
    case "$boundary" in *$'\n'*|*$'\r'*) echo 'FREEZE_ERROR: boundary must fit on one line.' >&2; exit 2 ;; esac
    owner="$(od -An -N16 -tx1 /dev/urandom | tr -d '[:space:]')"
    [ "${#owner}" -eq 32 ] || exit 1
    [ -z "$session" ] || mkdir -p "$sessions"
    temp="$(mktemp "$STATE_DIR/.freeze-write.XXXXXX")"
    printf '%s\ngstack-freeze-v1:%s\n' "$boundary" "$owner" > "$temp"
    mv -f -- "$temp" "$state"
    temp=""
    printf 'FREEZE_OWNER=%s\nFREEZE_DIR=%s\n' "$owner" "$boundary"
    if [ -n "$session" ]; then
      echo 'FREEZE_SCOPE=session (only this session is restricted)'
      if exists "$shared"; then echo "FREEZE_NOTE: a boundary shared by all sessions still restricts your other sessions: $(sed -n '1p' "$shared" 2>/dev/null || true)"; fi
    else
      echo 'FREEZE_SCOPE=shared (no single session id was available: every session without its own boundary is restricted)'
    fi
    ;;
  release)
    owner="${2:?Owner required}"
    case "$owner" in ''|*[!a-f0-9]*) echo 'FREEZE_ERROR: invalid owner token.' >&2; exit 2 ;; esac
    [ "${#owner}" -eq 32 ] || exit 2
    released=0
    for state in "$shared" "$sessions"/*.txt; do
      [ -f "$state" ] && [ ! -L "$state" ] || continue
      [ "$(sed -n '2p' "$state")" = "gstack-freeze-v1:$owner" ] || continue
      rm -- "$state"
      released=1
    done
    if [ "$released" -eq 1 ]; then
      echo 'FREEZE_RELEASED: investigation-owned boundary removed.'
    else
      echo 'FREEZE_PRESERVED: no matching owner; existing or replacement state was left untouched.'
    fi
    ;;
  clear)
    if ! exists "$state"; then
      echo 'FREEZE_CLEARED: no edit boundary was set for this session.'
    elif [ "$state" = "$shared" ]; then
      rm -f -- "$state"
      echo 'FREEZE_CLEARED: the edit boundary shared by all sessions was removed.'
    else
      rm -f -- "$state"
      echo "FREEZE_CLEARED: this session's edit boundary was removed."
      if exists "$shared"; then
        echo "FREEZE_NOTE: a boundary shared by all sessions now applies here: $(sed -n '1p' "$shared" 2>/dev/null || true). Run /unfreeze again to remove it."
      fi
    fi
    others=0
    for state in "$sessions"/*.txt; do if exists "$state"; then others=$((others + 1)); fi; done
    if [ "$others" -gt 0 ]; then
      if [ -n "$session" ]; then
        echo "FREEZE_NOTE: $others other session(s) keep their own boundary, in $sessions."
      else
        echo "FREEZE_NOTE: no single session id was available, so $others boundary file(s) that belong to one session each were left in $sessions."
      fi
    fi
    ;;
esac
