# CI & GitHub Actions Cost and Hygiene Audit (`/ci-audit`)

`/ci-audit` and its standalone CLI `bin/gstack-ci-audit` audit GitHub Actions workflows, CI history/billing scripts, and ephemeral cloud VM defaults offline with zero credentials or API calls.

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

Scan every `.github/workflows/*.{yml,yaml}` file and repository CI/VM scripts under the target checkout:

```bash
~/.claude/skills/gstack/bin/gstack-ci-audit static --root .
```

Useful flags:
- `--json` — Emit pure JSON on stdout (warnings and diagnostics go to stderr).
- `--public-safe` — Scrub secret-shaped spans, replace local paths with `[repo]`/`[home]`, and escape `@mentions` and raw HTML before pasting output into a public issue or PR.
- `--no-waivers` — Ignore waivers in `.gstack/ci-audit.json` and report every finding open.
- `--fail-on <critical|high|medium|low|none>` — Exit `1` when any open finding meets or exceeds this severity (default: `none` in `static`, `high` in `diff`).
- `--config <path>` — Use an explicit config file (static mode only).
- `--out <path>` — Write the report atomically to a file (rejecting symlink traversals).
- `--allow-partial` — Exit `0` instead of `4` when workflow parsing is incomplete.

In text mode, the last stdout line is always a machine-parseable summary:

```text
CI_AUDIT: status=<pass|findings|incomplete> critical=<N> high=<N> medium=<N> unverified=<N> coverage=static rates_as_of=<YYYY-MM-DD>
```

### `diff`

Compare the current checkout against a base git ref to block new CI regressions on pull requests:

```bash
~/.claude/skills/gstack/bin/gstack-ci-audit diff --base origin/main
```

- Defaults `--base` to `origin/$GITHUB_BASE_REF` when set, otherwise `origin/HEAD`.
- Reads the entire `.gstack/ci-audit.json` (waivers, thresholds, rates, `reuse_jobs`, `billing_alert`) **exclusively from `--base`**, so pull requests cannot self-waive or loosen thresholds.
- Fails loudly with exit `2` (`CI_AUDIT_BASE_REF_MISSING`) and the exact `git fetch --no-tags --depth=1 origin refs/heads/<branch>:refs/remotes/origin/<branch>` command in shallow clones missing the base ref.
- Prints a copy-paste JSON waiver escape hatch when new blocking findings are intentional and require maintainer approval on the base branch.

### `init-config` and `schema`

```bash
~/.claude/skills/gstack/bin/gstack-ci-audit init-config
~/.claude/skills/gstack/bin/gstack-ci-audit schema
```

> **Live runtime analysis (`run` / `cache`):** This offline-first release supports `static`, `diff`, `init-config`, and `schema`. Invoking `run` or `cache` exits `2` with `CI_AUDIT_RUN_UNAVAILABLE` instead of silently substituting `static`.

## Static Checks

| Check | Severity | What it catches | Honesty & safety guard |
|---|---|---|---|
| **CI-01** | Critical / High | Explicit premium runner labels (`ubicloud-premium-*`, `*-premium-*`) or oversized `>=32 vCPU` runner labels | Static check only covers explicit YAML labels; live billing rate reconciliation requires billing data |
| **CI-03c** | High / Medium | `actions/cache` or `actions/cache/save` keys containing `github.run_id`, `github.run_number`, or `github.sha` (even alongside `hashFiles()`, unless strictly a `||` fallback) | Read-only `actions/cache/restore` prefix lookups and literal non-expression strings are not flagged |
| **CI-04** | High / Info | Long sleeps (`>=60s`), polling loops, or `gh run watch` idling on paid `>=8 vCPU` runners | Runtime-dynamic `runs-on` expressions (such as `${{ needs.*.outputs.runner }}`) are reported as `unverified_dynamic` instead of guessed; CPU-bound shards and short retry backoffs are excluded |
| **CI-05** | Medium / Low (`candidate`) | Paid runner jobs that may be candidates for free standard GitHub-hosted runners | Always labeled `candidate` offline; never claims verified migration without public visibility and account-wide concurrency checks; private repos return `not_applicable`; GitHub larger runners stay paid even on public repos |
| **CI-06** | High / Medium | PR or feature-branch workflows missing `concurrency: cancel-in-progress` | Accepts dynamic PR expressions (`github.event_name == 'pull_request'`, `!= 'push'`, `pull_request.number || github.run_id`), `workflow_call`, `merge_group`, terminal PR types (`closed`), and release/deploy protection; never recommends blanket cancellation over deploy/publish triggers |
| **CI-08** | High | Repository CI/billing scripts (excluding `test/**`) with silent pagination caps on Actions/billing endpoints or silent `$0.00` error swallowing | Fingerprints by file and symbol name rather than line numbers |
| **CI-09a** | High | Ephemeral cloud VM scripts with oversized default sizes (`>8 vCPU`), garbage collection disabled (`GC_HOURS=0`), or excessive TTL (`>24h`) | Returns `not_applicable` when no VM launcher scripts exist |
| **CI-09c** | Medium | Missing, future-dated, or stale (`>90d`) provider billing-alert attestation in `.gstack/ci-audit.json` | Only runs when workflows use paid runners or the repository has ephemeral VM scripts; `init-config` omits `verified_at` until a human confirms alerts |

## Configuration (`.gstack/ci-audit.json`)

```json
{
  "schema_version": 1,
  "repo_visibility": "public",
  "reuse_jobs": ["reuse"],
  "thresholds": {
    "premium_vcpu_min": 32,
    "soak_vcpu_min": 8,
    "soak_seconds_min": 60,
    "vm_vcpu_max": 8,
    "vm_ttl_max_hours": 24,
    "billing_alert_max_age_days": 90
  },
  "billing_alert": {
    "provider": "github-actions",
    "threshold_usd": 500,
    "verified_at": "2026-12-04"
  },
  "waivers": [
    {
      "fingerprint": "CI-05:.github/workflows/evals.yml:jobs.eval-slices:ubicloud-standard-8",
      "check": "CI-05",
      "reason": "8-vCPU concurrency required for parallel evaluation slices",
      "expires": "2027-03-01",
      "approved_by": "maintainer"
    }
  ]
}
```

- **Stable fingerprints:** Fingerprints key on check ID, repo-relative path, job/step semantic identifier, or function symbol — never source line numbers — so unrelated edits do not break baselines or waivers.
- **Expired waivers:** When `expires` is in the past, the waiver does not soften severity. The finding returns to `findings` at its **original severity** (`status: "expired_waiver"`) and is also listed in `expired_waivers`.

## Pre-Merge Self-Test Ratchet

In shallow depth-1 CI suites (where `origin/main` is not fetched), commit a baseline fingerprint ratchet and run `gstack-ci-audit static --no-config --no-waivers --json` inside your unit test suite (see `test/ci-audit-self.test.ts` and `test/fixtures/ci-audit/baseline.json`). Any new High or Critical finding not recorded in the baseline fails CI immediately and cannot be bypassed by PR-local waivers or loosened thresholds.

## Exit Codes

| Exit code | Meaning |
|---|---|
| `0` | Pass (complete run with zero findings `>= --fail-on`; `--allow-partial` converts exit `4` into the normal `0`/`1` verdict) |
| `1` | Findings meeting or exceeding `--fail-on` |
| `2` | Input error (bad arguments, invalid config, missing base ref, unsafe path, or `CI_AUDIT_RUN_UNAVAILABLE`) |
| `3` | Dependency or API error (reserved for live API modes) |
| `4` | Incomplete coverage (any workflow failed to parse cleanly or script scan truncated, without `--allow-partial`) |
| `70` | Unexpected internal error (writes a redacted trace to `$GSTACK_STATE_ROOT/projects/<slug>/ci-audit/error-*.log`) |
