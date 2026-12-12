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
    *GSTACK_INSTRUCTION*|SESSION_ID:*|*$'
'SESSION_ID:*) printf '%s\n' "$1" | gstack_fast_sanitize ;;
    *) printf '%s\n' "$1" ;;
  esac
}

# Pure-Bash walk from physical pwd to nearest valid .git (dir or worktree file).
# Sets _gg_root, _gg_local, _gg_common, _gg_phys_pwd (empty outside git or under git env overrides).
gstack_fast_git_discover() {
  _gg_root="" _gg_local="" _gg_common="" _gg_phys_pwd=""
  [ -z "${GIT_DIR:-}" ] && [ -z "${GIT_WORK_TREE:-}" ] && [ -z "${GIT_CEILING_DIRECTORIES:-}" ] && [ -z "${GIT_COMMON_DIR:-}" ] || return 0
  local w="" d=0 gl="" gd="" gc=""
  w=$(pwd -P 2>/dev/null) || w="$PWD"
  _gg_phys_pwd="$w"
  while [ -n "$w" ] && [ "$d" -lt 64 ]; do
    if [ -d "$w/.git" ] && [ -f "$w/.git/HEAD" ]; then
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
          _gg_local=$(cd "$gd" 2>/dev/null && pwd -P) || _gg_local=""
          if [ -z "$_gg_local" ] || [ ! -f "$_gg_local/HEAD" ]; then
            _gg_local=""
            return 0
          fi
          _gg_root="$w"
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
  local line="" in_origin=0 t="" u=""
  [ -n "$1" ] && [ -f "$1/config" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in
      '[remote "origin"]'*) in_origin=1 ;;
      '['*) in_origin=0 ;;
      *)
        if [ "$in_origin" -eq 1 ]; then
          t="${line#"${line%%[![:space:]]*}"}"
          case "$t" in
            url=*|url\ =*|url\	=*)
              u="${t#*=}"
              u="${u#"${u%%[![:space:]]*}"}"
              u="${u%"${u##*[![:space:]]}"}"
              [ -n "$u" ] && return 0
              ;;
          esac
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

# Warm v3+v2 ownership-verified slug-cache hit when provably identical to gstack-slug. Sets _gg_slug.
gstack_fast_cached_slug() {
  _gg_slug=""
  local gh="$1" common="$2" root="$3"
  [ -z "${GSTACK_PROJECT_SLUG:-}" ] && [ -n "$common" ] && [ -n "$root" ] || return 0
  # Linked worktrees and symlinked cwds defer to gstack-slug so main-checkout
  # .gstack-project markers, .former-slugs migration, and logical PWD match.
  [ "$_gg_local" = "$common" ] && [ "$_gg_phys_pwd" = "$PWD" ] || return 0
  # Require a verified v3 entry whose identity matches projects/<slug>/.repo-identity,
  # whose paired v2 entry agrees, and whose checkout config matches cfg: (zero git spawns);
  # long keys (>200 chars) or complex git configs defer to gstack-slug.
  local v3k="$common"
  case "${OSTYPE:-}" in
    msys*|cygwin*)
      case "$v3k" in
        /[A-Za-z]|/[A-Za-z]/*) ;;
        /*) return 0 ;;
      esac ;;
  esac
  v3k="${v3k//%/%25}"
  v3k="${v3k//_/%5f}"
  v3k="${v3k//\//_}"
  [ "${#v3k}" -le 200 ] || return 0
  local v3c="$gh/slug-cache/v3/$v3k" ln="" c="" v3id="" v3cfg="" n=0
  [ -f "$v3c" ] && [ ! -L "$v3c" ] || return 0
  while IFS= read -r ln || [ -n "$ln" ]; do
    n=$((n + 1)); [ "$n" -le 6 ] || break
    ln="${ln%$'\r'}"
    case "$ln" in
      v3:?*) [ -z "$c" ] && c="${ln#v3:}" ;;
      id:remote:?*|id:git:?*|id:dir:?*) [ -z "$v3id" ] && v3id="${ln#id:}" ;;
      cfg:none|cfg:[0-9a-f]*|cfg:c[0-9a-f]*) [ -z "$v3cfg" ] && v3cfg="${ln#cfg:}" ;;
    esac
  done < "$v3c" 2>/dev/null || return 0
  [ -n "$c" ] && [ -n "$v3id" ] || return 0
  gstack_fast_clean_id "$c"; c="$_gf_id"
  case "$c" in ''|.|..) return 0 ;; esac
  local idf="$gh/projects/$c/.repo-identity" owner=""
  [ -d "$gh/projects/$c" ] && [ ! -L "$gh/projects/$c" ] && [ -f "$idf" ] && [ ! -L "$idf" ] || return 0
  IFS= read -r owner < "$idf" 2>/dev/null || true
  owner="${owner%$'\r'}"
  [ "$owner" = "$v3id" ] || return 0
  case "$v3id" in
    git:*)
      case "${OSTYPE:-}" in msys*|cygwin*) return 0 ;; esac
      [ "$v3id" = "git:$common" ] || return 0
      ;;
    dir:*) return 0 ;;
  esac
  # Verify current checkout's [remote "origin"] config still matches v3 cfg: (zero git spawns, <=1 hash fork).
  [ -n "$v3cfg" ] || return 0
  local _gfc_url="" _gfc_in=0 _gfc_inc=0 _gfc_complex=0 _gfc_line="" _gfc_tr="" _gfc_fp="none" _gfc_h="" _gfc_rest="" _gfc_pv="" _gfc_t="" _gfc_ic=0
  local _gfc_inc_re='^\[[[:space:]]*[Ii][Nn][Cc][Ll][Uu][Dd][Ee]([Ii][Ff])?[][[:space:]"]'
  local _gfc_incif_re='^\[[[:space:]]*[Ii][Nn][Cc][Ll][Uu][Dd][Ee][Ii][Ff][][[:space:]"]'
  local _gfc_static_incif_re='^\[[[:space:]]*[Ii][Nn][Cc][Ll][Uu][Dd][Ee][Ii][Ff][[:space:]]+"[Gg][Ii][Tt][Dd][Ii][Rr](/[Ii])?:'
  local -a _gfc_incs=()
  [ -e "$common/config.worktree" ] && _gfc_complex=1
  if [ -f "$common/config" ]; then
    while IFS= read -r _gfc_line || [ -n "$_gfc_line" ]; do
      _gfc_line="${_gfc_line%$'\r'}"
      _gfc_tr="${_gfc_line#"${_gfc_line%%[![:space:]]*}"}"
      _gfc_tr="${_gfc_tr%"${_gfc_tr##*[![:space:]]}"}"
      case "$_gfc_tr" in ""|"#"*|";"*) continue ;; esac
      case "$_gfc_tr" in
        "["*)
          if [[ "$_gfc_tr" =~ $_gfc_inc_re ]]; then
            if [[ "$_gfc_tr" =~ $_gfc_incif_re ]] && ! [[ "$_gfc_tr" =~ $_gfc_static_incif_re ]]; then
              return 0
            fi
            _gfc_complex=1; _gfc_inc=1; _gfc_in=0
            continue
          fi
          _gfc_inc=0
          if [[ "$_gfc_tr" =~ ^\[[[:space:]]*[Rr][Ee][Mm][Oo][Tt][Ee][[:space:]]+\"origin\"[[:space:]]*\] ]]; then
            _gfc_in=1
          else
            _gfc_in=0
          fi
          continue ;;
      esac
      if [ "$_gfc_inc" -eq 1 ]; then
        if [[ "$_gfc_tr" =~ ^[Pp][Aa][Tt][Hh][[:space:]]*=[[:space:]]*(.*)$ ]]; then
          _gfc_pv="${BASH_REMATCH[1]}"
          _gfc_pv="${_gfc_pv#"${_gfc_pv%%[![:space:]]*}"}"
          _gfc_pv="${_gfc_pv%"${_gfc_pv##*[![:space:]]}"}"
          case "$_gfc_pv" in
            \"*) [ "${#_gfc_pv}" -ge 2 ] && [ "${_gfc_pv%\"}" != "$_gfc_pv" ] && _gfc_pv="${_gfc_pv#\"}" && _gfc_pv="${_gfc_pv%\"}" ;;
            *) _gfc_pv="${_gfc_pv%%[[:space:]]#*}"; _gfc_pv="${_gfc_pv%%[[:space:]];*}"; _gfc_pv="${_gfc_pv%"${_gfc_pv##*[![:space:]]}"}" ;;
          esac
          if [ -n "$_gfc_pv" ]; then
            if [ "$_gfc_ic" -lt 4 ]; then _gfc_incs+=("$_gfc_pv"); _gfc_ic=$((_gfc_ic + 1)); else return 0; fi
          fi
        fi
        continue
      fi
      [ "$_gfc_in" -eq 1 ] && [ -z "$_gfc_url" ] || continue
      if [[ "$_gfc_tr" =~ ^[Uu][Rr][Ll][[:space:]]*=[[:space:]]*(.*)$ ]]; then
        _gfc_url="${BASH_REMATCH[1]}"
        _gfc_url="${_gfc_url#"${_gfc_url%%[![:space:]]*}"}"
        _gfc_url="${_gfc_url%"${_gfc_url##*[![:space:]]}"}"
        case "$_gfc_url" in
          \"*) [ "${#_gfc_url}" -ge 2 ] && [ "${_gfc_url%\"}" != "$_gfc_url" ] && _gfc_url="${_gfc_url#\"}" && _gfc_url="${_gfc_url%\"}" ;;
          *) _gfc_url="${_gfc_url%%[[:space:]]#*}"; _gfc_url="${_gfc_url%%[[:space:]];*}"; _gfc_url="${_gfc_url%"${_gfc_url##*[![:space:]]}"}" ;;
        esac
      fi
    done < "$common/config"
  fi
  if [ "$_gfc_complex" -eq 1 ]; then
    local _gfc_nf="" _gfc_nl="" _gfc_nt=""
    local -a _gfc_nfiles=()
    [ -f "$common/config.worktree" ] && _gfc_nfiles+=("$common/config.worktree")
    if [ "${#_gfc_incs[@]}" -gt 0 ]; then
      for _gfc_pv in "${_gfc_incs[@]}"; do
        case "$_gfc_pv" in
          ("~/"*) _gfc_t="${HOME:+${HOME%/}/${_gfc_pv:2}}" ;;
          (/*|[A-Za-z]:/*|[A-Za-z]:\\*) _gfc_t="$_gfc_pv" ;;
          (*) _gfc_t="$common/$_gfc_pv" ;;
        esac
        [ -n "$_gfc_t" ] && [ -f "$_gfc_t" ] && _gfc_nfiles+=("$_gfc_t")
      done
    fi
    if [ "${#_gfc_nfiles[@]}" -gt 0 ]; then
      for _gfc_nf in "${_gfc_nfiles[@]}"; do
        while IFS= read -r _gfc_nl || [ -n "$_gfc_nl" ]; do
          _gfc_nl="${_gfc_nl%$'\r'}"
          _gfc_nt="${_gfc_nl#"${_gfc_nl%%[![:space:]]*}"}"
          _gfc_nt="${_gfc_nt%"${_gfc_nt##*[![:space:]]}"}"
          case "$_gfc_nt" in ""|"#"*|";"*) continue ;; esac
          [[ "$_gfc_nt" =~ $_gfc_inc_re ]] && return 0
        done < "$_gfc_nf" 2>/dev/null
      done
    fi
    if command -v sha256sum >/dev/null 2>&1; then
      read -r _gfc_h _gfc_rest < <(
        {
          [ -f "$common/config" ] && cat "$common/config" 2>/dev/null || true
          printf '\n---worktree---\n'
          [ -f "$common/config.worktree" ] && cat "$common/config.worktree" 2>/dev/null || true
          if [ "${#_gfc_incs[@]}" -gt 0 ]; then
            for _gfc_pv in "${_gfc_incs[@]}"; do
              printf '\n---inc:%s---\n' "$_gfc_pv"
              case "$_gfc_pv" in
                ("~/"*) _gfc_t="${HOME:+${HOME%/}/${_gfc_pv:2}}" ;;
                (/*|[A-Za-z]:/*|[A-Za-z]:\\*) _gfc_t="$_gfc_pv" ;;
                (*) _gfc_t="$common/$_gfc_pv" ;;
              esac
              [ -n "$_gfc_t" ] && [ -f "$_gfc_t" ] && cat "$_gfc_t" 2>/dev/null || true
            done
          fi
        } | sha256sum 2>/dev/null
      )
    elif command -v shasum >/dev/null 2>&1; then
      read -r _gfc_h _gfc_rest < <(
        {
          [ -f "$common/config" ] && cat "$common/config" 2>/dev/null || true
          printf '\n---worktree---\n'
          [ -f "$common/config.worktree" ] && cat "$common/config.worktree" 2>/dev/null || true
          if [ "${#_gfc_incs[@]}" -gt 0 ]; then
            for _gfc_pv in "${_gfc_incs[@]}"; do
              printf '\n---inc:%s---\n' "$_gfc_pv"
              case "$_gfc_pv" in
                ("~/"*) _gfc_t="${HOME:+${HOME%/}/${_gfc_pv:2}}" ;;
                (/*|[A-Za-z]:/*|[A-Za-z]:\\*) _gfc_t="$_gfc_pv" ;;
                (*) _gfc_t="$common/$_gfc_pv" ;;
              esac
              [ -n "$_gfc_t" ] && [ -f "$_gfc_t" ] && cat "$_gfc_t" 2>/dev/null || true
            done
          fi
        } | shasum -a 256 2>/dev/null
      )
    else
      return 0
    fi
    _gfc_h="${_gfc_h#\\}"
    [ "${#_gfc_h}" -ge 15 ] || return 0
    _gfc_fp="c${_gfc_h:0:15}"
  elif [ -n "$_gfc_url" ]; then
    if command -v sha256sum >/dev/null 2>&1; then
      read -r _gfc_h _gfc_rest < <(printf '%s' "$_gfc_url" | sha256sum 2>/dev/null)
    elif command -v shasum >/dev/null 2>&1; then
      read -r _gfc_h _gfc_rest < <(printf '%s' "$_gfc_url" | shasum -a 256 2>/dev/null)
    elif command -v openssl >/dev/null 2>&1; then
      read -r _gfc_h _gfc_rest < <(printf '%s' "$_gfc_url" | openssl dgst -sha256 -r 2>/dev/null)
    else
      return 0
    fi
    _gfc_h="${_gfc_h#\\}"
    _gfc_fp="${_gfc_h:0:16}"
  fi
  [ "$_gfc_fp" = "$v3cfg" ] || return 0
  local sc="$gh/slug-cache/${common//\//_}" sv=""
  [ -f "$sc" ] || return 0
  IFS= read -r sv < "$sc" 2>/dev/null || true
  [ "${sv%$'\r'}" = "v2:$c" ] || return 0
  # If a pre-#2767 pwd-keyed cache exists and disagrees, defer to gstack-slug
  # so .former-slugs registration and legacy-cache healing run.
  local lsc="$gh/slug-cache/${PWD//\//_}" lsv=""
  if [ "$lsc" != "$sc" ] && [ -f "$lsc" ]; then
    IFS= read -r lsv < "$lsc" 2>/dev/null || true
    [ "${lsv%$'\r'}" = "v2:$c" ] || return 0
  fi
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
  [ -z "${GIT_CONFIG_PARAMETERS:-}" ] && [ -n "$common" ] || return 0
  gstack_fast_has_origin "$common" || return 0
  if [ "$cfg_ok" = "1" ] && [ -n "$cfg_val" ] && [ "$cfg_val" != "null" ]; then
    case "$cfg_val" in solo|collaborative|unknown) _gg_repo_mode="$cfg_val" ;; *) _gg_repo_mode="unknown" ;; esac
    return 0
  fi
  [ -z "${GSTACK_PROJECT_SLUG:-}" ] && [ -n "$slug" ] || return 0
  local cf="$gh/projects/$slug/repo-mode.json"
  [ -f "$cf" ] || return 0
  local mt
  mt=$(stat -c %Y "$cf" 2>/dev/null || stat -f %m "$cf" 2>/dev/null || echo 0)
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
# 0 execs for single session; 1 timestamp-only stat for multi-session (+ rm if stale).
gstack_fast_sessions() {
  local dir="$1" pid="$2"
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  [ -d "$dir" ] || mkdir -p "$dir" 2>/dev/null || true
  local now="${EPOCHSECONDS:-$(date +%s)}"
  if [ ! -L "$dir/$pid" ] && [ -s "$dir/$pid" ]; then
    local pmt=""
    pmt=$(stat -c '%Y' "$dir/$pid" 2>/dev/null || stat -f '%m' "$dir/$pid" 2>/dev/null || echo "")
    case "$pmt" in
      ''|*[!0-9]*) find "$dir" -maxdepth 1 -name "$pid" -mmin +120 -type f -exec rm -f -- {} + 2>/dev/null || true ;;
      *) [ $((now - pmt)) -gt 7200 ] && rm -f -- "$dir/$pid" 2>/dev/null || true ;;
    esac
  fi
  if [ -L "$dir/$pid" ] || [ -s "$dir/$pid" ]; then
    touch "$dir/$pid" 2>/dev/null || true
  else
    : > "$dir/$pid" 2>/dev/null || true
  fi
  local files=() f
  for f in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do
    [ ! -L "$f" ] && [ -f "$f" ] && files+=("$f")
  done
  if [ "${#files[@]}" -eq 1 ] && [ "${files[0]##*/}" = "$pid" ]; then
    _gfs_count=1
    return 0
  fi
  if [ "${#files[@]}" -eq 0 ]; then
    _gfs_count=0
    return 0
  fi
  local raw=""
  if raw=$(stat -c '%Y' "${files[@]}" 2>/dev/null || stat -f '%m' "${files[@]}" 2>/dev/null); then
    local fresh=0 stale=() idx=0 mt=""
    while IFS= read -r mt; do
      [ -n "$mt" ] || continue
      case "$mt" in ''|*[!0-9]*) idx=-1; break ;; esac
      if [ "$idx" -ge "${#files[@]}" ]; then idx=-1; break; fi
      if [ $((now - mt)) -gt 7200 ]; then
        stale+=("${files[$idx]}")
      else
        fresh=$((fresh + 1))
      fi
      idx=$((idx + 1))
    done <<< "$raw"
    if [ "$idx" -eq "${#files[@]}" ]; then
      [ "${#stale[@]}" -gt 0 ] && rm -f -- "${stale[@]}" 2>/dev/null || true
      _gfs_count="$fresh"
      return 0
    fi
  fi
  find "$dir" -mmin +120 -type f -exec rm -f -- {} + 2>/dev/null || true
  _gfs_count=$(find "$dir" -mmin -120 -type f 2>/dev/null | wc -l | tr -d ' ')
}
