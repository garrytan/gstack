# Porting & Large Rewrite Orchestration (`/port`, `bin/gstack-port`)

`/port` is an opt-in gstack skill (in the `dev-tools` pack; `+0 B` on default Core-10 installs) backed by the deterministic `bin/gstack-port` CLI. It helps teams move a large codebase to a new language, runtime, or storage engine against a reference implementation in reviewable, parity-tested slices without trunk drift.

## Install

- **Claude Code:**
  ```bash
  ./setup --add-include port
  # or install the full dev-tools pack:
  ./setup --pack dev-tools
  ```
  Binary path: `~/.claude/skills/gstack/bin/gstack-port`.
- **Codex:**
  ```bash
  ./setup --host codex --add-include port
  ```
  Binary path: `~/.codex/skills/gstack/bin/gstack-port`.

## Quick Start (`.gstack/port.json`)

Initialize a minimal 4-field config automatically from git history:

```bash
~/.claude/skills/gstack/bin/gstack-port init-config --detect
```

Minimal `.gstack/port.json` (valid for `plan`, `status`, and static `check-slice`):

```json
{
  "schema_version": 1,
  "base_branch": "main",
  "trunk_branch": "port/main",
  "paths": {
    "port_paths": ["crates/**"]
  }
}
```

Optional sections are validated lazily per subcommand:

- `paths`: `port_named_globs`, `shared_paths`, `test_globs`, `fixture_globs`, `lockfile_globs`, `strict_globs`, `guard_globs`, `binary_source_allow_globs`.
- `limits`: `cap_source_lines` (default `5000`), `line_count_mode` (`"changed"` default counts `added + deleted` lines; `"added"` counts added lines only so deletions or rewrites do not shrink new-code capacity), `max_open_slices` (default `4`), `gap_warn_slices` (default `2`), `sync_hours` (default `4`), `ref_stale_hours` (default `12`), `max_base_behind` (default `0`; non-negative integer or `null` to relax `check-slice` base freshness).
- `guards`: `accept_revert_label` (default `null`, disabling CI revert approvals; set to a maintainer PR label name to allow rare intentional reverts paired with an exact-path `Port-Revert-Reason:` trailer).
- `arms`: `{ "reference_arm": "ts", "port_arms": ["rust"] }`.
- `ci_parity`: `{ "globs": ["tests/parity/**/*.test.ts"], "require_per_slice": true }`.
- `member_map` or `member_map_file` (mutually exclusive): maps capability IDs to path globs, static `depends_on`, `parity_files`, and `strict` flags. External `member_map_file` files allow up to `4 MiB` (while `.gstack/port.json` stays capped at `256 KiB`).
- `commands`: argv-tuple specs (`shell: false`) for `setup_cmd`, `build_cmd`, `deps_cmd`, `edges_cmd`, `verify_cmd`, `smoke_cmd`, `parity_test_cmd`, `gap_cmd`, `mutants_cmd`, plus `verify_scope`, `verify_skips_tests`, `env_passthrough`, `max_output_bytes` (default `16 MiB`, max `128 MiB`), `timeout_ms`, and `build_cache_env`.
- `audit`: `mutants_file`, `timeout_ms`, `build_cache_env`, `arm_env_var`.

Inspect the exact JSON Schema for any config or output kind:

```bash
gstack-port schema --kind config
gstack-port schema --kind mutants
```

## Subcommands

### `plan`
The plan is a **draft**. It is computed statically, so its JSON carries `plan_status: "draft"` and every slice carries `verification: "unverified"`; the text output says the same. No slice is landable until it passes the repository's typecheck/build **and** a runtime check (its own test or parity suite, not `tsc` or another typechecker alone). `PORT: cmd=plan status=ok` means a draft within the cap was produced, not that any slice was checked.

Computes byte-aware, `.gitattributes`-resistant diffs across `merge-base(base, trunk)..trunk`, excludes test/fixture/lockfile globs from the source cap (while keeping lockfiles `strict: true`), recursively subdivides oversized auto-grouped directories into subdirectories and individual files, and flags uncountable binary source files (exit `4`). When no `commands.deps_cmd` is configured, `plan` runs a built-in deterministic **name-level diff-edge** extractor (TypeScript/JavaScript named imports matched against exports added or modified on trunk, plus Rust `use crate::...` matched against added or modified `pub` items) alongside explicit `member_map.depends_on` (preserving edges across split `:strict` units) and reports `dep_order=static`. It attaches changed and existing test files to their owning source slices using explicit `member.parity_files`, static import analysis (TS/JS, Rust, Python), and basename/prefix-stem fallback, chunking only truly unattached tests. Always prints the full slice table even on exit `1`.

For languages outside the built-in TS/JS and Rust extractors (for example Go, Python, or Java), configure `commands.deps_cmd` to emit `{ "edges": [{ "from": "<unit_id>", "to": "<dep_unit_id>" }] }` (or `{ "nodes": { "<id>": { "depends_on": ["<dep>"] } } }`) on stdout and pass `--allow-repo-commands`:

```json
"commands": {
  "deps_cmd": { "argv": ["python3", "scripts/port-deps.py", "{base}", "{trunk}"] }
}
```

### Exact dependency edges (`commands.edges_cmd` / `--edges-cmd`)

Static name matching and top-down deferral cannot solve large hub interfaces, keyed exhaustiveness tables, or multi-implementation cycles where a type declaration, its implementations, and its callers must land in an exact order. Configure an optional `commands.edges_cmd` hook in `.gstack/port.json` (or pass `--edges-cmd` locally on the CLI; refused under `--ci`) to feed exact dependency edges from your own compiler, type checker, or build-graph tool (TypeScript Compiler API, `go/packages`, `rust-analyzer`, Python AST/mypy, Bazel, etc.) while keeping `gstack-port` completely language-agnostic:

```json
"commands": {
  "edges_cmd": {
    "argv": ["node", "scripts/port-edges.mjs"],
    "timeout_ms": 300000
  }
}
```

- **Inputs:** `gstack-port` checks out clean isolated base and trunk worktrees, runs `setup_cmd` when configured, and passes `{base_worktree}`, `{trunk_worktree}`, `{worktree}`, `{base}`, `{merge_base}`, `{from_tree}`, `{trunk}`, `{changed_files}`, `{changed_files_json}`, and `{tmp}` as both argv placeholders and `GSTACK_PORT_*` environment variables. On `--verify-resume`, `{base}` / `GSTACK_PORT_BASE` reflects the resumed base tree matching `base_worktree`, while `GSTACK_PORT_MERGE_BASE` preserves the original merge-base commit.
- **Output (JSONL on stdout, one object per line):**
  ```json
  {"from":{"path":"src/api.ts","line":42},"to":{"path":"src/impl.ts","line":108},"kind":"implements"}
  {"from":{"path":"src/lib.go","line":18,"side":"base"},"to":{"path":"src/app.go","line":7,"side":"base"},"kind":"removes"}
  {"from":{"path":"src/schema.py","line":12},"to":{"path":"src/table.py","line":55},"kind":"co_land","bidirectional":true}
  ```
  Direction is `from` depends on `to` (`to` lands in the same slice or an earlier slice than `from`). Endpoints take repo-relative `path` plus optional 1-based `line`, `end_line`, `member`, and `side` (`"trunk"` default, or `"base"` for removed symbols/imports); a top-level `side` on the edge object sets the default side for both endpoints. `kind` is optional (default `"value"`) and must be one of `import`, `type`, `value`, `implements`, `removes`, `co_land`, or `order`. Set `bidirectional: true` (or `kind: "co_land"`) when two edits must land in the same slice.
- **How `plan` uses it:** When `edges_cmd` is active (requires `--allow-repo-commands`), `gstack-port` builds the atom dependency graph directly from those exact edges, collapses strongly connected components (SCCs), splits only oversized cycles down to safe top-level statement boundaries (never splitting inside block comments, multi-line strings, or unbalanced brackets, ignoring block-comment leading-space lines when measuring indentation, and keeping newly added files whole unless a single added file exceeds the cap), and packs cumulative slices under the fixed `cap_source_lines` counted identically to `check-slice`. With `--verify`, each packed slice is verified cumulatively with `verify_cmd` and `smoke_cmd`, using targeted diagnostic repair and bisection only for edges the analyzer missed. Without `--allow-repo-commands`, `plan` warns and falls back to static analysis (`dep_order: "partial_no_exec"`).
- **Fixed cap invariant:** Nothing raises `cap_source_lines`. An irreducible exact-edge cycle larger than the cap fails closed with `PORT_SLICE_SCC_OVERSIZED`.

### `cut`
Cuts a verified slice from `--plan <plan.json> --slice <slice-id>` onto live `base` using native tree-level 3-way integration (`git merge-tree --write-tree --merge-base=<preSliceTree> <targetBaseSha> <postSliceTree>`, requires Git >= 2.40):

```bash
gstack-port cut --plan plan.json --slice slice-01 [--base <ref>] [--branch <name>] [--onto <ref>] [--no-fetch] [--dry-run] [--allow-unverified] [--force]
```

- **Fail-closed pre-config base fetch:** Fetches the remote base branch before loading `.gstack/port.json` so both the cut target and trusted config bind to the live remote tracking OID (fails closed with `PORT_BASE_FETCH_FAILED` exit 3 on fetch error; pass `--no-fetch` locally only when offline).
- **Plan & predecessor integrity:** Re-validates the saved plan via `loadSavedPlan` and materialized tree equality against `verified_tree` (ignoring tampered `ready_to_cut` flags; `--allow-unverified` is local-only), checks that `--onto` has live base as an ancestor (`PORT_BASE_STALE`), and verifies every prerequisite slice and earlier `file_part` already landed on the target base via 3-way containment (`PORT_CUT_PREDECESSOR_UNLANDED`).
- **Always 3-way, never overwrites:** Preserves concurrent base edits, executable file modes, symlinks, and already-deleted paths cleanly; fails closed on conflicts (`PORT_CUT_CONFLICT`) with zero refs mutated. Self-checks the resulting unpublished commit with content, cap, and strict guards before CAS-updating `refs/heads/<branch>`.

### `check-slice`
Gates a slice PR (`merge-base(base, head)..head`) on base freshness, content blob-revert and test/guard deletion guards, `cap_source_lines`, strict rules, and required parity files:

- **Base freshness (`PORT_BASE_STALE`):** Fails closed when `behind_base > limits.max_base_behind` (default `0`; always `0` on `cut` and `merge_group`). Pass `--fetch` to refresh the remote base ref before loading config, or `--allow-stale-base` locally (refused in CI).
- **Content blob-revert guard (`PORT_SLICE_BLOB_REVERT`):** Scoped strictly to candidate-touched paths (`diff(mergeBase, head)`), catches reverts to superseded base-history blobs (with a clean 3-way replay exemption), unsynced-trunk or evil-merge overwrites (verified with `git merge-file -p` so sequential `file_parts` and cherry-picked hotfixes pass), and deletions of base-changed files. Locally requires an exact-path `Port-Revert-Reason: <path> -- <reason>` commit trailer; under `--ci`, requires both the trailer and the range-scoped maintainer PR label `guards.accept_revert_label` (disabled by default in CI). Note that GitHub PR labels persist across subsequent `synchronize` pushes until removed, so maintainers should remove `accept_revert_label` if follow-up commits are pushed after reviewing an intentional revert.
- **Test/guard deletion guard (`PORT_SLICE_UNEXPLAINED_DELETE`):** Refuses unexplained deletions (`D`), renames out of protected globs (`R*`), or file-to-symlink type changes (`T`) on test and guard files (`test_globs`, `ci_parity.globs`, `member_map[].parity_files`, `strict_globs`, `guard_globs`, `workflow_globs`, `.github/workflows/**`, `.gstack/**`, `CODEOWNERS`), plus deletions outside `slice.deleted_files` when `--plan <plan.json> --slice <id>` is supplied. Dead-source co-retirement (deleting an unchanged test together with the sole source file it covers) passes without a trailer; all other test/guard deletions require an exact-path `Port-Delete-Reason: <path> -- <reason>` commit trailer (>= 10 non-whitespace chars; matched literally via native `%(trailers:...)`). Squash-merged merge-queue PRs must retain any `Port-Delete-Reason:` or `Port-Revert-Reason:` trailers in the merge commit message.
- **Executed parity:** With `--run-parity --allow-repo-commands`, checks out the exact submitted `<head>` commit into a clean detached run-owned worktree, runs `setup_cmd`, `build_cmd`, and `parity_test_cmd` across every required parity file and arm, verifies non-zero executed cases with zero skips/failures and unchanged tree OID, and writes a tree-bound `0o600` receipt under `$GSTACK_STATE_ROOT/projects/<slug>/port/slice-receipt-<tree_oid>.json`. Tracked receipts inside the candidate commit are refused (`PORT_UNTRUSTED_RECEIPT`).

### `status`
Reports the 3-way gap split (`port_paths`, `port_named_globs`, `shared_paths`), exact git tree-entry landing progress (including file mode changes such as `100644 -> 100755`), open slices vs `max_open_slices` (`open_source=local_branches|open_prs_file|unknown`), remote ref freshness (`ok|stale|unknown`), and committer-time lag of the oldest unmerged first-parent base commit. Exits `1` (`PORT_SYNC_OVERDUE`) when base is ahead and lag exceeds `sync_hours`, and exits `0` on `warn` unless `--strict-warnings` is passed.

Without `--plan`, `status` recomputes the static plan without running repository commands (`plan_source: "static"`), so its slice ids can differ from a plan made with `deps_cmd` or repaired by `--verify`; `plan_note` says so when `deps_cmd` is configured. With `--plan plan.json` (a file written by `plan --write`) it reports against that plan's slices (`plan_source: "plan_file"`): `plan_file` gives `plan_status`, `verified_slices`, `total_slices`, `first_unverified_slice`, and `current` (`false`, with a warning, once the merge base or trunk commit has moved since the plan was written); each `slice_progress` row adds `verification` and `ready_to_cut`; `next_slice` names the first slice that has not landed, and `status` warns when that slice is unverified. Pass `--cap <n>` to match a plan made with `plan --cap <n>`; a plan file whose cap differs from the cap in force is refused.

### `sync`
Refuses shallow/partial clones (`PORT_SHALLOW_CLONE`) and criss-cross multi-merge-base histories (`PORT_MULTI_MERGE_BASE`). Uses off-checkout `git merge-tree --write-tree` with 5-tier conflict sorting (shared code first). In non-dry-run mode, acquires a fail-closed per-trunk PID lock, builds an unsigned unpublished merge commit via `commit-tree`, verifies it in a private detached worktree across all arms (plus optional before/after `gap_cmd` diff), refuses updating checked-out branches (`PORT_TRUNK_CHECKED_OUT`, printing `git merge --ff-only <candidate_sha>`), and publishes via compare-and-swap `update-ref` or exact-OID `--force-with-lease` `--push`.

### `audit`
Runs declarative (`mutants_file`) or discovered (`mutants_cmd`) mutation audits in a run-owned detached worktree with isolated build caches, baseline preflight, per-mutant exact byte restore + mtime invalidation, crash-resumable JSONL journals (`--resume`), `--list`, `--mutant <id>`, `--order forward|reverse`, and safe dead-PID `--cleanup`. Strictly reconciles `total === caught + survived + unbuildable + timeout + stale + declared_equivalent`; stale/unbuildable/timed-out/zero-reachable runs exit `4` (`PORT_AUDIT_INCOMPLETE`), survivors exit `1` (`PORT_AUDIT_SURVIVORS`).

For fast incremental rebuilds across mutants in compiled languages, configure `build_cache_env` under `audit` (or `commands`). Each entry maps an environment variable to an isolated subdirectory under the audit run's private cache root, keeping warm build artifacts across mutants without polluting the live checkout:

```json
"audit": {
  "mutants_file": ".gstack/mutants.json",
  "build_cache_env": {
    "CARGO_TARGET_DIR": "cargo-target"
  }
}
```

### `plan --verify` (prove and repair the order)
A static plan is a guess about order. `plan --verify --allow-repo-commands` proves it with your own tools and repairs it when it is wrong. Add the commands to `.gstack/port.json`:

```json
"commands": {
  "setup_cmd": { "argv": ["bun", "install", "--frozen-lockfile"] },
  "verify_cmd": { "argv": ["sh", "-c", "bunx tsc --noEmit --pretty false && bun test"], "timeout_ms": 1800000 },
  "smoke_cmd": { "argv": ["bun", "run", "src/cli.ts", "--version"], "env": { "HOME": "{tmp}" } },
  "verify_scope": "all"
},
"plan_hints": {
  "co_land": [["src/engine/types.ts", "src/engine/store.ts"]],
  "land_after": [{ "path": "src/cli/**", "after": "src/engine/index.ts" }]
}
```

`verify_cmd` must run a runtime check — the repository's own test or parity suite (for example `sh -c "bunx tsc --noEmit --pretty false && bun test"`, `cargo test`, `pytest`, or `go test ./...`) — not `tsc`, `cargo check`, or another typechecker/compiler alone, because compile-only checks can still mark runtime-broken cuts `verified`. If `verify_cmd` looks compile-only or typecheck-only and `smoke_cmd` does not run tests, `plan --verify` prints a prominent `PORT_VERIFY_NO_TESTS` warning in text output and records it in JSON (`warnings`, `structured_warnings`, and `result.verify.warnings`) without changing exit codes; set `commands.verify_skips_tests: true` only when intentionally skipping runtime tests. `smoke_cmd` is an additional fast boot/smoke check (such as booting the CLI against a fresh `{tmp}` directory usable in `argv` and `env`), rather than making runtime test verification optional. When chaining a compiler check with runtime tests inside `verify_cmd`, keep `verify_scope: "all"`; if you need `verify_scope: "port_paths"` to ignore out-of-scope compiler diagnostics, keep the single compiler command in `verify_cmd` and run your test or parity suite in `smoke_cmd` (which is never filtered by `verify_scope`). Both are language-agnostic: gstack only reads the exit code and the `path:line` references in the output.

What the loop does, slice by slice, in one private worktree at the merge base:

1. Stacks the slice on every earlier verified slice and runs `setup_cmd` (once, and again when a lockfile lands), `verify_cmd`, then `smoke_cmd`.
2. On a failure it reads which files the output names. A file that has not landed yet is pulled forward into this slice when it fits under the cap. A file in this slice that fails is deferred to a later slice (straight to the slice of the module it names, when the output quotes one). When the output names nothing it can move, it bisects the slice to find the one item that breaks it and defers that.
3. A slice that passes is marked `verification: "verified"` with the `verified_tree` object id it was proven on. `--write plan.json` is updated after every slice, and `--verify-resume plan.json` continues a stopped run without re-running the verified slices (bound to the same merge base, trunk, cap, and verification config).

Rules that never bend:

- **The cap is fixed.** Repair only moves whole files and file parts between slices; a slice over the cap spills its tail into the next one. No flag, hint, or repair raises `cap_source_lines`. A `co_land` group larger than the cap is refused (`PORT_SLICE_OVERSIZED`).
- **Nothing is forced.** An item that passes in no order ends in a final `unverified` slice, the run exits `1` with `PORT_SLICE_VERIFY_FAILED`, and `verify.unrepaired` lists the items with the last redacted diagnostics. Split that file further or add a hint, then rerun. A file that is bisected as the cause, or fails again after one deferral, is cut into its changed regions (repair action `split`); the regions then land in whatever order verifies and are written as ordinary `file_parts`. A new file is one region and is never cut. The search works by deferring what fails, so a change to a widely implemented interface can still end in the `unverified` tail when the declarations, their implementations and their callers have to be found in one particular order: land the implementations in their own pull requests first, or expect those items in the tail.
- **A stopped run is never `ok`.** When verification ends before every slice passed (a hub that passes in no order, or `--max-verify-runs` reached), `plan --verify` exits `1` and reports "verified up to slice N of M". The JSON envelope carries `status: "verify_incomplete"`, `first_unverified_slice`, `verified_slices`, and `total_slices`; the plan carries `plan_status: "partial"` and the same three fields under `verify`; the footer reads `status=verify_incomplete ... verified=N/M first_unverified=<slice>`. Every slice has `ready_to_cut`: `true` only for a verified slice with nothing unverified before it. The first unverified slice and every slice after it are `verification: "unverified"`, `ready_to_cut: false`, carry no `verified_tree`, and get no cut recipe in the text output. Cut pull requests only from slices with `ready_to_cut: true`.
- **A rename is one change.** The old path of a renamed file is removed in the slice its new path lands in, so the two never drift apart during repair. A plan file that already holds them in different slices counts them the same way `check-slice` does, as a whole file removed and a whole file added.
- **`verified` means the commands passed.** Without `--verify` the plan is `draft` and every slice is `unverified`. With `verify_scope: "port_paths"` only a single recognized compile-only command's failure can be filtered to counted port source files (a non-zero exit from a wrapper script, chained command, test runner, truncated output, linker/driver error, or diagnostic naming no file always fails; `smoke_cmd` always requires exit `0`).
- **Strict slices stay strict.** A strict path (lockfile, shared path, migration, workflow) is never moved into a non-strict slice or the reverse.

After a repair, `files`, `file_parts`, and `deleted_files` are the authority for what a slice holds; `members` still names the slice's original grouping. When base is not an ancestor of trunk, verification runs on the merge base plus slices, so run `sync` first. Carve pull requests from the written plan file, and pass the same file to `status --plan plan.json` so landing progress follows the repaired slices (`ready_to_cut` stays `false` once `merge_base` or `trunk_sha` moves).

### `parity`
Runs `parity.arm_cmd` once per case and arm (`{arm}`, `{case}`, `{args}`, `{artifact_dir}`; the arm and case are also in `GSTACK_PORT_ARM` and `GSTACK_PORT_CASE`, and `arm_cmd` must bind `{case}` or distinct `{args}` in `argv`, or `{case}` in a non-reserved `env` variable, when multiple cases or non-empty case `args` are defined) and compares the product output of each port arm with the reference arm. When `--head <ref>` is passed (or under `--ci`), the arms execute in an isolated detached worktree of that commit. Cases live in `parity.cases_file`:

```json
{ "schema_version": 1, "cases": [
  { "id": "list-json", "args": ["list", "--json"], "format": "json" },
  { "id": "bad-flag", "args": ["--nope"], "expected_outcome": "error" },
  { "id": "export", "args": ["export"], "artifacts": ["report.md"] }
] }
```

- Standard output, exit code, and every listed artifact must match byte for byte (`parity.line_endings: "lf"` ignores CRLF differences). Standard error is compared only with `"compare_stderr": true`, so runner banners and timings never count.
- Each run gets a fresh private `{artifact_dir}`. A harness that wraps the product writes `status.json` (`{"harness":"ok","exit_code":<product exit>}`) plus a `stdout` file there (and a `stderr` file whenever `compare_stderr` or `parity.refusal_pattern` is set; missing required files fail the case with `PORT_PARITY_HARNESS_FAILED` instead of falling back to the harness process's own streams). An `expected_outcome: "error"` case requires that envelope from both arms, so a startup crash on both arms is a harness failure (`PORT_PARITY_HARNESS_FAILED`, exit `3`) and never a matching "intended error".
- `parity.refusal_pattern` marks a refusal. Any arm (port or reference) whose stdout, stderr, or declared artifact matches it fails the case as `refused`.
- `parity.tolerances` are named, exact, and expiring: `{ "name": "score-rounding", "cases": ["list-json"], "path": "/rows/*/score", "abs": 1e-5, "reason": "...", "expires": "2027-03-01" }`. They apply to `format: "json"` output only. Numbers outside a tolerated path are compared as written, so 64-bit ids never lose precision. `*` stands for one array index; wildcard case ids (`PORT_TOLERANCE_WILDCARD`) and overlapping tolerances are refused. `--today <YYYY-MM-DD>` makes expiry deterministic; an expired tolerance fails the run, and one within `parity.expiry_warn_days` (default 14) warns.
- The report lists `expected_cases`, `executed_cases`, the arms, `Named Losses Applied`, and unused tolerances. A cases file with zero cases is refused.

### `gaps`
A ratchet for calls the port refuses, enforced on the **base** branch so new work there cannot quietly add one. `commands.gap_cmd` is your scanner. It must reference `{target}`, `{head}`, or `{trunk}` in `argv` or `env` (a cwd-only scanner is refused so base and head can never scan the same checkout twice) and print one row per call site as TSV (`file:line<TAB>symbol<TAB>callee`), headered TSV, or JSON lines (`path`, `symbol`, `member`, `callee`, optional `site_id`, `count`, `status`).

- gstack runs the scanner **from the base commit**, in a private checkout of base, once against base and once against the head commit. A pull request cannot change the scanner that judges it.
- Rows are keyed on path, symbol, member, callee and optional `site_id`, never on line numbers, so code moving up or down stays green while a swapped callee is caught. The report still prints each finding's `file:line`.
- Without `gaps.baseline_file`: any call the base commit does not make fails (`PORT_GAP_REGRESSION`).
- With `gaps.baseline_file` (TSV with a header row or a `# Columns: path<TAB>function<TAB>callee<TAB>count<TAB>kind<TAB>reason` comment; valid kinds are `known-gap`, `refused`, `safe`, or `safe-<category>` — unknown or blank kinds are rejected): a call with no row, or more calls than its row allows, fails (`PORT_GAP_REGRESSION`); a row that allows more calls than exist fails (`PORT_GAP_BASELINE_STALE`); a new, raised, or weakened row must be accepted by the base-owned policy or fails (`PORT_GAP_BASELINE_WEAKENED`).
- Policy: `gaps.accept_new_rows` for safe rows (default `"codeowners"`: a reviewed non-placeholder reason of 30+ characters that is updated on reclassification, plus at least one resolving `file:line` citation that exists at head, enforced on unchanged rows if reason or citation is edited) and `gaps.accept_known_gap_rows` for `known-gap` rows (default `"never"`). Any new row, raised count, or status change (including reclassifying `known-gap` to `safe`) must satisfy the new status's policy; conflicting duplicate baseline identities are refused. `"label"` needs a repeatable `--label <gaps.accept_label>` (never comma-split; pair with CODEOWNERS or stale-approval dismissal because GitHub preserves labels across new pushes) or `--approved-label <label>=<from>..<to>` scoped to a PR's commit range on `merge_group` and `push`. Each accepted row prints `accepted_by`. The first commit that adds the baseline file accepts pre-existing base non-`safe` counts as `baseline-adoption`; new calls, counts above base, and `safe` classifications still go through policy.
- `--from-file <rows>` reads rows from a local file instead of running the scanner; it is labelled `source=file:<path>`, warns, and is refused in CI. `--init-baseline` writes the first baseline locally (every row starts as `known-gap`), never overwrites, and is refused in CI.
- On `push`, pass the commit before the push as `--base` (with `--override-base`): two pull requests that each passed alone are caught when they land together.

## Trust Boundary, Redaction & CI Templates

- **Config trust:** Under `--ci` (or `CI=true` / `GITHUB_ACTIONS=true`), `.gstack/port.json` loads exclusively from `--base` (`--trust worktree` and `--config` are refused), and deleting `.gstack/port.json` from the candidate commit fails closed (`PORT_CONFIG_INVALID`). Initial adoption PRs where `--base` lacks `.gstack/port.json` enter `status=bootstrap`, validate the worktree schema strictly, run zero adapter commands, and exit `0`.
- **Two-job CI isolation:** Candidate-code runners (`check-slice --run-parity`, `plan --verify`, `parity`, `sync`, `audit`) refuse `pull_request_target` and `workflow_run` (`PORT_UNSAFE_CI_EVENT`) and require `--allow-repo-commands`. Static base-config checks run safely on `pull_request_target` with `permissions: contents: read`, `persist-credentials: false`, zero secrets, and CODEOWNERS/ruleset protection on `.github/workflows/port-*` and `.gstack/**`.
- **Unconditional full-buffer redaction:** Every adapter stdout/stderr buffer is captured up to `commands.max_output_bytes` and scrubbed via gstack's secret redactor **before** any tail clipping, JSON rendering, or journal write — even when `--public-safe` is off. Truncated or unredactable buffers are withheld completely.
- **Templates:** Copy `port/templates/port-status-schedule.yml` into `.github/workflows/`, then the two gate pairs: `port-slice-pr.yml` + `port-slice-pr-candidate.yml` for slice pull requests into the trunk's target, and `port-pr-gate.yml` + `port-pr-candidate.yml` for the base branch (gap ratchet on `pull_request_target` including `labeled`/`unlabeled`, `push`, and `merge_group`; product parity and both slice checks on pull requests and `merge_group`). Update `branches: [main]` to your `base_branch` and require all four check names. Each pair is two workflow files rather than two jobs in one file, because a job skipped by an event filter reports success and twin jobs could satisfy a required check without running. `gaps` is the one command that runs repo commands on `pull_request_target`, and only because the scanner and its setup come from the base commit and the pull request is passed to them as data.

## Exit Codes

| Exit | Meaning |
|---:|---|
| `0` | Pass, `status` warn (without `--strict-warnings`), `bootstrap`, or `skipped_not_in_base` |
| `1` | Actionable gate failure (full report/table still printed; `--json` emits both `result` and `error`) |
| `2` | Usage, schema, ref, shallow-clone, git-version, path, or CI-trust violation |
| `3` | Missing `--allow-repo-commands`, lock held, push rejected, adapter/timeout, or baseline failure |
| `4` | Incomplete audit coverage, uncountable binary source, or adapter output cap exceeded |
| `70` | Unexpected internal error (redacted trace logged under `$GSTACK_STATE_ROOT/projects/<slug>/port/error-*.log`) |
