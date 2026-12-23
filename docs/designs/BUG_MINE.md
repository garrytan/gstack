# `gstack-bug-mine` — Git Bug-Fix Miner & Revert-Mutation Property Test Verifier

## Overview

`bin/gstack-bug-mine` is a standalone, zero-dependency CLI for turning historical bugs into verified property-based regression tests. It answers three questions deterministically without mutating the user's working tree:

1. **Where do bugs keep recurring?** (`mine`) — scans git history for bug-fix commits, filters out merge/docs/lockfile/test-only noise, and ranks candidates by file recurrence and locality.
2. **What property-based testing tools are already available?** (`detect-pbt`) — statically inspects repository manifests (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `pom.xml`, `build.gradle`, `mix.exs`, `Gemfile`, `*.cabal`) without executing repository code.
3. **Does a candidate property test actually catch the historical bug?** (`verify`) — runs the candidate test at current `HEAD` and again after reverse-applying only the commit's production-file hunks inside an isolated detached scratch `git worktree`.

## Subcommands

### 1. `gstack-bug-mine mine` (alias: `list`)

Scans non-merge git commits and ranks bug-fix candidates most suitable for property-based tests.

```bash
gstack-bug-mine mine [--repo <dir>] [--since <date|ref>] [--limit <n>] [--max-commits <n>] [--path <path>...] [--include-test-only] [--json]
```

- **Commit matching:** Detects conventional `fix:` commits, reverts (`Revert ...` or `This reverts commit ...`), explicit bug/regression/crash/race/leak keywords, and `fixes #N` issue references. Commits with non-fix conventional prefixes (`feat:`, `docs:`, `chore:`, `refactor:`, `ci:`, `build:`, `style:`, `test:`) are excluded unless they explicitly reference a bug, regression, crash, or revert. Merge commits and release version bumps are excluded.
- **File categorization:** Separates each commit's touched files into `production`, `test`, and `noise` (docs, lockfiles, images, CI config). Commits touching zero production files are excluded by default.
- **Ranking:** Scores each candidate deterministically from:
  - **Recurrence:** repeated bug fixes to the same production file (`maxFileBugFixes * 25`) and module (`min(avgModuleBugFixes, 10) * 5`).
  - **Locality:** surgical fixes touching 1 file (`+30`), 2–3 files (`+20`), or 4–6 files (`+10`).
  - **Production diff size:** focused diffs of `<= 50` lines (`+20`), `<= 150` (`+15`), or `<= 400` (`+8`) based on production lines only (large accompanying regression tests are never penalized).
  - **Signal & testability bonuses:** `+10` for strong bug signals (`fix:`, `revert`, explicit bug keyword), `+5` when the fix included tests.

### 2. `gstack-bug-mine detect-pbt` (alias: `detect`)

Statically inspects repository manifests to identify installed property-based testing libraries, suggested test runner commands, and install hints for ecosystems without a PBT library yet.

```bash
gstack-bug-mine detect-pbt [--repo <dir>] [--json]
```

Supported ecosystems:
- **JavaScript / TypeScript** (`package.json`): `fast-check`, `@fast-check/vitest`, `@fast-check/jest`, `@fast-check/ava`, `jsverify`, `testcheck`; runners: `vitest`, `jest`, `bun test`, `mocha`, `npm/pnpm/yarn test`, `node --test`.
- **Python** (`pyproject.toml`, `requirements*.txt`, `setup.cfg`, `Pipfile`): `hypothesis`; runners: `pytest`, `python3 -m unittest`.
- **Rust** (`Cargo.toml`): `proptest`, `quickcheck`, `bolero`, `arbtest`; runner: `cargo test`.
- **Go** (`go.mod`): `pgregory.net/rapid`, `gopter`, plus Go stdlib `testing/quick`; runner: `go test ./...`.
- **JVM** (`pom.xml`, `build.gradle`, `build.gradle.kts`): `jqwik`, `junit-quickcheck`, `kotest-property`, `scalacheck`.
- **Elixir** (`mix.exs`): `stream_data`, `propcheck`.
- **Ruby** (`Gemfile`): `rantly`, `prop_check`.
- **Haskell** (`*.cabal`, `package.yaml`): `QuickCheck`, `hedgehog`.

### 3. `gstack-bug-mine verify`

Proves a candidate test catches a historical bug via revert-mutation testing inside a temporary detached `git worktree`.

```bash
gstack-bug-mine verify --commit <sha> --test-cmd "<cmd>" [--repo <dir>] [--timeout <s>] [--timeout-is-failure] [--json]
gstack-bug-mine verify --commit <sha> --test-file <path> [--repo <dir>] [--timeout <s>] [--json]
gstack-bug-mine verify --commit <sha> [--repo <dir>] -- <executable> [args...]
```

Execution lifecycle:
1. Validates `--commit` (must resolve to a single-parent, non-merge commit) and splits its changed files into production vs test/noise files (the explicitly named `--test-file` is always excluded from reversion).
2. Generates a lossless raw-byte production-only patch using `git --literal-pathspecs diff --binary --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ <parent> <commit> -- <prod-files>` with `color.diff=false` and `diff.noprefix=false` pinned.
3. Creates a detached scratch `git worktree` at `HEAD` under `os.tmpdir()` with repository hooks disabled (`-c core.hooksPath=<empty-dir>`) and repository-local `GIT_DIR`/`GIT_WORK_TREE` environment overrides cleared. If the candidate test file is untracked or modified in the user's working tree, it is copied into the scratch worktree (preserving native path containment before any filesystem write and rebasing repo-local absolute paths). If `node_modules` exists, a scratch `node_modules` directory links third-party entries while skipping cache directories (`.cache`, `.vite`, `.turbo`, `.parcel-cache`) and remapping workspace package symlinks into the scratch worktree.
4. Runs the test command inside its own detached process group at clean `HEAD` with a bounded timeout (default `60s`), isolated per-run `XDG_CACHE_HOME`/`TMPDIR`, `PYTHONDONTWRITEBYTECODE=1`, and `PYTHONPATH` prepended with the worktree's `src/` (when present) and root so Python editable installs import from the scratch worktree. Reaps the detached process group on completion, timeout, or signal. If `HEAD` fails, stops immediately with `HEAD_FAILED`.
5. Resets the scratch worktree (`git reset --hard HEAD` and `git clean -ffdx`, preserving linked `node_modules` while clearing scratch caches) and re-syncs candidate test files so files created during the `HEAD` run cannot leak into the reverted run, then checks reverse-application with `git apply --reverse --check --whitespace=nowarn`. If modern code has drifted too far to revert cleanly, reports `APPLY_CONFLICT` cleanly instead of forcing a broken state.
6. Reverse-applies only the production-file hunks (`git apply --reverse`) and re-runs the test command in a fresh cache directory, killing the full process group on completion, timeout, or buffer overflow (`>16 MiB`).
7. Unlinks scratch `node_modules` entries and removes only this invocation's owned worktree registration and temp directory in `finally` (never calling repo-wide `git worktree prune`).

#### Verdicts & Exit Codes

| Verdict | Exit code | Meaning |
| --- | --- | --- |
| `VERIFIED` | `0` | Passed at `HEAD` and failed with a test/runtime failure on the reverted production hunks. |
| `WEAK_TEST` | `1` | Passed at `HEAD` and still passed on the reverted buggy state (does not catch the bug). |
| `HEAD_FAILED` | `1` | Failed at current `HEAD` before reverting. |
| `APPLY_CONFLICT` | `1` | Commit's production hunks did not reverse-apply cleanly on current `HEAD`. |
| `REVERT_BUILD_ERROR` | `1` | Reverted state failed to compile, parse, import, or collect tests rather than failing a test assertion. |
| `TIMEOUT` | `1` | Test exceeded `--timeout` (use `--timeout-is-failure` when verifying infinite-loop fixes). |
| `RUNNER_ERROR` | `1` | Test executable could not be launched (for example, `ENOENT`). |
| `NO_PROD_CHANGES` / `NO_PARENT_COMMIT` / `MERGE_COMMIT` | `1` | Commit has no revertible production hunks. |
| Usage error | `2` | Invalid flags, shell metacharacters in `--test-cmd`, missing commit, or invalid repository. |

## Safety & Isolation Guarantees

- **Zero third-party dependencies:** Uses only Node/Bun built-in modules and `lib/spawn-sync.ts`.
- **Zero shell injection:** Every subprocess uses array-based `spawnSync` (`shell: false`). `--test-cmd` is tokenized directly into `argv` and rejects shell metacharacters (`;`, `|`, `&`, `<`, `>`, `` ` ``, `$(`, newlines); callers with complex arguments can pass `-- <executable> [args...]`. Git refs reject leading `-` flags and pathspecs always follow `--`.
- **Zero working-tree mutation:** All reversion and test execution happen inside an isolated scratch `git worktree` under `os.tmpdir()` cleaned up inside `finally`.
- **Dotenv / config isolation:** `bin/gstack-bug-mine` uses `#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null` so an audited repository's `.env` or `bunfig.toml` cannot hijack the CLI.

### Isolation boundaries & known caveats

- **Third-party `node_modules` links assume read-only test runners:** `verify` links third-party packages from the repository's `node_modules/` into the scratch worktree (skipping `.cache`, `.vite`, `.turbo`, `.parcel-cache` and remapping workspace package symlinks into the scratch worktree). If a test setup hook writes directly into a third-party package directory inside `node_modules/` (for example, regenerating an ORM client inside `node_modules/.prisma/client`), disable or redirect in-place dependency codegen before running `verify`.
- **Single-shot property runs without cross-run seed replay:** `verify` executes the test command once on `HEAD` and once on the reverted worktree without extracting framework-specific random seeds or replaying a counterexample across arms. If a property test has an intermittent pre-existing failure, pass a fixed seed flag via `--test-cmd` to eliminate random sampling variance.

## Module Layout

- `bin/gstack-bug-mine` — Executable Bun CLI shim.
- `lib/bug-mine.ts` — CLI argument parser, output formatters, and public exports.
- `lib/bug-mine-classify.ts` — Pure file categorization, bug-fix signal matching, and locality/recurrence ranking.
- `lib/bug-mine-git.ts` — Safe git subprocess helpers and NUL-delimited `git log --numstat -z` history mining.
- `lib/bug-mine-pbt.ts` — Static manifest inspection for PBT libraries and test runners.
- `lib/bug-mine-verify.ts` — Safe argv tokenizer, failure classifier, and revert-mutation verification orchestration.
- `lib/bug-mine-worktree.ts` — Isolated scratch git worktree lifecycle, workspace-aware `node_modules` linking, symlink-safe test sync, and process-group execution.
