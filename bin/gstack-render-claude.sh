# gstack-render-claude.sh — the Claude skill render shared by ./setup and
# `gstack-config gbrain-refresh`. Source it; it only defines functions, and
# sources bin/gstack-lock.sh beside it for the render lock.
# bash-3.2-clean and safe under `set -euo pipefail`.
#
# Overlay selection is opt-in: the overlay is the family of the persisted
# `claude_overlay_model` (written only by `./setup --claude-model <id>`), or
# `claude` when that key is absent. The ID is re-resolved through
# scripts/models.ts at every render, so an ID that stops resolving after an
# upgrade falls back to `claude` with the reason printed.
#
# Each render keeps a plain-text activation record beside it
# (<render dir>.overlay: overlay, source, model, version, gbrain, render, and
# plan_mode=off for a render without the plan-mode preamble), so
# `./setup --status` and the change-only banner never need bun. No record
# means the default `claude` overlay on the committed render.
#
# Callers set _PLAN_MODE_ARG to --plan-mode=off when gstack-config
# plan_mode_preamble is off (#3168), and _OP_LEARN_ARG to
# --operational-learnings=off when operational_learnings is off (#5041);
# empty or unset means on. The committed files carry both, so with either
# off the default install is rendered.
#
# Callers set _LOADOUT_ARG with gstack_claude_loadout_arg (claude_loadout,
# written by ./setup --loadout; GSTA-161): a non-full loadout is rendered
# into the render dir like a pinned overlay, and the checkout stays full.
#
# Callers define `_swap_in_render` (setup and bin/gstack-config each keep
# their tested copy) and may define `log` and `bun_cmd`; plain echo and bun
# are used otherwise.

. "$(dirname "${BASH_SOURCE[0]}")/gstack-lock.sh" 2>/dev/null || gstack_lock_take() { echo "gstack: $(dirname "${BASH_SOURCE[0]}")/gstack-lock.sh is missing; reinstall with ./setup" >&2; return 2; }

_gstack_render_say() {
  if declare -F log >/dev/null 2>&1; then log "$@"; else echo "$@"; fi
}

_gstack_render_bun() {
  if declare -F bun_cmd >/dev/null 2>&1; then bun_cmd "$@"; else
    # Git Bash skips its /c/x → C:/x argv conversion for any argument holding
    # an apostrophe (#5374), so a native Bun cannot open a path under such a
    # HOME. This fallback runs where no bun_cmd exists, so the conversion is
    # spelled out here: path-like arguments become C:/..., everything else
    # passes through untouched.
    local _r_arg
    local -a _r_args=()
    for _r_arg in "$@"; do
      case "$_r_arg" in
        /*|[A-Za-z]:[/\\]*)
          case "${OSTYPE:-}" in msys*|cygwin*) if command -v cygpath >/dev/null 2>&1; then _r_arg=$(cygpath -m "$_r_arg"); fi ;; esac ;;
      esac
      _r_args+=("$_r_arg")
    done
    bun ${_r_args[@]+"${_r_args[@]}"}
  fi
}

# gstack_claude_overlay SOURCE_DIR CONFIG_BIN — resolve the requested overlay.
# Sets _GSTACK_OVERLAY (family), _GSTACK_OVERLAY_SOURCE (explicit|default),
# _GSTACK_OVERLAY_ID (the configured ID, or claude), _GSTACK_OVERLAY_GENERIC
# (1 when a specific ID uses the generic overlay) and _GSTACK_OVERLAY_NOTE
# (why a configured ID fell back to claude, else empty; printed here).
gstack_claude_overlay() {
  local src="$1" CONFIG_BIN="$2" out rc=0
  _GSTACK_OVERLAY=claude
  _GSTACK_OVERLAY_SOURCE=default
  _GSTACK_OVERLAY_ID=claude
  _GSTACK_OVERLAY_GENERIC=0
  _GSTACK_OVERLAY_NOTE=""
  "$CONFIG_BIN" has claude_overlay_model >/dev/null 2>&1 || return 0
  _GSTACK_OVERLAY_SOURCE=explicit
  _GSTACK_OVERLAY_ID="$("$CONFIG_BIN" get claude_overlay_model 2>/dev/null || true)"
  out="$(cd "$src" && _gstack_render_bun run scripts/models.ts claude-overlay "$_GSTACK_OVERLAY_ID" 2>&1)" || rc=$?
  if [ "$rc" -eq 0 ]; then
    _GSTACK_OVERLAY="$(printf '%s' "$out" | tail -1 | cut -f1)"
    _GSTACK_OVERLAY_GENERIC="$(printf '%s' "$out" | tail -1 | cut -f2)"
    return 0
  fi
  _GSTACK_OVERLAY=claude
  _GSTACK_OVERLAY_NOTE="claude_overlay_model '$_GSTACK_OVERLAY_ID' no longer resolves to a Claude overlay ($(printf '%s\n' "$out" | sed -n 2p)); using the generic claude overlay. Fix: ./setup --claude-model <claude-model-id>, or ./setup --claude-model claude."
  _gstack_render_say "  note: $_GSTACK_OVERLAY_NOTE"
}

# gstack_claude_loadout_arg CONFIG_BIN — set _LOADOUT_ARG to --loadout=<name>
# for a saved non-default (non-lean) claude_loadout, else empty. A malformed
# value is ignored with a note, so the default lean skills are served.
gstack_claude_loadout_arg() {
  local CONFIG_BIN="$1" value
  _LOADOUT_ARG=""
  value="$("$CONFIG_BIN" get claude_loadout 2>/dev/null || true)"
  case "$value" in
    ''|lean) return 0 ;;
  esac
  if printf '%s' "$value" | grep -Eq '^[a-z0-9-]{1,40}$'; then
    _LOADOUT_ARG="--loadout=$value"
  else
    _gstack_render_say "  note: claude_loadout is not a loadout name; serving the default lean skills. Fix: ./setup --loadout lean"
  fi
}

# gstack_claude_overlay_field RECORD KEY — one field of an activation record.
gstack_claude_overlay_field() {
  [ -f "$1" ] || return 0
  sed -n "s/^$2=//p" "$1" 2>/dev/null | head -1
}

# gstack_render_lock DIR / gstack_render_unlock DIR — serialize the swap and
# record write of concurrent renders (gstack_lock_take from bin/gstack-lock.sh,
# no flock). A lock whose holder is gone is broken; after 30 s the swap
# proceeds unlocked.
gstack_render_lock() {
  local lock="$1.lock" i=0 pid
  mkdir -p "$(dirname "$1")" 2>/dev/null || true
  while ! gstack_lock_take "$lock" pid "$$"; do
    pid="$(cat "$lock/pid" 2>/dev/null || true)"
    if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then
      rm -rf "$lock"
      continue
    fi
    i=$((i + 1))
    [ "$i" -lt 300 ] || return 0
    sleep 0.1
  done
}
gstack_render_unlock() {
  rm -rf "$1.lock"
}

# gstack_claude_render_action RENDER_DIR GBRAIN — what the default install's
# render dir needs: `user` (brain-aware :user render), `plain` (pinned
# overlay or plan-mode preamble off, no brain blocks), `remove` (serve the
# committed files) or `keep`.
# GBRAIN is ok, absent or unknown (detector missing or failed: no brain
# blocks, and a render is left alone unless an overlay or plan-mode change
# needs it).
gstack_claude_render_action() {
  local render_dir="$1" gbrain="$2" previous
  if [ "$gbrain" = ok ]; then _GSTACK_RENDER_ACTION=user; return 0; fi
  if [ "$_GSTACK_OVERLAY" != claude ] || [ -n "${_PLAN_MODE_ARG:-}" ] || [ -n "${_OP_LEARN_ARG:-}" ] || [ -n "${_LOADOUT_ARG:-}" ]; then _GSTACK_RENDER_ACTION=plain; return 0; fi
  previous="$(gstack_claude_overlay_field "$render_dir.overlay" overlay)"
  if [ "$gbrain" = unknown ] && [ "${previous:-claude}" = claude ] \
    && [ -z "$(gstack_claude_overlay_field "$render_dir.overlay" plan_mode)" ] \
    && [ -z "$(gstack_claude_overlay_field "$render_dir.overlay" operational_learnings)" ] \
    && [ -z "$(gstack_claude_overlay_field "$render_dir.overlay" loadout)" ]; then
    _GSTACK_RENDER_ACTION=keep
  else
    _GSTACK_RENDER_ACTION=remove
  fi
}

_GSTACK_RENDER_BIN="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# GSTACK_RENDER_NAMES, which the render record carries (gstack_render_serves).
[ ! -f "$_GSTACK_RENDER_BIN/gstack-skill-name.sh" ] || . "$_GSTACK_RENDER_BIN/gstack-skill-name.sh"

# gstack_claude_render_plain SOURCE_DIR RENDER_DIR — render the pinned overlay
# without brain blocks into a temp dir, apply the saved skill_prefix to its
# name: fields (#4413), and swap it in only on success.
gstack_claude_render_plain() {
  local src="$1" RENDER_DIR="$2" install_root="${3:-}" RENDER_TMP out rc=0
  RENDER_TMP="$RENDER_DIR.tmp.$$"
  rm -rf "$RENDER_TMP"
  _gstack_render_say "Rendering Claude skills with the $_GSTACK_OVERLAY overlay${_PLAN_MODE_ARG:+ and no plan-mode preamble}${_OP_LEARN_ARG:+ and no operational learnings}${_LOADOUT_ARG:+ and the ${_LOADOUT_ARG#--loadout=} loadout} into $RENDER_DIR (source checkout stays clean)..."
  out="$(cd "$src" && _gstack_render_bun run gen:skill-docs --host claude --out-dir "$RENDER_TMP" --link-root "$RENDER_DIR" ${install_root:+"--install-root" "$install_root"} --model "$_GSTACK_OVERLAY" ${_DISABLED_CSV:+"--disabled-skills=$_DISABLED_CSV"} ${_PLAN_MODE_ARG:+"$_PLAN_MODE_ARG"} ${_OP_LEARN_ARG:+"$_OP_LEARN_ARG"} ${_LOADOUT_ARG:+"$_LOADOUT_ARG"} 2>&1)" || rc=$?
  [ "$rc" -ne 0 ] || out="$("$_GSTACK_RENDER_BIN/gstack-patch-names" "$RENDER_TMP" "$("$_GSTACK_RENDER_BIN/gstack-config" get skill_prefix 2>/dev/null || echo false)" 2>&1)" || rc=$?
  if [ "$rc" -ne 0 ]; then
    rm -rf "$RENDER_TMP"
    printf '%s\n' "$out" | tail -3
    return "$rc"
  fi
  gstack_render_lock "$RENDER_DIR"
  _swap_in_render "$RENDER_DIR" "$RENDER_TMP"
  gstack_render_unlock "$RENDER_DIR"
}

# gstack_claude_render_settle SOURCE_DIR RENDER_DIR GBRAIN OUTCOME [DEFAULT]
# Record what a render step left in place and report it. OUTCOME is rendered,
# removed or failed. DEFAULT is 1 (default install: a failed pinned render
# from an older gstack version falls back to the committed files) or 0 (a
# per-install render keeps its previous render). Prints the overlay banner
# only when the served overlay differs from the previous record's.
gstack_claude_render_settle() {
  local src="$1" render_dir="$2" gbrain="$3" outcome="$4" default="${5:-1}"
  local record="$2.overlay" version previous previous_version served render_kind
  version="$(cat "$src/VERSION" 2>/dev/null | tr -d '[:space:]' || true)"
  previous="$(gstack_claude_overlay_field "$record" overlay)"
  previous_version="$(gstack_claude_overlay_field "$record" version)"
  case "$outcome" in
    rendered) served="$_GSTACK_OVERLAY"; render_kind=user ;;
    removed) served=claude; render_kind=committed ;;
    failed)
      if [ "$default" = 1 ] && [ "$_GSTACK_OVERLAY" != claude ] && [ -d "$render_dir" ] \
        && [ "$previous_version" != "$version" ]; then
        rm -rf "$render_dir"
        _gstack_render_say "  The $_GSTACK_OVERLAY overlay render failed and the previous render came from gstack ${previous_version:-unknown}, so the committed claude render is served. Rerun ./setup to retry."
        served=claude; render_kind=committed
      elif [ -d "$render_dir" ]; then
        [ "$_GSTACK_OVERLAY" = claude ] \
          || _gstack_render_say "  The $_GSTACK_OVERLAY overlay render failed; the previous render (${previous:-claude} overlay) stays in use. Rerun ./setup to retry."
        return 0
      else
        _gstack_render_say "  The $_GSTACK_OVERLAY overlay render failed; the committed claude render is served. Rerun ./setup to retry."
        served=claude; render_kind=committed
      fi
      ;;
    *) return 0 ;;
  esac
  gstack_render_lock "$render_dir"
  if [ "$render_kind" = committed ] && [ "$_GSTACK_OVERLAY_SOURCE" = default ]; then
    rm -f "$record"
  else
    {
      printf 'overlay=%s\nsource=%s\nmodel=%s\nversion=%s\ngbrain=%s\nrender=%s\nnames=%s\n' \
        "$served" "$_GSTACK_OVERLAY_SOURCE" "$_GSTACK_OVERLAY_ID" "${version:-unknown}" "$gbrain" "$render_kind" "${GSTACK_RENDER_NAMES:-}"
      [ "$render_kind" != user ] || [ -z "${_PLAN_MODE_ARG:-}" ] || printf 'plan_mode=off\n'
      [ "$render_kind" != user ] || [ -z "${_OP_LEARN_ARG:-}" ] || printf 'operational_learnings=off\n'
      [ "$render_kind" != user ] || [ -z "${_LOADOUT_ARG:-}" ] || printf 'loadout=%s\n' "${_LOADOUT_ARG#--loadout=}"
    } > "$record.tmp.$$" && mv "$record.tmp.$$" "$record"
  fi
  gstack_render_unlock "$render_dir"
  if [ "$served" != "${previous:-claude}" ]; then
    _gstack_render_say ""
    _gstack_render_say "Claude skill overlay: $served (was ${previous:-claude})."
    if [ "$_GSTACK_OVERLAY_SOURCE" = explicit ]; then
      _gstack_render_say "  Source: claude_overlay_model = $_GSTACK_OVERLAY_ID, set by ./setup --claude-model."
      [ "$_GSTACK_OVERLAY_GENERIC" = 1 ] && _gstack_render_say "  $_GSTACK_OVERLAY_ID has no overlay of its own, so it uses the generic claude overlay."
    else
      _gstack_render_say "  Source: default (no claude_overlay_model set)."
    fi
    _gstack_render_say "  Return to the generic overlay: ./setup --claude-model claude"
  fi
}

# gstack_claude_overlay_status — `./setup --status` overlay lines. Reads only
# activation records and the registry: no bun, no writes.
gstack_claude_overlay_status() {
  local default_render rows dest render record overlay source model version kind
  default_render="${GSTACK_USER_RENDER_DIR:-$GSTACK_STATE_ROOT/render/claude}"
  rows="$(gstack_install_registry_rows 2>/dev/null | awk -F '\t' '$1 == "claude" { print $4 "\t" $9 }')"
  [ -n "$rows" ] || return 0
  echo "Claude skill overlay:"
  while IFS='	' read -r dest render; do
    [ -n "$dest" ] || continue
    case "$render" in
      ''|-|committed) record="$default_render.overlay"; render="$default_render"; kind="user render" ;;
      *) record="$render.overlay"; kind="per-install render" ;;
    esac
    overlay="$(gstack_claude_overlay_field "$record" overlay)"
    [ -d "$render" ] || kind="committed render"
    if [ -z "$overlay" ]; then
      echo "  $(_gstack_tilde "$dest"): claude (default, $kind)"
      continue
    fi
    source="$(gstack_claude_overlay_field "$record" source)"
    model="$(gstack_claude_overlay_field "$record" model)"
    version="$(gstack_claude_overlay_field "$record" version)"
    [ "$(gstack_claude_overlay_field "$record" render)" = committed ] && kind="committed render"
    if [ "$source" = explicit ]; then source="explicit: $model"; fi
    echo "  $(_gstack_tilde "$dest"): $overlay ($source, $kind, gstack $version)"
  done <<EOF
$rows
EOF
}
