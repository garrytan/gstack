# shellcheck shell=bash
# gstack-skill-upgrade.sh — what ./setup does so an upgrade never takes skills
# away unannounced. Sourced by setup, after its ownership helpers and
# bin/gstack-skill-packs.sh; docs/install.md#what-an-upgrade-keeps.
#
#   gstack_keep_existing_skills      before linking: an install from before skill
#                                    packs, with no pack chosen, keeps its skills
#   gstack_report_skill_changes      after linking: the summary row names what this
#                                    run removed from each host, and why
#   gstack_report_harness_changes    the same for a quiet OpenClaw, Hermes or Dot refresh
#   gstack_notice_lost_skills        once per person: skills an earlier upgrade
#                                    (1.106.4.0 to 1.114.0.0) removed unannounced
#
# Nothing here deletes a skill. A notice reaches a terminal directly; otherwise
# it waits in $GSTACK_STATE_ROOT/skills-removed-notice for the next interactive
# skill start (bin/gstack-skill-start), which prints it and puts it away.

# The first release with skill packs. Every install before it had every skill.
_SKILL_PACKS_SINCE=1.106.4.0
_SKILLS_BEFORE=""
_SKILLS_KEPT=0
_SKILLS_REPORTED=0

_skills_before_packs() {
  [ -n "$1" ] && [ "$1" != - ] || return 0
  [ "$1" != "$_SKILL_PACKS_SINCE" ] && [ "$(printf '%s\n%s\n' "$1" "$_SKILL_PACKS_SINCE" | sort -V | head -1)" = "$1" ]
}

# _skills_choice_made — this run or the saved config names the packs to install.
_skills_choice_made() {
  [ "$PACK_SET" -eq 1 ] || [ -n "${GSTACK_SKILL_PACKS:-}${GSTACK_SKILL_INCLUDES:-}" ] || "$SOURCE_GSTACK_DIR/bin/gstack-config" has skill_packs
}

_skill_upgrade_command() {
  case "$SOURCE_GSTACK_DIR" in
    "$HOME"/*) printf 'cd ~/%q' "${SOURCE_GSTACK_DIR#"$HOME"/}" ;;
    *) printf 'cd %q' "$SOURCE_GSTACK_DIR" ;;
  esac
  printf ' && ./setup --refresh-registered'
}

# _skill_targets — "host<TAB>skills directory" for each host this run installs.
_skill_targets() {
  local d
  # A refresh of harness registrations alone picks no host.
  [ -n "${INSTALL_CLAUDE:-}" ] || return 0
  if [ "$INSTALL_CLAUDE" -eq 1 ]; then
    d="$HOME/.claude/skills"
    if [ -n "${GSTACK_CLAUDE_INSTALL_ROOT:-}" ]; then d="${GSTACK_CLAUDE_INSTALL_ROOT%/}"
    elif [ "$(basename "$INSTALL_SKILLS_DIR")" = skills ]; then d="$INSTALL_SKILLS_DIR"
    fi
    # Another checkout's install, which this run leaves alone.
    if [ "$GLOBAL_INSTALL" -eq 1 ] || [ ! -e "$d/gstack" ] || _gstack_same_path "$d/gstack" "$SOURCE_GSTACK_DIR"; then
      printf 'claude\t%s\n' "$d"
    fi
  fi
  # A checkout that is its own project install serves its render tree in place.
  [ "$INSTALL_CODEX" -eq 0 ] || [ "${_codex_self_host:-0}" -eq 1 ] || printf 'codex\t%s\n' "$CODEX_SKILLS"
  [ "$INSTALL_KIRO" -eq 0 ] || printf 'kiro\t%s\n' "$KIRO_SKILLS"
  [ "$INSTALL_FACTORY" -eq 0 ] || printf 'factory\t%s\n' "$FACTORY_SKILLS"
  [ "$INSTALL_OPENCODE" -eq 0 ] || printf 'opencode\t%s\n' "$OPENCODE_SKILLS"
  [ "$INSTALL_CURSOR" -eq 0 ] || printf 'cursor\t%s\n' "$CURSOR_SKILLS"
  [ "$INSTALL_COPILOT" -eq 0 ] || printf 'copilot\t%s\n' "$COPILOT_SKILLS"
  [ "$INSTALL_AGY" -eq 0 ] || printf 'agy\t%s\n' "$AGY_SKILLS"
  [ "$INSTALL_GEMINI" -eq 0 ] || printf 'gemini\t%s\n' "$GEMINI_SKILLS"
}

# _installed_skills DIR — folder names (no gstack- prefix) of the skills gstack
# put in DIR. A user's own entry, and gstack's router and aliases, are left out.
# "ship>gstack-ship" marks the one skill whose folder, and so command, changed.
_installed_skills() {
  local e n dest
  for e in "$1"/*; do
    n="${e##*/}"
    case "$n" in gstack|_gstack-command|connect-chrome|gstack-connect-chrome) continue ;; esac
    [ -L "$e" ] || [ -e "$e/SKILL.md" ] || [ -L "$e/SKILL.md" ] || continue
    if ! _claude_entry_is_ours "$e" "" "$SOURCE_GSTACK_DIR"; then
      # A per-install render (CODEX_HOME, a renamed checkout) lives in the state root.
      [ -L "$e" ] && dest="$(_gstack_link_target_abs "$e")" || continue
      case "$dest" in "$GSTACK_STATE_ROOT"/render/*) ;; *) continue ;; esac
    fi
    case "$n" in gstack-upgrade) ;; gstack-claude) n=claude-code ;; gstack-*) n="${n#gstack-}" ;; ship) echo 'ship>gstack-ship' ;; esac
    printf '%s\n' "$n"
  done | sort -u
}

# _skills_snapshot — "host<TAB>directory<TAB>version<TAB>skill skill ..." for
# each host as this run found it, and for each harness registration (OpenClaw,
# Hermes, a Dot) this checkout wrote, read from its ledger and router skill.
_ledger_meta() { awk -F '\t' -v k="$2" '$1 == "meta" && $2 == k { v = $3 } END { print v }' "$1"; }
_skills_snapshot() {
  local host dest ledger router
  while IFS='	' read -r host dest; do
    [ -n "$host" ] || continue
    printf '%s\t%s\t%s\t%s\n' "$host" "$dest" \
      "$(gstack_install_registry_rows | awk -F '\t' -v h="$host" -v d="$dest" '$1 == h && $4 == d { v = $7 } END { print (v == "" ? "-" : v) }')" \
      "$(_installed_skills "$dest" | tr '\n' ' ')"
  done <<EOF_TARGETS
$(_skill_targets)
EOF_TARGETS
  for ledger in "$GSTACK_STATE_ROOT"/harness/*.ledger; do
    [ -f "$ledger" ] || continue
    [ "$(_ledger_meta "$ledger" checkout)" = "$SOURCE_GSTACK_DIR" ] || continue
    router="$(_ledger_meta "$ledger" router)"
    printf 'harness\t-\t%s\t%s\n' "$(_ledger_meta "$ledger" version)" "$({
      awk -F '\t' '$1 == "file" && $3 ~ /\/SKILL\.md$/ { sub(/\/SKILL\.md$/, "", $3); sub(/.*\//, "", $3); print $3 }' "$ledger"
      [ ! -f "$router" ] || sed -n 's/^- \*\*\([a-z0-9-]*\)\*\*:.*/\1/p' "$router"
    } | sed '/^gstack-upgrade$/!s/^gstack-//' | sort -u | tr '\n' ' ')"
  done
}

# gstack_keep_existing_skills — the core default is for new installs. Skills
# found on a host whose install predates packs are saved in skill_includes, so
# every linker, gstack-relink and the harness registrations keep them. It adds
# to that list only, and saves before anything is linked or removed.
gstack_keep_existing_skills() {
  local host dest old names n r keep="" saved merged
  [ -f "$_SKILL_PACKS_REGISTRY" ] || return 0
  _SKILLS_BEFORE="$(_skills_snapshot)"
  [ "${LAB_MODE:-0}" -eq 0 ] && [ "$INCLUDE_SET" -eq 0 ] && ! _skills_choice_made || return 0
  saved="$(gstack_packs_known_includes "$_SKILL_PACKS_REGISTRY" "$("$SOURCE_GSTACK_DIR/bin/gstack-config" get skill_includes 2>/dev/null || true)")"
  gstack_packs_resolve "$_SKILL_PACKS_REGISTRY" core "$saved" || return 0
  while IFS='	' read -r host dest old names; do
    [ -n "$host" ] && _skills_before_packs "$old" || continue
    for n in $names; do
      for r in ${GSTACK_RENAMED_SKILLS:-}; do [ "$n" = "${r%%:*}" ] && n="${r#*:}"; done
      case "$GSTACK_ENABLED_SKILLS$keep ${_DISABLED_SKILLS:- } gstack-upgrade " in *" $n "*) continue ;; esac
      case "$GSTACK_ALL_PACK_SKILLS" in *" $n "*) keep="$keep $n" ;; esac
    done
  done <<EOF_BEFORE
$_SKILLS_BEFORE
EOF_BEFORE
  [ -n "$keep" ] || return 0
  merged="$(gstack_packs_merge_includes "$_SKILL_PACKS_REGISTRY" "$saved" "$keep")" \
    && GSTACK_SETUP_RUNNING=1 "$SOURCE_GSTACK_DIR/bin/gstack-config" set skill_includes "$merged" >/dev/null || {
      echo "Error: could not save the skills you already have (skill_includes). Nothing was installed or changed." >&2
      exit 1
    }
  _SKILLS_KEPT=1
}

# _skills_tell TEXT — a person at a terminal reads it now; otherwise the next
# interactive skill start passes it on, once.
_skills_tell() {
  local file="$GSTACK_STATE_ROOT/skills-removed-notice"
  if [ "$QUIET" -eq 0 ] && [ -t 1 ]; then printf '\n%s\n' "$1"; return 0; fi
  grep -qxF -- "$1" "$file" 2>/dev/null || printf '%s\n' "$1" >> "$file"
}

# _skills_removed_text NAMES AFTER — "removed /a, /b (why); /c (why)".
_skills_removed_text() {
  local n r off="" gone="" packs="" to="" out="" count=0
  for n in $1; do
    case "$2" in *" $n "*) continue ;; esac
    case "$n" in *'>'*)
      case "$2" in *" ${n%%>*} "*) out="$out; /${n%%>*} (it is now /${n#*>})" ;; esac
      continue ;;
    esac
    to=""
    for r in ${GSTACK_RENAMED_SKILLS:-}; do [ "$n" = "${r%%:*}" ] && to="${r#*:}"; done
    if [ -n "$to" ] && case "$2" in *" $to "*) true ;; *) false ;; esac; then out="$out; /$n (it is now /$to)"
    elif case "${_USER_DISABLED_SKILLS:- }" in *" $n "*) true ;; *) false ;; esac; then off="$off, /$n"
    elif case "${GSTACK_ALL_PACK_SKILLS:- }" in *" $n "*) false ;; *) true ;; esac; then gone="$gone, /$n"
    elif case "${_DISABLED_SKILLS:- }" in *" $n "*) true ;; *) false ;; esac; then out="$out; /$n (it needs Capy)"
    else packs="$packs, /$n"; count=$((count + 1))
    fi
  done
  [ -z "$gone" ] || out="$out; ${gone#, } (no longer part of gstack; what to do instead: gstack's docs/cut-skills.md)"
  [ -z "$off" ] || out="$out; ${off#, } (turned off in your settings)"
  if [ "$count" -gt 5 ]; then out="$out; ${packs#, } (not in the skill packs you chose; for every skill: $(_skill_upgrade_command) --pack full)"
  elif [ "$count" -gt 0 ]; then out="$out; ${packs#, } (not in the skill packs you chose; to bring back: $(_skill_upgrade_command) --add-include $(printf '%s' "${packs#, /}" | sed 's|, /|,|g'))"
  fi
  [ -z "$out" ] || printf 'removed %s' "${out#; }"
}

# gstack_report_skill_changes [failed] — compare each host with the snapshot
# and put what changed in that host's summary row.
gstack_report_skill_changes() {
  local host dest old names after text note n kept
  [ "$_SKILLS_REPORTED" -eq 0 ] && [ -n "$_SKILLS_BEFORE" ] || return 0
  _SKILLS_REPORTED=1
  while IFS='	' read -r host dest old names; do
    [ -n "$host" ] && [ "$host" != harness ] || continue
    after=" $(_installed_skills "$dest" | tr '\n' ' ') "
    text="$(_skills_removed_text "$names" "$after")"
    note=""
    if [ "$_SKILLS_KEPT" -eq 1 ] && [ "${1:-}" != failed ] && _skills_before_packs "$old"; then
      kept=0
      for n in $names; do case "$after" in *" $n "*) kept=$((kept + 1)) ;; esac; done
      [ "$kept" -eq 0 ] || note="kept the $kept skills you already had (a new install gets ten; for only those: $(_skill_upgrade_command) --pack core --include \"\")"
    fi
    if [ -n "$text" ]; then
      note="${note:+$note; }$text"
      if [ "$QUIET" -eq 1 ]; then
        [ -n "${GSTACK_SETUP_SUMMARY_FILE:-}" ] || echo "gstack ($host): $text"
        [ "$INCLUDE_SET" -eq 1 ] || _skills_choice_made || _skills_tell "The latest gstack upgrade $text."
      fi
    fi
    [ -z "$note" ] || _SETUP_ROWS="$(printf '%s' "$_SETUP_ROWS" | NOTE="$note" awk -F '\t' -v OFS='\t' -v h="$host" -v d="$dest" \
      '$1 == h && $4 == d { $8 = ($8 == "" ? "" : $8 "; ") ENVIRON["NOTE"] } { print }')
"
  done <<EOF_BEFORE
$_SKILLS_BEFORE
EOF_BEFORE
}

# gstack_report_harness_changes OUTPUT — gstack-harness names what a registration
# lost on a "removed:" line; a quiet run passes that on too.
gstack_report_harness_changes() {
  local line
  [ "$QUIET" -eq 1 ] || return 0
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    echo "gstack (harness): removed $line"
    [ "$PACK_SET" -eq 1 ] || _skills_tell "The latest gstack upgrade removed $line."
  done <<EOF_OUT
$(printf '%s\n' "$1" | sed -n 's/^  removed: //p')
EOF_OUT
}

# _skills_history — the checkout's last commit without skill packs, when gstack
# was already set up here before HEAD left it: the skills that install had.
# Fails when the history can't say (a fresh clone put in place, an expired reflog).
_skills_history() {
  local seen="$1" stamp="$2" commit when left=""
  [ -e "$SOURCE_GSTACK_DIR/.git" ] || return 1
  while read -r commit when; do
    [ -n "$commit" ] || return 1
    if git -C "$SOURCE_GSTACK_DIR" cat-file -e "$commit:packs/skill-packs.json" 2>/dev/null; then left="$when"; continue; fi
    [ -n "$left" ] && git -C "$SOURCE_GSTACK_DIR" cat-file -e "$commit:bin/gstack-relink" 2>/dev/null \
      && touch -t "$left" "$stamp" 2>/dev/null && [ ! "$seen" -nt "$stamp" ] || return 1
    printf '%s' "$commit"
    return 0
  done <<EOF_LOG
$(git -C "$SOURCE_GSTACK_DIR" log -g --date=format:%Y%m%d%H%M.%S --format='%H %gd' HEAD 2>/dev/null | sed 's/ .*{\(.*\)}$/ \1/')
EOF_LOG
  return 1
}

# gstack_notice_lost_skills — tell someone whose skills an earlier upgrade
# removed what is gone and the command that brings it back. Decided once per
# state root. ~/.gstack/.welcome-seen dates the first setup on this machine.
gstack_notice_lost_skills() {
  local done_file="$GSTACK_STATE_ROOT/.skills-removed-checked" seen="$HOME/.gstack/.welcome-seen"
  local host dest old names prior="" stamp commit="" file=SKILL.md.tmpl n lost="" what
  [ "${LAB_MODE:-0}" -eq 0 ] && [ ! -e "$done_file" ] || return 0
  while IFS='	' read -r host dest old names; do
    [ -n "$host" ] && [ "$host" != harness ] && [ "$old" != - ] || continue
    prior="$old"; break
  done <<EOF_BEFORE
$_SKILLS_BEFORE
EOF_BEFORE
  [ -n "$prior" ] || return 0
  : > "$done_file" || return 0
  # An older install was handled by this run, which kept or named its skills.
  if _skills_before_packs "$prior" || _skills_choice_made || [ ! -f "$seen" ]; then return 0; fi
  _skill_missing() {
    case " ${GSTACK_ENABLED_SKILLS:-} ${_DISABLED_SKILLS:-} gstack-upgrade " in *" $1 "*) return 1 ;; esac
    case "$GSTACK_ALL_PACK_SKILLS" in *" $1 "*) ;; *) return 1 ;; esac
    [ "$host" != codex ] || [ "$1" != codex ] || return 1
    [ ! -e "$dest/$1" ] && [ ! -L "$dest/$1" ] && [ ! -e "$dest/gstack-$1" ] && [ ! -L "$dest/gstack-$1" ]
  }
  stamp="$(mktemp "${TMPDIR:-/tmp}/gstack-skills.XXXXXX")" || return 0
  if commit="$(_skills_history "$seen" "$stamp")"; then
    [ "$host" != claude ] || file=SKILL.md
    for n in $(git -C "$SOURCE_GSTACK_DIR" ls-tree -r --name-only "$commit" | sed -n "s|^\([^/]*\)/$file\$|\1|p"); do
      if _skill_missing "$n"; then lost="$lost, /$n"; fi
    done
    what="removed these skills you had: ${lost#, }"
  else
    # No release before December 1, 2026 had packs, so an install that old had every skill.
    touch -t 202612010000 "$stamp"
    if [ "$seen" -ot "$stamp" ]; then
      if _skill_missing design-html; then lost="the design skills (/design-html)"; fi
      if _skill_missing browse; then lost="${lost:+$lost and }the browser skills (/browse)"; fi
    fi
    what="removed skills you had, such as $lost"
  fi
  rm -f "$stamp"
  [ -z "$lost" ] || _skills_tell "An earlier gstack upgrade $what. To get every skill back, run: $(_skill_upgrade_command) --pack full (it adds about 6,900 tokens to every session)."
}
