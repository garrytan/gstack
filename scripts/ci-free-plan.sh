#!/usr/bin/env bash
# Writes the free suite's plan for this checkout to $1 and prints its matrix on one line. Every machine of a Free Tests
# run that needs the plan runs this with the workflow's own settings, so they all hold the same plan without waiting for
# one of them to hand it out; `--ci-verify` refuses a shard result that names another plan.
set -euo pipefail
GSTACK_BUN_CONFIG=/dev/null; case "${OSTYPE:-}" in msys*|cygwin*) if command -v cygpath >/dev/null 2>&1; then GSTACK_BUN_CONFIG=NUL; fi ;; esac
out="${1:?usage: ci-free-plan.sh <plan.json>}"
shards="${FREE_SUITE_SHARDS_OVERRIDE:-$FREE_SUITE_SHARDS}"
jobs="${FREE_SUITE_JOBS_OVERRIDE:-$FREE_SUITE_JOBS}"
# Anything but a plain "false" is an untrusted run.
if [ "${FREE_SUITE_FORK:-}" != false ]; then shards="$FREE_SUITE_FORK_SHARDS"; jobs="$FREE_SUITE_FORK_JOBS"; fi
case "$shards" in
  ''|*[!0-9]*) echo "::error::free_shards '$shards' is not a whole number" >&2; exit 1 ;;
esac
if [ "$shards" -lt 1 ] || [ "$shards" -gt 40 ]; then echo "::error::free_shards $shards is outside 1-40" >&2; exit 1; fi
case "$jobs" in
  ''|*[!0-9]*) echo "::error::free_jobs '$jobs' is not a whole number" >&2; exit 1 ;;
esac
if [ "$jobs" -lt 1 ] || [ "$jobs" -gt 8 ]; then echo "::error::free_jobs $jobs is outside 1-8" >&2; exit 1; fi
matrix=$(env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH bun --no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}" --tsconfig-override="${GSTACK_BUN_CONFIG:-/dev/null}" run scripts/test-free-shards.ts --ci-plan "$out" --shards "$shards" --shard-jobs "$jobs" --job-setup-seconds "$FREE_SUITE_SETUP_SECONDS")
case "$matrix" in
  ''|*$'\n'*|*$'\r'*) echo "::error::the plan's matrix must be a single non-empty line" >&2; exit 1 ;;
esac
printf '%s\n' "$matrix"
