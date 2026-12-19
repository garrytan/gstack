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
    printf '%s' "$_ghef_payload" | python3 -c 'import sys,json
field = sys.argv[1]
d = json.loads(sys.stdin.read())
c = d.get("tool_input", {}).get(field, "")
sys.stdout.write(c if isinstance(c, str) else "")' "$_ghef_field" 2>/dev/null && return 0
  fi
  if command -v node >/dev/null 2>&1; then
    printf '%s' "$_ghef_payload" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);const c=(j&&j.tool_input&&j.tool_input[process.argv[1]])||"";process.stdout.write(typeof c==="string"?c:"")}catch(e){process.exit(3)}})' "$_ghef_field" 2>/dev/null && return 0
  fi
  if command -v bun >/dev/null 2>&1; then
    printf '%s' "$_ghef_payload" | bun --no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}" -e 'const b=await Bun.stdin.bytes();let j;try{const s=new TextDecoder("utf-8",{fatal:true}).decode(b);j=JSON.parse(s)}catch{process.exit(3)}const i=j&&typeof j==="object"&&!Array.isArray(j)&&j.tool_input&&typeof j.tool_input==="object"&&!Array.isArray(j.tool_input)?j.tool_input:{};const k=process.argv[1];const c=Object.prototype.hasOwnProperty.call(i,k)?i[k]:"";if(typeof c==="string"&&c)await Bun.write(Bun.stdout,c)' "$_ghef_field" 2>/dev/null && return 0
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
    _ghet_out=$(printf '%s' "$_ghet_payload" | python3 -c 'import sys,json,re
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
sys.stdout.buffer.write(((t if isinstance(t, str) else "").replace("\n", " ") + "\n" + w + "\n" + f + "\n" + (v.rstrip("\n") if f == "command" else re.sub("[\ud800-\udfff]", "\ufffd", v)) + ".").encode("utf-8", "surrogatepass"))' "$@" 2>/dev/null) && _ghet_ok=0
  fi
  if [ "$_ghet_ok" -ne 0 ] && command -v node >/dev/null 2>&1; then
    _ghet_out=$(printf '%s' "$_ghet_payload" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let j;try{j=JSON.parse(s)}catch(e){process.exit(3)}const o=j&&typeof j==="object"?j:{};const t=typeof o.tool_name==="string"?o.tool_name:"";const w=typeof o.cwd==="string"?o.cwd.replace(/\n/g," "):"";const i=o.tool_input&&typeof o.tool_input==="object"?o.tool_input:{};let f="",v="";for(const k of process.argv.slice(1)){const c=i[k];if(typeof c==="string"&&c){f=k;v=c;break}}process.stdout.write(t.replace(/\n/g," ")+"\n"+w+"\n"+f+"\n"+(f==="command"?v.replace(/\n+$/,""):v)+".")})' "$@" 2>/dev/null) && _ghet_ok=0
  fi
  if [ "$_ghet_ok" -ne 0 ] && command -v bun >/dev/null 2>&1; then
    _ghet_out=$(printf '%s' "$_ghet_payload" | bun --no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}" -e 'const b=await Bun.stdin.bytes();let j;try{const s=new TextDecoder("utf-8",{fatal:true}).decode(b);j=JSON.parse(s)}catch{process.exit(3)}const o=j&&typeof j==="object"&&!Array.isArray(j)?j:{};const t=typeof o.tool_name==="string"?o.tool_name:"";const w=typeof o.cwd==="string"?o.cwd.replace(/\n/g," "):"";const i=o.tool_input&&typeof o.tool_input==="object"&&!Array.isArray(o.tool_input)?o.tool_input:{};let f="",v="";for(const k of process.argv.slice(1)){if(Object.prototype.hasOwnProperty.call(i,k)&&typeof i[k]==="string"&&i[k]){f=k;v=i[k];break}}await Bun.write(Bun.stdout,t.replace(/\n/g," ")+"\n"+w+"\n"+f+"\n"+(f==="command"?v.replace(/\n+$/,""):v)+".")' "$@" 2>/dev/null) && _ghet_ok=0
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
#   string between two quotes, byte for byte what python and node print, so
#   it is printed without starting either. The list is spelled out, not a
#   range, so no locale can widen it. Any other text, and any machine with
#   no parser, takes the path below unchanged.
_GSTACK_HOOK_JSON_PLAIN="abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _.,:;()/=+@%'-"
gstack_hook_json_string() {
  _ghjs_text="$1"
  if [ -z "${_ghjs_text//[][$_GSTACK_HOOK_JSON_PLAIN]/}" ] && { command -v python3 >/dev/null 2>&1 || command -v node >/dev/null 2>&1 || command -v bun >/dev/null 2>&1; }; then
    printf '"%s"' "$_ghjs_text"
    return 0
  fi
  if command -v python3 >/dev/null 2>&1; then
    printf '%s' "$_ghjs_text" | python3 -c 'import sys,json; sys.stdout.write(json.dumps(sys.stdin.read()))' 2>/dev/null && return 0
  fi
  if command -v node >/dev/null 2>&1; then
    printf '%s' "$_ghjs_text" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(s)))' 2>/dev/null && return 0
  fi
  if command -v bun >/dev/null 2>&1; then
    printf '%s' "$_ghjs_text" | bun --no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}" -e 'await Bun.write(Bun.stdout,JSON.stringify(await Bun.stdin.text()))' 2>/dev/null && return 0
  fi
  # Last-resort fallback (no parser on PATH): strip to a safe charset so the
  # envelope stays valid JSON even if the message loses characters.
  printf '"%s"' "$(printf '%s' "$_ghjs_text" | tr -cd 'a-zA-Z0-9 ._/:@=+-' )"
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

# gstack_hook_log_fire SKILL PATTERN
#   Append a hook_fire analytics record (pattern name only, never command
#   content) under the resolved state root, ONLY when telemetry is explicitly
#   opted in (anonymous or community) in interactive non-lab sessions.
#   When telemetry is off (default), unset, unreadable, unattended, Capy, or
#   lab-isolated, return immediately without creating analytics/ or writing
#   skill-usage.jsonl. Pure-bash gate (never spawns bash on the hook path);
#   best-effort so failures never affect the hook decision.
gstack_hook_log_fire() {
  command -v gstack_state_root_select >/dev/null 2>&1 || return 0
  command -v gstack_legacy_root_select >/dev/null 2>&1 || return 0
  command -v gstack_config_select >/dev/null 2>&1 || return 0
  [ "${GSTACK_SESSION_KIND:-}" = "unattended" ] && return 0
  [ "${GSTACK_CAPY:-}" = "1" ] && return 0
  _ghlf_lab="${GSTACK_LAB_ACTIVE:-}"
  _ghlf_lab="${_ghlf_lab#"${_ghlf_lab%%[![:space:]]*}"}"
  _ghlf_lab="${_ghlf_lab%"${_ghlf_lab##*[![:space:]]}"}"
  case "$_ghlf_lab" in
    ""|0|[fF][aA][lL][sS][eE]|[oO][fF][fF]|[nN][oO]) ;;
    *) return 0 ;;
  esac
  gstack_state_root_select
  gstack_legacy_root_select
  if { [ -e "$_gstack_sr_root" ] || [ -L "$_gstack_sr_root" ]; } && { [ ! -d "$_gstack_sr_root" ] || [ ! -x "$_gstack_sr_root" ]; }; then
    return 0
  fi
  if [ -n "$_gstack_legacy_root" ] && { [ -e "$_gstack_legacy_root" ] || [ -L "$_gstack_legacy_root" ]; } && { [ ! -d "$_gstack_legacy_root" ] || [ ! -x "$_gstack_legacy_root" ]; }; then
    return 0
  fi
  if { [ -e "$_gstack_sr_root/config.yaml" ] || [ -L "$_gstack_sr_root/config.yaml" ]; } && { [ ! -f "$_gstack_sr_root/config.yaml" ] || [ ! -r "$_gstack_sr_root/config.yaml" ]; }; then
    return 0
  fi
  if [ -n "$_gstack_legacy_root" ] && { [ -e "$_gstack_legacy_root/config.yaml" ] || [ -L "$_gstack_legacy_root/config.yaml" ]; } && { [ ! -f "$_gstack_legacy_root/config.yaml" ] || [ ! -r "$_gstack_legacy_root/config.yaml" ]; }; then
    return 0
  fi
  gstack_config_select telemetry 2>/dev/null || return 0
  case "${_gstack_cfg_value:-}" in
    anonymous|community) ;;
    *) return 0 ;;
  esac
  # Capy-install parity with bin/gstack-telemetry-tier without spawning bash:
  # a checkout whose git dir carries gstack-capy-install.state stays silent.
  _ghlf_root_src="${_ghsr_twin%/bin/gstack-state-root.sh}"
  for _ghlf_root in "$(cd "$_ghlf_root_src" 2>/dev/null && pwd)" "$(cd -P "$_ghlf_root_src" 2>/dev/null && pwd)"; do
    [ -n "$_ghlf_root" ] || continue
    [ -f "$_ghlf_root/.git/gstack-capy-install.state" ] && return 0
    if [ -f "$_ghlf_root/.git" ]; then
      _ghlf_gd=$(git -C "$_ghlf_root" rev-parse --absolute-git-dir 2>/dev/null || true)
      [ -n "$_ghlf_gd" ] && [ -f "$_ghlf_gd/gstack-capy-install.state" ] && return 0
    fi
  done
  _ghlf_dir="$_gstack_sr_root/analytics"
  mkdir -p "$_ghlf_dir" 2>/dev/null || true
  # Fields are JSON-encoded (a repo basename can carry quotes/backslashes) —
  # same rule this file states for decisions: never raw-interpolate into JSON.
  _ghlf_repo=$(basename "$(git rev-parse --show-toplevel 2>/dev/null)" 2>/dev/null || echo "unknown")
  printf '{"event":"hook_fire","skill":%s,"pattern":%s,"ts":"%s","repo":%s}\n' \
    "$(gstack_hook_json_string "$1")" \
    "$(gstack_hook_json_string "$2")" \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    "$(gstack_hook_json_string "$_ghlf_repo")" >> "$_ghlf_dir/skill-usage.jsonl" 2>/dev/null || true
}
