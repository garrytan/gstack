# Formal Verification CLI (`bin/gstack-formal-verify`)

## Overview

`bin/gstack-formal-verify` is a deterministic, zero-dependency CLI for running formal verifiers (TLA+/TLC, Lean 4, Z3, Kani, and custom verifier adapters) with bounded execution, SHA-256-bound JSON proof records, and a **must-fail-on-mutant vacuity gate**.

Formal proofs and model checks frequently pass vacuously: an unsatisfiable TLA+ `Init` predicate explores zero states, a Lean theorem hides a `sorry` or unverified `axiom`, an SMT-LIB2 file asserts contradictory base assumptions so `unsat` holds for every property, or a Kani run checks zero harnesses. `gstack-formal-verify` closes those failure modes mechanically instead of trusting exit code `0`.

## Design Goals

- **Zero third-party dependencies:** Uses only Node/Bun standard libraries and existing internal helpers (`lib/spawn-sync.ts`, `lib/state-root.ts`, `lib/bin-context.ts`). Runs cleanly in an isolated directory with no `node_modules` installed.
- **No bundled heavy toolchains:** Probes locally installed tools without downloading multi-gigabyte provers, and prints clear install hints or property-based testing guidance when optional verifiers are absent.
- **Strict safety boundaries:**
  - Zero shell execution (`spawn` / `spawnSync` with direct argv arrays; shell metacharacters in `--cmd` are rejected).
  - Strict workspace path confinement (`--root`) rejecting `..` traversal, absolute escapes, symlink escapes, and `--out` collisions with `--spec`, `--mutant`, or `--config`.
  - Bounded integer timeouts (`1..3600` seconds, default `30`) with POSIX process-group termination (`SIGTERM` then `SIGKILL`) so nested verifier workers are not orphaned on timeout.
  - `GSTACK_FORMAL_SIGNING_KEY` is stripped from all verifier child environments before spawn while remaining available to sign the output record.
  - Atomic `0600` JSON record writes under `--out` or `$GSTACK_STATE_ROOT/projects/<slug>/formal-receipts/`.

## Subcommands

### 1. `detect`

```bash
gstack-formal-verify detect [--json]
```

Probes installed backends without executing repository code:

| Backend | Binaries / Artifacts Probed | Env Overrides |
|---|---|---|
| `tlc` | `tlc`, `tlc2`, or `java` + `tla2tools.jar` | `GSTACK_FORMAL_TLC_BIN`, `GSTACK_FORMAL_TLA2TOOLS_JAR`, `GSTACK_FORMAL_JAVA_BIN` |
| `lean` | `lean`, `lake` (also checks `~/.elan/bin`) | `GSTACK_FORMAL_LEAN_BIN`, `GSTACK_FORMAL_LAKE_BIN` |
| `z3` | `z3` | `GSTACK_FORMAL_Z3_BIN` |
| `kani` | `cargo-kani`, `kani`, `cargo` (also checks `~/.cargo/bin`) | `GSTACK_FORMAL_KANI_BIN`, `GSTACK_FORMAL_CARGO_BIN` |

Always exits `0` even when some or all backends are missing, reporting versions, paths, and install guidance.

### 2. `run`

```bash
gstack-formal-verify run --spec <path> [--tool tlc|lean|z3|kani|cmd|auto] \
  [--config <cfg>] [--root <dir>] [--timeout <sec>] [--bounds <k=v,...>] \
  [--allow-axiom <name>] [--cmd <argv>] [--cmd-arg <arg>] \
  [--out <file.json> | --no-receipt] [--json]
```

Runs one bounded verification and classifies the result deterministically into one of five verdicts:

| Verdict | Meaning | Exit Code |
|---|---|---|
| `PROVED` | Verifier succeeded and all vacuity checks passed | `0` |
| `COUNTEREXAMPLE` | Property violated (state trace, SAT model, Kani failed check, or Lean proof rejection) | `1` |
| `TIMEOUT` | Verifier exceeded `--timeout` or reported solver timeout | `2` |
| `TOOL_ERROR` | Verifier crash, syntax error, unknown result, or vacuous-proof cheat rejection (`reason_code: "VACUOUS_PROOF_REJECTED"`) | `2` |
| `UNAVAILABLE` | Requested backend is not installed | `4` |

Usage, flag, and path-confinement errors exit `3`.

#### Built-in Vacuous-Proof Cheat Detection

Before `run` can emit `PROVED`, backend-specific vacuity guards must pass:

- **Lean 4:** Masks comments (`--`, nested `/- ... -/`) and string literals, then rejects any `sorry` / `admit` token (`LEAN_SORRY`), compiler warnings reporting `uses 'sorry'` (`LEAN_SORRY_WARNING`), and any `axiom` declaration or printed custom axiom dependency not explicitly passed via `--allow-axiom <name>` (`LEAN_UNALLOWLISTED_AXIOM`).
- **TLA+ / TLC:** Parses TLC's generated and distinct state counts and rejects `Model checking completed. No error has been found.` whenever `states_generated === 0` or `distinct_states === 0` (`TLC_ZERO_STATES_GENERATED`, `TLC_ZERO_DISTINCT_STATES`).
- **Z3 (SMT-LIB2):** Masks comments and strings, rejects specs missing `(check-sat)` (`Z3_MISSING_CHECK_SAT`), having zero assertions (`Z3_NO_ASSERTIONS`), or asserting `false` / `(not true)` directly (`Z3_ASSERT_FALSE`). Across multi-`(check-sat)` specs, any `sat` returns `COUNTEREXAMPLE`, any `unknown` returns `TOOL_ERROR`, and `PROVED` requires every check to return `unsat` matching the spec's `(check-sat)` count (`Z3_RESULT_COUNT_MISMATCH` otherwise). When all checks return `unsat` on a spec with a `(push)` scope or multiple assertions ending in a negated property (or tagged `; @property`), automatically runs an assumption-only consistency probe and rejects contradictory base assumptions (`Z3_CONTRADICTORY_ASSUMPTIONS`).
- **Kani (Rust):** Rejects `kani::assume(false)` (`KANI_ASSUME_FALSE`), zero checks/harnesses (`KANI_ZERO_CHECKS`), or runs where every assertion is `UNREACHABLE` (`KANI_UNREACHABLE_ASSERTIONS`). When `cargo-kani` runs inside a Cargo crate, requires `--spec path/to/Cargo.toml` or `--bounds harness=<name>` so an unlinked `.rs` file is never pinned to a crate-wide pass.

### 3. `vacuity-check`

```bash
gstack-formal-verify vacuity-check --spec <path> --mutant <path> \
  [--tool tlc|lean|z3|kani|cmd|auto] [--cmd <argv>] [--out <file.json>] [--json]
```

Alias: `mutant-check` (and `--broken` as an alias for `--mutant`).

Runs the verifier against **both** the target specification (`--spec`) and a deliberately broken mutant or negated invariant (`--mutant`):

| Spec Verdict | Mutant Verdict | Vacuity Verdict | Exit Code |
|---|---|---|---|
| `PROVED` | `COUNTEREXAMPLE` | `NON_VACUOUS` | `0` |
| any | `PROVED` | `VACUOUS_PASS` | `1` |
| not `PROVED` | not `PROVED` | `SPEC_FAILED` | `1` |
| `PROVED` | `TIMEOUT` or `TOOL_ERROR` | `MUTANT_INCONCLUSIVE` | `2` |
| `UNAVAILABLE` | (skipped) | `UNAVAILABLE` | `4` |

A syntax-broken or timed-out mutant cannot earn `NON_VACUOUS` because it produces `TOOL_ERROR` or `TIMEOUT` rather than a counterexample or proof rejection.

## Custom Verifier Adapter Contract (`--cmd`)

Repos and CI environments without TLA+, Lean, Z3, or Kani can plug in any custom or mock solver via `--cmd`:

- Pass an executable path (`--cmd /path/to/checker`), a JSON argv array (`--cmd '["bun","checker.ts","{spec}"]'`), or repeatable `--cmd-arg <arg>`.
- If a token equals `{spec}`, it is replaced with the confined absolute spec path; otherwise the spec path is appended as the final argument. `GSTACK_FORMAL_SPEC`, `GSTACK_FORMAL_TIMEOUT_SEC`, and `GSTACK_FORMAL_BOUNDS` are also passed in the child environment.
- When `--tool` is `auto` or `cmd`, stdout may either be a JSON object `{ "verdict": "PROVED"|"COUNTEREXAMPLE"|"TIMEOUT"|"TOOL_ERROR"|"UNAVAILABLE", "counterexample"?: "...", "tool_version"?: "...", "vacuity_violations"?: [...] }`, or plain text using the exit-code contract: `0` = `PROVED`, `1` = `COUNTEREXAMPLE`, `124` = `TIMEOUT`, other non-zero = `TOOL_ERROR`.
- When `--tool` is explicitly `tlc`, `lean`, `z3`, or `kani`, `--cmd` replaces the solver executable while keeping that backend's full output parser and vacuity checks active.

## SHA-256 Record Integrity

Every `run` and `vacuity-check` JSON output includes `receipt_sha256`, the SHA-256 hex digest of the canonical (recursively key-sorted) JSON payload pinning `spec_sha256`, optional `config_sha256` / `mutant_sha256`, `tool`, `tool_version`, `bounds`, `verdict`, `vacuity`, and `counterexample`. When `GSTACK_FORMAL_SIGNING_KEY` is set in the environment, an additional `hmac_sha256` field is emitted. Integrity can be checked programmatically with `verifyReceiptIntegrity(record, signingKey?)` from `lib/formal-verify.ts`.

## Module Architecture

- `bin/gstack-formal-verify` — Isolated Bun CLI entrypoint (`#!/usr/bin/env -S bun --no-env-file --config=/dev/null`)
- `lib/formal-verify.ts` — Verification and vacuity-check orchestration, backend invocation, text formatters
- `lib/formal-verify-types.ts` — Shared types, verdict enums, exit codes, install hints
- `lib/formal-verify-paths.ts` — Workspace/output path confinement, atomic `0600` JSON writes, SHA-256/HMAC integrity, shell-free `--cmd` and `--bounds` parsers
- `lib/formal-verify-detect.ts` — Non-executing PATH/env/toolchain backend probe
- `lib/formal-verify-vacuity.ts` — Comment/string maskers and static vacuity checkers for Lean, Z3, and Kani
- `lib/formal-verify-classify.ts` — Deterministic backend classifiers and bounded counterexample extractors
