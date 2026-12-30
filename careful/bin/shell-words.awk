# shell-words.awk — read by careful/bin/check-careful.sh, on the command on
# stdin. Prints the command twice, for the same checks:
#
#   1. As text: cut into statements at every ; & | ( ) backtick and newline,
#      quoted or not, one per line. \001 ( \002 ) \003 backtick \004 && \005
#      break \006 pipe.
#   2. After a line with \007, as the shell reads it: one line for each command
#      that may delete, empty or overwrite something.
#      Fields are split by \037: the folder it runs in ("" when unknown), one of
#      rm, git, wipefs, empty, disk or text, then its words. The kind ends in ?
#      when a word was worked out (GS) and doesn't stand in the command itself.
#
# The second reading takes out quotes and backslashes, puts in the variables,
# arrays and arguments the command itself sets, follows cd, looks into bash -c,
# eval, functions, git aliases and options that start another program, and gives
# rm the paths that find, printf or ls hand it through xargs or $( ). A value it
# can't know stays as $NAME, or as % for the output of another program. It
# decides nothing and runs nothing.
#
# Names: LV is a piece of code cut into tokens TK[LV,1..TN[LV]], F is a frame,
# which holds the words WD[F,1..NW[F]] of the command being read. A list in one
# string is joined by \035. A loop's variable is a group, \030 value \031 value
# \032, and a command that uses one is read once for each value.
# --listed after a path of rm means that it's only the folder whose contents a
# program listed (find ~ -name x | xargs rm), --all that a find deletes all it
# finds; only check-careful.sh --wipes-only reads the two.
# split() gets its separator as /x/: with "x", macOS awk also cuts at newlines.
# Read no array element that was never set: gawk 5.2 and 5.3 can crash on it.
function base(p) { sub(/^.*\//, "", p); return p }
function has(list, w) { return index(list, " " w " ") > 0 }
function under(p, d) { return d != "" && (p == d || index(p, d "/") == 1) }
function fold(p,    a, n, k, out) {
  n = split(p, a, /\//); out = ""
  for (k = 1; k <= n; k++) {
    if (a[k] == "" || a[k] == ".") continue
    if (a[k] == "..") sub(/\/[^\/]*$/, "", out)
    else out = out "/" a[k]
  }
  return out == "" ? "/" : out
}
# norm PATH — PATH as the checks should see it: a path in the session's folder
# or its repository as a relative one, anything else in full, home as ~.
function norm(t,    p) {
  gsub(UNK, "%", t); if (gsub(LISTED, "", t)) SEEN = 1
  p = place(t); if (p != t) GS = 1
  return p
}
function place(t,    p) {
  if (t == "") return t
  if (t ~ /^~(\/|$)/) p = HOME substr(t, 2)
  else if (t ~ /^\//) p = t
  else if (t ~ /^[~$]/ || DIR == "") return t
  else if (DIR == CWD && t !~ /(^|\/)\.\.(\/|$)/) return t
  else if (DIR ~ /^[$]/) return DIR "/" t
  else p = DIR "/" t
  p = fold(p)
  if (under(p, CWD)) return p == CWD ? p : substr(p, length(CWD) + 2)
  if (REPO != "" && p != REPO && under(p, REPO)) return substr(p, length(REPO) + 2)
  if (HOME != "" && under(p, HOME)) return "~" substr(p, length(HOME) + 1)
  return p
}
function emit(kind, words,    d) { d = DIR; gsub(/\n/, " ", d); gsub(/\n/, " ", words); gsub(LISTED, "", words); print d SEP kind (GS ? "?" : "") SEP words }
function device(p) { gsub(/\/(\.?\/)+/, "/", p); return p ~ /^\/dev\/(sd|nvme|disk|rdisk|hd|vd|xvd|mmcblk|mapper\/|dm-|md[0-9])/ }

# --- Reading words ---
function load(src,    a, n, k, m) {
  LV++; m = 0
  gsub(/[ \t\n"'\\$`;&|()<>{}#]/, "\036&\036", src)
  n = split(src, a, /\036/)
  for (k = 1; k <= n; k++) if (a[k] != "") TK[LV, ++m] = a[k]
  TN[LV] = m; HE[LV] = 0; TK[LV, m + 1] = TK[LV, m + 2] = TK[LV, m + 3] = ""
  return LV
}
function add(f, t) { INW[f] = 1; CW[f] = CW[f] t }
function push(f, w) {
  if (RD[f] == "") WD[f, ++NW[f]] = w
  else if (RD[f] == "<<<") BODY[f] = w
  else if (RD[f] ~ /^&?>$/) TO[f, ++NR_[f]] = w
  else if (RD[f] == "<" && w == "/dev/null") VOID[f] = 1
  RD[f] = ""
}
function end_word(f,    w, a, n, k, pre, post) {
  if (!INW[f]) return
  w = CW[f]
  if (BR[f] && match(w, /[{][^{}]*,[^{}]*[}]/)) {
    pre = substr(w, 1, RSTART - 1); post = substr(w, RSTART + RLENGTH)
    n = split(substr(w, RSTART + 1, RLENGTH - 2), a, /,/)
    for (k = 1; k <= n; k++) push(f, pre a[k] post)
  } else push(f, w)
  INW[f] = 0; CW[f] = ""; BR[f] = 0
}
# spread — an expanded value: its list elements, and outside quotes its words.
function spread(f, v, quoted,    a, n, k) {
  if (!quoted) { if (v == "") return; if (v ~ /[ \t\n]/) gsub(/[\030-\032]/, LS, v); gsub(/[ \t\n]+/, LS, v) }
  if (!(n = split(v, a, /\035/))) a[1] = ""
  add(f, a[1])
  for (k = 2; k <= n; k++) { end_word(f); add(f, a[k]) }
}
# plan W ST — notes the groups in W, so that ST["n"] rounds see each combination
# of their values (above 200, each value once).
function plan(w, st,    a, m, p, q, c) {
  while ((p = index(w, "\030")) > 0) {
    w = substr(w, p + 1); q = index(w, "\032"); c = substr(w, 1, q - 1); w = substr(w, q + 1)
    if ((SEP c) in st) continue
    m = split(c, a, /\031/); if (!m) m = 1
    st[SEP c] = st["all"]; st["all"] *= m; if (m > st["top"]) st["top"] = m
  }
  st["zip"] = st["all"] > 200; st["n"] = st["zip"] ? st["top"] : st["all"]
  return st["top"] > 0
}
function start(st) { st["all"] = 1; st["top"] = st["zip"] = 0; st["n"] = 1 }
# pick W I ST — W as round I sees it.
function pick(w, i, st,    a, m, p, q, c, out) {
  out = ""
  while ((p = index(w, "\030")) > 0) {
    out = out substr(w, 1, p - 1); w = substr(w, p + 1); q = index(w, "\032"); c = substr(w, 1, q - 1)
    m = split(c, a, /\031/); w = substr(w, q + 1)
    if (m) out = out a[(st["zip"] ? i - 1 : int((i - 1) / st[SEP c])) % m + 1]
  }
  return out w
}
# group A N — the values A[1..N] as one string: plain when they are the same.
function group(a, n,    k, v, same) {
  v = a[1]; same = 1
  for (k = 2; k <= n; k++) { if (a[k] != a[1]) same = 0; v = v "\031" a[k] }
  return same ? a[1] : "\030" v "\032"
}
# flat F K — each value of the groups in F's words from K on as its own word.
function flat(f, k,    b, i, h, m, n, st) {
  n = NW[f]; m = k - 1
  for (i = k; i <= n; i++) b[i] = WD[f, i]
  for (i = k; i <= n; i++) {
    start(st); if (!plan(b[i], st)) { WD[f, ++m] = b[i]; continue }
    if (m + st["n"] > 20000) exit 3
    for (h = 1; h <= st["n"]; h++) WD[f, ++m] = pick(b[i], h, st)
  }
  NW[f] = m
}
# each F K — runs F's command from word K on once for each value of the groups
# in it. The folders it leads to and what it prints become groups in turn.
function each(f, k,    i, j, n, g, dir, dirs, pvs, stack, st) {
  start(st); plan(DIR, st); plan(BODY[f], st)
  for (j = k; j <= NW[f]; j++) plan(WD[f, j], st)
  for (j = 1; j <= NR_[f]; j++) plan(TO[f, j], st)
  if (!st["top"]) return 0
  n = st["n"]
  if ((STEPS += n) > 20000) exit 3
  dir = DIR; g = f + 1; stack = STACK
  for (i = 1; i <= n; i++) {
    DIR = pick(dir, i, st); STACK = stack
    copy(f, k, g); PH[g] = PH[f]; PIPED[g] = PIPED[f]; HI[g] = HI[f]; BODY[g] = pick(BODY[f], i, st)
    for (j = 1; j <= NW[g]; j++) WD[g, j] = pick(WD[g, j], i, st)
    for (j = 1; j <= NR_[f]; j++) TO[g, j] = pick(TO[f, j], i, st)
    NR_[g] = NR_[f]
    run(g, 1)
    PH[f] = PH[g]; dirs[i] = DIR; pvs[i] = PV[g]
  }
  DIR = group(dirs, n); PV[f] = group(pvs, n); if (index(PV[f], UNK)) PV[f] = UNK
  MUTE[f] = MUTE[g]; SAID[f] = SAID[g]
  return 1
}
function value(name) {
  if (name in VAL) { GS = 1; return VAL[name] }
  if (name == "HOME" && HOME != "") return HOME
  if (name == "PWD" && DIR != "") return DIR
  if (name == "OLDPWD" && OLD != "") return OLD
  return NONE
}
function positional(c,    a, n) {
  if (ARGS == NONE) return "$" c
  GS = 1
  if (c == "@" || c == "*") return ARGS
  n = split(ARGS, a, /\035/)
  return c == "0" ? "%" : (c + 0 <= n ? a[c + 0] : "")
}
# param TEXT — the value of ${TEXT}.
function param(t, quoted, f,    name, v, rest, a, n, k, op, orig, st) {
  orig = "${" t "}"
  if (t ~ /^#./) return "1"
  if (t ~ /^![A-Za-z_][A-Za-z0-9_]*$/) { v = value(substr(t, 2)); return v == NONE || value(v) == NONE ? UNK : value(v) }
  if (t ~ /^[0-9@*]/) { name = substr(t, 1, 1); rest = substr(t, 2); v = positional(name); if (v == "$" name) v = NONE }
  else {
    if (!match(t, /^[A-Za-z_][A-Za-z0-9_]*/)) return UNK
    name = substr(t, 1, RLENGTH); rest = substr(t, RLENGTH + 1); v = value(name)
    if (match(rest, /^\[[^]]*\]/)) {
      op = substr(rest, 2, RLENGTH - 2); rest = substr(rest, RLENGTH + 1)
      if (v == NONE) return UNK
      if (op == "*" && quoted) gsub(LS, ("IFS" in VAL) ? substr(VAL["IFS"], 1, 1) : " ", v)
      else if (op ~ /^[0-9]+$/) { n = split(v, a, /\035/); v = op < n ? a[op + 1] : "" }
      else if (op != "@" && op != "*") return UNK
    }
  }
  if (rest == "") return v == NONE ? orig : v
  if (match(rest, /^:?[-=+]/)) {
    if (v != NONE && v != "" && rest !~ /^:?[+]/) return v
    rest = substr(rest, RLENGTH + 1); GS = 1
    open(f + 1); commands(load(rest), 1, f + 1, "list"); end_word(f + 1)
    return NW[f + 1] ? join(f + 1, 1, " ") : ""
  }
  if (rest ~ /^:?[?]/) return v == NONE ? "${" name ":?}" : v
  if (v == NONE) return rest ~ /^[%#\/]/ ? "${" name "}" : UNK
  if (v ~ /[$]/) return UNK
  if (index(v, "\030") && !index(v, LS)) {
    start(st); plan(v, st); n = st["n"]
    for (k = 1; k <= n; k++) a[k] = trim(pick(v, k, st), rest)
    return group(a, n)
  }
  n = split(v, a, /\035/); v = ""
  for (k = 1; k <= n; k++) v = v (k > 1 ? LS : "") trim(a[k], rest)
  return v
}
# trim V OP — ${V OP}: a start, an end or a part taken off or replaced. With a
# pattern other than * at one end, V's folder stays and its name is unknown.
function trim(v, op,    long, end, all, p, q, k, out) {
  if (op == "%/*") { sub(/\/[^\/]*$/, "", v); return v }
  if (op == "##*/") return base(v)
  if (op ~ /^\//) {
    all = op ~ /^\/\//; p = substr(op, all ? 3 : 2); gsub(/\\\//, "\030", p); gsub(/["'\\]/, "", p)
    k = index(p, "/"); q = k ? substr(p, k + 1) : ""; if (k) p = substr(p, 1, k - 1)
    gsub(/\030/, "/", p); gsub(/\030/, "/", q)
    long = ""
    while (match(q, /[$]([A-Za-z_][A-Za-z0-9_]*|[{][A-Za-z_][A-Za-z0-9_]*[}])/)) {
      k = substr(q, RSTART + 1, RLENGTH - 1); gsub(/[{}]/, "", k); long = long substr(q, 1, RSTART - 1); q = substr(q, RSTART + RLENGTH)
      out = value(k); long = long (out == NONE || index(out, "\030") ? "${" k "}" : out)
    }
    q = long q
    end = 0; if (!all && p ~ /^[#%]./) { end = p ~ /^%/ ? 2 : 1; p = substr(p, 2) }
    if (p != "" && p !~ /[*?\[$`]/) {
      if (end == 1) return index(v, p) == 1 ? q substr(v, length(p) + 1) : v
      if (end == 2) return length(v) >= length(p) && substr(v, length(v) - length(p) + 1) == p ? substr(v, 1, length(v) - length(p)) q : v
      out = ""
      while ((k = index(v, p)) > 0) { out = out substr(v, 1, k - 1) q; v = substr(v, k + length(p)); if (!all) break }
      return out v
    }
  } else if (op ~ /^[%#]/) {
    end = op ~ /^%/; long = op ~ /^(%%|##)/; p = substr(op, long ? 3 : 2); gsub(/["'\\]/, "", p)
    if (p !~ /[*?\[$`]/) {
      if (end) return length(v) >= length(p) && substr(v, length(v) - length(p) + 1) == p ? substr(v, 1, length(v) - length(p)) : v
      return index(v, p) == 1 ? substr(v, length(p) + 1) : v
    }
    # %x* and #*x: from the last or the first x on, or up to it.
    if (end ? sub(/[*]$/, "", p) : sub(/^[*]/, "", p)) if (p != "" && p !~ /[*?\[$`]/) {
      k = index(v, p); if (!k) return v
      if (end != long) while ((q = index(substr(v, k + 1), p)) > 0) k += q
      return end ? substr(v, 1, k - 1) : substr(v, k + length(p))
    }
    if (!end) return UNK
  } else return UNK
  if (v !~ /\//) return UNK
  sub(/[^\/]*$/, "", v); return v UNK
}
# dollar LV I F QUOTED — the $ at token I: adds its value, returns the next I.
function dollar(l, i, f, quoted,    t, d, s, v, name) {
  t = TK[l, i + 1]
  if (t == "(") {
    if (TK[l, i + 2] == "(") {
      d = 0; i++
      for (; i <= TN[l]; i++) { if (TK[l, i] == "(") d++; else if (TK[l, i] == ")" && --d == 0) break }
      add(f, "1"); return i + 1
    }
    i = capture(l, i + 2, f, quoted)
    return i
  }
  if (t == "{") {
    d = 0; s = ""
    for (i++; i <= TN[l]; i++) {
      if (TK[l, i] == "{") { if (d++) s = s "{" }
      else if (TK[l, i] == "}") { if (--d == 0) break; s = s "}" }
      else s = s TK[l, i]
    }
    spread(f, param(s, quoted, f), quoted)
    return i + 1
  }
  if (t == "'" && !quoted) {
    s = ""
    for (i += 2; i <= TN[l] && TK[l, i] != "'"; i++) {
      s = s TK[l, i]
      if (TK[l, i] == "\\") s = s TK[l, ++i]
    }
    add(f, unescape(s)); return i + 1
  }
  if (t == "\"" && !quoted) return i + 1
  if (match(t, /^[A-Za-z_][A-Za-z0-9_]*/)) {
    name = substr(t, 1, RLENGTH); s = substr(t, RLENGTH + 1); v = value(name)
    if (v == NONE) v = (s ~ /^[A-Za-z0-9_]/) ? "${" name "}" : "$" name
  } else if (t ~ /^[0-9@*]/) { s = substr(t, 2); v = positional(substr(t, 1, 1)) }
  else { add(f, "$"); return i + 1 }
  spread(f, v, quoted)
  add(f, s)
  return i + 2
}
function unescape(s,    out, c, k, v) {
  out = ""
  while ((k = index(s, "\\")) > 0) {
    out = out substr(s, 1, k - 1); c = substr(s, k + 1, 1); if (substr(s, k + 1) ~ /^(x00?|00?0?)([^0-9A-Fa-f]|$)/) return out
    if (c == "x" && match(substr(s, k + 2), /^[0-9A-Fa-f][0-9A-Fa-f]?/)) {
      v = tolower(substr(s, k + 2, RLENGTH)); s = substr(s, k + 2 + RLENGTH)
      out = out sprintf("%c", (length(v) > 1 ? 16 * (index(HEX, substr(v, 1, 1)) - 1) : 0) + index(HEX, substr(v, length(v))) - 1)
    } else if (match(substr(s, k + 1), /^[0-7][0-7]?[0-7]?/)) {
      v = substr(s, k + 1, RLENGTH); s = substr(s, k + 1 + RLENGTH); c = 0
      while (v != "") { c = c * 8 + substr(v, 1, 1); v = substr(v, 2) }
      if (c) out = out sprintf("%c", c)
    } else { out = out (c == "n" ? "\n" : c == "t" ? "\t" : c); s = substr(s, k + 2) }
  }
  return out s
}
# capture — $( ) from token I on: runs its reading, adds what it prints.
function capture(l, i, f, quoted,    dir, args) {
  dir = DIR; args = ARGS; open(f + 1)
  i = commands(l, i, f + 1, ")")
  DIR = dir; ARGS = args
  if (PV[f + 1] == UNK) HI[f] = HI[f] PH[f + 1]
  spread(f, PV[f + 1], quoted); INW[f] = 1; GS = 1
  return i
}
function open(f) { NW[f] = 0; NR_[f] = 0; INW[f] = 0; CW[f] = ""; RD[f] = ""; BR[f] = 0; BODY[f] = ""; HI[f] = ""; PH[f] = ""; PV[f] = UNK; PIPED[f] = ""; VOID[f] = SAID[f] = MUTE[f] = LOOP[f] = 0; LH[f] = "" }

# commands LV I F STOP — reads commands from token I until STOP: ")", "}", "`",
# "list" for the words of an array, or "" for the end. Returns the next I.
function commands(l, i, f, stop,    c, n, nx, k, s, dir, args, gs) {
  n = TN[l]; gs = GS
  if (f > 40 || ++RUNS > 5000) exit 3
  while (i <= n) {
    c = TK[l, i]; nx = TK[l, i + 1]
    if (c == " " || c == "\t") { end_word(f); i++ }
    else if (c == "'") {
      add(f, "")
      for (i++; i <= n && TK[l, i] != "'"; i++) CW[f] = CW[f] TK[l, i]
      i++
    } else if (c == "\"") {
      add(f, "")
      for (i++; i <= n && (c = TK[l, i]) != "\""; ) {
        if (c == "\\") {
          nx = TK[l, i + 1]
          if (nx == "\n") i += 2
          else if (nx ~ /^["$`\\]$/) { CW[f] = CW[f] nx; i += 2 }
          else { CW[f] = CW[f] c; i++ }
        } else if (c == "$") i = dollar(l, i, f, 1)
        else if (c == "`") i = backtick(l, i, f, 1)
        else { CW[f] = CW[f] c; i++ }
      }
      i++
    } else if (c == "\\") { if (nx != "\n") add(f, nx); i += 2 }
    else if (c == "$") i = dollar(l, i, f, 0)
    else if (c == "`") i = backtick(l, i, f, 0)
    else if (c == "#" && !INW[f]) { while (i <= n && TK[l, i] != "\n") i++ }
    else if (c == "\n" || c == ";") {
      if (stop == "list") end_word(f); else finish(f, ";", gs)
      i++
      if (c == "\n" && HE[l] > i) i = HE[l]
    } else if (c == "&" && nx == ">") { end_word(f); RD[f] = "&>"; i += (TK[l, i + 2] == ">" ? 3 : 2) }
    else if (c == "&" || c == "|") {
      k = (nx == c || (c == "|" && nx == "&")) ? 2 : 1
      finish(f, (c == "|" && nx != "|") ? "|" : ";", gs)
      i += k
    } else if (c == "<" || c == ">") {
      if (INW[f] && CW[f] ~ /^[0-9]$/) { k = CW[f]; INW[f] = 0; CW[f] = "" } else { end_word(f); k = "" }
      if (nx == "(") { i = capture(l, i + 2, f, 1); CW[f] = "/dev/fd/63" }
      else if (nx == "&") { RD[f] = "&"; i += 2 }
      else if (c == ">") { RD[f] = (nx == ">" || k ~ /^[2-9]$/) ? ">>" : ">"; i += (nx == ">" || nx == "|") ? 2 : 1 }
      else if (nx != "<") { RD[f] = "<"; i++ }
      else if (TK[l, i + 2] == "<") { RD[f] = "<<<"; i += 3 }
      else i = heredoc(l, i + 2, f)
    } else if (c == "(") {
      if (stop != "list" && INW[f] && CW[f] ~ /^[A-Za-z_][A-Za-z0-9_]*[+]?=$/) {
        s = CW[f]; INW[f] = 0; CW[f] = ""
        open(f + 1); i = commands(l, i + 1, f + 1, "list"); end_word(f + 1)
        k = ""; for (c = 1; c <= NW[f + 1]; c++) k = k (c > 1 ? LS : "") WD[f + 1, c]
        if (sub(/[+]=$/, "", s)) k = ((s in VAL) ? VAL[s] LS : "") k; else sub(/=$/, "", s)
        VAL[s] = k
      } else if (nx == ")" && (INW[f] || NW[f] > 0)) {
        end_word(f); s = WD[f, NW[f]]; NW[f] = 0; i += 2
        while (i <= n && TK[l, i] ~ /^[ \t\n]$/) i++
        if (TK[l, i] == "{") {
          FL[s] = l; FI[s] = i + 1
          args = ARGS; ARGS = NONE; dir = DIR; open(f + 1); i = commands(l, i + 1, f + 1, "}"); ARGS = args; DIR = dir
        }
      } else {
        if (INW[f] || NW[f] > 0) add(f, UNK)
        dir = DIR; open(f + 1); i = commands(l, i + 1, f + 1, ")"); DIR = dir
        PH[f] = PH[f] PH[f + 1]
      }
    } else if (c == ")") {
      if (stop == "list") return i + 1
      if (stop == ")") { finish(f, "", gs); return i + 1 }
      drop(f); i++
    } else if (c == "{") {
      if (!INW[f] && nx ~ /^[ \t\n]$/) { open(f + 1); i = commands(l, i + 1, f + 1, "}"); PH[f] = PH[f] PH[f + 1] }
      else { add(f, c); BR[f] = 1; i++ }
    } else if (c == "}") {
      if (!INW[f] && NW[f] == 0) { if (stop == "}") { finish(f, "", gs); return i + 1 } }
      else add(f, c)
      i++
    } else { add(f, c); i++ }
  }
  if (stop != "list") finish(f, "", gs)
  return i
}
function backtick(l, i, f, quoted,    s) {
  s = ""
  for (i++; i <= TN[l] && TK[l, i] != "`"; i++) {
    if (TK[l, i] == "\\" && TK[l, i + 1] ~ /^[`$\\]$/) i++
    s = s TK[l, i]
  }
  s = load(s); capture(s, 1, f, quoted)
  return i + 1
}
# heredoc — its body goes to this command, and the reading of the line skips it.
function heredoc(l, i, f,    delim, body, line, j, strip) {
  if (TK[l, i] ~ /^-/) { strip = 1; if (TK[l, i] == "-") i++; else TK[l, i] = substr(TK[l, i], 2) }
  while (TK[l, i] == " " || TK[l, i] == "\t") i++
  delim = ""
  for (; i <= TN[l] && TK[l, i] !~ /^[ \t\n;&|<>()]$/; i++) if (TK[l, i] !~ /^["'\\]$/) delim = delim TK[l, i]
  j = HE[l] > i ? HE[l] : i
  if (HE[l] <= i) { while (j <= TN[l] && TK[l, j] != "\n") j++; j++ }
  body = ""; line = ""
  for (; j <= TN[l] + 1; j++) {
    if (j <= TN[l] && TK[l, j] != "\n") { line = line TK[l, j]; continue }
    if (strip) sub(/^\t+/, "", line)
    if (line == delim) break
    body = body line "\n"; line = ""
  }
  HE[l] = j + 1; BODY[f] = body
  return i
}
function drop(f) { NW[f] = 0; NR_[f] = 0; INW[f] = 0; CW[f] = ""; RD[f] = ""; BR[f] = 0; BODY[f] = ""; HI[f] = ""; VOID[f] = 0 }

# --- Reading commands ---
# finish F OP GS — the command that ends at OP; GS is what GS was before it.
function finish(f, op, gs,    k, c) {
  end_word(f)
  if (PIPED[f] == "") PH[f] = ""
  # A loop hands on what every command in it printed.
  if (NW[f] > 0 && WD[f, 1] == "do") LOOP[f]++
  else if (NW[f] > 0 && WD[f, 1] == "done" && LOOP[f] > 0) { PH[f] = LH[f]; if (--LOOP[f] == 0) LH[f] = "" }
  if (NW[f] > 0 || NR_[f] > 0) { PV[f] = UNK; run(f, 1) }
  if (op != "" || NW[f] > 0) PIPED[f] = (op == "|") ? "|" : ""
  if (LOOP[f] > 0 && op != "|") LH[f] = LH[f] PH[f]
  k = ""; if (op == "|") { k = BODY[f]; if (k == "" && SAID[f] && PV[f] != UNK) k = PV[f] }
  c = op == "|" && MUTE[f]; SAID[f] = MUTE[f] = 0
  drop(f); GS = gs; BODY[f] = k; VOID[f] = c
}
function code(text, f,    dir) {
  dir = DIR; text = load(text); open(f + 1); PH[f + 1] = ""
  commands(text, 1, f + 1, ""); DIR = dir
}
function copy(f, k, g,    n) { open(g); n = 0; for (; k <= NW[f]; k++) WD[g, ++n] = WD[f, k]; NW[g] = n; BODY[g] = BODY[f]; VOID[g] = VOID[f]; HI[g] = HI[f] }
function join(f, k, sep, last,    s) { if (!last) last = NW[f]; s = WD[f, k]; for (k++; k <= last; k++) s = s sep WD[f, k]; return s }
function starts(t,    v) {
  # The value of an option that starts a program: --pager='cmd', -O'cmd', --action=exec=cmd.
  if (t !~ /[ \t]/ || t !~ /^-/) return ""
  if (match(t, /^--(pre|([a-z-]+-)?(pager|exec|command|cmd|editor|action|program|rsh|shell|hook|run)(-[a-z-]+)?)=/)) v = substr(t, RLENGTH + 1)
  else if (t ~ /^-[ceIOx]/) v = substr(t, 3)
  else return ""
  sub(/^(checkpoint-action=)?(exec|command)=/, "", v); sub(/^!/, "", v)
  return v
}
# skip F K VALUES — past the options at K; VALUES take the next word.
function skip(f, k, values,    t) {
  for (; k <= NW[f]; k++) {
    t = WD[f, k]
    if (t == "--") return k + 1
    if (t !~ /^-./) return k
    if (has(values, t)) k++
  }
  return k
}
# folder F K DIRS VALUES — skip, following the options in DIRS to a folder.
function folder(f, k, dirs, values,    old) { old = OLD; k = options(f, k, dirs, values); OLD = old; return k }
function options(f, k, dirs, values,    t, o) {
  for (; k <= NW[f]; k++) {
    t = WD[f, k]
    if (t == "--") return k + 1
    if (t !~ /^-./) return k
    if (has(dirs, t)) { chdir(WD[f, ++k]); continue }
    if (has(values, t)) { k++; continue }
    o = t ~ /^--/ ? t : substr(t, 1, 2); sub(/=.*/, "", o)
    if (o != t && has(dirs, o)) chdir(substr(t, length(o) + (o ~ /^--/ ? 2 : 1)))
  }
  return k
}
# fill F MARK A LO HI END — puts A[LO..HI] as a group where MARK stands in F's words.
function fill(f, mark, a, lo, hi, end,    k, p, v, hit) {
  if (mark == "") return 0
  v = a[lo] end; hit = 0
  for (k = lo + 1; k <= hi; k++) v = v "\031" a[k] end
  if (hi > lo) v = "\030" v "\032"
  for (k = 1; k <= NW[f]; k++) if ((p = index(WD[f, k], mark)) > 0) { WD[f, k] = substr(WD[f, k], 1, p - 1) v substr(WD[f, k], p + length(mark)); hit = 1 }
  return hit
}
function run(f, k,    n, w, b, t, v, j, m, a, h, g, dir, one) {
  if (f > 40) exit 3
  n = NW[f]
  while (k <= n && has(" if then elif else while until do ! time { coproc ", WD[f, k])) k++
  for (j = k; k <= n && WD[f, k] ~ /^[A-Za-z_][A-Za-z0-9_]*[+]?=/; k++) ;
  if (k > n) { for (; j <= n; j++) assign(WD[f, j]); if (!NR_[f] || !each(f, k)) redirects(f, 1); return }
  for (; j < k; j++) {
    t = WD[f, j]; v = t; sub(/^[^=]*=/, "", v)
    if (t ~ /^(GIT_[A-Z_]*(PAGER|EDITOR|COMMAND|DIFF|ASKPASS)|[A-Z]*(PAGER|EDITOR)|VISUAL|BROWSER|LESSOPEN|PROMPT_COMMAND|SSH_ASKPASS)=/ && v ~ /[ \t]/) code(v, f)
  }
  if (WD[f, k] ~ /^(for|select|set)$/ || (WD[f, k] ~ /^(.*\/)?(rm|unlink)$/ && !index(DIR, "\030"))) { flat(f, k); n = NW[f] }
  if (WD[f, k] !~ /^(for|select|export|local|declare|readonly|typeset)$/ && each(f, k)) return
  WD[f, n + 1] = WD[f, n + 2] = WD[f, n + 3] = ""
  w = WD[f, k]; b = base(w)
  if (b ~ /^g(rm|unlink|shred|find|dd|truncate|cp|mv|tee|xargs|env|timeout|nice|nohup|stdbuf)$/) b = substr(b, 2)
  if (b == "for" || b == "select") {
    # The loop's variable stands for each of its values.
    v = (WD[f, k + 2] == "in" && k + 3 <= n) ? join(f, k + 3, LS) : UNK
    if (index(v, UNK)) v = HI[f] == "" ? UNK : substr(HI[f], 2)
    if (v == UNK) delete VAL[WD[f, k + 1]]; else { if (gsub(LS, "\031", v)) v = "\030" v "\032"; VAL[WD[f, k + 1]] = v }
    return
  }
  if (b == "case" || b == "function") return
  if (b in FL && w == b && FD < 4) {
    FD++; h = ARGS; ARGS = (k < n) ? join(f, k + 1, LS) : ""; open(f + 1); commands(FL[b], FI[b], f + 1, "}"); ARGS = h; FD--
    return
  }

  # Programs that start the rest of their words as a command.
  dir = DIR
  if (has(" npm pnpm yarn bun uv poetry pipenv bundle ", b)) {
    j = folder(f, k + 1, " -C --cwd --directory --dir --prefix ", " --filter -F --project -w --workspace --color --config-file ")
    if (has(b == "uv" || b == "poetry" || b == "pipenv" ? " run " : b == "bundle" ? " exec " : " exec dlx x ", WD[f, j])) { k = j; b = "npx" } else DIR = dir
  }
  if (b in WRAP) {
    j = folder(f, k + 1, b == "env" ? " -C --chdir " : b == "sudo" ? " -D --chdir " : b == "npx" ? " -C --cwd --directory --dir --prefix " : " ", WRAP[b])
    if (b == "env") for (m = k + 1; m < j; m++) if (WD[f, m] ~ /^(-S|--split-string)/) { t = WD[f, m]; sub(/^(-S|--split-string=?)/, "", t); code(t " " join(f, m + 1, " "), f); DIR = dir; return }
    if (b == "npx" && WD[f, j - 1] ~ /^(-c|--call)$/) { code(WD[f, j], f); DIR = dir; return }
    if (b == "env") while (j <= n && WD[f, j] ~ /^[A-Za-z_][A-Za-z0-9_]*=/) j++
    if (b == "timeout" || b == "flock" || b == "chroot") j++
    if (has(" flock su runuser script sg ", b)) for (m = k + 1; m < n; m++) if (WD[f, m] ~ /^-[a-z]*c$|^--command$/) { code(WD[f, m + 1], f); return }
    if (j <= n) { copy(f, j, f + 1); PH[f + 1] = PH[f]; PIPED[f + 1] = PIPED[f]; run(f + 1, 1); PV[f] = PV[f + 1]; PH[f] = PH[f + 1] }
    DIR = dir; redirects(f, 0); return
  }
  if (b == "xargs" || b == "parallel") {
    v = ""; one = 0
    for (j = k + 1; j <= n; j++) {
      t = WD[f, j]
      if (t ~ /^(-[nL]1|--max-(args|lines)=1)$/ || (t ~ /^(-[nL]|--max-(args|lines))$/ && WD[f, j + 1] == "1")) one = 1
      if (t ~ /^-I./) v = substr(t, 3); else if (t == "-I") v = WD[f, ++j]
      else if (t ~ /^(-i|--replace)$/) v = "{}"; else if (t ~ /^--replace=/) v = substr(t, 11)
      else if (has(" -n -P -L -s -d -E -a -j --max-args --max-procs --delimiter --arg-file --jobs ", t)) j++
      else if (t !~ /^-/) break
    }
    if (b == "parallel" && v == "") v = "{}"
    m = split(PH[f], a, /\035/); GS = 1
    if (m < 2) { a[2] = "%"; m = 2 }
    copy(f, j, f + 1)
    if (one && v == "") { WD[f + 1, ++NW[f + 1]] = "{}"; v = "{}" }
    if (!fill(f + 1, v, a, 2, m, "")) for (g = 2; g <= m; g++) WD[f + 1, ++NW[f + 1]] = a[g]
    run(f + 1, 1)
    return
  }
  if (b ~ /^(ba|z|da|k|mk)?sh$/) {
    for (j = k + 1; j <= n && WD[f, j] ~ /^[-+]/; j++) {
      if (WD[f, j] ~ /^-[A-Za-z]*c[A-Za-z]*$/) {
        while (WD[f, j + 1] ~ /^[-+]/) j++
        h = ARGS; ARGS = (j + 3 <= n) ? join(f, j + 3, LS) : (j + 2 <= n ? "" : NONE)
        code(WD[f, j + 1], f); ARGS = h; return
      }
      if (WD[f, j] ~ /^[-+][A-Za-z]*[oO]$/) j++
    }
    if (BODY[f] != "" && (j > n || WD[f, j] ~ /^(-|\/dev\/stdin)$/)) code(BODY[f], f)
    return
  }
  if (b == "eval") { open(f + 1); commands(load(join(f, k + 1, " ")), 1, f + 1, ""); return }
  if (b == "trap") { j = skip(f, k + 1, ""); if (j < n) code(WD[f, j], f); return }
  if (b == "watch") { j = skip(f, k + 1, " -n --interval "); if (j <= n) code(join(f, j, " "), f); return }
  if (b == "ssh") {
    j = skip(f, k + 1, " -b -c -D -E -e -F -I -i -J -L -l -m -O -o -p -Q -R -S -W -w ")
    dir = DIR; DIR = ""; if (j < n) code(join(f, j + 1, " "), f); DIR = dir
    return
  }

  # What changes the reading of later commands.
  if (b == "cd" || b == "pushd") { if (b == "pushd") STACK = DIR LS STACK; j = k + 1; while (j <= n && WD[f, j] ~ /^-([PLe@]+|-)$/) j++; chdir(j <= n ? WD[f, j] : "~"); return }
  if (b == "popd") { j = index(STACK, LS); OLD = DIR; DIR = j ? substr(STACK, 1, j - 1) : ""; STACK = substr(STACK, j + 1); return }
  if (has(" export local declare readonly typeset ", b)) { for (j = k + 1; j <= n; j++) if (WD[f, j] ~ /^[A-Za-z_][A-Za-z0-9_]*[+]?=/) assign(WD[f, j]); return }
  if (has(" mapfile readarray ", b) && HI[f] != "") { VAL[WD[f, n]] = substr(HI[f], 2); return }
  if (has(" read unset mapfile readarray getopts ", b)) { for (j = k + 1; j <= n; j++) delete VAL[WD[f, j]]; return }
  if (b == "set") { if (k < n && WD[f, k + 1] == "--") ARGS = (k + 2 <= n) ? join(f, k + 2, LS) : ""; return }
  if (b == "shift") { if (ARGS != NONE && !sub("^[^" LS "]*" LS, "", ARGS)) ARGS = ""; return }

  # What it hands to $( ) or to the next program in a pipe.
  prints(f, k, b)

  if (has(" rm unlink shred srm rimraf ", b)) {
    v = b == "rm" || b == "unlink" ? "" : "--by=" b
    for (j = k + 1; j <= n; j++) { t = WD[f, j]; SEEN = 0; v = v (v == "" ? "" : SEP) (t ~ /^--r/ && b == "rm" ? "--recursive" : t ~ /^-/ ? t : norm(t)); if (SEEN) v = v SEP "--listed" }
    m = split(HI[f], a, /\035/)
    for (g = 2; g <= m; g++) v = v SEP a[g] (index(a[g], LISTED) ? SEP "--listed" : "")
    if (EVERY) v = v SEP "--all"
    emit("rm", v)
  } else if (b == "git") git(f, k + 1)
  else if (b == "find" || b == "fd" || b == "fdfind") find(f, k + 1, b)
  else if (b == "rsync") {
    v = ""; m = 0; g = 0; h = ""
    for (j = k + 1; j <= n; j++) {
      t = WD[f, j]
      if (t ~ /^--del/) m = 1; else if (t ~ /^--remove-s/) g = 1
      else if (t == "--dry-run" || t ~ /^-[A-Za-z]*n[A-Za-z]*$/) return
      else if (has(" --exclude --include --exclude-from --include-from --files-from --filter --rsh --log-file --backup-dir --suffix --chmod --chown --port --timeout --bwlimit --max-delete --partial-dir --temp-dir --compare-dest --copy-dest --link-dest --rsync-path --password-file --out-format -e -f -T -B -M ", t)) j++
      else if (t !~ /^-/) { if (g && v != "") h = h SEP remote(v); v = t }
    }
    if (m && v != "") h = h SEP remote(v)
    if (h != "") emit("rm", "--by=rsync" h)
  } else if (b == "tar" || b == "bsdtar") {
    for (j = k + 1; j <= n; j++) if ((v = starts(WD[f, j])) != "") code(v, f)
    if (join(f, k, LS) ~ /--remove-f/) { v = "--by=tar"; for (j = k + 1; j <= n; j++) if (WD[f, j] !~ /^-/) v = v SEP norm(WD[f, j]); emit("rm", v) }
  } else if (b == "truncate") {
    m = 0; v = ""
    for (j = k + 1; j <= n; j++) {
      t = WD[f, j]
      if (t ~ /^(-s|--size)$/) { if (WD[f, ++j] ~ /^0+[A-Za-z]*$/) m = 1 }
      else if (t ~ /^(-s|--size=)0+[A-Za-z]*$/) m = 1
      else if (t !~ /^-/) v = v SEP norm(t)
    }
    if (m && v != "") emit("empty", substr(v, 2))
  } else if (has(" cp mv tee install dd ", b)) {
    v = ""; m = 0
    for (j = k + 1; j <= n; j++) {
      t = WD[f, j]
      if (b == "dd") { if (t ~ /^if=\/dev\/(zero|null|u?random)$|^count=0$/) m = 1; if (t !~ /^of=/) continue; t = substr(t, 4) }
      else if (t ~ /^-/) continue
      else if (t == "/dev/null") { m = 1; continue }
      if (device(t) && (b != "cp" || v != "" || m)) emit("disk", t)
      v = b == "tee" && v != "" ? v SEP norm(t) : b == "tee" ? norm(t) : t
    }
    if (b == "tee") m = VOID[f] && SEP join(f, k, SEP) SEP !~ SEP "(-[a-z]*a[a-z]*|--append)" SEP
    if (m && v != "" && has(" cp install dd tee ", b)) emit("empty", b == "tee" ? v : norm(v))
  } else if (b == "wipefs") emit("wipefs", join(f, k + 1, SEP))
  else if (b ~ /^mkfs/ || b == "blkdiscard") { for (j = k + 1; j <= n; j++) if (device(WD[f, j])) emit("disk", WD[f, j]) }
  else if (b == "diskutil") { if (WD[f, k + 1] ~ /^([Ee]rase|zeroDisk|secureErase)/) emit("disk", "") }
  else if (b ~ /^(python[0-9.]*|pypy3?|node|nodejs|bun|deno|perl|ruby|php)$/) script(f, k + 1, b)
  else if (b ~ /^(kubectl|docker|podman|terraform|pulumi|aws|gcloud|az|doctl|fly|flyctl|heroku|helm|gh|prisma|alembic|supabase|rails|rake|dropdb|redis-cli)$/) {
    # The checks look for the program with its subcommand right behind it.
    j = skip(f, k + 1, " -c -v --url -n --namespace --context --cluster --kubeconfig --kube-context --user --token -s --server -H --host --config -l --log-level -R --repo --schema --profile --region --as --as-group --certificate-authority --client-certificate --client-key --request-timeout --cache-dir --tlscacert --tlscert --tlskey --kube-apiserver --kube-token --kube-ca-file ")
    if (b == "docker" || b == "podman") {
      if (WD[f, j] == "container") j++
      if (WD[f, j] == "rm") for (m = j + 1; m <= n && WD[f, m] ~ /^-/; m++) if (WD[f, m] ~ /^(-[a-z]*f[a-z]*|--force)$/) WD[f, j] = "rm -f"
      b = "docker"
    }
    v = b " " join(f, j, " "); if (w != b || !index(ALL, v)) emit("text", v)
  } else for (j = k + 1; j <= n; j++) {
    t = WD[f, j]
    if (has(" grep egrep fgrep rg ag ack ", b) && t !~ /^--p(re|ager)=/) continue
    if ((v = starts(t)) != "") code(v, f)
  }
  MUTE[f] = b == ":" || b == "true" || (b == "cat" && n == k && VOID[f]) || (b == "cat" && n == k + 1 && WD[f, n] == "/dev/null") || ((b == "echo" || b == "printf") && n > k && join(f, k + 1, "") ~ /^(-n|%s(\\n)?)?$/)
  SAID[f] = b == "echo" || b == "printf"
  redirects(f, MUTE[f])
}
# remote PATH — rsync's PATH, which may be on another machine (host:path).
function remote(t,    h) { h = t; gsub(/[$][{][^}]*[}]/, "x", h); return h ~ /^[^\/~]+:/ ? "/" t : norm(t) }
# redirects F EMPTY — where > leads; EMPTY when the command prints nothing.
function redirects(f, empty,    j) {
  for (j = 1; j <= NR_[f]; j++) {
    if (device(TO[f, j])) emit("disk", TO[f, j])
    else if (empty) emit("empty", norm(TO[f, j]))
  }
}
function assign(t,    name) {
  match(t, /^[A-Za-z_][A-Za-z0-9_]*/); name = substr(t, 1, RLENGTH)
  if (substr(t, RLENGTH + 1, 1) == "+") { VAL[name] = ((name in VAL) ? VAL[name] : "") substr(t, RLENGTH + 3); return }
  t = substr(t, RLENGTH + 2)
  if (index(t, UNK)) delete VAL[name]; else VAL[name] = t
}
function chdir(t,    dir) {
  dir = DIR; gsub(LISTED, "", t)
  if (t == "-") DIR = OLD == "" ? "$OLDPWD" : OLD
  else if (index(t, UNK)) DIR = ""
  else if (t ~ /^~(\/|$)/) DIR = fold(HOME substr(t, 2))
  else if (t ~ /^\//) DIR = fold(t)
  else if (t ~ /^[~$]/) DIR = t
  else if (DIR ~ /^[$]/) DIR = DIR "/" t
  else if (DIR != "") DIR = fold(DIR "/" t)
  OLD = dir
}
function prints(f, k, b,    j, m, t, v, n, in_) {
  n = NW[f]; v = ""
  # The paths echo, ls -d and a find without a test print are the paths themselves.
  in_ = b == "echo" || b == "printf" || (b == "ls" && join(f, k, " ") ~ / -[A-Za-z]*d/) || (b == "find" && !tests(f, k + 1)) ? "" : LISTED
  if (b == "pwd") { PV[f] = DIR == "" ? UNK : DIR; return }
  if (b == "echo") { j = k + 1; while (j <= n && WD[f, j] ~ /^-[neE]+$/) j++; PV[f] = j <= n ? join(f, j, " ") : "" }
  else if (b == "printf") { if (n == k + 1) PV[f] = WD[f, n]; else if (n == k + 2 && WD[f, k + 1] ~ /^%s(\\n)?$/) PV[f] = WD[f, n] }
  else if (b == "git" && WD[f, k + 1] == "rev-parse" && WD[f, k + 2] == "--show-toplevel") { if (REPO != "" && under(DIR, REPO)) PV[f] = REPO }
  else if (has(" dirname basename realpath readlink ", b)) {
    j = skip(f, k + 1, ""); t = WD[f, j]
    if (j <= n && t !~ /[$]/ && !index(t, UNK)) {
      if (b == "basename") PV[f] = base(t)
      else if (b == "dirname") { sub(/\/+$/, "", t); if (t !~ /\//) t = "."; else sub(/\/+[^\/]*$/, "", t); PV[f] = t == "" ? "/" : t }
      else PV[f] = t ~ /^\// ? fold(t) : t ~ /^~/ ? t : DIR == "" ? UNK : fold(DIR "/" t)
    }
  }
  if (index(PV[f], UNK)) PV[f] = UNK
  if (b == "rm" || b == "sed") return
  # The first word after grep's options is what it looks for, not a file.
  if (b ~ /^([ef]?grep|rg|ag|ack)$/) {
    m = 0
    for (j = k + 1; j <= n; j++) {
      t = WD[f, j]
      if (t == "--" && !m) { m = 1; j++; continue }
      if (t ~ /^(-[abchilnoqrsuvwxyzEFGHILPRSUVZ0-9]*[ef]|--regexp|--file)$/) { m = 1; j++ }
      else if (t ~ /^(-[abchilnoqrsuvwxyzEFGHILPRSUVZ0-9]*[ef]|--(regexp|file)=)/ || t == "--files") m = 1
      else if (has(" -A -B -C -m -d -D -g -t -T --after-context --before-context --context --max-count --include --exclude --exclude-dir --exclude-from --glob --iglob --type --type-not --max-depth --maxdepth --sort --color -j --threads --ignore-file --max-filesize -M --max-columns --replace --encoding ", t)) j++
      else if (t !~ /^-/) { if (m) v = v LS norm(t) in_; m = 1 }
    }
    k = n
  }
  if (b == "fd" || b == "fdfind") {
    m = 0
    for (j = k + 1; j <= n; j++) {
      t = WD[f, j]
      if (t ~ /^--(search-path|base-directory)$/) v = v LS norm(WD[f, ++j]) in_
      else if (t ~ /^--(search-path|base-directory)=/) { sub(/^[^=]*=/, "", t); v = v LS norm(t) in_ }
      else if (has(FDV, t)) j++
      else if (t !~ /^-/ && m++) v = v LS norm(t) in_
    }
    k = n
  }
  for (j = k + 1; j <= n; j++) {
    t = WD[f, j]
    if (b == "find" && t ~ /^-([HLP]|O.*)$/) continue
    if (b == "find" && t ~ /^[-(!]/) break
    if (t !~ /^-/) { v = v LS norm(t) in_ }
  }
  PH[f] = PH[f] v HI[f]
}
# tests F K — whether the find in F picks what it deletes or prints. Its depth,
# and files or folders, pick too little to count.
function tests(f, k,    t) {
  for (; k <= NW[f]; k++) {
    t = WD[f, k]
    if (t ~ /^-(delete|print0?|(exec|ok)(dir)?)$/) return 0
    if (t ~ /^-(mindepth|maxdepth)$/) k++
    else if (t == "-type") { if (WD[f, ++k] !~ /^[fd](,[fd])?$/) return 1 }
    else if (t ~ /^[(!]/ || (t ~ /^-/ && t !~ /^-([HLP]|O.*|d|x|depth|xdev|mount|follow|noleaf)$/)) return 1
  }
  return 0
}
# find F K TOOL — find's -delete and -exec, fd's -x and -X.
function find(f, k, b,    n, j, t, p, np, a, x, seen, stop, all) {
  n = NW[f]; np = 0; stop = 0; seen = 0; all = b == "find" && !tests(f, k)
  if (b == "find") {
    while (WD[f, k] ~ /^-([HLP]|O.*)$/) k++
    if (WD[f, k] == "-D") k += 2
  }
  for (j = k; j <= n; j++) {
    t = WD[f, j]
    if (t == "-delete" && b == "find") {
      p = "--by=find"; if (!np) p = p SEP norm(".")
      for (x = 1; x <= np; x++) p = p SEP norm(a[x])
      emit("rm", p (all ? SEP "--all" : "")); stop = 1
    } else if (b == "find" ? t ~ /^-(exec|ok)(dir)?$/ : t ~ /^(-[xX]|--exec(-batch)?)$/) {
      stop = 1; if (!np) a[np = 1] = "."
      GS = 1
      copy(f, j + 1, f + 1)
      for (t = 1; t <= NW[f + 1]; t++) if (WD[f + 1, t] == ";" || (WD[f + 1, t] == "+" && t > 1 && WD[f + 1, t - 1] ~ /[{][}]/)) { NW[f + 1] = t - 1; break }
      if (!fill(f + 1, "{}", a, 1, np, "/{}") && b != "find") for (x = 1; x <= np; x++) WD[f + 1, ++NW[f + 1]] = a[x] "/{}"
      if (NW[f + 1] > 0) { x = EVERY; EVERY = all; run(f + 1, 1); EVERY = x }
      while (j < n && WD[f, j] != ";" && WD[f, j] != "+") j++
    } else if (b == "find" && t ~ /^[-(!]/) stop = 1
    else if (t ~ /^--(search-path|base-directory)$/) a[++np] = WD[f, ++j]
    else if (b != "find" && has(FDV, t)) j++
    else if (!stop && t !~ /^-/) { if (b == "find" || seen++) a[++np] = t }
    else if (t ~ /^--(search-path|base-directory)=/) { sub(/^[^=]*=/, "", t); a[++np] = t }
  }
}
# git F K — the words after git. Aliases given with -c are put in.
function git(f, k,    n, t, j, sub_, opts, v, name, force, al, pushes) {
  n = NW[f]; opts = ""; force = 0; pushes = ""
  for (; k <= n && WD[f, k] ~ /^-/; k++) {
    t = WD[f, k]
    if (t == "-c" || t ~ /^-c./) {
      v = t == "-c" ? WD[f, ++k] : substr(t, 3); name = tolower(v); sub(/=.*/, "", name); sub(/^[^=]*=?/, "", v)
      if (name ~ /^alias\./) al[substr(name, 7)] = v
      else if (name ~ /^remote\..*\.push$/) pushes = pushes SEP v
      else if (name == "clean.requireforce") { if (tolower(v) ~ /^(false|no|off|0)$/) force = 1 }
      else if (name ~ /(pager|editor|command|cmd|external|fsmonitor|askpass|textconv)$/ && v ~ /[ \t]/) code(v, f)
    } else if (has(" -C --git-dir --work-tree --exec-path --namespace --config-env ", t)) { opts = opts t SEP WD[f, k + 1] SEP; k++ }
    else opts = opts t SEP
  }
  if (k > n) return
  sub_ = WD[f, k]; k++
  if (tolower(sub_) in al) {
    v = al[tolower(sub_)]
    if (v ~ /^!/) { code(substr(v, 2) " " join(f, k, " "), f); return }
    j = opts; gsub(SEP, " ", j); if (GD++ < 4) code("git " j v " " join(f, k, " "), f); GD--
    return
  }
  v = join(f, k, SEP)
  if (sub_ == "grep") {
    for (j = k; j <= n; j++) {
      t = WD[f, j]
      if (t ~ /^--op?[a-z-]*=/) { sub(/^[^=]*=/, "", t); code(t, f) }
      else if (t ~ /^-[A-Za-z]*O./) { sub(/^-[A-Za-z]*O/, "", t); code(t, f) }
      else if (t == "--" || t !~ /^-/) break
    }
  } else if (sub_ == "rebase" || sub_ == "difftool") {
    for (j = k; j <= n; j++) if (has(" -x --exec --extcmd ", WD[f, j])) code(WD[f, ++j], f); else if (WD[f, j] ~ /^(-x|--exec=|--extcmd=)./) { t = WD[f, j]; sub(/^(-x|[^=]*=)/, "", t); code(t, f) }
  } else if ((sub_ == "submodule" && WD[f, k] == "foreach") || (sub_ == "bisect" && WD[f, k] == "run")) { j = skip(f, k + 1, ""); if (j <= n) code(join(f, j, " "), f) }
  if (sub_ == "send-pack") sub_ = "push"
  else if (sub_ == "read-tree" && v ~ /--reset/ && SEP v SEP ~ SEP "-u" SEP) { sub_ = "reset"; v = "--hard" }
  else if (sub_ == "checkout-index" && SEP v SEP ~ SEP "(-[a-z]*f[a-z]*|--force)" SEP) { sub_ = "checkout"; v = "-f" }
  else if (sub_ == "update-ref" && SEP v ~ SEP "-d" SEP "refs/stash") { sub_ = "stash"; v = "drop" }
  if (sub_ == "push") { v = SEP v; gsub(SEP "--forc", SEP "--force", v); gsub("--forcee", "--force", v); gsub(SEP "--mir[a-z]*", SEP "--mirror", v); gsub(SEP "--del[a-z]*", SEP "--delete", v); v = substr(v, 2); if (pushes != "") v = v (SEP v ~ SEP "[^-]" ? "" : SEP "origin") pushes }
  else if (sub_ == "checkout" && SEP v SEP !~ SEP "(--|-[bBt]|--orphan|--track)" SEP) {
    # git checkout COMMIT PATH... is git checkout COMMIT -- PATH...
    for (j = k; j <= n && WD[f, j] ~ /^-/; j++) ;
    if (j < n) v = join(f, k, SEP, j) SEP "--" SEP join(f, j + 1, SEP)
  }
  else if (sub_ == "reset") { v = SEP v; gsub(SEP "--ha[a-z]*", SEP "--hard", v); v = substr(v, 2) }
  else if (sub_ == "clean") {
    v = SEP v; gsub(SEP "--f[a-z]*", SEP "--force", v); v = substr(v, 2)
    if (force || SEP v ~ SEP "(-[a-z]*i|--int)") v = "-f" SEP v
  } else if (!has(" checkout switch restore stash worktree filter-branch filter-repo reflog gc ", sub_)) return
  emit("git", opts sub_ SEP v)
}
# script F K TOOL — inline Python, Node and the like: a delete call next to a
# path outside the folder, in the code or in its arguments.
function script(f, k, b,    n, t, body, j, v, q, home) {
  n = NW[f]; body = ""; v = ""
  if (b == "deno" && WD[f, k] == "eval") { body = WD[f, k + 1]; k += 2 }
  for (j = k; j <= n; j++) {
    t = WD[f, j]
    if (body == "" && t ~ /^-[ce].*[ ("']/) body = substr(t, 3)
    else if (body == "" && t ~ /^(-[A-Za-z]*[ceEpr]|--eval|--print)$/) body = WD[f, ++j]
    else if (body == "" && t ~ /^--(eval|print)=/) { body = t; sub(/^[^=]*=/, "", body) }
    else if (t !~ /^[-$]/) v = v SEP norm(t)
  }
  if (body == "") { body = BODY[f]; if (LS join(f, k, LS) LS !~ LS "-" LS) v = "" }
  gsub(/["'](unlink|unlinkSync|rmtree|rmSync|rimraf)["']/, "", body)
  if (body !~ /(^|[^A-Za-z0-9_])(unlink|unlinkSync|rmSync|rmdirSync|rmtree|remove_tree|removedirs|rm_rf?|rm_f|rimraf)([^A-Za-z0-9_]|$)|os\.remove|fs\.(promises\.)?rm[^A-Za-z]|File\.delete|FileUtils\.(rm|remove)|Deno\.remove|["']rm["'][ \t]*,/ && body !~ /fs\/promises.*[^A-Za-z]rm\(|Bun\.file\(.*\)\.delete\(|import .*(remove|unlink).*[^A-Za-z.]remove\(/) return
  home = body ~ /homedir\(|expanduser|Path\.home\(|(HOME|USERPROFILE)/
  while (match(body, /["'`]/)) {
    q = substr(body, RSTART, 1); body = substr(body, RSTART + 1)
    j = index(body, q); if (!j) break
    t = substr(body, 1, j - 1); body = substr(body, j + 1)
    if (t ~ /[\n*()]/) continue
    if (t ~ /^\/(home|Users|root|etc|usr|var|opt|srv|mnt|media|data|private|Library|Applications|Volumes)\// || under(t, HOME) || t ~ /^~\/|^(.*\/)?\.\.\//) { v = v SEP norm(t); if (t ~ /^~/) home = 0 }
  }
  if (home) v = v SEP "~/%"
  if (v != "") emit("rm", "--by=" b v)
}
BEGIN {
  FDV = " -e -E -t -d -S -c -j --extension --exclude --type --max-depth --min-depth --exact-depth --size --color --threads --changed-within --changed-before --owner --ignore-file "
  SEP = "\037"; LS = "\035"; UNK = "\034"; LISTED = "\036"; NONE = "\033"; HEX = "0123456789abcdef"
  CWD = ENVIRON["CAREFUL_CWD"]; HOME = ENVIRON["HOME"]; REPO = ENVIRON["CAREFUL_REPO"]
  sub(/\/+$/, "", HOME); DIR = CWD; OLD = ""; ARGS = NONE; LV = FD = GD = RUNS = STEPS = GS = SEEN = EVERY = 0; STACK = ""
  WRAP["sudo"] = WRAP["doas"] = " --chdir -u -g -h -p -C -r -t -T -U -D -R --user --group "
  WRAP["env"] = " -u -C --unset --chdir "; WRAP["exec"] = " -a "; WRAP["nice"] = " -n --adjustment "; WRAP["ionice"] = " -c -n -p "
  WRAP["timeout"] = " -s -k --signal --kill-after "; WRAP["stdbuf"] = " -i -o -e "; WRAP["time"] = " -o -f "; WRAP["strace"] = " -o -e -p -s "
  WRAP["flock"] = " -w -E --timeout "; WRAP["su"] = WRAP["runuser"] = " -s -g -G -u "; WRAP["script"] = WRAP["sg"] = WRAP["chroot"] = ""
  WRAP["npx"] = WRAP["bunx"] = " -p --package --with --with-editable --with-requirements --from --index --index-url --default-index --extra-index-url --cache-dir --python --extra --group --env-file --directory --project --prefix -w --workspace --filter -F -C "
  WRAP["command"] = WRAP["builtin"] = WRAP["nohup"] = WRAP["setsid"] = WRAP["busybox"] = WRAP["toybox"] = WRAP["chronic"] = WRAP["caffeinate"] = WRAP["unbuffer"] = ""
}
{
  ALL = NR == 1 ? $0 : ALL "\n" $0
  gsub(/[0-9]*>&|<&|&>/, ">"); gsub(/[|][|]/, "\n\005\n"); gsub(/&&/, "\n\004\n"); gsub(/[|]/, "\n\006\n"); gsub(/[;&]/, "\n\005\n")
  gsub(/[(]/, "\n\001\n"); gsub(/[)]/, "\n\002\n"); gsub(/`/, "\n\003\n"); print; print "\005"
}
END {
  gsub(/[\030-\037]/, "", ALL)
  print "\007"; fflush()
  open(1); commands(load(ALL), 1, 1, "")
}
