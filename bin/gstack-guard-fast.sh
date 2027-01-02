# shellcheck shell=bash
# gstack-guard-fast.sh — what the destructive-command hooks do before they start
# Bun. Sourced, never executed, by hosts/claude/hooks/destructive-guard-hook and
# hosts/codex/hooks/codex-destructive-guard-hook. Bash 3.2.
#
# Nothing at wipes, the default, needs Bun, and starting it is most of what the
# check costs. This reads the payload with awk and runs
# careful/bin/check-careful.sh, which gives the answer either way.
#
# It answers only what it is sure of, a pass or a refusal. Everything else goes
# on to Bun with stdin as it was: every check on (the setting, or /careful or
# /guard in this session), a rule from the person's own careful-patterns.txt, a
# payload hook-fields.awk leaves alone, one over 100 KB, and Windows.

# gstack_guard_fast CHECKOUT HOST — sets _gstack_guard_out to check-careful.sh's
# answer and returns 0, or returns 1 with the hook's stdin still to be read.
gstack_guard_fast() {
  local _gq_check="$1/careful/bin/check-careful.sh" _gq_awk="$1/careful/bin/hook-fields.awk" _gq_in _gq_id
  _gstack_guard_out=""
  case "${OSTYPE:-}" in msys*|cygwin*|win32*) return 1 ;; esac
  [ -x "$_gq_check" ] && [ -f "$_gq_awk" ] && [ -r "$_gq_awk" ] || return 1
  command -v gstack_config_select >/dev/null 2>&1 || . "$1/bin/gstack-state-root.sh" 2>/dev/null
  command -v gstack_config_select >/dev/null 2>&1 || return 1
  # Any other value is Bun's to read: it trims more kinds of space than Bash.
  gstack_config_select destructive_guard 2>/dev/null
  case "${GSTACK_DESTRUCTIVE_GUARD:-$_gstack_cfg_value}" in ""|wipes) ;; *) return 1 ;; esac
  # So is a file with a NUL in it, which Bash leaves out of the line it is in.
  if [ -f "$_gstack_sr_root/config.yaml" ] && IFS= read -r -d '' _gq_in < "$_gstack_sr_root/config.yaml"; then return 1; fi 2>/dev/null
  # Bun works out a/../b from the text, the shell from the folders.
  case "$_gstack_sr_root" in */..|*/../*) return 1 ;; /*) ;; *) return 1 ;; esac
  for _gq_id in "${CLAUDE_CODE_SESSION_ID:-}" "${CODEX_SESSION_ID:-}"; do
    ! _gstack_guard_every_check "$_gq_id" || return 1
  done
  # Bash would leave a NUL out, so tr turns it into another byte JSON doesn't
  # allow. Not read -t: in Bash 3.2 it loses what it has read so far.
  # When tr isn't there or doesn't start, stdin is as it was.
  _gq_in="$(LC_ALL=C tr '\000' '\001' 2>/dev/null)" && [ -n "$_gq_in" ] || return 1
  if _gstack_guard_fast_check "$2"; then return 0; fi
  _gstack_guard_out=""
  exec 0< <(printf '%s' "$_gq_in" 2>/dev/null)
  return 1
}

# /careful or /guard was started in session $1 (careful/bin/careful-session.sh).
_gstack_guard_every_check() {
  case "$1" in ""|*/*) return 1 ;; esac
  [ -e "$_gstack_sr_root/careful-sessions/$1" ]
}

_gstack_guard_short_enough() { local LC_ALL=C; [ "${#1}" -le 100000 ]; }

_gstack_guard_fast_check() {
  local _gq_frame _gq_id _gq_nl=$'\n'
  # The fields travel in one variable, and Linux gives one 128 KB.
  _gstack_guard_short_enough "$_gq_in" || return 1
  _gq_frame="$(printf '%s' "$_gq_in" | LC_ALL=C awk -f "$_gq_awk" 2>/dev/null)" || return 1
  _gq_id="${_gq_frame%%"$_gq_nl"*}"
  _gq_frame="${_gq_frame#*"$_gq_nl"}"
  # Not a whole frame: a reader that is cut off, as in a half-finished upgrade.
  case "$_gq_frame" in "gstack-hook-fields-v1 command$_gq_nl"*.) ;; *) return 1 ;; esac
  # /careful's own command marks its session, which the Bun hook does for it.
  case "$_gq_frame" in *careful-session*) return 1 ;; esac
  ! _gstack_guard_every_check "$_gq_id" || return 1
  [ "$1" != codex ] || local -x GSTACK_HOOK_HOST=codex
  _gstack_guard_out="$(printf '%s' "$_gq_in" 2>/dev/null | GSTACK_HOOK_FIELDS_V1="$_gq_frame" "$_gq_check" --hook-fields-v1 --wipes-only 2>/dev/null)" || return 1
  case "$_gstack_guard_out" in
    *"$_gq_nl"*) return 1 ;;
    '{}') return 0 ;;
    '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"['*'"}}') return 0 ;;
  esac
  return 1
}
