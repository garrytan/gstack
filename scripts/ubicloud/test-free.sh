#!/usr/bin/env bash
# bun run test:ubicloud [test:free args] — run the free suite on an ephemeral
# 16-vCPU Ubicloud VM (standard-16 by default for the full suite; override with UBI_SIZE) with the required CI
# lane's environment. Shard logs land in .context/ubicloud/<timestamp>/.
# With --record-durations, the refreshed scripts/free-test-durations.json and
# scripts/free-test-times.json are copied back into this checkout.
#
# --diagnostic [ship-measure free args]: /ship's free-suite flake measurement
# (scripts/ship-measure.ts free) on one VM, rerunning one shard's exact file
# list N times in parallel with the flaky retry OFF, so a retry never inflates
# the measured rate. Its captures land in .context/ubicloud/<timestamp>/.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
logs="$root/.context/ubicloud/$(date +%Y%m%d-%H%M%S)"

if [ "${1:-}" = --diagnostic ]; then
  shift
  diag_args=(-s "${UBI_SIZE:-standard-16}")  # pregate-literal: DEFAULT_SIZE="${UBI_SIZE:-standard-16}" full free-suite diagnostic keeps 16 vCPUs
  exec "$here/ubi-runner.sh" run "${diag_args[@]}" --src "$root" --setup "$here/setup-free-suite.sh" \
    --env GSTACK_EXPECT_BINARIES=1 --env GSTACK_FREE_RETRY_FLAKY=0 \
    --pull "work/$(basename "$root")/.context/ship-measure:$logs" \
    -- "xvfb-run -a bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null run scripts/ship-measure.ts free --backend local $*"
fi

args=(
  -s "${UBI_SIZE:-standard-16}"  # pregate-literal: DEFAULT_SIZE="${UBI_SIZE:-standard-16}" full free-suite wrapper keeps 16 vCPUs
  --src "$root" --setup "$here/setup-free-suite.sh"
  --env GSTACK_EXPECT_BINARIES=1 --env GSTACK_FREE_RETRY_FLAKY=1
  --env GSTACK_FLAKE_LEDGER=/tmp/gstack-free-test-flake-ledger.jsonl
  --pull "/tmp/gstack-free-test-*:$logs"
  --pull "work/$(basename "$root")/.context/free-test-logs:$logs")
[ -z "${GSTACK_FREE_JOBS:-}" ] || args+=(--env "GSTACK_FREE_JOBS=$GSTACK_FREE_JOBS")
for arg in "$@"; do
  [ "$arg" != --record-durations ] || args+=(--pull "work/$(basename "$root")/scripts/free-test-durations.json:$root/scripts" --pull "work/$(basename "$root")/scripts/free-test-times.json:$root/scripts")
done

"$here/ubi-runner.sh" run "${args[@]}" -- "xvfb-run -a bun run test:free $*"
