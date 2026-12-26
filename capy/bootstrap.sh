#!/usr/bin/env bash
# One-shot Capy bootstrapper for gstack ("load gstack").
#
# Installs capy/skill/gstack/ into the user's (or org's) Capy Drive without
# clobbering an existing preferences.yaml, idempotently writes a safe starter
# AGENTS.md block bounded by sentinel markers, and runs scripts/install.sh
# to verify (or install + verify) gstack on this machine.
#
# Usage:
#   bash capy/bootstrap.sh [options]
#
# Options:
#   --scope user|org      Target Drive scope for auto-detection (default: user)
#   --drive <path>        Explicit Capy Drive directory (overrides GSTACK_CAPY_DRIVE_DIR)
#   --merge-on-green      Opt in to autonomous merge-on-green in starter AGENTS.md
#                         (default: safe ask-before-merge)
#   --check-only          Skip machine install fallback; run install.sh --check
#                         (defaults to --for none unless --for is given)
#   --skip-check          Skip running install.sh altogether (Drive setup only)
#   --for <skill>         Forward --for <skill> to install.sh (e.g. ship, autoplan, none)
#   -h, --help            Show this help message and exit
#
# Environment:
#   GSTACK_CAPY_DRIVE_DIR Explicit Drive directory override (overridden by --drive)
set -euo pipefail
BASH_COMPAT=50

MARKER_START="<!-- gstack-capy-bootstrap:start -->"
MARKER_END="<!-- gstack-capy-bootstrap:end -->"

usage() {
  cat <<'USAGE'
Usage: bash capy/bootstrap.sh [options]

One-shot gstack bootstrapper for Capy (Software Factory).

Options:
  --scope user|org      Target Capy Drive scope for auto-detection (default: user)
  --drive <path>        Explicit Capy Drive directory (overrides GSTACK_CAPY_DRIVE_DIR)
  --merge-on-green      Opt in to autonomous merge-on-green in starter AGENTS.md
                        (default: safe ask-before-merge)
  --check-only          Skip machine install step; run install.sh --check
                        (defaults to --for none unless --for is given)
  --skip-check          Skip running install.sh altogether (Drive setup only)
  --for <skill>         Forward --for <skill> to install.sh (e.g. ship, autoplan, none)
  -h, --help            Show this help message and exit

Environment:
  GSTACK_CAPY_DRIVE_DIR Explicit Drive directory override (lower precedence than --drive)
USAGE
}

die() {
  printf 'capy/bootstrap.sh: %s\n' "$*" >&2
  exit 1
}

die_usage() {
  printf 'capy/bootstrap.sh: %s\n' "$*" >&2
  printf 'Run with --help for usage.\n' >&2
  exit 2
}

scope="user"
drive_arg=""
merge_on_green=0
check_only=0
skip_check=0
for_skill=""

while [ $# -gt 0 ]; do
  case "$1" in
    --scope)
      [ $# -ge 2 ] && [ -n "$2" ] || die_usage "--scope requires a value (user or org)"
      scope="$2"
      shift 2
      ;;
    --scope=*)
      scope="${1#--scope=}"
      [ -n "$scope" ] || die_usage "--scope requires a value (user or org)"
      shift
      ;;
    --drive)
      [ $# -ge 2 ] && [ -n "$2" ] || die_usage "--drive requires a non-empty directory path"
      drive_arg="$2"
      shift 2
      ;;
    --drive=*)
      drive_arg="${1#--drive=}"
      [ -n "$drive_arg" ] || die_usage "--drive requires a non-empty directory path"
      shift
      ;;
    --merge-on-green)
      merge_on_green=1
      shift
      ;;
    --check-only)
      check_only=1
      shift
      ;;
    --skip-check)
      skip_check=1
      shift
      ;;
    --for)
      [ $# -ge 2 ] && [ -n "$2" ] || die_usage "--for requires a non-empty skill name"
      for_skill="$2"
      shift 2
      ;;
    --for=*)
      for_skill="${1#--for=}"
      [ -n "$for_skill" ] || die_usage "--for requires a non-empty skill name"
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

case "$scope" in
  user|org) ;;
  *) die_usage "invalid --scope '$scope' (expected 'user' or 'org')" ;;
esac

if [ -n "$drive_arg" ]; then
  raw_drive="$drive_arg"
elif [ -n "${GSTACK_CAPY_DRIVE_DIR:-}" ]; then
  raw_drive="$GSTACK_CAPY_DRIVE_DIR"
else
  [ -n "${HOME:-}" ] || die "HOME is not set; pass --drive <path> (or set GSTACK_CAPY_DRIVE_DIR=<path>)"
  drive_root="$HOME/.capy/drive"
  matches=()
  if [ -d "$drive_root" ]; then
    for entry in "$drive_root/${scope}-"*; do
      if [ -d "$entry" ]; then
        matches+=("$entry")
      fi
    done
  fi

  match_count=${#matches[@]}
  if [ "$match_count" -eq 0 ]; then
    {
      printf 'capy/bootstrap.sh: no %s Capy Drive directory found matching %s/%s-*\n' "$scope" "$drive_root" "$scope"
      if [ -d "$drive_root" ]; then
        found_any=0
        printf 'Found under %s:\n' "$drive_root"
        for entry in "$drive_root"/*; do
          if [ -e "$entry" ]; then
            printf '  - %s\n' "$entry"
            found_any=1
          fi
        done
        if [ "$found_any" -eq 0 ]; then
          printf '  (empty)\n'
        fi
      else
        printf 'Directory does not exist: %s\n' "$drive_root"
      fi
      printf 'Fix: pass --drive <path> (or set GSTACK_CAPY_DRIVE_DIR=<path>) to select your Capy Drive directory.\n'
    } >&2
    exit 1
  elif [ "$match_count" -gt 1 ]; then
    {
      printf 'capy/bootstrap.sh: found %d matching %s Capy Drive directories under %s:\n' "$match_count" "$scope" "$drive_root"
      for entry in "${matches[@]}"; do
        printf '  - %s\n' "$entry"
      done
      printf 'Fix: pass --drive <path> (or set GSTACK_CAPY_DRIVE_DIR=<path>) to choose one.\n'
    } >&2
    exit 1
  fi
  raw_drive="${matches[0]}"
fi

[ -n "$raw_drive" ] || die "drive path must not be empty"
[ -d "$raw_drive" ] || die "drive directory does not exist: $raw_drive (create it or pass --drive <path>)"
drive="$(cd "$raw_drive" && pwd -P)"

script_dir="$(cd "$(dirname "$0")" && pwd -P)"
repo_root="$(cd "$script_dir/.." && pwd -P)"
skill_src="$script_dir/skill/gstack"

[ -f "$skill_src/SKILL.md" ] || die "missing skill source: $skill_src/SKILL.md"
[ -f "$skill_src/scripts/install.sh" ] || die "missing skill installer: $skill_src/scripts/install.sh"

tmp_block=""
tmp_snap=""
tmp_rendered=""
tmp_agents=""
tmp_copy=""
tmp_check_log=""
tmp_verify_log=""

cleanup() {
  local rc=$?
  if [ -n "$tmp_block" ]; then rm -f "$tmp_block"; fi
  if [ -n "$tmp_snap" ]; then rm -f "$tmp_snap"; fi
  if [ -n "$tmp_rendered" ]; then rm -f "$tmp_rendered"; fi
  if [ -n "$tmp_agents" ]; then rm -f "$tmp_agents"; fi
  if [ -n "$tmp_copy" ]; then rm -f "$tmp_copy"; fi
  if [ -n "$tmp_check_log" ]; then rm -f "$tmp_check_log"; fi
  if [ -n "$tmp_verify_log" ]; then rm -f "$tmp_verify_log"; fi
  return "$rc"
}
trap cleanup EXIT

# Ensure every path component under $drive is a real directory (never a symlink)
# and resolves strictly inside $drive.
ensure_real_drive_dir() {
  local rel_dir="$1"
  local cur="$drive"
  local part
  local old_ifs="$IFS"
  IFS='/'
  for part in $rel_dir; do
    [ -n "$part" ] || continue
    [ "$part" != "." ] || continue
    [ "$part" != ".." ] || die "refusing parent traversal in destination path: $rel_dir"
    cur="$cur/$part"
    if [ -L "$cur" ]; then
      IFS="$old_ifs"
      die "refusing symlink destination directory inside Drive: $cur"
    fi
    if [ -e "$cur" ] && [ ! -d "$cur" ]; then
      IFS="$old_ifs"
      die "expected directory but found non-directory inside Drive: $cur"
    fi
    if [ ! -d "$cur" ]; then
      mkdir "$cur"
    fi
  done
  IFS="$old_ifs"
  local resolved
  resolved="$(cd "$cur" && pwd -P)"
  case "$resolved" in
    "$drive"|"$drive"/*) ;;
    *) die "destination directory escapes Drive root: $cur -> $resolved" ;;
  esac
}

# 1. Install tracked files from capy/skill/gstack/ into <drive>/skills/gstack/
#    without clobbering preferences.yaml or following destination symlinks.
ensure_real_drive_dir "skills/gstack/scripts"
skill_dest="$drive/skills/gstack"

copy_skill_file() {
  local rel="$1"
  [ "$rel" != "preferences.yaml" ] || return 0
  case "$rel" in
    /*|*../*|*/..|..) die "refusing unsafe relative skill path: $rel" ;;
  esac
  [ -f "$skill_src/$rel" ] || return 0
  local rel_dir
  rel_dir="$(dirname "$rel")"
  if [ "$rel_dir" = "." ]; then
    ensure_real_drive_dir "skills/gstack"
  else
    ensure_real_drive_dir "skills/gstack/$rel_dir"
  fi
  local dest_file="$skill_dest/$rel"
  local dest_dir
  dest_dir="$(dirname "$dest_file")"
  if [ -L "$dest_file" ]; then
    die "refusing symlink destination file inside Drive: $dest_file"
  fi
  tmp_copy="$(mktemp "$dest_dir/.gstack-copy.XXXXXX")"
  cp "$skill_src/$rel" "$tmp_copy"
  chmod 0644 "$tmp_copy"
  if [ -L "$dest_file" ]; then
    die "refusing symlink destination file inside Drive: $dest_file"
  fi
  mv -f "$tmp_copy" "$dest_file"
  tmp_copy=""
}

copied_any=0
if command -v git >/dev/null 2>&1 && git -C "$repo_root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  while IFS= read -r tracked; do
    [ -n "$tracked" ] || continue
    rel="${tracked#capy/skill/gstack/}"
    copy_skill_file "$rel"
    copied_any=1
  done < <(git -C "$repo_root" ls-files -- capy/skill/gstack)
fi

if [ "$copied_any" -eq 0 ]; then
  while IFS= read -r abs_file; do
    [ -n "$abs_file" ] || continue
    rel="${abs_file#"$skill_src/"}"
    case "$rel" in
      .*|*/.*) continue ;;
    esac
    copy_skill_file "$rel"
  done < <(find "$skill_src" -type f | LC_ALL=C sort)
fi

for required_file in SKILL.md captain.md factory.md lane-card.md scripts/install.sh; do
  [ -f "$skill_dest/$required_file" ] || die "expected installed skill file missing: $skill_dest/$required_file"
done
chmod +x "$skill_dest/scripts/install.sh"

prefs_file="$skill_dest/preferences.yaml"
if [ -L "$prefs_file" ]; then
  die "refusing symlink preferences file inside Drive: $prefs_file"
fi
if [ ! -e "$prefs_file" ]; then
  cat <<'PREFS' > "$prefs_file"
# gstack preferences for Capy (preserved across bootstrap and upgrade runs)
#
# Uncomment and set your preferred agent model family or <provider>/<model> id.
# Supported values: host (default — keep each session's own model), opus, astra,
# sol, neon, or an explicit <provider>/<model> id.
# Cross-family outside-voice reviews always use a different model family.
#
# agent_model: host
#
# Optional: route UX, UI, and design work (specs, mockups, UI builds, design
# polish) to a dedicated model while keeping backend/infra/test work on
# agent_model. Unset falls back to agent_model (then host).
# Cross-family reviewers must still use a different provider family than the
# authoring model (for example, OpenAI or Google when Anthropic authors UX/UI).
#
# ux_design_model: fable
PREFS
fi

# 2. Build the starter AGENTS.md block and idempotently update <drive>/AGENTS.md
#    from a single snapshot while preserving any existing file mode.
tmp_block="$(mktemp "${TMPDIR:-/tmp}/gstack-bootstrap-block.XXXXXX")"
merge_ask='- **Merge policy (safe default):** Never merge a pull request without the user'\''s explicit approval in the conversation.'
merge_green='- **Merge policy (merge-on-green opted in):** Whoever wrote a change merges it once every required check is green on that exact commit, without asking again.'
if [ "$merge_on_green" -eq 1 ]; then merge_policy_line="$merge_green"; else merge_policy_line="$merge_ask"; fi

bootstrap_body() {
  cat <<BLOCK
## gstack
At the start of a session on a Capy cloud machine, load the \`gstack\` skill and run its \`scripts/install.sh --check\`. Without a \`gstack: ok\` line from this machine, run no gstack skill. How a crew works: the skill's \`factory.md\`.
$1
- Ask before spending money nobody approved. Never rotate keys or expose secrets.
BLOCK
}

# A block is gstack's own when its text is what one of the versions wrote.
# These four are the ones that went out before December 25, 2026.
written_blocks="7505c2562c3d3db51e4e9c6e4b69d2b8ea12300a 676ea5e3fd11daa1eeb7b5f80a288e4807f49434 cad675fb147e00fa097c1bf88aedbb3bce7140d8 cc4dcf8fb864d88403d303278664cf0ee1ac7197
$(bootstrap_body "$merge_ask" | git -C "$repo_root" hash-object --stdin) $(bootstrap_body "$merge_green" | git -C "$repo_root" hash-object --stdin)"

{ printf '%s\n' "$MARKER_START"; bootstrap_body "$merge_policy_line"; printf '%s\n' "$MARKER_END"; } > "$tmp_block"

agents_file="$drive/AGENTS.md"
kept_block=0
if [ -L "$agents_file" ]; then
  die "refusing symlink AGENTS.md inside Drive: $agents_file"
fi

if [ ! -e "$agents_file" ]; then
  tmp_agents="$(mktemp "$drive/.AGENTS.md.tmp.XXXXXX")"
  cp "$tmp_block" "$tmp_agents"
  chmod 0644 "$tmp_agents"
  if [ -e "$agents_file" ] || [ -L "$agents_file" ]; then
    die "AGENTS.md appeared concurrently during update; re-run bootstrap"
  fi
  mv "$tmp_agents" "$agents_file"
  tmp_agents=""
else
  tmp_snap="$(mktemp "${TMPDIR:-/tmp}/gstack-bootstrap-snap.XXXXXX")"
  tmp_rendered="$(mktemp "${TMPDIR:-/tmp}/gstack-bootstrap-render.XXXXXX")"
  cp -p "$agents_file" "$tmp_snap"

  marker_scan="$(
    MARKER_START="$MARKER_START" MARKER_END="$MARKER_END" awk '
      BEGIN { sc = 0; ec = 0; sl = 0; el = 0 }
      { line = $0; sub(/\r$/, "", line) }
      line == ENVIRON["MARKER_START"] { sc++; if (sl == 0) sl = NR }
      line == ENVIRON["MARKER_END"] { ec++; el = NR }
      END { printf "%d %d %d %d\n", sc, ec, sl, el }
    ' "$tmp_snap"
  )"
  read -r start_count end_count start_line end_line <<< "$marker_scan"

  if [ "$start_count" -eq 0 ] && [ "$end_count" -eq 0 ]; then
    if [ -s "$tmp_snap" ]; then
      cp "$tmp_snap" "$tmp_rendered"
      if [ -n "$(tail -c 1 "$tmp_snap" | tr -d '\n')" ]; then
        printf '\n' >> "$tmp_rendered"
      fi
      if [ -n "$(tail -n 1 "$tmp_snap")" ]; then
        printf '\n' >> "$tmp_rendered"
      fi
      cat "$tmp_block" >> "$tmp_rendered"
    else
      cp "$tmp_block" "$tmp_rendered"
    fi
  elif [ "$start_count" -eq 1 ] && [ "$end_count" -eq 1 ] && [ "$start_line" -lt "$end_line" ]; then
    current_block="$(awk -v s="$start_line" -v e="$end_line" 'NR > s && NR < e { sub(/\r$/, ""); print }' "$tmp_snap" | git -C "$repo_root" hash-object --stdin)"
    case " $(printf '%s' "$written_blocks" | tr '\n' ' ') " in
      *" $current_block "*)
        BOOTSTRAP_BLOCK_FILE="$tmp_block" awk -v s="$start_line" -v e="$end_line" '
          NR < s { print }
          NR == s {
            bf = ENVIRON["BOOTSTRAP_BLOCK_FILE"]
            while ((getline line < bf) > 0) print line
            close(bf)
          }
          NR > e { print }
        ' "$tmp_snap" > "$tmp_rendered"
        ;;
      *)
        cp "$tmp_snap" "$tmp_rendered"
        kept_block=1
        printf 'NOTE: the gstack section in %s was changed by someone, so it stays as it is. Today it would say:\n%s\n' "$agents_file" "$(bootstrap_body "$merge_policy_line")"
        ;;
    esac
  else
    die "malformed bootstrap markers in $agents_file (found $start_count start and $end_count end markers; fix or remove them and re-run)"
  fi

  tmp_agents="$(mktemp "$drive/.AGENTS.md.tmp.XXXXXX")"
  cp -p "$tmp_snap" "$tmp_agents"
  cat "$tmp_rendered" > "$tmp_agents"
  if [ -L "$agents_file" ] || ! cmp -s "$tmp_snap" "$agents_file"; then
    die "AGENTS.md changed concurrently during update; re-run bootstrap"
  fi
  mv "$tmp_agents" "$agents_file"
  tmp_agents=""
fi

# 3. Verify (and install if missing) gstack on this machine via scripts/install.sh.
install_script="$skill_dest/scripts/install.sh"
if [ "$skip_check" -eq 0 ]; then
  if [ "$check_only" -eq 1 ]; then
    check_for="${for_skill:-none}"
    if [ "$check_for" = "none" ]; then
      ok_pattern='^gstack: ok not-needed for=none'
    else
      ok_pattern='^gstack: ok [0-9]'
    fi
    tmp_check_log="$(mktemp "${TMPDIR:-/tmp}/gstack-capy-bootstrap-check.XXXXXX")"
    rc=0
    bash "$install_script" --check --for "$check_for" > "$tmp_check_log" 2>&1 || rc=$?
    cat "$tmp_check_log"
    if [ "$rc" -ne 0 ] || ! grep -q "$ok_pattern" "$tmp_check_log"; then
      die "install.sh --check --for $check_for did not return expected gstack: ok trailer (exit $rc)"
    fi
  else
    check_args=(--check)
    install_args=()
    if [ -n "$for_skill" ]; then
      check_args+=(--for "$for_skill")
      install_args+=(--for "$for_skill")
    fi
    if [ "$for_skill" = "none" ]; then
      ok_pattern='^gstack: ok not-needed for=none'
    else
      ok_pattern='^gstack: ok [0-9]'
    fi

    tmp_check_log="$(mktemp "${TMPDIR:-/tmp}/gstack-capy-bootstrap-check.XXXXXX")"
    rc=0
    bash "$install_script" "${check_args[@]}" > "$tmp_check_log" 2>&1 || rc=$?
    cat "$tmp_check_log"

    if [ "$rc" -eq 0 ] && grep -q "$ok_pattern" "$tmp_check_log"; then
      :
    elif [ "$for_skill" != "none" ] && grep -q '^gstack: fail not-installed' "$tmp_check_log"; then
      bash "$install_script" ${install_args[@]+"${install_args[@]}"}
      tmp_verify_log="$(mktemp "${TMPDIR:-/tmp}/gstack-capy-bootstrap-verify.XXXXXX")"
      rc2=0
      bash "$install_script" "${check_args[@]}" > "$tmp_verify_log" 2>&1 || rc2=$?
      cat "$tmp_verify_log"
      if [ "$rc2" -ne 0 ] || ! grep -q "$ok_pattern" "$tmp_verify_log"; then
        die "install.sh --check still failed after install (exit $rc2)"
      fi
    else
      die "install.sh --check did not return expected gstack: ok trailer (exit $rc)"
    fi
  fi
fi

# 4. Crisp machine- and human-readable summary + exact shell-quoted next steps.
merge_label="no"
if [ "$merge_on_green" -eq 1 ]; then
  merge_label="yes"
fi
if [ "$kept_block" -eq 1 ]; then
  merge_label="unchanged"
fi

rerun_cmd="bash $(printf '%q' "$script_dir/bootstrap.sh") --scope $(printf '%q' "$scope") --drive $(printf '%q' "$drive")"
if [ -n "$for_skill" ]; then
  rerun_cmd="$rerun_cmd --for $(printf '%q' "$for_skill")"
fi
if [ "$check_only" -eq 1 ]; then
  rerun_cmd="$rerun_cmd --check-only"
fi
if [ "$skip_check" -eq 1 ]; then
  rerun_cmd="$rerun_cmd --skip-check"
fi

printf 'CAPY_BOOTSTRAP: ok drive=%s scope=%s merge_on_green=%s\n' "$drive" "$scope" "$merge_label"
printf 'Installed skill: %s\n' "$skill_dest"
[ "$kept_block" -eq 1 ] || printf 'Updated AGENTS.md: %s\n' "$agents_file"
printf 'Next steps for your Capy agent:\n'
if [ "$kept_block" -eq 1 ]; then
  printf '1. The merge policy in the edited gstack section of AGENTS.md still applies. Change that line there if the user wants another one.\n'
elif [ "$merge_on_green" -eq 1 ]; then
  printf '1. Confirm autonomous merge-on-green is active (opted in via --merge-on-green; re-run: %s anytime to restore safe ask-before-merge).\n' "$rerun_cmd"
else
  printf '1. Ask the user ONE short question: do they want to opt into autonomous merge-on-green once required checks pass? (Default is safe ask-before-merge; if yes, re-run: %s --merge-on-green)\n' "$rerun_cmd"
fi
printf '2. Offer to create a Captain for their primary repository with /captain: one page, and it asks for a daily spending limit first (setup: crew/docs/recommended-harness.md).\n'
