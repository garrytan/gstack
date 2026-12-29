#!/usr/bin/env bash
# careful-session.sh on — make the every-session destructive-command check run
# every check in this session, not only the ones for wipes. /careful and
# /guard call it: their own hooks don't run in Codex or in a Claude Code
# subagent.
#
#   $STATE/careful-sessions/<session id>   an empty file; the every-session
#                                          hook reads it (carefulSessionActive)
#
# Claude Code sets CLAUDE_CODE_SESSION_ID (2.1.132 and later) and Codex
# CODEX_SESSION_ID, the session_id its hooks receive. With both set, one tool
# runs inside the other and both ids are marked: more checks do no harm. That
# hook also writes the file when it sees this command, since Codex's sandbox
# can keep this script from writing it.
set -uo pipefail

[ "${1:-}" = on ] || { echo 'Usage: careful-session.sh on' >&2; exit 2; }
_here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$_here/hook-extract.sh"
marked=0
if command -v gstack_hook_state_root >/dev/null 2>&1 && command -v gstack_hook_session_id_ok >/dev/null 2>&1; then
  dir="$(gstack_hook_state_root; printf x)"; dir="${dir%x}/careful-sessions"
  for id in "${CLAUDE_CODE_SESSION_ID:-}" "${CODEX_SESSION_ID:-}" "${CODEX_THREAD_ID:-}"; do
    gstack_hook_session_id_ok "$id" || continue
    [ -f "$dir/$id" ] || { mkdir -p "$dir" && : > "$dir/$id"; } 2>/dev/null || continue
    marked=1
  done
fi
if [ "$marked" -eq 1 ]; then
  echo 'CAREFUL_SESSION=on (every destructive-command check now runs in this session, unless destructive_guard is off)'
else
  echo 'CAREFUL_SESSION=unknown (this session could not be marked: where the skill'\''s own hooks do not run, only wipes are refused. For every check in every session: gstack-config set destructive_guard on)'
fi
