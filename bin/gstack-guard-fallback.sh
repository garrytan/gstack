# shellcheck shell=bash
# gstack-guard-fallback.sh — what the destructive-command hooks do when `bun`
# on PATH is missing or does not start. Sourced, never executed, by
# hosts/claude/hooks/destructive-guard-hook and
# hosts/codex/hooks/codex-destructive-guard-hook, only after plain `bun`
# failed, so a normal command never pays for it. Bash 3.2.
#
# Order (docs/skill-routing-and-contracts.md#destructive-command-check):
#   1. gstack_guard_find_bun: another Bun that starts.
#   2. gstack_guard_shell_check: careful/bin/check-careful.sh without Bun.
#   3. Neither: the command runs with destructive_guard at wipes, its default.
#      With every check on, the hook blocks and says how to fix it.
# With every check on, an interactive session skips step 2 and asks.
#
# The host drops a hook after 10 seconds and then runs the command, so nothing
# here waits without a limit: the hook sets SECONDS to 0 when it starts, and
# every step ends by GSTACK_GUARD_DEADLINE. The hook's first run, with the Bun
# on PATH, is not covered by this.
GSTACK_GUARD_DEADLINE=8

# gstack_guard_timed LIMIT COMMAND [ARG...] — run COMMAND on this function's
# stdin for at most LIMIT seconds and until the deadline. Sets
# _gstack_guard_out to its stdout and returns 0 only when it exited 0 in time.
# One that did not is killed with everything it started, which is why it runs
# as its own process group (set -m); KILL, because a hung one may ignore TERM.
# Its stderr is dropped: left open, it would keep the host waiting for a
# command that hangs.
gstack_guard_timed() {
  local _gt_limit="$1" _gt_pid="" _gt_nl=$'\n'
  shift
  _gstack_guard_out=""
  [ "$((SECONDS + _gt_limit))" -le "$GSTACK_GUARD_DEADLINE" ] || _gt_limit=$((GSTACK_GUARD_DEADLINE - SECONDS))
  [ "$_gt_limit" -ge 1 ] || return 1
  exec 4<&0
  # shellcheck disable=SC2016
  exec 3< <(exec 2>/dev/null; set -m; "${BASH:-bash}" -c 'printf "pid=%s\n" "$$"; exec "$@"' bash "$@" <&4 4<&- & wait "$!" && printf '\n#done')
  exec 4<&-
  if IFS= read -r -t "$_gt_limit" _gt_pid <&3; then
    [ "$((SECONDS + _gt_limit))" -le "$GSTACK_GUARD_DEADLINE" ] || _gt_limit=$((GSTACK_GUARD_DEADLINE - SECONDS))
    [ "$_gt_limit" -lt 1 ] || IFS= read -r -d '' -t "$_gt_limit" _gstack_guard_out <&3
  fi
  exec 3<&-
  case "$_gstack_guard_out" in
    *"$_gt_nl#done") _gstack_guard_out="${_gstack_guard_out%"$_gt_nl#done"}"; _gstack_guard_out="${_gstack_guard_out%"$_gt_nl"}"; return 0 ;;
  esac
  _gstack_guard_out=""
  case "$_gt_pid" in pid=*[!0-9]*|pid=) ;; pid=*) kill -KILL "-${_gt_pid#pid=}" 2>/dev/null || kill -KILL "${_gt_pid#pid=}" 2>/dev/null ;; esac
  return 1
}

# gstack_guard_bun_starts FILE — FILE runs and prints a version.
gstack_guard_bun_starts() {
  gstack_guard_timed 2 "$1" --version </dev/null && [ -n "$_gstack_guard_out" ]
}

# gstack_guard_tools_work — the programs check-careful.sh runs all work. When
# one is missing or broken its pattern checks match nothing, which reads as
# "safe", so the command would not be checked, with or without Bun. find is left
# out: the script only looks for a project's own warning patterns with it.
gstack_guard_tools_work() {
  gstack_guard_timed 2 "${BASH:-bash}" -c 'printf "b\nA\nb\n" | cat | head -c 9 | tr b B | LC_ALL=C sort -u | grep -oE "[AB]" | awk "{ print \"x/\" \$0 }"; dirname x/y' </dev/null &&
    [ "$_gstack_guard_out" = $'x/A\nx/B\nx' ]
}

# gstack_guard_find_bun CHECKOUT — sets _gstack_guard_bun to a Bun that starts
# and is not below gstack's floor (gstack_bun_status): the one ./setup saved in
# CHECKOUT/.gstack-bun-path, then $BUN_INSTALL/bin, ~/.bun/bin and ~/.local/bin.
# A saved path can point into an image gstack was only built in, so every
# candidate has to run first. Only absolute paths count: a relative one would
# let the project the session is in choose the program. The Bun found goes first
# on PATH: the check script the hook starts may need it to read JSON, and a bun
# that does not start may be on PATH. Its folder is written out in full and left
# off when it holds a colon, since PATH would read an empty or cut-off entry as
# a folder of that project. Only regular files are opened: a pipe would wait for
# a writer, with no limit.
# From here on a plain force-push, and a command the script stops reading early,
# count as not checked (GSTACK_GUARD_RECOVERY in careful/bin/check-careful.sh).
gstack_guard_find_bun() {
  _gstack_guard_bun=""
  export GSTACK_GUARD_RECOVERY=1
  [ -f "$1/bin/gstack-bun-version.sh" ] || return 1
  # shellcheck source=bin/gstack-bun-version.sh
  . "$1/bin/gstack-bun-version.sh" 2>/dev/null || return 1
  local _gf_saved="" _gf_bun _gf_dir
  [ -f "$1/.gstack-bun-path" ] && [ -r "$1/.gstack-bun-path" ] && IFS= read -r _gf_saved < "$1/.gstack-bun-path"
  for _gf_bun in "${_gf_saved%$'\r'}" "${BUN_INSTALL:+$BUN_INSTALL/bin/bun}" "${HOME:+$HOME/.bun/bin/bun}" "${HOME:+$HOME/.local/bin/bun}"; do
    case "$_gf_bun" in /*|[A-Za-z]:[\\/]*) ;; *) continue ;; esac
    [ -f "$_gf_bun" ] && [ -x "$_gf_bun" ] || continue
    [ "$SECONDS" -lt 4 ] || return 1
    gstack_guard_bun_starts "$_gf_bun" || continue
    case "$(gstack_bun_status "${_gstack_guard_out%$'\r'}")" in
      ok|untested)
        _gstack_guard_bun="$_gf_bun"
        _gf_dir="$(CDPATH="" cd -- "${_gf_bun%/*}/" >/dev/null 2>&1 && pwd -P)" || _gf_dir=""
        case "$_gf_dir" in *:*) ;; /*) PATH="$_gf_dir:$PATH"; export PATH ;; esac
        gstack_guard_tools_work
        return ;;
    esac
  done
  return 1
}

# gstack_guard_shell_check CHECKOUT KIND HOST [--wipes-only] — run
# check-careful.sh on the hook's stdin and print what the Bun hook prints for the same answer
# (formatClaudeDecision and codexDecision; test/destructive-guard-no-bun.test.ts
# compares the two): a deny stays a deny, an ask becomes a warning in a
# headless, unattended or spawned session, a pass is {} on Claude Code and
# nothing on Codex. --wipes-only goes on to the script, unless /careful or
# /guard was started in this session (careful/bin/careful-session.sh). Prints
# nothing and returns 1 when the command could not be checked; the caller then
# blocks it, or lets it run at wipes. That covers a missing or failing
# script, no python3 or node to read the JSON, input that is not one JSON
# object, is over the Bun hook's 2 MiB or does not end in time, and any output
# this does not recognize.
gstack_guard_shell_check() {
  local _gc_check="$1/careful/bin/check-careful.sh" _gc_kind="$2" _gc_host="$3"
  local _gc_out _gc_reason _gc_rest _gc_sessions="" _gc_mode="${4:-}"
  local _gc_pre='{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"'
  local _gc_mid='","permissionDecisionReason":"' _gc_end='"}}'
  local _gc_esc='\\["/bfnrt]' _gc_uni='\\u[[:xdigit:]][[:xdigit:]][[:xdigit:]][[:xdigit:]]'
  [ -f "$_gc_check" ] && [ -r "$_gc_check" ] || return 1
  gstack_guard_tools_work || return 1
  [ "$_gc_host" != codex ] || export GSTACK_HOOK_HOST=codex
  if [ -n "$_gc_mode" ] && { command -v gstack_state_root_select >/dev/null 2>&1 || . "$1/bin/gstack-state-root.sh"; } 2>/dev/null; then
    gstack_state_root_select
    _gc_sessions="$_gstack_sr_root/careful-sessions"
  fi
  # Bash drops NUL bytes, so tr turns each into a byte JSON does not allow.
  # shellcheck disable=SC2016
  gstack_guard_timed 6 "${BASH:-bash}" -c '
    in="$(head -c 2097153 | LC_ALL=C tr "\000" "\001"; printf x)"; in="${in%x}"
    (LC_ALL=C; [ "${#in}" -le 2097152 ]) || exit 1
    object="^[[:space:]]*[{]"; [[ $in =~ $object ]] || exit 1
    id="\"session_id\"[[:space:]]*:[[:space:]]*\"([A-Za-z0-9_-]*)\""; [[ $in =~ $id ]] && id="${BASH_REMATCH[1]}" || id=""
    for id in "$id" "${CLAUDE_CODE_SESSION_ID:-}" "${CODEX_SESSION_ID:-}"; do
      case "$id" in ""|*[!A-Za-z0-9_-]*) ;; *) [ ! -f "$3/$id" ] || set -- "$1" "" "" ;; esac
    done
    printf "%s" "$in" | "${BASH:-bash}" "$1" ${2:+"$2"}' bash "$_gc_check" "$_gc_mode" "$_gc_sessions" || return 1
  _gc_out="${_gstack_guard_out%$'\r'}"
  case "$_gc_out" in
    *$'\n'*) return 1 ;;
    '{}') [ "$_gc_host" = codex ] || printf '{}\n'; return 0 ;;
    "${_gc_pre}deny${_gc_mid}"*"$_gc_end") _gc_reason="${_gc_out#"${_gc_pre}deny${_gc_mid}"}" ;;
    "${_gc_pre}ask${_gc_mid}"*"$_gc_end") _gc_reason="${_gc_out#"${_gc_pre}ask${_gc_mid}"}" ;;
    *) return 1 ;;
  esac
  _gc_reason="${_gc_reason%"$_gc_end"}"
  # The reason has to be one valid JSON string, or the host ignores the answer
  # and runs the command: once its valid escapes are taken out, no quote,
  # backslash or control character may be left.
  _gc_rest="${_gc_reason//\\\\/#}"
  _gc_rest="${_gc_rest//$_gc_esc/#}"
  case "${_gc_rest//$_gc_uni/#}" in ""|*[\"\\[:cntrl:]]*) return 1 ;; esac
  case "$_gc_out" in "${_gc_pre}deny"*) printf '%s\n' "$_gc_out"; return 0 ;; esac
  # Asks that mean "could not be checked" block instead (UNVERIFIED_CLASSIFIER_ASK_RE).
  _gc_rest="${_gc_reason#\[careful\] }"
  case "$_gc_kind" in headless|unattended|spawned) ;; *) _gc_rest="interactive $_gc_rest" ;; esac
  case "${_gc_rest#careful }" in
    'Hook helpers unavailable'*|'Could not parse the tool payload'*) return 1 ;;
    'The destructive-command check failed on this command'*|'This command writes to more than 64 folders under disk-like names'*)
      printf '%sdeny%s%s Blocked in this %s session because the destructive-command guard is unavailable."}}\n' \
        "$_gc_pre" "$_gc_mid" "${_gc_reason% Approve only if you know what it does.}" "$_gc_kind"
      return 0 ;;
    interactive\ *)
      if [ "$_gc_host" = codex ]; then
        printf '%sdeny%s%s Codex hooks cannot ask, so gstack blocked this command: stop and ask the user whether to run it. If they want it, they can run it themselves by typing ! followed by the command in Codex, or turn this check off with gstack-config set destructive_guard off."}}\n' "$_gc_pre" "$_gc_mid" "$_gc_reason"
      else
        printf '%sask%s%s (gstack'\''s destructive-command check; off: gstack-config set destructive_guard off)"}}\n' "$_gc_pre" "$_gc_mid" "$_gc_reason"
      fi
      return 0 ;;
    *[![:space:]]*) ;;
    *) return 1 ;;
  esac
  printf '{"systemMessage":"%s (gstack'\''s destructive-command check; off: gstack-config set destructive_guard off) Allowed without asking: this %s session has nobody to answer."}\n' "$_gc_reason" "$_gc_kind"
}
