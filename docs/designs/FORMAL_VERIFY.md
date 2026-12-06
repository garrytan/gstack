# Formal Verification CLI (`bin/gstack-formal-verify`)

## Overview

`bin/gstack-formal-verify` is a deterministic, zero-dependency CLI for running formal verifiers (TLA+/TLC, Lean 4, Z3, Kani, and custom verifier adapters) with bounded execution, SHA-256-bound JSON proof records, and a **must-fail-on-mutant vacuity gate**.

Formal proofs and model checks frequently pass vacuously: an unsatisfiable TLA+ `Init` predicate explores zero states, a Lean theorem hides a `sorry` or unverified `axiom`, an SMT-LIB2 file asserts contradictory base assumptions so `unsat` holds for every property, or a Kani run checks zero harnesses. `gstack-formal-verify` closes those failure modes mechanically instead of trusting exit code `0`.

## Design Goals

- **Zero third-party dependencies:** Uses only Node/Bun standard libraries and existing internal helpers (`lib/spawn-sync.ts`, `lib/state-root.ts`, `lib/bin-context.ts`). Runs cleanly in an isolated directory with no `node_modules` installed.
- **No bundled heavy toolchains:** Probes locally installed tools without downloading multi-gigabyte provers, and prints clear install hints or property-based testing guidance when optional verifiers are absent.
- **Strict safety boundaries:**
  - Zero shell execution (`spawn` / `spawnSync` with direct argv arrays; shell metacharacters in `--cmd` are rejected).
  - Strict workspace path confinement (`--root`) rejecting `..` traversal, absolute escapes, symlink escapes, unresolved ancestors past 128 path segments, and `--out` collisions with `--spec`, `--mutant`, explicit `--config`, or auto-discovered sibling TLC `.cfg` files; default output paths are also confined under `$GSTACK_STATE_ROOT`.
  - Bounded integer timeouts (`1..3600` seconds, default `30`) with POSIX process-group termination (`SIGTERM` then `SIGKILL`, kept armed across leader exit) and incomplete-output rejection (`SPAWN_OUTPUT_INCOMPLETE` / `SIGNAL_TERMINATED`, including when a lingering descendant keeps pipes open past leader exit) before backend classification.
  - `GSTACK_FORMAL_SIGNING_KEY` is stripped case-insensitively from all backend version probes and verifier child environments before spawn while remaining available to sign the output record.
  - Input immutability verification: `spec` and `config` hashes are checked before and after execution (with Z3 staged as an immutable snapshot), refusing to bind a record if an input changed during verification (`INPUT_MUTATED_DURING_RUN`).
  - Atomic `0600` JSON record writes under `--out` or `$GSTACK_STATE_ROOT/projects/<slug>/formal-receipts/`, cleaning up temporary files on write errors.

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

- **Lean 4:** Masks comments (`--`, nested `/- ... -/`) and string literals, requires at least one `theorem`, `lemma`, or `example` proof obligation (`LEAN_NO_PROOF_OBLIGATIONS`), rejects `sorry` / `admit` (`LEAN_SORRY`), compiler warnings reporting `uses 'sorry'` (`LEAN_SORRY_WARNING`), `native_decide` / `Lean.ofReduceBool`, exit-0 runs that print `error:` diagnostics (`LEAN_ERROR`), and any `axiom` declaration (including `@[attr]`-prefixed, multi-line, Unicode, or guillemet names) or elaborated `#print axioms` dependency not explicitly passed via `--allow-axiom <name>` (`LEAN_UNALLOWLISTED_AXIOM`, `LEAN_AXIOM_PROBE_FAILED`). The `#print axioms` probe runs unconditionally for every named proof obligation (never suppressed by an earlier decoy `#print axioms`), executes under `--tool lean --cmd` as well as native `lean`, and fails closed if any proof obligation lacks `#print axioms` coverage (such as an anonymous `example` or namespaced `private` theorem). Proof rejection requires diagnostics inside a proof-obligation span so unrelated helper type errors return `TOOL_ERROR` (`LEAN_TYPE_ERROR_OUTSIDE_PROOF`) rather than `COUNTEREXAMPLE`.
- **TLA+ / TLC:** Parses TLC's generated and distinct state counts and rejects `Model checking completed. No error has been found.` whenever counts are missing (`TLC_MISSING_STATE_COUNTS`) or zero (`TLC_ZERO_STATES_GENERATED`, `TLC_ZERO_DISTINCT_STATES`). Invariant, deadlock, temporal, property, and `Assert` violations (exit codes 10–14) classify as `COUNTEREXAMPLE`.
- **Z3 (SMT-LIB2):** Masks comments and strings while respecting `|...|` quoted symbols, and runs static validation **before spawning Z3** so output-spoofing or file-writing directives (`(echo ...)`, `(set-option :regular-output-channel / :diagnostic-output-channel / :print-success / :trace / :trace-file-name / :smtlib2-log / ...)`, or `(exit)` before the final `(check-sat)`: `Z3_OUTPUT_SPOOF_COMMAND`), missing `(check-sat)` (`Z3_MISSING_CHECK_SAT`), zero assertions (`Z3_NO_ASSERTIONS`), `(assert false)` / `(assert (not true))` (including `(! ...)`-annotated terms: `Z3_ASSERT_FALSE`), or `false` / contradictory `(check-sat-assuming ...)` literals (`Z3_VACUOUS_ASSUMING`) are rejected without invoking the solver. Classification enforces static checks, exit code `0`, and exact `(check-sat)` result counts (`Z3_RESULT_COUNT_MISMATCH`) before classifying `sat` as `COUNTEREXAMPLE`, `unknown` as `TOOL_ERROR`, or all-`unsat` as `PROVED`. When all checks return `unsat`, simulates the SMT-LIB2 `(push)`/`(pop)`/`(reset)` stack, preserves live `(check-sat-assuming ...)` assumption literals in every probe, and fails closed if any probe is contradictory (`Z3_CONTRADICTORY_ASSUMPTIONS`), inconclusive/errored/timed out, or a multi-assertion scope has no marked property/goal (`; @property`, `:named goal...`, trailing `(not ...)`, or isolated `(push)`/`(pop)`: `Z3_ASSUMPTION_PROBE_INCONCLUSIVE`).
- **Kani (Rust):** Rejects `kani::assume(false)` (`KANI_ASSUME_FALSE`), zero checks/harnesses (`KANI_ZERO_CHECKS`), `VERIFICATION:- SUCCESSFUL` without parsed check or harness counts (`KANI_MISSING_CHECK_COUNTS`), or runs where every assertion is `UNREACHABLE` (`KANI_UNREACHABLE_ASSERTIONS`), and classifies pure loop unwinding-assertion failures as `TOOL_ERROR` (`KANI_UNWIND_BOUND_EXCEEDED`) rather than `COUNTEREXAMPLE`. In `cargo-kani` crate mode, requires `--spec path/to/Cargo.toml` or a crate-linked `.rs` file declaring `#[kani::proof] fn <harness>` (pinning `Cargo.toml` as `config_path`/`config_sha256`).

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

A syntax-broken, timed-out, byte-identical, or differently-configured mutant cannot earn `NON_VACUOUS` because `vacuity-check` requires distinct mutant bytes, fixed TLC/explicit configuration across both runs, and a genuine `COUNTEREXAMPLE` or proof rejection on the mutant.

## Custom Verifier Adapter Contract (`--cmd`)

Repos and CI environments without TLA+, Lean, Z3, or Kani can plug in any custom or mock solver via `--cmd`:

- Pass an executable path (`--cmd /path/to/checker`), a JSON argv array (`--cmd '["bun","checker.ts","{spec}"]'`), or repeatable `--cmd-arg <arg>`.
- If a token equals `{spec}`, it is replaced with the confined absolute spec path; otherwise the spec path is appended as the final argument. `GSTACK_FORMAL_SPEC`, `GSTACK_FORMAL_TIMEOUT_SEC`, optional `GSTACK_FORMAL_BOUNDS`, and optional `GSTACK_FORMAL_CONFIG` (when `--config` or an implicit TLC `.cfg` / Kani `Cargo.toml` is pinned) are also passed in the child environment.
- When `--tool` is `auto` or `cmd`, stdout may either be a JSON object `{ "verdict": "PROVED"|"COUNTEREXAMPLE"|"TIMEOUT"|"TOOL_ERROR"|"UNAVAILABLE", "counterexample"?: "...", "tool_version"?: "...", "vacuity_violations"?: [...] }`, or plain text using the exit-code contract: `0` = `PROVED`, `1` = `COUNTEREXAMPLE`, `124` = `TIMEOUT`, other non-zero = `TOOL_ERROR`. A JSON object containing a `verdict` field with an unrecognized or non-string value fails closed with `TOOL_ERROR` (`CUSTOM_INVALID_VERDICT`) rather than falling through to exit code `0`.
- When `--tool` is explicitly `tlc`, `lean`, `z3`, or `kani`, `--cmd` replaces the solver executable while keeping that backend's full output parser, vacuity checks, and follow-up probes (Z3 assumption probe, Lean `#print axioms` probe) active.
- Backend detection (`detect` and `run`) marks a tool `available: true` only when its version probe actually succeeds (broken shims or timed-out probes report `available: false`).

## v1 Scope Boundaries

v1 is intentionally a zero-dependency single-file verification runner and does not build a TLA+, Lean, or Rust/Cargo module graph:

1. **Single-file spec + direct config hashing:** Receipts hash `--spec` (`spec_sha256`) and, when applicable, `--config` or the direct sibling TLC `.cfg` / enclosing Kani `Cargo.toml` (`config_sha256`), verifying those files did not mutate during the run.
2. **Multi-file TLA+ imports (`EXTENDS` / `INSTANCE`):** Transitive `.tla` module dependencies are not walked or hashed in v1; multi-module TLA+ projects should record the repository commit alongside the receipt.
3. **Multi-file Lean imports (`import`) & Lake packages:** v1 statically scans the target `.lean` file and runs `#print axioms` on its named obligations (which detects transitive axiom dependencies at elaboration time), without hashing imported `.lean` files or Lake build manifests.
4. **Whole-crate Kani source-tree & `#[cfg]` compilation graph:** In `cargo-kani` crate mode, v1 verifies syntactic `#[kani::proof]` harness presence and `mod`/`Cargo.toml` linkage and pins `Cargo.toml` as `config_sha256`; hashing every transitive `.rs` module in a crate and evaluating Rust `#[cfg(...)]` feature graphs via `cargo metadata` / `rustc` are out of v1 scope.
5. **Implicit Kani workspace manifest diffing:** `vacuity-check` enforces identical TLC `.cfg` and explicit `--config` hashes across spec and mutant runs and distinct spec/mutant bytes; diffing implicit workspace-wide Cargo manifests across multi-crate repositories is deferred to v2.

## SHA-256 Record Integrity

Every `run` and `vacuity-check` JSON output includes `receipt_sha256`, a tamper-evident SHA-256 hex digest of the canonical (recursively key-sorted) JSON payload pinning `spec_sha256`, optional `config_sha256` / `mutant_sha256`, `allow_axioms`, `tool`, `tool_version`, `bounds`, `verdict`, `vacuity`, and `counterexample`. For cryptographic authenticity across trust boundaries, set `GSTACK_FORMAL_SIGNING_KEY` so an HMAC-SHA256 signature (`hmac_sha256`) is emitted and verified with `verifyReceiptIntegrity(record, signingKey)` from `lib/formal-verify.ts`.

## Module Architecture

- `bin/gstack-formal-verify` — Isolated Bun CLI entrypoint (`#!/usr/bin/env -S bun --no-env-file --config=/dev/null`)
- `lib/formal-verify.ts` — Verification and vacuity-check orchestration, backend invocation, text formatters
- `lib/formal-verify-types.ts` — Shared types, verdict enums, exit codes, install hints
- `lib/formal-verify-paths.ts` — Workspace/output path confinement, atomic `0600` JSON writes, SHA-256/HMAC integrity, shell-free `--cmd` and `--bounds` parsers
- `lib/formal-verify-detect.ts` — Non-executing PATH/env/toolchain backend probe
- `lib/formal-verify-vacuity.ts` — Comment/string maskers and static vacuity checkers for Lean, Z3, and Kani
- `lib/formal-verify-classify.ts` — Deterministic backend classifiers and bounded counterexample extractors
