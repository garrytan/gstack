#!/usr/bin/env sh
# Idempotent gstack bootstrapper and freshness guard for Vorflux sandboxes.
#
# Clones or fast-forwards garrytan/gstack on main (refusing dirty or diverged
# checkouts cleanly; auto-fast-forwarding checkouts >24h old), verifies Bun
# against .bun-version / package.json engines.bun (>=1.4.2) with safe upgrade
# when stale, and prints the Vorflux environment exports (including PATH when
# the selected Bun lives ahead of a stale system binary).
#
# Usage:
#   sh vorflux/install.sh [options]
#
# Options:
#   --dry-run          Show clone/fast-forward, Bun, and env actions without mutating anything
#   --check            Read-only health check (exits non-zero if missing, dirty, diverged, stale, or Bun too old)
#   --dir <path>       Target gstack checkout directory (default: $HOME/.local/share/gstack)
#   --repo <url>       Git remote URL (default: https://github.com/garrytan/gstack.git)
#   --branch <name>    Branch to track (default: main)
#   --no-upgrade-bun   Report stale Bun instead of running the Bun installer
#   --env              Print Vorflux export lines (and PATH adjustment when needed) and exit 0
#   -h, --help         Show this help text
set -eu

GSTACK_BUN_CONFIG=/dev/null; case "${OSTYPE:-}" in msys*|cygwin*) if command -v cygpath >/dev/null 2>&1; then GSTACK_BUN_CONFIG=NUL; fi ;; esac

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SCRIPT_REPO=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)

DEFAULT_REPO="https://github.com/garrytan/gstack.git"
DEFAULT_BRANCH="main"
DEFAULT_MIN_BUN="1.4.2"
STALE_SECONDS="${VORFLUX_STALE_SECONDS:-86400}"

DIR="${GSTACK_DIR:-$HOME/.local/share/gstack}"
REPO="${GSTACK_REPO:-$DEFAULT_REPO}"
BRANCH="${GSTACK_BRANCH:-$DEFAULT_BRANCH}"
DRY_RUN=0
CHECK_ONLY=0
UPGRADE_BUN=1
ENV_ONLY=0

usage() {
  printf '%s\n' \
    'Usage: sh vorflux/install.sh [options]' \
    '' \
    'Bootstrap or refresh gstack inside a Vorflux sandbox.' \
    '' \
    'Options:' \
    '  --dry-run          Print planned git, Bun, and env actions without modifying disk' \
    '  --check            Read-only status check (exits 1 if missing, dirty, diverged, stale, or Bun too old)' \
    '  --dir <path>       Target gstack checkout directory (default: $HOME/.local/share/gstack)' \
    '  --repo <url>       Repository URL to clone (default: https://github.com/garrytan/gstack.git)' \
    '  --branch <name>    Branch to track (default: main)' \
    '  --no-upgrade-bun   Skip automatic Bun upgrade when sandbox Bun is stale' \
    '  --env              Print GSTACK_HOST, GSTACK_PREGATE_CI_CARRY, and any required Bun PATH export' \
    '  -h, --help         Show this help message'
}

die() {
  printf 'vorflux-install: %s\n' "$*" >&2
  exit 1
}

die_usage() {
  printf 'vorflux-install: %s\n' "$*" >&2
  printf 'Run with --help for usage.\n' >&2
  exit 2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --check)
      CHECK_ONLY=1
      shift
      ;;
    --dir)
      [ "$#" -ge 2 ] && [ -n "$2" ] || die_usage "--dir requires a path"
      DIR="$2"
      shift 2
      ;;
    --dir=*)
      DIR="${1#--dir=}"
      [ -n "$DIR" ] || die_usage "--dir requires a path"
      shift
      ;;
    --repo)
      [ "$#" -ge 2 ] && [ -n "$2" ] || die_usage "--repo requires a URL"
      REPO="$2"
      shift 2
      ;;
    --repo=*)
      REPO="${1#--repo=}"
      [ -n "$REPO" ] || die_usage "--repo requires a URL"
      shift
      ;;
    --branch)
      [ "$#" -ge 2 ] && [ -n "$2" ] || die_usage "--branch requires a branch name"
      BRANCH="$2"
      shift 2
      ;;
    --branch=*)
      BRANCH="${1#--branch=}"
      [ -n "$BRANCH" ] || die_usage "--branch requires a branch name"
      shift
      ;;
    --no-upgrade-bun)
      UPGRADE_BUN=0
      shift
      ;;
    --env)
      ENV_ONLY=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die_usage "unknown option: $1"
      ;;
  esac
done

# Strip non-version prefix (>=, ^, ~, v, whitespace) to extract MAJOR.MINOR.PATCH.
normalize_semver() {
  printf '%s\n' "$1" | awk '
    match($0, /[0-9]+\.[0-9]+\.[0-9]+/) {
      print substr($0, RSTART, RLENGTH);
      exit;
    }
  '
}

# Compare semver $1 against $2. Prints -1, 0, or 1; returns 1 on invalid input.
semver_cmp() {
  sc_a=$(normalize_semver "$1")
  sc_b=$(normalize_semver "$2")
  [ -n "$sc_a" ] && [ -n "$sc_b" ] || return 1
  awk -v a="$sc_a" -v b="$sc_b" -v raw_a="$1" -v raw_b="$2" '
    BEGIN {
      split(a, av, ".");
      split(b, bv, ".");
      for (i = 1; i <= 3; i++) {
        ai = (av[i] == "" ? 0 : av[i] + 0);
        bi = (bv[i] == "" ? 0 : bv[i] + 0);
        if (ai > bi) { print 1; exit 0; }
        if (ai < bi) { print -1; exit 0; }
      }
      pre_a = "";
      pre_b = "";
      if (match(raw_a, /[0-9]+\.[0-9]+\.[0-9]+-[0-9A-Za-z.-]+/)) {
        t = substr(raw_a, RSTART, RLENGTH);
        sub(/^[0-9]+\.[0-9]+\.[0-9]+-/, "", t);
        pre_a = t;
      }
      if (match(raw_b, /[0-9]+\.[0-9]+\.[0-9]+-[0-9A-Za-z.-]+/)) {
        t = substr(raw_b, RSTART, RLENGTH);
        sub(/^[0-9]+\.[0-9]+\.[0-9]+-/, "", t);
        pre_b = t;
      }
      if (pre_a == "" && pre_b == "") { print 0; exit 0; }
      if (pre_a == "") { print 1; exit 0; }
      if (pre_b == "") { print -1; exit 0; }
      na = split(pre_a, pa, ".");
      nb = split(pre_b, pb, ".");
      n = (na > nb ? na : nb);
      for (i = 1; i <= n; i++) {
        if (i > na) { print -1; exit 0; }
        if (i > nb) { print 1; exit 0; }
        if (pa[i] == pb[i]) continue;
        a_num = (pa[i] ~ /^[0-9]+$/);
        b_num = (pb[i] ~ /^[0-9]+$/);
        if (a_num && b_num) {
          print ((pa[i] + 0) > (pb[i] + 0) ? 1 : -1);
          exit 0;
        }
        if (a_num != b_num) {
          print (a_num ? -1 : 1);
          exit 0;
        }
        print (pa[i] > pb[i] ? 1 : -1);
        exit 0;
      }
      print 0;
      exit 0;
    }
  '
}

# Return 0 if semver $1 >= $2, 1 otherwise.
semver_gte() {
  sg_cmp=$(semver_cmp "$1" "$2" 2>/dev/null) || return 1
  [ "$sg_cmp" -ge 0 ]
}

# Return 0 if semver $1 > $2, 1 otherwise.
semver_gt() {
  sg_cmp=$(semver_cmp "$1" "$2" 2>/dev/null) || return 1
  [ "$sg_cmp" -gt 0 ]
}

bun_version_of() {
  bv_cand="$1"
  [ -f "$bv_cand" ] && [ -x "$bv_cand" ] || return 1
  "$bv_cand" --version 2>/dev/null | head -n 1 | tr -d '\r'
}

# Return 0 if candidate path $1 lives inside the managed Bun store $2.
is_managed_bun_path() {
  imp_cand="$1"
  imp_root="${2%/}"
  [ -n "$imp_cand" ] && [ -n "$imp_root" ] || return 1
  case "$imp_cand" in
    "$imp_root"/*) return 0 ;;
  esac
  if [ -d "$imp_root" ]; then
    imp_root_real=$(CDPATH= cd -- "$imp_root" 2>/dev/null && pwd -P || true)
    imp_cand_dir=$(dirname -- "$imp_cand")
    imp_cand_real=$(CDPATH= cd -- "$imp_cand_dir" 2>/dev/null && pwd -P || true)
    if [ -n "$imp_root_real" ] && [ -n "$imp_cand_real" ]; then
      case "$imp_cand_real" in
        "$imp_root_real"|"$imp_root_real"/*) return 0 ;;
      esac
    fi
  fi
  return 1
}

# Find the first executable bun on PATH outside the managed Bun store $1.
find_first_user_bun_on_path() {
  ffu_root="$1"
  ffu_rest="${PATH:-}"
  while [ -n "$ffu_rest" ]; do
    case "$ffu_rest" in
      *:*)
        ffu_dir="${ffu_rest%%:*}"
        ffu_rest="${ffu_rest#*:}"
        ;;
      *)
        ffu_dir="$ffu_rest"
        ffu_rest=""
        ;;
    esac
    [ -z "$ffu_dir" ] && ffu_dir="."
    ffu_cand="${ffu_dir%/}/bun"
    if [ -f "$ffu_cand" ] && [ -x "$ffu_cand" ]; then
      if ! is_managed_bun_path "$ffu_cand" "$ffu_root"; then
        printf '%s' "$ffu_cand"
        return 0
      fi
    fi
  done
  return 1
}

# Select the best Bun meeting $1 (required semver):
#   0. Explicit GSTACK_BUN_BIN override.
#   1. Existing user/system Bun (PATH outside managed store, $BUN_INSTALL/bin,
#      $HOME/.bun/bin, $HOME/.local/bin), picking the highest valid >= $1 and
#      breaking ties in favor of the active PATH binary.
#   2. Managed fallback store ($GSTACK_BUN_TOOL_ROOT or ~/.local/share/gstack-bun),
#      consulted only when no existing user/system Bun meets $1, picking the
#      highest valid >= $1.
# Falls back to the active/first executable Bun found if none meets $1 yet.
resolve_bun_bin() {
  rb_req="${1:-$DEFAULT_MIN_BUN}"
  if [ -n "${GSTACK_BUN_BIN:-}" ]; then
    if [ -f "$GSTACK_BUN_BIN" ] && [ -x "$GSTACK_BUN_BIN" ]; then
      printf '%s' "$GSTACK_BUN_BIN"
      return 0
    fi
    return 1
  fi

  rb_fallback=""
  rb_best_bin=""
  rb_best_ver=""
  rb_tool_root="${GSTACK_BUN_TOOL_ROOT:-$HOME/.local/share/gstack-bun}"
  rb_first_on_path=$(command -v bun 2>/dev/null || true)
  rb_user_on_path="$rb_first_on_path"
  if [ -n "$rb_first_on_path" ] && is_managed_bun_path "$rb_first_on_path" "$rb_tool_root"; then
    rb_user_on_path=$(find_first_user_bun_on_path "$rb_tool_root" 2>/dev/null || true)
  fi

  rb_bun_install_cand=""
  if [ -n "${BUN_INSTALL:-}" ]; then
    rb_bun_install_cand="${BUN_INSTALL%/}/bin/bun"
  fi

  for rb_cand in \
    "$rb_user_on_path" \
    "$rb_bun_install_cand" \
    "$HOME/.bun/bin/bun" \
    "$HOME/.local/bin/bun"
  do
    [ -n "$rb_cand" ] && [ -f "$rb_cand" ] && [ -x "$rb_cand" ] || continue
    [ -z "$rb_fallback" ] && rb_fallback="$rb_cand"
    rb_ver=$(bun_version_of "$rb_cand" || true)
    if [ -n "$rb_ver" ] && semver_gte "$rb_ver" "$rb_req"; then
      if [ -z "$rb_best_bin" ] || semver_gt "$rb_ver" "$rb_best_ver"; then
        rb_best_bin="$rb_cand"
        rb_best_ver="$rb_ver"
      fi
    fi
  done

  if [ -n "$rb_best_bin" ]; then
    printf '%s' "$rb_best_bin"
    return 0
  fi

  rb_managed_on_path=""
  if [ -n "$rb_first_on_path" ] && is_managed_bun_path "$rb_first_on_path" "$rb_tool_root"; then
    rb_managed_on_path="$rb_first_on_path"
  fi
  for rb_cand in \
    "$rb_managed_on_path" \
    "$rb_tool_root"/*/bun \
    "$rb_tool_root"/*/bin/bun
  do
    [ -n "$rb_cand" ] && [ -f "$rb_cand" ] && [ -x "$rb_cand" ] || continue
    [ -z "$rb_fallback" ] && rb_fallback="$rb_cand"
    rb_ver=$(bun_version_of "$rb_cand" || true)
    if [ -n "$rb_ver" ] && semver_gte "$rb_ver" "$rb_req"; then
      if [ -z "$rb_best_bin" ] || semver_gt "$rb_ver" "$rb_best_ver"; then
        rb_best_bin="$rb_cand"
        rb_best_ver="$rb_ver"
      fi
    fi
  done

  # Also scan any remaining non-managed PATH entries so a compatible Bun behind
  # a stale binary is still found (and beats an older managed fallback).
  rb_path_rest="${PATH:-}"
  while [ -n "$rb_path_rest" ]; do
    case "$rb_path_rest" in
      *:*)
        rb_path_dir="${rb_path_rest%%:*}"
        rb_path_rest="${rb_path_rest#*:}"
        ;;
      *)
        rb_path_dir="$rb_path_rest"
        rb_path_rest=""
        ;;
    esac
    [ -z "$rb_path_dir" ] && rb_path_dir="."
    rb_cand="${rb_path_dir%/}/bun"
    [ -f "$rb_cand" ] && [ -x "$rb_cand" ] || continue
    is_managed_bun_path "$rb_cand" "$rb_tool_root" && continue
    [ -z "$rb_fallback" ] && rb_fallback="$rb_cand"
    rb_ver=$(bun_version_of "$rb_cand" || true)
    if [ -n "$rb_ver" ] && semver_gte "$rb_ver" "$rb_req"; then
      if [ -z "$rb_best_bin" ] || semver_gt "$rb_ver" "$rb_best_ver"; then
        rb_best_bin="$rb_cand"
        rb_best_ver="$rb_ver"
      fi
    fi
  done

  if [ -n "$rb_best_bin" ]; then
    printf '%s' "$rb_best_bin"
    return 0
  fi

  if [ -n "$rb_first_on_path" ] && [ -f "$rb_first_on_path" ] && [ -x "$rb_first_on_path" ]; then
    printf '%s' "$rb_first_on_path"
    return 0
  fi
  if [ -n "$rb_fallback" ]; then
    printf '%s' "$rb_fallback"
    return 0
  fi
  return 1
}

read_engines_bun() {
  pkg_file="$1"
  [ -f "$pkg_file" ] || return 0
  bun_probe=""
  if bun_probe=$(resolve_bun_bin "$DEFAULT_MIN_BUN" 2>/dev/null); then
    raw=$("$bun_probe" --no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}" -e 'const fs = require("fs"); const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); if (p.engines && p.engines.bun) process.stdout.write(String(p.engines.bun));' "$pkg_file" 2>/dev/null || true)
    if [ -n "$raw" ]; then
      normalize_semver "$raw"
      return 0
    fi
  fi
  raw=$(awk '
    /"engines"[[:space:]]*:/ { in_engines = 1 }
    in_engines && /"bun"[[:space:]]*:/ { print; exit }
    in_engines && /}/ { in_engines = 0 }
  ' "$pkg_file" 2>/dev/null || true)
  normalize_semver "$raw"
}

detect_required_bun() {
  root="$1"
  pin_ver=""
  engine_ver=""
  if [ -f "$root/.bun-version" ]; then
    pin_ver=$(normalize_semver "$(head -n 1 "$root/.bun-version" | tr -d '\r')")
  fi
  if [ -f "$root/package.json" ]; then
    engine_ver=$(read_engines_bun "$root/package.json")
  fi
  if [ -n "$pin_ver" ] && [ -n "$engine_ver" ]; then
    if semver_gte "$engine_ver" "$pin_ver"; then
      printf '%s' "$engine_ver"
    else
      printf '%s' "$pin_ver"
    fi
    return 0
  fi
  if [ -n "$pin_ver" ]; then
    printf '%s' "$pin_ver"
    return 0
  fi
  if [ -n "$engine_ver" ]; then
    printf '%s' "$engine_ver"
    return 0
  fi
  printf '%s' "$DEFAULT_MIN_BUN"
}

shell_quote() {
  sq_in="$1"
  printf "'"
  while :; do
    case "$sq_in" in
      *"'"*)
        printf "%s'\\''" "${sq_in%%"'"*}"
        sq_in="${sq_in#*"'"}"
        ;;
      *)
        printf "%s'" "$sq_in"
        break
        ;;
    esac
  done
}

# Print shell exports; prepend selected Bun's directory to PATH only when the
# caller's active `bun` on PATH is missing or older than the selected runtime
# (never downgrading an already-active >= floor Bun on PATH).
print_exports() {
  pe_selected_bun="${1:-}"
  if [ -n "$pe_selected_bun" ]; then
    pe_selected_dir=$(dirname -- "$pe_selected_bun")
    pe_selected_dir_real=$(CDPATH= cd -- "$pe_selected_dir" 2>/dev/null && pwd -P || printf '%s' "$pe_selected_dir")
    pe_first_on_path=$(command -v bun 2>/dev/null || true)
    pe_first_dir=""
    pe_first_dir_real=""
    if [ -n "$pe_first_on_path" ]; then
      pe_first_dir=$(dirname -- "$pe_first_on_path")
      pe_first_dir_real=$(CDPATH= cd -- "$pe_first_dir" 2>/dev/null && pwd -P || printf '%s' "$pe_first_dir")
    fi
    pe_need_path=1
    if [ -n "$pe_first_on_path" ] && [ "$pe_selected_dir_real" = "$pe_first_dir_real" ]; then
      pe_need_path=0
    elif [ -z "${GSTACK_BUN_BIN:-}" ] && [ -n "$pe_first_on_path" ]; then
      pe_first_ver=$(bun_version_of "$pe_first_on_path" || true)
      pe_selected_ver=$(bun_version_of "$pe_selected_bun" || true)
      if [ -n "$pe_first_ver" ] && [ -n "$pe_selected_ver" ] && semver_gte "$pe_first_ver" "$pe_selected_ver"; then
        pe_need_path=0
      fi
    fi
    if [ "$pe_need_path" -eq 1 ]; then
      case "$pe_selected_dir" in
        /*) pe_export_dir="$pe_selected_dir" ;;
        *) pe_export_dir="$pe_selected_dir_real" ;;
      esac
      printf 'export PATH=%s:"$PATH"\n' "$(shell_quote "$pe_export_dir")"
    fi
  fi
  printf 'export GSTACK_HOST=vorflux\n'
  printf 'export GSTACK_PREGATE_CI_CARRY=1\n'
}

PIN_ROOT="$DIR"
if [ ! -f "$PIN_ROOT/package.json" ] && [ ! -f "$PIN_ROOT/.bun-version" ] && [ -f "$SCRIPT_REPO/package.json" ]; then
  PIN_ROOT="$SCRIPT_REPO"
fi

if [ "$ENV_ONLY" -eq 1 ]; then
  env_req=$(detect_required_bun "$PIN_ROOT")
  env_bun=$(resolve_bun_bin "$env_req" 2>/dev/null || true)
  env_ver=""
  [ -n "$env_bun" ] && env_ver=$(bun_version_of "$env_bun" || true)
  if [ -n "$env_ver" ] && semver_gte "$env_ver" "$env_req"; then
    print_exports "$env_bun"
  else
    print_exports ""
  fi
  exit 0
fi

now_epoch() {
  if [ -n "${VORFLUX_NOW_EPOCH:-}" ]; then
    printf '%s' "$VORFLUX_NOW_EPOCH"
  else
    date +%s
  fi
}

file_mtime_epoch() {
  target="$1"
  [ -e "$target" ] || return 1
  if stat -c %Y "$target" >/dev/null 2>&1; then
    stat -c %Y "$target"
    return 0
  fi
  if stat -f %m "$target" >/dev/null 2>&1; then
    stat -f %m "$target"
    return 0
  fi
  return 1
}

strip_url_creds() {
  printf '%s' "$1" | sed 's|^\([A-Za-z][A-Za-z0-9+.-]*://\)[^/@]*@|\1|'
}

normalize_repo_url() {
  u=$(strip_url_creds "$1" | sed 's:/*$::; s:\.git$::')
  if [ -d "$1" ]; then
    abs=$(CDPATH= cd -- "$1" 2>/dev/null && pwd -P || true)
    [ -n "$abs" ] && u=$(printf '%s' "$abs" | sed 's:/*$::; s:\.git$::')
  fi
  printf '%s' "$u"
}

check_git_clean_and_branch() {
  checkout="$1"
  [ -d "$checkout" ] || die "refused: $checkout exists but is not a directory"
  git -C "$checkout" rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "refused: $checkout exists but is not a git checkout"

  top=$(git -C "$checkout" rev-parse --show-toplevel 2>/dev/null || true)
  top_real=$(CDPATH= cd -- "$top" 2>/dev/null && pwd -P || printf '%s' "$top")
  checkout_real=$(CDPATH= cd -- "$checkout" 2>/dev/null && pwd -P || printf '%s' "$checkout")
  if [ -z "$top_real" ] || [ "$top_real" != "$checkout_real" ]; then
    die "refused: $checkout is inside enclosing git checkout $top_real, not a standalone checkout root"
  fi

  origin_url=$(git -C "$checkout" remote get-url origin 2>/dev/null || true)
  if [ -z "$origin_url" ]; then
    die "refused: checkout at $checkout has no origin remote"
  fi
  norm_origin=$(normalize_repo_url "$origin_url")
  norm_expected=$(normalize_repo_url "$REPO")
  if [ "$norm_origin" != "$norm_expected" ]; then
    safe_origin=$(strip_url_creds "$origin_url")
    safe_expected=$(strip_url_creds "$REPO")
    die "refused: checkout at $checkout has origin '$safe_origin', expected '$safe_expected' (pass --repo to override)"
  fi

  dirty=$(git -C "$checkout" status --porcelain 2>/dev/null || true)
  if [ -n "$dirty" ]; then
    first_dirty=$(printf '%s\n' "$dirty" | head -n 5 | tr '\n' '; ')
    die "refused: dirty checkout at $checkout ($first_dirty); commit, stash, or clean it before updating"
  fi

  cur_branch=$(git -C "$checkout" symbolic-ref --quiet --short HEAD 2>/dev/null || true)
  if [ -z "$cur_branch" ]; then
    die "refused: detached HEAD at $checkout; switch to $BRANCH before updating"
  fi
  if [ "$cur_branch" != "$BRANCH" ]; then
    die "refused: checkout at $checkout is on branch '$cur_branch', expected '$BRANCH'"
  fi
}

check_git_divergence() {
  checkout="$1"
  ref="$2"
  head_sha=$(git -C "$checkout" rev-parse HEAD)
  ref_sha=$(git -C "$checkout" rev-parse "$ref")
  if [ "$head_sha" = "$ref_sha" ]; then
    printf 'current'
    return 0
  fi
  if git -C "$checkout" merge-base --is-ancestor "$head_sha" "$ref_sha" 2>/dev/null; then
    printf 'behind'
    return 0
  fi
  if git -C "$checkout" merge-base --is-ancestor "$ref_sha" "$head_sha" 2>/dev/null; then
    printf 'ahead'
    return 0
  fi
  printf 'diverged'
}

checkout_is_stale() {
  checkout="$1"
  now=$(now_epoch)
  ref_ts=""
  git_dir=$(git -C "$checkout" rev-parse --git-dir 2>/dev/null || true)
  if [ -n "$git_dir" ]; then
    case "$git_dir" in
      /*) fetch_head="$git_dir/FETCH_HEAD" ;;
      *) fetch_head="$checkout/$git_dir/FETCH_HEAD" ;;
    esac
    if [ -f "$fetch_head" ]; then
      ref_ts=$(file_mtime_epoch "$fetch_head" 2>/dev/null || true)
    fi
  fi
  if [ -z "$ref_ts" ]; then
    ref_ts=$(git -C "$checkout" log -1 --format=%ct HEAD 2>/dev/null || printf '0')
  fi
  age=$((now - ref_ts))
  [ "$age" -gt "$STALE_SECONDS" ]
}

GIT_STATUS="ok"
BUN_STATUS="ok"
FAIL_COUNT=0

# --- Step 1: Checkout clone / fast-forward ---
if [ ! -e "$DIR" ]; then
  if [ "$CHECK_ONLY" -eq 1 ]; then
    printf 'GIT: missing (%s)\n' "$DIR"
    GIT_STATUS="missing"
    FAIL_COUNT=$((FAIL_COUNT + 1))
  elif [ "$DRY_RUN" -eq 1 ]; then
    printf 'DRY_RUN: git clone --single-branch --branch %s %s %s\n' "$BRANCH" "$(strip_url_creds "$REPO")" "$DIR"
    GIT_STATUS="would-clone"
  else
    mkdir -p "$(dirname -- "$DIR")"
    git clone --quiet --single-branch --branch "$BRANCH" "$REPO" "$DIR" || die "git clone failed for $(strip_url_creds "$REPO") ($BRANCH)"
    git -C "$DIR" fetch --quiet origin "$BRANCH" 2>/dev/null || true
    new_sha=$(git -C "$DIR" rev-parse --short HEAD)
    printf 'GIT: cloned %s at %s\n' "$DIR" "$new_sha"
    GIT_STATUS="cloned"
  fi
else
  check_git_clean_and_branch "$DIR"
  remote_ref="refs/remotes/origin/$BRANCH"
  has_remote_ref=0
  if git -C "$DIR" rev-parse --verify --quiet "$remote_ref" >/dev/null 2>&1; then
    has_remote_ref=1
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    if [ "$has_remote_ref" -eq 1 ]; then
      rel=$(check_git_divergence "$DIR" "$remote_ref")
      case "$rel" in
        ahead|diverged)
          die "refused: checkout at $DIR has $rel commits relative to origin/$BRANCH; refusing to overwrite"
          ;;
        behind)
          printf 'DRY_RUN: git -C %s fetch --quiet origin %s && git -C %s merge --ff-only origin/%s\n' "$DIR" "$BRANCH" "$DIR" "$BRANCH"
          GIT_STATUS="would-ff"
          ;;
        current)
          if checkout_is_stale "$DIR"; then
            printf 'DRY_RUN: checkout is >%ss old; would run git -C %s fetch --quiet origin %s && git -C %s merge --ff-only origin/%s\n' "$STALE_SECONDS" "$DIR" "$BRANCH" "$DIR" "$BRANCH"
            GIT_STATUS="would-refresh-stale"
          else
            printf 'DRY_RUN: checkout at %s is clean and current (%s)\n' "$DIR" "$(git -C "$DIR" rev-parse --short HEAD)"
            GIT_STATUS="current"
          fi
          ;;
      esac
    else
      printf 'DRY_RUN: git -C %s fetch --quiet origin %s && git -C %s merge --ff-only origin/%s\n' "$DIR" "$BRANCH" "$DIR" "$BRANCH"
      GIT_STATUS="would-fetch"
    fi
  elif [ "$CHECK_ONLY" -eq 1 ]; then
    if [ "$has_remote_ref" -eq 1 ]; then
      rel=$(check_git_divergence "$DIR" "$remote_ref")
      case "$rel" in
        ahead|diverged)
          printf 'GIT: %s (%s relative to origin/%s)\n' "$rel" "$DIR" "$BRANCH"
          GIT_STATUS="$rel"
          FAIL_COUNT=$((FAIL_COUNT + 1))
          ;;
        behind)
          printf 'GIT: behind (%s is behind origin/%s; rerun without --check to fast-forward)\n' "$DIR" "$BRANCH"
          GIT_STATUS="behind"
          FAIL_COUNT=$((FAIL_COUNT + 1))
          ;;
        current)
          if checkout_is_stale "$DIR"; then
            printf 'GIT: stale (%s is >%ss old; rerun without --check to fetch and fast-forward)\n' "$DIR" "$STALE_SECONDS"
            GIT_STATUS="stale"
            FAIL_COUNT=$((FAIL_COUNT + 1))
          else
            printf 'GIT: ok (%s at %s)\n' "$DIR" "$(git -C "$DIR" rev-parse --short HEAD)"
            GIT_STATUS="ok"
          fi
          ;;
      esac
    else
      printf 'GIT: missing-remote-ref (%s has no origin/%s ref; rerun without --check to fetch)\n' "$DIR" "$BRANCH"
      GIT_STATUS="missing-remote-ref"
      FAIL_COUNT=$((FAIL_COUNT + 1))
    fi
  else
    stale_note=""
    if checkout_is_stale "$DIR"; then
      stale_note=" (auto-refreshing checkout >${STALE_SECONDS}s old)"
    fi
    git -C "$DIR" fetch --quiet origin "$BRANCH"       || die "git fetch origin $BRANCH failed in $DIR"
    rel=$(check_git_divergence "$DIR" "refs/remotes/origin/$BRANCH")
    case "$rel" in
      ahead|diverged)
        die "refused: checkout at $DIR has $rel commits relative to origin/$BRANCH; refusing to overwrite"
        ;;
      behind)
        old_sha=$(git -C "$DIR" rev-parse --short HEAD)
        git -C "$DIR" merge --ff-only -q "refs/remotes/origin/$BRANCH"           || die "fast-forward failed in $DIR"
        new_sha=$(git -C "$DIR" rev-parse --short HEAD)
        printf 'GIT: fast-forwarded %s -> %s%s\n' "$old_sha" "$new_sha" "$stale_note"
        GIT_STATUS="fast-forwarded"
        ;;
      current)
        cur_sha=$(git -C "$DIR" rev-parse --short HEAD)
        printf 'GIT: current at %s%s\n' "$cur_sha" "$stale_note"
        GIT_STATUS="current"
        ;;
    esac
  fi
fi

# --- Step 2: Bun version check / upgrade ---
PIN_ROOT="$DIR"
if [ ! -f "$PIN_ROOT/package.json" ] && [ ! -f "$PIN_ROOT/.bun-version" ] && [ -f "$SCRIPT_REPO/package.json" ]; then
  PIN_ROOT="$SCRIPT_REPO"
fi
REQ_BUN=$(detect_required_bun "$PIN_ROOT")

BUN_BIN=""
BUN_VER=""
if BUN_BIN=$(resolve_bun_bin "$REQ_BUN" 2>/dev/null); then
  BUN_VER=$(bun_version_of "$BUN_BIN" || true)
fi

upgrade_bun_verified() {
  ver_script=""
  if [ -f "$PIN_ROOT/bin/gstack-bun-version.sh" ]; then
    ver_script="$PIN_ROOT/bin/gstack-bun-version.sh"
  elif [ -f "$SCRIPT_REPO/bin/gstack-bun-version.sh" ]; then
    ver_script="$SCRIPT_REPO/bin/gstack-bun-version.sh"
  fi
  [ -n "$ver_script" ] || die "cannot verify Bun archive: bin/gstack-bun-version.sh not found (pass GSTACK_BUN_UPGRADE_CMD to override)"
  # shellcheck disable=SC1090
  . "$ver_script"
  target=$(gstack_bun_target) || die "no verified Bun archive for $(uname -s 2>/dev/null || echo unknown) $(uname -m 2>/dev/null || echo unknown)"
  want=""
  sha=""
  if [ -n "${GSTACK_BUN_DEFAULT:-}" ] && semver_gte "$GSTACK_BUN_DEFAULT" "$REQ_BUN"; then
    if sha=$(gstack_bun_archive_sha256 "$target" "$GSTACK_BUN_DEFAULT" 2>/dev/null) && [ -n "$sha" ]; then
      want="$GSTACK_BUN_DEFAULT"
    fi
  fi
  if [ -z "$want" ]; then
    want="$REQ_BUN"
    if ! sha=$(gstack_bun_archive_sha256 "$target" "$want" 2>/dev/null) || [ -z "$sha" ]; then
      die "no verified SHA-256 checksum for Bun >=$REQ_BUN ($target); set GSTACK_BUN_UPGRADE_CMD or install Bun manually"
    fi
  fi
  command -v curl >/dev/null 2>&1 || die "curl is required to download verified Bun $want"
  command -v unzip >/dev/null 2>&1 || die "unzip is required to extract verified Bun $want"
  if command -v sha256sum >/dev/null 2>&1; then
    sha_cmd="sha256sum"
  elif command -v shasum >/dev/null 2>&1; then
    sha_cmd="shasum -a 256"
  else
    die "sha256sum or shasum is required to verify Bun $want archive"
  fi
  tool_root="${GSTACK_BUN_TOOL_ROOT:-$HOME/.local/share/gstack-bun}"
  dest_dir="$tool_root/$want"
  tmp_dir=$(mktemp -d 2>/dev/null || mktemp -d -t gstack-bun) || die "mktemp failed during Bun upgrade"
  url="https://github.com/oven-sh/bun/releases/download/bun-v${want}/bun-${target}.zip"
  if ! curl -fsSL "$url" -o "$tmp_dir/bun.zip"; then
    rm -rf "$tmp_dir"
    die "failed to download Bun $want archive from $url"
  fi
  got_sha=$($sha_cmd "$tmp_dir/bun.zip" | awk '{print $1}')
  if [ "$got_sha" != "$sha" ]; then
    rm -rf "$tmp_dir"
    die "Bun $want archive SHA-256 mismatch (expected $sha, got ${got_sha:-empty}); nothing installed"
  fi
  if ! unzip -q -o "$tmp_dir/bun.zip" -d "$tmp_dir/extract"; then
    rm -rf "$tmp_dir"
    die "failed to extract Bun $want archive"
  fi
  bun_exe="bun"
  case "$target" in windows-*) bun_exe="bun.exe" ;; esac
  extracted="$tmp_dir/extract/bun-${target}/$bun_exe"
  if [ ! -f "$extracted" ]; then
    rm -rf "$tmp_dir"
    die "expected binary missing in Bun $want archive"
  fi
  mkdir -p "$dest_dir"
  cp "$extracted" "$dest_dir/$bun_exe.tmp"
  chmod 755 "$dest_dir/$bun_exe.tmp"
  mv -f "$dest_dir/$bun_exe.tmp" "$dest_dir/$bun_exe"
  rm -rf "$tmp_dir"
}

if [ -n "${GSTACK_BUN_UPGRADE_CMD:-}" ]; then
  UPGRADE_DESC="$GSTACK_BUN_UPGRADE_CMD"
else
  UPGRADE_DESC="verified SHA-256 Bun archive (>=v${REQ_BUN}) into ${GSTACK_BUN_TOOL_ROOT:-$HOME/.local/share/gstack-bun}"
fi

SELECTED_BUN=""
if [ -n "$BUN_VER" ] && semver_gte "$BUN_VER" "$REQ_BUN"; then
  printf 'BUN: ok (%s >= %s at %s)\n' "$BUN_VER" "$REQ_BUN" "$BUN_BIN"
  BUN_STATUS="ok"
  SELECTED_BUN="$BUN_BIN"
else
  got_label="${BUN_VER:-missing}"
  if [ "$CHECK_ONLY" -eq 1 ]; then
    printf 'BUN: stale (found %s, require >=%s; fix: %s)\n' "$got_label" "$REQ_BUN" "$UPGRADE_DESC"
    BUN_STATUS="stale"
    FAIL_COUNT=$((FAIL_COUNT + 1))
  elif [ "$DRY_RUN" -eq 1 ]; then
    printf 'DRY_RUN: bun %s < %s; would upgrade via: %s\n' "$got_label" "$REQ_BUN" "$UPGRADE_DESC"
    BUN_STATUS="would-upgrade"
  elif [ "$UPGRADE_BUN" -eq 0 ]; then
    die "bun $got_label is below required >=$REQ_BUN (--no-upgrade-bun set); upgrade with: $UPGRADE_DESC"
  else
    printf 'BUN: upgrading %s -> >=%s\n' "$got_label" "$REQ_BUN"
    if [ -n "${GSTACK_BUN_UPGRADE_CMD:-}" ]; then
      sh -c "$GSTACK_BUN_UPGRADE_CMD" || die "Bun upgrade command failed: $GSTACK_BUN_UPGRADE_CMD"
    else
      upgrade_bun_verified
    fi
    BUN_BIN=$(resolve_bun_bin "$REQ_BUN" 2>/dev/null || true)
    BUN_VER=""
    if [ -n "$BUN_BIN" ]; then
      BUN_VER=$(bun_version_of "$BUN_BIN" || true)
    fi
    if [ -z "$BUN_VER" ] || ! semver_gte "$BUN_VER" "$REQ_BUN"; then
      die "Bun after upgrade is '${BUN_VER:-missing}', still below required >=$REQ_BUN"
    fi
    printf 'BUN: upgraded (%s >= %s at %s)\n' "$BUN_VER" "$REQ_BUN" "$BUN_BIN"
    BUN_STATUS="upgraded"
    SELECTED_BUN="$BUN_BIN"
  fi
fi

# --- Step 3: Vorflux environment exports ---
export GSTACK_HOST=vorflux
export GSTACK_PREGATE_CI_CARRY=1
print_exports "$SELECTED_BUN"

if [ "$FAIL_COUNT" -gt 0 ]; then
  printf 'VORFLUX_INSTALL: fail git=%s bun=%s\n' "$GIT_STATUS" "$BUN_STATUS"
  exit 1
fi

if [ "$DRY_RUN" -eq 1 ]; then
  printf 'VORFLUX_INSTALL: dry-run git=%s bun=%s\n' "$GIT_STATUS" "$BUN_STATUS"
else
  printf 'VORFLUX_INSTALL: ok git=%s bun=%s\n' "$GIT_STATUS" "$BUN_STATUS"
fi
