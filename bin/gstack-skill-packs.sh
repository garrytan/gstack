#!/usr/bin/env bash
# gstack-skill-packs.sh — bash-3.2 twin of lib/skill-packs.ts.
#
# Sourced by ./setup, bin/gstack-relink, and bin/gstack-config so pack
# resolution works with zero runtime dependency on bun/node and matches
# packs/skill-packs.json byte for byte (verified by test/skill-packs.test.ts).

# gstack_packs_parse_table REGISTRY — emits lines of:
#   PACK<tab><name><tab><skill1 skill2 ...>
#   META<tab><name><tab><pack1 pack2 ...>
_gstack_packs_parse_table() {
  local file="$1"
  [ -f "$file" ] || return 1
  awk '
    BEGIN { in_packs = 0; pack = ""; mode = "" }
    /"packs"[[:space:]]*:[[:space:]]*\{/ { in_packs = 1; next }
    in_packs {
      if ($0 ~ /^    "[a-z0-9-]+"[[:space:]]*:[[:space:]]*\{/) {
        line = $0
        sub(/^    "/, "", line)
        sub(/".*/, "", line)
        pack = line
        mode = ""
        next
      }
      if (pack != "" && $0 ~ /"skills"[[:space:]]*:[[:space:]]*\[/) { mode = "skills"; next }
      if (pack != "" && $0 ~ /"includes_packs"[[:space:]]*:[[:space:]]*\[/) { mode = "includes"; next }
      if (mode != "" && $0 ~ /\]/) { mode = ""; next }
      if (mode == "skills" && $0 ~ /"[a-z0-9-]+"/) {
        s = $0; sub(/^[^"]*"/, "", s); sub(/".*/, "", s)
        if (skills[pack] == "") skills[pack] = s; else skills[pack] = skills[pack] " " s
        order_has[pack] = 1
      }
      if (mode == "includes" && $0 ~ /"[a-z0-9-]+"/) {
        p = $0; sub(/^[^"]*"/, "", p); sub(/".*/, "", p)
        if (inc[pack] == "") inc[pack] = p; else inc[pack] = inc[pack] " " p
        order_has[pack] = 1
      }
      if ($0 ~ /^  \}/) { in_packs = 0 }
    }
    END {
      n = 0
      for (p in skills) { printf "PACK\t%s\t%s\n", p, skills[p]; n++ }
      for (p in inc) { printf "META\t%s\t%s\n", p, inc[p]; n++ }
      if (n == 0) exit 1
    }
  ' "$file"
}

gstack_packs_list_names() {
  _gstack_packs_parse_table "$1" | awk -F '\t' '{ print $2 }' | sort | tr '\n' ' ' | sed 's/ $//'
}

gstack_packs_list_skills() {
  _gstack_packs_parse_table "$1" | awk -F '\t' '$1 == "PACK" { print $3 }' | tr ' ' '\n' | sort -u | tr '\n' ' ' | sed 's/ $//'
}

# _gstack_packs_normalize NAME — sets _GSTACK_SKILL to the normalized name. It
# starts no process (20 ms each on Windows) unless NAME has a capital letter:
# one setup asks this about 200 times.
_gstack_packs_normalize() {
  _GSTACK_SKILL="$1"
  case "$_GSTACK_SKILL" in *[[:upper:]]*) _GSTACK_SKILL="$(printf '%s' "$_GSTACK_SKILL" | tr '[:upper:]' '[:lower:]')" ;; esac
  _GSTACK_SKILL="${_GSTACK_SKILL#/}"
  case "$_GSTACK_SKILL" in
    gstack-upgrade) ;;
    gstack-*) _GSTACK_SKILL="${_GSTACK_SKILL#gstack-}" ;;
  esac
}

gstack_packs_normalize_skill() {
  _gstack_packs_normalize "$1"
  printf '%s' "$_GSTACK_SKILL"
}

gstack_packs_validate_packs() {
  local file="$1" csv="$2" valid tok
  [ -f "$file" ] || { echo "Error: skill packs registry not found at $file" >&2; return 1; }
  valid=" $(gstack_packs_list_names "$file") "
  while IFS= read -r tok; do
    tok="$(printf '%s' "$tok" | tr '[:upper:]' '[:lower:]')"
    [ -n "$tok" ] || continue
    case "$valid" in
      *" $tok "*) ;;
      *)
        echo "Error: unknown skill pack '$tok'. Valid packs: $(printf '%s' "$valid" | xargs | tr ' ' ', ')" >&2
        return 1 ;;
    esac
  done <<EOF
$(printf '%s\n' "$csv" | tr ', \t' '\n\n\n' | tr -d "\"'")
EOF
  return 0
}

gstack_packs_validate_includes() {
  local file="$1" csv="$2" all tok norm
  [ -f "$file" ] || { echo "Error: skill packs registry not found at $file" >&2; return 1; }
  all=" $(gstack_packs_list_skills "$file") "
  while IFS= read -r tok; do
    [ -n "$tok" ] || continue
    _gstack_packs_normalize "$tok"; norm="$_GSTACK_SKILL"
    case "$all" in
      *" $norm "*) ;;
      *)
        echo "Error: unknown skill '$tok' in --include / skill_includes. Check packs/skill-packs.json for valid skill names." >&2
        return 1 ;;
    esac
  done <<EOF
$(printf '%s\n' "$csv" | tr ', \t' '\n\n\n' | tr -d "\"'")
EOF
  return 0
}

# gstack_packs_resolve REGISTRY PACKS_CSV INCLUDES_CSV
# Sets:
#   GSTACK_SELECTED_PACKS    normalized CSV (e.g. "core", "core,design", "full")
#   GSTACK_SELECTED_INCLUDES normalized CSV (e.g. "" or "browse,retro")
#   GSTACK_ENABLED_SKILLS    space-padded canonical dirs (" office-hours ... ")
#   GSTACK_ALL_PACK_SKILLS   space-padded canonical dirs of all 62 skills
#   GSTACK_ENABLED_COUNT     integer count of enabled skills
#   GSTACK_PACKS_IS_CORE_ONLY 1 if default core only, else 0
#   GSTACK_PACKS_IS_FULL     1 if full pack (all skills), else 0
gstack_packs_resolve() {
  local file="$1" packs_csv="$2" includes_csv="$3"
  local table valid_packs all_skills tok norm p_clean="" i_clean=""
  local expanded_packs=" core " enabled=" " count=0 total_count=0
  local kind pname pvals sub

  table="$(_gstack_packs_parse_table "$file")" || return 1
  [ -n "$table" ] || return 1
  valid_packs=" $(printf '%s\n' "$table" | awk -F '\t' '{ print $2 }' | tr '\n' ' ') "
  all_skills=" $(printf '%s\n' "$table" | awk -F '\t' '$1 == "PACK" { print $3 }' | tr ' ' '\n' | sort -u | tr '\n' ' ') "
  GSTACK_ALL_PACK_SKILLS="$all_skills"

  while IFS= read -r tok; do
    tok="$(printf '%s' "$tok" | tr '[:upper:]' '[:lower:]')"
    [ -n "$tok" ] || continue
    case "$valid_packs" in
      *" $tok "*) ;;
      *) echo "Error: unknown skill pack '$tok'. Valid packs: $(printf '%s' "$valid_packs" | tr ' ' '\n' | sort -u | xargs | tr ' ' ', ')" >&2; return 1 ;;
    esac
    case ",$p_clean," in *",$tok,"*) ;; *) p_clean="${p_clean:+$p_clean,}$tok" ;; esac
  done <<EOF
$(printf '%s\n' "$packs_csv" | tr ', \t' '\n\n\n' | tr -d "\"'")
EOF
  [ -n "$p_clean" ] || p_clean="core"

  while IFS= read -r tok; do
    [ -n "$tok" ] || continue
    case "$expanded_packs" in *" $tok "*) ;; *) expanded_packs="$expanded_packs$tok " ;; esac
    while IFS='	' read -r kind pname pvals; do
      if [ "$kind" = "META" ] && [ "$pname" = "$tok" ]; then
        for sub in $pvals; do
          case "$expanded_packs" in *" $sub "*) ;; *) expanded_packs="$expanded_packs$sub " ;; esac
        done
      fi
    done <<EOF
$table
EOF
  done <<EOF
$(printf '%s\n' "$p_clean" | tr ',' '\n')
EOF

  while IFS='	' read -r kind pname pvals; do
    [ "$kind" = "PACK" ] || continue
    case "$expanded_packs" in
      *" $pname "*)
        for tok in $pvals; do
          case "$enabled" in *" $tok "*) ;; *) enabled="$enabled$tok " ;; esac
        done ;;
    esac
  done <<EOF
$table
EOF

  while IFS= read -r tok; do
    [ -n "$tok" ] || continue
    _gstack_packs_normalize "$tok"; norm="$_GSTACK_SKILL"
    case "$all_skills" in
      *" $norm "*) ;;
      *) echo "Error: unknown skill '$tok' in --include / skill_includes." >&2; return 1 ;;
    esac
    case ",$i_clean," in *",$norm,"*) ;; *) i_clean="${i_clean:+$i_clean,}$norm" ;; esac
    case "$enabled" in *" $norm "*) ;; *) enabled="$enabled$norm " ;; esac
  done <<EOF
$(printf '%s\n' "$includes_csv" | tr ', \t' '\n\n\n' | tr -d "\"'")
EOF

  for tok in $enabled; do count=$((count + 1)); done
  for tok in $all_skills; do total_count=$((total_count + 1)); done

  GSTACK_SELECTED_PACKS="$p_clean"
  GSTACK_SELECTED_INCLUDES="$i_clean"
  GSTACK_ENABLED_SKILLS="$enabled"
  GSTACK_ENABLED_COUNT="$count"
  GSTACK_PACKS_IS_FULL=0
  GSTACK_PACKS_IS_CORE_ONLY=0
  if [ "$count" -ge "$total_count" ] || case ",$p_clean," in *",full,"*) true ;; *) false ;; esac; then
    GSTACK_PACKS_IS_FULL=1
  elif [ "$p_clean" = "core" ] && [ -z "$i_clean" ]; then
    GSTACK_PACKS_IS_CORE_ONLY=1
  fi
  return 0
}

# gstack_packs_known_includes REGISTRY CSV — a saved skill_includes value with
# each renamed skill under its new name and each retired one left out, so one
# retired name never invalidates (and so removes) the others.
gstack_packs_known_includes() {
  local all tok norm r out=""
  all=" $(gstack_packs_list_skills "$1") "
  while IFS= read -r tok; do
    [ -n "$tok" ] || continue
    _gstack_packs_normalize "$tok"; norm="$_GSTACK_SKILL"
    for r in ${GSTACK_RENAMED_SKILLS:-}; do [ "$norm" = "${r%%:*}" ] && norm="${r#*:}"; done
    case "$all" in *" $norm "*) out="${out:+$out,}$norm" ;; esac
  done <<EOF
$(printf '%s\n' "$2" | tr ', \t' '\n\n\n' | tr -d "\"'")
EOF
  printf '%s' "$out"
}

# gstack_packs_merge_includes REGISTRY BASE_CSV ADD_CSV — prints deduplicated normalized CSV.
gstack_packs_merge_includes() {
  local file="$1" base_csv="$2" add_csv="$3" all tok norm out=""
  [ -f "$file" ] || { echo "Error: skill packs registry not found at $file" >&2; return 1; }
  all=" $(gstack_packs_list_skills "$file") "
  while IFS= read -r tok; do
    [ -n "$tok" ] || continue
    _gstack_packs_normalize "$tok"; norm="$_GSTACK_SKILL"
    case "$all" in
      *" $norm "*) ;;
      *) echo "Error: unknown skill '$tok' in --add-include / skill_includes. Check packs/skill-packs.json for valid skill names." >&2; return 1 ;;
    esac
    case ",$out," in *",$norm,"*) ;; *) out="${out:+$out,}$norm" ;; esac
  done <<EOF
$(printf '%s\n%s\n' "$base_csv" "$add_csv" | tr ', \t' '\n\n\n' | tr -d "\"'")
EOF
  printf '%s' "$out"
  return 0
}

# gstack_skill_is_enabled SKILL_OR_DIR — returns 0 iff enabled by GSTACK_ENABLED_SKILLS.
# If GSTACK_ENABLED_SKILLS is unset (e.g. a linker extracted standalone in a unit
# test), returns 0 so standalone unit tests of linking mechanics stay isolated.
gstack_skill_is_enabled() {
  [ -n "${GSTACK_ENABLED_SKILLS:-}" ] || return 0
  local raw="$1" norm
  case "$raw" in gstack|_gstack-command|gstack-upgrade) return 0 ;; esac
  case "$GSTACK_ENABLED_SKILLS" in *" $raw "*) return 0 ;; esac
  _gstack_packs_normalize "$raw"
  norm="$_GSTACK_SKILL"
  case "$norm" in gstack|gstack-upgrade) return 0 ;; esac
  case "$GSTACK_ENABLED_SKILLS" in *" $norm "*) return 0 ;; esac
  # Codex/external hosts name claude-code as gstack-claude-code (or gstack-claude).
  if [ "$raw" = "gstack-claude" ] || [ "$norm" = "claude" ]; then
    case "$GSTACK_ENABLED_SKILLS" in *" claude-code "*) return 0 ;; esac
  fi
  return 1
}
