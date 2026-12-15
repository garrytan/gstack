# Speculative Merge Shadow Validator

`bin/gstack-merge-train` provides a deterministic, zero-authority shadow validator and offline counterfactual replay CLI for speculative pull-request checks.

## Authority and Scope

- **Bounded shadow mode (`max_depth <= 2`)**: observes speculative slot formation, bare-sandbox `git merge-tree` parity, `.gitattributes` `-merge` / `binary` / custom merge-driver fail-closed probing (`git check-attr --source=<base> merge binary -z --stdin`), workflow tree pinning, `.gstack/ship-policy.json` `history` (`no-rewrite` / `squash-ok` -> `squash`, `merge-only` -> `merge`) alignment, and 6-field live shadow receipts (`--emit-live-receipt`) with **zero live merge authority**.
- **Offline replay mode (`max_depth 1..3`)**: replays historical landing windows through the deterministic state machine and exports Draft 2020-12 shadow event streams (`--emit-shadow-events`), strictly marking unobserved counterfactual combinations as `unknown` (never coerced to `pass`).
- **Live merges remain untouched**: `bin/gstack-merge-queue` and existing serial landing workflows stay unchanged and remain the sole live merge path.
- **Shadow-local state and freeze records**: local shadow state and freeze records are persisted atomically under `$GSTACK_STATE_ROOT/merge-train/shadow-state.json` using the 16-hex SHA-256 `repo_key` and `FreezeRecord`-aligned fields; bounded shadow never writes to repository refs or `refs/notes`.

## Commands

```bash
# Offline replay (depth 1, 2, or 3)
bin/gstack-merge-train replay --corpus <corpus.json> [--timeline <timeline.ndjson>] --max-depth 2 --emit-shadow-events <out.json> --json

# Bounded zero-authority shadow run (max_depth capped at 2)
GSTACK_MERGE_TRAIN_ENABLED=1 bin/gstack-merge-train shadow --max-depth 2 --merge-method merge --repo-dir . --json

# Kill-switch guarded entrypoint
GSTACK_MERGE_TRAIN_ENABLED=1 bin/gstack-merge-train run --shadow-only --max-depth 2 --json

# Inspect local state and freeze record
bin/gstack-merge-train status --json

# Clear a freeze record after a verified repair commit lands
bin/gstack-merge-train reconcile --clear-freeze --repair-sha <40-hex-commit-sha> [--repo-dir .] --json
```

## Kill-Switch Truth Table

Environment flags fail closed (unset or any value other than `1` is treated as `0`):

| Mode | `GSTACK_MERGE_TRAIN_ENABLED` | `GBRAIN_MERGE_TRAIN_CANARY` | Behavior |
|------|------------------------------|-----------------------------|----------|
| `--shadow-only` / `shadow` | `1` | any | Runs bounded zero-write shadow (`max_depth <= 2`) |
| `--shadow-only` / `shadow` | unset / `0` | any | Exits `0` as `shadow_disabled` with zero writes (never merges) |
| `run` (non-shadow) | unset / `0` or canary `!= 1` | unset / `0` | Falls back to serial depth 1 with zero live writes |
| `run` (non-shadow) | `1` | `1` | Refused with `TRAIN_LIVE_MERGE_REFUSED` (exit `3`) |

## Troubleshooting

<a id="train-binding-mismatch"></a>
### TRAIN_BINDING_MISMATCH
One or more fields of the 6-tuple cryptographic binding proof (base SHA, ordered ancestors, PR head SHA, expected landed tree SHA, merge method, workflow environment digest, or required-check digest) changed before validation completed. Refresh live repository state or fall back to serial landing.

<a id="train-required-check-missing"></a>
### TRAIN_REQUIRED_CHECK_MISSING
One or more required ruleset checks, Tier-B full-CI checks, or workflow runs are missing, failing, jobless-failed, or from an unexpected GitHub App integration. Wait for all required checks on the exact PR head SHA to finish green.

<a id="train-spec-outcome-unknown"></a>
### TRAIN_SPEC_OUTCOME_UNKNOWN
A speculative validation result is `unknown`. Unknown outcomes are never promoted to `pass`; route the PR through serial landing.

<a id="train-release-barrier-active"></a>
### TRAIN_RELEASE_BARRIER_ACTIVE
An eligible release PR holds the immutable serial release barrier. Wait for the release PR to land and clear its barrier before admitting downstream slots.

<a id="train-writer-lock-held"></a>
### TRAIN_WRITER_LOCK_HELD
The single-writer lock is already held or carries an unreconciled pending operation. Inspect active state with `gstack-merge-train status` or settle it with `gstack-merge-train reconcile`.

<a id="train-merge-outcome-unknown"></a>
### TRAIN_MERGE_OUTCOME_UNKNOWN
A merge operation returned an ambiguous result. The lock is retained without TTL expiry so no concurrent writer can double-merge. Reconcile using live PR and base-branch readback.

<a id="train-landed-tree-mismatch"></a>
### TRAIN_LANDED_TREE_MISMATCH
The post-merge base tree SHA disagreed with the expected landed tree SHA. A standard `spec-train` freeze record was engaged. Land a verified repair PR, confirm tree parity, and clear the freeze via `gstack-merge-train reconcile --clear-freeze --repair-sha <sha>`.

<a id="train-identity-uncertain"></a>
### TRAIN_IDENTITY_UNCERTAIN
Paginated check-run data, ruleset identity, or writer authority could not be verified completely. Fall back to serial landing until full paginated responses recover.

<a id="train-compute-cap-exceeded"></a>
### TRAIN_COMPUTE_CAP_EXCEEDED
Rolling speculative wasted compute exceeded the 25% rolling cap (or cold-start safety ceiling) across sustained slots. Speculative depth drops to 1 until waste recovers.

<a id="train-admission-refused"></a>
### TRAIN_ADMISSION_REFUSED
The candidate PR failed pre-admission safety checks (cross-repository fork, draft, non-target base, open review findings, eviction ban, protected control-plane file, or `.gitattributes -merge` overlap). Route it through serial landing or resolve the reported cause.

<a id="train-duplicate-writer-detected"></a>
### TRAIN_DUPLICATE_WRITER_DETECTED
An unauthorized writer attempted a merge transition while another sole protected writer is configured. Stop the duplicate writer and reconcile the engaged freeze record.

<a id="train-lock-frozen"></a>
### TRAIN_LOCK_FROZEN
A `spec-train` freeze record is currently active. Clear it only after a verified repair commit lands via `gstack-merge-train reconcile --clear-freeze --repair-sha <sha>`.

<a id="train-shadow-depth-exceeded"></a>
### TRAIN_SHADOW_DEPTH_EXCEEDED
Bounded live shadow mode strictly caps `--max-depth` at `2`. Rerun with `--max-depth 2` (or `1`); depth `3` is restricted to offline `replay`.

<a id="train-live-merge-refused"></a>
### TRAIN_LIVE_MERGE_REFUSED
Live merge execution is disabled in this zero-authority shadow build. Pass `--shadow-only` for observation or keep live merges on the existing serial writer.

<a id="train-policy-method-mismatch"></a>
### TRAIN_POLICY_METHOD_MISMATCH
The requested `--merge-method` disagrees with the `history` setting committed in `.gstack/ship-policy.json` on the target branch. Align `--merge-method` with the repository policy, or pass `--reconcile-method-override` in shadow mode to log the divergence explicitly.

<a id="train-corpus-invalid"></a>
### TRAIN_CORPUS_INVALID
The replay corpus JSON or timeline NDJSON file could not be read, parsed, or normalized. Verify the file paths and input structure.

<a id="train-usage"></a>
### TRAIN_USAGE
Invalid subcommand, unrecognized option, or missing required argument. Run `bin/gstack-merge-train --help` for valid usage.
