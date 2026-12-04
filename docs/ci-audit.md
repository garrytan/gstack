# CI & GitHub Actions Cost and Hygiene Audit (`/ci-audit`)

`/ci-audit` and its standalone CLI `bin/gstack-ci-audit` audit GitHub Actions workflows, runtime runner-minute trends, provider billing CSVs, CI history/billing scripts, and ephemeral cloud VM defaults.

## Install

`/ci-audit` is an opt-in skill in the `ops` pack (leaving default Core-10 installs byte-identical):

```bash
cd ~/.claude/skills/gstack && ./setup --add-include ci-audit
```

Or install the full `ops` pack:

```bash
cd ~/.claude/skills/gstack && ./setup --pack ops
```

## Commands

### `static` (default)

Scan every `.github/workflows/*.{yml,yaml}` file and repository CI/VM scripts offline with zero credentials or API calls:

```bash
~/.claude/skills/gstack/bin/gstack-ci-audit static --root .
```

### `diff`

Compare the current checkout against a base git ref to block new CI regressions on pull requests:

```bash
~/.claude/skills/gstack/bin/gstack-ci-audit diff --base origin/main
```

- Defaults `--base` to `origin/$GITHUB_BASE_REF` when set, otherwise `origin/HEAD`, pinning all base reads to the resolved commit OID.
- Reads the entire `.gstack/ci-audit.json` (waivers, thresholds, rates, `reuse_jobs`, `billing_alert`) **exclusively from `--base`**, so pull requests cannot self-waive or loosen thresholds.
- Fails loudly with exit `2` (`CI_AUDIT_BASE_REF_MISSING`) and the exact single-ref `git fetch` command in shallow clones missing the base ref.
- Prints a copy-paste JSON waiver escape hatch when new blocking findings require maintainer approval on the base branch.

### `run` (live telemetry, weekly alarm, billing CSV & fleet rollup)

Collect unbiased GitHub Actions history with adaptive UTC bisection down to 1 second (never silently stopping at GitHub's 1,000-result query cap or 2,500 `total_count` clamp):

```bash
~/.claude/skills/gstack/bin/gstack-ci-audit run --days 7 --public-safe
```

Key options:
- `--repo <owner/name>` — Target GitHub repository (repeatable for multi-repo fleet rollups; remote repos read workflows via Contents API and mark local script checks `unavailable: no_local_checkout`).
- `--days <N>` / `--since <YYYY-MM-DD>` / `--until <YYYY-MM-DD>` — Audit date window (default: 7 days; auto-aligns to CSV dates when `--billing-csv` is passed without explicit bounds, refusing disjoint explicit dates with `CI_AUDIT_CSV_PERIOD_MISMATCH`).
- `--billing-csv <path>` — Reconcile GitHub Actions Usage CSV, Ubicloud Invoice/Usage CSV, or documented generic CSV (`date,provider,repo,runner_label,minutes,billed_usd`; repeatable). Add `--offline` to run CSV-internal rate checks (`CI-01`) and reconciled ledger with 0 GitHub API calls.
- `--prior-snapshots <path>` / `--snapshot-out <path>` — Read prior rolling weekly snapshots (from a JSON file or a tracking issue body containing `<!-- gstack-ci-audit:snapshot ... -->`) for `CI-00` and persist updated history.
- `--vms-json <path>` / `--check-ubicloud-vms` / `--keep-file <path>` — Opt-in live ephemeral VM inspection (`CI-09b`). `--check-ubicloud-vms` invokes only the trusted gstack install's `bin/gstack-ubi list` (repo config never runs shell commands). Failed explicit VM sources exit `4` unless `--allow-partial`.
- `--max-list-calls <N>` (default 200) / `--max-job-calls <N>` (default 200) / `--deadline-s <N>` (default 120) — Call and time budgets; hitting a cap exits `4` (`CI_AUDIT_TRUNCATED`) naming the exact flag to raise.
- `--json` / `--markdown-out <path>` / `--out <path>` / `--public-safe` / `--allow-partial` / `--fail-on <level>`.

### `cache prune`, `init-config`, and `schema`

```bash
~/.claude/skills/gstack/bin/gstack-ci-audit cache prune
~/.claude/skills/gstack/bin/gstack-ci-audit init-config
~/.claude/skills/gstack/bin/gstack-ci-audit schema
```

In text mode, the last stdout line is always machine-parseable:

```text
CI_AUDIT: status=<pass|findings|incomplete> critical=<N> high=<N> medium=<N> unverified=<N> coverage=<exact|lower_bound|static> rates_as_of=<YYYY-MM-DD>
```

## All 10 Checks (`CI-00` Alarm + `CI-01`..`CI-09` Diagnoses)

| Check | Mode | What it catches | Honesty & safety guard |
|---|---|---|---|
| **CI-00** | Runtime | Weekly runner-minute or spend jump (`>=+25%` vs median of last 4 persisted weekly snapshots) | Labeled `estimated_minutes_only` without billing CSV; guarded by 95% CI half-width |
| **CI-01** | Static + CSV | Explicit premium/`>=32 vCPU` labels and billed effective `$/min` divergence (`>=1.15x` or silent tier surcharge) | Compares CSV effective rate strictly against `rates.json`/config (never self-baselining); states monthly/export latency plainly; `unverified` without CSV |
| **CI-02** | Runtime | Redundant same-workflow full CI dispatches per merged PR (`>1.5x`, floor `>=5` PRs) | Same-workflow duplicates only; joins via PR number, head repo+branch, and `merge_commit_sha` |
| **CI-03a/b/c** | Static + Runtime | Low CI-reuse hit rate (`<70%`), 10 GB cache quota (`>=85%`) or unaccessed churn (`>40%`), and volatile cache write keys | Configurable `reuse_jobs` (default `["reuse"]`); `not_applicable` when repo has no reuse jobs |
| **CI-04** | Static + Runtime | Wall-clock sleeps, soaks, or unbounded polls idling on paid `>=8 vCPU` runners | Dynamic `runs-on` marked `unverified_dynamic` offline, resolved via runtime `job.labels` |
| **CI-05** | Static + Runtime | Public-repo paid workflows eligible for free standard GitHub runners | Standard GitHub SKUs only (larger runners stay paid on public repos); private repos never told `ubuntu-latest` is free; account-wide concurrency evaluated as a set |
| **CI-06** | Static + Runtime | Missing/broken PR `concurrency: cancel-in-progress` and active overlapping uncancelled PR runs | Accepts dynamic PR expressions, `workflow_call`, `merge_group`, and deploy/release protection |
| **CI-07** | Runtime | `>15%` failed or cancelled runner-minute waste per workflow (floor `>=5` runs, `>=30` min) | Separates observed failed execution (including bug-catching red PRs) from avoidable cancel/repeat waste; deduplicated per `job_attempt_id` |
| **CI-08** | Static | Repository CI/billing scripts (excluding `test/**`) with silent pagination caps or silent `$0.00` error swallowing | Preserves duplicate call counts per function; `unavailable: no_local_checkout` for remote repos |
| **CI-09a/b/c** | Static + Opt-in Runtime | Oversized ephemeral VM defaults (`>8 vCPU`), disabled GC (`0`), excessive TTL (`>24h`), aged live VMs, and missing/stale (`>90d`) billing-alert attestation | Opt-in live VM check is CLI-only (zero repo-config commands); age-only without `--keep-file` |

Every savings estimate uses single-cause per-`job_attempt_id` precedence so `deduplicated_savings <= observed_total`.

## Weekly Automation & Downstream Repo Templates

- On `garrytan/gstack`, `.github/workflows/ci-audit-weekly.yml` runs every Monday at 11:00 UTC on free `ubuntu-24.04` with `--public-safe`, minimal permissions (`contents: read`, `actions: read`, `pull-requests: read`, `issues: write`), and bot-authored (`author:app/github-actions`) tracking-issue upsert carrying the rolling weekly snapshot so external issues cannot overwrite or poison the 4-week baseline.
- For any other repository, copy the self-contained templates and set `GSTACK_REF` to a gstack release tag (`>= v1.108.0.0`) or 40-char commit SHA (templates ship a fail-loud placeholder that exits 2 until pinned) from:
  - `ci-audit/templates/ci-audit-weekly.yml` (weekly alarm & runtime diagnosis)
  - `ci-audit/templates/ci-audit-pr.yml` (pre-merge regression diff guard)

## Pre-Merge Self-Test Ratchet

In shallow depth-1 CI suites (where `origin/main` is not fetched), commit a baseline fingerprint ratchet and run `gstack-ci-audit static --no-config --no-waivers --json` inside your unit test suite (see `test/ci-audit-self.test.ts` and `test/fixtures/ci-audit/baseline.json`). Any new High or Critical finding fails CI immediately, and fixed findings must be removed from the baseline.

## Exit Codes

| Exit code | Meaning |
|---|---|
| `0` | Pass (complete run with zero findings `>= --fail-on`; `--allow-partial` converts exit `4` into the normal `0`/`1` verdict) |
| `1` | Findings meeting or exceeding `--fail-on` |
| `2` | Input error (bad arguments, invalid config, invalid CSV, `CI_AUDIT_CSV_PERIOD_MISMATCH`, missing base ref, unsafe path) |
| `3` | Dependency or GitHub API error (missing `gh`/`GH_TOKEN`, 401 auth, 404 repo access, low rate limit, non-retryable API error) |
| `4` | Incomplete or truncated coverage (`CI_AUDIT_TRUNCATED` naming exact budget/deadline flag or unsplittable 1s burst; `CI_AUDIT_INCOMPLETE` on parse failure or failed explicit VM source) |
| `70` | Unexpected internal error (writes a redacted trace to `$GSTACK_STATE_ROOT/projects/<slug>/ci-audit/error-*.log`) |
