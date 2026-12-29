# shellcheck shell=bash
# gstack-claude-root.sh — sourced helper: the stable install root that Claude
# hook commands are registered at (setup's canonical-only rule). Used by setup
# and bin/gstack-memorable so both write the same path into settings.json.
#
#   gstack_canonical_claude_root   prints $GSTACK_CLAUDE_INSTALL_ROOT/gstack
#                                  when an isolated lab/dev install explicitly
#                                  opts in via a validated absolute skills dir;
#                                  otherwise prints
#                                  ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/gstack,
#                                  or $HOME/.claude/skills/gstack when that
#                                  install exists and the config-dir root is
#                                  missing (the installer writes to $HOME) or
#                                  resolves to the same tree (a per-session
#                                  CLAUDE_CONFIG_DIR whose skills link back to
#                                  $HOME, #3180: only the $HOME spelling
#                                  outlives the session)
#
# Neither answer is the running tree, so canonical-only still holds. No side
# effects; safe under set -u.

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
  norm=""
  local _rest="${raw#/}" _seg
  while [ -n "$_rest" ]; do
    case "$_rest" in
      */*) _seg="${_rest%%/*}"; _rest="${_rest#*/}" ;;
      *)   _seg="$_rest"; _rest="" ;;
    esac
    case "$_seg" in
      ''|'.') continue ;;
      *) norm="${norm}/${_seg}" ;;
    esac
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
  local root="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/gstack"
  local home_root="$HOME/.claude/skills/gstack"
  if [ -x "$home_root/bin/gstack-session-update" ]; then
    if [ ! -x "$root/bin/gstack-session-update" ] \
       || [ "$(CDPATH= cd -- "$root" && pwd -P)" = "$(CDPATH= cd -- "$home_root" && pwd -P)" ]; then
      root="$home_root"
    fi
  fi
  printf '%s\n' "$root"
}
