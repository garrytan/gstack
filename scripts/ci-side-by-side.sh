#!/usr/bin/env bash
# ci-side-by-side.sh — run several commands at once on one CI machine.
#
# Usage: ci-side-by-side.sh '<name>: <command>' ...
#
# Each command runs in its own bash. Its whole output is printed in one piece
# once it has ended, in the order given, with its exit code and seconds. Exits 1
# when any command failed, and before starting anything when a command names a
# *.test.ts file that does not exist (bun test passes over a missing file).
set -euo pipefail

for entry in "$@"; do
  case "$entry" in *': '*) ;; *) echo "ci-side-by-side: '$entry' is not '<name>: <command>'" >&2; exit 2 ;; esac
  for word in ${entry#*: }; do
    case "$word" in *.test.ts) [ -f "$word" ] || { echo "ci-side-by-side: $word does not exist" >&2; exit 2; } ;; esac
  done
done
[ "$#" -gt 0 ] || { echo "usage: ci-side-by-side.sh '<name>: <command>' ..." >&2; exit 2; }

logs="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/side-by-side.XXXXXX")"
pids=()
for entry in "$@"; do
  (
    code=0
    bash -euo pipefail -c "${entry#*: }" < /dev/null > "$logs/${#pids[@]}.log" 2>&1 || code=$?
    echo "$SECONDS" > "$logs/${#pids[@]}.seconds"
    exit "$code"
  ) &
  pids+=("$!")
done

failed=0
n=0
for entry in "$@"; do
  code=0
  wait "${pids[$n]}" || code=$?
  echo "== ${entry%%: *}: exit $code after $(cat "$logs/$n.seconds" 2>/dev/null || echo '?') s"
  cat "$logs/$n.log"
  if [ "$code" -ne 0 ]; then echo "::error::${entry%%: *} exited $code"; failed=1; fi
  n=$((n + 1))
done
exit "$failed"
