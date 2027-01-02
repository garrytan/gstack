# hook-fields.awk — read by bin/gstack-guard-fast.sh, on a PreToolUse payload on
# stdin. Prints the payload's session_id on one line ("" when it can't name a
# file), then the frame lib/hook-payload.ts builds for check-careful.sh
# --hook-fields-v1, so neither Bun nor python3 has to start to read the JSON.
#
# It reads the whole payload and exits 3, with nothing printed, on anything it
# isn't sure to read as JSON.parse does: text that is not one JSON object, a
# name given twice, bytes that are not UTF-8, a \u escape outside ASCII, no
# command, and far more brackets, numbers or lines than a host sends. The caller
# then starts Bun, as it did before this file existed.
#
# The time it takes has to grow with the payload's length, not its square, in
# each awk: no pattern tied to the end of a long text, no long text that grows
# or shrinks bit by bit. Inside strings \002 stands for \\ and \003 for \", so
# every quote that is left is the end of a string.
# Run it with LC_ALL=C. split() gets its separator as /x/: with "x", macOS awk
# also cuts at newlines.
function no() { BAD = 1; exit 3 }
# text S — what stands between two quotes, with its escapes read.
function text(s,    p, n, i, c, h, out, part) {
  if (s ~ /[\001\004-\037]/) no()
  if (s ~ /\\/) {
    gsub(/\\n/, "\n", s); gsub(/\\t/, "\t", s); gsub(/\\r/, "\r", s)
    gsub(/\\b/, "\b", s); gsub(/\\f/, "\f", s); gsub(/\\\//, "/", s)
    n = split(s, p, /\\/)
    if (n > 1) {
      part = p[1]; out = ""
      for (i = 2; i <= n; i++) {
        h = index(HEX, tolower(substr(p[i], 5, 1)))
        c = substr(p[i], 1, 4)
        if (c !~ /^u00[0-7]$/ || h == 0 || length(p[i]) < 5) no()
        h = substr(c, 4, 1) * 16 + h - 1
        if (h == 0 || h == 2 || h == 3) no()
        part = part sprintf("%c", h) substr(p[i], 6)
        if (length(part) > 2000) { out = out part; part = "" }
      }
      s = out part
    }
  }
  gsub(/\003/, "\"", s); gsub(/\002/, "\\", s)
  return s
}
# word S — a number, true, false or null.
function word(s) { return s ~ /^(true|false|null|-?(0|[1-9][0-9]*)([.][0-9]+)?([eE][-+]?[0-9]+)?)$/ }
# A string, or any other value that is complete, was read: V holds a string's text.
function value(str) {
  if (D == 0 || WANT != "value") no()
  WANT = "next"
  if (D == 1 && IN[1] == "{") {
    if (KEY == "tool_name") { if (!str) no(); TOOL = V }
    if (KEY == "cwd") { if (!str) no(); CWD = V }
    if (KEY == "session_id") { if (!str) no(); ID = V }
    if (KEY == "tool_input") no()
  }
  if (D == 2 && INPUT && KEY == "command") { if (!str) no(); CMD = V }
}
function name(k) {
  if (D == 1 || (D == 2 && INPUT)) {
    if ((D, k) in SEEN) no()
    SEEN[D, k] = 1
  }
  KEY = k; WANT = ":"
}
# between S — everything outside the quotes: brackets, commas, colons, words.
function between(s,    n, c, w) {
  while (s != "") {
    if (match(s, /^[ \t\r\n]+/)) { s = substr(s, RLENGTH + 1); continue }
    if (match(s, /^[-+.0-9A-Za-z]+/)) {
      w = substr(s, 1, RLENGTH); s = substr(s, RLENGTH + 1)
      # A number that runs into a quote or a letter is caught by what follows it.
      if (!word(w)) no()
      if (WANT == "first]") WANT = "value"
      V = ""; value(0)
      continue
    }
    c = substr(s, 1, 1); s = substr(s, 2)
    if (c == "{" || c == "[") {
      if (WANT == "first]") WANT = "value"
      if (WANT != "value" || (D == 0 && (DONE || c != "{")) || D >= 60) no()
      if (D == 1 && KEY == "tool_input") { if (c != "{") no(); INPUT = 1 }
      else if (D == 1 && KEY ~ /^(tool_name|cwd|session_id)$/) no()
      else if (D == 2 && INPUT && KEY == "command") no()
      IN[++D] = c; WANT = c == "{" ? "first}" : "first]"
    } else if (c == "}" || c == "]") {
      if (D == 0 || (WANT != "next" && WANT != "first" c) || IN[D] != (c == "}" ? "{" : "[")) no()
      if (--D == 1) INPUT = 0
      if (D == 0) { DONE = 1; WANT = "end" } else WANT = "next"
    } else if (c == ",") {
      if (D == 0 || WANT != "next") no()
      WANT = IN[D] == "{" ? "name" : "value"
    } else if (c == ":") {
      if (WANT != ":") no()
      WANT = "value"
    } else no()
  }
}
BEGIN {
  HEX = "0123456789abcdef"; WANT = "value"; ID = ""
}
NR > 500 { no() }
{ ALL = NR == 1 ? $0 : ALL "\n" $0 }
END {
  if (BAD) exit 3
  if (ALL ~ /[\200-\377]/) {
    if (ALL !~ /^([\001-\177]|[\302-\337][\200-\277]|\340[\240-\277][\200-\277]|[\341-\354\356\357][\200-\277][\200-\277]|\355[\200-\237][\200-\277]|\360[\220-\277][\200-\277][\200-\277]|[\361-\363][\200-\277][\200-\277][\200-\277]|\364[\200-\217][\200-\277][\200-\277])*$/) no()
  }
  if (ALL ~ /[\002\003]/) no()
  gsub(/\\\\/, "\002", ALL); gsub(/\\"/, "\003", ALL)
  N = split(ALL, PART, /"/)
  if (N % 2 == 0) no()
  for (I = 1; I <= N; I += 2) {
    OUTSIDE += length(PART[I])
    if (OUTSIDE > 8192) no()
    between(PART[I])
    if (I == N) break
    V = text(PART[I + 1])
    if (WANT == "name" || WANT == "first}") { name(V); continue }
    if (WANT == "first]") WANT = "value"
    value(1)
  }
  if (!DONE || TOOL == "") no()
  for (I = N = split(CMD, PART, /\n/); I > 0 && PART[I] == ""; I--) ;
  CMD = substr(CMD, 1, length(CMD) - N + I)
  if (CMD == "") no()
  gsub(/\n/, " ", TOOL); gsub(/\n/, " ", CWD)
  if (ID !~ /^[A-Za-z0-9_-]+$/) ID = ""
  printf "%s\ngstack-hook-fields-v1 command\n%s\n%s\ncommand\n%s.", ID, TOOL, CWD, CMD
}
