# gstack for Vorflux Sandboxes

**Takeaways:**
- Set `GSTACK_HOST=vorflux` in every Vorflux sandbox to block personal-login GitHub PR coordination comments (`vorflux/install.sh` also exports `GSTACK_PREGATE_CI_CARRY=1` as a wrapper convention, though `gstack` runtime code does not read it: `gstack-pregate` auto-carries by default only from an already-completed green verified CI run at HEAD's clean committed tree, disabled only via `--no-ci-carry`).
- Run `sh vorflux/install.sh` at session start to keep `garrytan/gstack` on `main`, upgrade stale sandbox Bun runtimes (`>=1.4.2`), and refuse dirty or diverged checkouts cleanly.
- Rotate long coding sessions at the next clean PR or push boundary once input:output ratio hits `>=250:1` or cumulative input reaches `>=500M` tokens.

This directory is the Vorflux sandbox adapter for `gstack` (parallel to [`capy/`](../capy/README.md) and [`qm/`](../qm/README.md)). See [`vorflux/factory.md`](./factory.md) for the full sandbox operating contract.

## Quick start

Preview what the bootstrapper will do without modifying disk:

```sh
sh vorflux/install.sh --dry-run
```

Install or refresh `gstack` on `main`, verify Bun against `.bun-version` / `package.json` `engines.bun` (`>=1.4.2`), and export the Vorflux defaults:

```sh
sh vorflux/install.sh
eval "$(sh vorflux/install.sh --env)"
```

Run a read-only health check at any time (exits non-zero when the checkout is missing, dirty, diverged, >24h stale, or Bun is below the required minimum):

```sh
sh vorflux/install.sh --check
```

## What `vorflux/install.sh` manages

| Concern | Behavior |
|---|---|
| Checkout freshness | Clones `garrytan/gstack` on `main` or fast-forwards clean checkouts whose root and `origin` match `--repo` (auto-refreshing checkouts >24h old). Refuses subdirectories of enclosing repos, mismatched origins, and dirty, detached, or diverged checkouts cleanly. |
| Bun runtime | Checks installed `bun --version` against `.bun-version` and `package.json` `engines.bun` (`>=1.4.2`). Keeps and prefers any existing `>= floor` Bun on `PATH`, `$BUN_INSTALL/bin`, `$HOME/.bun/bin`, or `$HOME/.local/bin` (selecting the highest valid existing runtime and never prepending an older managed fallback ahead of a newer `PATH` binary). Only installs or prepends the SHA-256-verified fallback archive in `~/.local/share/gstack-bun/<version>/bun` (or runs an explicit `GSTACK_BUN_UPGRADE_CMD`) when Bun is missing or below the required floor. |
| Bun config isolation | Uses `--no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}" --tsconfig-override="${GSTACK_BUN_CONFIG:-/dev/null}"` so audited repositories cannot inject `.env` or `bunfig.toml` preloads into `gstack`. |
| Sandbox env defaults | Exports `GSTACK_HOST=vorflux` (read by `gstack` runtime guards) and `GSTACK_PREGATE_CI_CARRY=1` (a wrapper-script convention only; `gstack` runtime code does not read it). |

## Host-aware PR coordination guard (`GSTACK_HOST=vorflux`)

In Vorflux sandboxes, `gh` authenticates as the account owner's personal GitHub login. Posting `queue:`, `hold:`, or `question:` coordination messages via `gh pr comment` impersonates the owner in GitHub threads.

When `GSTACK_HOST=vorflux` (or a Vorflux sandbox environment variable such as `VORFLUX_SANDBOX`, `VORFLUX_SANDBOX_ID`, `VORFLUX_SESSION_ID`, or `VORFLUX_API_URL`) is active:

- `bin/gstack-post` refuses GitHub `pr-comment`, `issue-comment`, and `reply` payloads containing `queue:`, `hold:`, or `question:` coordination lines (exit `1`, never invokes `gh` to post the comment; resolves the target repository read-only via `gh repo view` and fails closed if that lookup fails).
- `bin/gstack-ship-queue` refuses all `gh pr comment` / `gh issue comment` calls.
- Both CLIs emit a single-line machine-readable event on stdout plus concise guidance on stderr:

```text
VORFLUX_COORD_EVENT: {"schema_version":1,"host":"vorflux","source":"gstack-post","op":"pr-comment","target":"42","repo":"owner/repo","repo_url":"https://github.com/owner/repo","kinds":["queue"],"lines":[{"kind":"queue","line":1,"detail":"ready for merge"}],"body":"queue: ready for merge","action":"route_via_host_api"}
```

Callers parse `VORFLUX_COORD_EVENT:` and deliver coordination through the Vorflux host API or maintainer channel. Non-Vorflux environments (`GSTACK_HOST` unset, `capy`, `claude`) keep their existing behavior unchanged.

## CI-carry & disk hygiene

`gstack` runtime code does not read `GSTACK_PREGATE_CI_CARRY`; `vorflux/install.sh` exports `GSTACK_PREGATE_CI_CARRY=1` solely as a wrapper-script convention. Instead, `gstack-pregate` auto-carries by default (unless `--no-ci-carry` is passed) only from an already-completed green verified CI run at HEAD's clean committed tree ([`gstack-pregate`](../docs/pregate.md#ci-carry)). Run targeted local repros and unit tests during development rather than full local test suites that consume hours and fill sandbox disks, then use one of the two supported carry routes:

- **Pre-push carry:** Push your clean committed tree early (`gstack-ship-release push --branch <branch> --early`), wait for CI with `gstack-ci-carry wait --base <base>`, and rerun `gstack-ship-preflight`. Note that `gstack-ship-preflight --tests-only --lane ...` runs Phase 1 `gstack-pregate` first and then holds with `STOP: SHIP_LANE_NOT_CARRIED` ([troubleshooting](../docs/troubleshooting.md#ship-lane-not-carried)) rather than deferring uncarried mapped lanes.
- **Step 16 deferral:** Let `gstack-ship-release finish` defer uncarried mapped lanes (`EVIDENCE: DEFERRED`), then run `gstack-ship-release push` followed by `gstack-ship-release accept` once CI is green.
- **Timeout budgets over `3600` seconds:** `gstack-ship-preflight --timeout` accepts only `1..3600` seconds and caps each runner process. For `>3600s` budgets, omit `--timeout` and pass only `--step-timeout <seconds>` (`1..86400`), which raises both the step budget and the per-runner timeout.

When sandbox disk usage passes 80%, clear build/target caches before running another build.

## Clean-boundary session rotation

Once a coding session reaches `>=250:1` input:output token ratio or `>=500M` input tokens, finish the current atomic unit, write a compact handoff with `bin/gstack-context-checkpoint`, and rotate to a fresh successor session at the next clean PR or push boundary. See [`vorflux/factory.md`](./factory.md) for the full contract.
