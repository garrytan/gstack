# CI & GitHub Actions Speed, Critical Path, and Cost Audit (`/ci-audit`)

`/ci-audit` and its standalone CLI `bin/gstack-ci-audit` audit GitHub Actions workflows, PR wall-clock critical paths, runtime runner-minute trends, provider billing CSVs, CI history/billing scripts, and ephemeral cloud VM defaults deterministically with zero LLM tokens ($0 runtime cost).

## Install

`/ci-audit` comes with every install. Installing it adds no workflow, no required check and no hook: it reads and reports when you ask. To turn it off, then back on:

```bash
~/.claude/skills/gstack/bin/gstack-config set disabled_skills ci-audit && ~/.claude/skills/gstack/setup
~/.claude/skills/gstack/bin/gstack-config set disabled_skills "" && ~/.claude/skills/gstack/setup
```

`disabled_skills` is one list: if you turned off other skills too, name all of them.

## Quickstart (Host-Neutral CLI)

```bash
# 1. Offline static check (0 credentials, 0 API calls, <1s)
bin/gstack-ci-audit static --root .

# 2. Pre-merge regression guard (reads base-owned .gstack/ci-audit.json)
bin/gstack-ci-audit diff --base origin/main

# 3. PR speed & critical-path profile (rolling 14-day window ending now)
bin/gstack-ci-audit speed --days 14 --runs 100

# 4. Single-workflow profile friendly to CI GITHUB_TOKEN (1,000/hr limit)
bin/gstack-ci-audit speed --workflow .github/workflows/free-tests.yml --runs 50

# 5. Live runtime cost & weekly alarm + optional billing CSV
bin/gstack-ci-audit run --days 7 --public-safe
bin/gstack-ci-audit run --billing-csv invoice.csv --offline

# 6. Did a change make CI faster? (5 or more runs on each side)
bin/gstack-ci-audit compare --before 101,102,103,104,105 --after 201,202,203,204,205
```

## Commands

### `static` (default)

Scans every `.github/workflows/*.{yml,yaml}` file and repository CI/VM scripts offline with zero credentials or API calls. Evaluates `CI-01`, `CI-03c`, `CI-04` (paid `>=8 vCPU` + standard PR runners), `CI-05`, `CI-06`, `CI-08`, `CI-09a/c`, `CI-10`, `CI-11`, `CI-12`, and `CI-14` static. Runtime-only `CI-13` is omitted from `static`/`diff`. It also lists [speed leads](#speed-leads-ci-15-to-ci-20) `CI-15`, `CI-16`, `CI-19` and `CI-20`, not measured.

### `diff`

Compares the current checkout against a base git ref to block new CI regressions on pull requests:

- Defaults `--base` to `origin/$GITHUB_BASE_REF` when set, otherwise `origin/HEAD`, pinning all base reads to the resolved commit OID.
- Reads the entire `.gstack/ci-audit.json` (waivers, thresholds, rates, `reuse_jobs`, `speed`, `billing_alert`) **exclusively from `--base`**, so pull requests cannot self-waive or loosen thresholds.
- Fails loudly with exit `2` (`CI_AUDIT_BASE_REF_MISSING`) and the exact single-ref `git fetch` command in shallow clones missing the base ref.
- Lists speed leads only when the change brings them in. They never block.
- Prints a copy-paste JSON waiver escape hatch when new blocking findings require maintainer approval on the base branch.

### `speed` (PR wall-clock critical path, step drill-down, shard skew)

Profiles why PR checks take time using a **two-phase `head_sha` PR collector**:

- **Phase 1 (cheap run-list pass, 2–5 calls, 0 job calls):** Lists recent completed PR runs across declared PR events (`pull_request`, plus `pull_request_target`/`merge_group` only when workflows declare them), never paginating past GitHub's 10-page/1,000-result cap (slicing `created=` backward with `run.id` deduplication). Ranks PR-gating workflows by critical-path impact.
- **Phase 2 (focused job budget):** Concentrates `--max-job-calls` on the top critical-path workflows so long-pole bottlenecks get deep p50/p95 coverage instead of diluting calls across trivial workflows. Passing `--workflow <name|path>` routes directly to the per-workflow runs endpoint.
- **Rolling window ending now:** `--days N` (default `14`) ends at current time so recent CI fixes appear immediately.
- **Compressed v2 disk cache:** Job attempts cache under `jobs:v2:<runId>:<attempt>` as gzipped JSON (16 MB gunzip cap), making repeat runs **0 job API calls** warm.
- **Measurements only, no predictions:** every number is a duration that was observed. v1 does not estimate how many seconds a fix would save, and it does not guess cache hits or misses from step timings.
- **Wall time is PR-wide:** a PR waits for its slowest workflow, so wall time is measured across every workflow run on the same commit, from the first job queued to the last one finished. A sibling workflow that got no job sample still counts, timed from the run list (`timing_only_runs` says how many), so wall time is never understated. `--workflow` narrows the profile to that workflow's PR runs.
- **Critical path:** a job is on the critical path when the commit's last-finishing workflow was waiting on it. This needs the job order, so it is reported only when the workflow file matches the run's commit and the workflow calls no reusable workflow; otherwise the share reads `0%` and only durations are shown. Bottlenecks rank by how often a job was on the critical path, then by active time.

#### API Call Budget Reference (Typical vs Hard Cap)

| Invocation | Typical cold API calls | Hard call cap | Warm repeat (cached v2) | Recommended token |
|---|---:|---:|---:|---|
| `speed --runs 50 --workflow <path>` | ~53 calls (1 attempt, <=100 jobs/run) | list `20`, jobs `150` | **0 job calls** (~2 list calls) | `GITHUB_TOKEN` (1,000/hr) or PAT |
| `speed --runs 100` (default) | ~105 calls (Phase 1 + focused Phase 2) | list `20`, jobs `150` | **0 job calls** (~3–5 list calls) | `gh auth login` / `GH_TOKEN` (5,000/hr) |
| `speed --runs 150` | ~156–225 calls (auto-scaled for reruns) | list `20`, jobs `225` (auto `max(150, 1.5*runs)`) | **0 job calls** (~4–6 list calls) | `gh auth login` / `GH_TOKEN` (5,000/hr) |

#### Annotated Sample `speed` Output

```markdown
# CI Audit Speed & Critical-Path Report

Workflows parsed: 4/4 | Config: worktree | Coverage: exact | Rates as of: 2026-12-01

## PR Speed & Critical Path (acme/app)
Window: 2026-11-24..2026-12-08 | Basis: focused_pr (verified_terminal_gate) | Steps: available | Green runs: 42 across 38 head(s) (excluded: 4 cancelled, 3 failed)
API calls: list=3, jobs=49, remote_workflows=0, cache_hits=0

| Phase | p50 | p95 |
| --- | ---: | ---: |
| Waiting (queue) | 3s | 8s |
| Setup (checkout/cache/install) | 28s | 41s |
| Running (tests/build/lint) | 134s | 189s |
| PR Wall Clock (attempt-1 green) | 165s | 238s |
Rerun rate: 7.1% | Effective commit-to-green p95: 312s

### Ranked Critical-Path Bottlenecks
| # | Job | Workflow | Active p50/p95 | Setup p50 | On Critical Path | Lever |
| ---: | --- | --- | --- | ---: | ---: | --- |
| 1 | test-suite | .github/workflows/ci.yml | 162s / 228s | 28s | 100% of runs | shard job (2x) or split slow tests |

### Slowest Steps (test-suite)
| Step | Bucket | p50 | p95 | Share |
| --- | --- | ---: | ---: | ---: |
| Run integration suite | running | 118s | 164s | 72.8% |
| Install dependencies | install | 19s | 27s | 11.7% |

Queue Wait: PR-gating queue wait is within threshold (p50 3s, p95 8s <= 10s; 0 head(s) above threshold).

CI_AUDIT_SPEED: wall_p50_s=165 wall_p95_s=238 waiting_p95_s=8 runs=42 heads=38 sampling=focused_pr long_pole="test-suite"
CI_AUDIT: status=findings critical=0 high=0 medium=1 unverified=0 coverage=exact rates_as_of=2026-12-01
```

### `run` (live telemetry, weekly alarm, billing CSV & fleet rollup)

Collects unbiased GitHub Actions history with adaptive UTC bisection down to 1 second (never silently stopping at GitHub's 1,000-result query cap or 2,500 `total_count` clamp). Also computes opportunistic PR speed stats at 0 extra API calls (pass `--no-speed` to disable) and writes optional additive PR latency fields (`pr_wall_p50_s`, `pr_wall_p95_s`, `pr_long_pole_job`, `pr_long_pole_p50_s`, `pr_rerun_rate_pct`) into `CiAuditWeeklySnapshot`.

Key options:
- `--repo <owner/name>` — Target GitHub repository (repeatable for multi-repo fleet rollups; fleet rollups keep per-repo speed sections isolated under `speed.per_repo`).
- `--days <N>` / `--since <YYYY-MM-DD>` / `--until <YYYY-MM-DD>` — Audit date window (default: 7 completed UTC days; auto-aligns to CSV dates when `--billing-csv` is passed without explicit bounds).
- `--billing-csv <path>` — Reconcile GitHub Actions Usage CSV, Ubicloud Invoice/Usage CSV, or documented generic CSV (`date,provider,repo,runner_label,minutes,billed_usd`; repeatable). Add `--offline` for 0 API calls.
- `--prior-snapshots <path>` / `--snapshot-out <path>` — Read prior rolling weekly snapshots for `CI-00` and persist updated history.
- `--vms-json <path>` / `--check-ubicloud-vms` / `--keep-file <path>` — Opt-in live ephemeral VM inspection (`CI-09b`).
- `--max-list-calls <N>` / `--max-job-calls <N>` / `--deadline-s <N>` / `--cache-max-mb <N>` / `--no-cache` / `--remote`.

### `cache prune`, `init-config`, and `schema`

```bash
bin/gstack-ci-audit cache prune
bin/gstack-ci-audit init-config
bin/gstack-ci-audit schema
```

In text mode, the last stdout line is always machine-parseable (preceded by `CI_AUDIT_SPEED:` whenever speed profiling ran):

```text
CI_AUDIT_SPEED: wall_p50_s=<N|null> wall_p95_s=<N|null> waiting_p95_s=<N|null> runs=<N> heads=<N> sampling=<focused_pr|opportunistic_run_sample> long_pole="<job>"|null
CI_AUDIT: status=<pass|findings|incomplete> critical=<N> high=<N> medium=<N> unverified=<N> coverage=<exact|lower_bound|static> rates_as_of=<YYYY-MM-DD>
```

### `compare`: did it get faster?

`compare` reads two lists of runs of one workflow and answers **faster**, **no benefit** or **can't tell**. It works for any change, not only for one `/ci-audit` proposed.

```bash
bin/gstack-ci-audit compare --before 101,102,103,104,105 --after 201:1-5 --job e2e
```

A run is a run id; `201:2` is its second attempt and `201:1-5` its first five. `--job` compares one job instead of the whole workflow: with `--job e2e`, the jobs `e2e (1/3)` and `e2e 2` count as its parts, the slowest one is its time and their tests add up. Use it for a job split into shards, where the same test can land in another shard on the next run. `--no-tests` is for workflows that run no tests. Every answer exits `0`; `--json`, `--out` and `--public-safe` work as elsewhere.

**How to get fair runs.** Start at least 5 runs on each side, on the same runner type. Best is the same commit with the old and the new setting; second best is two commits that differ only in the change. Start them alternately (before, after, before, after), so a slow hour hits both sides. Re-running a finished run is fine when all its jobs run again; attempts that re-ran only the failed jobs are left out.

**What it reports:** median and slowest time, wait for a runner, runner minutes, failed runs, tests run and skipped (from the job logs), runner labels, and the jobs that changed most. What the logs or the API don't say reads "not measured". Time is how long at least one job was working, so a wait for a free runner never counts as a change. Only green runs are timed.

**The rule:**

1. Each side needs 5 green runs. With fewer, the answer is "can't tell".
2. A gain counts from 5 seconds or 5% of the old median, whichever is more. Less isn't worth a change that somebody has to maintain.
3. From all before/after pairs it works out the range the real gain lies in, 95% of the time, whatever the shape of the run times (the Mann-Whitney method). **Faster:** the whole range is above zero and the median gain counts. **No benefit:** the range rules out a gain that counts, or the change made it slower. Anything else is "can't tell", with the number of runs that would probably settle it.
4. "Faster" turns into "can't tell" when the after-runs did less or ran elsewhere: fewer tests, more skipped tests, a missing job, a new `continue-on-error`, `|| true`, retry or skip, a longer timeout, more failed runs, other runner labels, or test counts that can't be read. The report names the reason.

In made-up runs without any real change, this calls about 1 in 40 comparisons "faster" by chance. With 5 runs on each side it finds a real 20% gain nine times in ten when runs differ by about 8%, but only four times in ten when they differ by 15%: there, take 10 or more.

**After the answer:** keep what is faster. For "no benefit", take the change back out. For "can't tell", add the runs it asks for, or find out why the runs differ so much.

## Speed leads (`CI-15` to `CI-20`)

A lead is a place that often costs CI time. It is listed apart from findings, never changes the status, the counts or the exit code, and never blocks a pull request. `static` and `diff` list leads as `not measured`; `run` and `speed` put run times next to them and sort the expensive ones first. `speed` samples pull request runs only, so use `run` for workflows that start on a push, a schedule or by hand.

| Lead | Needs run times | What it points at | What it leaves alone |
|---|---|---|---|
| **CI-15** | | A Postgres, MySQL or MariaDB that is thrown away after the job and still waits for the disk at every commit (one lead per repository) | Jobs named after durability, crashes, recovery, replication or speed; databases already relaxed or in memory |
| **CI-16** | | A pull request job that builds a container image with no layers from an earlier build | Builds with a layer cache or `--no-cache`, runners that keep layers themselves, workflows that start only when the image's own files change |
| **CI-17** | yes | An install step that is slow although its job restores a cache for it | Fewer than 8 measured jobs; a single slow one |
| **CI-18** | yes | Pushes to the default branch that run in full although a newer push already waits, from 30 runner minutes in the window | Workflows that deploy, publish or may write to the repository |
| **CI-19** | | A comment, review, label or `workflow_run` job that takes a runner before it checks whether the event concerns it | Jobs with an `if`; jobs that answer every event |
| **CI-20** | | A cache only pull requests save, which no other pull request can read | Keys made for one pull request or commit; runners with their own cache |

Run times decide. A lead tagged `measured` costs enough to try something; `measured, small` doesn't. To silence one for good, waive its fingerprint like a finding's.

For what happens inside a slow test, lint or compile step, see [What to do about a slow CI step](ci-techniques.md).

## Fixing something and proving it

The audit only reports. When you ask `/ci-audit` to fix something, it makes one change per pull request on a branch of its own, compares runs before and after, and puts the numbers in the pull request. It never merges. If the answer is "no benefit", it recommends closing the pull request.

## Known limitations

`speed` reports measured timings and advice, not proof. Check a finding against the cited runs before you act on it in these cases:

- **Mixed outcomes on one commit.** A commit where one workflow passed and a sibling workflow failed still counts as a green sample; only the passed workflow's time is measured.
- **Joins without queue timestamps.** When GitHub returns no queue time for a job, the critical path through a job with several `needs` can name the wrong prerequisite.
- **Re-dispatched commits.** Sample floors count distinct commits, but percentiles count runs, so a commit dispatched many times weighs more than one dispatched once.
- **`--workflow` on a remote repository.** Every workflow file is downloaded before the selector applies, so one malformed file that you did not select fails the profile.
- **Jobs with no step data.** Setup time reads as about 0s and the sharding cost delta as $0; treat both as unknown.
- **Cache step order (`CI-14`).** A cache restore anywhere in the job counts, even one placed after the install or guarded by a non-PR `if:`.
- **`needs.*.result` (`CI-12`).** A job whose `if:` reads its prerequisites only through `needs.*.result` is reported as having a removable dependency.
- **Workflow paths that differ only by case.** With both `Build.yml` and `build.yml` present, `--workflow` can select the other file.
- **`distinct_heads` includes excluded runs.** `speed.distinct_heads` counts every non-ignored sampled commit (including failed, cancelled, and fast-path runs), while `speed.status` checks green attempt-1 commits in the primary cohort (`full_suite` when it meets `min_speed_samples`, otherwise all green attempt-1 runs including `fast_path`) against `min_speed_samples`, so a report can show `status: "insufficient_samples"` even when `distinct_heads` meets the floor, or `status: "ok"` using fast-path commits when `full_suite` alone falls short.
- **Shard skew across non-overlapping runs (`CI-13`).** Shard medians are computed per shard label over the whole window rather than paired per run, so shards renamed mid-window or conditional shards that ran on different PRs can be compared against each other.
- **`ignore_workflows` still consumes the run-list budget.** Ignored workflows are filtered out after the repo-wide run list is fetched, so a high-volume ignored workflow can crowd out other workflows unless you pass `--workflow` or raise `--runs`.
- **Fleet snapshots when only one repository has PR runs.** In a multi-repo `run`, if only one repository has PR runs in the window, top-level `speed` and the weekly snapshot record that repository's PR latency instead of leaving fleet-wide percentiles `null`.
- **Conditional cache saves (`CI-14`).** Cache-save share divides by PR runs where that cache step executed rather than all green PR runs of the job, so a conditional cache step that rarely runs but always uploads when it does can still trigger a save-tax finding once it meets the sample floor.
- **Fast-install suppression counts runs, not commits (`CI-14`).** Suppressing a static `CI-14` finding for fast (<15s) observed installs checks the number of green runs rather than distinct commits, so repeated fast runs of the same commit can satisfy the sample floor.
- **Expired waivers on advisory `CI-14` leads.** Advisory `CI-14` restore leads (`status: "candidate"`) never trigger `--fail-on` and do not need waivers; adding a time-limited waiver that later expires changes the finding's status to `expired_waiver`, which does count toward `--fail-on`.
- **Unscoped waivers in multi-repo runs.** In a multi-repo `run`, legacy unscoped waivers from the local checkout's `.gstack/ci-audit.json` apply only to that checkout's own GitHub repository (inferred from a GitHub `origin` URL, and disabled under `--remote`). Explicit `--config` files in multi-repo runs require repo-scoped fingerprints (`CI-10:owner/repo:...`) to waive repo-scoped findings.

- **Leads read text, not intent (`CI-15` to `CI-20`).** A database started by a program rather than by the workflow or a script it calls is not seen, nor is an image cache set up inside a script of another repository. `CI-17` and `CI-20` rest on fixtures and one case of our own: we found no open case in the repositories we tried them on.
- **`compare` counts tests from logs.** It knows the summaries of bun, Jest, Vitest, Pytest, unittest, Cargo, nextest, RSpec, Minitest, Maven, .NET, PHPUnit, Playwright, Mocha, Node and Go. With another runner, "faster" becomes "can't tell" unless you pass `--no-tests` and check the tests yourself. Without `go test -v`, Go counts packages, not tests.
- **`compare` sees skips and retries only in the change between two commits.** When each side mixes several commits, it compares the last of each.

## All 15 finding checks (`CI-00`..`CI-14`)

| Check | Mode | What it catches | Honesty & safety guard |
|---|---|---|---|
| **CI-00** | Runtime | Weekly runner-minute or spend jump (`>=+25%` vs median of last 4 persisted snapshots) | Labeled `estimated_minutes_only` without billing CSV; guarded by 95% CI half-width |
| **CI-01** | Static + CSV | Explicit premium/`>=32 vCPU` labels and billed effective `$/min` divergence (`>=1.15x`) | Compares strictly against `rates.json`/config; `unverified` without CSV |
| **CI-02** | Runtime | Redundant same-workflow full CI dispatches per merged PR (`>1.5x`, floor `>=5` PRs) | Same-workflow duplicates only; joins via PR number, head repo+branch, `merge_commit_sha` |
| **CI-03a/b/c** | Static + Runtime | Low CI-reuse hit rate (`<70%`), 10 GB cache churn, and volatile cache write keys | Configurable `reuse_jobs`; `not_applicable` when repo has no reuse jobs |
| **CI-04** | Static + Runtime | Sleeps/soaks/unbounded polls on paid `>=8 vCPU` runners (`high`) and standard PR runners (`medium`) | Dynamic `runs-on` marked `unverified_dynamic` offline, resolved via runtime `job.labels` |
| **CI-05** | Static + Runtime | Public-repo paid workflows eligible for free standard GitHub runners | Standard GitHub SKUs only; private repos never told `ubuntu-latest` is free |
| **CI-06** | Static + Runtime | Missing/broken PR `concurrency: cancel-in-progress` and active overlapping PR runs | Accepts dynamic PR expressions, `workflow_call`, `merge_group`, deploy/release protection |
| **CI-07** | Runtime | `>15%` failed or cancelled runner-minute waste per workflow (floor `>=5` runs, `>=30` min) | Separates observed failed execution from avoidable cancel/repeat waste |
| **CI-08** | Static | CI/billing scripts (excluding `test/**`) with silent pagination caps or silent `$0.00` catches | Preserves duplicate calls per function; `unavailable: no_local_checkout` on remote repos |
| **CI-09a/b/c** | Static + Opt-in | Ephemeral VM defaults (`>8 vCPU`), disabled GC, excessive TTL (`>24h`), aged VMs, stale alert attestation | Opt-in live VM check is CLI-only (zero repo-config commands) |
| **CI-10** | Static + Diff + Speed + Run | PR-gating `actions/checkout` using `fetch-depth: 0` without partial-clone filter | Detects offline full-blob readers (`gstack-ci-audit diff`, `gitleaks`, `GIT_NO_LAZY_FETCH=1`) and recommends shallow single-ref fetch instead of `filter: blob:none` |
| **CI-11** | Static + Diff + Speed + Run | Non-reusable job missing `timeout-minutes` or setting `""` / `<= 0` | `high` on paid/non-standard runners, `medium` on standard free runners; accepts `${{ ... }}` expressions |
| **CI-12** | Static + Diff + Speed + Run | PR-gating pure lint/format/typecheck job serialized behind heavy build/test via `needs:` | Scans `needs.*.outputs`, `needs.*.result`, `toJSON(needs)`, and `download-artifact`; notes GitHub's implicit `if: success()` skip/failure gating |
| **CI-13** | Speed + Run | Unsharded PR long-pole job (`p50 > 90s`) or explicit-axis shard skew (`>1.5x` & `>=15s` tail) | Requires `>=5` green attempt-1 PR commits (one commit is one sample however many workflows ran on it or how often it was re-run); `high` only for severe skew or a long pole measured on the critical path; abstains on Node/Python version matrices unless explicit shard axis or `speed.shard_groups`, and only compares shards that share every other matrix value (Node 20 shards are never compared with Node 22 shards); never enters `SavingsAttributor` |
| **CI-14** | Static + Diff + Speed + Run | Uncached non-fast PR installs, or a PR-blocking cache-save tax (`>=15s`) | Statically exempts `bun`/`uv`/`RUNNER_TEMP`, and only counts a cache that holds that installer's own files (a browser cache does not cover `npm ci`); runtime reports measured restore and save durations only: step timings cannot show a cache hit or miss, so there is no hit rate and no verdict on whether a cache pays for itself, and a slow restore stays a non-blocking `candidate` lead |

Every cost savings estimate uses single-cause per-`job_attempt_id` precedence so `deduplicated_savings <= observed_total`.

## Copy-Paste YAML Recipes

### `CI-10`: Shallow checkout + single-ref base fetch (offline-diff safe)

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 1
    persist-credentials: false
- name: Fetch PR base ref
  env:
    GH_TOKEN: ${{ github.token }}
  run: |
    # persist-credentials: false leaves no token in the checkout, so this one fetch carries its own.
    # Without it the fetch fails on a private repository.
    GIT_CONFIG_COUNT=1 \
    GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL}/.extraheader" \
    GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 | tr -d '\n')" \
      git fetch --no-tags --depth=1 origin "refs/heads/${GITHUB_BASE_REF}:refs/remotes/origin/${GITHUB_BASE_REF}"
```

### `CI-11`: Explicit job timeout

```yaml
jobs:
  test:
    runs-on: ubuntu-24.04
    timeout-minutes: 15
```

### `CI-12`: Parallelize independent lint/typecheck from build/test

```yaml
jobs:
  lint:
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    # Remove unnecessary `needs: [build]` when lint reads only checked-out source.
```

### `CI-13`: Explicit-axis test sharding

```yaml
jobs:
  test:
    name: test (shard ${{ matrix.shard }}/4)
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2, 3, 4]
```

When the shards exist and are uneven, more of them won't help: [split them by recorded test time](ci-techniques.md#split-shards-by-recorded-time).

### `CI-14`: Lockfile-keyed cache + restore-only on PRs

```yaml
- uses: actions/setup-node@v4
  with:
    node-version: 24
    cache: npm
# Or for large custom caches, restore on PRs and save only on main:
- uses: actions/cache/restore@v4
  id: deps-cache
  with:
    path: ~/.cache/deps
    key: deps-${{ runner.os }}-${{ hashFiles('**/lockfile') }}
- if: github.ref == 'refs/heads/main' && steps.deps-cache.outputs.cache-hit != 'true'
  uses: actions/cache/save@v4
  with:
    path: ~/.cache/deps
    key: deps-${{ runner.os }}-${{ hashFiles('**/lockfile') }}
```

### `CI-15`: A throwaway database without crash protection

Only for a database nobody reads after the job. Never for tests of durability, crash recovery or database speed.

```yaml
services:
  postgres:
    image: postgres:17
    command: postgres -c fsync=off -c synchronous_commit=off -c full_page_writes=off
steps:
  - run: psql "$DATABASE_URL" -Atc 'SHOW fsync' | grep -qx off   # proves it took effect
```

GitHub.com accepts `command` for service containers since April 2026. On an older GitHub Enterprise Server, set it in the first step, as a superuser:

```bash
psql "$DATABASE_URL" -c 'ALTER SYSTEM SET fsync = off' -c 'ALTER SYSTEM SET synchronous_commit = off' \
  -c 'ALTER SYSTEM SET full_page_writes = off' -c 'SELECT pg_reload_conf()'
```

MySQL and MariaDB, as root: `SET GLOBAL innodb_flush_log_at_trx_commit = 0; SET GLOBAL sync_binlog = 0;`. It shortens suites that write a lot and does nothing for the others.

### `CI-16`: Image layers from an earlier build

```yaml
- uses: docker/setup-buildx-action@v3
- uses: docker/build-push-action@v6
  with:
    context: .
    load: true
    tags: app:ci
    cache-from: type=gha,scope=app
    # Pull requests read; the default branch writes the layers they read.
    cache-to: ${{ github.event_name == 'push' && 'type=gha,scope=app,mode=max' || '' }}
```

The pull request's own code still goes in with `COPY` and is built in this run. Put slow layers that rarely change before that `COPY`, and a commit or date `ARG` after them. Pass secrets with `--secret`, never as `ARG` or `COPY`: the cache keeps every layer. The workflow has to run on pushes to the default branch too. Above a few GB, loading the cache can take longer than the build.

### `CI-18`: Newer pushes replace waiting ones

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

GitHub finishes the run that is working, keeps the newest waiting one and drops those in between. Not every commit gets a result of its own any more, so keep per-commit runs where a release or a rule needs them, and never do this to a workflow that deploys.

### `CI-19`: Filter the event before a runner starts

```yaml
jobs:
  deploy:
    if: github.event.issue.pull_request && startsWith(github.event.comment.body, '/deploy')
```

The `if` only filters. Whether the person may deploy is still checked in the job.

### `CI-20`: The default branch saves, pull requests read

The restore and save steps under `CI-14` do this. The saving job must run on a push to the default branch or on a schedule.

## Config Overrides (`.gstack/ci-audit.json`)

Optional speed thresholds and overrides:

```json
{
  "schema_version": 1,
  "thresholds": {
    "long_pole_unsharded_p50_s": 90,
    "shard_skew_max": 1.5,
    "shard_skew_min_tail_s": 15,
    "min_speed_samples": 5,
    "cache_overhead_min_s": 15,
    "cache_save_pr_max_s": 15,
    "queue_wait_p95_max_s": 10
  },
  "speed": {
    "ignore_workflows": [".github/workflows/ci-audit-weekly.yml"],
    "setup_step_patterns": ["^Hydrate custom toolchain$"],
    "shard_groups": {
      "e2e-shards": ["e2e-alpha", "e2e-beta", "e2e-gamma"]
    }
  }
}
```

`setup_step_patterns` entries are step names, not regular expressions: plain text, matched case-insensitively, with an optional `^` at the start, an optional `$` at the end, and `*` for "any text". `Hydrate` matches any step containing that word, `^Hydrate*toolchain$` matches the whole name, and anything using `\ ( ) [ ] { } + ? |` or `.*` is rejected when the config loads. A matching step counts as setup time even if its name looks like a build or test step.

## Weekly Automation & Downstream Repo Templates

- On `garrytan/gstack`, `.github/workflows/ci-audit-weekly.yml` runs every Monday at 11:00 UTC on free `ubuntu-24.04` with `--public-safe`, minimal permissions, and bot-authored (`author:app/github-actions`) tracking-issue upsert carrying the rolling weekly snapshot.
- For any other repository, copy the self-contained templates and pin `GSTACK_REF` to a gstack release tag or 40-char commit SHA:
  - `ci-audit/templates/ci-audit-weekly.yml` (weekly alarm & runtime diagnosis)
  - `ci-audit/templates/ci-audit-pr.yml` (pre-merge regression diff guard using shallow `fetch-depth: 1` + single-ref base fetch)

## Pre-Merge Self-Test Ratchet

In shallow depth-1 CI suites (where `origin/main` is not fetched), commit a baseline fingerprint ratchet and run `gstack-ci-audit static --no-config --no-waivers --json` inside your unit test suite (see `test/ci-audit-self.test.ts` and `test/fixtures/ci-audit/baseline.json`).

## Exit Codes

| Exit code | Meaning |
|---|---|
| `0` | Pass (complete run with zero findings `>= --fail-on`; `--allow-partial` converts exit `4` into the normal `0`/`1` verdict) |
| `1` | Findings meeting or exceeding `--fail-on` (speed leads, advisory `CI-14` `candidate` leads and `unverified_dynamic` findings never trigger `--fail-on`) |
| `2` | Input error (bad arguments, disallowed flag for subcommand, unknown/ambiguous `--workflow`, invalid `--repo`, coincident `--out`/`--markdown-out`, invalid config/CSV, missing base ref, unsafe path) |
| `3` | Dependency or GitHub API error (missing `gh`/`GH_TOKEN`/`GITHUB_TOKEN`, 401 auth, 404 repo access, low rate limit, non-retryable or malformed 2xx API error) |
| `4` | Incomplete or truncated coverage (`CI_AUDIT_TRUNCATED` or `CI_AUDIT_INCOMPLETE`) |
| `70` | Unexpected internal error (emits safe `incident_id` and redacted trace under `$GSTACK_STATE_ROOT/projects/<slug>/ci-audit/error-*.log`) |
