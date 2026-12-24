# shellcheck shell=bash
# gstack-gbrain-notice.sh — sourced by gstack-skill-start and gstack-skill-end:
# notice gbrain installed (or removed) after gstack, and re-render the planning
# skills with (or without) their gbrain steps, as ./setup would. Sets no
# globals and starts no process unless something changed.
#
#   gstack_gbrain_notice BIN STATE_ROOT
#
# "Changed" compares gbrain-detection.json, which ./setup and `gstack-config
# gbrain-refresh` write, with what is on disk now:
#   gbrain on PATH, last check found none that works → refresh, at once for a
#     new gbrain or an edited config, else at most once an hour;
#   last check found one, and its program or its config is gone → refresh. A
#     gbrain that is only missing from this session's PATH is not gone: the
#     render serves every session (<state>/.gbrain-bin remembers the program).
# The refresh runs in the background, so a skill never waits for it, and its
# result shows from the next skill start; the render is replaced, never deleted,
# because the skill starting now reads its sections from it.
# <state>/.gbrain-refresh holds the pid of a running one, then "done" or
# "failed". The detection counts only after "done": a refresh that was killed,
# or whose pid is older than ten minutes (the system may have given it to
# another program), runs again, and a failed one at most once an hour. Only the
# default Claude install is touched, and never a dev worktree (bin/dev-setup
# renders its own), the same installs gbrain-refresh renders.
gstack_gbrain_notice() {
  local bin="$1" state="$2" install="$HOME/.claude/skills/gstack"
  local detection="$2/gbrain-detection.json" program="$2/.gbrain-bin" mark="$2/.gbrain-refresh"
  local text="" status="" seen="" config="" run="" last="" key=""
  [ -z "${GSTACK_SKIP_GBRAIN_REGEN:-}${GSTACK_CLAUDE_INSTALL_ROOT:-}" ] || return 0
  [ "$bin" -ef "$install/bin" ] || return 0
  if [ -L "$install" ] && [ -L "$install/.claude/skills/gstack" ]; then return 0; fi
  [ ! -f "$detection" ] || IFS= read -r -d '' text <"$detection"
  if [[ "$text" =~ \"gbrain_local_status\":[[:space:]]*\"(ok|timeout|db-unreachable|thin-client|engine-locked)\" ]]; then status="${BASH_REMATCH[1]}"; fi
  [ ! -f "$program" ] || IFS= read -r seen <"$program"
  [ ! -f "$mark" ] || { IFS= read -r run; IFS= read -r last; } <"$mark"
  case "$run" in
    done) run="" ;;
    ''|*[!0-9]*) ;;
    *) if kill -0 "$run" 2>/dev/null && [ -z "$(find "$mark" -mmin +10 2>/dev/null)" ]; then return 0; fi ;;
  esac

  if command -v gbrain >/dev/null 2>&1; then
    if [ -z "$run" ] && [ -n "$status" ] && { [ "$status" = thin-client ] || [ -f "${GBRAIN_HOME:-$HOME}/.gbrain/config.json" ]; }; then
      [ -n "$seen" ] && [ -e "$seen" ] || command -v gbrain >"$program" 2>/dev/null
      return 0
    fi
    . "$bin/gstack-gbrain-home.sh" 2>/dev/null && config="$(gstack_gbrain_config_path)"
    [ -z "$run" ] && [ -f "$config" ] && [ -n "$status" ] && return 0
    [ -f "$config" ] || config=""
    key="$(command -v gbrain)|$config"
    printf '%s\n' "${key%%|*}" >"$program" 2>/dev/null
  else
    if [ -n "$status" ]; then [ -n "$seen" ] && [ ! -e "$seen" ] || return 0
    else [ -n "$run" ] || return 0; fi
    key="gone"
  fi

  case "$run" in
    ''|failed)
      if [ "$last" = "$key" ] && { [ -z "$config" ] || [ ! "$config" -nt "$mark" ]; } \
        && [ -z "$(find "$mark" -mmin +60 2>/dev/null)" ]; then return 0; fi ;;
  esac
  if [ -z "$status" ] && [ -n "$config" ] && [ "$last" != "$key" ]; then
    echo "GBRAIN_HELP: found gbrain; if it works, the planning skills use it from the next skill on"
  fi
  (
    printf '%s\n%s\n' "$(sh -c 'echo $PPID')" "$key" >"$mark"
    if GSTACK_STATE_ROOT="$state" GSTACK_DETECT_NO_CACHE=1 GSTACK_RENDER_IN_USE=1 "$bin/gstack-config" gbrain-refresh; then run="done"; else run=failed; fi
    printf '%s\n%s\n' "$run" "$key" >"$mark"
  ) </dev/null >/dev/null 2>&1 &
}
