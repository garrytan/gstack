#!/usr/bin/env bash
# Single source of truth for the canonical Claude Code gstack install root.
# Sourced by setup (hook registration, self-heal, parse gate) and
# bin/gstack-memorable.
#
# By default, Claude Code installs live at $HOME/.claude/skills/gstack (or
# $CLAUDE_CONFIG_DIR/skills/gstack when that config dir holds its own install,
# #3180). An isolated lab or dev install may opt in via
# GSTACK_CLAUDE_INSTALL_ROOT (a validated absolute skills dir); when unset,
# behavior is identical to the #3180 canonical resolution.

gstack_validate_claude_install_root() {
  local raw="${1:-}" norm
  case "$raw" in
    *$'\n'*|*$'\r'*)
      echo "gstack: GSTACK_CLAUDE_INSTALL_ROOT must not contain newlines" >&2
      return 1 ;;
    /*) ;;
    *)
      echo "gstack: --claude-install-root / GSTACK_CLAUDE_INSTALL_ROOT must be an absolute path: $raw" >&2
      return 1 ;;
  esac
  case "/$raw/" in
    */../*)
      echo "gstack: --claude-install-root / GSTACK_CLAUDE_INSTALL_ROOT must not contain '..' segments: $raw" >&2
      return 1 ;;
  esac
  if printf '%s' "$raw" | LC_ALL=C grep -q '[[:cntrl:]]'; then
    echo "gstack: --claude-install-root / GSTACK_CLAUDE_INSTALL_ROOT contains control characters" >&2
    return 1
  fi
  norm="$raw"
  while [ "${norm%/}" != "$norm" ]; do
    norm="${norm%/}"
  done
  if [ -z "$norm" ]; then
    echo "gstack: --claude-install-root / GSTACK_CLAUDE_INSTALL_ROOT must not be filesystem root '/': $raw" >&2
    return 1
  fi
  printf '%s\n' "$norm"
}

gstack_canonical_claude_root() {
  if [ -n "${GSTACK_CLAUDE_INSTALL_ROOT:-}" ]; then
    local _validated
    _validated="$(gstack_validate_claude_install_root "$GSTACK_CLAUDE_INSTALL_ROOT")" || return 1
    printf '%s/gstack\n' "$_validated"
    return 0
  fi
  local cfg="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/gstack"
  local home="$HOME/.claude/skills/gstack"
  if [ "$cfg" != "$home" ] && [ -d "$home" ]; then
    local rc rh
    rc="$(cd "$cfg" 2>/dev/null && pwd -P || true)"
    rh="$(cd "$home" 2>/dev/null && pwd -P || true)"
    if [ ! -e "$cfg" ] || { [ -n "$rc" ] && [ "$rc" = "$rh" ]; }; then
      printf '%s\n' "$home"
      return 0
    fi
  fi
  printf '%s\n' "$cfg"
}
