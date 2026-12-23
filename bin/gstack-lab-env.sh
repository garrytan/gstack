# shellcheck shell=bash
# gstack-lab-env.sh — sourced helper matching lib/lab-provenance.ts byte-for-byte.
#
#   gstack_lab_active   exits 0 when GSTACK_LAB_ACTIVE is active (or tainted with
#                       any ASCII control character including tab/CR/LF/VT/FF, or
#                       non-ASCII whitespace), exits 1 for empty/0/false/off/no
#                       with optional leading/trailing ASCII spaces only.
#   gstack_lab_name     prints the validated lab name (or "invalid") when active.

gstack_lab_active() {
  local raw="${GSTACK_LAB_ACTIVE:-}" trimmed lower
  [ -n "$raw" ] || return 1
  case "$raw" in
    *$'\n'*|*$'\r'*) return 0 ;;
  esac
  if printf '%s' "$raw" | LC_ALL=C grep -q '[[:cntrl:]]'; then
    return 0
  fi
  # Trim ONLY ASCII space (0x20), never tabs/control/Unicode NBSP — matches lib/lab-provenance.ts.
  trimmed="$raw"
  while [ "${trimmed# }" != "$trimmed" ]; do trimmed="${trimmed# }"; done
  while [ "${trimmed% }" != "$trimmed" ]; do trimmed="${trimmed% }"; done
  lower="$(printf '%s' "$trimmed" | LC_ALL=C tr 'A-Z' 'a-z')"
  case "$lower" in
    ""|0|false|off|no) return 1 ;;
    *) return 0 ;;
  esac
}

gstack_lab_name() {
  local raw="${GSTACK_LAB_ACTIVE:-}" trimmed
  case "$raw" in
    *$'\n'*|*$'\r'*) printf 'invalid\n'; return 0 ;;
  esac
  if printf '%s' "$raw" | LC_ALL=C grep -q '[[:cntrl:]]'; then
    printf 'invalid\n'
    return 0
  fi
  trimmed="$raw"
  while [ "${trimmed# }" != "$trimmed" ]; do trimmed="${trimmed# }"; done
  while [ "${trimmed% }" != "$trimmed" ]; do trimmed="${trimmed% }"; done
  if printf '%s' "$trimmed" | LC_ALL=C grep -Eq '^[a-z0-9][a-z0-9-]{0,39}$'; then
    printf '%s\n' "$trimmed"
  else
    printf 'invalid\n'
  fi
}
