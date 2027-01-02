#!/usr/bin/env bash
# check-careful.sh — PreToolUse hook for /careful skill
# Reads JSON from stdin, checks a Bash or PowerShell command for destructive
# patterns (best-effort string matching, not a security boundary).
# Two tiers:
#   HIGH   — a few catastrophic shapes return "deny" in any command shape
#            (best-effort advisory hard-stop, not a policy boundary).
#   MEDIUM — the destructive families below return "ask" (always overridable).
# The families and their scratch exceptions follow GEVA-560's replay of
# 254,322 agent commands (careful/SKILL.md lists them).
# With --wipes-only (destructive_guard=wipes, the default of the every-session
# hook) it denies only a wipe of a disk, the home folder, or a system or
# personal folder, and asks only for a rule from the user's own
# careful-patterns.txt. Everything else gets {}, a command it could not check
# included. /careful and /guard never pass the flag.
# The decision MUST be nested under hookSpecificOutput — Claude Code ignores a
# top-level permissionDecision, which silently no-ops the warning.
set -euo pipefail
# A setting from outside (BASH_ENV) must not make capitals count as small letters.
shopt -u nocasematch

# Starting a program is what makes this hook slow, most of all on Windows
# (#5930), so an ordinary command starts one: the awk that reads it.

# The every-session hook wrapper (hosts/claude/hooks/destructive-guard-hook.ts)
# parses the payload itself and passes --hook-fields-v1 with the parsed fields
# in GSTACK_HOOK_FIELDS_V1, set for this process alone, beside the JSON on
# stdin, so this script does not start python3 to read the same JSON again.
# The command text never goes in an argument, where any user could read it.
# Only the flag makes the variable count, and it is unset here so nothing this
# script starts inherits it. Stdin is always the JSON, read only when the fields
# do not read as a complete set (an older hook-extract.sh, a partial upgrade).
_HOOK_FIELDS=""
_WIPES=0
for _arg in ${1+"$@"}; do
  case "$_arg" in
    --hook-fields-v1) _HOOK_FIELDS="${GSTACK_HOOK_FIELDS_V1:-}" ;;
    --wipes-only) _WIPES=1 ;;
  esac
done
unset GSTACK_HOOK_FIELDS_V1
INPUT=""
[ -n "$_HOOK_FIELDS" ] || INPUT=$(cat)

# Shared JSON helpers (extractor + encoder) — one copy for careful AND freeze.
# See hook-extract.sh for the drift history that motivated the shared file.
case "${BASH_SOURCE[0]}" in
  *\\*) _HOOK_DIR="" ;;
  /*/*|[A-Za-z]:/*/*) _HOOK_DIR="${BASH_SOURCE[0]%/*}" ;;
  *) _HOOK_DIR="" ;;
esac
[ -n "$_HOOK_DIR" ] || _HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=careful/bin/hook-extract.sh
# bash treats `.` on a MISSING file as fatal non-interactively; a partial
# install must degrade to an ASK (this is the ask-tier hook), never silence.
_HOOK_HELPER="$_HOOK_DIR/hook-extract.sh"
if [ ! -f "$_HOOK_DIR/shell-words.awk" ] || [ ! -f "$_HOOK_HELPER" ] || ! . "$_HOOK_HELPER" 2>/dev/null; then
  if [ "$_WIPES" -eq 1 ]; then echo '{}'; exit 0; fi
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"[careful] Hook helpers unavailable (broken install?) - cannot safety-check this command. Approve only if you know what it does."}}\n'
  exit 0
fi

# The answer when a command could not be checked: an ask, or with --wipes-only
# nothing, so the command runs.
_careful_unchecked() {
  if [ "$_WIPES" -eq 1 ]; then echo '{}'; else gstack_hook_decision ask "$1"; fi
}

# Extract the "command" field value from tool_input with a real JSON parser.
#
# The previous extractor was
#   grep -o '"command"[[:space:]]*:[[:space:]]*"[^"]*"'
# whose [^"]* stops at the first escaped quote in the JSON string value. Any
# destructive command preceded by a quoted argument was therefore truncated
# away before the pattern checks ever ran:
#
#   git commit -m "wip" && rm -rf /   ->  CMD='git commit -m \'   -> allowed
#   bash -c "rm -rf /"                ->  CMD='bash -c \'         -> allowed
#   echo "x"; rm -rf ~                ->  CMD='echo \'            -> allowed
#
# Parse the payload properly instead, and fail CLOSED when it cannot be parsed
# at all — a hook that gates destructive commands must not allow-by-default on
# unreadable input.
#
# The same parser call reads tool_name: the PowerShell tool (Claude Code's
# primary shell on Windows, and the only one without Git Bash) carries its
# command in the same tool_input.command field as Bash (hooks reference,
# "PreToolUse > PowerShell"). An older hook-extract.sh without the combined
# reader (partial upgrade) still checks the command, as Bash.
TOOL_NAME=""
set +e
if command -v gstack_hook_extract_tool >/dev/null 2>&1; then
  EXTRACT_RC=1
  if [ -n "$_HOOK_FIELDS" ]; then
    GSTACK_HOOK_FRAMED=1
    gstack_hook_extract_tool "$_HOOK_FIELDS" command
    EXTRACT_RC=$?
    GSTACK_HOOK_FRAMED=0
  fi
  if [ "$EXTRACT_RC" -ne 0 ]; then
    [ -z "$_HOOK_FIELDS" ] || INPUT=$(cat) || exit 1
    gstack_hook_extract_tool "$INPUT" command
    EXTRACT_RC=$?
  fi
  TOOL_NAME="$GSTACK_HOOK_TOOL"
  CMD="$GSTACK_HOOK_VALUE"
else
  [ -z "$_HOOK_FIELDS" ] || INPUT=$(cat) || exit 1
  CMD=$(gstack_hook_extract_field "$INPUT" command)
  EXTRACT_RC=$?
fi
set -e

# No parser available, or the payload is not parseable JSON. Fail closed.
if [ "$EXTRACT_RC" -ne 0 ] && [ -n "$INPUT" ]; then
  _careful_unchecked "[careful] Could not parse the tool payload to safety-check this command. Approve only if you know what it does."
  exit 0
fi

# Parsed fine, but there is genuinely no command field (non-shell payload) — allow.
if [ -z "$CMD" ]; then
  echo '{}'
  exit 0
fi

# A bug in the checks below (set -e stopping on an unexpected status) must
# fail toward an ask, never toward silence, which Claude Code reads as allow.
trap '_careful_rc=$?; if [ "$_careful_rc" -ne 0 ]; then _careful_unchecked "[careful] The destructive-command check failed on this command (exit $_careful_rc), so it could not be checked. Approve only if you know what it does."; exit 0; fi' EXIT

# _careful_lower TEXT — leaves TEXT in lowercase in _LOWER, without the newlines
# at its end, which $( ) drops too. tr does it where bash cannot: bash 3.2 when
# there is a capital, and text that is not ASCII on a system whose tr also knows
# other letters (macOS). A tr that fails stops here, so the trap above asks.
_careful_bash_lower() {
  local LC_ALL=C
  case "$1" in
    *[![:ascii:]]*) case "${OSTYPE:-}" in linux*|msys*|cygwin*) ;; *) return 1 ;; esac ;;
  esac
  case "$1" in
    *[ABCDEFGHIJKLMNOPQRSTUVWXYZ]*) [ "${BASH_VERSINFO[0]}" -ge 4 ] || return 1; _LOWER="${1,,}" ;;
    *) _LOWER="$1" ;;
  esac
}
_careful_lower() {
  _careful_bash_lower "$1" || _LOWER=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]') || return
  case "$_LOWER" in *$'\n') _LOWER="${_LOWER%"${_LOWER##*[!$'\n']}"}" ;; esac
}

# --wipes-only reads ${IFS} as the space it stands for; the tripwire below asks.
if [ "$_WIPES" -eq 1 ]; then
  case "$CMD" in *IFS*) for _v in '${IFS}' '$IFS'; do CMD="${CMD//"$_v"/ }"; done ;; esac
fi

# Normalize: lowercase for case-insensitive SQL matching
_careful_lower "$CMD"
CMD_LOWER="$_LOWER"

# --- Shell-obfuscation tripwire ---
# Every check below inspects the command as a STRING, but bash executes what the
# string MEANS after expansion. ${IFS} holds the default field separator and
# contains no literal whitespace, so
#
#   rm${IFS}-rf${IFS}/
#
# matches none of the `rm\s+` patterns while executing as a full recursive
# delete. The same holds for a command assembled by a base64 decode piped to a
# shell. Rather than try to out-parse bash, treat these splitting/decoding
# primitives as a reason to ask: they are vanishingly rare in commands a human
# actually means to run unattended.
_RX_OBFUSCATED='[$][{]IFS[}]|[$]IFS|[$][(]echo[^)]*base64[^)]*[)]|base64[[:space:]]+(-d|--decode)[^|'$'\n'']*[|][[:space:]]*(sh|bash)'
if [ "$_WIPES" -eq 0 ] && case "$CMD" in *IFS*|*base64*) [[ $CMD =~ $_RX_OBFUSCATED ]] ;; *) false ;; esac; then
  # Stopping here means the rest was not read, a force-push to main included.
  if [ "${GSTACK_GUARD_RECOVERY:-0}" = 1 ]; then
    gstack_hook_decision ask "[careful] The destructive-command check failed on this command (Bun is not on PATH, and shell obfuscation, IFS word-splitting or base64-to-shell, hides what it does), so it could not be checked. Approve only if you know what it does."
    exit 0
  fi
  gstack_hook_decision ask "[careful] Shell obfuscation detected (IFS word-splitting or base64-to-shell). Read the command carefully before approving."
  exit 0
fi

# --- Commit-message masking (#1060) ---
# Mask quoted -m/-am/--message argument content in git commit commands, and the
# quoted --title/--body of gh issue and gh pr create, comment and edit (#4601),
# so that descriptive text does not trigger false positives. The quote-aware
# scanner lives in mask-commit-message.awk beside this hook: as a heredoc inside
# a command substitution, its quote characters are mis-parsed by bash 3.2
# (macOS /bin/bash), which made this whole hook a syntax error there. A missing
# program or an awk failure leaves the command unmasked. Every check below,
# the hard denies included, reads the masked command.
WARN=""
PATTERN=""
CMD_MEDIUM="$CMD"
CMD_MEDIUM_LOWER="$CMD_LOWER"
_MASK_AWK="$_HOOK_DIR/mask-commit-message.awk"
# Without a quote after one of the flags it reads, it has nothing to mask.
case "$CMD" in
  *git*commit*-*m*[\'\"]*|*gh*issue*-*[tb]*[\'\"]*|*gh*pr*-*[tb]*[\'\"]*) _MAYBE_COMMIT=1 ;;
  *) _MAYBE_COMMIT=0 ;;
esac
if [ "$_MAYBE_COMMIT" -eq 1 ] && [ -f "$_MASK_AWK" ]; then
  if _cmd_masked=$(printf '%s' "$CMD" | awk -f "$_MASK_AWK" 2>/dev/null); then
    CMD_MEDIUM="$_cmd_masked"
    _careful_lower "$CMD_MEDIUM"
    CMD_MEDIUM_LOWER="$_LOWER"
  fi
fi

# --- Search patterns (#5700) ---
# grep 'rm -rf ~' notes.md only looks for that text. mask-search-pattern.awk
# replaces the quoted pattern of a search with '' when every program on the line
# is a plain read, and otherwise fails, which leaves the command as it is. SQL
# and the project's own patterns still read the text that is searched for.
# PowerShell quotes differently, and Codex on Windows runs it as Bash.
CMD_SEARCHED="$CMD_MEDIUM"
CMD_SEARCHED_LOWER="$CMD_MEDIUM_LOWER"
# It needs a search program as a word of its own with a quote after it.
_RX_SEARCH="(^|[[:space:];|&])([ef]?grep|rg)[[:space:]>&].*[\"']"
_MAYBE_SEARCH=0
case "$CMD_MEDIUM" in *grep*[\'\"]*|*rg*[\'\"]*) if [[ $CMD_MEDIUM =~ $_RX_SEARCH ]]; then _MAYBE_SEARCH=1; fi ;; esac
if [ "$TOOL_NAME" = PowerShell ] || { [ "${GSTACK_HOOK_IS_WINDOWS:-0}" = 1 ] && [ "${GSTACK_HOOK_HOST:-}" = codex ]; }; then _MAYBE_SEARCH=0; fi
if [ "$_MAYBE_SEARCH" -eq 1 ] && [ -f "$_HOOK_DIR/mask-search-pattern.awk" ]; then
  if _cmd_masked=$(printf '%s' "$CMD_MEDIUM" | LC_ALL=C awk -f "$_HOOK_DIR/mask-search-pattern.awk" 2>/dev/null) && [ -n "$_cmd_masked" ]; then
    CMD_MEDIUM="$_cmd_masked"
    _careful_lower "$CMD_MEDIUM"
    CMD_MEDIUM_LOWER="$_LOWER"
  fi
fi

# --- Statement scan (GEVA-560) ---
# shell-words.awk gives the command twice. First as text, cut into statements at
# ; & | ( ) backtick and newline, and each statement here into words (one layer
# of quotes stripped, nothing expanded): that also reads what a quoted string
# holds. Then as the shell reads it, which _careful_read hands to the same
# checks. A command stops when either reading asks.
# Every rm, git, find, rsync, shred and unlink word starts an invocation whose
# arguments are the rest of its statement, wherever it sits: after sudo,
# xargs, bash -c '...' or another command. Builtins only (bash 3.2) apart from
# that awk call, and git, which runs only after a force-push or a discard of
# uncommitted work has already matched.
_NL=$'\n'
_BT='`'
_NS="[^;&|${_NL}]*"
_RX_VAR='^[$][{]?([A-Za-z_][A-Za-z0-9_]*)(:[?][^}]*)?[}]?(/.*)?$'
_RX_HOME='(~|[$]HOME|[$][{]HOME[}])'
_RX_TMP='^(/private)?(/tmp|/var/tmp)/[^[:space:]]+$'
_RX_CACHE="^${_RX_HOME}/(\.cache|\.npm|\.bun/install/cache|\.cargo/registry|\.local/share/uv|Library/Caches)(/|\$)"
_RX_ARTIFACT="^([^[:space:];&|#(${_BT}\$,{}]*/)?(node_modules|\.next|dist|__pycache__|\.cache|build|\.turbo|coverage|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.tox|\.nox|htmlcov|\.eggs|\.venv|venv|[^/[:space:],{}]+\.egg-info)(/|/\*)?\$"
_RX_ROOT="^(/+|/+\*|${_RX_HOME}(/+|/+\*)?|/(usr|etc|var|home|opt|bin|sbin|lib|lib64|boot|root|srv|System|Users|Library|Applications|private|mnt/c|c)(/+|/+\*)?|${_RX_HOME}/(Documents|Desktop|Downloads|Library|Pictures|Movies|Music|\.ssh|\.config|\.aws|\.gnupg|\.kube)(/+|/+\*)?)\$"

# A device node under /dev, and a system folder a cd can lead a relative delete into.
_RX_DEV_NODE='^/dev/(sd|nvme|hd|vd|xvd|mmcblk|loop|disk|rdisk|md|dm-|nbd|sr|mapper/|sg[0-9]|zram[0-9]|ram[0-9]|mtd|ubi)'
_RX_DISK_DEV='^/dev/(sd|nvme|disk|rdisk|hd|vd|xvd|mmcblk|mapper/|dm-|md[0-9])'
_RX_SYSDIR='^/(etc|usr|boot|bin|sbin|lib|lib32|lib64|root|opt|var/(lib|log|db|spool)|System|Library|private/etc)/'
_CAREFUL_CWD="${GSTACK_HOOK_CWD:-}"
[ -n "$_CAREFUL_CWD" ] || _CAREFUL_CWD="$PWD"
if command -v gstack_hook_normalize_path >/dev/null 2>&1; then
  gstack_hook_normalize_path "$_CAREFUL_CWD"
  _CAREFUL_CWD="$GSTACK_HOOK_PATH"
fi
_CAREFUL_CWD="${_CAREFUL_CWD%/}"
# The repository the session's folder is in, unless it holds the home folder:
# a cd to its top, or a path built from it, still leads to the project.
_CAREFUL_REPO="$_CAREFUL_CWD"
while [ -n "$_CAREFUL_REPO" ] && [ ! -e "$_CAREFUL_REPO/.git" ]; do
  case "$_CAREFUL_REPO" in /*) _CAREFUL_REPO="${_CAREFUL_REPO%/*}" ;; *) _CAREFUL_REPO="" ;; esac
done
case "${HOME:-/}/" in "$_CAREFUL_REPO"/*) _CAREFUL_REPO="" ;; esac

_TMPVARS=" "
_SCRATCH_VAR_OK=" "
_SCRATCH_VAR_BAD=" "
_SCRATCH_CALLS=0
_SCRATCH=0
_CD_SEEN=0
_CUR_DIR="$_CAREFUL_CWD"
_CH_D="$_CAREFUL_CWD"
_PIPE=0
_PL_S=0
_PL_D="$_CAREFUL_CWD"
_STK=""
_STASH_POP=0
_GIT_SUB=-1
_HI_RM_ROOT=0
_HI_DISK=0
_RM_UNSAFE=0
_OUTSIDE=0
_PUSH_DENY=""
_PUSH_SEEN=""
_READ_TEXT=""
_READ_FAILED=0
_READ_ASKS_RM=0
_READ_ASKS_PUSH=0
_PUSH_UNREAD=0
_PUSH_FORCE=0
_PUSH_DELETE=0
_HIST=0
_LOSE_NOW=""
_PEND_N=0
_S=""
_R=""
_RISK=""
_D=""
_WT_N=-1
_WT_ROOT=()
_WT_GIT=""
_WT_CWD=""
_WT_HOME=""
_WT_SOLO=1
_WT_GRANT=0

# Up to two layers of quotes, any mix: trap 'rm -rf "$T"' leaves $T.
_Q="[\"']"
_careful_strip() { _S="${1#$_Q}"; _S="${_S#$_Q}"; _S="${_S%$_Q}"; _S="${_S%$_Q}"; }

# Variables assigned from mktemp anywhere in the command (NAME=$(mktemp ...)).
_careful_find_tmpvars() {
  local s="$CMD_MEDIUM" re='(^|[[:space:];&|(])([A-Za-z_][A-Za-z0-9_]*)="?[$][(][[:space:]]*mktemp([^[:alnum:]_]|$)'
  case "$s" in *mktemp*) ;; *) return 0 ;; esac
  local name r c ra
  while [[ $s =~ $re ]]; do
    name="${BASH_REMATCH[2]}"
    s="${s#*"${BASH_REMATCH[0]}"}"
    r="$CMD_MEDIUM"; c=0; ra="(^|[[:space:];&|(])${name}[+]?="
    while [[ $r =~ $ra ]]; do c=$((c + 1)); r="${r#*"${BASH_REMATCH[0]}"}"; done
    [ "$c" -gt 1 ] || _TMPVARS="$_TMPVARS$name "
  done
  return 0
}
_careful_is_tmpvar() { case "$_TMPVARS" in *" $1 "*) return 0 ;; esac; return 1; }

# A $VAR-led word: _R is the word with VAR's value from an assignment in the
# same command, or the word unchanged with _RISK guarded (${VAR:?}) or
# unguarded (an unset VAR turns "$VAR/" into "/").
_careful_resolve() {
  _R="$1"; _RISK=""
  [[ $1 =~ $_RX_VAR ]] || return 0
  local name="${BASH_REMATCH[1]}" guard="${BASH_REMATCH[2]}" rest="${BASH_REMATCH[3]}"
  local re="(^|[[:space:];&|(])${name}=(\"(/tmp/|/var/tmp/)[^\"${_BT}(]*\"|(/tmp/|/var/tmp/)[^[:space:];&|()\"'${_BT}]*|\"[^\"\$]*\"|'[^']*'|[^[:space:];&|\$()\"'${_BT}]+)([[:space:];&|)]|\$)"
  if [[ $CMD_MEDIUM =~ $re ]]; then
    _careful_strip "${BASH_REMATCH[2]}"
    local again="(^|[[:space:];&|(])${name}=.*[[:space:];&|(]${name}="
    if [[ $CMD_MEDIUM =~ $again ]]; then _RISK=unguarded; return 0; fi
    _R="$_S$rest"
    return 0
  fi
  if [ -n "$guard" ]; then _RISK=guarded; else _RISK=unguarded; fi
  return 0
}

# Additive exemption (#5036): verify a derived scratch variable chain
# (e.g. S=/var/tmp/dev/job-abc; for m in a b; do D=$S/m-$m; rm -rf $D; done)
# using a narrow fail-closed grammar: top-level /tmp or /var/tmp literal root
# assignments, derived IDENT=$BASE/... assignments (depth <= 4), simple
# for v in <safe-literals>; do ... done loops (depth <= 4), and bare allowlisted
# commands (rm, mkdir, touch, ls, echo, true, :) separated by ; or plain
# newlines, with output redirections restricted to /dev/null. Existing path
# components under the scratch root are checked against symlinks and resolved
# physically against the scratch root. Anything outside this grammar (other
# commands, quoted/path commands, single-quoted $, leading // UNC roots,
# operators &&/||/|/&, subshells, command substitution, globs, >4 KB) fails
# closed to base behavior. Kept outside $(...) with no single quotes for
# bash 3.2.
_AWK_SCRATCH='
function is_ident(s) { return (s ~ /^[A-Za-z_][A-Za-z0-9_]*$/) }
function has_dot_seg(s,    w) { w = "/" s "/"; return (index(w, "/../") > 0 || index(w, "/./") > 0) }
function is_shell_managed(v) {
  if (v == "_" || v == "PWD" || v == "OLDPWD" || v == "REPLY" || v == "OPTARG" || v == "OPTIND" || v == "OPTERR") return 1
  if (v == "DIRSTACK" || v == "RANDOM" || v == "SRANDOM" || v == "SECONDS" || v == "LINENO" || v == "POSIXLY_CORRECT") return 1
  if (v == "EPOCHSECONDS" || v == "EPOCHREALTIME" || v == "PIPESTATUS" || v == "FUNCNAME" || v == "FUNCNEST" || v == "GROUPS") return 1
  if (v == "HISTCMD" || v == "SHLVL" || v == "PPID" || v == "UID" || v == "EUID" || v == "HOSTNAME" || v == "HOST") return 1
  if (v == "HOSTTYPE" || v == "OSTYPE" || v == "MACHTYPE" || v == "COMPREPLY" || v == "MAPFILE" || v == "COPROC") return 1
  if (v == "IFS" || v == "PATH" || v == "TMPDIR" || v == "HOME" || v == "ENV" || v == "SHELLOPTS" || v == "TTYIDLE") return 1
  if (v == "CDPATH" || v == "FPATH" || v == "MANPATH" || v == "MAILPATH" || v == "MODULE_PATH" || v == "INFOPATH" || v == "PSVAR") return 1
  if (v == "GLOBIGNORE" || v == "FIGNORE" || v == "WATCH" || v == "LINES" || v == "COLUMNS" || v == "ZDOTDIR" || v == "SPROMPT") return 1
  if (v == "TMOUT" || v == "TIMEFORMAT" || v == "TIMEFMT" || v == "HISTFILE" || v == "HISTSIZE" || v == "HISTCHARS" || v == "SAVEHIST" || v == "MAILCHECK" || v == "FCEDIT") return 1
  if (v == "KEYTIMEOUT" || v == "LISTMAX" || v == "LOGCHECK" || v == "BAUD" || v == "NULLCMD" || v == "READNULLCMD" || v == "TMPPREFIX" || v == "WORDCHARS") return 1
  if (v == "status" || v == "reply" || v == "argv" || v == "path" || v == "cdpath" || v == "fpath" || v == "dirstack" || v == "pipestatus") return 1
  if (v == "MATCH" || v == "match" || v == "MBEGIN" || v == "MEND" || v == "mbegin" || v == "mend" || v == "ARGC" || v == "ERRNO") return 1
  if (v == "GID" || v == "EGID" || v == "USERNAME" || v == "TTY" || v == "TRY_BLOCK_ERROR" || v == "TRY_BLOCK_INTERRUPT" || v == "CPUTYPE" || v == "VENDOR" || v == "HISTNO") return 1
  if (v == "KEYBOARD_HACK" || v == "LANG" || v == "TERM" || v == "PERIOD" || v == "REPORTTIME" || v == "REPORTMEMORY" || v == "HISTFILESIZE" || v == "RPROMPT" || v == "RPROMPT2" || v == "RPS1" || v == "RPS2" || v == "POSTEDIT") return 1
  if (v == "BUFFER" || v == "LBUFFER" || v == "RBUFFER" || v == "PREBUFFER" || v == "KEYMAP" || v == "KEYS" || v == "LASTSEARCH" || v == "NUMERIC" || v == "CURSOR" || v == "MARK" || v == "PENDING" || v == "CUTBUFFER" || v == "KILLRING" || v == "BUFFERLINES" || v == "PREDISPLAY" || v == "POSTDISPLAY" || v == "WIDGET" || v == "LASTWIDGET" || v == "REGION_ACTIVE" || v == "UNDO_CHANGE_NO" || v == "UNDO_LIMIT_NO" || v == "YANK_START" || v == "YANK_END" || v == "YANK_ACTIVE") return 1
  if (v == "psvar" || v == "manpath" || v == "mailpath" || v == "module_path" || v == "infopath" || v == "fignore" || v == "watch" || v == "prompt" || v == "signals" || v == "widgets" || v == "parameters") return 1
  if (v == "aliases" || v == "galiases" || v == "saliases" || v == "builtins" || v == "commands" || v == "functions" || v == "options" || v == "history" || v == "historywords" || v == "histchars" || v == "keymaps" || v == "modules" || v == "nameddirs" || v == "patchars" || v == "reswords" || v == "sysparams" || v == "termcap" || v == "terminfo" || v == "userdirs" || v == "usergroups" || v == "epochtime" || v == "errnos" || v == "langinfo" || v == "mapfile") return 1
  if (v ~ /^PS[0-9]$/ || v ~ /^(BASH|COMP_|READLINE_|LC_|ZSH_|zsh_|ZLE_|zle_|ZCURSES_|zcurses_|ZFTP_|zftp_|ISEARCHMATCH_|SUFFIX_|PROMPT|dis_|func|job)/) return 1
  return 0
}
function strip_q(s) { gsub(sq, "", s); gsub(dq, "", s); return s }
function unquote_lit(s,    n, c1, c2, inner) {
  n = length(s)
  if (n == 0) return "\001"
  c1 = substr(s, 1, 1); c2 = substr(s, n, 1)
  if (c1 == sq || c1 == dq) {
    if (n < 2 || c2 != c1) return "\001"
    inner = substr(s, 2, n - 2)
    if (index(inner, sq) > 0 || index(inner, dq) > 0) return "\001"
    return inner
  }
  if (index(s, sq) > 0 || index(s, dq) > 0) return "\001"
  return s
}
function is_safe_suffix_val(s,    u) {
  u = unquote_lit(s)
  if (u == "\001" || u == "") return 0
  return (u ~ /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/)
}
function check_lit_scratch(rhs,    val, norm) {
  val = unquote_lit(rhs)
  if (val == "\001" || val == "") return ""
  if (val !~ /^[A-Za-z0-9._\/@+,%=-]+$/) return ""
  if (substr(val, 1, 2) == "//") return ""
  if (val !~ /^(\/private)?\/(tmp|var\/tmp)\//) return ""
  if (has_dot_seg(val)) return ""
  norm = val
  while (gsub(/\/\//, "/", norm) > 0) {}
  sub(/\/+$/, "", norm)
  if (norm !~ /^(\/private)?\/(tmp|var\/tmp)\/[^\/]+/) return ""
  return val
}
function check_suffix_syntax(s,    p, n, c, rest) {
  n = length(s); p = 1
  while (p <= n) {
    c = substr(s, p, 1)
    if (c == "$") {
      rest = substr(s, p)
      if (match(rest, /^\$[A-Za-z_][A-Za-z0-9_]*/)) { p += RLENGTH; continue }
      if (match(rest, /^\$[{][A-Za-z_][A-Za-z0-9_]*[}]/)) { p += RLENGTH; continue }
      return 0
    }
    if (c !~ /^[A-Za-z0-9._\/@+,%=-]$/) return 0
    p++
  }
  return 1
}
function parse_derived(rhs,    n, par, suf) {
  pd_parent = ""; pd_suffix = ""
  n = length(rhs)
  if (n >= 2 && substr(rhs, 1, 1) == dq && substr(rhs, n, 1) == dq) {
    rhs = substr(rhs, 2, n - 2)
  }
  if (index(rhs, dq) > 0 || index(rhs, sq) > 0) return 0
  if (match(rhs, /^\$[A-Za-z_][A-Za-z0-9_]*/)) {
    par = substr(rhs, 2, RLENGTH - 1)
    suf = substr(rhs, RLENGTH + 1)
  } else if (match(rhs, /^\$[{][A-Za-z_][A-Za-z0-9_]*[}]/)) {
    par = substr(rhs, 3, RLENGTH - 3)
    suf = substr(rhs, RLENGTH + 1)
  } else {
    return 0
  }
  if (suf != "" && substr(suf, 1, 1) != "/") return 0
  if (suf != "" && !check_suffix_syntax(suf)) return 0
  pd_parent = par; pd_suffix = suf
  return 1
}
function replace_vars_x(s,    p, n, c, rest, out) {
  out = ""; n = length(s); p = 1
  while (p <= n) {
    c = substr(s, p, 1)
    if (c == "$") {
      rest = substr(s, p)
      if (match(rest, /^\$[A-Za-z_][A-Za-z0-9_]*/)) { out = out "X"; p += RLENGTH; continue }
      if (match(rest, /^\$[{][A-Za-z_][A-Za-z0-9_]*[}]/)) { out = out "X"; p += RLENGTH; continue }
    }
    out = out c; p++
  }
  return out
}
function cur_lpath(    j, r) {
  r = ""
  for (j = 1; j <= loop_depth; j++) r = (j == 1 ? lstack[j] : r "," lstack[j])
  return r
}
function lpath_dom(def_l, use_l) {
  if (def_l == "") return 1
  if (use_l == def_l) return 1
  return (substr(use_l, 1, length(def_l) + 1) == def_l ",")
}
function check_suffix_vars(s, u_pos, u_lpath,    p, n, c, rest, v, ok) {
  n = length(s); p = 1
  while (p <= n) {
    c = substr(s, p, 1)
    if (c == "$") {
      rest = substr(s, p)
      if (match(rest, /^\$[A-Za-z_][A-Za-z0-9_]*/)) {
        v = substr(rest, 2, RLENGTH - 1); p += RLENGTH
      } else if (match(rest, /^\$[{][A-Za-z_][A-Za-z0-9_]*[}]/)) {
        v = substr(rest, 3, RLENGTH - 3); p += RLENGTH
      } else {
        return 0
      }
      if (is_shell_managed(v) || poisoned[v] || bare_arg[v]) return 0
      ok = 0
      if (for_count[v] == 1 && any_assign[v] == 0 && for_def_pos[v] > 0 && for_def_pos[v] < u_pos && lpath_dom(for_lpath[v], u_lpath)) ok = 1
      else if (any_assign[v] == 1 && for_count[v] == 0 && def_kind[v] == "safelit" && def_pos[v] > 0 && def_pos[v] < u_pos && lpath_dom(def_lpath[v], u_lpath)) ok = 1
      if (!ok) return 0
      continue
    }
    p++
  }
  return 1
}
function has_var_ref(word, vname,    rem, idx, vlen, ch) {
  if (index(word, "$" vname) == 0 && index(word, "${" vname) == 0) return 0
  if (index(word, "${" vname "}") > 0 || index(word, "${" vname ":?}") > 0) return 1
  rem = word; vlen = length(vname)
  while ((idx = index(rem, "$" vname)) > 0) {
    ch = substr(rem, idx + 1 + vlen, 1)
    if (ch == "" || ch !~ /^[A-Za-z0-9_]$/) return 1
    rem = substr(rem, idx + 1)
  }
  return 0
}
function is_allowed_cmd(c) {
  return (c == "rm" || c == "mkdir" || c == "touch" || c == "ls" || c == "echo" || c == "true" || c == ":")
}
function prescan(s,    p, n, c, nx, rest, after, q) {
  n = length(s); p = 1; q = 0
  while (p <= n) {
    c = substr(s, p, 1)
    if (c == cr) return 0
    if (q == 1) {
      if (c == sq) { q = 0; p++; continue }
      if (c == "$" || c == ";" || c == "\n" || c == ">" || c == "{" || c == "}" || c == "?") return 0
      p++; continue
    }
    if (q == 0 && c == sq) { q = 1; p++; continue }
    if (c == dq) { q = (q == 2 ? 0 : 2); p++; continue }
    if (q == 2 && (c == ";" || c == "\n" || c == ">")) return 0
    if (c == "$") {
      nx = substr(s, p + 1, 1)
      if (nx == "{") {
        rest = substr(s, p + 2)
        if (match(rest, /^[A-Za-z_][A-Za-z0-9_]*(:[?])?[}]/)) {
          p += 2 + RLENGTH; continue
        }
        return 0
      }
      if (nx ~ /^[A-Za-z_]$/) {
        rest = substr(s, p + 1)
        match(rest, /^[A-Za-z_][A-Za-z0-9_]*/)
        after = substr(s, p + 1 + RLENGTH, 1)
        if (after == ":") return 0
        p += 1 + RLENGTH; continue
      }
      return 0
    }
    if (c == "{" || c == "}" || c == "?") return 0
    p++
  }
  if (q != 0) return 0
  return 1
}
function flush_cmd(end_op,    j, k, na, aw_name, aw_rhs, vname, rhs, lit, cmdw, u, lp, eqi) {
  if (nw == 0) {
    if (had_redir) { abort = 1; had_redir = 0; return }
    if (expect_do && end_op == ";") { abort = 1; return }
    return
  }
  if (expect_do) {
    if (w[1] != "do" || (nw == 1 && had_redir)) { abort = 1; nw = 0; had_redir = 0; return }
    loop_depth++
    if (loop_depth > 4) { abort = 1; nw = 0; had_redir = 0; return }
    next_lid++; lstack[loop_depth] = next_lid
    stmt_pos++
    for_def_pos[pending_for_var] = stmt_pos
    for_lpath[pending_for_var] = cur_lpath()
    expect_do = 0; pending_for_var = ""
    for (j = 2; j <= nw; j++) w[j - 1] = w[j]
    nw--
    if (nw == 0) {
      if (end_op == ";") abort = 1
      return
    }
  }
  if (w[1] == "done") {
    if (nw != 1 || had_redir || loop_depth <= 0) { abort = 1; nw = 0; had_redir = 0; return }
    loop_depth--; nw = 0; had_redir = 0; return
  }
  if (w[1] == "for") {
    if (had_redir || nw < 4 || !is_ident(w[2]) || w[3] != "in") { abort = 1; nw = 0; had_redir = 0; return }
    vname = w[2]
    if (is_shell_managed(vname)) { abort = 1; nw = 0; had_redir = 0; return }
    for_count[vname]++
    if (for_count[vname] > 1) { abort = 1; nw = 0; had_redir = 0; return }
    for_n[vname] = 0
    for (j = 4; j <= nw; j++) {
      if (!is_safe_suffix_val(w[j])) { abort = 1; nw = 0; had_redir = 0; return }
      for_n[vname]++
      for_val[vname, for_n[vname]] = unquote_lit(w[j])
    }
    expect_do = 1; pending_for_var = vname
    nw = 0; had_redir = 0; return
  }
  na = 0; k = 1
  while (k <= nw) {
    if (w[k] ~ /^[A-Za-z_][A-Za-z0-9_]*[+]=/) { abort = 1; nw = 0; had_redir = 0; return }
    if (match(w[k], /^[A-Za-z_][A-Za-z0-9_]*=/)) {
      vname = substr(w[k], 1, RLENGTH - 1)
      rhs = substr(w[k], RLENGTH + 1)
      if (is_shell_managed(vname)) { abort = 1; nw = 0; had_redir = 0; return }
      any_assign[vname]++
      na++; aw_name[na] = vname; aw_rhs[na] = rhs
      k++; continue
    }
    break
  }
  lp = cur_lpath()
  if (k > nw) {
    for (j = 1; j <= na; j++) {
      stmt_pos++
      vname = aw_name[j]; rhs = aw_rhs[j]
      if (had_redir) { poisoned[vname] = 1; continue }
      if ((lit = check_lit_scratch(rhs)) != "") {
        def_kind[vname] = "lit"; def_val[vname] = lit; def_pos[vname] = stmt_pos; def_lpath[vname] = lp
      } else if (parse_derived(rhs)) {
        def_kind[vname] = "derived"; def_parent[vname] = pd_parent; def_suffix[vname] = pd_suffix; def_pos[vname] = stmt_pos; def_lpath[vname] = lp
      } else if (is_safe_suffix_val(rhs)) {
        def_kind[vname] = "safelit"; def_val[vname] = unquote_lit(rhs); def_pos[vname] = stmt_pos; def_lpath[vname] = lp
      } else {
        poisoned[vname] = 1
      }
    }
    nw = 0; had_redir = 0; return
  }
  if (na > 0) { abort = 1; nw = 0; had_redir = 0; return }
  cmdw = w[k]
  if (!is_allowed_cmd(cmdw)) { abort = 1; nw = 0; had_redir = 0; return }
  stmt_pos++
  for (j = k + 1; j <= nw; j++) {
    if (cmdw == "rm") {
      if (index(w[j], " ") > 0 || index(w[j], "\t") > 0) { abort = 1; nw = 0; had_redir = 0; return }
      u = unquote_lit(w[j])
      if (has_var_ref(w[j], target)) {
        if (u == "\001" || index(w[j], sq) > 0) { abort = 1; nw = 0; had_redir = 0; return }
        n_ref_uses++; ref_pos[n_ref_uses] = stmt_pos; ref_lpath[n_ref_uses] = lp
        if (u == "$" target target_rest || u == "${" target "}" target_rest || u == "${" target ":?}" target_rest) {
          n_del_uses++; del_pos[n_del_uses] = stmt_pos; del_lpath[n_del_uses] = lp
        }
      }
    } else {
      u = strip_q(w[j])
      if (is_ident(u)) bare_arg[u] = 1
      else if (match(u, /^[A-Za-z_][A-Za-z0-9_]*[+]?=/)) {
        eqi = index(u, "=")
        vname = substr(u, 1, eqi - 1); sub(/\+$/, "", vname)
        bare_arg[vname] = 1
      }
      if (has_var_ref(w[j], target)) {
        n_ref_uses++; ref_pos[n_ref_uses] = stmt_pos; ref_lpath[n_ref_uses] = lp
      }
    }
  }
  nw = 0; had_redir = 0
}
function emit_expanded_paths(s,    dpos, lit_pref, p, n, c, rest, v, uv_n, uv, uv_seen, prod, idx, q, k, cur_val, out_p, out_n, out_paths) {
  dpos = index(s, "$")
  if (dpos == 0) {
    lit_pref = s
  } else {
    lit_pref = substr(s, 1, dpos - 1)
    sub(/\/[^\/]*$/, "", lit_pref)
  }
  if (substr(lit_pref, 1, 2) == "//" || lit_pref !~ /^(\/private)?\/(tmp|var\/tmp)\// || has_dot_seg(lit_pref)) return 0
  while (gsub(/\/\//, "/", lit_pref) > 0) {}
  sub(/\/+$/, "", lit_pref)
  if (lit_pref !~ /^(\/private)?\/(tmp|var\/tmp)\/[^\/]+/) return 0
  uv_n = 0; prod = 1
  n = length(s); p = 1
  while (p <= n) {
    c = substr(s, p, 1)
    if (c == "$") {
      rest = substr(s, p)
      if (match(rest, /^\$[A-Za-z_][A-Za-z0-9_]*/)) {
        v = substr(rest, 2, RLENGTH - 1); p += RLENGTH
      } else if (match(rest, /^\$[{][A-Za-z_][A-Za-z0-9_]*[}]/)) {
        v = substr(rest, 3, RLENGTH - 3); p += RLENGTH
      } else {
        return 0
      }
      if (def_kind[v] == "safelit") continue
      if (for_count[v] == 1 && for_n[v] > 0) {
        if (!uv_seen[v]) {
          uv_seen[v] = 1
          uv_n++; uv[uv_n] = v
          if (prod <= 64) prod = prod * for_n[v]
        }
        continue
      }
      return 0
    }
    p++
  }
  if (prod > 64) {
    print "OK"
    print "OVERFLOW " lit_pref
    return 1
  }
  out_n = 0
  for (idx = 0; idx < prod; idx++) {
    q = idx
    for (k = 1; k <= uv_n; k++) {
      v = uv[k]
      cur_val[v] = for_val[v, (q % for_n[v]) + 1]
      q = int(q / for_n[v])
    }
    out_p = ""; p = 1
    while (p <= n) {
      c = substr(s, p, 1)
      if (c == "$") {
        rest = substr(s, p)
        if (match(rest, /^\$[A-Za-z_][A-Za-z0-9_]*/)) {
          v = substr(rest, 2, RLENGTH - 1); p += RLENGTH
        } else if (match(rest, /^\$[{][A-Za-z_][A-Za-z0-9_]*[}]/)) {
          v = substr(rest, 3, RLENGTH - 3); p += RLENGTH
        } else {
          return 0
        }
        out_p = out_p (def_kind[v] == "safelit" ? def_val[v] : cur_val[v])
        continue
      }
      out_p = out_p c; p++
    }
    if (substr(out_p, 1, 2) == "//" || out_p !~ /^(\/private)?\/(tmp|var\/tmp)\// || has_dot_seg(out_p)) return 0
    while (gsub(/\/\//, "/", out_p) > 0) {}
    sub(/\/+$/, "", out_p)
    if (out_p !~ /^(\/private)?\/(tmp|var\/tmp)\/[^\/]+/) return 0
    out_n++; out_paths[out_n] = out_p
  }
  if (out_n < 1) return 0
  print "OK"
  for (k = 1; k <= out_n; k++) print "P " out_paths[k]
  return 1
}
BEGIN {
  sq = sprintf("%c", 39); dq = sprintf("%c", 34); cr = sprintf("%c", 13)
  cmd = ""
}
{ cmd = (NR == 1 ? $0 : cmd "\n" $0) }
END {
  if (!is_ident(target) || is_shell_managed(target)) exit 0
  if (target_rest != "" && (!check_suffix_syntax(target_rest) || has_dot_seg(target_rest))) exit 0
  if (!prescan(cmd)) exit 0
  abort = 0; nw = 0; had_redir = 0; expect_redir = 0
  expect_do = 0; pending_for_var = ""; loop_depth = 0; next_lid = 0
  stmt_pos = 0; n_ref_uses = 0; n_del_uses = 0
  n = length(cmd); i = 1
  while (i <= n && !abort) {
    c = substr(cmd, i, 1)
    if (c == " " || c == "\t") { i++; continue }
    if (c == ";" || c == "\n") {
      if (expect_redir) { abort = 1; break }
      flush_cmd(c); i++; continue
    }
    if (c == ">") {
      if (expect_redir) { abort = 1; break }
      had_redir = 1; expect_redir = 1
      i += (substr(cmd, i + 1, 1) == ">" ? 2 : 1)
      continue
    }
    ws = i; q = 0
    while (i <= n) {
      c = substr(cmd, i, 1)
      if (q == 0) {
        if (c == " " || c == "\t" || c == ";" || c == "\n" || c == ">") break
        if (c == sq) q = 1
        else if (c == dq) q = 2
      } else if (q == 1) {
        if (c == sq) q = 0
      } else if (q == 2) {
        if (c == dq) q = 0
      }
      i++
    }
    if (q != 0) { abort = 1; break }
    word = substr(cmd, ws, i - ws)
    if (!expect_redir && i <= n && substr(cmd, i, 1) == ">" && word ~ /^[0-9]+$/) continue
    if (expect_redir) {
      if (unquote_lit(word) != "/dev/null") { abort = 1; break }
      expect_redir = 0; continue
    }
    nw++; w[nw] = word
  }
  if (expect_redir) abort = 1
  if (!abort) flush_cmd("EOF")
  if (abort || expect_do || loop_depth != 0 || n_del_uses < 1) exit 0
  if (any_assign[target] != 1 || for_count[target] != 0 || poisoned[target] || bare_arg[target] || def_kind[target] == "") exit 0
  for (u = 1; u <= n_ref_uses; u++) {
    if (def_pos[target] >= ref_pos[u] || !lpath_dom(def_lpath[target], ref_lpath[u])) exit 0
  }
  if (target_rest != "") {
    for (u = 1; u <= n_del_uses; u++) {
      if (!check_suffix_vars(target_rest, del_pos[u], del_lpath[u])) exit 0
    }
  }
  cur = target; accum = target_rest; depth = 0
  while (depth < 4) {
    depth++
    if (is_shell_managed(cur) || visited[cur]) exit 0
    visited[cur] = 1
    if (any_assign[cur] != 1 || for_count[cur] != 0 || poisoned[cur] || bare_arg[cur] || def_kind[cur] == "") exit 0
    if (def_kind[cur] == "lit") {
      full = def_val[cur] accum
      if (substr(full, 1, 2) == "//" || full !~ /^(\/private)?\/(tmp|var\/tmp)\//) exit 0
      if (has_dot_seg(full)) exit 0
      cfull = replace_vars_x(full)
      if (substr(cfull, 1, 2) == "//" || cfull !~ /^(\/private)?\/(tmp|var\/tmp)\//) exit 0
      if (has_dot_seg(cfull)) exit 0
      while (gsub(/\/\//, "/", cfull) > 0) {}
      sub(/\/+$/, "", cfull)
      if (cfull !~ /^(\/private)?\/(tmp|var\/tmp)\/[^\/]+/) exit 0
      emit_expanded_paths(full)
      exit 0
    }
    if (def_kind[cur] == "derived") {
      par = def_parent[cur]
      if (def_kind[par] == "" || def_pos[par] >= def_pos[cur] || !lpath_dom(def_lpath[par], def_lpath[cur])) exit 0
      if (!check_suffix_vars(def_suffix[cur], def_pos[cur], def_lpath[cur])) exit 0
      accum = def_suffix[cur] accum
      cur = par; continue
    }
    exit 0
  }
}
'
_RX_SCRATCH_PLAIN='^[$]([A-Za-z_][A-Za-z0-9_]*)(/.*)?$'
_RX_SCRATCH_BRACE='^[$][{]([A-Za-z_][A-Za-z0-9_]*)(:[?])?[}](/.*)?$'
_SCR_ROOT=""
_SCR_REL=""
_careful_scratch_root_of() {
  case "$1" in
    /private/var/tmp/*) _SCR_ROOT=/private/var/tmp; _SCR_REL="${1#/private/var/tmp/}" ;;
    /private/tmp/*)     _SCR_ROOT=/private/tmp;     _SCR_REL="${1#/private/tmp/}" ;;
    /var/tmp/*)         _SCR_ROOT=/var/tmp;         _SCR_REL="${1#/var/tmp/}" ;;
    /tmp/*)             _SCR_ROOT=/tmp;             _SCR_REL="${1#/tmp/}" ;;
    *) return 1 ;;
  esac
  [ -n "$_SCR_REL" ]
}
_careful_scratch_path_ok() {
  local p="$1" must_not_exist="${2:-0}"
  _careful_scratch_root_of "$p" || return 1
  local cur="$_SCR_ROOT" rem="$_SCR_REL" seg="" deep="" phys_root="" phys_deep=""
  while [ -n "$rem" ]; do
    case "$rem" in
      */*) seg="${rem%%/*}"; rem="${rem#*/}" ;;
      *)   seg="$rem"; rem="" ;;
    esac
    [ -n "$seg" ] || continue
    cur="$cur/$seg"
    if [ -L "$cur" ]; then return 1; fi
    if [ ! -e "$cur" ]; then break; fi
    deep="$cur"
  done
  if [ "$must_not_exist" -eq 1 ] && [ -e "$p" ]; then return 1; fi
  if [ -n "$deep" ]; then
    phys_root=$(cd -P -- "$_SCR_ROOT" 2>/dev/null && pwd -P) || return 1
    phys_root="${phys_root%/}"
    [ -n "$phys_root" ] || return 1
    if [ -d "$deep" ]; then
      phys_deep=$(cd -P -- "$deep" 2>/dev/null && pwd -P) || return 1
    else
      phys_deep=$(cd -P -- "${deep%/*}" 2>/dev/null && pwd -P) || return 1
      phys_deep="${phys_deep%/}/${deep##*/}"
    fi
    phys_deep="${phys_deep%/}"
    case "$phys_deep" in
      "$phys_root"/*) ;;
      *) return 1 ;;
    esac
  fi
  return 0
}
_careful_scratch_fs_ok() {
  local out="$1" first=1 seen=0 line=""
  while IFS= read -r line; do
    if [ "$first" -eq 1 ]; then
      [ "$line" = "OK" ] || return 1
      first=0
      continue
    fi
    case "$line" in
      'P '*)
        _careful_scratch_path_ok "${line#P }" 0 || return 1
        seen=1
        ;;
      'OVERFLOW '*)
        _careful_scratch_path_ok "${line#OVERFLOW }" 1 || return 1
        seen=1
        ;;
      '') ;;
      *) return 1 ;;
    esac
  done <<< "$out"
  [ "$first" -eq 0 ] && [ "$seen" -eq 1 ]
}
_careful_resolve_scratch() {
  case "$TOOL_NAME" in ''|Bash) ;; *) return 1 ;; esac
  [ "${#CMD}" -le 4096 ] || return 1
  local t="$1" name="" rest="" key="" out=""
  if [[ $t =~ $_RX_SCRATCH_PLAIN ]]; then
    name="${BASH_REMATCH[1]}"; rest="${BASH_REMATCH[2]}"
  elif [[ $t =~ $_RX_SCRATCH_BRACE ]]; then
    name="${BASH_REMATCH[1]}"; rest="${BASH_REMATCH[3]}"
  else
    return 1
  fi
  case "/$rest/" in */../*|*/./*) return 1 ;; esac
  case "$rest" in *'*'*|*'?'*|*'['*|*']'*|*'`'*|*'('*|*')'*|*'\'*|*"'"*|*'"'*|*' '*|*$'\t'*|*$'\n'*|*';'*|*'&'*|*'|'*|*'<'*|*'>'*|*'~'*|*'#'*|*'!'*|*':'*) return 1 ;; esac
  case "$CMD" in *"${name}="*) ;; *) return 1 ;; esac
  case "$CMD" in */tmp/*|*/var/tmp/*) ;; *) return 1 ;; esac
  case "$CMD" in *'|'*|*'&'*|*'('*|*')'*|*'`'*|*'<'*|*'\'*|*'#'*|*'['*|*']'*|*'*'*|*'~'*|*'!'*) return 1 ;; esac
  key="${name}|${rest}"
  case "$_SCRATCH_VAR_OK" in *" $key "*) return 0 ;; esac
  case "$_SCRATCH_VAR_BAD" in *" $key "*) return 1 ;; esac
  [ "$_SCRATCH_CALLS" -lt 8 ] || return 1
  _SCRATCH_CALLS=$((_SCRATCH_CALLS + 1))
  out=$(printf '%s\n' "$CMD" | LC_ALL=C awk -v target="$name" -v target_rest="$rest" "$_AWK_SCRATCH" 2>/dev/null) || out=""
  if _careful_scratch_fs_ok "$out"; then
    _SCRATCH_VAR_OK="$_SCRATCH_VAR_OK$key "
    return 0
  fi
  _SCRATCH_VAR_BAD="$_SCRATCH_VAR_BAD$key "
  return 1
}

# Scratch a recursive delete may remove without asking: /tmp and /var/tmp,
# a mktemp variable, regenerable caches, build artifacts, and relative paths
# after a cd into scratch. Anything with a .. component is never scratch.
_careful_rm_safe() {
  local t="$1"
  _RISK=""
  if [[ $t =~ $_RX_VAR ]] && ! _careful_is_tmpvar "${BASH_REMATCH[1]}"; then _careful_resolve "$t"; t="$_R"; fi
  case "/$t/" in */../*) return 1 ;; esac
  [[ $t =~ $_RX_TMP ]] && return 0
  [[ $t =~ $_RX_CACHE ]] && return 0
  case "$t" in '$'*|'~'*) ;; *) [[ $t =~ $_RX_ARTIFACT ]] && return 0 ;; esac
  if [[ $t =~ $_RX_VAR ]] && _careful_is_tmpvar "${BASH_REMATCH[1]}"; then return 0; fi
  if [ "$_SCRATCH" -eq 1 ]; then
    case "$t" in /*|'~'*|'$'*|-*|*'`'*|*'('*|*'*'*) ;; *) return 0 ;; esac
  fi
  if [ -n "$_RISK" ] && _careful_resolve_scratch "$1"; then return 0; fi
  return 1
}

# _SQ is $1 with doubled slashes and /./ folded, the way the kernel reads it.
_careful_squash() {
  _SQ="$1"
  while [[ $_SQ == *//* || $_SQ == */./* ]]; do _SQ=${_SQ//\/\//\/}; _SQ=${_SQ//\/.\//\/}; done
}

# The worktrees of the session's own repository (#4827), read once from
# git worktree list --porcelain -z and resolved on disk with cd -P. A bare or
# prunable entry never counts, and neither does a worktree that is /, the home
# folder or a folder holding it, a personal folder, or a system folder. None
# count when git fails or the session folder is inside none of them.
_careful_wt_add() {
  local r="$1" p
  [ -n "$r" ] || return 0
  if command -v gstack_hook_normalize_path >/dev/null 2>&1; then gstack_hook_normalize_path "$r"; r="$GSTACK_HOOK_PATH"; fi
  case "$r" in /*) ;; *) return 0 ;; esac
  case "$r" in *"$_NL"*) return 0 ;; esac
  p=$(cd -P -- "$r" 2>/dev/null && pwd -P) || return 0
  p="${p%/}"
  [ -n "$p" ] || return 0
  case "$_WT_HOME/" in "$p"/*) return 0 ;; esac
  case "${p#"$_WT_HOME"/}" in Documents|Desktop|Downloads|Library|Pictures|Movies|Music|.config|.ssh|.ssh/*|.aws|.aws/*|.gnupg|.gnupg/*|.kube|.kube/*) return 0 ;; esac
  [[ $p =~ $_RX_ROOT ]] && return 0
  [[ $p/ =~ $_RX_SYSDIR ]] && return 0
  _WT_ROOT[$_WT_N]="$p"; _WT_N=$((_WT_N + 1))
  return 0
}
_careful_worktrees() {
  [ "$_WT_N" -lt 0 ] || return 0
  _WT_N=0
  local rec root="" skip=0 i=0 in=0
  _WT_HOME=$(cd -P -- "${HOME:-/}" 2>/dev/null && pwd -P) || _WT_HOME=/
  _WT_HOME="${_WT_HOME%/}"
  _WT_CWD=$(cd -P -- "$_CAREFUL_CWD" 2>/dev/null && pwd -P) || return 0
  _WT_GIT=$(unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR; GIT_OPTIONAL_LOCKS=0 git -C "$_CAREFUL_CWD" rev-parse --path-format=absolute --git-common-dir </dev/null 2>/dev/null) || return 0
  _WT_GIT=$(cd -P -- "$_WT_GIT" 2>/dev/null && pwd -P) || return 0
  [ -n "$_WT_GIT" ] && [ "$_WT_GIT" != / ] || return 0
  while IFS= read -r -d '' rec; do
    case "$rec" in
      'worktree '*) [ "$skip" -eq 1 ] || _careful_wt_add "$root"; root="${rec#worktree }"; skip=0 ;;
      bare|prunable|'prunable '*) skip=1 ;;
    esac
  done < <(unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR; GIT_OPTIONAL_LOCKS=0 git -C "$_CAREFUL_CWD" worktree list --porcelain -z </dev/null 2>/dev/null)
  [ "$skip" -eq 1 ] || _careful_wt_add "$root"
  while [ "$i" -lt "$_WT_N" ]; do
    case "$_WT_CWD/" in "${_WT_ROOT[$i]}"/*) in=1 ;; esac
    i=$((i + 1))
  done
  [ "$in" -eq 1 ] || _WT_N=0
  return 0
}

# An absolute delete target strictly inside a worktree of the session's own
# repository, checked on disk (#4827). Never a glob, a quote, a variable, a ..
# or a symlink; never a .git entry or anything in the git folder; never a
# worktree's root, the session folder or a folder holding one of them. Only an
# rm whose every option is one of -f -i -I -v -d (or their long names), or an
# unlink, grants it (_WT_GRANT), and only when every statement in
# the command is one (_WT_SOLO): the disk is read before the command runs, so
# nothing else in it, before or beside the delete, may move a folder or make a
# link.
_RX_WT_PATH='^/[A-Za-z0-9._/@+,:%=-]+$'
_careful_in_worktree() {
  local t="$1" dir base p r i=0 in=0
  [[ $t =~ $_RX_WT_PATH ]] || return 1
  _careful_squash "$t"; t="${_SQ%/}"
  case "/$t/" in */../*|*/./*) return 1 ;; esac
  case "$t/" in */.[Gg][Ii][Tt]/*) return 1 ;; esac
  base="${t##*/}"; dir="${t%/*}"
  [ -n "$base" ] && [ -n "$dir" ] || return 1
  [ ! -L "$t" ] || return 1
  _careful_worktrees
  [ "$_WT_N" -gt 0 ] || return 1
  if [ -d "$t" ]; then
    p=$(cd -P -- "$t" 2>/dev/null && pwd -P) || return 1
  else
    p=$(cd -P -- "$dir" 2>/dev/null && pwd -P) || return 1
    p="${p%/}/$base"
  fi
  case "$p/" in */.[Gg][Ii][Tt]/*|"$_WT_GIT"/*) return 1 ;; esac
  case "$_WT_GIT/" in "$p"/*) return 1 ;; esac
  case "$_WT_CWD/" in "$p"/*) return 1 ;; esac
  while [ "$i" -lt "$_WT_N" ]; do
    r="${_WT_ROOT[$i]}"; i=$((i + 1))
    case "$r/" in "$p"/*) return 1 ;; esac
    case "$p" in "$r"/*) in=1 ;; esac
  done
  [ "$in" -eq 1 ]
}

# A delete target outside the session's folder: an absolute or ~ path that is
# not scratch or a cache, a path climbing out with .., or a word led by a
# variable that may be unset.
_careful_outside() {
  local t="$1"
  [ -n "$t" ] || return 1
  case "/$t/" in */../*) return 0 ;; esac
  [[ $t =~ $_RX_DEV_NODE ]] && return 0
  _careful_squash "$t"; [[ $_SQ =~ $_RX_DEV_NODE ]] && return 0
  case "$t" in /dev/*|/proc/*|/tmp|/tmp/|/var/tmp|/var/tmp/|/private/tmp|/private/tmp/) return 1 ;; esac
  [[ $t =~ $_RX_TMP ]] && return 1
  [[ $t =~ $_RX_CACHE ]] && return 1
  if [[ $t =~ $_RX_VAR ]]; then
    _careful_is_tmpvar "${BASH_REMATCH[1]}" && return 1
    _careful_resolve "$t"
    if [ "$_RISK" = unguarded ]; then
      _careful_resolve_scratch "$t" && return 1
      return 0
    fi
    [ "$_RISK" = guarded ] && return 1
    t="$_R"
    case "/$t/" in */../*) return 0 ;; esac
    [[ $t =~ $_RX_TMP ]] && return 1
    [[ $t =~ $_RX_CACHE ]] && return 1
  fi
  case "$t" in
    '~'|'~/'*) t="${HOME:-}${t#\~}" ;;
    '~'*) return 0 ;;
    /*) ;;
    *)
      [ "$_SCRATCH" -eq 0 ] && [ -n "$_CUR_DIR" ] || return 1
      _careful_squash "$_CUR_DIR/$t"
      if [[ $_CUR_DIR/ =~ $_RX_SYSDIR ]]; then t="$_CUR_DIR/$t"
      elif [[ $_SQ =~ $_RX_DEV_NODE ]]; then return 0
      elif [[ $_SQ =~ $_RX_SYSDIR ]]; then t="$_SQ"
      else
        # A cd that climbs with .. (cd ../../etc) lands where cd folds it.
        _D="$_SQ"; _careful_fold
        if [[ $_D =~ $_RX_DEV_NODE ]]; then return 0
        elif [[ $_D =~ $_RX_SYSDIR ]]; then t="$_D"
        else return 1; fi
      fi ;;
  esac
  t="${t%/}"
  if [ -n "$_CAREFUL_CWD" ] && { [ "$t" = "$_CAREFUL_CWD" ] || [ "${t#"$_CAREFUL_CWD"/}" != "$t" ]; }; then return 1; fi
  [ "$_WT_GRANT" -eq 1 ] && [ "$_WT_SOLO" -eq 1 ] && _careful_in_worktree "$t" && return 1
  return 0
}

# _D with . and .. folded the way cd reads an absolute path (logically).
_careful_fold() {
  case "$_D" in /*) ;; *) return 0 ;; esac
  local out="" part rest="${_D#/}"
  while [ -n "$rest" ]; do
    part="${rest%%/*}"
    case "$rest" in */*) rest="${rest#*/}" ;; *) rest="" ;; esac
    case "$part" in
      ''|.) ;;
      ..) out="${out%/*}" ;;
      *) out="$out/$part" ;;
    esac
  done
  _D="${out:-/}"
}

# _CUR_DIR is the folder a cd leads to, or empty when it is unknown.
_careful_cd() {
  _CD_SEEN=1
  _SCRATCH=0
  case "$1" in
    '') _CUR_DIR="${HOME:-}" ;;
    -*) _CUR_DIR="" ;;
    *) _careful_join_dir "$_CUR_DIR" "$1"; _CUR_DIR="$_D" ;;
  esac
  case "/$1/" in */../*) return 0 ;; esac
  if [[ "${1%/}/x" =~ $_RX_TMP ]]; then _SCRATCH=1; fi
  if [[ $1 =~ $_RX_VAR ]] && _careful_is_tmpvar "${BASH_REMATCH[1]}"; then _SCRATCH=1; fi
  return 0
}

# For --wipes-only: a path that is /, the home folder, or a system or personal
# folder, also when it is written from another folder (cd ~ && rm -rf *). In a
# find with no test on what it deletes ($all), PATH/{} is all of PATH.
_careful_is_root() {
  local t="$1" h="${HOME:-}"
  [ "$all" -eq 0 ] || t="${t%/\{\}}"
  [[ $t =~ $_RX_ROOT ]] && return 0
  _careful_join_dir "$_CUR_DIR" "$t"
  _careful_fold
  h="${h%/}"
  case "$_D" in
    '') return 1 ;;
    "$h"|"$h"/*) [ -z "$h" ] || _D="~${_D#"$h"}" ;;
  esac
  [[ $_D =~ $_RX_ROOT ]]
}

_careful_rm() {
  local k="$1" t rec=0 late=0 nt=0 first=1 q="" cp=1 plain=1 all=0 listed=" "
  local tg=()
  # rm opening a quoted string (trap 'rm -rf "$T"' EXIT) ends where it closes.
  case "${RW[$((k - 1))]}" in \'*) q="'" ;; \"*) q='"' ;; esac
  # rm after a plain word (aws s3 rm, docker rm) is that tool's subcommand.
  if [ "$k" -ge 2 ] && [ -z "$q" ]; then
    case "${T[$((k - 2))]}" in
      sudo|doas|xargs|env|command|exec|nice|nohup|time|timeout|then|do|else|'!'|'{'|-*|*=*|[0-9]*) ;;
      *) case "${RW[$((k - 1))]}" in '\rm'|*/rm) ;; *) cp=0 ;; esac ;;
    esac
  fi
  while [ "$k" -lt "$n" ]; do
    t="${T[$k]}"; k=$((k + 1))
    if [ -n "$q" ]; then case "${RW[$((k - 1))]}" in *"$q") k=$n ;; esac; fi
    [ -n "$t" ] || continue
    # A subcommand named rm (aws s3 rm s3://b --recursive) is not rm: a real
    # recursive rm leads with its flags, as the original family required.
    if [ "$first" -eq 1 ]; then first=0; case "$t" in -*) ;; *) [ "$cp" -eq 1 ] || rec=2 ;; esac; fi
    case "$t" in
      --|--force|--verbose|--dir|--interactive|--interactive=*) ;;
      --*|-*[!fivdI]*) plain=0 ;;
    esac
    case "$t" in
      --recursive) late=1; [ "$rec" -eq 2 ] || rec=1 ;;
      --all|--by=rimraf) all=1 ;;
      --listed) listed="$listed$((nt - 1)) " ;;
      -*) case "${t#-}" in *[!a-zA-Z]*|'') ;; *[rR]*) late=1; [ "$rec" -eq 2 ] || rec=1 ;; esac ;;
      [0-9]'>'*|[0-9]'<'*|'>'*|'<'*) ;;
      *) tg[$nt]="$t"; nt=$((nt + 1)) ;;
    esac
  done
  if [ "$_WIPES" -eq 1 ]; then
    k=0
    while [ "$k" -lt "$nt" ] && [ "$late$all" != 00 ]; do
      case "$listed" in *" $k "*) ;; *) if _careful_is_root "${tg[$k]}"; then _HI_RM_ROOT=1; fi ;; esac
      k=$((k + 1))
    done
    return 0
  fi
  if [ "$rec" -eq 1 ] && [ "$nt" -eq 0 ]; then _RM_UNSAFE=1; fi
  k=0
  while [ "$k" -lt "$nt" ]; do
    t="${tg[$k]}"; k=$((k + 1))
    # GNU rm takes flags after its operands: rm / -rf still denies.
    if [ "$late" -eq 1 ] && [[ $t =~ $_RX_ROOT ]]; then _HI_RM_ROOT=1; fi
    if [ "$rec" -eq 1 ]; then
      _careful_rm_safe "$t" || _RM_UNSAFE=1
    fi
    if [ "$rec" -eq 0 ] && [ "$plain" -eq 1 ]; then _WT_GRANT=1; fi
    if [ "$_OUTSIDE" -eq 0 ] && _careful_outside "$t"; then _OUTSIDE=1; fi
    _WT_GRANT=0
  done
  return 0
}

# find -delete / -exec rm, rsync --delete, shred and unlink outside the folder.
_careful_del() {
  [ "$_OUTSIDE" -eq 0 ] || return 0
  local tool="$1" k="$2" t last="" del=0 dry=0 act=0 stop=0 hit=0 lead=1
  if [ "$_WIPES" -eq 1 ]; then
    [ "$tool" = shred ] || return 0
    while [ "$k" -lt "$n" ]; do
      _careful_squash "${T[$k]}"; k=$((k + 1))
      if [[ $_SQ =~ $_RX_DISK_DEV ]]; then _HI_DISK=1; fi
    done
    return 0
  fi
  while [ "$k" -lt "$n" ]; do
    t="${T[$k]}"; k=$((k + 1))
    [ -n "$t" ] || continue
    case "$tool" in
      shred|unlink)
        [ "$tool" = unlink ] && _WT_GRANT=1
        case "$t" in -*) ;; *) if _careful_outside "$t"; then hit=1; fi ;; esac
        _WT_GRANT=0 ;;
      rsync)
        case "$t" in
          --delete*) del=1 ;;
          -n|--dry-run) dry=1 ;;
          --*) ;;
          -*) case "${t#-}" in *[!a-zA-Z]*) ;; *n*) dry=1 ;; esac ;;
          [0-9]'>'*|'>'*|'<'*) ;;
          *) last="$t" ;;
        esac ;;
      find)
        if [ "$lead" -eq 1 ]; then
          case "$t" in
            -H|-L|-P|-O*) continue ;;
            -D) k=$((k + 1)); continue ;;
          esac
          lead=0
        fi
        case "$t" in
          -delete) act=1; stop=1 ;;
          -exec|-execdir)
            stop=1
            if [ "$k" -lt "$n" ]; then case "${T[$k]}" in rm|/bin/rm|/usr/bin/rm) act=1 ;; esac; fi ;;
          -*|'('|'!'|'\('|')') stop=1 ;;
          *) if [ "$stop" -eq 0 ] && _careful_outside "$t"; then hit=2; fi ;;
        esac ;;
    esac
  done
  case "$tool" in
    rsync) if [ "$del" -eq 1 ] && [ "$dry" -eq 0 ] && [ -n "$last" ] && _careful_outside "$last"; then hit=1; fi ;;
    find) if [ "$hit" -eq 2 ] && [ "$act" -eq 1 ]; then hit=1; else hit=0; fi ;;
  esac
  if [ "$hit" -eq 1 ]; then _OUTSIDE=1; fi
  return 0
}

# wipefs -a erases every signature on its targets. _RX_WIPEFS below denies
# any wipefs with -a, --a, --al or --all in the command text; this scan reads
# the options the way getopt does, so a spelling the regex can't see
# (wipefs -$'a' /dev/sdb) is HIGH too. No target is exempt: GEVA-560's replay
# of 254,322 agent commands holds no wipefs -a at all, so an image-file
# exemption bought nothing, and each fact it had to prove was a way past the
# deny.
_careful_wipefs() {
  local k="$1" t g val=0
  while [ "$k" -lt "$n" ]; do
    t="${T[$k]}"; k=$((k + 1))
    if [ "$val" -eq 1 ]; then val=0; continue; fi
    # A redirect and its target are not options: wipefs > -- -a still wipes.
    case "$t" in
      '') continue ;;
      '<'|'>'|'>>'|[0-9]'>'|[0-9]'>>'|[0-9]'<') val=1; continue ;;
      [0-9]'>'*|'>'*|[0-9]'<'*|'<'*) continue ;;
    esac
    case "$t" in
      --) break ;;
      --a|--al|--all) _HI_DISK=1 ;;
      --offset|--types|--output) val=1 ;;
      --*) ;;
      -?*)
        g="${t#-}"
        while [ -n "$g" ]; do
          case "$g" in
            a*) _HI_DISK=1 ;;
            [toO]) val=1; break ;;
            [toO]*) break ;;
          esac
          g="${g#?}"
        done ;;
    esac
  done
  return 0
}

_careful_join_dir() {
  case "$2" in
    *'$'*|*'`'*) _D="" ;;
    /*) _D="$2" ;;
    '~'|'~/'*) _D="${HOME:-}${2#\~}" ;;
    *) if [ -n "$1" ]; then _D="$1/$2"; else _D=""; fi ;;
  esac
}

_careful_default_branch() {
  local b
  b=$(git -C "$1" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null || true)
  b="${b#refs/remotes/origin/}"
  if [ -z "$b" ]; then
    if git -C "$1" show-ref --verify -q refs/remotes/origin/main 2>/dev/null; then b=main
    elif git -C "$1" show-ref --verify -q refs/remotes/origin/master 2>/dev/null; then b=master
    fi
  fi
  printf '%s' "$b"
}

# A forced push (not --force-with-lease alone) that lands on main, master or
# the default branch, named or as the current branch. The default branch is read
# from what this checkout knows, so a push that is not denied may still hit it.
# bin/gstack-guard-fallback.sh, whose sessions blocked every command before,
# sets GSTACK_GUARD_RECOVERY=1 to count that as not checked.
_careful_push_default() {
  local j=0 r hit="" def cur="" bare=0
  r="$dir|$all|${refs[*]:-}"
  case "$_PUSH_SEEN" in *"$_NL$r$_NL"*) return 0 ;; esac
  _PUSH_SEEN="$_PUSH_SEEN$_NL$r$_NL"
  [ "$nr" -gt 0 ] || bare=1
  while [ "$j" -lt "$nr" ]; do
    r="${refs[$j]}"; j=$((j + 1))
    case "$r" in main|master) hit="$r"; break ;; HEAD) bare=1 ;; esac
  done
  if [ -z "$hit" ]; then
    def=$(_careful_default_branch "${dir:-$_CAREFUL_CWD}")
    if [ "$all" -eq 1 ] && [ -n "$dir" ]; then
      for r in main master $def; do
        if git -C "$dir" show-ref --verify -q "refs/heads/$r" 2>/dev/null; then hit="$r"; break; fi
      done
    fi
    j=0
    while [ -z "$hit" ] && [ -n "$def" ] && [ "$j" -lt "$nr" ]; do
      r="${refs[$j]}"; j=$((j + 1))
      if [ "$r" = "$def" ]; then hit="$r"; break; fi
    done
    if [ -z "$hit" ] && [ "$bare" -eq 1 ] && [ -n "$dir" ]; then
      cur=$(git -C "$dir" branch --show-current 2>/dev/null || true)
      if [ -n "$cur" ] && { [ "$cur" = main ] || [ "$cur" = master ] || [ "$cur" = "$def" ]; }; then hit="$cur"; fi
    fi
  fi
  if [ -n "$hit" ]; then _PUSH_DENY="$hit"; elif [ "${GSTACK_GUARD_RECOVERY:-0}" = 1 ]; then _PUSH_UNREAD=1; fi
  return 0
}

# Each push is read twice: once with a push-option value counted as an operand
# (git push -f -o x main), and once without (git push -f -o ci.skip origin on
# main), so either reading can deny.
_careful_push() {
  _careful_push_scan 0
  _careful_push_scan 1
  return 0
}

_careful_push_scan() {
  local j=0 t c r force=0 lease=0 dry=0 del=0 np=0 nr=0 repo=0 all=0 val=0 pov=0 pw=0 d0=0 fd=0 dd=0 e0=0
  local refs=()
  while [ "$j" -lt "$na" ]; do
    t="${a[$j]}"; j=$((j + 1))
    if [ "$val" -eq 1 ]; then val=0; continue; fi
    # git reads the word after -o as its push-option value, so it never starts a
    # dry run: the value keeps the dry-run state before it. Its other effects
    # still count, since an option or redirect before -o can take -o itself.
    pw=0
    if [ "$pov" -eq 1 ]; then
      pov=0
      pw=1; d0=$dry; e0=$dd
    fi
    case "$t" in
      --force-with-lease*|--force-if-includes) lease=1 ;;
      -f|--force) force=1 ;;
      --mirror) force=1; all=1 ;;
      --all|--branches) all=1 ;;
      -n|--dry-run) dry=1 ;;
      --no-dr|--no-dry|--no-dry-|--no-dry-r|--no-dry-ru|--no-dry-run) dry=0; dd=0 ;;
      --pu|--pus|--push|--push-|--push-o|--push-op|--push-opt|--push-opti|--push-optio|--push-option) pov=1 ;;
      -d|--delete) del=1 ;;
      --repo=*) repo=1 ;;
      --repo) repo=1; val=1 ;;
      --*) ;;
      -*)
        # In a short-option group, letters after o are its push-option value.
        c="${t#-}"
        case "$c" in
          *[!a-zA-Z]*)
            # A group with a digit (-f4, -4f, -fo-n) still forces, unless the same
            # group holds its own -n (-fn4 is a dry run, as main reads it).
            case "${c%%o*}" in
              ''|*[!a-zA-Z0-9]*) ;;
              *)
                [ "${c%%o*}o" != "$c" ] || pov=1
                case "${c%%o*}" in *f*) fd=1 ;; esac
                case "${c%%o*}" in *n*) dd=1 ;; esac ;;
            esac ;;
          *)
            [ "${c%%o*}o" != "$c" ] || pov=1
            c="${c%%o*}"
            case "$c" in *f*) force=1 ;; esac
            case "$c" in *n*) dry=1 ;; esac ;;
        esac ;;
      [0-9]'>'*|'>'*|'<'*) ;;
      *)
        if [ "$pw" -eq 1 ] && [ "$1" -eq 1 ]; then pov=0; [ "$d0" -eq 1 ] || dry=0; [ "$e0" -eq 1 ] || dd=0; continue; fi
        np=$((np + 1))
        # With --repo the first operand may be a refspec too: read it as one.
        if [ "$np" -gt 1 ] || [ "$repo" -eq 1 ]; then
          case "$t" in '+'*) force=1 ;; :?*) del=1 ;; esac
          r="${t#+}"; r="${r##*:}"; r="${r#refs/heads/}"
          refs[$nr]="$r"; nr=$((nr + 1))
        fi ;;
    esac
    if [ "$pw" -eq 1 ]; then pov=0; [ "$d0" -eq 1 ] || dry=0; [ "$e0" -eq 1 ] || dd=0; fi
  done
  [ "$dry" -eq 0 ] || return 0
  if [ "$force" -eq 0 ] && [ "$fd" -eq 1 ] && [ "$dd" -eq 0 ]; then force=1; fi
  if [ "$force" -eq 1 ] && [ -z "$_PUSH_DENY" ]; then _careful_push_default; fi
  if [ "$force" -eq 1 ] || [ "$lease" -eq 1 ]; then _PUSH_FORCE=1; fi
  if [ "$del" -eq 1 ]; then _PUSH_DELETE=1; fi
  return 0
}

# One command of the second reading: its folder, its kind and its words.
_careful_read() {
  local IFS=$'\037' t p
  T=( $1 )
  IFS=$' \t\n'
  n=${#T[@]}
  _CUR_DIR="${T[0]}"; _CD_SEEN=0; _SCRATCH=0; T[0]=env
  RW=( "${T[@]}" )
  _GIT_SUB=-1
  local root="$_HI_RM_ROOT" push="$_PUSH_DENY"
  case "${T[1]%\?}" in
    rm) _careful_rm 2 ;;
    git) _careful_git 2 ;;
    wipefs) _careful_wipefs 2 ;;
    disk) _HI_DISK=1 ;;
    text) _READ_TEXT="$_READ_TEXT$_NL${T[2]}" ;;
    empty)
      for t in "${T[@]:2}"; do
        case "$t" in '~'|'~/'*) p="${HOME:-}${t#\~}" ;; /*) p="$t" ;; *) continue ;; esac
        case "$p" in *[*?[%{]*) ;; *) [ -s "$p" ] || continue ;; esac
        if _careful_outside "$t"; then _OUTSIDE=1; fi
      done ;;
  esac
  # A path or branch that was worked out keeps the ask the text already got: a
  # deny can't be approved, and the working out can be wrong. --wipes-only has
  # no ask to keep, so there a wipe that was worked out is denied.
  case "${T[1]}" in *'?')
    [ "$_WIPES" -eq 0 ] || return 0
    if [ "$_READ_ASKS_RM" -eq 1 ] && [ "$_HI_RM_ROOT" != "$root" ]; then _HI_RM_ROOT="$root"; _RM_UNSAFE=1; fi
    if [ "$_READ_ASKS_PUSH" -eq 1 ] && [ "$_PUSH_DENY" != "$push" ]; then _PUSH_DENY="$push"; _PUSH_FORCE=1; fi ;;
  esac
  return 0
}

# Queue a check that asks only when the tree really holds work the command
# would discard (tracked changes, or what git clean -n lists). An unknown
# tree (after a cd, --work-tree, a $ or backtick argument) asks without git.
_careful_pend() {
  local kind="$1" name="$2" d="$dir" x
  shift 2
  for x in ${1+"$@"}; do case "$x" in *'$'*|*'`'*) d="" ;; esac; done
  [ "$wt" -eq 0 ] || d=""
  [ "$_STASH_POP" -eq 0 ] || d=""
  x=0
  while [ "$x" -lt "$_PEND_N" ]; do
    if [ "${_PEND_KIND[$x]}|${_PEND_DIR[$x]}|${_PEND_ARGS[$x]}" = "$kind|$d|${*:-}" ]; then return 0; fi
    x=$((x + 1))
  done
  _PEND_KIND[$_PEND_N]="$kind"
  _PEND_NAME[$_PEND_N]="$name"
  _PEND_DIR[$_PEND_N]="$d"
  _PEND_ARGS[$_PEND_N]="${*:-}"
  _PEND_N=$((_PEND_N + 1))
  return 0
}

_careful_git_lose() {
  local j=0 t c force=0 dd=0 staged=0 wtree=0 dry=0 inter=0 hard=0 skip=0 np=0 nq=0 nc=0
  local pre=() post=() cargs=()
  case "$sub" in
    stash)
      case "${a[0]:-}" in
        drop|clear) _LOSE_NOW="${_LOSE_NOW:-git_stash_drop}" ;;
        pop) _STASH_POP=1 ;;
      esac
      return 0 ;;
    worktree) [ "${a[0]:-}" = remove ] || return 0 ;;
  esac
  while [ "$j" -lt "$na" ]; do
    t="${a[$j]}"; j=$((j + 1))
    if [ "$dd" -eq 1 ]; then post[$nq]="$t"; nq=$((nq + 1)); cargs[$nc]="$t"; nc=$((nc + 1)); continue; fi
    if [ "$skip" -eq 1 ]; then skip=0; cargs[$nc]="$t"; nc=$((nc + 1)); continue; fi
    case "$t" in
      --) dd=1; cargs[$nc]="$t"; nc=$((nc + 1)) ;;
      --hard) hard=1 ;;
      -f|--force|--discard-changes) force=1 ;;
      --staged) staged=1 ;;
      --worktree) wtree=1 ;;
      -n|--dry-run) dry=1 ;;
      -i|--interactive|--pathspec-from-file*) inter=1 ;;
      -q|--quiet) ;;
      -s|--source|-e|--exclude) skip=1; cargs[$nc]="$t"; nc=$((nc + 1)) ;;
      --*) cargs[$nc]="$t"; nc=$((nc + 1)) ;;
      -*)
        c="${t#-}"
        case "$c" in
          *[!a-zA-Z]*) cargs[$nc]="$t"; nc=$((nc + 1)) ;;
          *)
            case "$c" in *f*) force=1 ;; esac
            case "$c" in *n*) dry=1 ;; esac
            case "$c" in *i*) inter=1 ;; esac
            case "$c" in *S*) staged=1 ;; esac
            case "$c" in *W*) wtree=1 ;; esac
            c="${c//f/}"; c="${c//q/}"
            if [ -n "$c" ]; then cargs[$nc]="-$c"; nc=$((nc + 1)); fi ;;
        esac ;;
      *) pre[$np]="$t"; np=$((np + 1)); cargs[$nc]="$t"; nc=$((nc + 1)) ;;
    esac
  done
  case "$sub" in
    reset)
      [ "$hard" -eq 1 ] || return 0
      for c in ${pre[@]+"${pre[@]}"}; do case "$c" in *'$'*|*'`'*) dir="" ;; esac; done
      _careful_pend tracked git_reset_hard ;;
    checkout)
      if [ "$force" -eq 1 ]; then _careful_pend tracked git_discard_paths
      elif [ "$dd" -eq 1 ]; then
        if [ "$nq" -gt 0 ]; then _careful_pend tracked git_discard_paths "${post[@]}"; fi
      elif [ "$np" -gt 0 ]; then
        case "${pre[0]}" in .*) _careful_pend tracked git_discard "${pre[@]}" ;; esac
      fi ;;
    switch) if [ "$force" -eq 1 ]; then _careful_pend tracked git_discard_paths; fi ;;
    restore)
      if [ "$staged" -eq 0 ] || [ "$wtree" -eq 1 ]; then
        c=git_discard_paths
        if [ "$np" -gt 0 ]; then case "${pre[0]}" in .*) c=git_discard ;; esac; fi
        if [ "$inter" -eq 1 ]; then dir=""; fi
        _careful_pend tracked "$c" ${pre[@]+"${pre[@]}"} ${post[@]+"${post[@]}"}
      fi ;;
    clean)
      if [ "$force" -eq 1 ] && [ "$dry" -eq 0 ]; then
        if [ "$inter" -eq 1 ]; then dir=""; fi
        _careful_pend clean git_clean ${cargs[@]+"${cargs[@]}"}
      fi ;;
    worktree) if [ "$force" -eq 1 ]; then _LOSE_NOW="${_LOSE_NOW:-git_worktree_force}"; fi ;;
  esac
  return 0
}

_careful_git_hist() {
  local j=0
  case "$sub" in
    filter-branch|filter-repo)
      while [ "$j" -lt "$na" ]; do [ "${a[$j]}" = --version ] && return 0; j=$((j + 1)); done
      _HIST=1 ;;
    reflog)
      [ "${a[0]:-}" = expire ] || return 0
      while [ "$j" -lt "$na" ]; do case "${a[$j]}" in *=now|*=all) _HIST=1 ;; esac; j=$((j + 1)); done ;;
    gc)
      while [ "$j" -lt "$na" ]; do case "${a[$j]}" in --prune=now|--prune=all) _HIST=1 ;; esac; j=$((j + 1)); done ;;
  esac
  return 0
}

_careful_git() {
  local k="$1" p=0 t dir="$_CUR_DIR" wt=0 sub na=0
  local a=()
  case "$CMD_MEDIUM" in *GIT_DIR=*|*GIT_WORK_TREE=*) wt=1 ;; esac
  while [ "$p" -lt $((k - 1)) ]; do
    case "${T[$p]}" in GIT_WORK_TREE=*|GIT_DIR=*) wt=1 ;; esac
    p=$((p + 1))
  done
  while [ "$k" -lt "$n" ]; do
    t="${T[$k]}"
    case "$t" in
      -C) k=$((k + 1)); if [ "$k" -lt "$n" ]; then _careful_join_dir "$dir" "${T[$k]}"; dir="$_D"; fi ;;
      -c|--exec-path|--namespace|--config-env) k=$((k + 1)) ;;
      --git-dir|--work-tree) wt=1; k=$((k + 1)) ;;
      --git-dir=*|--work-tree=*) wt=1 ;;
      -*) ;;
      *) break ;;
    esac
    k=$((k + 1))
  done
  [ "$k" -lt "$n" ] || return 0
  sub="${T[$k]}"
  _GIT_SUB=$k
  k=$((k + 1))
  while [ "$k" -lt "$n" ]; do
    if [ -n "${T[$k]}" ]; then a[$na]="${T[$k]}"; na=$((na + 1)); fi
    k=$((k + 1))
  done
  [ "$_WIPES" -eq 0 ] || return 0
  case "$sub" in
    push) _careful_push ;;
    reset|checkout|switch|restore|clean|stash|worktree) [ "$_CD_SEEN" -eq 0 ] || dir=""; _careful_git_lose ;;
    filter-branch|filter-repo|reflog|gc) _careful_git_hist ;;
  esac
  return 0
}

# A cd into scratch holds only while every later statement is joined by &&:
# after ; || & or a newline the cd may have failed. A pipeline runs each part
# in a subshell, so a cd inside one never moves the folder, and a subshell,
# $( ) or backtick block gives back the outer folder when it closes. One awk
# pass cuts the statements (a bash pattern substitution is quadratic on long
# input) and marks each separator: \001 ( \002 ) \003 backtick \004 && \005 break
# \006 pipe.
# The stack holds four flags per level (scratch, pipe, pipeline-start scratch,
# cd seen); the folders are saved only once a cd has moved them.
_careful_pop() {
  [ -n "$_STK" ] || return 0
  local k=${#_STK} sv="${_STK#"${_STK%????}"}"
  _STK="${_STK%????}"
  _SCRATCH="${sv%???}"; sv="${sv#?}"; _PIPE="${sv%??}"; sv="${sv#?}"; _PL_S="${sv%?}"
  if [ "${sv#?}" -eq 1 ]; then
    _CUR_DIR="${_STK_D[$k]}"; _CH_D="${_STK_H[$k]}"; _PL_D="${_STK_PD[$k]}"
  else
    _CUR_DIR="$_CAREFUL_CWD"; _CH_D="$_CAREFUL_CWD"; _PL_D="$_CAREFUL_CWD"
  fi
  return 0
}
_careful_scan() {
  local s seg t i n bt=0 track=0 read=0
  s=$(printf '%s\n' "$CMD_MEDIUM" | CAREFUL_CWD="$_CAREFUL_CWD" CAREFUL_REPO="$_CAREFUL_REPO" LC_ALL=C awk -f "$_HOOK_DIR/shell-words.awk" 2>/dev/null) || _READ_FAILED=1
  local IFS="$_NL"
  set -f
  local segs=( $s )
  IFS=$' \t\n'
  case "$CMD_MEDIUM" in *cd*|*pushd*|*popd*) track=1 ;; esac
  for seg in ${segs[@]+"${segs[@]}"}; do
    [ "$seg" != $'\007' ] || break
    set -- $seg
    case "${1:-rm}" in rm|unlink|/bin/rm|/usr/bin/rm|/bin/unlink|/usr/bin/unlink|$'\004'|$'\005') ;; *) _WT_SOLO=0; break ;; esac
  done
  # for over the whole array: indexing it is linear per access on bash 3.2.
  for seg in ${segs[@]+"${segs[@]}"}; do
    if [ "$read" -eq 1 ]; then _careful_read "$seg"; continue; fi
    if [ "$seg" = $'\007' ]; then read=1; _READ_ASKS_RM="$_RM_UNSAFE"; _READ_ASKS_PUSH="$_PUSH_FORCE"; continue; fi
    # With no cd, pushd or popd anywhere, the separators change no folder state.
    if [ "$track" -eq 0 ]; then case "$seg" in $'\001'|$'\002'|$'\003'|$'\004'|$'\005'|$'\006') continue ;; esac; fi
    case "$seg" in
      $'\002') _careful_pop; continue ;;
      $'\001'|$'\003')
        if [ "$seg" = $'\003' ]; then
          if [ "$bt" -eq 1 ]; then bt=0; _careful_pop; continue; fi
          bt=1
        fi
        _STK="$_STK$_SCRATCH$_PIPE$_PL_S$_CD_SEEN"
        if [ "$_CD_SEEN" -eq 1 ]; then _STK_D[${#_STK}]="$_CUR_DIR"; _STK_H[${#_STK}]="$_CH_D"; _STK_PD[${#_STK}]="$_PL_D"; fi
        _PIPE=0; _PL_S="$_SCRATCH"; _PL_D="$_CUR_DIR"; _CH_D="$_CUR_DIR"
        continue ;;
      $'\004')
        if [ "$_PIPE" -eq 1 ]; then _PIPE=0; _SCRATCH="$_PL_S"; _CUR_DIR="$_PL_D"; fi
        _PL_S="$_SCRATCH"; _PL_D="$_CUR_DIR"
        continue ;;
      $'\005')
        if [ "$_PIPE" -eq 1 ]; then _PIPE=0; _CUR_DIR="$_PL_D"; fi
        _SCRATCH=0
        [ "$_CUR_DIR" = "$_CH_D" ] || _CUR_DIR=""
        _CH_D="$_CUR_DIR"; _PL_S=0; _PL_D="$_CUR_DIR"
        continue ;;
      $'\006') _PIPE=1; _SCRATCH="$_PL_S"; _CUR_DIR="$_PL_D"; continue ;;
    esac
    case "$seg" in
      *rm*|*git*|*find*|*rsync*|*shred*|*unlink*|*cd*|*pushd*|*popd*|*wipefs*) ;;
      *) continue ;;
    esac
    n=0
    T=()
    RW=()
    for t in $seg; do
      case "$t" in '#'*) break ;; esac
      _careful_strip "$t"
      RW[$n]="$t"; T[$n]="$_S"; n=$((n + 1))
    done
    _GIT_SUB=-1
    i=0
    while [ "$i" -lt "$n" ]; do
      case "${T[$i]}" in
        cd) if [ $((i + 1)) -lt "$n" ]; then _careful_cd "${T[$((i + 1))]}"; else _careful_cd ""; fi ;;
        pushd|popd) _CD_SEEN=1; _SCRATCH=0; _CUR_DIR="" ;;
        wipefs|*/wipefs|'\wipefs') _careful_wipefs $((i + 1)) ;;
        rm|'\rm'|*/rm|*':-rm'|*':=rm'|*':+rm') if [ "$i" -ne "$_GIT_SUB" ]; then _careful_rm $((i + 1)); fi ;;
        git|*/git) _careful_git $((i + 1)) ;;
        find|rsync|shred|unlink) _careful_del "${T[$i]}" $((i + 1)) ;;
      esac
      i=$((i + 1))
    done
  done
  set +f
  return 0
}

# Queued uncommitted-work checks, in command order: the first that would
# discard something sets the warning. git failing, or no repo, asks.
_careful_tree_dirty() {
  local kind="$1" d="$2" out
  shift 2
  if [ "$kind" = clean ]; then
    out=$(GIT_OPTIONAL_LOCKS=0 git -C "$d" clean -n ${1+"$@"} </dev/null 2>/dev/null) || return 0
  else
    out=$(GIT_OPTIONAL_LOCKS=0 git -C "$d" status --porcelain --untracked-files=no ${1+--} ${1+"$@"} </dev/null 2>/dev/null) || return 0
  fi
  [ -n "$out" ]
}
_careful_git_warn() {
  PATTERN="$1"
  case "$1" in
    git_reset_hard) WARN="Destructive: git reset --hard discards all uncommitted changes." ;;
    git_discard) WARN="Destructive: discards all uncommitted changes in the working tree." ;;
    git_discard_paths) WARN="Destructive: discards uncommitted changes in the working tree (checkout -- paths, checkout -f, switch -f or restore)." ;;
    git_clean) WARN="Destructive: git clean -f permanently deletes untracked files, which git cannot bring back." ;;
    git_stash_drop) WARN="Destructive: git stash drop/clear deletes stashed work." ;;
    git_worktree_force) WARN="Destructive: git worktree remove --force deletes a worktree and its uncommitted changes." ;;
  esac
  return 0
}
_careful_pending() {
  local q=0 d
  local IFS=' '
  set -f
  while [ "$q" -lt "$_PEND_N" ]; do
    d="${_PEND_DIR[$q]}"
    if [ -z "$d" ] || _careful_tree_dirty "${_PEND_KIND[$q]}" "$d" ${_PEND_ARGS[$q]}; then
      _careful_git_warn "${_PEND_NAME[$q]}"
      break
    fi
    q=$((q + 1))
  done
  set +f
  return 0
}

_careful_find_tmpvars
_careful_scan
if [ -n "$_READ_TEXT" ]; then
  CMD_MEDIUM="$CMD_MEDIUM$_READ_TEXT"
  _careful_lower "$CMD_MEDIUM"
  CMD_MEDIUM_LOWER="$_LOWER"
fi

# --- HIGH tier: hard deny (best-effort advisory hard-stop, NOT a policy boundary) ---
# In any command shape: a recursive delete of /, the home folder, a top-level
# system folder or a personal data folder; a forced push (not
# --force-with-lease) to main, master or the default branch; a raw write,
# format or wipe of a whole disk. curl|sh stays allowed: hard-denying it would
# block legitimate installer flows, including gstack's own setup pattern.
_careful_deny() {
  local why="[careful][HIGH] $2"
  if [ "$_WIPES" -eq 1 ]; then
    case "$1" in
      high_disk) why="[gstack] Refused: this would erase, format or overwrite a whole disk, and nobody can bring that back. If the user wants that, they can run the command in their own terminal." ;;
      *) why="[gstack] Refused: this would delete the home folder or a whole system or personal folder, and nobody can bring that back. If something inside it was meant, name that path. If the user wants all of it gone, they can run the command in their own terminal." ;;
    esac
  fi
  gstack_hook_decision deny "$why"
  exit 0
}
_RX_DISK="(^|[[:space:];&|(])dd[[:space:]]+(${_NS}[[:space:]])?of=/dev/(sd|nvme|disk|rdisk|hd|vd|xvd|mmcblk)|(^|[[:space:];&|(])mkfs(\.[[:alnum:]_]+)?[[:space:]]+${_NS}/dev/(sd|nvme|disk|hd|vd|xvd|mmcblk)|>[[:space:]]*/dev/(sd|nvme|disk|hd|vd|xvd)[a-z0-9]*|diskutil[[:space:]]+(erase|zeroDisk|secureErase)"
if [ "$_HI_RM_ROOT" -eq 1 ]; then
  _careful_deny high_rm_root "Recursive delete of /, the home directory, or a top-level system or personal folder is blocked by gstack's destructive-command check. If the user truly means it, they run it themselves."
fi
if [ -n "$_PUSH_DENY" ]; then
  _careful_deny high_force_push_default "Force-push to the default branch ($_PUSH_DENY) is blocked by gstack's destructive-command check. Use --force-with-lease on a feature branch; if the user truly means it, they run it themselves."
fi
# wipefs with -a in any spelling (-a, a short group holding a, --a, --al,
# --all), however its targets arrive: on the line, from xargs or from stdin.
_RX_WIPEFS="(^|[[:space:];&|(/'\"${_BT}\\])wipefs['\"]*([[:space:]]${_NS})?(-a|[[:space:]'\"]-[[:alnum:]]*a)"
_WIPEFS_HI=0
case "$CMD_MEDIUM" in
  *wipefs*) if [[ $CMD_MEDIUM =~ $_RX_WIPEFS ]]; then _WIPEFS_HI=1; fi ;;
esac
# A redirect into a whole disk counts with its quotes taken out (>'/dev'/sdb),
# and through a folder that is a symlink to /dev (d/sdb with d -> /dev): the
# folder is resolved on disk, not read as text.
_RX_DISK_REDIR=">[|]?[[:space:]]*(/dev/|([^[:space:];&|<>()\$${_BT}]*/)?)(sd|nvme|disk|rdisk|hd|vd|xvd|mmcblk)[a-z0-9]*([^[:alnum:]_.-]|\$)"
_HI_REDIR=0
_REDIR_OVER=0
_RX_DISK_REDIR_ANY=">[|]?[[:space:]]*[^[:space:];&|<>()]*(sd|nvme|disk|rdisk|hd|vd|xvd|mmcblk)"
case "$CMD_MEDIUM" in
  *'>'*)
    _rest=""
    # grep lists each distinct redirect once, so repeated text costs one probe.
    # Every redirect written into /dev/ is read with no limit; past 64 folders
    # to look up on disk the scan stops and the command asks.
    if [[ $CMD_MEDIUM =~ $_RX_DISK_REDIR_ANY ]]; then
      # A tr that fails is not "no redirect": the trap asks.
      _rest=$(printf '%s\n' "$CMD_MEDIUM" | tr -d "\"'") || exit 1
      _rest=$(printf '%s\n' "$_rest" | LC_ALL=C grep -oE "$_RX_DISK_REDIR" | LC_ALL=C sort -u) || _rest=""
    fi
    _RX_DEV_LINE=$'(^|\n)>[|]?[[:space:]]*/dev/'
    if [[ $_rest =~ $_RX_DEV_LINE ]]; then _HI_REDIR=1; fi
    _probes=0
    while IFS= read -r _m; do
      [ "$_HI_REDIR" -eq 0 ] || break
      [[ $_m =~ $_RX_DISK_REDIR ]] || continue
      _d="${BASH_REMATCH[1]}"
      case "$_d" in
        /dev/) _HI_REDIR=1 ;;
        *)
          if [ "$_probes" -ge 64 ]; then _REDIR_OVER=1; break; fi
          _probes=$((_probes + 1))
          _d="${_d%/}"
          case "$_d" in /*) ;; '') _d="$_CAREFUL_CWD" ;; *) _d="$_CAREFUL_CWD/$_d" ;; esac
          if [[ "$(cd -P -- "$_d" 2>/dev/null && pwd -P)" =~ ^/+dev/*$ ]]; then _HI_REDIR=1; fi ;;
      esac
    done <<EOF_REDIR
$_rest
EOF_REDIR
    ;;
esac
if [ "$_HI_DISK" -eq 1 ] || [ "$_WIPEFS_HI" -eq 1 ] || [ "$_HI_REDIR" -eq 1 ] || [[ $CMD_MEDIUM =~ $_RX_DISK ]]; then
  _careful_deny high_disk "Writing to, formatting or wiping a whole disk is blocked by gstack's destructive-command check. If the user truly means it, they run it themselves."
fi
if [ "$_WIPES" -eq 0 ] && [ "$_REDIR_OVER" -eq 1 ]; then
  gstack_hook_decision ask "[careful] This command writes to more than 64 folders under disk-like names, more than the destructive-command check looks up, so it could not be fully checked. Approve only if you know what it does."
  exit 0
fi
if [ "$_PUSH_UNREAD" -eq 1 ]; then
  gstack_hook_decision ask "[careful] The destructive-command check failed on this command (Bun is not on PATH, and this force-push may hit the default branch), so it could not be checked. Use --force-with-lease on a feature branch. Approve only if you know what it does."
  exit 0
fi

if [ "$_WIPES" -eq 0 ] && [ "$_READ_FAILED" -eq 1 ]; then
  gstack_hook_decision ask "[careful] The destructive-command check failed on this command (it could not be read in full), so it could not be checked. Approve only if you know what it does."
  exit 0
fi

# --- Check for safe exceptions (one standalone rm of build artifacts) ---
# Match the complete command. Parsing only the last rm is unsafe because shell
# syntax or comments can hide an earlier destructive command, for example:
#   rm -rf / # rm -rf node_modules
# Unknown syntax fails closed and falls through to the destructive checks.
# Two hardenings on top of the anchored shape (#2039 wave):
#   - flag cluster accepts capital -R (BSD/macOS recursive), so a single
#     `rm -Rf node_modules` stays allowed instead of prompting;
#   - target tokens exclude `(` and backtick, so command substitution that
#     ENDS in a whitelisted suffix (`rm -rf $(./wipe-all)/node_modules`)
#     cannot ride the whitelist. Plain $VAR expansion (no parenthesis) is
#     still allowed.
#   - multi-line commands never ride the whitelist, because
#     `rm -rf /\nrm -rf node_modules` is two commands.
case "$CMD" in
  *$'\n'*) : ;; # multi-line: fall through to the destructive checks
  *..*) : ;; # a path climbing out with .. is never build output here
  *,*) : ;; # comma-joined args (PowerShell arrays, brace lists) may delete non-build paths
  rm*|[[:space:]]*rm*)
    # A target may also sit in one pair of quotes when nothing inside them
    # differs from its unquoted spelling (#4628: rm -rf "/home/me/app/dist").
    _RX_BUILD_NAMES='(node_modules|\.next|dist|__pycache__|\.cache|build|\.turbo|coverage)'
    _RX_BUILD_Q="([A-Za-z0-9_./@+:%=-]*/)?${_RX_BUILD_NAMES}"
    _RX_BUILD_T="(([^[:space:];&|#(${_BT},\"']*/)?${_RX_BUILD_NAMES}|\"${_RX_BUILD_Q}\"|'${_RX_BUILD_Q}')"
    _RX_BUILD_RM="^[[:space:]]*rm[[:space:]]+(-[a-zA-Z]*[rR][a-zA-Z]*[[:space:]]+|--recursive[[:space:]]+)${_RX_BUILD_T}([[:space:]]+${_RX_BUILD_T})*[[:space:]]*\$"
    if [[ $CMD =~ $_RX_BUILD_RM ]]; then
      echo '{}'
      exit 0
    fi
    ;;
esac

# Statement-prefix classifier shared by Bash/Codex PowerShell checks and the
# SQL TRUNCATE / cloud checks below: skips grep/rg/git grep and unpiped
# echo/printf text so quoted mentions do not false-positive.
_careful_stmt_at() {
  local pre="${2%%"$1"*}" post="${2#*"$1"}" tail
  _S="${pre##*[;&|$_NL]}"
  tail="${post%%[;&|$_NL]*}"
  _R="${post:${#tail}:2}"
  _D="$post"
  _TL="$tail"
}
_careful_text_only() {
  local w sep="$2"
  set -f
  set -- $1
  set +f
  while [ $# -gt 0 ]; do case "$1" in sudo|env|command|*=*|'('|'{') shift ;; *) break ;; esac; done
  w="${1:-}"; w="${w#(}"
  case "$w" in
    grep|egrep|fgrep|zgrep|rg|ag|ack) return 0 ;;
    git) [ "${2:-}" = grep ] && return 0 ;;
    echo|printf)
      # Printed text that goes on to a pipe or a file may be run later.
      sep="${_D//||/}"
      case "$_S$_TL$sep" in *'|'*|*'>'*) ;; *) return 0 ;; esac ;;
  esac
  return 1
}
_RX_PS_Q="^([^\"']*)([\"'])"
_careful_has_non_ascii() {
  case "$1" in
    *[‘’‚‛“”„]*) return 0 ;;
  esac
  local LC_ALL=C
  case "$1" in
    *[![:print:][:space:]]*) return 0 ;;
  esac
  return 1
}
_careful_quote_advance() {
  local _c="$1" _seg _ch _bef _steps=0
  [ "$_Q_UNSAFE" -eq 1 ] && { _Q=""; return 0; }
  while [ -n "$_c" ]; do
    _steps=$((_steps + 1))
    [ "$_steps" -gt 128 ] && { _Q_UNSAFE=1; _Q=""; return 0; }
    if [ -z "$_Q" ]; then
      if [[ $_c =~ $_RX_PS_Q ]]; then
        _seg="${BASH_REMATCH[1]}"
        _ch="${BASH_REMATCH[2]}"
        case "$_seg" in
          *\\|*'$'|*'#'*) _Q_UNSAFE=1; _Q=""; return 0 ;;
        esac
        _Q_STMT="${_Q_STMT}${_seg}"
        _Q_STMT="${_Q_STMT##*[;&|$_NL]}"
        _Q="$_ch"
        _Q_BUF=""
        _c="${_c:$(( ${#_seg} + 1 ))}"
      else
        case "$_c" in
          *'#'*) _Q_UNSAFE=1; _Q=""; return 0 ;;
        esac
        _Q_STMT="${_Q_STMT}${_c}"
        _Q_STMT="${_Q_STMT##*[;&|$_NL]}"
        _c=""
      fi
    else
      case "$_c" in
        *"$_Q"*)
          _bef="${_c%%"$_Q"*}"
          case "$_bef" in
            *"$_NL"*) _Q_UNSAFE=1; _Q=""; return 0 ;;
          esac
          if [ "$_Q" = '"' ]; then
            case "$_Q_BUF$_bef" in
              *\\|*'$('*) _Q_UNSAFE=1; _Q=""; return 0 ;;
            esac
          fi
          _c="${_c#*"$_Q"}"
          _Q=""
          _Q_BUF=""
          ;;
        *)
          case "$_c" in
            *"$_NL"*) _Q_UNSAFE=1; _Q=""; return 0 ;;
          esac
          _Q_BUF="${_Q_BUF}${_c}"
          _c=""
          ;;
      esac
    fi
  done
}
_careful_ps_rule_matches() {
  local _re="$1" _rest="$2" _has_bt="$3" _m _pre _Q="" _Q_STMT="" _Q_BUF="" _Q_UNSAFE=0
  while [[ $_rest =~ $_re ]]; do
    [ "${#2}" -gt 8192 ] && return 0
    [ "$_has_bt" -eq 1 ] && return 0
    _careful_has_non_ascii "$2" && return 0
    _m="${BASH_REMATCH[0]}"
    _pre="${_rest%%"$_m"*}"
    _D="${_rest#*"$_m"}"
    _careful_quote_advance "$_pre"
    if [ "$_Q_UNSAFE" -eq 0 ] && [ -n "$_Q" ]; then
      case "$_m" in
        *"$_Q"*|*"$_NL"*) return 0 ;;
      esac
      _S="$_Q_STMT"
      _TL="${_D%%[;&|$_NL]*}"
      _R="${_D:${#_TL}:2}"
      if [ "$_Q" = "'" ] || case "$_Q_BUF$_m" in *'$('*) false ;; *) true ;; esac; then
        if _careful_text_only "$_S" "$_R"; then
          [ "$_D" = "$_rest" ] && return 0
          _careful_quote_advance "$_m"
          _rest="$_D"
          continue
        fi
      fi
    fi
    return 0
  done
  return 1
}

# --- Additive project patterns ---
# Config can only ADD warn rules, never remove or weaken a baseline family:
# these files are consulted AFTER the hardcoded checks and only when none of
# them matched, so no file content can suppress a baseline warning. One POSIX
# ERE per line; blank lines and #-comments skipped; an invalid regex is
# skipped (never fatal — the hook must not break on a typo in config).
_careful_project_rules() {
  # Same state root the writer (/careful via gstack-paths) uses — see
  # gstack_hook_state_root in hook-extract.sh (#1459 class).
  if command -v gstack_state_root_select >/dev/null 2>&1; then
    gstack_state_root_select
    _GSTACK_HOME_DIR="$_gstack_sr_root"
  elif command -v gstack_hook_state_root >/dev/null 2>&1; then
    _GSTACK_HOME_DIR="$(gstack_hook_state_root; printf x)"; _GSTACK_HOME_DIR="${_GSTACK_HOME_DIR%x}"
  else
    # Older hook-extract.sh (partial upgrade): the plain chain beats dying
    # under set -e with no decision JSON — rules under $HOME/.gstack still load.
    _GSTACK_HOME_DIR="${GSTACK_HOME:-$HOME/.gstack}"
  fi
  _PATTERN_FILES="$_GSTACK_HOME_DIR/careful-patterns.txt"
  # Short-circuit: resolving the project slug costs a subprocess + git call on
  # EVERY Bash command while /careful is active — only pay it when some
  # per-project pattern file actually exists anywhere.
  # A linked folder is skipped, and one whose name starts with a dot is not.
  _ANY_PROJ_PAT=""
  _PROJ="$_GSTACK_HOME_DIR/projects"
  if [ -d "$_PROJ" ] && [ ! -L "$_PROJ" ]; then
    set +f; shopt -u failglob; unset GLOBIGNORE
    for _PF in "$_PROJ" "$_PROJ"/* "$_PROJ"/.[!.]* "$_PROJ"/..?*; do
      [ -L "$_PF" ] && continue
      if [ -e "$_PF/careful-patterns.txt" ] || [ -L "$_PF/careful-patterns.txt" ]; then _ANY_PROJ_PAT=1; break; fi
    done
  fi
  if [ -n "$_ANY_PROJ_PAT" ]; then
    eval "$("$_HOOK_DIR/../../bin/gstack-slug" 2>/dev/null)" 2>/dev/null || true
    if [ -n "${SLUG:-}" ]; then
      _PATTERN_FILES="$_PATTERN_FILES
$_GSTACK_HOME_DIR/projects/$SLUG/careful-patterns.txt"
    fi
  fi
  while IFS= read -r _PF; do
    [ -f "$_PF" ] || continue
    while IFS= read -r _PAT || [ -n "$_PAT" ]; do
      case "$_PAT" in ''|'#'*) continue ;; esac
      # grep fails on an invalid ERE too, which skips the line.
      if grep -qE -- "$_PAT" <<< "$CMD_SEARCHED" 2>/dev/null; then
        WARN="Project rule matched: $_PAT"
        PATTERN="project_rule"
        break
      fi
    done < "$_PF"
    [ -n "$WARN" ] && break
  done <<EOF_PATTERN_FILES
$_PATTERN_FILES
EOF_PATTERN_FILES
  return 0
}

# With --wipes-only a rule in the table below counts only when it wipes a disk,
# or when one statement deletes a drive, the home folder, or a system or
# personal folder. RULE and TEXT are the pattern that matched and what it read.
_RX_WIN_HOME='(~|[$]home|[$][{]home[}]|([$]env:|%)userprofile%?|[a-z]:[\\/]+users([\\/]+[^][:space:]\\/"'"'"']+)?)'
_RX_WIN_ROOT="(^|[[:space:]\"'=,:(])(${_RX_WIN_HOME}([\\\\/]+(documents|desktop|downloads|pictures|music|videos|\.ssh|\.config|\.aws|\.gnupg|\.kube|appdata))?|([$]env:|%)(systemdrive|systemroot|windir|programfiles|programdata)%?|[a-z]:([\\\\/]+(windows|programdata|program files( \(x86\))?))?|/(usr|etc|var|home|opt|bin|sbin|lib|boot|root|users|library|applications|system)?)([\\\\/]+[*]?)?([[:space:]\"',;|&)}]|\$)"
_careful_win_wipe() {
  local rest="$2" stmt
  case "$PATTERN" in
    ps_format_volume|ps_clear_disk) return 0 ;;
    ps_remove_item|cmd_rd_s|cmd_del_s|ps_dotnet_delete) ;;
    *) return 1 ;;
  esac
  while [ -n "$rest" ]; do
    stmt="${rest%%[;|&$_NL]*}"
    rest="${rest#"$stmt"}"; rest="${rest#?}"
    if [[ $stmt =~ $1 ]] && [[ $stmt =~ $_RX_WIN_ROOT ]]; then return 0; fi
  done
  return 1
}

# --- PowerShell and cmd table (#3067) ---
# Runs on the PowerShell tool's command, and on the part of any command from a
# nested `powershell`/`pwsh`/`cmd` launcher onward (`pwsh -c "..."`,
# `cmd /c rd /s /q x`, Git Bash's `cmd //c`). For Bash/omitted tool_name
# (including Codex hooks, which always report tool_name=Bash even on Windows
# PowerShell), a second additive pass checks unambiguous PowerShell cmdlets and
# .NET delete calls everywhere, plus PowerShell short aliases and cmd /s
# switches on native Windows Codex sessions, using unquoted command position
# and commit-message masking so ordinary Bash commands never false-positive.
# Best-effort: PowerShell can build commands at runtime, so encoded and dynamic
# forms ask instead of being parsed, and Claude Code permission deny rules stay
# the stronger layer. Matching is bash [[ =~ ]] on the already-lowercased
# command (POSIX ERE, bash 3.2 compatible): no added subprocess on the hot path.
_WIN_SCAN=""
[ "$TOOL_NAME" = "PowerShell" ] && _WIN_SCAN="$CMD_LOWER"
_WIN_LAUNCH_RE='(^|[^a-z0-9_.$-])((powershell|pwsh|cmd)(\.exe)?([[:space:]].*)?)$'
if [ -z "$_WIN_SCAN" ] && [[ $CMD_LOWER =~ $_WIN_LAUNCH_RE ]]; then
  _WIN_SCAN="${BASH_REMATCH[2]}"
fi
_WHY_DYNAMIC="Encoded or dynamic PowerShell can't be inspected, so /careful cannot tell what it will run. Read it before approving; Claude Code permission deny rules (for example \"PowerShell(Remove-Item *)\") are the stronger layer."
# PowerShell accepts ASCII hyphen plus Unicode en-dash (U+2013), em-dash
# (U+2014), and horizontal bar (U+2015) as parameter dashes, allows
# module-qualified cmdlets (e.g. Microsoft.PowerShell.Management\Remove-Item),
# and invokes quoted cmdlet names through the call (&) or dot-source (.)
# operator (& '...', . '...').
_PS_EN_DASH=$'\xe2\x80\x93'
_PS_EM_DASH=$'\xe2\x80\x94'
_PS_HBAR=$'\xe2\x80\x95'
_PS_DASH="(-|${_PS_EN_DASH}|${_PS_EM_DASH}|${_PS_HBAR})"
_PS_MOD='([a-z][a-z0-9_.-]*\\\\?)?'
_PS_ASSIGN="([$]([a-z0-9_:]+|[{][^}]+[}])[[:space:]]*,[[:space:]]*)*[$]([a-z0-9_:]+|[{][^}]+[}])[[:space:]]*[+]?=[[:space:]]*"
_careful_ps_call() {
  local _cp="$1" _cmd="$2"
  _PS_INVOC="${_cp}(${_PS_MOD}${_cmd}|[&.][[:space:]]*'${_PS_MOD}${_cmd}'|[&.][[:space:]]*\"${_PS_MOD}${_cmd}\")"
}
if [ -n "$_WIN_SCAN" ]; then
  # cmd escapes with ^ (r^d is rd) and PowerShell with a backtick
  # (Re`move-Item is Remove-Item); dropping both only joins characters.
  _WIN_SCAN="${_WIN_SCAN//^/}"
  _WIN_SCAN="${_WIN_SCAN//\`/}"
  _NL=$'\n'
  # Provable exemption on top of _WIN_RULES (strictly read-only): a single-line
  # Get-Help lookup of one literal name (or wrapped in pwsh/powershell -c/-Command),
  # with no separators, pipes, subexpressions, redirections, variables, or escapes.
  _WIN_GET_HELP=0
  case "$CMD_LOWER" in
    *"$_NL"*|*';'*|*'|'*|*'&'*|*'('*|*')'*|*'{'*|*'}'*|*'$'*|*"$_BT"*|*'^'*|*'>'*) ;;
    *)
      _RX_PS_HELP="^[[:space:]]*(get-help[[:space:]]+('[a-z0-9_.-]+'|\"[a-z0-9_.-]+\"|[a-z0-9_.-]+)([[:space:]]+${_PS_DASH}(full|detailed|examples|online|parameter[[:space:]]+[a-z0-9_.-]+))*|(powershell|pwsh)(\.exe)?([[:space:]]+${_PS_DASH}(noprofile|nologo|noninteractive))*[[:space:]]+${_PS_DASH}(c|command)[[:space:]]+(\"get-help[[:space:]]+'[a-z0-9_.-]+'\"|'get-help[[:space:]]+\"[a-z0-9_.-]+\"'))[[:space:]]*$"
      if [[ $CMD_LOWER =~ $_RX_PS_HELP ]]; then _WIN_GET_HELP=1; fi
      ;;
  esac
  # Command position: start of text, a statement/pipeline separator, an
  # opening bracket or quote, or right after a shell launcher and its
  # switches (including path-valued options like -WorkingDirectory C:\dir).
  # Names elsewhere (ord, --del, /rd/, git branch -d) never match.
  _CP="(^|[;&|({}\"'${_NL}]|(powershell|pwsh|cmd)(\.exe)?([[:space:]]+(${_PS_DASH}|/+)[a-z]+([[:space:]:=]+(\"[^\"]*\"|'[^']*'|[^[:space:];|${_NL}\"']+))?)*)[[:space:]]*(${_PS_ASSIGN})?"
  _STMT="[^;|${_NL}]*"
  _CMD_STMT="[^;&|${_NL}]*"
  # One table: pattern name, ERE, warning. Parameters match any unique
  # prefix PowerShell accepts (-r/-rec/-recurse, -fo/-forc/-force; -f alone
  # is ambiguous with -Filter), with or without a :$true value.
  _careful_ps_call "$_CP" '(remove-item|rm|ri|del|erase|rd|rmdir)'; _W_RM="$_PS_INVOC"
  _careful_ps_call "$_CP" 'format-volume'; _W_FV="$_PS_INVOC"
  _careful_ps_call "$_CP" 'clear-disk'; _W_CD="$_PS_INVOC"
  _careful_ps_call "$_CP" '(clear-content|clc)'; _W_CC="$_PS_INVOC"
  _careful_ps_call "$_CP" '(invoke-expression|iex)'; _W_IEX="$_PS_INVOC"
  _careful_ps_call "$_CP" '(start-process|saps|start)'; _W_SP="$_PS_INVOC"
  _WIN_RULES=(
    ps_remove_item
    "${_W_RM}[\"']?[[:space:]](${_STMT}[[:space:]])?${_PS_DASH}(r|re|rec|recu|recur|recurs|recurse|fo|for|forc|force)([[:space:]:;|&)}>\"]|'|$)"
    "Destructive: PowerShell Remove-Item (or rm/ri/del/erase/rd/rmdir) with -Recurse or -Force. This permanently removes files."
    cmd_rd_s
    "${_CP}(rd|rmdir)[[:space:]]${_CMD_STMT}/s([[:space:]/;&|)}>\"]|'|$)"
    "Destructive: cmd rd/rmdir /s deletes a whole directory tree."
    cmd_del_s
    "${_CP}(del|erase)[[:space:]]${_CMD_STMT}/s([[:space:]/;&|)}>\"]|'|$)"
    "Destructive: cmd del/erase /s deletes matching files in every subdirectory."
    ps_format_volume
    "${_W_FV}([[:space:];|&)}>\"]|'|$)"
    "Destructive: Format-Volume erases a whole volume."
    ps_clear_disk
    "${_W_CD}([[:space:];|&)}>\"]|'|$)"
    "Destructive: Clear-Disk wipes every partition on a disk."
    ps_clear_content
    "${_W_CC}([[:space:];|&)}>\"]|'|$)"
    "Destructive: Clear-Content empties files (like truncate)."
    ps_dotnet_delete
    '\[(system\.)?io\.(directory|file)\]::delete'
    "Destructive: .NET [IO.Directory]::Delete / [IO.File]::Delete removes files without Remove-Item."
    ps_encoded_command
    "(^|[^a-z0-9_.$-])(powershell|pwsh)(\.exe)?[[:space:]](${_STMT}[[:space:]])?${_PS_DASH}(e|ec|en|enc[a-z]*)([[:space:]:;|&)}>\"]|'|$)"
    "PowerShell -EncodedCommand. ${_WHY_DYNAMIC}"
    ps_invoke_expression
    "${_W_IEX}([[:space:](;|&)}>\"]|'|$)"
    "PowerShell Invoke-Expression (iex). ${_WHY_DYNAMIC}"
    ps_start_process_shell
    "${_W_SP}[\"']?[[:space:]](${_STMT}[[:space:]\"',])?(powershell|pwsh|cmd|bash|wsl|sh)(\.exe)?([[:space:]\"',;|&)}>]|$)"
    "Start-Process launching another shell. ${_WHY_DYNAMIC}"
    ps_call_operator
    "(^|[^&])&[[:space:]]*[\$(]"
    "PowerShell call operator on a variable or expression (& \$cmd). ${_WHY_DYNAMIC}"
  )
  _WI=0
  while [ "$_WIN_GET_HELP" -eq 0 ] && [ "$_WI" -lt "${#_WIN_RULES[@]}" ]; do
    _WRE="${_WIN_RULES[$((_WI + 1))]}"
    if [[ $_WIN_SCAN =~ $_WRE ]]; then
      PATTERN="${_WIN_RULES[$_WI]}"
      if [ "$_WIPES" -eq 1 ] && ! _careful_win_wipe "$_WRE" "$_WIN_SCAN"; then _WI=$((_WI + 3)); continue; fi
      WARN="${_WIN_RULES[$((_WI + 2))]} (pattern: $PATTERN)"
      break
    fi
    _WI=$((_WI + 3))
  done
fi
if [ -z "$WARN" ] && [ "$TOOL_NAME" != "PowerShell" ]; then
  # Additive PowerShell coverage for tool_name=Bash (or omitted tool_name):
  # Codex on Windows executes PowerShell natively while reporting tool_name=Bash.
  # Unquoted command position + commit-message masking avoids false positives on
  # quoted echo/rg/grep arguments and ordinary POSIX commands.
  _NL=$'\n'
  _PS_CP="(^|[;&|({${_NL}])[[:space:]]*(${_PS_ASSIGN})?"
  _STMT="[^;|${_NL}]*"
  _CMD_STMT="[^;&|${_NL}]*"
  _PS_HAS_BT=0
  case "$CMD_MEDIUM_LOWER" in *"$_BT"*) _PS_HAS_BT=1 ;; esac
  if [ "${GSTACK_HOOK_IS_WINDOWS:-0}" = 1 ] && [ "${GSTACK_HOOK_HOST:-}" = "codex" ]; then
    _PS_SCAN="${CMD_MEDIUM_LOWER//^/}"
    _PS_SCAN="${_PS_SCAN//\`/}"
    _careful_ps_call "$_PS_CP" '(remove-item|rm|ri|del|erase|rd|rmdir)'; _B_RM="$_PS_INVOC"
    _careful_ps_call "$_PS_CP" 'format-volume'; _B_FV="$_PS_INVOC"
    _careful_ps_call "$_PS_CP" 'clear-disk'; _B_CD="$_PS_INVOC"
    _careful_ps_call "$_PS_CP" '(clear-content|clc)'; _B_CC="$_PS_INVOC"
    _careful_ps_call "$_PS_CP" '(invoke-expression|iex)'; _B_IEX="$_PS_INVOC"
    _careful_ps_call "$_PS_CP" '(start-process|saps|start)'; _B_SP="$_PS_INVOC"
    _PS_BASH_RULES=(
      ps_remove_item
      "${_B_RM}[[:space:]](${_STMT}[[:space:]])?${_PS_DASH}(r|re|rec|recu|recur|recurs|recurse|fo|for|forc|force)([[:space:]:;|&)}>]|$)"
      "Destructive: PowerShell Remove-Item (or rm/ri/del/erase/rd/rmdir) with -Recurse or -Force. This permanently removes files."
      cmd_rd_s
      "${_PS_CP}(rd|rmdir)[[:space:]](${_CMD_STMT}[[:space:]])?(/[a-z])*/s([[:space:]/;&|)}>]|$)"
      "Destructive: cmd rd/rmdir /s deletes a whole directory tree."
      cmd_del_s
      "${_PS_CP}(del|erase)[[:space:]](${_CMD_STMT}[[:space:]])?(/[a-z])*/s([[:space:]/;&|)}>]|$)"
      "Destructive: cmd del/erase /s deletes matching files in every subdirectory."
      ps_format_volume
      "${_B_FV}([[:space:];|&)}>]|$)"
      "Destructive: Format-Volume erases a whole volume."
      ps_clear_disk
      "${_B_CD}([[:space:];|&)}>]|$)"
      "Destructive: Clear-Disk wipes every partition on a disk."
      ps_clear_content
      "${_B_CC}([[:space:];|&)}>]|$)"
      "Destructive: Clear-Content empties files (like truncate)."
      ps_dotnet_delete
      '\[(system\.)?io\.(directory|file)\]::delete'
      "Destructive: .NET [IO.Directory]::Delete / [IO.File]::Delete removes files without Remove-Item."
      ps_invoke_expression
      "${_B_IEX}([[:space:](;|&)}>]|$)"
      "PowerShell Invoke-Expression (iex). ${_WHY_DYNAMIC}"
      ps_start_process_shell
      "${_B_SP}[[:space:]](${_STMT}[[:space:]\"',])?(powershell|pwsh|cmd|bash|wsl|sh)(\.exe)?([[:space:]\"',;|&)}>]|$)"
      "Start-Process launching another shell. ${_WHY_DYNAMIC}"
      ps_call_operator
      "(^|[^&])&[[:space:]]*[\$(]"
      "PowerShell call operator on a variable or expression (& \$cmd). ${_WHY_DYNAMIC}"
    )
    _WI=0
    while [ "$_WI" -lt "${#_PS_BASH_RULES[@]}" ]; do
      if _careful_ps_rule_matches "${_PS_BASH_RULES[$((_WI + 1))]}" "$_PS_SCAN" "$_PS_HAS_BT"; then
        PATTERN="${_PS_BASH_RULES[$_WI]}"
        if [ "$_WIPES" -eq 1 ] && ! _careful_win_wipe "${_PS_BASH_RULES[$((_WI + 1))]}" "$_PS_SCAN"; then _WI=$((_WI + 3)); continue; fi
        WARN="${_PS_BASH_RULES[$((_WI + 2))]} (pattern: $PATTERN)"
        break
      fi
      _WI=$((_WI + 3))
    done
  else
    _PS_SCAN="${CMD_MEDIUM_LOWER//\`/}"
    case "$_PS_SCAN" in
      *remove-item*|*format-volume*|*clear-disk*|*clear-content*|*::delete*|*invoke-expression*|*start-process*)
        _careful_ps_call "$_PS_CP" 'remove-item'; _B_RM="$_PS_INVOC"
        _careful_ps_call "$_PS_CP" 'format-volume'; _B_FV="$_PS_INVOC"
        _careful_ps_call "$_PS_CP" 'clear-disk'; _B_CD="$_PS_INVOC"
        _careful_ps_call "$_PS_CP" 'clear-content'; _B_CC="$_PS_INVOC"
        _careful_ps_call "$_PS_CP" 'invoke-expression'; _B_IEX="$_PS_INVOC"
        _careful_ps_call "$_PS_CP" 'start-process'; _B_SP="$_PS_INVOC"
        _PS_BASH_RULES=(
          ps_remove_item
          "${_B_RM}[[:space:]](${_STMT}[[:space:]])?${_PS_DASH}(r|re|rec|recu|recur|recurs|recurse|fo|for|forc|force)([[:space:]:;|&)}>]|$)"
          "Destructive: PowerShell Remove-Item (or rm/ri/del/erase/rd/rmdir) with -Recurse or -Force. This permanently removes files."
          ps_format_volume
          "${_B_FV}([[:space:];|&)}>]|$)"
          "Destructive: Format-Volume erases a whole volume."
          ps_clear_disk
          "${_B_CD}([[:space:];|&)}>]|$)"
          "Destructive: Clear-Disk wipes every partition on a disk."
          ps_clear_content
          "${_B_CC}([[:space:];|&)}>]|$)"
          "Destructive: Clear-Content empties files (like truncate)."
          ps_dotnet_delete
          '\[(system\.)?io\.(directory|file)\]::delete'
          "Destructive: .NET [IO.Directory]::Delete / [IO.File]::Delete removes files without Remove-Item."
          ps_invoke_expression
          "${_B_IEX}([[:space:](;|&)}>]|$)"
          "PowerShell Invoke-Expression (iex). ${_WHY_DYNAMIC}"
          ps_start_process_shell
          "${_B_SP}[[:space:]](${_STMT}[[:space:]\"',])?(powershell|pwsh|cmd|bash|wsl|sh)(\.exe)?([[:space:]\"',;|&)}>]|$)"
          "Start-Process launching another shell. ${_WHY_DYNAMIC}"
        )
        _WI=0
        while [ "$_WI" -lt "${#_PS_BASH_RULES[@]}" ]; do
          if _careful_ps_rule_matches "${_PS_BASH_RULES[$((_WI + 1))]}" "$_PS_SCAN" "$_PS_HAS_BT"; then
            PATTERN="${_PS_BASH_RULES[$_WI]}"
            if [ "$_WIPES" -eq 1 ] && ! _careful_win_wipe "${_PS_BASH_RULES[$((_WI + 1))]}" "$_PS_SCAN"; then _WI=$((_WI + 3)); continue; fi
            WARN="${_PS_BASH_RULES[$((_WI + 2))]} (pattern: $PATTERN)"
            break
          fi
          _WI=$((_WI + 3))
        done
        ;;
    esac
  fi
fi

if [ "$_WIPES" -eq 1 ]; then
  case "${WARN:+$PATTERN}" in
    '') _careful_project_rules ;;
    ps_format_volume|ps_clear_disk) _careful_deny high_disk "" ;;
    *) _careful_deny high_rm_root "" ;;
  esac
  if [ -n "$WARN" ]; then gstack_hook_decision ask "[careful] $WARN"; else echo '{}'; fi
  exit 0
fi

# rm -rf / rm -r / rm -R / rm --recursive with a target that is not scratch
# (GEVA-560: /tmp, mktemp, caches and build artifacts no longer ask).
if [ -z "$WARN" ] && [ "$_RM_UNSAFE" -eq 1 ]; then
  WARN="Destructive: recursive delete (rm -r). This permanently removes files."
  PATTERN="rm_recursive"
fi

# SQL DROP and TRUNCATE ask only when the command runs a SQL client or a
# database call; the words in a grep pattern, a comment or a test file don't.
_RX_SQL_CLI="(^|[[:space:];&|(\"'/])(psql|pg:psql|mysql|mysqlsh|mycli|mariadb|sqlite3|pgcli|usql|wrangler[[:space:]]+d1[[:space:]]+execute|turso[[:space:]]+db[[:space:]]+shell|invoke-sqlcmd|clickhouse(-client)?|duckdb|sqlcmd|snowsql|bq[[:space:]]+query|cockroach[[:space:]]+sql|mongosh|cqlsh|supabase[[:space:]]+db|prisma[[:space:]]+db[[:space:]]+execute|rails[[:space:]]+(db|dbconsole)|manage\.py[[:space:]]+dbshell)([^[:alnum:]_/]|\$)"
_RX_SQL_CLIENT="${_RX_SQL_CLI}|\.(execute(script|many)?|query|exec|raw)[[:space:]]*[(]|executeraw|\.sql[[:space:]]*[(]|(^|[^[:alnum:]_])(sqlalchemy|pymysql)([^[:alnum:]_]|\$)|(^|[^[:alnum:]_])psycopg|(^|[^[:alnum:]_])sqlite3\.connect"
_RX_DROP='drop[[:space:]]+(table|database|partition|keyspace|owned)'
if [ -z "$WARN" ] && [[ $CMD_SEARCHED_LOWER =~ $_RX_DROP ]] && [[ $CMD_SEARCHED_LOWER =~ $_RX_SQL_CLIENT ]]; then
  WARN="Destructive: SQL DROP detected. This permanently deletes database objects."
  PATTERN="drop_table"
fi

# TRUNCATE TABLE, TRUNCATE x; / CASCADE / RESTART, or TRUNCATE x run by a SQL client.
_RX_TRUNC="(^|[^[:alnum:]_])truncate[[:space:]]+table([^[:alnum:]_]|\$)|(^|[^[:alnum:]_])truncate[[:space:]]+[[:alnum:]_.\"${_BT}]+[[:space:]]*(;|cascade([^[:alnum:]_]|\$)|restart([^[:alnum:]_]|\$))"
_RX_TRUNC_ANY="(^|[^[:alnum:]_])truncate[[:space:]]+[[:alnum:]_.\"${_BT}]"
# The SQL shape alone does not count inside a search (grep, rg, git grep) or
# text printed with echo or printf that is not piped on to another command
# (uses _careful_stmt_at and _careful_text_only defined above).
if [ -z "$WARN" ] && case "$CMD_SEARCHED_LOWER" in *truncate*) true ;; *) false ;; esac; then
  _hit=0
  if [[ $CMD_SEARCHED_LOWER =~ $_RX_TRUNC_ANY ]] && [[ $CMD_SEARCHED_LOWER =~ $_RX_SQL_CLIENT ]]; then _hit=1; fi
  _rest="$CMD_SEARCHED_LOWER"
  while [ "$_hit" -eq 0 ] && [[ $_rest =~ $_RX_TRUNC ]]; do
    _careful_stmt_at "${BASH_REMATCH[0]}" "$_rest"
    _careful_text_only "$_S" "$_R" || _hit=1
    _rest="$_D"
  done
  if [ "$_hit" -eq 1 ]; then
    WARN="Destructive: SQL TRUNCATE detected. This deletes all rows from a table."
    PATTERN="truncate"
  fi
fi

# SQL DELETE asks with or without a WHERE: a WHERE shows neither that the rows
# are safe to lose nor that anyone meant to lose them. With a SQL client in the
# command, DELETE a, b FROM, DELETE t WHERE and MERGE ... THEN DELETE count too.
# SQL that is only searched for or printed asks as well. A plain EXPLAIN plans
# the delete without running it, so it does not.
_SQL_B="(^|[^[:alnum:]_]|[\\\\][nrt])"
_SQL_G="([[:space:]]|[\\\\][nrt]|/[*]([^*]|[*]+[^*/])*[*]+/|--[^${_NL}]*${_NL})+"
_SQL_T="(%s|[]\"[:alnum:]_.\$\\\\{}@#[${_BT}-]+)"
_SQL_MOD="((low_priority|quick|ignore|top[[:space:]]*[(][^()]*[)])${_SQL_G})*"
_SQL_LIST="(${_SQL_T}([.][*])?([[:space:]]*,[[:space:]]*${_SQL_T}([.][*])?)*${_SQL_G})?"
_RX_DELETE="${_SQL_B}delete${_SQL_G}from${_SQL_G}(only${_SQL_G})?${_SQL_T}((${_SQL_G}(as${_SQL_G})?[[:alnum:]_]+)?${_SQL_G}(where|using|returning|order|limit)([^[:alnum:]_]|\$)|[[:space:]]*(;|\"|'|[)]|\$))"
_RX_DELETE_ANY="${_SQL_B}delete${_SQL_G}${_SQL_MOD}${_SQL_LIST}from${_SQL_G}${_SQL_T}|${_SQL_B}delete${_SQL_G}${_SQL_MOD}(${_SQL_T}${_SQL_G})?where([^[:alnum:]_]|\$)|${_SQL_B}then${_SQL_G}delete([^[:alnum:]_]|\$)|[\"'][[:space:]]*delete${_SQL_G}${_SQL_MOD}${_SQL_T}[[:space:]]*(;|\"|'|\$)"
_RX_DELETE_BARE="(^|[\"';(${_NL}])[[:space:]]*delete${_SQL_G}${_SQL_MOD}${_SQL_T}[[:blank:]]*(;|\"|'|${_NL}|\$)"
_RX_EXPLAIN="(^|[\"';(${_NL}]|[\\\\][nrt])[[:space:]]*explain(${_SQL_G}(query${_SQL_G}plan|plan${_SQL_G}for|verbose|extended|format[[:blank:]]*=[[:blank:]]*[a-z_]+))*${_SQL_G}\$"
if [ -z "$WARN" ] && case "$CMD_SEARCHED_LOWER" in *delete*) true ;; *) false ;; esac; then
  _rx="$_RX_DELETE"
  if [[ $CMD_SEARCHED_LOWER =~ $_RX_SQL_CLIENT ]]; then _rx="$_RX_DELETE_ANY"; fi
  if [[ $CMD_SEARCHED_LOWER =~ $_RX_SQL_CLI ]]; then _rx="$_rx|$_RX_DELETE_BARE"; fi
  _rest="$CMD_SEARCHED_LOWER"; _n=0
  while [[ $_rest =~ $_rx ]]; do
    _m="${BASH_REMATCH[0]}"; _n=$((_n + 1))
    _S="${_rest%%"$_m"*}"
    _rest="${_rest:$((${#_S} + ${#_m}))}"
    _S="$_S${_m%%delete*}"
    [ "${#_S}" -gt 500 ] && _S="x${_S:$((${#_S} - 500))}"
    if [ "$_n" -le 20 ] && [[ $_S =~ $_RX_EXPLAIN ]]; then continue; fi
    WARN="Destructive: SQL DELETE detected. This deletes rows, and a WHERE clause does not make that safe or intended. Check which rows match and what depends on them."
    PATTERN="sql_delete"
    break
  done
fi

# git push --force / -f / +refspec / --force-with-lease, read from the push's
# own arguments (a tail -f elsewhere on the line is not a force); --dry-run
# never asks. Deleting a remote branch or tag asks too.
if [ -z "$WARN" ] && [ "$_PUSH_FORCE" -eq 1 ]; then
  WARN="Destructive: git force-push rewrites remote history. Other contributors may lose work."
  PATTERN="git_force_push"
fi
if [ -z "$WARN" ] && [ "$_PUSH_DELETE" -eq 1 ]; then
  WARN="Destructive: git push --delete removes a branch or tag on the remote."
  PATTERN="git_push_delete"
fi

# Commands that throw away uncommitted work. reset --hard, checkout -- paths,
# checkout -f, switch -f/--discard-changes, restore without --staged and
# clean -f ask only when the tree really holds work they would discard; stash
# drop/clear and worktree remove --force always ask.
if [ -z "$WARN" ] && [ -n "$_LOSE_NOW" ]; then _careful_git_warn "$_LOSE_NOW"; fi
if [ -z "$WARN" ] && [ "$_PEND_N" -gt 0 ]; then _careful_pending; fi

# kubectl delete
_RX_KUBECTL='kubectl[[:space:]]+delete'
if [ -z "$WARN" ] && [[ $CMD_MEDIUM =~ $_RX_KUBECTL ]]; then
  WARN="Destructive: kubectl delete removes Kubernetes resources. May impact production."
  PATTERN="kubectl_delete"
fi

# docker rm -f / docker system prune
_RX_DOCKER='docker[[:space:]]+(rm[[:space:]]+-f|system[[:space:]]+prune)'
if [ -z "$WARN" ] && [[ $CMD_MEDIUM =~ $_RX_DOCKER ]]; then
  WARN="Destructive: Docker force-remove or prune. May delete running containers or cached images."
  PATTERN="docker_destructive"
fi

# History rewrites that remove the way back.
_RX_BFG='(^|[[:space:];&|(])(bfg|java[[:space:]]+-jar[[:space:]]+[^[:space:]]*bfg[^[:space:]]*\.jar)[[:space:]]'
if [ -z "$WARN" ] && { [ "$_HIST" -eq 1 ] || [[ $CMD_MEDIUM =~ $_RX_BFG ]]; }; then
  WARN="Destructive: rewrites git history or expires the reflog, which removes the way back."
  PATTERN="git_history"
fi

# Databases, cloud and cluster resources.
_RX_DB="prisma[[:space:]]+migrate[[:space:]]+reset|prisma[[:space:]]+db[[:space:]]+push[[:space:]]+${_NS}--(force-reset|accept-data-loss)|alembic[[:space:]]+downgrade[[:space:]]+(base|-[0-9])|supabase[[:space:]]+db[[:space:]]+reset|(rails|rake)[[:space:]]+db:(drop|reset|purge|schema:load)|manage\.py[[:space:]]+flush|(^|[[:space:];&|(])dropdb[[:space:]]|redis-cli([[:space:]]${_NS})?[^[:alnum:]_]flush(all|db)([^[:alnum:]_]|\$)|(^|[^[:alnum:]_])dropdatabase[[:space:]]*[(]|(^|[^[:alnum:]_])drop[[:space:]]+schema([^[:alnum:]_]|\$)|(^|[^[:alnum:]_])delete[[:space:]]+from[[:space:]]+[[:alnum:]_.\"${_BT}]+[[:space:]]*(;|\"|'|\$)"
if [ -z "$WARN" ] && [[ $CMD_MEDIUM_LOWER =~ $_RX_DB ]]; then
  WARN="Destructive: resets, drops or empties a database."
  PATTERN="db_destructive"
fi
_RX_CLOUD="terraform[[:space:]]+(destroy|apply[[:space:]]+${_NS}-destroy)|pulumi[[:space:]]+destroy|(^|[[:space:];&|(])aws[[:space:]]+${_NS}(s3[[:space:]]+(rm[[:space:]]+${_NS}--recursive|rb)|s3[[:space:]]+sync[[:space:]]+${_NS}--delete|[a-z0-9-]*[[:space:]]+(delete|terminate|remove|deregister)-[a-z0-9-]+)|(gcloud|az|doctl)[[:space:]]+${_NS}[[:space:]](delete|destroy)([^[:alnum:]_]|\$)|(flyctl|fly)[[:space:]]+${_NS}(destroy|apps[[:space:]]+destroy)([^[:alnum:]_]|\$)|heroku[[:space:]]+(apps:destroy|pg:reset)|helm[[:space:]]+(uninstall|delete)[[:space:]]|gh[[:space:]]+(repo|release)[[:space:]]+delete([^[:alnum:]_]|\$)|docker[[:space:]]+volume[[:space:]]+(rm|prune)([^[:alnum:]_]|\$)|docker[[:space:]]+system[[:space:]]+prune[[:space:]]+${_NS}--volumes|docker(-|[[:space:]]+)compose[[:space:]]+(${_NS}[[:space:]])?down[[:space:]]+(${_NS}[[:space:]])?(-[a-z]*v[a-z]*|--volumes(=true)?)([^[:alnum:]_=-]|\$)"
# A dry run counts only inside the same statement as the delete.
_RX_CLOUD_DRY='--dryrun|--dry-run|(^|[[:space:]])plan([[:space:]]|$)'
_rest="$CMD_MEDIUM"
while [ -z "$WARN" ] && [[ $_rest =~ $_RX_CLOUD ]]; do
  _m="${BASH_REMATCH[0]}"
  _careful_stmt_at "$_m" "$_rest"
  _tail="${_D%%[;&|$_NL]*}"
  _stmt="$_m$_tail"
  if ! [[ $_stmt =~ $_RX_CLOUD_DRY ]]; then
    WARN="Destructive: deletes cloud or cluster resources (terraform/pulumi destroy, aws/gcloud/az delete, helm uninstall, docker volume rm, docker compose down -v)."
    PATTERN="cloud_destructive"
  fi
  _rest="$_D"
done

# Deletes outside this session's folder (rm with any flags, find -delete,
# find -exec rm, rsync --delete, shred, unlink), or through a variable that
# may be unset.
if [ -z "$WARN" ] && [ "$_OUTSIDE" -eq 1 ]; then
  WARN="Destructive: deletes or empties files outside this session's folder, or deletes through a variable that may be empty."
  PATTERN="delete_outside"
fi

if [ -z "$WARN" ]; then _careful_project_rules; fi

# --- Output ---
if [ -n "$WARN" ]; then
  gstack_hook_decision ask "[careful] $WARN"
else
  echo '{}'
fi
