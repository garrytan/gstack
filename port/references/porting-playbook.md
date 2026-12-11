# Large-Scale Porting Playbook

Practical engineering discipline for migrating a live codebase to a new language, runtime, or storage engine against a reference implementation without unreviewable PRs or silent trunk drift.

## 1. Slice Sizing & Reviewability

- **Cap reviewable source changes at 5,000 lines per PR.** By default (`limits.line_count_mode: "changed"`), count `added + deleted` lines in ported and shared source directories; set `"added"` when heavy deletions or cleanup rewrites should not shrink the budget for newly ported code. Exclude test files, test fixtures, and generated lockfiles from the line cap so engineers never skimp on test coverage to stay under budget.
- **Keep strict slices separate.** Shared interfaces, lockfiles, database migrations, and CI workflow changes carry higher blast radius than isolated ported modules. Put them in dedicated strict slices with explicit review.
- **Order slices with name-level diff edges, not whole-file import graphs.** On large codebases, whole-file import graphs often collapse into giant strongly connected components. Linking file A to file B only when A imports a named symbol added or modified in B's trunk diff produces a clean DAG (built in for TS/JS and Rust; for custom languages, point `commands.deps_cmd` at a script emitting `{"edges":[{"from":"<unit>","to":"<dep>"}]}`). When a real cycle still exceeds the slice cap, extract a thin shared interface slice first.
- **Cap open slice PRs (default: 4) and unlanded trunk gap (default: ~2 slices).** When unlanded port code piles up past two slices, stop adding new trunk features and land existing slices onto the base branch.
- **Count only code landed on the base branch as progress.** Verify landing with exact git tree-entry equality (presence, type, file mode, and blob OID), not commit messages or branch line counts.

## 2. Preventing Trunk Drift Incidents

- **Sync base into trunk frequently (default: every 4 hours while base is ahead).** Long sync gaps turn routine base fixes into multi-dozen-file conflict drills and silently introduce new calls the port does not yet handle.
- **Run scheduled drift checks on free CI runners.** Use `port/templates/port-status-schedule.yml` with `fetch-depth: 0` and explicit `--base` so overdue syncs trigger an actionable alarm before conflicts accumulate.
- **Verify sync candidates off the live checkout.** Compute candidate merges via `git merge-tree --write-tree` and `git commit-tree`, run the full parity suite across both reference and port arms in a private detached worktree, diff base-delta refused calls via `commands.gap_cmd`, and publish only via compare-and-swap ref updates or exact-OID fast-forward pushes.
- **Sort merge conflicts by blast radius.** Resolve Tier 1 shared code conflicts first, then Tier 2 lockfiles/CI/migrations, Tier 3 ported source, Tier 4 tests/fixtures, and Tier 5 docs.
- **Refuse criss-cross multi-merge-base automation.** When `git merge-base --all` returns more than one base, audit the history manually rather than letting an automated sync hide subtle three-way regressions.

## 3. Keeping Parity Tests Honest

- **Require CI-run parity tests on every slice.** Every slice PR must name and execute the parity test files covering its changed modules across both the reference arm and every port arm.
- **Run mutation audits to validate test strength.** Because test lines are excluded from the 5,000-line source cap, reviewers cannot read every test line by line. Periodically inject known bugs (reversed sort order, dropped rows, off-by-one bounds, null-handling flips, timestamp unit bugs) in an isolated detached worktree and require `caught === reachable` with zero silent denominator shrinkage (stale/unbuildable/timed-out mutants fail with exit 4).
- **Keep mutation runs order-independent, fast, and resumable.** Restore exact file bytes and bump mtimes after every mutant, set `audit.build_cache_env` (for example `{"CARGO_TARGET_DIR": "cargo-target"}` for Rust or `{"GOCACHE": "go-build"}` for Go) so incremental compilation stays warm across mutants inside an isolated run-owned cache directory, and persist per-mutant JSONL journals under `$GSTACK_STATE_ROOT` so crashes or interrupts resume cleanly without touching the live working tree.

## 4. Parallelizing Heavy Parity Suites in CI

When a single-process test runner approaches runner time limits on large parity suites (especially when invoking a compiled binary or subprocess per test case):

1. **Shard at the file/worker level using parallel processes.** Partition parity test files into balanced buckets (for example, by prior timing or deterministic round-robin) and launch bounded concurrent Bun test workers (for example, 4–8 workers on standard runners or up to the runner's I/O-bound concurrency sweet spot for subprocess-heavy parity tests) with isolated per-worker temp/state directories.
2. **Enforce a disk-space pre-gate (`> 85%` usage check).** Compiled toolchains (Cargo target directories, Go build caches, Node/Bun caches) can exhaust runner disks mid-suite. Fail fast or prune ephemeral caches before running parallel workers, and isolate per-worker artifact directories so concurrent tests never collide.
3. **Keep per-worker output bounded and redacted.** Stream stdout/stderr with an explicit byte cap and run secret redaction over complete output buffers before clipping failure tails.
4. **Emit one merged summary report.** Collect exit codes, executed case counts, skips, and failures across all shards so a worker crash or 0-test shard can never be misreported as green.

## 5. Safe Slice Cutting

- **Always cut slices via `gstack-port cut` (never `git restore --source=<trunk>`).** Even if `base` was an ancestor of `trunk` when the plan was written, live `origin/<base>` can advance before the slice branch is cut. Whole-file checkout/restore scripts silently overwrite concurrent base commits back to stale blobs.
- **Tree-level 3-way integration:** Run `gstack-port cut --plan plan.json --slice <slice-id>`. It fetches live base before reading `.gstack/port.json`, confirms prerequisite slices and earlier `file_parts` already landed, runs native `git merge-tree --write-tree --merge-base=<preSliceTree> <targetBaseSha> <postSliceTree>` to preserve concurrent base edits and file modes, self-verifies with content/cap/strict guards, and publishes the branch via CAS `git update-ref`.
- **Manual fallback & merge-queue trailers:** Every printed `cut_commands` recipe uses `git --literal-pathspecs diff --binary --full-index <merge-base> <trunk> -- <paths> | git apply --3way` (never `git restore`). When a slice PR is squash-merged in a merge queue, preserve any `Port-Delete-Reason:` or `Port-Revert-Reason:` trailers in the PR's merge commit message so `merge_group` checks see them.

## 6. Proving the Slice Order

- **A planned order is a guess until the repository's own checks pass on it.** Static dependency analysis misses breaking changes that need their callers in the same slice, tests that reach a helper split across slices, string-keyed lookups, and modules that import each other in a circle. Run `gstack-port plan --verify` so each slice passes typecheck/build **and** your runtime test or parity suite (plus an optional fast boot smoke) stacked on the slices before it.
- **Run runtime tests, not only a typecheck.** Modules that import each other or diverge at runtime can typecheck cleanly and still break when executed. Put your test or parity suite in `commands.verify_cmd` (and use `commands.smoke_cmd` for an additional fast boot check); `plan --verify` warns with `PORT_VERIFY_NO_TESTS` if `verify_cmd` looks compile-only unless `commands.verify_skips_tests: true` is explicitly set.
- **A checker that dies can look like a pass.** A typechecker that runs out of memory may exit non-zero and print nothing. Record its exit status, treat "failed with no diagnostics" as a failure, and give it enough heap before trusting a zero-error count.
- **Repair by moving work, never by raising the cap.** When a slice fails, pull the missing file forward if it fits, otherwise defer the failing file. If nothing fits, split the file further or record a `plan_hints` entry; a larger slice only moves the review problem.
