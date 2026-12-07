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
      [ $# -ge 2 ] || die_usage "--scope requires a value (user or org)"
      scope="$2"
      shift 2
      ;;
    --scope=*)
      scope="${1#--scope=}"
      shift
      ;;
    --drive)
      [ $# -ge 2 ] || die_usage "--drive requires a directory path"
      drive_arg="$2"
      shift 2
      ;;
    --drive=*)
      drive_arg="${1#--drive=}"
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
      [ $# -ge 2 ] || die_usage "--for requires a skill name"
      for_skill="$2"
      shift 2
      ;;
    --for=*)
      for_skill="${1#--for=}"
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
tmp_agents=""
tmp_check_log=""
tmp_verify_log=""

cleanup() {
  local rc=$?
  if [ -n "$tmp_block" ]; then rm -f "$tmp_block"; fi
  if [ -n "$tmp_agents" ]; then rm -f "$tmp_agents"; fi
  if [ -n "$tmp_check_log" ]; then rm -f "$tmp_check_log"; fi
  if [ -n "$tmp_verify_log" ]; then rm -f "$tmp_verify_log"; fi
  return "$rc"
}
trap cleanup EXIT

# 1. Install tracked files from capy/skill/gstack/ into <drive>/skills/gstack/
#    without clobbering preferences.yaml.
skill_dest="$drive/skills/gstack"
mkdir -p "$skill_dest/scripts"

copy_skill_file() {
  local rel="$1"
  [ "$rel" != "preferences.yaml" ] || return 0
  [ -f "$skill_src/$rel" ] || return 0
  local dest_dir
  dest_dir="$(dirname "$skill_dest/$rel")"
  mkdir -p "$dest_dir"
  cp "$skill_src/$rel" "$skill_dest/$rel"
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
PREFS
fi

# 2. Build the starter AGENTS.md block and idempotently update <drive>/AGENTS.md.
tmp_block="$(mktemp "$drive/.gstack-bootstrap-block.XXXXXX")"
if [ "$merge_on_green" -eq 1 ]; then
  merge_policy_line='- **Merge policy (merge-on-green opted in):** Once `/gstack-ship` produces a verified receipt at the final head and every required check passes at that exact head, the Captain or designated merge owner may merge on green without re-asking. Individual worker lanes still stop at `READY` and hand off to the merge owner.'
else
  merge_policy_line='- **Merge policy (safe default):** Never merge a pull request without the user'\''s explicit approval in the conversation. Stop at a verified `READY` PR and wait for the user'\''s word.'
fi

cat <<BLOCK > "$tmp_block"
$MARKER_START
## gstack (Software Factory)

At the start of each session on a Capy cloud machine, load the \`gstack\` skill and run its installation check (\`bash scripts/install.sh --check\`, resolved relative to the \`gstack\` skill's \`SKILL.md\`) before starting work. If the check fails, follow the skill's session-start steps; treat a session with no \`gstack: ok\` line from this machine as having no gstack and run no gstack workflow. Repeat this check on each separate task machine.

Read \`factory.md\` once per session for the Software Factory workflow rules (plan new functionality with \`/autoplan\` including a zero-LLM baseline check, run \`/gstack-ship\` to a verified receipt before calling a PR ready, use a different provider model family for outside-voice reviews and eval judges, and keep plain Markdown \`notes/\` + your 10-line Owner Card up to date).

$merge_policy_line
- **Work autonomously, ask plainly:** Keep working on scoped tasks without asking whether to continue; stop only for a product decision, spend over cap, access, or credentials. Never rotate keys automatically or expose secrets.
$MARKER_END
BLOCK

agents_file="$drive/AGENTS.md"
tmp_agents="$(mktemp "$drive/.AGENTS.md.tmp.XXXXXX")"

if [ ! -e "$agents_file" ]; then
  cp "$tmp_block" "$tmp_agents"
  chmod 0644 "$tmp_agents"
  mv "$tmp_agents" "$agents_file"
  tmp_agents=""
else
  marker_scan="$(
    MARKER_START="$MARKER_START" MARKER_END="$MARKER_END" awk '
      BEGIN { sc = 0; ec = 0; sl = 0; el = 0 }
      { line = $0; sub(/\r$/, "", line) }
      line == ENVIRON["MARKER_START"] { sc++; if (sl == 0) sl = NR }
      line == ENVIRON["MARKER_END"] { ec++; el = NR }
      END { printf "%d %d %d %d\n", sc, ec, sl, el }
    ' "$agents_file"
  )"
  read -r start_count end_count start_line end_line <<< "$marker_scan"

  if [ "$start_count" -eq 0 ] && [ "$end_count" -eq 0 ]; then
    if [ -s "$agents_file" ]; then
      cp "$agents_file" "$tmp_agents"
      if [ -n "$(tail -c 1 "$agents_file" | tr -d '\n')" ]; then
        printf '\n' >> "$tmp_agents"
      fi
      if [ -n "$(tail -n 1 "$agents_file")" ]; then
        printf '\n' >> "$tmp_agents"
      fi
      cat "$tmp_block" >> "$tmp_agents"
    else
      cp "$tmp_block" "$tmp_agents"
    fi
  elif [ "$start_count" -eq 1 ] && [ "$end_count" -eq 1 ] && [ "$start_line" -lt "$end_line" ]; then
    BOOTSTRAP_BLOCK_FILE="$tmp_block" awk -v s="$start_line" -v e="$end_line" '
      NR < s { print }
      NR == s {
        bf = ENVIRON["BOOTSTRAP_BLOCK_FILE"]
        while ((getline line < bf) > 0) print line
        close(bf)
      }
      NR > e { print }
    ' "$agents_file" > "$tmp_agents"
  else
    die "malformed bootstrap markers in $agents_file (found $start_count start and $end_count end markers; fix or remove them and re-run)"
  fi

  chmod 0644 "$tmp_agents"
  mv "$tmp_agents" "$agents_file"
  tmp_agents=""
fi

# 3. Verify (and install if missing) gstack on this machine via scripts/install.sh.
install_script="$skill_dest/scripts/install.sh"
if [ "$skip_check" -eq 0 ]; then
  if [ "$check_only" -eq 1 ]; then
    check_for="${for_skill:-none}"
    tmp_check_log="$(mktemp "${TMPDIR:-/tmp}/gstack-capy-bootstrap-check.XXXXXX")"
    rc=0
    bash "$install_script" --check --for "$check_for" > "$tmp_check_log" 2>&1 || rc=$?
    cat "$tmp_check_log"
    if [ "$rc" -ne 0 ] || ! grep -q '^gstack: ok ' "$tmp_check_log"; then
      die "install.sh --check --for $check_for did not return gstack: ok (exit $rc)"
    fi
  else
    check_args=(--check)
    install_args=()
    if [ -n "$for_skill" ]; then
      check_args+=(--for "$for_skill")
      install_args+=(--for "$for_skill")
    fi

    tmp_check_log="$(mktemp "${TMPDIR:-/tmp}/gstack-capy-bootstrap-check.XXXXXX")"
    rc=0
    bash "$install_script" "${check_args[@]}" > "$tmp_check_log" 2>&1 || rc=$?
    cat "$tmp_check_log"

    if [ "$rc" -eq 0 ] && grep -q '^gstack: ok ' "$tmp_check_log"; then
      :
    elif [ "$for_skill" != "none" ] && grep -q '^gstack: fail not-installed' "$tmp_check_log"; then
      bash "$install_script" ${install_args[@]+"${install_args[@]}"}
      tmp_verify_log="$(mktemp "${TMPDIR:-/tmp}/gstack-capy-bootstrap-verify.XXXXXX")"
      rc2=0
      bash "$install_script" "${check_args[@]}" > "$tmp_verify_log" 2>&1 || rc2=$?
      cat "$tmp_verify_log"
      if [ "$rc2" -ne 0 ] || ! grep -q '^gstack: ok ' "$tmp_verify_log"; then
        die "install.sh --check still failed after install (exit $rc2)"
      fi
    else
      die "install.sh --check did not return gstack: ok (exit $rc)"
    fi
  fi
fi

# 4. Crisp machine- and human-readable summary + exact next steps.
merge_label="no"
if [ "$merge_on_green" -eq 1 ]; then
  merge_label="yes"
fi

printf 'CAPY_BOOTSTRAP: ok drive=%s scope=%s merge_on_green=%s\n' "$drive" "$scope" "$merge_label"
printf 'Installed skill: %s\n' "$skill_dest"
printf 'Updated AGENTS.md: %s\n' "$agents_file"
printf 'Next steps for your Capy agent:\n'
if [ "$merge_on_green" -eq 1 ]; then
  printf '1. Confirm autonomous merge-on-green is active (opted in via --merge-on-green; re-run without --merge-on-green anytime to restore safe ask-before-merge).\n'
else
  printf '1. Ask the user ONE short question: do they want to opt into autonomous merge-on-green once required checks pass? (Default is safe ask-before-merge; if yes, re-run: bash %s/bootstrap.sh --merge-on-green)\n' "$script_dir"
fi
printf '2. Offer to create a Captain for their primary repository with a starter CREW.md (templates live in captain/templates/ with /captain; see crew/docs/recommended-harness.md).\n'
