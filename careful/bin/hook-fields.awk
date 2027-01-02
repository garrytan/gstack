# hook-fields.awk — read by bin/gstack-guard-fast.sh, on a PreToolUse payload on
# stdin. Prints the payload's session_id on one line ("" when it can't name a
# file), then the frame lib/hook-payload.ts builds for check-careful.sh
# --hook-fields-v1, so neither Bun nor python3 has to start to read the JSON.
#
# It reads the whole payload and exits 3, with nothing printed, on anything it
# isn't sure to read as JSON.parse does: text that is not one JSON object, a
# name given twice, bytes that are not UTF-8, a \u escape outside ASCII, no
# command. The caller then starts Bun, as it did before this file existed.
# Run it with LC_ALL=C. split() gets its separator as /x/: with "x", macOS awk
# also cuts at newlines.
function no() { BAD = 1; exit 3 }
# text RAW — what stands between two quotes, with its escapes read.
function text(raw,    p, n, i, c, h, out) {
  if (raw ~ /[\001-\037]/) no()
  n = split(raw, p, /\\/)
  if (n < 2) return raw
  out = p[1]
  for (i = 2; i <= n; i++) {
    if (p[i] == "") {
      if (++i > n) no()
      out = out "\\" p[i]
      continue
    }
    c = substr(p[i], 1, 1)
    if (c == "u") {
      h = index(HEX, tolower(substr(p[i], 5, 1)))
      c = substr(p[i], 2, 3)
      if (c !~ /^00[0-7]$/ || h == 0 || length(p[i]) < 5) no()
      h = substr(c, 3, 1) * 16 + h - 1
      if (h == 0) no()
      out = out sprintf("%c", h) substr(p[i], 6)
      continue
    }
    if (!(c in ESC)) no()
    out = out ESC[c] substr(p[i], 2)
  }
  return out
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
  ESC["\""] = "\""; ESC["/"] = "/"; ESC["n"] = "\n"; ESC["t"] = "\t"; ESC["r"] = "\r"; ESC["b"] = "\b"; ESC["f"] = "\f"
}
{ ALL = NR == 1 ? $0 : ALL "\n" $0 }
END {
  if (BAD) exit 3
  if (ALL ~ /[\200-\377]/) {
    U = ALL
    gsub(/[\302-\337][\200-\277]|\340[\240-\277][\200-\277]|[\341-\354\356\357][\200-\277][\200-\277]|\355[\200-\237][\200-\277]|\360[\220-\277][\200-\277][\200-\277]|[\361-\363][\200-\277][\200-\277][\200-\277]|\364[\200-\217][\200-\277][\200-\277]/, "", U)
    if (U ~ /[\200-\377]/) no()
  }
  N = split(ALL, PART, /"/)
  for (I = 1; I <= N; I++) {
    between(PART[I])
    if (I == N) break
    RAW = PART[++I]
    # A quote behind an odd number of backslashes belongs to the text.
    while (match(RAW, /\\+$/) && RLENGTH % 2 == 1) {
      if (++I > N) no()
      RAW = RAW "\"" PART[I]
    }
    if (I == N) no()
    V = text(RAW)
    if (WANT == "name" || WANT == "first}") { name(V); continue }
    if (WANT == "first]") WANT = "value"
    value(1)
  }
  if (!DONE || TOOL == "") no()
  sub(/\n+$/, "", CMD)
  if (CMD == "") no()
  gsub(/\n/, " ", TOOL); gsub(/\n/, " ", CWD)
  if (ID !~ /^[A-Za-z0-9_-]+$/) ID = ""
  printf "%s\ngstack-hook-fields-v1 command\n%s\n%s\ncommand\n%s.", ID, TOOL, CWD, CMD
}
