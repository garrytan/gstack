# Large-Scale Porting Playbook

Practical engineering discipline for migrating a live codebase to a new language, runtime, or storage engine against a reference implementation without unreviewable PRs or silent trunk drift.

## 1. Slice Sizing & Reviewability

- **Cap reviewable source changes at 5,000 lines per PR.** Count changed lines (`added + deleted`) in ported and shared source directories. Exclude test files, test fixtures, and generated lockfiles from the line cap so engineers never skimp on test coverage to stay under budget.
- **Keep strict slices separate.** Shared interfaces, lockfiles, database migrations, and CI workflow changes carry higher blast radius than isolated ported modules. Put them in dedicated strict slices with explicit review.
- **Break dependency cycles early.** When strongly connected components exceed the slice cap, extract a thin shared interface slice first so downstream slices land independently in topological order.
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
- **Keep mutation runs order-independent and resumable.** Restore exact file bytes and bump mtimes after every mutant, isolate build caches outside the live checkout, and persist per-mutant JSONL journals under `$GSTACK_STATE_ROOT` so crashes or interrupts resume cleanly without touching the live working tree.

## 4. Parallelizing Heavy Parity Suites in CI

When a single-process test runner approaches runner time limits on large parity suites (especially when invoking a compiled binary or subprocess per test case):

1. **Shard at the file/worker level using parallel processes.** Partition parity test files into balanced buckets (for example, by prior timing or deterministic round-robin) and launch bounded concurrent Bun test workers (for example, 4–8 workers on standard runners or up to the runner's I/O-bound concurrency sweet spot for subprocess-heavy parity tests) with isolated per-worker temp/state directories.
2. **Enforce a disk-space pre-gate (`> 85%` usage check).** Compiled toolchains (Cargo target directories, Go build caches, Node/Bun caches) can exhaust runner disks mid-suite. Fail fast or prune ephemeral caches before running parallel workers, and isolate per-worker artifact directories so concurrent tests never collide.
3. **Keep per-worker output bounded and redacted.** Stream stdout/stderr with an explicit byte cap and run secret redaction over complete output buffers before clipping failure tails.
4. **Emit one merged summary report.** Collect exit codes, executed case counts, skips, and failures across all shards so a worker crash or 0-test shard can never be misreported as green.

## 5. Safe Slice Cutting

- **When base is an ancestor of trunk (post-sync):** restore slice paths directly from trunk (`git restore --source=<trunk> --staged --worktree -- <paths>`) and delete trunk-removed paths with `git rm`.
- **When base and trunk have diverged:** apply only the three-way diff patch (`git diff --binary <merge-base> <trunk> -- <paths> | git apply --3way`) and never overwrite it with `git restore --source=<trunk>`, so non-overlapping base fixes and trunk deletions are both preserved.
