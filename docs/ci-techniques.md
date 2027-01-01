# What to do about a slow CI step

[`/ci-audit`](ci-audit.md) finds what workflow files and run times can show. It can't see why a test step takes eight minutes. This page is for that: ways to make the work inside a step shorter, each with how to recognize it, how to check that it applies, and when to leave it alone. Open it when a slow step needs it; nobody has to read it from top to bottom.

Three rules go for all of them:

1. **Measure inside the step first.** Every test runner can list its slowest tests, and a profiler shows whether the step computes or waits. Pick the technique that matches what you see.
2. **One change at a time, compared before and after** with [`gstack-ci-audit compare`](ci-audit.md#compare-did-it-get-faster). "No benefit" means take it back out.
3. **Someone else's saving is not a forecast for you.** This page names no expected gains for that reason.

| What you see | Look at |
|---|---|
| Every test file first migrates its own database | [Copy a migrated database](#copy-a-migrated-database-per-test-file) |
| The time between tests is as long as the tests | [Empty the tables with one statement](#empty-the-tables-with-one-statement) |
| The profile is full of route, model or container setup | [Build the app once per test process](#build-the-app-or-the-binary-once-per-test-process) |
| Tests end, and the process hangs for a few seconds | [Turn off trace exporters](#turn-off-trace-exporters-in-tests) |
| Low CPU while tests run | [Shorten production waits](#shorten-the-production-waits-tests-reach), [Run independent Go tests in parallel](#run-independent-go-tests-in-parallel) |
| Type check or lint is the longest job | [Use a native checker](#use-a-native-type-checker-or-linter) |
| The same code compiles from nothing in every run | [Keep the compiler's cache](#keep-the-compilers-cache-between-runs) |
| One shard ends long after the others | [Split shards by recorded time](#split-shards-by-recorded-time) |
| A small change runs every test | [Run only the tests a change can reach](#run-only-the-tests-a-change-can-reach) |
| Cache steps take long, and the cache keeps filling up | [Save caches where others can read them](#save-caches-where-others-can-read-them) |
| Summary jobs install tools, or run on after a cancel | [Keep gate jobs small](#keep-gate-jobs-small) |

## Databases in tests

First see whether the database still waits for the disk after every commit (`CI-15`, [recipe](ci-audit.md#ci-15-a-throwaway-database-without-crash-protection)). It is the smaller change, and it makes the next two matter less. Measure it too: on GBrain's end-to-end tests (8 runs before, 5 after) the slowest test shard gained between 8 and 40 seconds of 9m27s, too little to count. The whole workflow was "can't tell", because another job sets its time and swings by minutes from run to run.

### Copy a migrated database per test file

- **Symptom:** each test file, worker or shard runs all migrations before its first test.
- **Confirm:** time the migrations once and multiply by how often a run starts them. The log usually shows it.
- **Change:** migrate one database at the start of the job, then give each file a copy: in Postgres `CREATE DATABASE test_7 TEMPLATE migrated`. Nobody may be connected to `migrated` while it is copied. For a large template, try `STRATEGY = FILE_COPY` (Postgres 15 and later) too. SQLite: copy the file.
- **Not when:** the tests are about the migrations. Keep at least one test that runs all of them from an empty database. With few files the copies can cost more than they save.

### Empty the tables with one statement

- **Symptom:** a `TRUNCATE`, or a framework's "flush", runs after every test.
- **Confirm:** log slow statements for one run, or time the cleanup hook. In Postgres `TRUNCATE` gives every table a new file, so it costs the same for three rows as for a million.
- **Change:** roll back a transaction per test where the code allows it. Where it doesn't, delete from all tables in one statement: `WITH a AS (DELETE FROM line_items), b AS (DELETE FROM orders) DELETE FROM users`.
- **Not when:** tests leave many rows behind (`TRUNCATE` wins there) or depend on ids starting at 1: `DELETE` doesn't reset sequences.

## Work repeated inside the test process

### Build the app or the binary once per test process

- **Symptom:** every test creates the whole web app, or compiles the command-line tool it is about to call.
- **Confirm:** a CPU profile of one test file shows routes, schemas, dependency injection or the compiler near the top.
- **Change:** build the parts that never change once per process (routes, schemas, the compiled binary) and hand them to each test. What a test changes, such as settings, users or a fake clock, is still created fresh.
- **Not when:** tests change the shared part. Run the suite in random order a few times before you trust it: shared state shows up as tests that fail only in some orders.

### Turn off trace exporters in tests

- **Symptom:** the process stays for seconds after the last test, or logs failed connections to a collector.
- **Confirm:** run one test file with the exporter off and compare.
- **Change:** in the test environment `OTEL_SDK_DISABLED=true`, or `OTEL_TRACES_EXPORTER=none` where the code needs a tracer. Other libraries have their own switch.
- **Not when:** a test checks that traces are sent. Give that one an in-memory exporter.

### Shorten the production waits tests reach

- **Symptom:** slow tests, idle CPU. The code under test polls, backs off, debounces or waits out a grace period in real seconds.
- **Confirm:** list the ten slowest tests and look for intervals and timeouts in the code they call, not only for sleeps in the tests.
- **Change:** make the interval a parameter with today's value as its default, and pass a short one in the test. Or use the test framework's fake clock.
- **Not when:** the wait is what the test is about. Never change the value production uses, and don't shorten timeouts that guard against slow machines: that makes tests fail at random.

### Run independent Go tests in parallel

- **Symptom:** one package takes most of the time and uses one core.
- **Confirm:** `go test -json` shows tests that wait one after another, and none calls `t.Parallel()`.
- **Change:** `t.Parallel()` in tests and subtests that own their server, folder and configuration. Pass settings explicitly: `t.Setenv` and `t.Chdir` refuse parallel tests. Run them with `-race -count=10` before you rely on it.
- **Not when:** tests share a port, a database or a global variable. On a two-core runner, tests that compute gain little; those that wait gain.

## Checking and compiling

### Use a native type checker or linter

- **Symptom:** type check, lint or formatting is the job everyone waits for.
- **Confirm:** run the old and the new tool on the same commits, including some with known errors, and compare what they report.
- **Change:** TypeScript's native compiler, Biome or Oxlint for JavaScript, Ruff for Python. Keep the old tool only for rules the new one lacks, and only on the files those rules concern.
- **Not when:** the new tool misses errors the old one finds and you rely on them. Missing errors is not a speedup. If the job isn't the last to finish, nobody waits less.

### Keep the compiler's cache between runs

- **Symptom:** every run compiles the same dependencies and unchanged files again.
- **Confirm:** run the build twice in one job. If the second pass is much faster, the cache works and only doesn't survive the job.
- **Change:** store the tool's own cache: `ccache` or `sccache` for C, C++ and Rust, `GOCACHE` for Go, the build cache of Gradle, Bazel, Turborepo or Nx, `.tsbuildinfo` for TypeScript. A GitHub cache never changes once saved, so give each save a key of its own and restore by prefix:

  ```yaml
  - uses: actions/cache/restore@v4
    id: compiler
    with:
      path: ~/.cache/ccache
      key: ccache-${{ runner.os }}-${{ github.sha }}
      restore-keys: ccache-${{ runner.os }}-
  # after the build, on the default branch only
  - if: github.ref == format('refs/heads/{0}', github.event.repository.default_branch)
    uses: actions/cache/save@v4
    with:
      path: ~/.cache/ccache
      key: ccache-${{ runner.os }}-${{ github.sha }}
  ```

- **Not when:** restoring takes longer than compiling, which is common for caches over a gigabyte. The team behind Sentry writes about one image in [its workflow](https://github.com/getsentry/sentry/blob/master/.github/workflows/self-hosted.yml): "Restoring cached layers is slower than rebuilding them here." Never fill a release build's cache from a pull request.

## Which tests run where

### Split shards by recorded time

- **Symptom:** `CI-13` reports uneven shards, or one shard regularly ends long after the rest.
- **Confirm:** compare the shards' times in several runs. If the same one is always last, the split is the reason; if it changes, look for a flaky or slow test.
- **Change:** save how long each test file took, sort the files longest first, and give each to the shard with the least time so far. `pytest-split` does this; Jest and Vitest accept a sequencer of your own; Knapsack covers several languages. Refresh the times from the default branch, and give new files an average time.
- **Not when:** one file alone is longer than a fair share; split that file first. More shards also repeat checkout and install each time: below a few minutes per shard you mostly buy setup.

### Run only the tests a change can reach

- **Symptom:** a change to one page runs every test.
- **Confirm before you build anything:** take your last 40 merged pull requests and compute what the selection would have picked. We did this on [GBrain](https://github.com/garrytan/gbrain): its selection picked every end-to-end file on 40 of 40, because nearly every change touched a file that all of them load. Selection would have saved nothing there.
- **Change:** use the tool that knows your imports: `vitest --changed`, `jest --changedSince`, `nx affected`, `turbo --filter`, `bazel`, `pytest-testmon`. Files no test imports, such as the lockfile, configuration, generated code and workflows, must run everything. Run the full suite on the default branch or in the merge queue.
- **Not when:** most changes still select nearly everything, or nothing runs the full suite before a release. `compare` will answer "can't tell" here because fewer tests ran, and that is right: whether the ones left out matter is your decision, not a speedup it can prove.

## Around the tests

### Save caches where others can read them

- **Symptom:** cache steps near the end of pull request jobs take long, or the repository is at its cache limit and useful entries disappear (`CI-03b`).
- **Confirm:** the repository's Actions → Caches page shows who saved what. A pull request reads its own caches and those of its base and default branch, never another pull request's.
- **Change:** pull requests restore, the default branch saves (the YAML above).
- **Not when:** pull requests stay open for days with many pushes and change what the cache holds; then their own copy pays for itself.

### Keep gate jobs small

- **Symptom:** a summary job checks out code and installs tools before it looks at whether the other jobs passed, or still takes runners after a run was cancelled because its condition is `always()`.
- **Confirm:** add up the minutes of these jobs over a week. We measured both on GBrain and dropped the check we had written for them: jobs that ran on after a cancel cost 1.0 to 1.6 runner minutes in a whole sample of runs, and in twelve repositories we found no gate job where preparing first was clearly a waste.
- **Change:** read `needs.*.result` in the first step. Use `if: ${{ !cancelled() }}` in place of `always()` when nothing has to be cleaned up.
- **Not when:** the job removes machines or other things that cost money; that one must run after a cancel too. If the gate is a required check, cancel a run on a test pull request first and look at how GitHub counts it: a skipped job can count as passed.

## Where this comes from

Many of these ideas were collected by others, and their pages show real code for most of them:

- StarSling, [CI playbook: Ramp](https://starsling.dev/ci-playbooks/ramp.md) and [CI playbook: OpenClaw](https://starsling.dev/ci-playbooks/openclaw.md)
- Pontus Abrahamsson, [How we made our CI 3x faster](https://glass.ramp.com/news/how-we-made-our-ci-3x-faster)
- Vincent Koc, [on cutting OpenClaw's CI cost](https://vincent.build/openclaw-ci-cost-reduction/)

The text here is our own, and so are the three results from GBrain.
