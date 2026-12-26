#!/usr/bin/env bash
# Migration: v1.115.1.0 — shorter sections in people's CLAUDE.md and AGENTS.md.
#
# Older versions wrote up to 50 lines into the project the skills ran in, and an
# agent reads them again in every session. bin/gstack-instructions cuts the ones
# whose text is exactly what gstack wrote to one line, or removes them. A section
# someone edited stays. This covers the project /gstack-upgrade runs in; in other
# projects gstack-skill-start says so once a skill runs there.
# Idempotent and non-fatal.
set -u
INSTALL="${GSTACK_INSTALL_DIR:-${HOME:-}/.claude/skills/gstack}"
[ -x "$INSTALL/bin/gstack-instructions" ] || exit 0
_top="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0
[ "$(cd "$_top" && pwd -P)" != "$(cd "$INSTALL" && pwd -P)" ] || exit 0
"$INSTALL/bin/gstack-instructions" refresh || echo "gstack-instructions: could not shorten every file; run it again with: $INSTALL/bin/gstack-instructions refresh" >&2
exit 0
