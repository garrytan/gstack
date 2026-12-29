#!/usr/bin/env bash
# Migration: v1.116.2.0 — name private notes that older versions left in a
# code project. The release queue may rename this file at /ship; it must match
# VERSION.
#
# Read-only: it lists the notes and how to remove each, and changes nothing.
# Every /sync-gbrain looks for them too. Idempotent and non-fatal.
set -u
_gstack_migration_dir="${BASH_SOURCE[0]//\\//}"; _gstack_migration_dir="${_gstack_migration_dir%/*}"
_gstack_bin="${_gstack_migration_dir}/../../bin"
command -v bun >/dev/null 2>&1 && command -v gbrain >/dev/null 2>&1 || exit 0
GSTACK_BUN_CONFIG=/dev/null; case "${OSTYPE:-}" in msys*|cygwin*) if command -v cygpath >/dev/null 2>&1; then GSTACK_BUN_CONFIG=NUL; fi ;; esac
_gstack_notes=$(bun --no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}" --tsconfig-override="${GSTACK_BUN_CONFIG:-/dev/null}" "$_gstack_bin/gstack-gbrain-sync.ts" --check-notes 2>/dev/null) && exit 0
[ -n "$_gstack_notes" ] && printf '%s\n' "$_gstack_notes"
exit 0
