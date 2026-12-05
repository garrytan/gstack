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

- `paths`: `port_named_globs`, `shared_paths`, `test_globs`, `fixture_globs`, `lockfile_globs`, `strict_globs`, `binary_source_allow_globs`.
- `limits`: `cap_source_lines` (default `5000`), `line_count_mode` (`"changed"` default counts `added + deleted` lines; `"added"` counts added lines only so deletions or rewrites do not shrink new-code capacity), `max_open_slices` (default `4`), `gap_warn_slices` (default `2`), `sync_hours` (default `4`), `ref_stale_hours` (default `12`).
- `arms`: `{ "reference_arm": "ts", "port_arms": ["rust"] }`.
- `ci_parity`: `{ "globs": ["tests/parity/**/*.test.ts"], "require_per_slice": true }`.
- `member_map` or `member_map_file` (mutually exclusive): maps capability IDs to path globs, static `depends_on`, `parity_files`, and `strict` flags. External `member_map_file` files allow up to `4 MiB` (while `.gstack/port.json` stays capped at `256 KiB`).
- `commands`: argv-tuple specs (`shell: false`) for `setup_cmd`, `build_cmd`, `deps_cmd`, `parity_test_cmd`, `gap_cmd`, `mutants_cmd`, plus `env_passthrough`, `max_output_bytes` (default `16 MiB`, max `128 MiB`), `timeout_ms`, and `build_cache_env`.
- `audit`: `mutants_file`, `timeout_ms`, `build_cache_env`, `arm_env_var`.

Inspect the exact JSON Schema for any config or output kind:

```bash
gstack-port schema --kind config
gstack-port schema --kind mutants
```

## PR 1 Subcommands

### `plan`
The plan is a **draft**. It is computed statically, so its JSON carries `plan_status: "draft"` and every slice carries `verification: "unverified"`; the text output says the same. No slice is landable until it passes the repository's typecheck, its build (for example `cargo check` when Rust changes), and a runtime smoke. `PORT: cmd=plan status=ok` means a draft within the cap was produced, not that any slice was checked.

Computes byte-aware, `.gitattributes`-resistant diffs across `merge-base(base, trunk)..trunk`, excludes test/fixture/lockfile globs from the source cap (while keeping lockfiles `strict: true`), recursively subdivides oversized auto-grouped directories into subdirectories and individual files, and flags uncountable binary source files (exit `4`). When no `commands.deps_cmd` is configured, `plan` runs a built-in deterministic **name-level diff-edge** extractor (TypeScript/JavaScript named imports matched against exports added or modified on trunk, plus Rust `use crate::...` matched against added or modified `pub` items) alongside explicit `member_map.depends_on` (preserving edges across split `:strict` units) and reports `dep_order=static`. It attaches changed and existing test files to their owning source slices using explicit `member.parity_files`, static import analysis (TS/JS, Rust, Python), and basename/prefix-stem fallback, chunking only truly unattached tests. Always prints the full slice table even on exit `1`.

For languages outside the built-in TS/JS and Rust extractors (for example Go, Python, or Java), configure `commands.deps_cmd` to emit `{ "edges": [{ "from": "<unit_id>", "to": "<dep_unit_id>" }] }` (or `{ "nodes": { "<id>": { "depends_on": ["<dep>"] } } }`) on stdout and pass `--allow-repo-commands`:

```json
"commands": {
  "deps_cmd": { "argv": ["python3", "scripts/port-deps.py", "{base}", "{trunk}"] }
}
```

### `check-slice`
Gates a slice PR (`merge-base(base, head)..head`) on `cap_source_lines`, strict rules, and required parity files. With `--run-parity --allow-repo-commands`, checks out the exact submitted `<head>` commit into a clean detached run-owned worktree, runs `setup_cmd`, `build_cmd`, and `parity_test_cmd` across every required parity file and arm, verifies non-zero executed cases with zero skips/failures and unchanged tree OID, and writes a tree-bound `0o600` receipt under `$GSTACK_STATE_ROOT/projects/<slug>/port/slice-receipt-<tree_oid>.json`. Tracked receipts inside the candidate commit are refused (`PORT_UNTRUSTED_RECEIPT`).

### `status`
Reports the 3-way gap split (`port_paths`, `port_named_globs`, `shared_paths`), exact git tree-entry landing progress (including file mode changes such as `100644 -> 100755`), open slices vs `max_open_slices` (`open_source=local_branches|open_prs_file|unknown`), remote ref freshness (`ok|stale|unknown`), and committer-time lag of the oldest unmerged first-parent base commit. Exits `1` (`PORT_SYNC_OVERDUE`) when base is ahead and lag exceeds `sync_hours`, and exits `0` on `warn` unless `--strict-warnings` is passed.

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

### Future PR 2 Subcommands
`parity` (product-byte parity oracle) and `gaps` (base-branch refused-call ratchet) exit `2` with `PORT_COMMAND_UNAVAILABLE` in PR 1 and point to PR 1 equivalents or `/gstack-upgrade`.

## Trust Boundary, Redaction & CI Templates

- **Config trust:** Under `--ci` (or `CI=true` / `GITHUB_ACTIONS=true`), `.gstack/port.json` loads exclusively from `--base` (`--trust worktree` and `--config` are refused). Initial adoption PRs where `--base` lacks `.gstack/port.json` enter `status=bootstrap`, validate the worktree schema strictly, run zero adapter commands, and exit `0`.
- **Two-job CI isolation:** Candidate-code runners (`check-slice --run-parity`, `sync`, `audit`) refuse `pull_request_target` and `workflow_run` (`PORT_UNSAFE_CI_EVENT`) and require `--allow-repo-commands`. Static base-config checks run safely on `pull_request_target` with `permissions: contents: read`, `persist-credentials: false`, zero secrets, and CODEOWNERS/ruleset protection on `.github/workflows/port-*` and `.gstack/**`.
- **Unconditional full-buffer redaction:** Every adapter stdout/stderr buffer is captured up to `commands.max_output_bytes` and scrubbed via gstack's secret redactor **before** any tail clipping, JSON rendering, or journal write — even when `--public-safe` is off. Truncated or unredactable buffers are withheld completely.
- **Templates:** Copy `port/templates/port-status-schedule.yml` and `port/templates/port-slice-pr.yml` into `.github/workflows/`, and update `branches: [main]` in `port-slice-pr.yml` to match your `.gstack/port.json` `base_branch`.

## Exit Codes

| Exit | Meaning |
|---:|---|
| `0` | Pass, `status` warn (without `--strict-warnings`), `bootstrap`, or `skipped_not_in_base` |
| `1` | Actionable gate failure (full report/table still printed; `--json` emits both `result` and `error`) |
| `2` | Usage, schema, ref, shallow-clone, git-version, path, or CI-trust violation |
| `3` | Missing `--allow-repo-commands`, lock held, push rejected, adapter/timeout, or baseline failure |
| `4` | Incomplete audit coverage, uncountable binary source, or adapter output cap exceeded |
| `70` | Unexpected internal error (redacted trace logged under `$GSTACK_STATE_ROOT/projects/<slug>/port/error-*.log`) |
