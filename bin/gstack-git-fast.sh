# shellcheck shell=bash
# gstack-git-fast.sh — pure-Bash 3.2 hot-path helpers for gstack-skill-start.
# Sourced optionally: every caller keeps its subprocess fallback if absent.

gstack_fast_dirname() {
  local p="$1"
  case "${OSTYPE:-}" in msys*|cygwin*) p="${p//\\//}" ;; esac
  case "$p" in [A-Za-z]:\\*) p="${p//\\//}" ;; esac
  while [[ "$p" == */ && "$p" != "/" && "$p" != "//" && ! "$p" =~ ^[A-Za-z]:/$ ]]; do p="${p%/}"; done
  case "$p" in
    /|//|[A-Za-z]:/) _gfd_out="$p" ;;
    [A-Za-z]:/*) _gfd_out="${p%/*}"; if [[ "$_gfd_out" =~ ^[A-Za-z]:$ ]]; then _gfd_out="${_gfd_out}/"; fi ;;
    */*) _gfd_out="${p%/*}"; if [ -z "$_gfd_out" ]; then _gfd_out="/"; fi ;;
    *) _gfd_out="." ;;
  esac
  return 0
}

gstack_fast_clean_id() { local LC_ALL=C; _gf_id="${1//[^a-zA-Z0-9._-]/}"; }

# OV4: neutralize directive markers and line-leading SESSION_ID: spoofs.
gstack_fast_sanitize() {
  local _sl
  while IFS= read -r _sl || [ -n "$_sl" ]; do
    case "$_sl" in *GSTACK_INSTRUCTION*) _sl="${_sl//GSTACK_INSTRUCTION/GSTACK-INSTRUCTION-(stripped)}" ;; esac
    case "$_sl" in SESSION_ID:*) _sl="SESSION-ID-(stripped):${_sl#SESSION_ID:}" ;; esac
    printf '%s\n' "$_sl"
  done
}

gstack_fast_sanitize_str() {
  case "$1" in
    *GSTACK_INSTRUCTION*|SESSION_ID:*|*"$'\n'SESSION_ID:"*) printf '%s\n' "$1" | gstack_fast_sanitize ;;
    *) printf '%s\n' "$1" ;;
  esac
}

# Pure-Bash walk from $PWD to nearest .git (dir or worktree file).
# Sets _gg_root, _gg_local, _gg_common (all empty outside git or under GIT_DIR).
gstack_fast_git_discover() {
  _gg_root="" _gg_local="" _gg_common=""
  [ -z "${GIT_DIR:-}" ] && [ -z "${GIT_WORK_TREE:-}" ] || return 0
  local w="$PWD" d=0 gl="" gd="" gc=""
  while [ -n "$w" ] && [ "$d" -lt 64 ]; do
    if [ -d "$w/.git" ]; then
      _gg_root="$w"
      _gg_local=$(cd "$w/.git" 2>/dev/null && pwd -P) || _gg_local=""
      _gg_common="$_gg_local"
      return 0
    elif [ -f "$w/.git" ]; then
      gl=""; IFS= read -r gl < "$w/.git" 2>/dev/null || true
      gl="${gl%$'\r'}"
      case "$gl" in
        "gitdir: "*)
          gd="${gl#gitdir: }"; gd="${gd#"${gd%%[! ]*}"}"
          case "$gd" in /*|[A-Za-z]:*) ;; *) gd="$w/$gd" ;; esac
          _gg_root="$w"
          _gg_local=$(cd "$gd" 2>/dev/null && pwd -P) || _gg_local="$gd"
          gc="$_gg_local"
          if [ -f "$_gg_local/commondir" ]; then
            gc=""; IFS= read -r gc < "$_gg_local/commondir" 2>/dev/null || true
            gc="${gc%$'\r'}"; [ -n "$gc" ] || gc="$_gg_local"
            case "$gc" in /*|[A-Za-z]:*) ;; *) gc="$_gg_local/$gc" ;; esac
          fi
          _gg_common=$(cd "$gc" 2>/dev/null && pwd -P) || _gg_common=""
          ;;
      esac
      return 0
    fi
    gstack_fast_dirname "$w"
    [ "$_gfd_out" = "$w" ] && break
    w="$_gfd_out"; d=$((d + 1))
  done
}

gstack_fast_has_origin() {
  local line="" in_origin=0 t=""
  [ -n "$1" ] && [ -f "$1/config" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in
      '[remote "origin"]'*) in_origin=1 ;;
      '['*) in_origin=0 ;;
      *)
        if [ "$in_origin" -eq 1 ]; then
          t="${line#"${line%%[![:space:]]*}"}"
          case "$t" in url=*|url\ =*|url\	=*) [ -n "${t#*=}" ] && return 0 ;; esac
        fi ;;
    esac
  done < "$1/config"
  return 1
}

# Read .git/HEAD in pure Bash; sets _gg_branch and _gg_branch_ok (1 on hit).
gstack_fast_git_branch() {
  _gg_branch="" _gg_branch_ok=0
  [ -n "$1" ] && [ -f "$1/HEAD" ] || return 0
  local hl=""
  IFS= read -r hl < "$1/HEAD" 2>/dev/null || true
  hl="${hl%$'\r'}"
  case "$hl" in
    "ref: refs/heads/.invalid") ;;
    "ref: refs/heads/"*) _gg_branch="${hl#ref: refs/heads/}"; _gg_branch_ok=1 ;;
    "ref: "*) ;;
    *) if [[ "$hl" =~ ^[0-9a-f]{40}$ || "$hl" =~ ^[0-9a-f]{64}$ ]]; then _gg_branch=""; _gg_branch_ok=1; fi ;;
  esac
}

# Warm v2 slug-cache hit when provably identical to gstack-slug. Sets _gg_slug.
gstack_fast_cached_slug() {
  _gg_slug=""
  local gh="$1" common="$2" root="$3"
  [ -z "${GSTACK_PROJECT_SLUG:-}" ] && [ -n "$common" ] && [ -n "$root" ] || return 0
  local sc="$gh/slug-cache/${common//\//_}" sv="" c=""
  [ -f "$sc" ] || return 0
  IFS= read -r sv < "$sc" 2>/dev/null || true
  case "$sv" in v2:?*) c="${sv#v2:}" ;; *) return 0 ;; esac
  gstack_fast_clean_id "$c"; c="$_gf_id"
  case "$c" in ''|.|..) return 0 ;; esac
  # Reject if any .gstack-project marker exists on the ancestor chain, or any
  # stronger project marker exists strictly above _gg_root (nested repo).
  local d="$PWD" depth=0 above=0
  while [ -n "$d" ] && [ "$d" != "/" ] && [ "$depth" -lt 64 ]; do
    [ -e "$d/.gstack-project" ] && return 0
    if [ "$above" -eq 1 ]; then
      if [ -e "$d/.git" ] || [ -f "$d/.project.yaml" ] || [ -f "$d/package.json" ] \
        || [ -f "$d/pyproject.toml" ] || [ -f "$d/Cargo.toml" ] || [ -f "$d/Gemfile" ] || [ -f "$d/go.mod" ]; then
        return 0
      fi
    fi
    [ "$d" = "$root" ] && above=1
    gstack_fast_dirname "$d"
    [ "$_gfd_out" = "$d" ] && break
    d="$_gfd_out"; depth=$((depth + 1))
  done
  gstack_fast_clean_id "${PWD##*/}"
  if [ "$c" = "$_gf_id" ] && [ "$PWD" != "$root" ]; then return 0; fi
  _gg_slug="$c"
}

# Warm REPO_MODE resolution from config override or fresh repo-mode.json cache.
gstack_fast_cached_repo_mode() {
  _gg_repo_mode=""
  local gh="$1" common="$2" cfg_ok="$3" cfg_val="$4" slug="$5"
  [ -n "$common" ] || return 0
  gstack_fast_has_origin "$common" || return 0
  if [ "$cfg_ok" = "1" ] && [ -n "$cfg_val" ] && [ "$cfg_val" != "null" ]; then
    case "$cfg_val" in solo|collaborative|unknown) _gg_repo_mode="$cfg_val" ;; *) _gg_repo_mode="unknown" ;; esac
    return 0
  fi
  if [ -z "$slug" ]; then
    local sc="$gh/slug-cache/${common//\//_}" sv=""
    [ -f "$sc" ] || return 0
    IFS= read -r sv < "$sc" 2>/dev/null || true
    case "$sv" in v2:?*) slug="${sv#v2:}" ;; *) return 0 ;; esac
  fi
  local cf="$gh/projects/$slug/repo-mode.json"
  [ -f "$cf" ] || return 0
  local mt=$(stat -c %Y "$cf" 2>/dev/null || stat -f %m "$cf" 2>/dev/null || echo 0)
  case "$mt" in ''|*[!0-9]*) mt=0 ;; esac
  local now="${EPOCHSECONDS:-$(date +%s)}"
  [ $((now - mt)) -lt 604800 ] || return 0
  local ln="" m=""
  IFS= read -r ln < "$cf" 2>/dev/null || true
  case "$ln" in
    *'"mode":"'*)
      m="${ln#*\"mode\":\"}"
      m="${m%%\"*}"
      case "$m" in solo|collaborative|unknown) _gg_repo_mode="$m" ;; esac ;;
  esac
}

# Touch session marker, prune >120m stale markers, count active (<120m).
# 0 execs for single session; 1 stat call for multi-session (+ rm only if stale).
gstack_fast_sessions() {
  local dir="$1" pid="$2"
  [ -d "$dir" ] || mkdir -p "$dir" 2>/dev/null || true
  : > "$dir/$pid" 2>/dev/null || true
  local files=() f
  for f in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do
    [ -f "$f" ] && files+=("$f")
  done
  if [ "${#files[@]}" -eq 1 ] && [ "${files[0]##*/}" = "$pid" ]; then
    _gfs_count=1
    return 0
  fi
  if [ "${#files[@]}" -eq 0 ]; then
    _gfs_count=0
    return 0
  fi
  local now="${EPOCHSECONDS:-$(date +%s)}" raw=""
  if raw=$(stat -c '%Y %n' "${files[@]}" 2>/dev/null || stat -f '%m %N' "${files[@]}" 2>/dev/null); then
    local fresh=0 stale=() line mt path
    while IFS= read -r line; do
      [ -n "$line" ] || continue
      mt="${line%% *}"
      path="${line#* }"
      case "$mt" in ''|*[!0-9]*) continue ;; esac
      if [ $((now - mt)) -gt 7200 ]; then
        stale+=("$path")
      else
        fresh=$((fresh + 1))
      fi
    done <<< "$raw"
    [ "${#stale[@]}" -gt 0 ] && rm -f "${stale[@]}" 2>/dev/null || true
    _gfs_count="$fresh"
  else
    find "$dir" -mmin +120 -type f -exec rm {} + 2>/dev/null || true
    _gfs_count=$(find "$dir" -mmin -120 -type f 2>/dev/null | wc -l | tr -d ' ')
  fi
}
