<!-- AUTO-GENERATED from gate-and-file.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## File the issue

In plan mode, only file, and put the text in the plan file too (`--plan-file`, or the one your host named). If the text shows a person or customer in a bad light, or tells of plans or contracts that aren't public, use roles instead of names, and ask first if the repository is public.

Text goes into private files, never into a command. `approach` is one line: what was decided, and why.

```bash
_GT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)/.gstack/tmp"
mkdir -p "$_GT" && chmod 700 "$_GT" || { echo "Not sent: cannot create $_GT for the text file." >&2; exit 1; }
_EX=$(git rev-parse --git-path info/exclude 2>/dev/null) && mkdir -p "$(dirname "$_EX")" && { grep -qxF '/.gstack/tmp/' "$_EX" 2>/dev/null || echo '/.gstack/tmp/' >> "$_EX"; }
BODY_FILE=$(mktemp "${_GT:?}/spec.XXXXXX") || { echo "Not sent: mktemp failed in $_GT." >&2; exit 1; }; echo "BODY_FILE: $BODY_FILE (name: ${BODY_FILE##*/})"
TITLE_FILE=$(mktemp "${_GT:?}/title.XXXXXX") || { echo "Not sent: mktemp failed in $_GT." >&2; exit 1; }; echo "TITLE_FILE: $TITLE_FILE (name: ${TITLE_FILE##*/})"
APPROACH_FILE=$(mktemp "${_GT:?}/approach.XXXXXX") || { echo "Not sent: mktemp failed in $_GT." >&2; exit 1; }; echo "APPROACH_FILE: $APPROACH_FILE (name: ${APPROACH_FILE##*/})"
```

Write the text into each printed file with your file-write tool (Claude Code's Write tool needs a Read of the empty file first), exactly as it should appear. The text never goes into a shell command, heredoc or quoted argument. If a write fails or is refused, do not send: print the cause, the file path and the command below for sending by hand.

Put the printed names in. `gstack-post` scans exactly what it sends:

```bash
_GT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)/.gstack/tmp"
BODY_FILE="$_GT/<body-file-name>"; TITLE_FILE="$_GT/<title-file-name>"; APPROACH_FILE="$_GT/<approach-file-name>"
[ -s "$BODY_FILE" ] && [ -s "$TITLE_FILE" ] || { echo "Not filed: $BODY_FILE or $TITLE_FILE is missing or empty." >&2; exit 1; }
POST_OUT=$(~/.claude/skills/gstack/bin/gstack-post issue-create --title-file "$TITLE_FILE" --body-file "$BODY_FILE"); POST_CODE=$?
printf '%s\n' "$POST_OUT"
[ "$POST_CODE" = 0 ] || { echo "Not filed (gstack-post exit $POST_CODE)." >&2; exit "$POST_CODE"; }
case "$POST_OUT" in
  *HOST_PUBLISH:*) echo "Not filed yet: hand the printed title-file, body-file and repo= to the user or whoever owns the work." ;;
  *)
    ISSUE_URL=$(printf '%s\n' "$POST_OUT" | grep -m1 -E '^https?://')
    ISSUE_NUMBER=$(printf '%s\n' "$ISSUE_URL" | sed -E 's|.*/issues/([0-9]+)$|\1|')
    ISSUE_REPO=$(printf '%s\n' "$ISSUE_URL" | sed -E 's|^https?://[^/]+/||; s|/-/issues/[0-9]+$||; s|/issues/[0-9]+$||' | tr A-Z a-z)
    ORIGIN_REPO=$(git remote get-url origin 2>/dev/null | sed -E 's|^git@[^:]+:||; s|^ssh://[^/]+/||; s|^https?://[^/]+/||; s|/$||; s|\.git$||; s|/$||' | tr A-Z a-z)
    echo "Filed: $ISSUE_URL (ISSUE_NUMBER: $ISSUE_NUMBER)"
    if [ -n "$ISSUE_NUMBER" ] && [ -n "$ORIGIN_REPO" ] && [ "$ISSUE_REPO" = "$ORIGIN_REPO" ] && [ -s "$APPROACH_FILE" ]; then
      ~/.claude/skills/gstack/bin/gstack-decision-log "$(jq -cn --arg n "$ISSUE_NUMBER" --rawfile t "$TITLE_FILE" --rawfile a "$APPROACH_FILE" \
        '{decision: ("Spec filed #" + $n + ": " + ($t | rtrimstr("\n"))), rationale: ($a | rtrimstr("\n")), scope: "issue", issue: $n, source: "skill", confidence: 7}')" 2>/dev/null || true
    fi
    rm "$APPROACH_FILE" 2>/dev/null || :
    ;;
esac
```

- **Exit 1:** a key or password. It isn't filed: take it out of the file and rerun.
- **Exit 2:** ask about each printed finding, with nobody there take it out. If they accept it as it is, add `--confirm <the printed token>` at the end; after an edit, just rerun.
- **Exit 3:** `gh` failed. Report it and give them the text to paste into `https://github.com/<owner>/<repo>/issues/new`. Nothing has scanned that text for you if `gstack-post` never got that far, so first run `~/.claude/skills/gstack/bin/gstack-redact --from-file <file>` on both files and show nothing at exit 3 or if it fails.
- **Another GitHub repository of the team:** put `GH_REPO=<owner>/<repo>` before `gstack-post`, on a rerun too, and add `--repo-visibility public` if that one is public. A pull request then closes it with `Closes <owner>/<repo>#<number>`; in the next block leave the number empty and give the address.

## Save a copy

Always. `<issue-number>` and `<url>` are empty when nothing was filed. With `--sync-archive`, set `SYNC=yes`: that copy leaves this machine, so ask about what the scan finds; `SCANNED=yes` after they agreed.

```bash
_GT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)/.gstack/tmp"
BODY_FILE="$_GT/<body-file-name>"; TITLE_FILE="$_GT/<title-file-name>"
ISSUE_NUMBER=<issue-number>
ISSUE_URL="<url>"
SYNC=no; SCANNED=no
[ -s "$BODY_FILE" ] && [ -s "$TITLE_FILE" ] || { echo "Not saved: $BODY_FILE or $TITLE_FILE is missing or empty." >&2; exit 1; }
if [ "$SYNC" = yes ]; then SCOPE=; else SCOPE=--secrets-only; fi
for f in "$TITLE_FILE" "$BODY_FILE"; do
  ~/.claude/skills/gstack/bin/gstack-redact --from-file "$f" $SCOPE; CODE=$?
  [ "$CODE" = 0 ] || { [ "$CODE" = 2 ] && [ "$SCANNED" = yes ]; } || { echo "Not saved (scan exit $CODE): take the key out, or ask about each finding." >&2; exit "$CODE"; }
done
GSTACK_STATE_ROOT=$(~/.claude/skills/gstack/bin/gstack-paths --get GSTACK_STATE_ROOT); : "${GSTACK_STATE_ROOT:?gstack-paths failed; reinstall with ./setup or /gstack-upgrade}"
SLUG=$(~/.claude/skills/gstack/bin/gstack-slug --get SLUG)
ARCHIVE_DIR="$GSTACK_STATE_ROOT/projects/$SLUG/specs"
mkdir -p "$ARCHIVE_DIR"
SLUG_TITLE=$(head -1 "$TITLE_FILE" | tr ' ' '-' | tr -cd 'a-zA-Z0-9-' | tr A-Z a-z | cut -c1-60)
ARCHIVE_NAME="$(date +%Y%m%d-%H%M%S)-$$-${SLUG_TITLE}.md"
ARCHIVE_PATH="$ARCHIVE_DIR/$ARCHIVE_NAME"
{
  printf -- '---\n'
  printf 'spec_issue_number: %s\n' "$ISSUE_NUMBER"
  printf 'spec_issue_url: %s\n' "$ISSUE_URL"
  printf 'spec_filed_at: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'spec_branch: %s\n' "$(git branch --show-current 2>/dev/null || echo unknown)"
  printf 'spec_executed: false\n'
  printf 'spec_worktree_path:\n---\n\n# '
  head -1 "$TITLE_FILE"
  printf '\n'
  cat "$BODY_FILE"
} > "$ARCHIVE_PATH.tmp"
mv "$ARCHIVE_PATH.tmp" "$ARCHIVE_PATH" && rm "$TITLE_FILE" "$BODY_FILE"
echo "Archived: $ARCHIVE_PATH (SLUG_TITLE: $SLUG_TITLE)"
if [ "$SYNC" = yes ]; then
  if [ -f "$GSTACK_STATE_ROOT/.brain-allowlist" ]; then
    printf '%s\n' "projects/$SLUG/specs/$ARCHIVE_NAME" >> "$GSTACK_STATE_ROOT/.brain-allowlist"
    ~/.claude/skills/gstack/bin/gstack-brain-enqueue "projects/$SLUG/specs/$ARCHIVE_NAME"
  else echo "Not synced: artifact sync isn't set up (gstack-artifacts-init)."; fi
fi
```

Give them the issue's address. Whoever builds it needs the number, so `/gstack-ship` can close it with the pull request; one that does only part leaves it open.

## Start an agent

With `--execute`, start it. Without a flag, outside plan mode, ask once whether to start one now. Not with `--file-only` or `--no-execute`, in plan mode, or if nobody can answer. It works in its own folder from the last commit: if `git status --short` shows something it needs, say so first.

```bash
SLUG_TITLE="<slug-title>"
PIN_SHA=$(git rev-parse HEAD)
SPAWN_BRANCH="spec/${SLUG_TITLE}-$$"
SPAWN_PATH="${WORKTREE_PARENT:-../worktrees}/${SLUG_TITLE}-$$"
mkdir -p "$(dirname "$SPAWN_PATH")" && SPAWN_PATH="$(cd -- "$(dirname "$SPAWN_PATH")" && pwd -P)/$(basename "$SPAWN_PATH")" || exit 1
git worktree add "$SPAWN_PATH" -b "$SPAWN_BRANCH" "$PIN_SHA" || { echo "No worktree, so nothing was started." >&2; exit 1; }
echo "SPAWN_PATH=$SPAWN_PATH SPAWN_BRANCH=$SPAWN_BRANCH"
```

Then, with the printed values:

```bash
ARCHIVE_PATH="<archive-path>"; SPAWN_PATH="<spawn-path>"; SPAWN_BRANCH="<spawn-branch>"; ISSUE_NUMBER=<issue-number>
[ -r "${ARCHIVE_PATH:?ARCHIVE_PATH is not set: substitute the archived spec path}" ] || { echo "ERROR: cannot read $ARCHIVE_PATH; nothing was spawned." >&2; exit 1; }
cd -- "${SPAWN_PATH:?SPAWN_PATH is not set: substitute the printed worktree path}" || exit 1
{ _p=$(git rev-parse --show-prefix 2>/dev/null) && [ -z "$_p" ] && [ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" = true ]; } || { echo "ERROR: $SPAWN_PATH is not a git worktree root; nothing was spawned." >&2; exit 1; }
SPAWN_PATH=$(pwd -P)
CONTRACT=$(~/.claude/skills/gstack/bin/gstack-autoplan contract) || { echo "ERROR: gstack-autoplan contract failed; nothing was spawned." >&2; exit 1; }
{ cat "$ARCHIVE_PATH"; printf '\n\n%s\n' "$CONTRACT" "${ISSUE_NUMBER:+A pull request that does all of this spec says: Closes #$ISSUE_NUMBER}"; } | (cd "$SPAWN_PATH" && GSTACK_SESSION_KIND=spawned claude -p 2>&1) &
SPAWN_PID=$!
echo "Spawned: PID $SPAWN_PID in $SPAWN_PATH (branch $SPAWN_BRANCH)"
echo "Follow with: cd $SPAWN_PATH && claude --resume"
```

In the saved copy, set `spec_executed: true`, `spec_worktree_path` and `spec_branch` to these.
