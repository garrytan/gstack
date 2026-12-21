#!/usr/bin/env bash
set -euo pipefail

_here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$_here/../../careful/bin/hook-extract.sh"
if ! command -v gstack_hook_state_root >/dev/null 2>&1; then
  echo "FREEZE_ERROR: cannot resolve the gstack state root: $_here/../../bin/gstack-state-root.sh is missing. No boundary changed. Fix: reinstall with ./setup or /gstack-upgrade (docs/state-root.md)." >&2
  exit 1
fi
STATE_DIR="$(gstack_hook_state_root; printf x)"; STATE_DIR="${STATE_DIR%x}"
mkdir -p "$STATE_DIR"
STATE_DIR="$(cd "$STATE_DIR" && pwd -P && printf x)"; STATE_DIR="${STATE_DIR%$'\nx'}"
session_id="${GSTACK_FREEZE_SESSION_ID:-}"
args=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --session)
      if [ "$#" -lt 2 ]; then
        echo 'FREEZE_ERROR: --session requires a session id.' >&2
        exit 2
      fi
      session_id="$2"
      shift 2
      ;;
    --session=*)
      session_id="${1#--session=}"
      shift
      ;;
    *)
      args+=("$1")
      shift
      ;;
  esac
done
if [ -n "$session_id" ]; then
  case "$session_id" in
    .|..|*[!A-Za-z0-9._-]*)
      echo 'FREEZE_ERROR: invalid session id (allowed: [A-Za-z0-9._-], max 128 chars).' >&2
      exit 2
      ;;
  esac
  if [ "${#session_id}" -gt 128 ]; then
    echo 'FREEZE_ERROR: invalid session id (allowed: [A-Za-z0-9._-], max 128 chars).' >&2
    exit 2
  fi
  mkdir -p "$STATE_DIR/freeze-sessions"
  state="$STATE_DIR/freeze-sessions/$session_id.txt"
else
  state="$STATE_DIR/freeze-dir.txt"
fi
mutex="$STATE_DIR/.freeze-mutation.lock"
action="${args[0]:-}"
arg2="${args[1]:-}"
case "$action" in acquire|set|release|clear) ;; *) echo 'Usage: freeze-state.sh [--session ID] acquire|set DIRECTORY | release OWNER | clear' >&2; exit 2 ;; esac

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

if [ "$action" = acquire ] && { [ -e "$state" ] || [ -L "$state" ]; }; then
  echo 'FREEZE_PRESERVED: an existing boundary belongs to the user or another run. Do not release it; use /freeze to re-establish an ambiguous legacy boundary with the user.'
  exit 0
fi
if [ -L "$state" ] || { [ -e "$state" ] && [ ! -f "$state" ]; }; then
  echo 'FREEZE_PRESERVED: unexpected state type; inspect it with the user before recovery.' >&2
  exit 1
fi
case "$action" in
  acquire|set)
    boundary="$(cd -- "${arg2:?Directory required}" && pwd -P && printf x)"; boundary="${boundary%$'\nx'}"
    case "$boundary" in *$'\n'*|*$'\r'*) echo 'FREEZE_ERROR: boundary must fit on one line.' >&2; exit 2 ;; esac
    owner="$(od -An -N16 -tx1 /dev/urandom | tr -d '[:space:]')"
    [ "${#owner}" -eq 32 ] || exit 1
    temp="$(mktemp "$STATE_DIR/.freeze-write.XXXXXX")"
    if [ -n "$session_id" ]; then
      printf '%s\ngstack-freeze-v1:%s\ngstack-freeze-session-v1:%s\n' "$boundary" "$owner" "$session_id" > "$temp"
    else
      printf '%s\ngstack-freeze-v1:%s\n' "$boundary" "$owner" > "$temp"
    fi
    mv -f -- "$temp" "$state"
    temp=""
    printf 'FREEZE_OWNER=%s\nFREEZE_DIR=%s\n' "$owner" "$boundary"
    [ -z "$session_id" ] || printf 'FREEZE_SESSION=%s\n' "$session_id"
    ;;
  release)
    owner="${arg2:?Owner required}"
    case "$owner" in ''|*[!a-f0-9]*) echo 'FREEZE_ERROR: invalid owner token.' >&2; exit 2 ;; esac
    [ "${#owner}" -eq 32 ] || exit 2
    if [ -f "$state" ] && [ "$(sed -n '2p' "$state")" = "gstack-freeze-v1:$owner" ]; then
      rm -- "$state"
      echo 'FREEZE_RELEASED: investigation-owned boundary removed.'
    else
      echo 'FREEZE_PRESERVED: no matching owner; existing or replacement state was left untouched.'
    fi
    ;;
  clear)
    rm -f -- "$state"
    echo 'FREEZE_CLEARED: user-requested edit boundary removal completed.'
    ;;
esac
