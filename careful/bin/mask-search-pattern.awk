# mask-search-pattern.awk — read by careful/bin/check-careful.sh (#5700).
# Prints the command with the quoted pattern of each grep, egrep, fgrep, rg or
# git grep replaced by '', so text that is only searched for is not read as a
# command: grep 'rm -rf ~' notes.md. Everything else stays for the checks.
#
# This lets text past the checks, so it works from a list of what it knows. One
# thing outside the list, or no pattern to replace, exits 3 and prints nothing,
# and check-careful.sh checks the command as it was written:
#   - The command is plain words, '...' and "..." joined by ; && || | and
#     newlines. No backslash, backtick, $( ), <( ), ( ), heredoc, comment,
#     background &, control or non-ASCII character. A variable is $NAME or
#     ${NAME}, and no variable may come before the pattern of its search.
#   - Every program on the line is one listed below, unquoted. Text a search
#     prints can be run later by a shell, xargs, awk, eval, a function or a
#     DEBUG trap, and none of those is listed. So find -exec grep, xargs grep,
#     sudo grep, bash -c "grep ..." and any second command that is not a plain
#     read keep today's answer.
#   - Output goes nowhere but the screen or the next listed program: the only
#     redirects are 2>&1, 1>&2 and to /dev/null, and git gets no --output.
#   - Every option of a search is one listed below, so the word that is the
#     pattern is known. An option whose value may be run (rg --pre, git grep
#     -O, ag --pager) is not listed.
#   - No word can turn into an option when the shell expands it: a file can be
#     named --pre=sh, and * passes it on. So before a --, no word of a search
#     starts with an unquoted * ? [ { ^ or a variable, or holds an unquoted
#     variable, and a one-letter option and any option's value stay one word.
#     ./* and -- * are fine. This goes for grep too: some systems have ugrep
#     under that name, whose --filter runs a command. Another git command has
#     nothing to expand.
# The pattern must be one quoted string with no $ in "...": the first argument
# that is not an option or its value, or the value of -e or --regexp.
function bad() { exit 3 }
function listed(w, list) { return index(list, " " w " ") > 0 }
# end_word — keep the word that is being read, if any: its text without quotes,
# whether it holds a variable (var), whether it is one quoted string and nothing
# else (quoted), where a quoted string that ends it starts (tail), whether it
# has no quote or variable at all (bare), and whether the shell can make several
# words of it (many) or an option (risky).
function end_word() {
  if (!inword) return
  nw++; text[nw] = word; dyn[nw] = var; from[nw] = start; to[nw] = i - 1
  quoted[nw] = (pieces == 1 && !plain && !var)
  tail[nw] = (pieces == 1 && lastq && !var) ? qstart : 0
  bare[nw] = (pieces == 0 && !var)
  many[nw] = (glob || open)
  risky[nw] = (lead || open || (var && word ~ /^[$]/))
  inword = 0
}
function start_word() {
  if (inword) return
  inword = 1; word = ""; var = 0; open = 0; glob = 0; lead = 0; start = i; pieces = 0; plain = 0; lastq = 0; qstart = 0
}
# add TEXT — unquoted text; add_quoted — the quoted string that starts at I.
function add(t) {
  start_word()
  if (index("*?[{", substr(t, 1, 1))) glob = 1
  if (word == "" && (glob || t == "^")) lead = 1
  word = word t; plain = 1; lastq = 0; i += length(t)
}
function add_quoted(    q, len, body, k) {
  start_word()
  q = substr(s, i, 1)
  len = index(substr(s, i + 1), q)
  if (!len) bad()
  body = substr(s, i + 1, len - 1)
  if (index(body, "\n")) bad()
  if (q == "\"") {
    if (body ~ /[\\`]/) bad()
    for (k = 1; k <= length(body); k++) if (substr(body, k, 1) == "$") { k += variable(substr(body, k)) - 1; var = 1 }
  }
  pieces++; lastq = 1; qstart = i; word = word body; i += len + 1
}
# variable TEXT — length of the $NAME or ${NAME} TEXT starts with.
function variable(rest) {
  if (match(rest, /^\$[A-Za-z_][A-Za-z0-9_]*/)) return RLENGTH
  if (match(rest, /^\$[{][A-Za-z_][A-Za-z0-9_]*[}]/)) return RLENGTH
  bad()
}
# redirect — the > at I: to /dev/null, or of one output into the other.
function redirect(    rest) {
  if (inword && !pieces && !var && (word == "1" || word == "2")) inword = 0
  end_word()
  rest = substr(s, i)
  if (!match(rest, /^(&?>|>>)[ \t]*\/dev\/null/) && !match(rest, /^>&[12]/)) bad()
  i += RLENGTH
  if (i <= n && substr(s, i, 1) !~ /[ \t\n;&|]/) bad()
}
function hide(w, at) { nh++; hfrom[nh] = at; hto[nh] = to[w] }
# end_command OP — check the program that ends at OP, and find its pattern.
function end_command(op,    p, w) {
  end_word()
  if (nw == 0) {
    if (op == "\n" || (op == "" && !joined)) return
    bad()
  }
  joined = (op == "|" || op == "&&" || op == "||")
  if (!bare[1]) bad()
  p = text[1]
  if (listed(p, " grep egrep fgrep ")) search(2, "abchHiIlLnoqrRsTuUvVwxyzZEFGP", "ABCm", "")
  else if (p == "rg") search(2, "acFhHiIlLnNopPqsSuUvwxz0", "ABCmdMj", "gtT")
  else if (p == "git") git_command()
  else if (listed(p, " sort uniq ")) {
    for (w = 2; w <= nw; w++) if (!bare[w] || text[w] !~ /^-[bcdfghinrRuVz0-9]+$/) bad()
  }
  else if (!listed(p, " cat cd cut echo head ls nl ps pwd tail tr true wc ")) bad()
  nw = 0
}
function git_command(    w) {
  w = 2
  while (w <= nw) {
    if (text[w] == "--no-pager" && bare[w]) w++
    else if (text[w] == "-C" && bare[w] && w < nw && !many[w + 1]) w += 2
    else break
  }
  if (w > nw || !bare[w]) bad()
  if (text[w] == "grep") search(w + 1, "acEFGhHiIlLnoPqrvwWpz", "ABCm", "")
  else {
    if (!listed(text[w], " blame diff log ls-files rev-parse show status ")) bad()
    for (w++; w <= nw; w++) if (dyn[w] || many[w] || risky[w] || text[w] ~ /^--ou?(=|$)|^--out/) bad()
  }
}
# search W FLAGS NUMBERS VALUES — the arguments of a search from word W on.
# FLAGS are its one-letter options without a value, NUMBERS those with a
# number, VALUES those with any other value.
function search(w, flags, numbers, values,    first, ended, given, n, k, c, t, rest, name) {
  first = 0; ended = 0; given = 0; n = 0
  for (; w <= nw; w++) {
    t = text[w]
    if (ended || t !~ /^-./) {
      if (dyn[w] && !first && !given) bad()
      if (risky[w] && !ended) bad()
      if (!first) first = w
      continue
    }
    if (dyn[w]) bad()
    if (t == "--") { ended = 1; continue }
    if (t ~ /^-[0-9]+$/) continue
    if (t ~ /^--/) {
      if (t ~ /^--regexp=/) {
        given = 1
        if (tail[w] == from[w] + 9) { n++; pw[n] = w; pat[n] = tail[w] }
      } else if (t == "--regexp") {
        given = 1; w++
        if (w > nw || many[w]) bad()
        if (quoted[w]) { n++; pw[n] = w; pat[n] = from[w] }
      } else if (index(t, "=") > 0) {
        name = substr(t, 1, index(t, "=") - 1)
        if (name != "--color" && name != "--colour" && !listed(name, value_options)) bad()
      } else if (listed(t, value_options)) {
        w++
        if (w > nw || dyn[w] || many[w]) bad()
      } else if (!listed(t, flag_options)) bad()
      continue
    }
    if (many[w]) bad()
    for (k = 2; k <= length(t); k++) {
      c = substr(t, k, 1); rest = substr(t, k + 1)
      if (index(flags, c)) continue
      if (c == "e") {
        given = 1
        if (rest == "") {
          w++
          if (w > nw || many[w]) bad()
          if (quoted[w]) { n++; pw[n] = w; pat[n] = from[w] }
        } else if (tail[w] == from[w] + k) { n++; pw[n] = w; pat[n] = tail[w] }
        break
      }
      if (index(numbers, c)) {
        if (rest == "") { w++; if (w > nw) bad(); rest = text[w] }
        if (rest !~ /^[0-9]+$/) bad()
        break
      }
      if (index(values, c)) {
        if (rest == "") { w++; if (w > nw || dyn[w] || many[w]) bad() }
        break
      }
      bad()
    }
  }
  if (!given && first && quoted[first]) { n = 1; pw[1] = first; pat[1] = from[first] }
  for (k = 1; k <= n; k++) hide(pw[k], pat[k])
}
BEGIN {
  value_options = " --after-context --before-context --context --exclude --exclude-dir --glob --iglob --include --max-columns --max-count --max-depth --type --type-not "
  flag_options = " --basic-regexp --byte-offset --cached --case-sensitive --column --count --count-matches --dereference-recursive --extended-regexp --files-with-matches --files-without-match --fixed-strings --follow --heading --hidden --ignore-case --initial-tab --invert-match --json --line-buffered --line-number --line-regexp --multiline --no-filename --no-heading --no-ignore --no-ignore-vcs --no-line-number --no-messages --null --only-matching --pcre2 --perl-regexp --pretty --quiet --recursive --silent --smart-case --text --trim --untracked --vimgrep --with-filename --word-regexp "
}
{ s = (NR > 1) ? s "\n" $0 : $0 }
END {
  n = length(s); nw = 0; nh = 0; inword = 0; joined = 0; i = 1
  if (n > 8192 || s ~ /[^\t\n -~]/) bad()
  while (i <= n) {
    c = substr(s, i, 1); two = substr(s, i, 2)
    if (c == " " || c == "\t") { end_word(); i++ }
    else if (two == "&&" || two == "||") { end_command(two); i += 2 }
    else if (c == ">" || two == "&>") redirect()
    else if (c == ";" || c == "\n" || c == "|") { end_command(c); i++ }
    else if (c == "'" || c == "\"") add_quoted()
    else if (c == "$") { c = substr(s, i, variable(substr(s, i))); add(c); var = 1; open = 1 }
    else if (c ~ /[&<()`\\]/ || (c == "#" && !inword)) bad()
    else add(c)
  }
  end_command("")
  if (nh == 0) bad()
  at = 1
  for (k = 1; k <= nh; k++) { printf "%s''", substr(s, at, hfrom[k] - at); at = hto[k] + 1 }
  printf "%s", substr(s, at)
}
