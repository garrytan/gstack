#!/usr/bin/env bash
# Migration: v1.27.0.0 — rename gstack-brain-* → gstack-artifacts-*
#
# Phase C of the v1.27.0.0 plan. Hard-rename, no compat shim. Steps:
#   1. gh_repo_renamed       — gh/glab repo rename gstack-brain-$USER →
#                              gstack-artifacts-$USER (skipped on user opt-out)
#   2. remote_txt_renamed    — mv ~/.gstack-brain-remote.txt → artifacts-remote.txt
#   3. config_key_renamed    — rewrite gbrain_sync_mode → artifacts_sync_mode
#                              in ~/.gstack/config.yaml
#   4. claude_md_block_rewritten — find-and-replace any existing GBrain
#                              Configuration block that references "Memory sync"
#   5. sources_swapped       — gbrain sources add new (verify) → remove old
#                              (codex Finding #6: add-before-remove ordering)
#   6. done                  — write touchfile, delete journal
#
# Interruption-safe via journal at ~/.gstack/.migrations/v1.27.0.0.journal:
# each step writes its name on success; re-entry resumes from the next un-done
# step. Done touchfile at ~/.gstack/.migrations/v1.27.0.0.done.
#
# Three host-mode branches per the plan:
#   Local CLI + GitHub  — all steps run automatically
#   Local CLI + GitLab  — same with glab repo rename
#   Remote MCP only     — steps 1-4 still run; step 5 prints commands for
#                         the brain admin to run on the brain host
#
# All steps are idempotent. Re-running after partial completion is safe.
# Heredoc delivery guard. bash 5.2+ writes a heredoc body <=64KiB through a
# pipe in the forked child before exec, with no reader on the other end. On
# macOS under pipe-KVA pressure a fresh pipe gets a 512-byte buffer, so any
# body >=512B blocks write() forever and the script hangs at startup with no
# output. Compat level 50 restores the tempfile path. These scripts are
# bash-3.2-clean, so the compat level costs them nothing. Not exported: the
# guard is per-script, and it survives `bash script.sh` call sites that
# bypass the shebang.
BASH_COMPAT=50

set -euo pipefail

if [ -z "${HOME:-}" ]; then
  echo "  [v1.27.0.0] HOME is unset — skipping migration." >&2
  exit 0
fi

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
_gstack_migration_dir="${BASH_SOURCE[0]//\\//}"; _gstack_migration_dir="${_gstack_migration_dir%/*}"
. "${_gstack_migration_dir}/../../bin/gstack-state-root.sh" 2>/dev/null || { echo "$0: cannot resolve the gstack state root: ${_gstack_migration_dir}/../../bin/gstack-state-root.sh is missing. fix: reinstall with ./setup or /gstack-upgrade (docs/state-root.md)" >&2; exit 1; }
gstack_state_root_select; GSTACK_HOME="$_gstack_sr_root"
SKILLS_DIR="${HOME}/.claude/skills"
BIN_DIR="${SKILLS_DIR}/gstack/bin"
CONFIG_BIN="${BIN_DIR}/gstack-config"
URL_BIN="${BIN_DIR}/gstack-artifacts-url"

MIGRATION_DIR="${GSTACK_HOME}/.migrations"
JOURNAL="${MIGRATION_DIR}/v1.27.0.0.journal"
DONE="${MIGRATION_DIR}/v1.27.0.0.done"
SKIPPED="${MIGRATION_DIR}/v1.27.0.0.skipped-by-user"

# Real, copy-pasteable re-run command for every remediation message below.
# There is no runner re-ask: the upgrade runners' version windows never
# re-select an already-passed migration, so the only honest remediation is
# a direct invocation of this script ($0-derived so it survives any cwd).
SELF_PATH="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
RERUN_CMD="GSTACK_MIGRATE_ASSUME_YES=1 bash ${SELF_PATH}"

USER_NAME="${USER:-$(whoami 2>/dev/null || echo unknown)}"
OLD_REPO_NAME="gstack-brain-${USER_NAME}"
NEW_REPO_NAME="gstack-artifacts-${USER_NAME}"
OLD_REMOTE_TXT="${HOME}/.gstack-brain-remote.txt"
NEW_REMOTE_TXT="${HOME}/.gstack-artifacts-remote.txt"
OLD_SOURCE_ID="${OLD_REPO_NAME}"
NEW_SOURCE_ID="${NEW_REPO_NAME}"

# ---------------------------------------------------------------------------
# Journal helpers
# ---------------------------------------------------------------------------
mkdir -p "$MIGRATION_DIR"

# Already done? exit silently.
[ -f "$DONE" ] && exit 0

# User opted out previously? exit silently. (To re-run after an opt-out:
# rm the skipped-by-user marker, then invoke this script directly.)
[ -f "$SKIPPED" ] && exit 0

journal_done() {
  # Returns 0 if the named step is recorded as complete in the journal.
  local step="$1"
  [ -f "$JOURNAL" ] && grep -q "^${step}$" "$JOURNAL" 2>/dev/null
}

mark_done() {
  local step="$1"
  echo "$step" >> "$JOURNAL"
}

# First non-empty recorded remote URL from the legacy or migrated remote file.
recorded_remote_url() {
  local f url=""
  for f in "$OLD_REMOTE_TXT" "$NEW_REMOTE_TXT"; do
    if [ -f "$f" ]; then
      url=$(head -1 "$f" 2>/dev/null | tr -d '[:space:]' || true)
      [ -n "$url" ] && break
    fi
  done
  printf '%s' "$url"
}

# Lowercased host from a git remote URL (https://, ssh://, or SCP-style user@host:path).
remote_url_host() {
  local u="$1" rest host=""
  u="${u%%[?#]*}"
  case "$u" in
    *://*)
      rest="${u#*://}"
      rest="${rest%%/*}"
      rest="${rest##*@}"
      host="${rest%%:*}"
      ;;
    *:*)
      rest="${u%%:*}"
      host="${rest##*@}"
      ;;
  esac
  printf '%s' "$host" | tr '[:upper:]' '[:lower:]'
}

# Normalized "<owner>/<repo>" from a github.com (or ssh.github.com) remote URL,
# or empty if the URL targets another host/alias or does not carry both segments.
recorded_github_owner_repo() {
  local url path_part
  url=$(recorded_remote_url)
  [ -n "$url" ] || return 0
  case "$(remote_url_host "$url")" in
    github.com|ssh.github.com) ;;
    *) return 0 ;;
  esac
  url="${url%%[?#]*}"
  while [ "${url%/}" != "$url" ]; do
    url="${url%/}"
  done
  case "$url" in
    *://*)
      path_part="${url#*://}"
      case "$path_part" in
        */*) path_part="${path_part#*/}" ;;
        *) return 0 ;;
      esac
      ;;
    *:*)
      path_part="${url#*:}"
      ;;
    *)
      return 0
      ;;
  esac
  while [ "${path_part#/}" != "$path_part" ]; do
    path_part="${path_part#/}"
  done
  case "$path_part" in
    */*/*) return 0 ;;
    */*)
      [ -n "${path_part%%/*}" ] && [ -n "${path_part#*/}" ] || return 0
      printf '%s' "$path_part"
      ;;
    *) return 0 ;;
  esac
}

# The GitHub owner of the brain repo, from the recorded remote URL
# (https://github.com/<owner>/<repo> or git@github.com:<owner>/<repo>), else
# the authenticated gh user. `gh repo rename --repo` and `gh repo edit` need
# the "[HOST/]OWNER/REPO" form; a bare name always fails (#1437).
repo_owner() {
  local owner_repo owner=""
  owner_repo=$(recorded_github_owner_repo)
  [ -n "$owner_repo" ] && owner="${owner_repo%%/*}"
  [ -z "$owner" ] && owner=$(gh api user --jq .login 2>/dev/null || true)
  printf '%s' "$owner"
}

# The brain repo's name as recorded in the GitHub remote URL, without ".git".
# gstack-brain-init accepted any URL, so it need not be gstack-brain-$USER.
recorded_repo_name() {
  local owner_repo repo
  owner_repo=$(recorded_github_owner_repo)
  [ -n "$owner_repo" ] || return 0
  repo="${owner_repo#*/}"
  case "$(printf '%s' "$repo" | tr '[:upper:]' '[:lower:]')" in
    *.git) repo="${repo%????}" ;;
  esac
  printf '%s' "$repo"
}

# Point ~/.gstack-artifacts-remote.txt at the renamed repo. Only called once
# the rename is confirmed: rewriting it earlier pointed the artifacts remote
# at a repository that did not exist (#1437).
rewrite_remote_to_new() {
  [ -f "$NEW_REMOTE_TXT" ] || return 0
  local url new rec_name match_name
  url=$(head -1 "$NEW_REMOTE_TXT" 2>/dev/null)
  rec_name=$(recorded_repo_name)
  match_name="$OLD_REPO_NAME"
  if [ -n "$rec_name" ] \
      && [ "$(printf '%s' "$rec_name" | tr '[:upper:]' '[:lower:]')" = "$(printf '%s' "$OLD_REPO_NAME" | tr '[:upper:]' '[:lower:]')" ]; then
    match_name="$rec_name"
  fi
  case "$url" in
    *"/${match_name}"*)
      new="${url%"/${match_name}"*}/${NEW_REPO_NAME}${url##*"/${match_name}"}"
      ;;
    *":${match_name}"*)
      new="${url%":${match_name}"*}:${NEW_REPO_NAME}${url##*":${match_name}"}"
      ;;
    *)
      new="$url"
      ;;
  esac
  [ "$new" = "$url" ] && return 0
  printf '%s\n' "$new" > "$NEW_REMOTE_TXT"
  chmod 600 "$NEW_REMOTE_TXT"
  printf '    remote URL rewritten: %s → %s\n' "$url" "$new" >&2
}

# ---------------------------------------------------------------------------
# Detect environment + ask once if there's anything to migrate
# ---------------------------------------------------------------------------

# Has the user ever opted into brain sync? Two signals:
#   - presence of ~/.gstack-brain-remote.txt (legacy file)
#   - presence of ~/.gstack/.git (brain-init ever ran)
HAS_LEGACY_STATE=0
[ -f "$OLD_REMOTE_TXT" ] && HAS_LEGACY_STATE=1
[ -d "$GSTACK_HOME/.git" ] && HAS_LEGACY_STATE=1
# A journal means an earlier run left a step pending (step 2 already moved the
# remote file), so the retry must run instead of declaring nothing to do.
[ -f "$JOURNAL" ] && HAS_LEGACY_STATE=1

# If nothing to migrate, finalize silently.
if [ "$HAS_LEGACY_STATE" = "0" ]; then
  echo "  [v1.27.0.0] no legacy gstack-brain state detected — nothing to migrate." >&2
  touch "$DONE"
  rm -f "$JOURNAL" 2>/dev/null || true
  exit 0
fi

# Ask once (idempotent: if journal exists from a prior partial run, skip ask).
if [ ! -f "$JOURNAL" ]; then
  PROMPT_RECORDED_NAME=$(recorded_repo_name)
  if [ -n "$PROMPT_RECORDED_NAME" ] \
      && [ "$(printf '%s' "$PROMPT_RECORDED_NAME" | tr '[:upper:]' '[:lower:]')" != "$(printf '%s' "$OLD_REPO_NAME" | tr '[:upper:]' '[:lower:]')" ]; then
    STEP1_PROMPT="Keep your custom remote repo \"$PROMPT_RECORDED_NAME\" (no rename needed)"
  else
    STEP1_PROMPT="Rename your private GitHub/GitLab repo \"$OLD_REPO_NAME\" → \"$NEW_REPO_NAME\""
  fi
  cat >&2 <<EOF

  [v1.27.0.0] gstack-brain has been renamed to gstack-artifacts.
  This is a clearer name for what it actually holds: CEO plans, designs,
  /investigate reports, retros (i.e. artifacts, not behavioral memory).

  This migration will:
    1. $STEP1_PROMPT
    2. mv ~/.gstack-brain-remote.txt → ~/.gstack-artifacts-remote.txt
    3. Rename gbrain_sync_mode → artifacts_sync_mode in ~/.gstack/config.yaml
    4. Update any "## GBrain Configuration" block in CLAUDE.md
    5. Update gbrain federated source registration (local CLI mode)
       OR print commands for your brain admin (remote MCP mode)

  Each step is journaled so a Ctrl-C mid-flight is safe to re-run.

EOF
  if [ -t 0 ]; then
    printf "  Proceed? [Y/n/skip-for-now]: " >&2
    read -r REPLY || REPLY=""
    case "$REPLY" in
      n|N|no|No|NO)
        echo "  Skipping migration. To re-run later:" >&2
        echo "    rm ${SKIPPED} && ${RERUN_CMD}" >&2
        touch "$SKIPPED"
        exit 0
        ;;
      skip|skip-for-now|s)
        echo "  Skipping for now. Re-run manually with: ${RERUN_CMD}" >&2
        # Don't write SKIPPED — leave both old + new state untouched. The
        # upgrade runner will NOT re-select this migration, so re-running is
        # manual via the command above.
        exit 0
        ;;
    esac
  else
    # Non-interactive (CI, Claude Code Bash tool, scripted upgrade). Step 1
    # renames a REMOTE repo — consent-shaped, and blanket auto-proceed once
    # left an install half-migrated when that step failed mid-run (#1383).
    # Skip for now by default (asked again next upgrade); explicit opt-in
    # proceeds unattended.
    if [ "${GSTACK_MIGRATE_ASSUME_YES:-0}" = "1" ]; then
      echo "  (non-interactive: proceeding — GSTACK_MIGRATE_ASSUME_YES=1)" >&2
    else
      echo "  Non-interactive session: skipping for now." >&2
      echo "  Re-run manually with: ${RERUN_CMD}" >&2
      echo "  To run interactively:  bash ${SELF_PATH}" >&2
      exit 0
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Detect host (gh / glab / manual) for steps 1 + 5
# ---------------------------------------------------------------------------
detect_host() {
  local url host
  url=$(recorded_remote_url)
  host=$(remote_url_host "$url")
  case "$host" in
    github.com|ssh.github.com)
      echo "github"
      ;;
    *gitlab*)
      echo "gitlab"
      ;;
    *)
      echo "manual"
      ;;
  esac
}

HOST=$(detect_host)

# ---------------------------------------------------------------------------
# Detect MCP mode (so step 5 knows whether to execute or print)
# ---------------------------------------------------------------------------
detect_mcp_mode() {
  # Cheap probe: ~/.claude.json type field. Defense-in-depth tier 3 only;
  # the migration script avoids invoking `claude` to keep upgrade fast.
  if command -v jq >/dev/null 2>&1 && [ -f "$HOME/.claude.json" ]; then
    local t
    t=$(jq -r '.mcpServers.gbrain.type // .mcpServers.gbrain.transport // empty' "$HOME/.claude.json" 2>/dev/null)
    case "$t" in
      url|http|sse) echo "remote-http"; return ;;
      stdio) echo "local-stdio"; return ;;
    esac
  fi
  echo "none"
}

MCP_MODE=$(detect_mcp_mode)

# ---------------------------------------------------------------------------
# Step 1: gh/glab repo rename
# ---------------------------------------------------------------------------
if ! journal_done "gh_repo_renamed"; then
  echo "  [v1.27.0.0] step 1: rename remote repo $OLD_REPO_NAME → $NEW_REPO_NAME" >&2
  case "$HOST" in
    github)
      RECORDED_NAME=$(recorded_repo_name)
      # Require a parsed owner/repo from the validated GitHub URL before calling
      # gh so malformed URLs never guess and rename an unrelated repository, and
      # skip the rename when the user chose a custom name instead of the default.
      if [ -z "$RECORDED_NAME" ]; then
        printf '    could not determine repo name from remote URL: skipping rename\n' >&2
        mark_done "gh_repo_renamed"
      elif [ "$(printf '%s' "$RECORDED_NAME" | tr '[:upper:]' '[:lower:]')" != "$(printf '%s' "$OLD_REPO_NAME" | tr '[:upper:]' '[:lower:]')" ]; then
        printf '    remote names %s, not %s: nothing to rename\n' "$RECORDED_NAME" "$OLD_REPO_NAME" >&2
        mark_done "gh_repo_renamed"
      elif command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
        GH_OWNER=$(repo_owner)
        OLD_QUALIFIED="${GH_OWNER:+$GH_OWNER/}${OLD_REPO_NAME}"
        NEW_QUALIFIED="${GH_OWNER:+$GH_OWNER/}${NEW_REPO_NAME}"
        # Idempotent: if new name already exists, treat as success.
        if gh repo view "$NEW_QUALIFIED" >/dev/null 2>&1; then
          echo "    repo already named $NEW_REPO_NAME on GitHub — no-op" >&2
          mark_done "gh_repo_renamed"
          mark_done "gh_repo_rename_verified"
          rewrite_remote_to_new
        else
          RENAME_ERR=""
          if RENAME_ERR=$(gh repo rename "$NEW_REPO_NAME" --repo "$OLD_QUALIFIED" --yes 2>&1) \
              || RENAME_ERR=$(gh repo edit "$OLD_QUALIFIED" --name "$NEW_REPO_NAME" 2>&1); then
            echo "    renamed $OLD_QUALIFIED → $NEW_REPO_NAME on GitHub" >&2
            mark_done "gh_repo_renamed"
            mark_done "gh_repo_rename_verified"
            rewrite_remote_to_new
          else
            echo "    WARNING: gh rename failed for $OLD_QUALIFIED: ${RENAME_ERR:-no output}" >&2
            echo "    step 1 stays PENDING and will retry on re-run; later steps still run (#1383)" >&2
            echo "    manual: gh repo rename $NEW_REPO_NAME --repo $OLD_QUALIFIED --yes" >&2
          fi
        fi
      else
        echo "    gh CLI not available — skipping rename step (manual: gh repo rename ...)" >&2
        mark_done "gh_repo_renamed"
      fi
      ;;
    gitlab)
      if command -v glab >/dev/null 2>&1 && glab auth status >/dev/null 2>&1; then
        if glab repo view "$NEW_REPO_NAME" >/dev/null 2>&1; then
          echo "    repo already named $NEW_REPO_NAME on GitLab — no-op" >&2
          mark_done "gh_repo_renamed"
        else
          # GitLab CLI doesn't have a direct rename; user has to do it via API.
          echo "    glab repo rename isn't a single command on GitLab." >&2
          echo "    Manual: visit your GitLab project Settings → General → Advanced → Rename" >&2
          echo "    or use: glab api projects/:id -X PUT -f name=$NEW_REPO_NAME -f path=$NEW_REPO_NAME" >&2
          mark_done "gh_repo_renamed"
        fi
      else
        echo "    glab not available — manual rename required" >&2
        mark_done "gh_repo_renamed"
      fi
      ;;
    manual|*)
      echo "    unknown host (not github/gitlab) — manual rename required" >&2
      mark_done "gh_repo_renamed"
      ;;
  esac
fi

# ---------------------------------------------------------------------------
# Step 2: rename ~/.gstack-brain-remote.txt → ~/.gstack-artifacts-remote.txt
# ---------------------------------------------------------------------------
if ! journal_done "remote_txt_renamed"; then
  echo "  [v1.27.0.0] step 2: rename ~/.gstack-brain-remote.txt → ~/.gstack-artifacts-remote.txt" >&2
  if [ -f "$OLD_REMOTE_TXT" ] && [ ! -f "$NEW_REMOTE_TXT" ]; then
    # Move the file; rewrite the URL inside only when step 1 confirmed the
    # repository was renamed. Otherwise the old URL is the one that exists.
    OLD_URL=$(head -1 "$OLD_REMOTE_TXT" 2>/dev/null)
    echo "$OLD_URL" > "$NEW_REMOTE_TXT"
    chmod 600 "$NEW_REMOTE_TXT"
    rm -f "$OLD_REMOTE_TXT"
    if journal_done "gh_repo_rename_verified"; then
      echo "    moved remote file" >&2
      rewrite_remote_to_new
    else
      echo "    moved remote file; kept $OLD_URL because the repository was not renamed" >&2
    fi
  elif [ -f "$NEW_REMOTE_TXT" ]; then
    echo "    new file already exists — no-op" >&2
    rm -f "$OLD_REMOTE_TXT" 2>/dev/null || true
  else
    echo "    no $OLD_REMOTE_TXT to migrate — no-op" >&2
  fi
  mark_done "remote_txt_renamed"
fi

# ---------------------------------------------------------------------------
# Step 3: rename gbrain_sync_mode → artifacts_sync_mode in config.yaml
# ---------------------------------------------------------------------------
if ! journal_done "config_key_renamed"; then
  echo "  [v1.27.0.0] step 3: rename gbrain_sync_mode → artifacts_sync_mode in config.yaml" >&2
  CFG="$GSTACK_HOME/config.yaml"
  if [ -f "$CFG" ]; then
    # Atomic in-place rewrite with a tmpfile.
    TMP=$(mktemp "${CFG}.v1.27.0.0.XXXXXX")
    sed -e 's/^gbrain_sync_mode:/artifacts_sync_mode:/' \
        -e 's/^gbrain_sync_mode_prompted:/artifacts_sync_mode_prompted:/' \
        "$CFG" > "$TMP" && mv "$TMP" "$CFG"
    echo "    rewritten in place" >&2
  else
    echo "    no $CFG to migrate — no-op" >&2
  fi
  mark_done "config_key_renamed"
fi

# ---------------------------------------------------------------------------
# Step 4: rewrite CLAUDE.md "## GBrain Configuration" block fields
# ---------------------------------------------------------------------------
if ! journal_done "claude_md_block_rewritten"; then
  echo "  [v1.27.0.0] step 4: rewrite CLAUDE.md GBrain Configuration block fields" >&2
  # Look in cwd's CLAUDE.md (where /setup-gbrain wrote it) and ~/.gstack/CLAUDE.md
  # if it exists. We can't know every project's CLAUDE.md; users rerunning
  # /setup-gbrain in any project will overwrite that block fresh anyway.
  for CMD in "$PWD/CLAUDE.md" "$GSTACK_HOME/CLAUDE.md"; do
    [ -f "$CMD" ] || continue
    if grep -q "## GBrain Configuration" "$CMD"; then
      TMP=$(mktemp "${CMD}.v1.27.0.0.XXXXXX")
      sed -e 's/^- Memory sync:/- Artifacts sync:/' "$CMD" > "$TMP" && mv "$TMP" "$CMD"
      echo "    rewritten field in $CMD" >&2
    fi
  done
  mark_done "claude_md_block_rewritten"
fi

# ---------------------------------------------------------------------------
# Step 5: gbrain sources swap (add-new before remove-old per codex Finding #6)
# ---------------------------------------------------------------------------
if ! journal_done "sources_swapped"; then
  echo "  [v1.27.0.0] step 5: gbrain federated source rename" >&2
  if [ "$MCP_MODE" = "remote-http" ]; then
    # Print commands for the brain admin; we can't execute them locally.
    cat >&2 <<EOF
    Remote MCP detected. The local gbrain CLI can't update the brain's
    federated source registration. Send this to your brain admin:

      gbrain sources add ${NEW_SOURCE_ID} --path <new-clone-path> --federated
      # verify the new source is searching as expected, then:
      gbrain sources remove ${OLD_SOURCE_ID} --yes

    (Add-new before remove-old keeps search uninterrupted.)

EOF
    mark_done "sources_swapped"
  elif command -v gbrain >/dev/null 2>&1 && [ -d "$GSTACK_HOME/.git" ]; then
    # Local CLI mode. Sources point at the worktree path; rename the source
    # ID add-then-remove. The actual on-disk worktree path stays the same.
    WORKTREE="${GSTACK_BRAIN_WORKTREE:-$HOME/.gstack-brain-worktree}"
    if gbrain sources list 2>/dev/null | grep -q "$OLD_SOURCE_ID"; then
      if gbrain sources add "$NEW_SOURCE_ID" --path "$WORKTREE" --federated 2>/dev/null; then
        echo "    added $NEW_SOURCE_ID" >&2
        if gbrain sources remove "$OLD_SOURCE_ID" --yes 2>/dev/null; then
          echo "    removed $OLD_SOURCE_ID" >&2
        else
          echo "    WARNING: failed to remove $OLD_SOURCE_ID; both registered. Run manually:" >&2
          echo "    gbrain sources remove $OLD_SOURCE_ID --yes" >&2
        fi
      else
        echo "    WARNING: failed to add $NEW_SOURCE_ID. Old source still registered." >&2
      fi
    else
      echo "    no $OLD_SOURCE_ID source registered — no-op" >&2
    fi
    mark_done "sources_swapped"
  else
    echo "    gbrain CLI not available or no ~/.gstack/.git — skipping" >&2
    mark_done "sources_swapped"
  fi
fi

# ---------------------------------------------------------------------------
# Step 6: finalize (touchfile + clear journal) — only when EVERY step is
# journaled. A failed step must leave the migration visibly incomplete and
# retryable, never silently recorded as done (#1383).
# ---------------------------------------------------------------------------
INCOMPLETE=""
for _step in gh_repo_renamed remote_txt_renamed config_key_renamed claude_md_block_rewritten sources_swapped; do
  journal_done "$_step" || INCOMPLETE="$INCOMPLETE $_step"
done
if [ -n "$INCOMPLETE" ]; then
  echo "  [v1.27.0.0] migration INCOMPLETE — pending step(s):$INCOMPLETE" >&2
  echo "  Completed steps are journaled and will be skipped on re-run." >&2
  echo "  Re-run manually with: ${RERUN_CMD}" >&2
  exit 1
fi
touch "$DONE"
rm -f "$JOURNAL"

echo "  [v1.27.0.0] migration complete." >&2
exit 0
