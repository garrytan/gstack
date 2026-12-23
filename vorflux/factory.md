# gstack Factory Contract for Vorflux Sandboxes

Operating rules for autonomous coding sessions running `gstack` inside Vorflux sandboxes. Keep this contract tight: deterministic checks enforce the safety invariants, and sessions stay focused on verified code.

## 1. Never Post Personal-Login GitHub Coordination Comments

Inside a Vorflux sandbox, `gh` authenticates as the account owner's personal GitHub login. Under `GSTACK_HOST=vorflux`, never post `queue:`, `hold:`, `question:`, or merge-queue coordination comments through `gh pr comment`.

- `gstack-post` and `gstack-ship-queue` enforce this in code: when `GSTACK_HOST=vorflux` (or a Vorflux sandbox environment marker) is active, blocked coordination comments exit non-zero, never post through `gh`, emit `VORFLUX_COORD_EVENT: <json>` on stdout, and print routing guidance on stderr.
- Route every `VORFLUX_COORD_EVENT` payload through the Vorflux host API or owning maintainer channel instead of posting under the owner's GitHub login.
- PR creation (`pr-create`) and PR body receipt updates (`pr-body`) remain available so workers can open PRs and attach verified `/gstack-ship` receipts.

## 2. CI-Carry Default & Disk Hygiene

Vorflux sandboxes typically lack local Postgres and heavy integration services, and full local test runs can burn over an hour while filling sandbox disks past 90%.

- `gstack` runtime code does not read `GSTACK_PREGATE_CI_CARRY` (`vorflux/install.sh` exports `GSTACK_PREGATE_CI_CARRY=1` only as a wrapper convention). Never pass `--no-ci-carry`, and rely on `gstack-pregate`'s default auto-carry only from an already-completed green verified CI run at HEAD's clean committed tree ([CI carry](../docs/pregate.md#ci-carry)): push early (`gstack-ship-release push --branch <branch> --early`), run `gstack-ci-carry wait --base <base>`, and rerun `gstack-ship-preflight`, or defer mapped lanes via Step 16 (`gstack-ship-release finish` -> `push` -> `accept`).
- `gstack-ship-preflight --tests-only --lane ...` runs Phase 1 `gstack-pregate` first and holds (`STOP: SHIP_LANE_NOT_CARRIED`) rather than deferring uncarried mapped lanes. For `>3600s` budgets, omit `--timeout` (`1..3600`) and pass only `--step-timeout <seconds>` (`1..86400`).
- Run targeted local unit tests and minimal repros during development; let CI execute the full suite.
- Monitor sandbox disk usage before heavy builds. Whenever disk usage exceeds **80%**, clean up build artifacts and temporary directories (`target/`, build caches, temporary test dirs) before continuing.

## 3. Clean-Boundary Trunk Rotation

Long-lived sessions accumulate quadratic context re-read drag. Rotate cleanly before context bloat stalls work:

- Rotate when the session's **input:output token ratio reaches `>=250:1`** or cumulative **input tokens reach `>=500M`**.
- Wait for the next clean PR or push boundary — never rotate mid-edit, mid-`/gstack-ship`, or mid-review.
- Write a compact handoff receipt with `bin/gstack-context-checkpoint` (branch, head SHA, open PR, verified checks, and exact next step) and start a fresh successor session from that checkpoint.

## 4. Engineering Defaults

- **Clear thinking, fewer moving parts:** Open non-trivial designs with a 3-5 sentence plain-prose thesis before schemas or checklists. Subtract before adding, and enforce strict invariants (auth, billing, data integrity, evals) in code checks rather than prompt bloat ([Principle 10](../ETHOS.md#10-clear-thinking-fewer-moving-parts)).
- **Strict blocking floor:** Block a PR only for findings that would fail a test, break production, lose data or secrets, or publish wrong/unsupported numbers. Style nits never bounce a PR ([Review policy](../docs/review-policy.md#the-blocking-floor)).
- **Review rounds without a limit & cross-family outside voice:** Size review depth to diff risk and run a cross-family outside voice (never the authoring model family reviewing itself). Review again after every fix. An owner's hold, a time limit or a spending limit stops the work until the owner lifts it; if the cost can't be read, the review goes on and says the spending limit isn't enforced. A finding that stays open ships only as a ruled note, or the branch parks.
- **Fail-closed gates:** Run `/gstack-ship` to a verified receipt bound to the final pushed head before signaling ready ([Ship policy](../docs/ship-policy.md)). Never loosen tests, bypass gates, or hide skipped checks.
- **Fresh checkout & isolated Bun:** Keep `gstack` current on `main` via [`vorflux/install.sh`](./install.sh) (refuses dirty/diverged checkouts, auto-fast-forwards checkouts >24h old, verifies Bun `>=1.4.2`). Always launch gstack Bun commands with `--no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}" --tsconfig-override="${GSTACK_BUN_CONFIG:-/dev/null}"`.
