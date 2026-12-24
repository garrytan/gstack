#!/usr/bin/env bash
# gstack Capy skill bootstrapper. FROZEN: this file is copied into the
# owner's Drive skill folder and runs before any checkout code, so it does
# only what a stale checkout cannot do for itself:
#   1. clone gstack when absent (install mode);
#   2. fetch origin's default branch (refs only, no --depth) and read the
#      supported minimum from FETCH_HEAD:capy/support.env (parsed, never sourced);
#   3. in install mode, fast-forward a clean, unpinned checkout below that
#      minimum, under .gstack-capy-install.lock (--check never moves it);
#   4. exec the checkout's full wrapper, bin/gstack-capy-session, with the same
#      arguments, handing the held lock over (GSTACK_CAPY_LOCK_HELD=1) and,
#      from revision 2, origin's VERSION read in this run
#      (GSTACK_CAPY_REMOTE_VERSION, the trailer's `latest:` note) and the repo
#      it just cloned (GSTACK_CAPY_CLONED, the installer's `cloned` line).
#   From revision 3, `--for none` (this session runs no gstack workflow on this
#   machine: a coordinator thread) is check-only and installs nothing: with no
#   checkout it prints `gstack: ok not-needed for=none (...)` and exits 0; with
#   one it prints the same trailer with the checkout's version, running nothing
#   from the checkout. That ok admits no workflow (no verdict is written).
#   From revision 4 the clone and the floor fast-forward follow the update
#   channel (docs/releases.md#channels): GSTACK_UPDATE_CHANNEL=stable|main, else
#   the checkout's bin/gstack-update-channel.sh (auto: stable in team mode),
#   else main. On stable, a fresh clone checks out origin's stable branch and
#   the floor fast-forward goes to stable, each only when stable exists and
#   meets the supported minimum; otherwise main, as before. --revision wins.
#   From revision 5, the checkout's channel was dropped from the choice so a
#   Capy machine followed main unless GSTACK_UPDATE_CHANNEL=stable.
#   From revision 6, GSTACK_UPDATE_CHANNEL defaults to stable so fresh clones
#   and existing checkouts follow the published stable branch when it exists and
#   meets the supported minimum from origin's default branch (falling back to
#   the default branch otherwise); pass GSTACK_UPDATE_CHANNEL=main to follow
#   every merge regardless of the machine's update_channel or team_mode config.
#   From revision 7, stable's newest commit counts only with a release tag
#   (v<version>) on origin: without one a fresh clone follows the default branch
#   and a checkout below the minimum stays where it is and says so.
#   The resolved default branch and target commit are passed explicitly via
#   GSTACK_CAPY_DEFAULT_BRANCH / GSTACK_CAPY_TARGET_SHA / GSTACK_CAPY_TARGET_BRANCH
#   so session-start checks never race on FETCH_HEAD, while keeping FETCH_HEAD
#   compatible when exec'ing pre-revision-6 bin/gstack-capy-session checkouts.
# Everything else (Bun, setup, the doctor, the verdict, the launch line) is
# the checkout's. The last line is the `gstack:` trailer; exit 0 only on
# `gstack: ok`. Contract: docs/capy-install.md; tests:
# test/capy-skill-wrapper.test.ts.
#
# Usage:
#   bash install.sh --check [--for <skill> | --require <id,id>] [--project <path>]
#   bash install.sh --check --for none        this machine runs no workflow: ok not-needed, nothing installed
#   bash install.sh [--for <skill> | --require <id,id>] [--with-browser] [--revision <ref>] [--project <path>]
# Environment: GSTACK_CAPY_ROOT (default ~/.local/share/gstack), GSTACK_CAPY_REPO,
# GSTACK_CAPY_AUTO_UPGRADE=0 (no fast-forward; above the floor the checkout's session
# overrides it past 24 hours behind unless GSTACK_PIN_REASON is set), GSTACK_CAPY_FETCH_TIMEOUT (s),
# GSTACK_UPDATE_CHANNEL=stable|main (default stable, following the published release; pass main to follow every merge).
set -u
case "${GSTACK_UPDATE_CHANNEL:-}" in
  stable|main) export GSTACK_UPDATE_CHANNEL ;;
  *) export GSTACK_UPDATE_CHANNEL=stable ;;
esac
GSTACK_CAPY_WRAPPER=7

self="$(cd "$(dirname "$0")" && pwd -P)/$(basename "$0")"
root="${GSTACK_CAPY_ROOT:-$HOME/.local/share/gstack}"
repo="${GSTACK_CAPY_REPO:-https://github.com/garrytan/gstack.git}"
echo "gstack-capy-skill: wrapper $GSTACK_CAPY_WRAPPER ($self)"

check=0 skill="" revision="" default="" target_sha="" target_branch="" stable_below_min="" unreleased="" min_note="" remote_min="" remote_version=""
unset GSTACK_CAPY_CLONED
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --check) check=1 ;;
    --for|--only)
      skill="${2:-}"
      case "$skill" in
        gstack-ship) skill=ship ;;
        first-use|gstack-first-use) skill=review-voice ;;
      esac
      args+=("$1" "$skill")
      shift
      ;;
    --revision) revision="${2:-}"; args+=("$1" "${2:-}"); shift ;;
    *) args+=("$1") ;;
  esac
  shift
done
fix_cmd="bash $self${skill:+ --for $skill}"
[ "$GSTACK_UPDATE_CHANNEL" = main ] && fix_cmd="GSTACK_UPDATE_CHANNEL=main $fix_cmd"
# The same install for a machine without this skill (gstack_capy_bootstrap_cmd).
no_drive="test -f \"$root/setup\" || git clone --quiet --single-branch --depth 1 https://github.com/garrytan/gstack.git \"$root\" && GSTACK_CAPY_ROOT=\"$root\" bash \"$root/capy/skill/gstack/scripts/install.sh\"${skill:+ --for $skill}"
export GIT_TERMINAL_PROMPT=0
if [ "$skill" = none ]; then
  check=1
  if [ ! -f "$root/setup" ]; then
    echo "gstack: ok not-needed for=none (no checkout at $root; before the first workflow run: bash $self --for <skill>)"
    exit 0
  fi
fi

bounded() { if command -v timeout >/dev/null 2>&1; then timeout "${GSTACK_CAPY_FETCH_TIMEOUT:-60}" "$@"; else "$@"; fi; }
# below A B — dotted numeric A sorts below B.
below() {
  local a="$1." b="$2." x y
  while [ -n "$a" ] || [ -n "$b" ]; do
    x="${a%%.*}" y="${b%%.*}"; a="${a#*.}" b="${b#*.}"
    case "$x" in ''|*[!0-9]*) x=0 ;; esac
    case "$y" in ''|*[!0-9]*) y=0 ;; esac
    [ "$((10#$x))" -lt "$((10#$y))" ] && return 0
    [ "$((10#$x))" -gt "$((10#$y))" ] && return 1
  done
  return 1
}
support_get() { printf '%s\n' "$1" | sed -n "s/^$2=\([0-9][0-9.]*\)[[:space:]]*\$/\1/p" | head -1; }
GSTACK_RELEASE_TAGS='refs/tags/v[0-9]*'
# Twin of bin/gstack-update-channel.sh (test-pinned): this file runs before any checkout exists.
gstack_release_tagged() {
  printf '%s\n' "$2" | awk -v commit="$1" '
    commit != "" && $1 == commit { ref = $2; if (substr(ref, length(ref) - 2) == "^{}") ref = substr(ref, 1, length(ref) - 3)
      if (ref ~ /^refs\/tags\/v[0-9]+([.][0-9]+)+$/) found = 1 }
    END { exit !found }'
}
# channel_stable ROOT MIN [FETCH_FLAG] — true, with origin's stable commit in $stable_sha, when
# GSTACK_UPDATE_CHANNEL=stable and origin's stable exists and meets MIN; says why not otherwise.
# FETCH_FLAG is --depth=1 for a fresh clone only (never --depth into an existing checkout).
# prune_shallow_tags ROOT KEEP_SHA — remove any local tag whose peeled commit
# is not KEEP_SHA before narrowing .git/shallow so git gc never hits a dangling
# shallow parent from an auto-fetched tag on origin/main.
prune_shallow_tags() {
  local _ref _peeled
  while IFS=' ' read -r _ref _peeled; do
    [ -n "$_ref" ] || continue
    [ "$_peeled" = "$2" ] || git -C "$1" update-ref -d "$_ref" 2>/dev/null || true
  done < <(git -C "$1" for-each-ref --format='%(refname) %(if)%(*objectname)%(then)%(*objectname)%(else)%(objectname)%(end)' 'refs/tags/*' 2>/dev/null)
}
channel_stable() {
  local ver tags
  stable_below_min=""
  [ "${GSTACK_UPDATE_CHANNEL:-}" = stable ] || return 1
  if ! bounded git -C "$1" fetch --no-tags --quiet ${3:+"$3"} origin stable 2>/dev/null; then
    echo "gstack-capy-skill: channel stable, but origin has no stable branch yet (or the fetch failed); following main"
    return 1
  fi
  stable_sha=$(git -C "$1" rev-parse FETCH_HEAD) ver=$(git -C "$1" show FETCH_HEAD:VERSION 2>/dev/null | head -1)
  if [ -n "$2" ] && below "${ver:-0}" "$2"; then
    echo "gstack-capy-skill: channel stable is at ${ver:-unknown}, below the supported minimum $2; following main"
    stable_below_min=1
    return 1
  fi
  if ! tags=$(bounded git -C "$1" ls-remote --tags origin "$GSTACK_RELEASE_TAGS" 2>/dev/null); then
    echo "gstack-capy-skill: channel stable, but reading origin's release tags failed; following main"
    return 1
  fi
  if ! gstack_release_tagged "$stable_sha" "$tags"; then
    echo "gstack-capy-skill: the newest commit on the stable branch ($(printf '%s' "$stable_sha" | cut -c1-9)) has no release tag, so it is not a release; following main"
    return 1
  fi
  echo "gstack-capy-skill: channel stable ${ver:-unknown} (GSTACK_UPDATE_CHANNEL=main follows every merge)"
}

mkdir -p "$(dirname "$root")"
if [ "$check" -eq 0 ]; then
  exec 9>"$(dirname "$root")/.gstack-capy-install.lock"
  flock -w 900 9 || { echo "gstack: fail installer — another install holds $(dirname "$root")/.gstack-capy-install.lock; fix: wait for it, then $fix_cmd"; exit 1; }
fi

if [ ! -f "$root/setup" ]; then
  if [ "$check" -eq 1 ]; then
    echo "gstack: fail not-installed — no gstack checkout at $root; fix: $fix_cmd (installs; on a machine without this skill: $no_drive)"
    exit 1
  fi
  if [ -e "$root" ] && [ -n "$(ls -A "$root" 2>/dev/null)" ]; then
    echo "gstack: fail installer — $root exists but is not a gstack checkout; fix: remove it or set GSTACK_CAPY_ROOT"
    exit 3
  fi
  if [ -n "$revision" ]; then
    git clone --quiet --single-branch --no-tags --depth 1 --branch "$revision" "$repo" "$root" 2>/dev/null \
      || { git clone --quiet "$repo" "$root" && git -C "$root" checkout --quiet "$revision"; } \
      || { echo "gstack: fail installer — could not clone $repo at $revision; fix: check the revision and network, then $fix_cmd"; exit 1; }
  else
    git clone --quiet --single-branch --no-tags --depth 1 "$repo" "$root" \
      || { echo "gstack: fail installer — could not clone $repo; fix: check network access, then $fix_cmd"; exit 1; }
  fi
  remote_min=$(support_get "$(cat "$root/capy/support.env" 2>/dev/null)" GSTACK_MIN_REVISION)
  remote_version=$(head -1 "$root/VERSION" 2>/dev/null)
  default=$(git -C "$root" symbolic-ref -q --short HEAD 2>/dev/null || true)
  target_sha=$(git -C "$root" rev-parse HEAD 2>/dev/null || true)
  target_branch="$default"
  if [ -z "$revision" ] && [ "$GSTACK_UPDATE_CHANNEL" = stable ]; then
    if channel_stable "$root" "$remote_min" --depth=1; then
      git -C "$root" reset --quiet --hard "$stable_sha" \
        || { echo "gstack: fail installer — could not check out origin/stable in $root; fix: GSTACK_UPDATE_CHANNEL=main $fix_cmd"; exit 1; }
      # Drop the orphaned default-branch shallow graft so future `git fetch origin stable`
      # connects subsequent stable cuts back to HEAD without stopping at main's graft.
      git_dir=$(git -C "$root" rev-parse --absolute-git-dir 2>/dev/null)
      if [ -n "$git_dir" ]; then
        git -C "$root" update-ref "refs/remotes/origin/${default:-main}" "$stable_sha" 2>/dev/null || true
        git -C "$root" reflog expire --expire=now --all 2>/dev/null || true
        prune_shallow_tags "$root" "$stable_sha"
        [ -f "$git_dir/shallow" ] && printf '%s\n' "$stable_sha" > "$git_dir/shallow"
        git -C "$root" gc --prune=now --quiet 2>/dev/null || true
      fi
      remote_version=$(head -1 "$root/VERSION" 2>/dev/null)
      target_sha="$stable_sha"
      target_branch="stable"
    else
      # Keep GSTACK_UPDATE_CHANNEL=stable so ./setup records update_channel: stable
      # rather than permanently pinning a fresh machine to main on a fallback.
      git_dir=$(git -C "$root" rev-parse --absolute-git-dir 2>/dev/null)
      if [ -n "$git_dir" ]; then
        rm -f "$git_dir/FETCH_HEAD" 2>/dev/null || true
        if [ -n "$target_sha" ]; then
          prune_shallow_tags "$root" "$target_sha"
          [ -f "$git_dir/shallow" ] && printf '%s\n' "$target_sha" > "$git_dir/shallow"
          git -C "$root" gc --prune=now --quiet 2>/dev/null || true
        fi
      fi
    fi
  fi
  export GSTACK_CAPY_CLONED="$repo"
else
  # The remote's rules: fetch the default branch first so the authoritative
  # supported minimum from capy/support.env is never lost if fetching
  # origin/stable fails transiently, then fetch origin/stable separately.
  # Read capy/support.env and VERSION directly from immutable commit SHAs so
  # concurrent --check/install runs never race on FETCH_HEAD.
  ls_out=$(bounded git -C "$root" ls-remote --symref origin HEAD refs/heads/stable "$GSTACK_RELEASE_TAGS" 2>/dev/null) || ls_out=""
  default=$(printf '%s\n' "$ls_out" | sed -n 's|^ref: refs/heads/\([^[:space:]]*\)[[:space:]]*HEAD$|\1|p' | head -1)
  default_sha=$(printf '%s\n' "$ls_out" | awk '$2 == "HEAD" { print $1; exit }')
  has_stable=$(printf '%s\n' "$ls_out" | awk '$2 == "refs/heads/stable" { print $1; exit }')
  remote_min="" min_note=""
  if [ -n "$default" ] && [ -n "$default_sha" ] && bounded git -C "$root" fetch --quiet origin "$default" 2>/dev/null \
     && git -C "$root" cat-file -e "$default_sha^{commit}" 2>/dev/null; then
    support=$(git -C "$root" show "$default_sha:capy/support.env" 2>/dev/null)
    remote_min=$(support_get "$support" GSTACK_MIN_REVISION)
    remote_version=$(git -C "$root" show "$default_sha:VERSION" 2>/dev/null | head -1)
    target_sha="$default_sha"
    target_branch="$default"
    if [ "$GSTACK_UPDATE_CHANNEL" = stable ] && [ -n "$has_stable" ]; then
      if [ "$has_stable" = "$default_sha" ] \
         || { bounded git -C "$root" fetch --quiet origin stable 2>/dev/null && git -C "$root" cat-file -e "$has_stable^{commit}" 2>/dev/null; }; then
        stable_ver=$(git -C "$root" show "$has_stable:VERSION" 2>/dev/null | head -1)
        if [ -z "$remote_min" ] || ! below "${stable_ver:-0}" "$remote_min"; then
          remote_version="$stable_ver"
          target_sha="$has_stable"
          target_branch="stable"
          gstack_release_tagged "$has_stable" "$ls_out" || unreleased=1
        else
          echo "gstack-capy-skill: channel stable is at ${stable_ver:-unknown}, below the supported minimum $remote_min; following $default"
          stable_below_min=1
        fi
      else
        echo "gstack-capy-skill: fetching origin/stable failed; checking the local install against the minimum only"
        target_sha=""
        target_branch=""
        remote_version=""
      fi
    fi
  else
    min_note="remote minimum unknown (fetch failed)"
    echo "gstack-capy-skill: $min_note; checking the local install only"
  fi
  installed=$(head -1 "$root/VERSION" 2>/dev/null)
  if [ "$skill" = none ]; then
    # Nothing from the checkout runs: the trailer is honest for any revision.
    note="checkout ${installed:-unknown} at $root, not certified"
    [ -n "$remote_version" ] && [ -z "$unreleased" ] && below "${installed:-0}" "$remote_version" && note="$note; latest: $remote_version"
    echo "gstack: ok not-needed for=none ($note; before the first workflow run: bash $self --for <skill>)"
    exit 0
  fi
  if [ -n "$remote_min" ] && below "${installed:-0}" "$remote_min"; then
    branch=$(git -C "$root" symbolic-ref -q --short HEAD || true)
    dirty=$(git -C "$root" status --porcelain --untracked-files=no 2>/dev/null | cut -c4- | tr '\n' ' ' | sed 's/ $//')
    cause="" fix=""
    if [ -n "$revision" ]; then cause="pinned by --revision $revision"; fix="drop --revision, or pin a revision at or above $remote_min, then $fix_cmd"
    elif [ -z "$branch" ]; then cause="pinned: HEAD is detached at $(git -C "$root" rev-parse --short HEAD)"; fix="git -C $root checkout $default && $fix_cmd"
    elif [ "$branch" != "$default" ]; then cause="pinned: on branch $branch, not $default"; fix="git -C $root checkout $default && $fix_cmd"
    elif [ -n "$dirty" ]; then cause="tracked files changed: $dirty"; fix="git -C $root status --short shows them; commit or move those changes, then $fix_cmd"
    elif [ -n "$unreleased" ]; then cause="the newest commit on the stable branch ($(printf '%s' "$target_sha" | cut -c1-9)) has no release tag, so it is not a release and gstack stays where it is"; fix="$fix_cmd once the release is out (or GSTACK_UPDATE_CHANNEL=main $fix_cmd)"
    elif [ "${GSTACK_CAPY_AUTO_UPGRADE:-1}" = 0 ]; then cause="auto-upgrade disabled"; fix="unset GSTACK_CAPY_AUTO_UPGRADE, then $fix_cmd (or git -C $root merge --ff-only ${target_sha:-FETCH_HEAD} and $root/bin/gstack-capy-install)"
    elif [ -z "$target_sha" ]; then cause="fetching origin/stable failed"; fix="check network access to origin, then $fix_cmd (or GSTACK_UPDATE_CHANNEL=main $fix_cmd)"
    elif ! git -C "$root" merge-base --is-ancestor HEAD "$target_sha" 2>/dev/null \
         && ! { git -C "$root" fetch --quiet --unshallow origin "${target_branch:-$default}" 2>/dev/null; git -C "$root" merge-base --is-ancestor HEAD "$target_sha" 2>/dev/null; }; then
      cause="diverged: local commits not on origin/${target_branch:-$default}"; fix="git -C $root log --oneline $target_sha..HEAD shows them; move them to another branch, then $fix_cmd"
    elif [ "$check" -eq 1 ]; then cause="fast-forward available"; fix="$fix_cmd (fast-forwards)"
    fi
    if [ -n "$cause" ]; then
      echo "gstack: fail revision — installed $installed is below the supported minimum $remote_min ($cause); fix: $fix (REVISION_BELOW_MINIMUM)"
      exit 1
    fi
    if ! git -C "$root" merge --ff-only -q "$target_sha" 2>/dev/null; then
      git -C "$root" fetch --quiet --unshallow origin "${target_branch:-$default}" 2>/dev/null
      git -C "$root" merge --ff-only -q "$target_sha" 2>/dev/null \
        || { echo "gstack: fail revision — installed $installed is below the supported minimum $remote_min (fast-forward failed); fix: git -C $root status, then $fix_cmd (REVISION_BELOW_MINIMUM)"; exit 1; }
    fi
    echo "gstack-capy-skill: upgraded $installed -> $(head -1 "$root/VERSION")"
    export GSTACK_CAPY_UPGRADED_FROM="$installed"
  fi
  # A checkout from before the release check takes whatever it is handed: hand it itself.
  if [ -n "$unreleased" ] && ! grep -q gstack_release_tagged "$root/bin/gstack-capy-session" 2>/dev/null \
     && ! git -C "$root" merge-base --is-ancestor "$target_sha" HEAD 2>/dev/null; then
    echo "gstack-capy-skill: gstack stays on ${installed:-unknown} because the newest commit on the stable branch ($(printf '%s' "$target_sha" | cut -c1-9)) has no release tag, so it is not a release"
    target_sha=$(git -C "$root" rev-parse HEAD) remote_version="$installed"
  fi
fi

session="$root/bin/gstack-capy-session"
if [ ! -x "$session" ]; then
  echo "gstack: fail installer — checkout at $root (installed $(head -1 "$root/VERSION" 2>/dev/null || echo unknown)) predates bin/gstack-capy-session${min_note:+ and the $min_note}; fix: check network access to $(git -C "$root" remote get-url origin 2>/dev/null || echo "$repo"), then $fix_cmd (it fast-forwards a checkout below the supported minimum)"
  exit 1
fi
# Legacy bridge: pre-revision-6 bin/gstack-capy-session ignores GSTACK_CAPY_TARGET_*
# and reads only FETCH_HEAD (expecting its branch label to match the local default
# branch), and prints bare bin/gstack-upgrade / bash install.sh fixes without a
# channel prefix. Keep FETCH_HEAD clean and qualify emitted fixes for it so a
# fresh shell stays on the selected channel even with conflicting config.yaml.
orig_channel="$GSTACK_UPDATE_CHANNEL"
legacy_fix_ch=""
legacy_session_ch=""
if ! grep -q 'GSTACK_CAPY_TARGET_SHA' "$session" 2>/dev/null; then
  git_dir=$(git -C "$root" rev-parse --absolute-git-dir 2>/dev/null)
  if [ -n "${GSTACK_CAPY_CLONED:-}" ]; then
    [ -n "$git_dir" ] && rm -f "$git_dir/FETCH_HEAD" 2>/dev/null || true
  elif [ -z "$target_sha" ]; then
    [ -n "$remote_min" ] && [ -n "$git_dir" ] && rm -f "$git_dir/FETCH_HEAD" 2>/dev/null || true
  else
    head_sha=$(git -C "$root" rev-parse HEAD 2>/dev/null || true)
    installed=$(head -1 "$root/VERSION" 2>/dev/null || true)
    if [ "$target_sha" = "$head_sha" ] \
      || git -C "$root" merge-base --is-ancestor "$target_sha" HEAD 2>/dev/null \
      || { [ "$target_branch" = stable ] && ! git -C "$root" merge-base --is-ancestor HEAD "$target_sha" 2>/dev/null \
           && case "$installed" in ''|*[!0-9.]*) false ;; esac \
           && case "$remote_version" in ''|*[!0-9.]*) false ;; esac \
           && ! below "$installed" "$remote_version"; }; then
      [ -n "$git_dir" ] && rm -f "$git_dir/FETCH_HEAD" 2>/dev/null || true
    elif [ "$orig_channel" = stable ]; then
      if [ -n "$git_dir" ]; then
        origin_url=$(git -C "$root" remote get-url origin 2>/dev/null || echo "$repo")
        tmp_fh=$(mktemp "$git_dir/.gstack-fetch-head.XXXXXX" 2>/dev/null || true)
        [ -n "$tmp_fh" ] && { printf "%s\t\tbranch '%s' of %s\n" "$target_sha" "${default:-main}" "$origin_url" > "$tmp_fh" && mv -f "$tmp_fh" "$git_dir/FETCH_HEAD" 2>/dev/null || rm -f "$tmp_fh"; }
      fi
      [ "$target_branch" != stable ] && [ "$check" -eq 0 ] && legacy_session_ch=main
    fi
  fi
  if [ "$orig_channel" = main ] || [ -n "$stable_below_min" ]; then
    legacy_fix_ch=main
  elif [ "$target_branch" = stable ]; then
    legacy_fix_ch=stable
  fi
fi
replace_lit() {
  local _s="$1" _pat="$2" _rep="$3" _out=""
  while [ -n "$_pat" ]; do
    case "$_s" in
      *"$_pat"*)
        _out="${_out}${_s%%"$_pat"*}${_rep}"
        _s="${_s#*"$_pat"}"
        ;;
      *) break ;;
    esac
  done
  _line="${_out}${_s}"
}
legacy_rewrite() {
  local _ch="$1" _line _upg="$root/bin/gstack-upgrade"
  while IFS= read -r _line || [ -n "$_line" ]; do
    case "$_line" in
      *"GSTACK_UPDATE_CHANNEL=$_ch GSTACK_UPGRADE_FORCE=1 $_upg"*) ;;
      *"GSTACK_UPGRADE_FORCE=1 $_upg"*) replace_lit "$_line" "GSTACK_UPGRADE_FORCE=1 $_upg" "GSTACK_UPDATE_CHANNEL=$_ch GSTACK_UPGRADE_FORCE=1 $_upg" ;;
    esac
    case "$_line" in
      *"fix: $_upg"*) replace_lit "$_line" "fix: $_upg" "fix: GSTACK_UPDATE_CHANNEL=$_ch $_upg" ;;
    esac
    case "$_line" in
      *"re-run $_upg"*) replace_lit "$_line" "re-run $_upg" "re-run GSTACK_UPDATE_CHANNEL=$_ch $_upg" ;;
    esac
    if [ "$orig_channel" = main ]; then
      case "$_line" in
        *"fix: bash $self"*) replace_lit "$_line" "fix: bash $self" "fix: GSTACK_UPDATE_CHANNEL=main bash $self" ;;
      esac
      case "$_line" in
        *"then bash $self"*) replace_lit "$_line" "then bash $self" "then GSTACK_UPDATE_CHANNEL=main bash $self" ;;
      esac
    fi
    printf '%s\n' "$_line"
  done
}
export GSTACK_CAPY_WRAPPER_REV="$GSTACK_CAPY_WRAPPER" GSTACK_CAPY_WRAPPER_PATH="$self" GSTACK_CAPY_REMOTE_MIN="${remote_min:-unknown}"
if [ -n "$default" ]; then export GSTACK_CAPY_DEFAULT_BRANCH="$default"; else unset GSTACK_CAPY_DEFAULT_BRANCH; fi
if [ -n "$target_sha" ]; then export GSTACK_CAPY_TARGET_SHA="$target_sha"; else unset GSTACK_CAPY_TARGET_SHA; fi
if [ -n "$target_branch" ]; then export GSTACK_CAPY_TARGET_BRANCH="$target_branch"; else unset GSTACK_CAPY_TARGET_BRANCH; fi
if [ -n "$stable_below_min" ]; then export GSTACK_CAPY_STABLE_BELOW_MIN=1; else unset GSTACK_CAPY_STABLE_BELOW_MIN; fi
if [ -n "$remote_version" ]; then export GSTACK_CAPY_REMOTE_VERSION="$remote_version"; else unset GSTACK_CAPY_REMOTE_VERSION; fi
[ "$check" -eq 0 ] && export GSTACK_CAPY_LOCK_HELD=1
if [ -n "$legacy_fix_ch" ]; then
  if [ "$check" -eq 1 ]; then
    "$session" --check --root "$root" ${args[@]+"${args[@]}"} | legacy_rewrite "$legacy_fix_ch"
  elif [ -n "$legacy_session_ch" ]; then
    GSTACK_UPDATE_CHANNEL="$legacy_session_ch" "$session" --root "$root" ${args[@]+"${args[@]}"} | legacy_rewrite "$legacy_fix_ch"
  else
    "$session" --root "$root" ${args[@]+"${args[@]}"} | legacy_rewrite "$legacy_fix_ch"
  fi
  exit "${PIPESTATUS[0]}"
fi
if [ "$check" -eq 1 ]; then
  exec "$session" --check --root "$root" ${args[@]+"${args[@]}"}
fi
exec "$session" --root "$root" ${args[@]+"${args[@]}"}
