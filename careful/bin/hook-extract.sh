#!/usr/bin/env bash
# hook-extract.sh — SHARED JSON and path helpers for gstack PreToolUse hooks.
# Sourced (never executed) by careful/bin/check-careful.sh and
# freeze/bin/check-freeze.sh via a path relative to each hook script.
#
# ONE copy on purpose. These two hooks previously carried separate extractor
# copies; the escaped-quote truncation bug got fixed in careful's copy while
# freeze silently kept the broken one. Any future parsing fix lands here and
# reaches both hooks by construction.

GSTACK_BUN_CONFIG=/dev/null; case "${OSTYPE:-}" in msys*|cygwin*) if command -v cygpath >/dev/null 2>&1; then GSTACK_BUN_CONFIG=NUL; fi ;; esac

# gstack_hook_extract_field PAYLOAD FIELD
#   Prints tool_input.FIELD when PAYLOAD is valid JSON and the field is a
#   string ("" when absent or non-string). Returns 1 when no parser is
#   available or the payload is not parseable JSON — the CALLER decides the
#   polarity for that case (careful asks, freeze denies).
#
#   python3 is tried first because it ships with macOS and most Linux distros
#   and is reliably on PATH in a hook environment; node and bun are fallbacks
#   (Windows Git Bash + Bun installs often lack both python3 and node).
gstack_hook_extract_field() {
  _ghef_payload="$1"
  _ghef_field="$2"
  if command -v python3 >/dev/null 2>&1; then
    printf '%s' "$_ghef_payload" | python3 -I -c 'import sys,json
field = sys.argv[1]
d = json.loads(sys.stdin.read())
c = d.get("tool_input", {}).get(field, "")
sys.stdout.write(c if isinstance(c, str) else "")' "$_ghef_field" 2>/dev/null && return 0
  fi
  if command -v node >/dev/null 2>&1; then
    printf '%s' "$_ghef_payload" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);const c=(j&&j.tool_input&&j.tool_input[process.argv[1]])||"";process.stdout.write(typeof c==="string"?c:"")}catch(e){process.exit(3)}})' "$_ghef_field" 2>/dev/null && return 0
  fi
  if command -v bun >/dev/null 2>&1; then
    printf '%s' "$_ghef_payload" | bun --no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}" --tsconfig-override="${GSTACK_BUN_CONFIG:-/dev/null}" -e 'const b=await Bun.stdin.bytes();let j;try{const s=new TextDecoder("utf-8",{fatal:true}).decode(b);j=JSON.parse(s)}catch{process.exit(3)}const i=j&&typeof j==="object"&&!Array.isArray(j)&&j.tool_input&&typeof j.tool_input==="object"&&!Array.isArray(j.tool_input)?j.tool_input:{};const k=process.argv[1];const c=Object.prototype.hasOwnProperty.call(i,k)?i[k]:"";if(typeof c==="string"&&c)await Bun.write(Bun.stdout,c)' "$_ghef_field" 2>/dev/null && return 0
  fi
  return 1
}

# gstack_hook_extract_tool PAYLOAD FIELD [FIELD...]
#   One parser call that reads the top-level tool_name together with the first
#   non-empty string among tool_input.FIELD..., so tool dispatch costs no
#   extra fork on the per-command hot path. Sets four globals (stdout stays
#   the hook's decision channel):
#     GSTACK_HOOK_TOOL   tool_name ("" when absent or non-string)
#     GSTACK_HOOK_CWD    the payload's top-level cwd, the session's folder
#                        ("" when absent or non-string)
#     GSTACK_HOOK_FIELD  the FIELD that supplied the value ("" when none did)
#     GSTACK_HOOK_VALUE  that field's string value; trailing newlines are
#                        dropped from a command only (the shape
#                        $(gstack_hook_extract_field ...) gave). A path keeps
#                        them: 'src\n' is a sibling of 'src', and dropping the
#                        newline let freeze read it as the boundary (#3623).
#   Returns 1 when no parser is available or the payload is not parseable
#   JSON; the caller decides the polarity, exactly as for the field extractor.
#   A parser that exits 0 without printing the four values (a broken shim)
#   counts as one that failed, never as a payload with no command.
#   Python runs isolated (-I): plain -c looks for modules in the session's
#   folder first, so a project's own json.py would run in place of the real one.
#   Python reads and writes bytes: Windows text-mode stdout turns every "\n"
#   into "\r\n", which left tool_name as "PowerShell\r" and never matched.
#   Payload shapes (Claude Code hooks reference, PreToolUse input): Bash and
#   PowerShell carry tool_input.command; Edit and Write carry file_path;
#   NotebookEdit carries notebook_path.
#   A hook wrapper that already parsed the JSON (lib/hook-payload.ts) hands
#   over the same four values as a frame: one header line naming the fields
#   it was built for, then the text the python reader prints. PAYLOAD is read
#   as a frame only when the calling script set GSTACK_HOOK_FRAMED=1 after
#   sourcing this file (check-careful.sh does so for its --hook-fields-v1
#   argument); this file resets it to 0 when sourced, so no environment
#   variable and nothing on stdin can switch readers. A frame that is
#   incomplete, names other fields, or carries a field that was not asked
#   for returns 1, as does a machine with no JSON parser, where the plain
#   reader returns 1 too.
GSTACK_HOOK_FRAMED=0
GSTACK_HOOK_TOOL=""
GSTACK_HOOK_CWD=""
GSTACK_HOOK_FIELD=""
GSTACK_HOOK_VALUE=""
_gstack_hook_is_answer() {
  case "$1" in *$'\n'*$'\n'*$'\n'*.) return 0 ;; esac
  return 1
}
gstack_hook_extract_tool() {
  _ghet_payload="$1"
  shift
  _ghet_out=""
  _ghet_ok=1
  if [ "$GSTACK_HOOK_FRAMED" = 1 ]; then
    command -v python3 >/dev/null 2>&1 || command -v node >/dev/null 2>&1 || command -v bun >/dev/null 2>&1 || return 1
    _ghet_head="gstack-hook-fields-v1"
    for _ghet_k in "$@"; do _ghet_head="$_ghet_head $_ghet_k"; done
    _ghet_nl=$'\n'
    case "$_ghet_payload" in
      "$_ghet_head$_ghet_nl"*"$_ghet_nl"*"$_ghet_nl"*"$_ghet_nl"*.) ;;
      *) return 1 ;;
    esac
    _ghet_out="${_ghet_payload#"$_ghet_head$_ghet_nl"}"
    _ghet_ok=0
  fi
  if [ "$_ghet_ok" -ne 0 ] && command -v python3 >/dev/null 2>&1; then
    _ghet_out=$(printf '%s' "$_ghet_payload" | python3 -I -c 'import sys,json,re
d = json.loads(sys.stdin.buffer.read())
t = d.get("tool_name", "") if isinstance(d, dict) else ""
w = d.get("cwd", "") if isinstance(d, dict) else ""
w = re.sub("[\ud800-\udfff]", "\ufffd", w.replace("\n", " ")) if isinstance(w, str) else ""
i = d.get("tool_input", {}) if isinstance(d, dict) else {}
i = i if isinstance(i, dict) else {}
f = v = ""
for k in sys.argv[1:]:
    c = i.get(k, "")
    if isinstance(c, str) and c:
        f, v = k, c
        break
sys.stdout.buffer.write(((t if isinstance(t, str) else "").replace("\n", " ") + "\n" + w + "\n" + f + "\n" + (v.rstrip("\n") if f == "command" else re.sub("[\ud800-\udfff]", "\ufffd", v)) + ".").encode("utf-8", "surrogatepass"))' "$@" 2>/dev/null) && _gstack_hook_is_answer "$_ghet_out" && _ghet_ok=0
  fi
  if [ "$_ghet_ok" -ne 0 ] && command -v node >/dev/null 2>&1; then
    _ghet_out=$(printf '%s' "$_ghet_payload" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let j;try{j=JSON.parse(s)}catch(e){process.exit(3)}const o=j&&typeof j==="object"?j:{};const t=typeof o.tool_name==="string"?o.tool_name:"";const w=typeof o.cwd==="string"?o.cwd.replace(/\n/g," "):"";const i=o.tool_input&&typeof o.tool_input==="object"?o.tool_input:{};let f="",v="";for(const k of process.argv.slice(1)){const c=i[k];if(typeof c==="string"&&c){f=k;v=c;break}}process.stdout.write(t.replace(/\n/g," ")+"\n"+w+"\n"+f+"\n"+(f==="command"?v.replace(/\n+$/,""):v)+".")})' "$@" 2>/dev/null) && _gstack_hook_is_answer "$_ghet_out" && _ghet_ok=0
  fi
  if [ "$_ghet_ok" -ne 0 ] && command -v bun >/dev/null 2>&1; then
    _ghet_out=$(printf '%s' "$_ghet_payload" | bun --no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}" --tsconfig-override="${GSTACK_BUN_CONFIG:-/dev/null}" -e 'const b=await Bun.stdin.bytes();let j;try{const s=new TextDecoder("utf-8",{fatal:true}).decode(b);j=JSON.parse(s)}catch{process.exit(3)}const o=j&&typeof j==="object"&&!Array.isArray(j)?j:{};const t=typeof o.tool_name==="string"?o.tool_name:"";const w=typeof o.cwd==="string"?o.cwd.replace(/\n/g," "):"";const i=o.tool_input&&typeof o.tool_input==="object"&&!Array.isArray(o.tool_input)?o.tool_input:{};let f="",v="";for(const k of process.argv.slice(1)){if(Object.prototype.hasOwnProperty.call(i,k)&&typeof i[k]==="string"&&i[k]){f=k;v=i[k];break}}await Bun.write(Bun.stdout,t.replace(/\n/g," ")+"\n"+w+"\n"+f+"\n"+(f==="command"?v.replace(/\n+$/,""):v)+".")' "$@" 2>/dev/null) && _gstack_hook_is_answer "$_ghet_out" && _ghet_ok=0
  fi
  [ "$_ghet_ok" -eq 0 ] || return 1
  _ghet_out="${_ghet_out%.}"
  GSTACK_HOOK_TOOL="${_ghet_out%%$'\n'*}"
  _ghet_out="${_ghet_out#*$'\n'}"
  GSTACK_HOOK_CWD="${_ghet_out%%$'\n'*}"
  _ghet_out="${_ghet_out#*$'\n'}"
  GSTACK_HOOK_FIELD="${_ghet_out%%$'\n'*}"
  GSTACK_HOOK_VALUE="${_ghet_out#*$'\n'}"
  if [ "$GSTACK_HOOK_FRAMED" = 1 ]; then
    _ghet_ok=1
    if [ -z "$GSTACK_HOOK_FIELD" ] && [ -z "$GSTACK_HOOK_VALUE" ]; then _ghet_ok=0; fi
    for _ghet_k in "$@"; do
      if [ -n "$GSTACK_HOOK_VALUE" ] && [ "$GSTACK_HOOK_FIELD" = "$_ghet_k" ]; then _ghet_ok=0; fi
    done
    if [ "$_ghet_ok" -ne 0 ]; then
      GSTACK_HOOK_TOOL=""; GSTACK_HOOK_CWD=""; GSTACK_HOOK_FIELD=""; GSTACK_HOOK_VALUE=""
      return 1
    fi
  fi
  return 0
}

# gstack_hook_session_id_ok ID
#   True for an id /freeze can keep a boundary under: 8 to 128 letters, digits,
#   "-" or "_" (Claude Code and Codex both use UUIDs). It becomes a file name,
#   so the writer (freeze-state.sh) and the readers all apply this one test.
#   The letters are spelled out, not a range, so no locale can widen it.
gstack_hook_session_id_ok() {
  [ "${#1}" -ge 8 ] && [ "${#1}" -le 128 ] || return 1
  case "$1" in *[!abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-]*) return 1 ;; esac
  return 0
}

# gstack_hook_extract_session PAYLOAD
#   Sets GSTACK_HOOK_SESSION to the payload's top-level session_id. Returns 1
#   when it cannot be read for sure: no parser, a payload that is not a JSON
#   object, or an id that is missing or fails gstack_hook_session_id_ok. The
#   parsers are tried in the same order as above, and an answer without its
#   closing "." counts as a parser that failed.
GSTACK_HOOK_SESSION=""
gstack_hook_extract_session() {
  GSTACK_HOOK_SESSION=""
  _ghes_out=""
  if command -v python3 >/dev/null 2>&1; then
    _ghes_out=$(printf '%s' "$1" | python3 -I -c 'import sys,json
d = json.loads(sys.stdin.buffer.read())
s = d.get("session_id") if isinstance(d, dict) else None
if not isinstance(s, str): sys.exit(3)
sys.stdout.buffer.write((s + ".").encode("utf-8", "surrogatepass"))' 2>/dev/null) || _ghes_out=""
  fi
  if [ -z "$_ghes_out" ] && command -v node >/dev/null 2>&1; then
    _ghes_out=$(printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let j;try{j=JSON.parse(s)}catch(e){process.exit(3)}if(!j||typeof j!=="object"||typeof j.session_id!=="string")process.exit(3);process.stdout.write(j.session_id+".")})' 2>/dev/null) || _ghes_out=""
  fi
  if [ -z "$_ghes_out" ] && command -v bun >/dev/null 2>&1; then
    _ghes_out=$(printf '%s' "$1" | bun --no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}" --tsconfig-override="${GSTACK_BUN_CONFIG:-/dev/null}" -e 'let j;try{j=JSON.parse(await Bun.stdin.text())}catch{process.exit(3)}if(!j||typeof j!=="object"||typeof j.session_id!=="string")process.exit(3);await Bun.write(Bun.stdout,j.session_id+".")' 2>/dev/null) || _ghes_out=""
  fi
  case "$_ghes_out" in *.) ;; *) return 1 ;; esac
  gstack_hook_session_id_ok "${_ghes_out%.}" || return 1
  GSTACK_HOOK_SESSION="${_ghes_out%.}"
}

# Windows bash (Git Bash / MSYS / Cygwin), read from bash's own OSTYPE so the
# check never costs a fork: careful sources this file on every Bash call.
case "${OSTYPE:-}" in
  msys*|cygwin*|win32*) GSTACK_HOOK_IS_WINDOWS=1 ;;
  *) GSTACK_HOOK_IS_WINDOWS=0 ;;
esac
_GSTACK_HOOK_AZ_UPPER=ABCDEFGHIJKLMNOPQRSTUVWXYZ
_GSTACK_HOOK_AZ_LOWER=abcdefghijklmnopqrstuvwxyz
GSTACK_HOOK_PATH=""

# gstack_hook_normalize_path PATH
#   The one path canonicalization for freeze's boundary AND the tool's
#   file_path (#2876). Leaves the result in GSTACK_HOOK_PATH (stdout is the
#   hook's decision channel, and $(...) would cost a fork):
#     C:\dev\x  c:/dev/x  -> /c/dev/x      (separators, drive-letter case)
#     \\srv\share\x       -> //srv/share/x (UNC: the leading // is kept)
#     /cygdrive/c/x       -> /c/x          (Windows bash only)
#   Drive-letter and UNC shapes are recognised lexically on every platform.
#   A path without those shapes is rewritten only on Windows bash: on POSIX
#   '\' is a legal filename character, and rewriting it would let a name like
#   'a\..\..\etc\x' change which directory the check sees. Remaining case
#   differences on Windows are handled by comparing under nocasematch.
#   Builtins only, bash 3.2 compatible.
gstack_hook_normalize_path() {
  GSTACK_HOOK_PATH="$1"
  case "$GSTACK_HOOK_PATH" in
    [A-Za-z]:[\\/]*|[A-Za-z]:|\\\\[!\\/]*) ;;
    *) [ "$GSTACK_HOOK_IS_WINDOWS" = 1 ] || return 0 ;;
  esac
  GSTACK_HOOK_PATH="${GSTACK_HOOK_PATH//\\//}"
  case "$GSTACK_HOOK_PATH" in
    [A-Za-z]:/*|[A-Za-z]:)
      _ghnp_d="${GSTACK_HOOK_PATH%%:*}"
      _ghnp_pre="${_GSTACK_HOOK_AZ_UPPER%%"$_ghnp_d"*}"
      [ "$_ghnp_pre" = "$_GSTACK_HOOK_AZ_UPPER" ] || _ghnp_d="${_GSTACK_HOOK_AZ_LOWER:${#_ghnp_pre}:1}"
      GSTACK_HOOK_PATH="/$_ghnp_d${GSTACK_HOOK_PATH#?:}"
      ;;
    /cygdrive/[A-Za-z]/*|/cygdrive/[A-Za-z]) GSTACK_HOOK_PATH="${GSTACK_HOOK_PATH#/cygdrive}" ;;
  esac
  return 0
}

# gstack_hook_json_string TEXT
#   Prints TEXT as a JSON string literal (surrounding quotes included),
#   encoding quotes, backslashes, control characters and newlines. Never build
#   hook JSON with printf/sed interpolation: a path containing a quote or a
#   newline produces malformed JSON, and Claude Code silently ignores the
#   whole decision — a deny that no-ops exactly when it matters.
#   Text made only of the characters in _GSTACK_HOOK_JSON_PLAIN (letters,
#   digits, space and punctuation that JSON never escapes) is its own JSON
#   string between two quotes. The list is spelled out, not a range, so no
#   locale can widen it.
#   Any other text is escaped here too, by bash alone, so the host can always
#   read the answer: it ignores one it can't read, and the edit or command that
#   was refused goes through. Text that is not valid UTF-8 (a symlink target
#   can hold any byte) keeps its ASCII and shows "?" for every other byte.
#   The host also gives up on a slow hook, and bash 3.2 replaces in time
#   quadratic in the length. So this works on 128 bytes at a time, and cuts
#   text over 20,000 characters: /freeze quotes a path it can't read whole.
#   patsub_replacement (bash 5.2) would read "\" and "&" in a replacement.
_GSTACK_HOOK_JSON_PLAIN="abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _.,:;()/=+@%'-"
gstack_hook_json_string() {
  case "$1" in
    *[!][$_GSTACK_HOOK_JSON_PLAIN]*) ;;
    *) printf '"%s"' "$1"; return 0 ;;
  esac
  [ "${#1}" -le 20000 ] || set -- "${1:0:20000} (cut)"
  (
    LC_ALL=C
    shopt -u patsub_replacement 2>/dev/null || true
    _ghjs_text="$1"
    _ghjs_out=""
    _ghjs_ascii=""
    _ghjs_bs='\'
    _ghjs_quote='\"'
    _ghjs_ctl=$'\001\002\003\004\005\006\007\010\011\012\013\014\015\016\017\020\021\022\023\024\025\026\027\030\031\032\033\034\035\036\037'
    _ghjs_c=$'[\x80-\xbf]'
    _ghjs_utf8=$'^([ -\x7f]|[\xc2-\xdf]'"$_ghjs_c"$'|\xe0[\xa0-\xbf]'"$_ghjs_c"$'|[\xe1-\xec\xee\xef]'"$_ghjs_c$_ghjs_c"$'|\xed[\x80-\x9f]'"$_ghjs_c"$'|\xf0[\x90-\xbf]'"$_ghjs_c$_ghjs_c"$'|[\xf1-\xf3]'"$_ghjs_c$_ghjs_c$_ghjs_c"$'|\xf4[\x80-\x8f]'"$_ghjs_c$_ghjs_c"')*$'
    for ((_ghjs_at = 0; _ghjs_at < ${#_ghjs_text}; _ghjs_at += 128)); do
      _ghjs_part=${_ghjs_text:_ghjs_at:128}
      _ghjs_part=${_ghjs_part//"$_ghjs_bs"/$_ghjs_bs$_ghjs_bs}
      _ghjs_part=${_ghjs_part//\"/$_ghjs_quote}
      case "$_ghjs_part" in
        *[$_ghjs_ctl]*)
          for ((_ghjs_i = 0; _ghjs_i < 31; _ghjs_i++)); do
            printf -v _ghjs_esc '\\u%04x' "$((_ghjs_i + 1))"
            _ghjs_part=${_ghjs_part//"${_ghjs_ctl:_ghjs_i:1}"/$_ghjs_esc}
          done ;;
      esac
      _ghjs_out="$_ghjs_out$_ghjs_part"
      _ghjs_ascii="$_ghjs_ascii${_ghjs_part//[! -~]/?}"
    done
    [[ $_ghjs_out =~ $_ghjs_utf8 ]] || _ghjs_out="$_ghjs_ascii"
    printf '"%s"' "$_ghjs_out"
  )
}

# gstack_hook_decision DECISION REASON
#   Emits the full PreToolUse hookSpecificOutput envelope with REASON safely
#   JSON-encoded. DECISION is "ask" or "deny". The decision MUST be nested
#   under hookSpecificOutput — Claude Code ignores a top-level
#   permissionDecision, which silently no-ops the block.
gstack_hook_decision() {
  _ghd_decision="$1"
  _ghd_reason="$2"
  _ghd_encoded=$(gstack_hook_json_string "$_ghd_reason")
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"%s","permissionDecisionReason":%s}}\n' "$_ghd_decision" "$_ghd_encoded"
}

# gstack_hook_state_root
#   Print the gstack state root: a thin wrapper over gstack_state_root from
#   bin/gstack-state-root.sh, the one bash implementation of the chain
#   bin/gstack-paths uses (docs/state-root.md). Hooks run on every Edit/Bash
#   call, so the twin is pure bash — never spawn gstack-paths from a hook. The
#   writers (/freeze, /guard, /unfreeze) resolve through
#   gstack-paths; a reader that used a different chain failed OPEN whenever
#   GSTACK_HOME was set (#1459). test/hook-scripts.test.ts pins parity.
#   Printed WITHOUT a trailing newline: callers capture with a sentinel
#   (`r="$(gstack_hook_state_root; printf x)"; r="${r%x}"`) so a root that
#   itself ends in a newline round-trips exactly as gstack-paths' %q does.
#   When the twin is missing (partial upgrade) the wrapper is removed, so
#   callers take their own fallback: careful asks, freeze fails closed.
gstack_hook_state_root() {
  gstack_state_root
}
_ghsr_twin="${BASH_SOURCE[0]%[/\\]*}/../../bin/gstack-state-root.sh"
if ! { [ -f "$_ghsr_twin" ] && . "$_ghsr_twin" 2>/dev/null; } || ! command -v gstack_state_root >/dev/null 2>&1; then
  unset -f gstack_hook_state_root
fi

