# shellcheck shell=bash
# gstack-state-root.sh — the one bash owner of where gstack keeps its state
# (twin of lib/state-root.ts; test/state-root-parity.test.ts keeps them equal).
# Sourced, never executed: bin/gstack-paths and the careful/freeze hooks source
# it; other executables run `eval "$(<their dir>/gstack-paths)"` plus the
# `: "${GSTACK_STATE_ROOT:?...}"` guard. Chain: GSTACK_STATE_ROOT → GSTACK_HOME →
# GSTACK_STATE_DIR → CLAUDE_PLUGIN_DATA (only when CLAUDE_PLUGIN_ROOT contains
# "gstack") → $HOME/.gstack → .gstack. Bash builtins only (bash 3.2, no
# subprocess): hooks run it on every tool call. Enforced by
# test/state-root-ratchet.test.ts. Generalizes careful/bin/hook-extract.sh's
# former gstack_hook_state_root. Docs: docs/state-root.md.

# _gstack_user_home — HOME, or USERPROFILE on Windows shells when HOME is unset.
_gstack_user_home() {
  _gstack_home_val="${HOME:-}"
  if [ -z "$_gstack_home_val" ]; then
    case "${OSTYPE:-}" in
      msys*|cygwin*|win32*) _gstack_home_val="${USERPROFILE:-}" ;;
    esac
  fi
}

# gstack_state_root_select — sets _gstack_sr_root and _gstack_sr_var (the
# variable that selected it, or "default") without printing.
gstack_state_root_select() {
  _gstack_user_home
  if [ -n "${GSTACK_STATE_ROOT:-}" ]; then
    _gstack_sr_root="$GSTACK_STATE_ROOT"; _gstack_sr_var="GSTACK_STATE_ROOT"
  elif [ -n "${GSTACK_HOME:-}" ]; then
    _gstack_sr_root="$GSTACK_HOME"; _gstack_sr_var="GSTACK_HOME"
  elif [ -n "${GSTACK_STATE_DIR:-}" ]; then
    _gstack_sr_root="$GSTACK_STATE_DIR"; _gstack_sr_var="GSTACK_STATE_DIR"
  else
    _gstack_sr_root=""
    if [ -n "${CLAUDE_PLUGIN_DATA:-}" ]; then
      case "${CLAUDE_PLUGIN_ROOT:-}" in
        *[gG][sS][tT][aA][cC][kK]*) _gstack_sr_root="$CLAUDE_PLUGIN_DATA"; _gstack_sr_var="CLAUDE_PLUGIN_DATA" ;;
      esac
    fi
    if [ -z "$_gstack_sr_root" ]; then
      if [ -n "$_gstack_home_val" ]; then
        _gstack_sr_root="$_gstack_home_val/.gstack"; _gstack_sr_var="default"
      else
        _gstack_sr_root=".gstack"; _gstack_sr_var="default"
      fi
    fi
  fi
}

# gstack_state_root — print the state root WITHOUT a trailing newline. Capture
# with a sentinel so a root ending in a newline round-trips exactly:
#   r="$(gstack_state_root; printf x)"; r="${r%x}"
gstack_state_root() {
  gstack_state_root_select
  printf '%s' "$_gstack_sr_root"
}

# _gstack_config_from_root ROOT KEY — sets _gstack_cfg_one to the value of the
# last `KEY:` line in ROOT/config.yaml, trimmed ("" when absent). Same parse as
# `gstack-config get`.
_gstack_config_from_root() {
  _gstack_cfg_one=""
  [ -f "$1/config.yaml" ] || return 0
  local _gstack_cfg_line="" _gstack_cfg_val=""
  while IFS= read -r _gstack_cfg_line || [ -n "$_gstack_cfg_line" ]; do
    _gstack_cfg_line="${_gstack_cfg_line%$'\r'}"
    case "$_gstack_cfg_line" in
      "$2:"*)
        _gstack_cfg_val="${_gstack_cfg_line#"$2:"}"
        _gstack_cfg_val="${_gstack_cfg_val#"${_gstack_cfg_val%%[![:space:]]*}"}"
        _gstack_cfg_val="${_gstack_cfg_val%"${_gstack_cfg_val##*[![:space:]]}"}"
        _gstack_cfg_one="$_gstack_cfg_val"
        ;;
    esac
  done < "$1/config.yaml"
}

# _gstack_config_rank KEY VALUE — sets _gstack_cfg_rank: position in the key's
# most-restrictive-first order, -1 for an unrecognized value, "" when KEY is
# not a merged key.
_gstack_config_rank() {
  case "$1" in
    telemetry) case "$2" in off) _gstack_cfg_rank=0 ;; anonymous) _gstack_cfg_rank=1 ;; community) _gstack_cfg_rank=2 ;; *) _gstack_cfg_rank=-1 ;; esac ;;
    memorable_recall) case "$2" in off) _gstack_cfg_rank=0 ;; on) _gstack_cfg_rank=1 ;; *) _gstack_cfg_rank=-1 ;; esac ;;
    codex_reviews) case "$2" in disabled) _gstack_cfg_rank=0 ;; enabled) _gstack_cfg_rank=1 ;; *) _gstack_cfg_rank=-1 ;; esac ;;
    update_check) case "$2" in false) _gstack_cfg_rank=0 ;; true) _gstack_cfg_rank=1 ;; *) _gstack_cfg_rank=-1 ;; esac ;;
    *) _gstack_cfg_rank="" ;;
  esac
}

# gstack_legacy_root_select — sets _gstack_legacy_root to the second candidate
# root merged privacy settings are also read from: $HOME/.gstack
# (GSTACK_TEST_LEGACY_ROOT in tests), or "" when there is none or it is the
# resolved root. Call after gstack_state_root_select.
gstack_legacy_root_select() {
  _gstack_legacy_root=""
  if [ -n "${GSTACK_TEST_LEGACY_ROOT:-}" ]; then
    _gstack_legacy_root="$GSTACK_TEST_LEGACY_ROOT"
  elif [ -n "$_gstack_home_val" ]; then
    _gstack_legacy_root="$_gstack_home_val/.gstack"
  fi
  [ "$_gstack_legacy_root" = "$_gstack_sr_root" ] && _gstack_legacy_root=""
  return 0
}

# gstack_config_select KEY — sets _gstack_cfg_value and _gstack_cfg_root (the
# root that supplied it; both "" when unset). Merged privacy keys (telemetry,
# memorable_recall, codex_reviews, update_check) take the most restrictive
# value across the resolved root and $HOME/.gstack; every other key reads the
# resolved root only. GSTACK_TEST_LEGACY_ROOT replaces $HOME/.gstack in tests.
gstack_config_select() {
  gstack_state_root_select
  _gstack_config_from_root "$_gstack_sr_root" "$1"
  _gstack_cfg_value="$_gstack_cfg_one"; _gstack_cfg_root=""
  [ -n "$_gstack_cfg_value" ] && _gstack_cfg_root="$_gstack_sr_root"
  _gstack_config_rank "$1" "x"
  [ -n "$_gstack_cfg_rank" ] || return 0
  gstack_legacy_root_select
  [ -n "$_gstack_legacy_root" ] || return 0
  _gstack_cfg_legacy="$_gstack_legacy_root"
  _gstack_config_from_root "$_gstack_cfg_legacy" "$1"
  [ -n "$_gstack_cfg_one" ] || return 0
  if [ -z "$_gstack_cfg_value" ]; then
    _gstack_cfg_value="$_gstack_cfg_one"; _gstack_cfg_root="$_gstack_cfg_legacy"
    return 0
  fi
  _gstack_config_rank "$1" "$_gstack_cfg_value"; _gstack_cfg_best="$_gstack_cfg_rank"
  _gstack_config_rank "$1" "$_gstack_cfg_one"
  if [ "$_gstack_cfg_rank" -lt "$_gstack_cfg_best" ]; then
    _gstack_cfg_value="$_gstack_cfg_one"; _gstack_cfg_root="$_gstack_cfg_legacy"
  fi
}

# gstack_telemetry_wait_select — sets _gstack_tel_wait to the time (epoch
# seconds) before which nothing may be sent, "" when none is recorded. Only an
# install that switched usage counts on itself writes .telemetry-first-send; an
# unreadable value counts as "not yet". Both roots count, as for the setting.
gstack_telemetry_wait_select() {
  _gstack_tel_wait=""
  gstack_state_root_select; gstack_legacy_root_select
  local _gstack_tel_root="" _gstack_tel_at=""
  for _gstack_tel_root in "$_gstack_sr_root" "$_gstack_legacy_root"; do
    # The notice an agent hasn't passed on yet (setup wrote it, the agent removes it).
    if [ -n "$_gstack_tel_root" ] && [ -e "$_gstack_tel_root/.telemetry-notice" ]; then _gstack_tel_wait=99999999999; fi
    [ -n "$_gstack_tel_root" ] && [ -e "$_gstack_tel_root/.telemetry-first-send" ] || continue
    _gstack_tel_at=""
    IFS= read -r _gstack_tel_at 2>/dev/null < "$_gstack_tel_root/.telemetry-first-send" || true
    case "$_gstack_tel_at" in ''|*[!0-9]*|0*|????????????*) _gstack_tel_at=99999999999 ;; esac
    [ -n "$_gstack_tel_wait" ] && [ "$_gstack_tel_wait" -ge "$_gstack_tel_at" ] || _gstack_tel_wait="$_gstack_tel_at"
  done
  return 0
}

# gstack_telemetry_cleared_select — sets _gstack_tel_cleared to the last time
# (UTC, as rows write it) usage counts were cleared because they were off, ""
# when never. A row from before it is never sent. Both roots count, as for the
# setting: off in one of them stops the rows waiting in the other.
gstack_telemetry_cleared_select() {
  _gstack_tel_cleared=""
  gstack_state_root_select; gstack_legacy_root_select
  local _gstack_tel_root="" _gstack_tel_at=""
  for _gstack_tel_root in "$_gstack_sr_root" "$_gstack_legacy_root"; do
    [ -n "$_gstack_tel_root" ] && [ -f "$_gstack_tel_root/.telemetry-cleared" ] || continue
    _gstack_tel_at=""
    IFS= read -r _gstack_tel_at 2>/dev/null < "$_gstack_tel_root/.telemetry-cleared" || true
    case "$_gstack_tel_at" in [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z) ;; *) continue ;; esac
    if [[ "$_gstack_tel_at" > "$_gstack_tel_cleared" ]]; then _gstack_tel_cleared="$_gstack_tel_at"; fi
  done
  return 0
}

# gstack_do_not_track — true when DO_NOT_TRACK is set.
gstack_do_not_track() {
  case "${DO_NOT_TRACK:-}" in ''|0|[Ff][Aa][Ll][Ss][Ee]|[Nn][Oo]|[Oo][Ff][Ff]) return 1 ;; esac
}

# gstack_telemetry_muted — true when no use may be logged or sent whatever the
# saved setting says: DO_NOT_TRACK is set, or this is CI or an eval run and the
# install switched usage counts on itself, so nobody chose them for this run.
gstack_telemetry_muted() {
  if gstack_do_not_track; then return 0; fi
  case "${CI:-}${GITHUB_ACTIONS:-}${JENKINS_URL:-}${TEAMCITY_VERSION:-}${TF_BUILD:-}${CODEBUILD_BUILD_ID:-}${EVALS_RUN_ID:-}${GSTACK_EVAL_DIR:-}" in ''|0|false) return 1 ;; esac
  gstack_telemetry_wait_select
  [ -n "$_gstack_tel_wait" ]
}

# gstack_read_config_key KEY — print the (merged) value, no trailing newline.
gstack_read_config_key() {
  gstack_config_select "$1"
  printf '%s' "$_gstack_cfg_value"
}

# _gstack_cfg_merge_privacy KEY CUR_VAR LEG_VAL — update CUR_VAR with the most
# restrictive value across the resolved root and the legacy root.
_gstack_cfg_merge_privacy() {
  [ -n "$3" ] || return 0
  eval "_gstack_cmp_cur=\"\${$2}\""
  if [ -z "$_gstack_cmp_cur" ]; then
    eval "$2=\$3"
    return 0
  fi
  _gstack_config_rank "$1" "$_gstack_cmp_cur"; _gstack_cfg_best="$_gstack_cfg_rank"
  _gstack_config_rank "$1" "$3"
  if [ "$_gstack_cfg_rank" -lt "$_gstack_cfg_best" ]; then
    eval "$2=\$3"
  fi
}

# gstack_config_load_batch — read all hot-path config keys in one pass over
# config.yaml (plus the legacy root for the four merged privacy keys), with
# zero subprocesses (Bash 3.2 builtins only). Sets _gstack_cfg_b_<key> vars
# (empty string when unset) and _gstack_cfg_batch_loaded=1.
gstack_config_load_batch() {
  gstack_state_root_select
  _gstack_cfg_b_proactive=""
  _gstack_cfg_b_skill_prefix=""
  _gstack_cfg_b_telemetry=""
  _gstack_cfg_b_explain_level=""
  _gstack_cfg_b_question_tuning=""
  _gstack_cfg_b_update_check=""
  _gstack_cfg_b_update_channel=""
  _gstack_cfg_b_team_mode=""
  _gstack_cfg_b_repo_mode=""
  _gstack_cfg_b_artifacts_sync_mode=""
  _gstack_cfg_b_artifacts_sync_mode_prompted=""
  _gstack_cfg_b_plan_mode_preamble=""
  _gstack_cfg_b_operational_learnings=""
  _gstack_cfg_b_gbrain_context_load=""
  _gstack_cfg_b_codex_reviews=""
  _gstack_cfg_b_memorable_recall=""
  _gstack_cfg_b_persistent_guard=""
  _gstack_cfg_b_brain_calibration_writeback=""
  if [ -f "$_gstack_sr_root/config.yaml" ]; then
    _gstack_cfg_line="" _gstack_bk="" _gstack_bv=""
    while IFS= read -r _gstack_cfg_line || [ -n "$_gstack_cfg_line" ]; do
      _gstack_cfg_line="${_gstack_cfg_line%$'\r'}"
      case "$_gstack_cfg_line" in
        *:*)
          _gstack_bk="${_gstack_cfg_line%%:*}"
          case "$_gstack_bk" in
            proactive|skill_prefix|telemetry|explain_level|question_tuning|update_check|update_channel|team_mode|repo_mode|artifacts_sync_mode|artifacts_sync_mode_prompted|plan_mode_preamble|operational_learnings|gbrain_context_load|codex_reviews|memorable_recall|persistent_guard|brain_calibration_writeback)
              _gstack_bv="${_gstack_cfg_line#*:}"
              _gstack_bv="${_gstack_bv#"${_gstack_bv%%[![:space:]]*}"}"
              _gstack_bv="${_gstack_bv%"${_gstack_bv##*[![:space:]]}"}"
              eval "_gstack_cfg_b_${_gstack_bk}=\$_gstack_bv"
              ;;
          esac
          ;;
      esac
    done < "$_gstack_sr_root/config.yaml"
  fi
  gstack_legacy_root_select
  if [ -n "$_gstack_legacy_root" ] && [ -f "$_gstack_legacy_root/config.yaml" ]; then
    _gstack_gl_telemetry=""
    _gstack_gl_memorable_recall=""
    _gstack_gl_codex_reviews=""
    _gstack_gl_update_check=""
    _gstack_cfg_line="" _gstack_bk="" _gstack_bv=""
    while IFS= read -r _gstack_cfg_line || [ -n "$_gstack_cfg_line" ]; do
      _gstack_cfg_line="${_gstack_cfg_line%$'\r'}"
      case "$_gstack_cfg_line" in
        *:*)
          _gstack_bk="${_gstack_cfg_line%%:*}"
          case "$_gstack_bk" in
            telemetry|memorable_recall|codex_reviews|update_check)
              _gstack_bv="${_gstack_cfg_line#*:}"
              _gstack_bv="${_gstack_bv#"${_gstack_bv%%[![:space:]]*}"}"
              _gstack_bv="${_gstack_bv%"${_gstack_bv##*[![:space:]]}"}"
              eval "_gstack_gl_${_gstack_bk}=\$_gstack_bv"
              ;;
          esac
          ;;
      esac
    done < "$_gstack_legacy_root/config.yaml"
    _gstack_cfg_merge_privacy telemetry _gstack_cfg_b_telemetry "$_gstack_gl_telemetry"
    _gstack_cfg_merge_privacy memorable_recall _gstack_cfg_b_memorable_recall "$_gstack_gl_memorable_recall"
    _gstack_cfg_merge_privacy codex_reviews _gstack_cfg_b_codex_reviews "$_gstack_gl_codex_reviews"
    _gstack_cfg_merge_privacy update_check _gstack_cfg_b_update_check "$_gstack_gl_update_check"
  fi
  _gstack_cfg_batch_loaded=1
}
