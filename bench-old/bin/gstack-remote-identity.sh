# shellcheck shell=bash
# gstack-remote-identity.sh — the one bash owner of git-remote project identity
# (twin of lib/remote-identity.ts; test/remote-identity-vectors.test.ts runs both
# against the golden vectors in test/fixtures/remote-identity-vectors.json, so
# the two can never disagree on a canonical remote or a slug). Sourced, never
# executed: bin/gstack-slug and browse/bin/remote-slug source it. bash 3.2 safe.
#
# Canonical remote (#3003): one spelling per repository, whichever way it was
# cloned. Hosted remotes (scheme://… or scp-like host:path) become
# "<host>/<seg>/<seg>…": host lowercased (ASCII, locale-independent), userinfo,
# credentials and port dropped, one trailing ".git" and stray slashes removed,
# then host-specific normalization BEFORE segments are counted:
#   - Azure DevOps: ssh "v3/" prefix and https "_git" dropped, ssh.dev.azure.com
#     and *.visualstudio.com folded to dev.azure.com/<org>/<project>/<repo>.
#   - Bitbucket Server: a leading "scm/" (https only spelling) dropped.
# Local remotes (absolute/relative paths, file://) keep their path as identity.
#
# Slug: a hosted remote with 3+ segments (GitLab nested groups, Azure DevOps)
# files under "<last-two>-<first 16 hex of sha256(canonical)>" so a/product/repo
# and b/product/repo stop sharing projects/product-repo/. Everything else (all
# 2-segment remotes, i.e. all of GitHub, and local paths) keeps the legacy
# last-two parse byte-for-byte, so no existing bucket moves.

# _gri_lower_into — ASCII lowercase into _gri_lo, locale-independent (zero forks on bash 4+).
_gri_lower_into() {
  if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
    local LC_ALL=C
    _gri_lo="${1,,}"
  else
    _gri_lo=$(printf '%s' "$1" | LC_ALL=C tr 'A-Z' 'a-z')
  fi
}

# _gri_lower — ASCII lowercase, locale-independent.
_gri_lower() { _gri_lower_into "$1"; printf '%s' "$_gri_lo"; }

# gstack_sha256_16 <string> — first 16 hex chars of sha256, portable.
gstack_sha256_16() {
  _gri_digest=""
  if command -v sha256sum >/dev/null 2>&1; then
    _gri_digest=$(printf '%s' "$1" | sha256sum 2>/dev/null)
  elif command -v shasum >/dev/null 2>&1; then
    _gri_digest=$(printf '%s' "$1" | shasum -a 256 2>/dev/null)
  elif command -v openssl >/dev/null 2>&1; then
    _gri_digest=$(printf '%s' "$1" | openssl dgst -sha256 -r 2>/dev/null)
  fi
  _gri_digest="${_gri_digest%% *}"
  _gri_digest="${_gri_digest#\\}"
  _gri_lower_into "${_gri_digest//[^0-9a-fA-F]/}"
  _gri_digest="${_gri_lo:0:16}"
  printf '%s' "$_gri_digest"
}

# _gri_legacy_remote_slug_into <url> — sets _gri_l (zero forks, byte-identical to pre-#3003 parse).
_gri_legacy_remote_slug_into() {
  local LC_ALL=C _s="${1%.git}"
  if [[ "$_s" =~ ^.*[:/]([^/]+)/([^/]+)$ ]]; then
    _s="${BASH_REMATCH[1]}-${BASH_REMATCH[2]}"
  fi
  _gri_l="${_s//[^a-zA-Z0-9._-]/}"
  case "$_gri_l" in ""|.|..) _gri_l="" ;; esac
}

# gstack_legacy_remote_slug <url> — the pre-#3003 parse, kept byte-identical:
# strip ONE trailing ".git", keep the last two path segments as owner-repo
# (sed's no-match passthrough leaves the stripped URL itself), sanitize, and
# reject degenerate results ("", ".", "..").
gstack_legacy_remote_slug() {
  _gri_legacy_remote_slug_into "$1"
  printf '%s' "$_gri_l"
}

# gstack_canonical_remote <url> — sets:
#   _gri_canon   canonical identity string ("" when the url is empty)
#   _gri_hosted  1 for host-bearing remotes, 0 for local paths
#   _gri_nseg    number of path segments after normalization (hosted only)
#   _gri_last2   "<second-to-last>-<last>" segment pair (hosted, nseg >= 2)
gstack_canonical_remote() {
  _gri_url="${1//$'\r'/}"
  _gri_url="${_gri_url//$'\n'/}"
  _gri_canon=""; _gri_hosted=0; _gri_nseg=0; _gri_last2=""
  [ -n "$_gri_url" ] || return 0
  _gri_host=""; _gri_path=""; _gri_scheme=""
  if [[ "$_gri_url" =~ ^([A-Za-z][A-Za-z0-9+.-]*)://(.*)$ ]]; then
    _gri_lower_into "${BASH_REMATCH[1]}"; _gri_scheme="$_gri_lo"
    _gri_rest="${BASH_REMATCH[2]}"
    if [ "$_gri_scheme" != "file" ]; then
      _gri_auth="${_gri_rest%%/*}"
      if [ "$_gri_auth" = "$_gri_rest" ]; then _gri_path=""; else _gri_path="${_gri_rest#*/}"; fi
      _gri_auth="${_gri_auth##*@}"
      if [[ "$_gri_auth" =~ ^(\[[^]]*\]) ]]; then
        _gri_host="${BASH_REMATCH[1]}"
      else
        _gri_host="${_gri_auth%%:*}"
      fi
      _gri_hosted=1
    else
      _gri_path="$_gri_rest"
    fi
  elif ! [[ "$_gri_url" =~ ^[A-Za-z]:([/\\]|$) ]] && [[ "$_gri_url" =~ ^([^/:]+):(.*)$ ]]; then
    _gri_host="${BASH_REMATCH[1]##*@}"
    _gri_path="${BASH_REMATCH[2]}"
    _gri_hosted=1
  else
    _gri_path="$_gri_url"
  fi

  if [ "$_gri_hosted" -eq 0 ]; then
    while [ "${#_gri_path}" -gt 1 ] && [ "${_gri_path%/}" != "$_gri_path" ]; do _gri_path="${_gri_path%/}"; done
    _gri_path="${_gri_path%.git}"
    while [ "${#_gri_path}" -gt 1 ] && [ "${_gri_path%/}" != "$_gri_path" ]; do _gri_path="${_gri_path%/}"; done
    _gri_canon="$_gri_path"
    return 0
  fi

  _gri_lower_into "$_gri_host"; _gri_host="$_gri_lo"
  while [ "${_gri_path%/}" != "$_gri_path" ]; do _gri_path="${_gri_path%/}"; done
  _gri_path="${_gri_path%.git}"
  _gri_segs=()
  _gri_rem="$_gri_path"
  while [ -n "$_gri_rem" ]; do
    _gri_s="${_gri_rem%%/*}"
    if [ "$_gri_s" = "$_gri_rem" ]; then _gri_rem=""; else _gri_rem="${_gri_rem#*/}"; fi
    if [ -n "$_gri_s" ]; then _gri_segs[${#_gri_segs[@]}]="$_gri_s"; fi
  done

  case "$_gri_host" in
    ssh.dev.azure.com|vs-ssh.visualstudio.com)
      if [ "${#_gri_segs[@]}" -gt 0 ] && [ "${_gri_segs[0]}" = "v3" ]; then _gri_segs=("${_gri_segs[@]:1}"); fi
      _gri_host="dev.azure.com" ;;
    dev.azure.com) ;;
    *.visualstudio.com)
      if [ "${#_gri_segs[@]}" -gt 0 ] && [ "${_gri_segs[0]}" = "DefaultCollection" ]; then _gri_segs=("${_gri_segs[@]:1}"); fi
      _gri_segs=("${_gri_host%%.*}" ${_gri_segs[@]+"${_gri_segs[@]}"})
      _gri_host="dev.azure.com" ;;
    *)
      if [ "${#_gri_segs[@]}" -ge 3 ] && [ "${_gri_segs[0]}" = "scm" ]; then _gri_segs=("${_gri_segs[@]:1}"); fi ;;
  esac
  if [ "$_gri_host" = "dev.azure.com" ]; then
    _gri_kept=()
    for _gri_s in ${_gri_segs[@]+"${_gri_segs[@]}"}; do
      [ "$_gri_s" = "_git" ] || _gri_kept[${#_gri_kept[@]}]="$_gri_s"
    done
    _gri_segs=(${_gri_kept[@]+"${_gri_kept[@]}"})
  fi

  _gri_nseg=${#_gri_segs[@]}
  _gri_canon="$_gri_host"
  for _gri_s in ${_gri_segs[@]+"${_gri_segs[@]}"}; do _gri_canon="$_gri_canon/$_gri_s"; done
  if [ "$_gri_nseg" -ge 2 ]; then
    _gri_last2="${_gri_segs[$((_gri_nseg - 2))]}-${_gri_segs[$((_gri_nseg - 1))]}"
  fi
  return 0
}

# gstack_remote_slug <url> — sets _gri_slug (the project slug for this remote,
# "" when degenerate) and _gri_legacy_slug (the pre-#3003 slug). The two differ
# only for hosted remotes with 3+ segments.
gstack_remote_slug() {
  gstack_canonical_remote "$1"
  _gri_legacy_remote_slug_into "$1"
  _gri_legacy_slug="$_gri_l"
  _gri_slug="$_gri_legacy_slug"
  if [ "$_gri_hosted" -eq 1 ] && [ "$_gri_nseg" -ge 3 ]; then
    _gri_hash=$(gstack_sha256_16 "$_gri_canon")
    if [ "${#_gri_hash}" -eq 16 ]; then
      local LC_ALL=C _raw="${_gri_last2}-${_gri_hash}"
      _gri_slug="${_raw//[^a-zA-Z0-9._-]/}"
    fi
  fi
  return 0
}

# _gri_norm_path <path> — POSIX/MSYS form, no trailing slash (except "/").
# Sets _gri_np. Twin of lib/remote-identity.ts's normalizeIdentityPath.
_gri_norm_path() {
  _gri_np="$1"
  [ -n "$_gri_np" ] || return 0
  case "${OSTYPE:-}" in
    msys*|cygwin*)
      _gri_np="${_gri_np//\\//}"
      case "$_gri_np" in
        /[A-Za-z]|/[A-Za-z]/*|[A-Za-z]:*) ;;
        /*)
          if command -v cygpath >/dev/null 2>&1; then
            _gri_cp=$(cygpath -m "$_gri_np" 2>/dev/null) && [ -n "$_gri_cp" ] && _gri_np="$_gri_cp"
          fi ;;
      esac ;;
  esac
  case "$_gri_np" in [A-Za-z]:\\*) _gri_np="${_gri_np//\\//}" ;; esac
  if [[ "$_gri_np" =~ ^([A-Za-z]):(/.*)$ ]]; then
    _gri_lower_into "${BASH_REMATCH[1]}"
    _gri_np="/$_gri_lo${BASH_REMATCH[2]}"
  fi
  while [ "${#_gri_np}" -gt 1 ] && [ "${_gri_np%/}" != "$_gri_np" ]; do _gri_np="${_gri_np%/}"; done
  return 0
}

# _gri_resolve_rel <base> <rel> — lexical path normalization when resolving a
# relative local remote path (matches Node's path.resolve without needing the
# target to exist on disk). Sets _gri_rr.
_gri_resolve_rel() {
  local base="$1" rel="$2" combined="" seg=""
  _gri_norm_path "$base"; base="$_gri_np"
  combined="$base/$rel"
  local out=() rem="$combined"
  while [ -n "$rem" ]; do
    seg="${rem%%/*}"
    if [ "$seg" = "$rem" ]; then rem=""; else rem="${rem#*/}"; fi
    case "$seg" in
      ""|.) continue ;;
      ..)
        if [ "${#out[@]}" -gt 0 ]; then
          if [ "${#out[@]}" -eq 1 ]; then out=(); else out=("${out[@]:0:$((${#out[@]} - 1))}"); fi
        fi ;;
      *) out[${#out[@]}]="$seg" ;;
    esac
  done
  _gri_rr=""
  for seg in ${out[@]+"${out[@]}"}; do _gri_rr="$_gri_rr/$seg"; done
  [ -n "$_gri_rr" ] || _gri_rr="/"
}

# gstack_remote_identity <url> [remote_root] — sets _gri_identity to
# "remote:<canonical>" (credential- and port-free). Twin of remoteIdentity.
gstack_remote_identity() {
  gstack_canonical_remote "$1"
  _gri_identity=""
  [ -n "$_gri_canon" ] || return 0
  if [ "$_gri_hosted" -eq 1 ]; then
    _gri_identity="remote:$_gri_canon"
    return 0
  fi
  local p="${_gri_canon//\\//}" root="${2:-}"
  if [ -n "$root" ] && [[ "$p" != /* ]] && ! [[ "$p" =~ ^[A-Za-z]:/ ]]; then
    _gri_resolve_rel "$root" "$p"
    p="$_gri_rr"
  fi
  _gri_norm_path "$p"; p="$_gri_np"
  while [ "${#p}" -gt 1 ] && [ "${p%/}" != "$p" ]; do p="${p%/}"; done
  [ -n "$p" ] && _gri_identity="remote:$p"
  return 0
}

# gstack_collision_slug <base_slug> <identity> [attempt] — sets _gri_collision_slug
# to "<base>-<8hex>" (attempt 0), "<base>-<16hex>" (attempt 1), or
# "<base>-<16hex>-<attempt>". Twin of lib/remote-identity.ts's collisionSlug.
gstack_collision_slug() {
  local base="$1" id="$2" att="${3:-0}" h="" raw=""
  _gri_collision_slug=""
  h=$(gstack_sha256_16 "$id")
  [ "${#h}" -eq 16 ] || return 1
  if [ "$att" -le 0 ]; then
    raw="${base}-${h:0:8}"
  elif [ "$att" -eq 1 ]; then
    raw="${base}-${h}"
  else
    raw="${base}-${h}-${att}"
  fi
  local LC_ALL=C
  _gri_collision_slug="${raw//[^a-zA-Z0-9._-]/}"
  return 0
}

# gstack_git_config_origin <common_dir> — pure-bash reader for [remote "origin"]
# url in <common_dir>/config (zero git spawns). Sets _gri_cfg_status (ok|none|complex)
# and _gri_cfg_origin. Twin of lib/remote-identity.ts's readGitConfigOrigin.
_gri_hash_stream_16() {
  local h="" rest=""
  if command -v sha256sum >/dev/null 2>&1; then
    read -r h rest < <(sha256sum 2>/dev/null)
  elif command -v shasum >/dev/null 2>&1; then
    read -r h rest < <(shasum -a 256 2>/dev/null)
  elif command -v openssl >/dev/null 2>&1; then
    read -r h rest < <(openssl dgst -sha256 -r 2>/dev/null)
  fi
  h="${h#\\}"
  _gri_hs_out="${h:0:16}"
}

_gri_file_has_include() {
  local f="$1" l="" t="" _re='^\[[[:space:]]*[Ii][Nn][Cc][Ll][Uu][Dd][Ee]([Ii][Ff])?[][[:space:]"]'
  [ -f "$f" ] || return 1
  while IFS= read -r l || [ -n "$l" ]; do
    l="${l%$'\r'}"
    t="${l#"${l%%[![:space:]]*}"}"
    t="${t%"${t##*[![:space:]]}"}"
    case "$t" in ""|"#"*|";"*) continue ;; esac
    [[ "$t" =~ $_re ]] && return 0
  done < "$f" 2>/dev/null
  return 1
}

gstack_git_config_origin() {
  local cdir="$1" line="" trimmed="" in_origin=0 in_inc=0 saw_complex=0 saw_dynamic=0 val="" pval="" inc_cnt=0 target=""
  local _inc_re='^\[[[:space:]]*[Ii][Nn][Cc][Ll][Uu][Dd][Ee]([Ii][Ff])?[][[:space:]"]'
  local _incif_re='^\[[[:space:]]*[Ii][Nn][Cc][Ll][Uu][Dd][Ee][Ii][Ff][][[:space:]"]'
  local _static_incif_re='^\[[[:space:]]*[Ii][Nn][Cc][Ll][Uu][Dd][Ee][Ii][Ff][[:space:]]+"[Gg][Ii][Tt][Dd][Ii][Rr](/[Ii])?:'
  local -a inc_paths=()
  _gri_cfg_status="none"
  _gri_cfg_origin=""
  _gri_cfg_complex_fp=""
  [ -n "$cdir" ] || return 0
  if [ -e "$cdir/config.worktree" ]; then
    saw_complex=1
  fi
  if [ -f "$cdir/config" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      line="${line%$'\r'}"
      trimmed="${line#"${line%%[![:space:]]*}"}"
      trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
      case "$trimmed" in
        ""|"#"*|";"*) continue ;;
      esac
      case "$trimmed" in
        "["*)
          if [[ "$trimmed" =~ $_inc_re ]]; then
            saw_complex=1; in_inc=1; in_origin=0
            if [[ "$trimmed" =~ $_incif_re ]] && ! [[ "$trimmed" =~ $_static_incif_re ]]; then
              saw_dynamic=1
            fi
            continue
          fi
          in_inc=0
          if [[ "$trimmed" =~ ^\[[[:space:]]*[Rr][Ee][Mm][Oo][Tt][Ee][[:space:]]+\"origin\"[[:space:]]*\] ]]; then
            in_origin=1
          else
            in_origin=0
          fi
          continue ;;
      esac
      if [ "$in_inc" -eq 1 ]; then
        if [[ "$trimmed" =~ ^[Pp][Aa][Tt][Hh][[:space:]]*=[[:space:]]*(.*)$ ]]; then
          pval="${BASH_REMATCH[1]}"
          pval="${pval#"${pval%%[![:space:]]*}"}"
          pval="${pval%"${pval##*[![:space:]]}"}"
          case "$pval" in
            \"*) [ "${#pval}" -ge 2 ] && [ "${pval%\"}" != "$pval" ] && pval="${pval#\"}" && pval="${pval%\"}" ;;
            *) pval="${pval%%[[:space:]]#*}"; pval="${pval%%[[:space:]];*}"; pval="${pval%"${pval##*[![:space:]]}"}" ;;
          esac
          if [ -n "$pval" ]; then
            if [ "$inc_cnt" -lt 4 ]; then
              inc_paths+=("$pval")
              inc_cnt=$((inc_cnt + 1))
            else
              saw_dynamic=1
            fi
          fi
        fi
        continue
      fi
      [ "$in_origin" -eq 1 ] && [ -z "$_gri_cfg_origin" ] || continue
      if [[ "$trimmed" =~ ^[Uu][Rr][Ll][[:space:]]*=[[:space:]]*(.*)$ ]]; then
        val="${BASH_REMATCH[1]}"
        val="${val#"${val%%[![:space:]]*}"}"
        val="${val%"${val##*[![:space:]]}"}"
        case "$val" in
          \"*) [ "${#val}" -ge 2 ] && [ "${val%\"}" != "$val" ] && val="${val#\"}" && val="${val%\"}" ;;
          *) val="${val%%[[:space:]]#*}"; val="${val%%[[:space:]];*}"; val="${val%"${val##*[![:space:]]}"}" ;;
        esac
        if [ -n "$val" ]; then
          _gri_cfg_origin="$val"
          _gri_cfg_status="ok"
        fi
      fi
    done < "$cdir/config"
  fi
  if [ "$saw_complex" -eq 1 ]; then
    _gri_cfg_status="complex"
    _gri_cfg_origin=""
    if [ "$saw_dynamic" -eq 0 ] && [ -f "$cdir/config.worktree" ] && _gri_file_has_include "$cdir/config.worktree"; then
      saw_dynamic=1
    fi
    if [ "$saw_dynamic" -eq 0 ] && [ "${#inc_paths[@]}" -gt 0 ]; then
      for pval in "${inc_paths[@]}"; do
        case "$pval" in
          ("~/"*) target="${HOME:+${HOME%/}/${pval:2}}" ;;
          (/*|[A-Za-z]:/*|[A-Za-z]:\\*) target="$pval" ;;
          (*) target="$cdir/$pval" ;;
        esac
        if [ -n "$target" ] && _gri_file_has_include "$target"; then
          saw_dynamic=1
          break
        fi
      done
    fi
    [ "$saw_dynamic" -eq 1 ] && return 0
    _gri_hash_stream_16 < <(
      [ -f "$cdir/config" ] && cat "$cdir/config" 2>/dev/null || true
      printf '\n---worktree---\n'
      [ -f "$cdir/config.worktree" ] && cat "$cdir/config.worktree" 2>/dev/null || true
      if [ "${#inc_paths[@]}" -gt 0 ]; then
        for pval in "${inc_paths[@]}"; do
          printf '\n---inc:%s---\n' "$pval"
          case "$pval" in
            ("~/"*) target="${HOME:+${HOME%/}/${pval:2}}" ;;
            (/*|[A-Za-z]:/*|[A-Za-z]:\\*) target="$pval" ;;
            (*) target="$cdir/$pval" ;;
          esac
          [ -n "$target" ] && [ -f "$target" ] && cat "$target" 2>/dev/null || true
        done
      fi
    )
    if [ "${#_gri_hs_out}" -ge 15 ]; then
      _gri_cfg_complex_fp="c${_gri_hs_out:0:15}"
    fi
  fi
  return 0
}

# gstack_origin_cfg_fp <common_dir> — sets _gri_cfg_fp to 16-char fingerprint
# (16-hex sha256 of first origin url, c<15hex> for complex config, "none", or "").
gstack_origin_cfg_fp() {
  _gri_cfg_fp=""
  gstack_git_config_origin "$1"
  case "$_gri_cfg_status" in
    none) _gri_cfg_fp="none" ;;
    ok) _gri_cfg_fp=$(gstack_sha256_16 "$_gri_cfg_origin") ;;
    complex) _gri_cfg_fp="$_gri_cfg_complex_fp" ;;
    *) _gri_cfg_fp="" ;;
  esac
  return 0
}
