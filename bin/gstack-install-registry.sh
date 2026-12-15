# shellcheck shell=bash
# gstack-install-registry.sh — the one owner of gstack's install registry.
#
# Sourced, never executed: setup, bin/gstack-relink and bin/gstack-uninstall
# source it. The registry records every install setup activated so upgrades
# refresh exactly those installs and nothing else (docs/ADDING_A_HOST.md,
# "Install ownership rules"). One file under the state root, written only here,
# under a lock, by atomic rename, mode 0600:
#
#   $GSTACK_STATE_ROOT/installs.tsv
#
# Tab-separated columns (no header row; '#' lines are comments; an empty
# field is stored as '-' because bash read collapses adjacent tabs):
#   host scope project destination install_root source version prefix render updated_at
#
#   scope        global | project
#   project      project root for scope=project, '-' otherwise
#   destination  skills directory the host discovers (the row key, with host)
#   install_root runtime root the installed skills call (render contract)
#   source       realpath of the gstack checkout that was activated
#   version      VERSION of that checkout when the row was published
#   prefix       skill_prefix render setting (true/false), '-' when n/a
#   render       render directory, or 'committed'
#
# Callers must set GSTACK_STATE_ROOT first (bin/gstack-state-root.sh). Bash 3.2
# clean; no flock (macOS lacks it), so the lock is gstack_lock_take
# (bin/gstack-lock.sh).

# Same-path and containment checks (bin/gstack-path-spelling.sh).
. "$(dirname "${BASH_SOURCE[0]}")/gstack-path-spelling.sh" 2>/dev/null || true
. "$(dirname "${BASH_SOURCE[0]}")/gstack-lock.sh" 2>/dev/null || gstack_lock_take() { echo "gstack: $(dirname "${BASH_SOURCE[0]}")/gstack-lock.sh is missing; reinstall with ./setup" >&2; return 2; }

# gstack_install_move_hint SRC HOST — when HOST's runtime root ROOT is SRC (the
# checkout) or contains it, `./setup --host HOST` would replace the checkout
# (#3084): print the commands that move it out first and return 0. A symlinked
# ~/.claude/skills/gstack that points at SRC becomes the checkout itself.
# Kiro writes its runtime files into ROOT in place, which would link the
# checkout into itself, so it counts too. Claude and the harness hosts
# (OpenClaw, Hermes: gstack-harness copies skills that call the checkout) run
# in place from the checkout, and a ROOT that is a symlink is replaced as a
# link: those return 1.
gstack_install_move_hint() {
  local src="$1" host="$2" root="$3" claude_link="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/gstack"
  case "$host" in claude|openclaw|hermes) return 1 ;; esac
  [ -L "$root" ] && return 1
  command -v gstack_path_within >/dev/null 2>&1 && gstack_path_within "$src" "$root" || return 1
  if [ -L "$claude_link" ] && gstack_path_same "$claude_link" "$src"; then
    printf 'rm %s && mv %s %s && cd %s && ./setup --host claude && ./setup --host %s\n' "$claude_link" "$src" "$claude_link" "$claude_link" "$host"
  else
    printf 'mv %s ~/gstack && cd ~/gstack && ./setup --host %s\n' "$src" "$host"
  fi
}

gstack_install_registry_file() {
  printf '%s/installs.tsv\n' "${GSTACK_STATE_ROOT:?gstack-install-registry: GSTACK_STATE_ROOT is not set}"
}

# _gstack_registry_lock — take the registry lock (gstack_lock_take, which
# creates the pid file with O_EXCL; mkdir's exit status is not a lock on Ubuntu
# 26.04's uutils mkdir). A lock whose owner pid is gone is stale and is broken.
# Gives up after ~10 s.
_gstack_registry_lock() {
  local file dir lock reap_lock tries owner take_rc reap_rc cur_owner rm_rc reap_owner rm_reap_rc
  file="$(gstack_install_registry_file)" || return 1
  dir="$(dirname -- "$file")"
  lock="$file.lock"
  reap_lock="$lock.reap"
  mkdir -p "$dir" || return 1
  if [ ! -w "$dir" ]; then
    echo "gstack-install-registry: cannot write $dir" >&2
    return 1
  fi
  tries=0
  while :; do
    take_rc=0
    gstack_lock_take "$lock" pid "$$" || take_rc=$?
    if [ "$take_rc" -eq 0 ]; then
      return 0
    fi
    if [ "$take_rc" -ne 1 ]; then
      echo "gstack-install-registry: cannot create lock $lock (exit $take_rc)" >&2
      return 1
    fi
    owner="$(cat "$lock/pid" 2>/dev/null || true)"
    case "$owner" in
      ''|*[!0-9]*) ;;
      *)
        if ! kill -0 "$owner" 2>/dev/null; then
          reap_rc=0
          gstack_lock_take "$reap_lock" pid "$$" || reap_rc=$?
          if [ "$reap_rc" -eq 0 ]; then
            cur_owner="$(cat "$lock/pid" 2>/dev/null || true)"
            if [ "$cur_owner" = "$owner" ]; then
              rm_rc=0
              rm -rf "$lock" 2>/dev/null || rm_rc=$?
              if [ "$rm_rc" -ne 0 ]; then
                [ "$(cat "$reap_lock/pid" 2>/dev/null || true)" = "$$" ] && rm -rf "$reap_lock" 2>/dev/null || true
                echo "gstack-install-registry: cannot remove stale lock $lock (pid $owner)" >&2
                return 1
              fi
              if [ -e "$lock" ] || [ -L "$lock" ]; then
                cur_owner="$(cat "$lock/pid" 2>/dev/null || true)"
                if [ "$cur_owner" = "$owner" ]; then
                  [ "$(cat "$reap_lock/pid" 2>/dev/null || true)" = "$$" ] && rm -rf "$reap_lock" 2>/dev/null || true
                  echo "gstack-install-registry: cannot remove stale lock $lock (pid $owner)" >&2
                  return 1
                fi
              fi
            fi
            [ "$(cat "$reap_lock/pid" 2>/dev/null || true)" = "$$" ] && rm -rf "$reap_lock" 2>/dev/null || true
            tries=$((tries + 1))
            if [ "$tries" -ge 100 ]; then
              echo "gstack: install registry is locked by another setup ($lock). Wait for it to finish, then re-run." >&2
              return 1
            fi
            continue
          elif [ "$reap_rc" -ne 1 ]; then
            echo "gstack-install-registry: cannot create lock $reap_lock (exit $reap_rc)" >&2
            return 1
          else
            reap_owner="$(cat "$reap_lock/pid" 2>/dev/null || true)"
            case "$reap_owner" in
              ''|*[!0-9]*) ;;
              *)
                if ! kill -0 "$reap_owner" 2>/dev/null; then
                  rm_reap_rc=0
                  rm -rf "$reap_lock" 2>/dev/null || rm_reap_rc=$?
                  if [ "$rm_reap_rc" -ne 0 ]; then
                    echo "gstack-install-registry: cannot remove stale lock $reap_lock (pid $reap_owner)" >&2
                    return 1
                  fi
                fi
                ;;
            esac
          fi
        fi
        ;;
    esac
    tries=$((tries + 1))
    if [ "$tries" -ge 100 ]; then
      echo "gstack: install registry is locked by another setup ($lock). Wait for it to finish, then re-run." >&2
      return 1
    fi
    sleep 0.1
  done
}

_gstack_registry_unlock() {
  local lock owner
  lock="$(gstack_install_registry_file).lock" || return 0
  owner="$(cat "$lock/pid" 2>/dev/null || true)"
  [ "$owner" = "$$" ] && rm -rf "$lock"
  return 0
}

# True when this shell process already holds LOCK via an outer caller (such as
# bin/gstack-uninstall running harness unregister or reconcile inside its lock
# window). Kept in unexported shell variables so external processes never match.
_gstack_registry_lock_held_by_me() {
  local lock="$1" lock_dir lock_real="" owner
  [ "${_GSTACK_REGISTRY_HELD_PID:-}" = "$$" ] || return 1
  lock_dir="$(dirname "$lock")"
  lock_real="$(cd -P -- "$lock_dir" 2>/dev/null && pwd -P)"
  [ -n "$lock_real" ] && lock_real="${lock_real%/}/$(basename "$lock")"
  case "${_GSTACK_REGISTRY_HELD_LOCKS:-}" in
    *"|$lock|"*) ;;
    *)
      [ -n "$lock_real" ] || return 1
      case "${_GSTACK_REGISTRY_HELD_LOCKS:-}" in
        *"|$lock_real|"*) ;;
        *) return 1 ;;
      esac
      ;;
  esac
  owner="$(cat "$lock/pid" 2>/dev/null || true)"
  [ "$owner" = "$$" ]
}

# _gstack_registry_publish TMP — atomically replace the registry with TMP.
_gstack_registry_publish() {
  local file
  file="$(gstack_install_registry_file)"
  chmod 600 "$1" && mv -f "$1" "$file"
}

_gstack_registry_dir_accessible() {
  local dir cur next
  dir="$(dirname -- "$1")"
  while [ "$dir" != "/" ] && [ "${dir%/}" != "$dir" ]; do
    dir="${dir%/}"
  done
  case "$dir" in
    /*|[A-Za-z]:|[A-Za-z]:/*) ;;
    .)
      dir="$(pwd -L 2>/dev/null)" || { echo "gstack-install-registry: cannot resolve working directory" >&2; return 1; }
      ;;
    *)
      next="$(pwd -L 2>/dev/null)" || { echo "gstack-install-registry: cannot resolve working directory" >&2; return 1; }
      dir="${next%/}/$dir"
      ;;
  esac
  while [ "$dir" != "/" ] && [ "${dir%/}" != "$dir" ]; do
    dir="${dir%/}"
  done
  if [ -d "$dir" ]; then
    if [ ! -r "$dir" ] || [ ! -x "$dir" ]; then
      echo "gstack-install-registry: cannot access $dir" >&2
      return 1
    fi
    return 0
  fi
  if [ -L "$dir" ] || [ -e "$dir" ]; then
    echo "gstack-install-registry: cannot access $dir" >&2
    return 1
  fi
  cur="$dir"
  while :; do
    case "$cur" in /|[A-Za-z]:|[A-Za-z]:/) break ;; esac
    next="$(dirname -- "$cur")"
    [ "$next" = "$cur" ] && break
    cur="$next"
    if [ -d "$cur" ]; then
      if [ ! -x "$cur" ]; then
        echo "gstack-install-registry: cannot access $dir (ancestor $cur is not searchable)" >&2
        return 1
      fi
      return 0
    fi
    if [ -L "$cur" ] || [ -e "$cur" ]; then
      echo "gstack-install-registry: cannot access $dir (ancestor $cur is not a directory)" >&2
      return 1
    fi
  done
  return 0
}

# _gstack_registry_file_status FILE — return 0 if FILE is a readable regular
# file, 1 if genuinely absent under a searchable ancestor, or 2 on any access,
# dangling-symlink, or type error.
_gstack_registry_file_status() {
  local file="$1"
  _gstack_registry_dir_accessible "$file" || return 2
  if [ -f "$file" ]; then
    if [ ! -r "$file" ]; then
      echo "gstack-install-registry: cannot read $file" >&2
      return 2
    fi
    return 0
  fi
  if [ -L "$file" ] || [ -e "$file" ]; then
    echo "gstack-install-registry: cannot read $file" >&2
    return 2
  fi
  return 1
}

# gstack_install_registry_rows — print every row (comments skipped).
# Fails non-zero when an existing registry dir/file cannot be read so callers
# never mistake a read error for an empty registry.
gstack_install_registry_rows() {
  local file rc=0 st=0
  file="$(gstack_install_registry_file)" || return 1
  _gstack_registry_file_status "$file" || st=$?
  if [ "$st" -eq 1 ]; then return 0; fi
  if [ "$st" -ne 0 ]; then return 1; fi
  grep -Ev '^(#|[[:space:]]*$)' "$file" || rc=$?
  [ "$rc" -le 1 ] || return "$rc"
  return 0
}

# gstack_install_registry_upsert HOST SCOPE PROJECT DESTINATION INSTALL_ROOT SOURCE VERSION PREFIX RENDER
# Publish one row (replacing the row with the same host + destination). Call
# only after the install is active.
gstack_install_registry_upsert() {
  local field file tmp now rc existing st=0
  for field in "$@"; do
    case "$field" in
      *"	"*|*"
"*) echo "gstack: not registering an install whose path contains a tab or newline: $field" >&2; return 1 ;;
    esac
  done
  [ "$#" -eq 9 ] || { echo "gstack-install-registry: upsert needs 9 fields, got $#" >&2; return 1; }
  file="$(gstack_install_registry_file)" || return 1
  _gstack_registry_file_status "$file" || st=$?
  [ "$st" -le 1 ] || return 1
  _gstack_registry_lock || return 1
  tmp="$file.tmp.$$"
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  rc=0
  if existing="$(gstack_install_registry_rows)"; then
    if [ -n "$existing" ]; then
      printf '%s\n' "$existing" | _GSTACK_AWK_H="${1:--}" _GSTACK_AWK_D="${4:--}" awk -F '\t' '!($1 == ENVIRON["_GSTACK_AWK_H"] && $4 == ENVIRON["_GSTACK_AWK_D"])' > "$tmp" || rc=1
    else
      : > "$tmp" || rc=1
    fi
    if [ "$rc" -eq 0 ]; then
      printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "${1:--}" "${2:--}" "${3:--}" "${4:--}" "${5:--}" "${6:--}" "${7:--}" "${8:--}" "${9:--}" "$now" >> "$tmp" || rc=1
    fi
  else
    rc=1
  fi
  [ "$rc" -eq 0 ] && { _gstack_registry_publish "$tmp" || rc=1; }
  rm -f "$tmp"
  _gstack_registry_unlock
  return "$rc"
}

# gstack_install_registry_remove HOST DESTINATION — drop one row ('*' host = any).
gstack_install_registry_remove() {
  local file tmp rc=0 existing held=0 st=0
  file="$(gstack_install_registry_file)" || return 1
  _gstack_registry_file_status "$file" || st=$?
  if [ "$st" -eq 1 ]; then return 0; fi
  if [ "$st" -ne 0 ]; then return 1; fi
  if _gstack_registry_lock_held_by_me "$file.lock"; then
    held=1
  else
    _gstack_registry_lock || return 1
  fi
  tmp="$file.tmp.$$"
  if existing="$(gstack_install_registry_rows)"; then
    if [ -n "$existing" ]; then
      printf '%s\n' "$existing" | _GSTACK_AWK_H="$1" _GSTACK_AWK_D="$2" awk -F '\t' '!((ENVIRON["_GSTACK_AWK_H"] == "*" || $1 == ENVIRON["_GSTACK_AWK_H"]) && $4 == ENVIRON["_GSTACK_AWK_D"])' > "$tmp" || rc=1
    else
      : > "$tmp" || rc=1
    fi
  else
    rc=1
  fi
  [ "$rc" -eq 0 ] && { _gstack_registry_publish "$tmp" || rc=1; }
  rm -f "$tmp"
  [ "$held" -eq 1 ] || _gstack_registry_unlock
  return "$rc"
}

# gstack_install_registry_reconcile — drop rows whose install root is gone
# (uninstalled or moved), so an upgrade never resurrects a removed install.
# Prints one "dropped" line per removed row.
gstack_install_registry_reconcile() {
  local file tmp rc=0 existing held=0 st=0 host scope project dest root rest
  file="$(gstack_install_registry_file)" || return 1
  _gstack_registry_file_status "$file" || st=$?
  if [ "$st" -eq 1 ]; then return 0; fi
  if [ "$st" -ne 0 ]; then return 1; fi
  if _gstack_registry_lock_held_by_me "$file.lock"; then
    held=1
  else
    _gstack_registry_lock || return 1
  fi
  tmp="$file.tmp.$$"
  if existing="$(gstack_install_registry_rows)"; then
    : > "$tmp" || rc=1
    if [ "$rc" -eq 0 ] && [ -n "$existing" ]; then
      while IFS='	' read -r host scope project dest root rest; do
        [ -n "$host" ] || continue
        if [ -e "$root" ] || [ -L "$root" ]; then
          printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$host" "$scope" "$project" "$dest" "$root" "$rest" >> "$tmp" || rc=1
        else
          echo "  registry: dropped $host install at $dest (its install root $root no longer exists)"
        fi
      done <<EOF
$existing
EOF
    fi
  else
    rc=1
  fi
  [ "$rc" -eq 0 ] && { _gstack_registry_publish "$tmp" || rc=1; }
  rm -f "$tmp"
  [ "$held" -eq 1 ] || _gstack_registry_unlock
  return "$rc"
}

# gstack_install_render_dir HOST ROOT — the per-install render directory for an
# install whose root is not the host's default (render contract,
# docs/ADDING_A_HOST.md): keyed by the root's realpath, so two installs never
# share or overwrite a render.
gstack_install_render_dir() {
  local real
  real="$(cd "$2" 2>/dev/null && pwd -P)" || real="$2"
  printf '%s/render/installs/%s-%s\n' "${GSTACK_STATE_ROOT:?gstack-install-registry: GSTACK_STATE_ROOT is not set}" "$1" "$(printf '%s' "$real" | cksum | awk '{print $1}')"
}

# gstack_install_render_for HOST DESTINATION — the render directory the
# registry recorded for that install, or nothing when it serves committed files.
gstack_install_render_for() {
  gstack_install_registry_rows | _GSTACK_AWK_H="$1" _GSTACK_AWK_D="$2" awk -F '\t' '$1 == ENVIRON["_GSTACK_AWK_H"] && $4 == ENVIRON["_GSTACK_AWK_D"] && $9 != "committed" && $9 != "-" { r = $9 } END { if (r != "") print r }'
}

# gstack_host_tier HOST — the support tier declared in hosts/<host>.ts.
# test/host-config.test.ts keeps this table equal to hosts/index.ts.
gstack_host_tier() {
  case "$1" in
    claude|codex) echo full ;;
    kiro|factory|opencode|cursor|copilot|agy|gemini|openclaw|hermes) echo experimental ;;
    slate|gbrain) echo instruction-only ;;
    *) echo unknown ;;
  esac
}

# _gstack_tilde PATH — abbreviate $HOME for display.
_gstack_tilde() {
  case "$1" in
    "$HOME") printf '~' ;;
    "$HOME"/*) printf '~/%s' "${1#"$HOME"/}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# gstack_install_registry_render — the one row renderer shared by the setup
# summary, the /gstack-upgrade summary and `./setup --status`. Reads rows of
#   host scope source destination old new result [note]
# (tab-separated) on stdin; prints one line per install.
gstack_install_registry_render() {
  local host scope src dest old new result note ver
  printf '  %-9s %-16s %-8s %-10s %-27s %s\n' HOST TIER SCOPE RESULT VERSION 'DESTINATION  (source)'
  while IFS='	' read -r host scope src dest old new result note; do
    [ -n "$host" ] || continue
    if [ "${old:--}" = "${new:--}" ] || [ "${old:--}" = "-" ]; then ver="${new:--}"; else ver="$old -> $new"; fi
    printf '  %-9s %-16s %-8s %-10s %-27s %s  (source: %s)\n' "$host" "$(gstack_host_tier "$host")" "$scope" "$result" "$ver" "$(_gstack_tilde "$dest")" "$(_gstack_tilde "$src")"
    [ -n "$note" ] && printf '            %s\n' "$note"
  done
  return 0
}

# _gstack_install_source ROOT — realpath of the checkout behind an install
# root: the root itself when it is (or links to) a checkout, else the checkout
# its bin/ link points into. Empty when unknown.
_gstack_install_source() {
  local real
  real="$(cd "$1" 2>/dev/null && pwd -P)" || return 0
  if [ -f "$real/VERSION" ] && [ -f "$real/setup" ]; then printf '%s' "$real"; return 0; fi
  real="$(cd "$1/bin" 2>/dev/null && pwd -P)" || return 0
  real="$(dirname "$real")"
  [ -f "$real/VERSION" ] && printf '%s' "$real"
  return 0
}

# _gstack_vendored_source PATH — true when PATH is a project-vendored copy
# (…/.claude/skills/gstack or …/.agents/skills/gstack outside $HOME's own).
_gstack_vendored_source() {
  case "$1" in
    "$HOME/.claude/skills/gstack"|"$HOME/.agents/skills/gstack") return 1 ;;
    */.claude/skills/gstack|*/.agents/skills/gstack) return 0 ;;
  esac
  return 1
}

# gstack_install_setup_command SOURCE HOST [SCOPE] [DESTINATION] [CALLER_CODEX_HOME] [INSTALL_ROOT] [PROJECT]
# Format the shell command that refreshes or applies settings to one registered
# install. Quotes paths cleanly, pins CODEX_HOME and --global for global Codex
# installs targeting a custom profile (or when ambient CODEX_HOME differs from
# ~/.codex), keeps --global for global Codex installs served from a vendored
# checkout, and resolves the verified logical project checkout entry for
# scope=project rows (returning non-zero when missing rather than targeting the
# ambient global profile).
gstack_install_setup_command() {
  local src="$1" host="$2" scope="${3:-}" dest="${4:-}"
  local caller_codex_home="${5-${GSTACK_SETUP_CALLER_CODEX_HOME-${CODEX_HOME:-}}}"
  local install_root="${6:-}" project="${7:-}"
  local clean_dest="" codex_home="" clean_default="${HOME%/}/.codex" clean_caller="$caller_codex_home"
  local src_real try try_real entry="" derived_proj=""
  while [ "$clean_default" != "/" ] && [ "${clean_default%/}" != "$clean_default" ]; do clean_default="${clean_default%/}"; done
  while [ "$clean_caller" != "/" ] && [ "${clean_caller%/}" != "$clean_caller" ]; do clean_caller="${clean_caller%/}"; done
  if [ -n "$dest" ] && [ "$dest" != "-" ]; then
    clean_dest="$dest"
    while [ "$clean_dest" != "/" ] && [ "${clean_dest%/}" != "$clean_dest" ]; do clean_dest="${clean_dest%/}"; done
  fi
  if [ "$scope" = project ]; then
    [ "$install_root" = "-" ] && install_root=""
    [ "$project" = "-" ] && project=""
    if [ -z "$install_root" ] && [ -z "$project" ]; then
      _gstack_vendored_source "$src" || return 1
      entry="$src"
    else
      src_real="$(cd -P -- "$src" 2>/dev/null && pwd -P)" || src_real="$src"
      [ -n "$install_root" ] && derived_proj="$(dirname -- "$(dirname -- "$(dirname -- "$install_root")")")"
      for try in \
        "$install_root" \
        "${project:+$project/.claude/skills/gstack}" \
        "${derived_proj:+$derived_proj/.claude/skills/gstack}"; do
        [ -n "$try" ] && _gstack_vendored_source "$try" && [ -f "$try/setup" ] || continue
        try_real="$(cd -P -- "$try" 2>/dev/null && pwd -P)" || continue
        if [ "$try_real" = "$src_real" ]; then
          entry="$try"
          break
        fi
      done
      [ -n "$entry" ] || return 1
    fi
    printf 'cd %q && ./setup --host %s' "$entry" "$host"
    return 0
  fi
  if [ "$host" = codex ] && [ "$scope" = global ]; then
    if [ -n "$clean_dest" ] && [ "$(basename -- "$clean_dest")" = "skills" ]; then
      codex_home="$(dirname -- "$clean_dest")"
      if [ "$codex_home" != "$clean_default" ] || { [ -n "$clean_caller" ] && [ "$clean_caller" != "$clean_default" ]; }; then
        printf 'cd %q && CODEX_HOME=%q ./setup --host %s --global' "$src" "$codex_home" "$host"
        return 0
      fi
    fi
    if _gstack_vendored_source "$src"; then
      printf 'cd %q && ./setup --host %s --global' "$src" "$host"
      return 0
    fi
  fi
  printf 'cd %q && ./setup --host %s' "$src" "$host"
}

# gstack_install_known_roots — "host<TAB>scope<TAB>destination<TAB>install_root"
# for every location setup can install into, global and (inside a git repo)
# project-local. Used to discover installs made before the registry existed.
# Inside a gstack checkout, its own .agents/skills/gstack is its Codex render,
# not a project install, so that root is left out (#4835).
gstack_install_known_roots() {
  local claude_dir codex_dir proj
  claude_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills"
  codex_dir="${CODEX_HOME:-$HOME/.codex}/skills"
  printf 'claude\tglobal\t%s\t%s\n' "$claude_dir" "$claude_dir/gstack"
  if [ "$claude_dir" != "$HOME/.claude/skills" ]; then
    printf 'claude\tglobal\t%s\t%s\n' "$HOME/.claude/skills" "$HOME/.claude/skills/gstack"
  fi
  printf 'codex\tglobal\t%s\t%s\n' "$codex_dir" "$codex_dir/gstack"
  printf 'kiro\tglobal\t%s\t%s\n' "$HOME/.kiro/skills" "$HOME/.kiro/skills/gstack"
  printf 'factory\tglobal\t%s\t%s\n' "$HOME/.factory/skills" "$HOME/.factory/skills/gstack"
  printf 'opencode\tglobal\t%s\t%s\n' "$HOME/.config/opencode/skills" "$HOME/.config/opencode/skills/gstack"
  printf 'cursor\tglobal\t%s\t%s\n' "$HOME/.cursor/skills" "$HOME/.cursor/skills/gstack"
  printf 'copilot\tglobal\t%s\t%s\n' "$HOME/.copilot/skills" "$HOME/.copilot/skills/gstack"
  printf 'agy\tglobal\t%s\t%s\n' "$HOME/.gemini/antigravity-cli/skills" "$HOME/.gemini/antigravity-cli/skills/gstack"
  printf 'gemini\tglobal\t%s\t%s\n' "$HOME/.gemini/skills" "$HOME/.gemini/skills/gstack"
  proj="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  if [ -n "$proj" ] && [ "$proj" != "$HOME" ]; then
    printf 'claude\tproject\t%s\t%s\n' "$proj/.claude/skills" "$proj/.claude/skills/gstack"
    if [ "$(_gstack_install_source "$proj/.agents/skills/gstack")" != "$(cd "$proj" 2>/dev/null && pwd -P)" ]; then
      printf 'codex\tproject\t%s\t%s\n' "$proj/.agents/skills" "$proj/.agents/skills/gstack"
    fi
  fi
}

# _gstack_status_rows — summary rows (see gstack_install_registry_render) for
# every registered install, then every unregistered install found on disk.
_gstack_status_rows() {
  local host scope project dest root src ver prefix render ts cur result note move seen="|"
  while IFS='	' read -r host scope project dest root src ver prefix render ts; do
    [ -n "$host" ] || continue
    seen="$seen$root|"
    cur="$(cat "$src/VERSION" 2>/dev/null || true)"
    note=""
    if [ ! -e "$root" ] && [ ! -L "$root" ]; then
      result=missing; note="install root $root is gone; ./setup --refresh-registered (which /gstack-upgrade runs) drops this row"
    elif [ -z "$cur" ]; then
      result=missing; cur="-"; note="source checkout $src is gone; reinstall from a fresh clone with ./setup --host $host"
    elif [ "$cur" = "$ver" ]; then
      result=current
    else
      local _refresh_cmd="" _proj_label="$project"
      [ -n "$_proj_label" ] && [ "$_proj_label" != "-" ] || _proj_label="<project>"
      if _refresh_cmd="$(gstack_install_setup_command "$src" "$host" "$scope" "$dest" "${GSTACK_SETUP_CALLER_CODEX_HOME-${CODEX_HOME:-}}" "$root" "$project")"; then
        result=stale; note="refresh: $_refresh_cmd"
      else
        result=stale; note="project checkout entry is missing; restore $_proj_label/.claude/skills/gstack and re-run ./setup --host $host"
      fi
    fi
    if [ "$result" != missing ] && move="$(gstack_install_move_hint "$src" "$host" "$root")"; then
      note="the gstack checkout lives in this host's runtime root ($root), so ./setup --host $host would replace it; move it first: $move (docs/troubleshooting.md#setup-runtime-root-contains-checkout)"
    fi
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$host" "$scope" "$src" "$dest" "$ver" "$cur" "$result" "$note"
  done <<ROWS
$(gstack_install_registry_rows)
ROWS
  while IFS='	' read -r host scope dest root; do
    [ -n "$host" ] || continue
    { [ -e "$root" ] || [ -L "$root" ]; } || continue
    case "$seen" in *"|$root|"*) continue ;; esac
    seen="$seen$root|"
    src="$(_gstack_install_source "$root")"
    [ -n "$src" ] || continue
    cur="$(cat "$src/VERSION" 2>/dev/null || echo '-')"
    note="installed before the registry; register it: cd $src && ./setup --host $host"
    if [ "$scope" = global ] && [ "$host" != claude ] && _gstack_vendored_source "$src"; then
      note="captured by the project-vendored copy at $src (#2879); choose: keep it (cd $src && ./setup --host $host --global) or repoint it at your global checkout (cd <global checkout> && ./setup --host $host)"
    fi
    if move="$(gstack_install_move_hint "$src" "$host" "$root")"; then
      note="installed before the registry, and the gstack checkout lives in this host's runtime root ($root), so ./setup --host $host would replace it; move it first: $move (docs/troubleshooting.md#setup-runtime-root-contains-checkout)"
    fi
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$host" "$scope" "$src" "$dest" "-" "$cur" unregistered "$note"
  done <<ROOTS
$(gstack_install_known_roots)
ROOTS
}

# gstack_install_status — `./setup --status`. Read-only: never builds, never
# writes, never takes the lock.
gstack_install_status() {
  local rows
  rows="$(_gstack_status_rows)"
  if [ -z "$rows" ]; then
    echo "gstack: no installs found (registry: $(_gstack_tilde "$(gstack_install_registry_file)")). Install with ./setup or ./setup --host <name>."
    return 0
  fi
  echo "gstack installs (registry: $(_gstack_tilde "$(gstack_install_registry_file)")):"
  printf '%s\n' "$rows" | gstack_install_registry_render
}

# gstack_disabled_normalize VALUE — the disabled_skills config value (comma
# separated; one value per key in gstack-config) as " a b c ": spaces, quotes
# and a gstack- prefix are stripped. gstack and gstack-upgrade can never be
# disabled, so they are dropped here too (a hand-edited config cannot remove
# the router or the way back). Empty or missing = every skill enabled.
gstack_disabled_normalize() {
  local v out=" " n
  v="$(printf '%s' "$1" | tr ',' ' ' | tr -d "\"'")"
  for n in $v; do
    n="${n#/}"
    case "$n" in gstack|gstack-upgrade) continue ;; esac
    n="${n#gstack-}"
    [ -n "$n" ] && out="$out$n "
  done
  printf '%s' "$out"
}

# GSTACK_RETIRED_SKILLS — skills gstack keeps off every host whatever
# disabled_skills says; an existing gstack-owned entry is removed like a
# disabled one. investigate's source is gone (GST-1717), and its old entries
# are still removed. verify is now build-check (#4593): its old gstack-owned
# entry would hide Claude Code's built-in /verify. cso's source is gone
# (GST-3920), and its old entries are still removed. Same list as
# RETIRED_SKILLS in scripts/discover-skills.ts (test/retired-skills.test.ts).
GSTACK_RETIRED_SKILLS="investigate verify cso"

# GSTACK_RENAMED_SKILLS — old:new skill names. A user's disabled_skills entry
# under an old name still turns off the skill's new name (#4593). Same map as
# RENAMED_SKILLS in scripts/discover-skills.ts.
GSTACK_RENAMED_SKILLS="verify:build-check"

# GSTACK_PREFIXED_SKILLS — skills that install as gstack-<folder> in both
# prefix modes, because a host keeps the plain name for a built-in: Claude
# Code's own /ship hides a user skill named ship (#4775). The folder, the
# internal id and disabled_skills keep the plain name. Same list as
# PREFIXED_SKILLS in scripts/discover-skills.ts.
GSTACK_PREFIXED_SKILLS="ship"

# gstack_disabled_config VALUE — gstack_disabled_normalize for the user's own
# disabled_skills value, with each renamed skill mapped to its new name. Only
# the config value is mapped: the retired list keeps its old names.
gstack_disabled_config() {
  local out=" " n r
  for n in $(gstack_disabled_normalize "$1"); do
    for r in $GSTACK_RENAMED_SKILLS; do [ "$n" = "${r%%:*}" ] && n="${r#*:}"; done
    case "$out" in *" $n "*) ;; *) out="$out$n " ;; esac
  done
  printf '%s' "$out"
}

# GSTACK_CREW_SKILLS — the gstack-on-Capy skills (crew/README.md). Only a Capy
# machine registers them; anywhere else they get no entry on any host and an
# existing gstack-owned entry is removed, like a retired skill. Same list as
# CREW_SKILLS in scripts/discover-skills.ts (test/crew-skills-on-capy.test.ts).
GSTACK_CREW_SKILLS="captain"

# gstack_on_capy — true wherever Capy has run: CAPY_MACHINE_CONFIG set (cloud
# machines), or any ~/.capy entry. A paired device (a Mac running Capy) has no
# CAPY_MACHINE_CONFIG but has ~/.capy/system and ~/.capy/device. Any ~/.capy
# counts, so an unclear case installs the crew skills rather than dropping
# /captain for a Capy user.
gstack_on_capy() { [ -n "${CAPY_MACHINE_CONFIG:-}" ] || [ -e "${HOME:-/nonexistent}/.capy" ]; }

# GSTACK_UNREGISTERED_SKILLS — what setup and gstack-relink keep off every host
# on this machine: the retired skills, plus the crew skills off Capy.
GSTACK_UNREGISTERED_SKILLS="$GSTACK_RETIRED_SKILLS"
gstack_on_capy || GSTACK_UNREGISTERED_SKILLS="$GSTACK_RETIRED_SKILLS $GSTACK_CREW_SKILLS"
