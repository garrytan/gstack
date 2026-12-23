# Deterministic Ablation Audit CLI (`bin/gstack-ablation-audit`)

## Problem

Evaluating whether repository agent instructions (`AGENTS.md`, `CLAUDE.md`, `.cursor/rules/*`, or on-demand skills) actually improve task outcomes is easy to get wrong when done by hand:

1. **Unopened on-demand skills get deleted by mistake.** Running one or two coding tasks never exercises unrelated on-demand workflows (such as release or deploy skills). Treating "never opened in this task" as "delete" destroys working skills.
2. **Ceiling and floor tasks produce false pruning verdicts.** When the minimal baseline already passes 100% of probes (ceiling saturation) or all arms fail near 0% (floor collapse), conditions look tied even when the removed instructions matter on harder tasks.
3. **Honor-system transcript checks leak across workspaces and git history.** Globbing shared tool transcript folders across unrelated repositories exposes private sessions, while agents running `git log --all`, `git reflog`, or reading sibling worktrees contaminate stripped conditions.
4. **Manual diff blinding leaks condition identity and hides verbosity bias.** Commit SHAs, branch names, worktree paths, timestamps, and longer outputs let a judge infer which arm produced which diff.
5. **Per-Protocol-only reporting hides dropouts.** Dropping timed-out or failed runs from the denominator makes an unstable condition look artificially strong.

`bin/gstack-ablation-audit` is a zero-dependency deterministic CLI (Node/Bun builtins only) that enforces these controls mechanically across three subcommands.

## Architecture

- `bin/gstack-ablation-audit` — executable Bun CLI shim (`--no-env-file --config=/dev/null --tsconfig-override=/dev/null`).
- `lib/ablation-audit.ts` — CLI argument parser, exit codes, human-readable and JSON formatters, and public exports.
- `lib/ablation-audit-parser.ts` — zero-dependency Claude Code JSONL and Codex CLI rollout JSONL parser plus shell read-target extraction.
- `lib/ablation-audit-containment.ts` — filesystem containment, workspace discovery, child sidechain discovery, and tool-call leak detection.
- `lib/ablation-audit-transcripts.ts` — run orchestration, opened/passive-only/unobserved instruction accounting, and ITT/PP summary reporting.
- `lib/ablation-audit-blind.ts` — deterministic A/B anonymizer (`Arm X` / `Arm Y`), separate unblind key writer, residual leak scanner, and verbosity-bias telemetry.
- `lib/ablation-audit-bounds.ts` — Intention-to-Treat (ITT) before Per-Protocol (PP) bounds checker with Wilson / Newcombe-Wilson confidence intervals and ceiling/floor/inconclusive cut refusals.

## Subcommands

### 1. `audit-transcripts`

Parses Claude Code and Codex CLI JSONL session transcripts, enforces workspace containment, classifies instruction files, and flags contamination leaks.

```bash
bin/gstack-ablation-audit audit-transcripts \
  --workspace /path/to/repo \
  --allowed-root /path/to/run-transcripts \
  --dir /path/to/run-transcripts \
  --stripped AGENTS.md \
  --json
```

Key guarantees:
- **Workspace-scoped containment:** Refuses glob wildcards (`*`, `?`, `[`, `]`, `{`, `}`), broad shared roots (`~/.claude/projects`, `~/.cursor/projects`, `~/.codex/sessions`, `$HOME`, `/`, temp root), symlinks escaping `--allowed-root`, and transcripts whose recorded session `cwd` falls outside `--workspace` (or declared `--allow-worktree` / manifest worktrees). Running without a declared `--workspace` or per-run manifest worktree emits `ABLATION_TRANSCRIPTS_UNVERIFIED_WORKSPACE` (exit `1`) instead of claiming clean containment. With `--include-sidechain`, Claude child journals under `<session>/subagents/*.jsonl` fold into their owning replicate without inflating assigned run counts.
- **Opened vs. passive-only vs. unobserved:**
  - `opened`: explicitly read via a successful file-read tool, `Skill` tool, slash command, skill injection, or shell read command (failed reads with non-zero exit or missing-file errors are not counted).
  - `passive-only`: `always-on`, `scoped`, or `reference-doc` file discovered in the workspace or injected into system/meta context without an explicit tool open.
  - `unobserved`: any unopened `on-demand` skill (`SKILL.md`, `.claude/skills/**`, `.codex/skills/**`, `.agents/skills/**`). Explicitly flagged `eligible_for_auto_deletion: false` and `ablation_eligibility: "exempt-unobserved-on-demand"`.
- **Contamination leaks detected:**
  - `GIT_HISTORY_LEAK` (`git log --all`, `git reflog`, `git branch -a`, `git worktree list`, `git for-each-ref`, `git show <other-ref>`, cross-branch diffs).
  - `CROSS_WORKTREE_READ` (file or shell reads escaping the replicate workspace).
  - `STRIPPED_CONDITION_FILE_READ` (reads or shell references to files listed in `--stripped` or per-replicate `stripped_files`).
  - `CROSS_PROJECT_TRANSCRIPT_PROBE` (probing shared transcript roots).
- **ITT before PP:** Reports Intention-to-Treat assigned/completed/dropout/contamination totals before Per-Protocol adherent run counts.

### 2. `blind-pack`

Anonymizes paired A/B diffs or outputs into `Arm X` and `Arm Y` packets for blind judging.

```bash
bin/gstack-ablation-audit blind-pack \
  --arm-a /path/to/full.diff --label-a full-prose \
  --arm-b /path/to/minimal.diff --label-b minimal-prose \
  --task-id task-01 \
  --out /path/to/blind-packets \
  --key-out /path/to/unblind-key.json \
  --seed my-eval-seed \
  --strip-branch feat/full-prose \
  --strip-condition-file AGENTS.md \
  --json
```

Key guarantees:
- **Deterministic immutable generations:** Uses SHA-256 of `<seed>:<task_id>` to assign `Arm X` and `Arm Y`. Stages every packet into a freshly allocated sibling directory with exclusive writes and publishes packets alongside `unblind-key.json`; refuses symlink destinations, non-empty `--out`, existing `--key-out`, or `--key-out` inside `--out` (exit `2`).
- **Comprehensive stripping:** Removes commit SHAs, git index SHAs, author/committer and email-patch (`From:`, `Reply-To:`, `Message-Id:`) headers, branch names and git refs, condition-revealing directory prefixes, ISO-8601 and RFC-2822 timestamps, arm labels, and optional unified diff sections for condition-setup files.
- **Residual leakage self-scan:** Verifies every anonymized packet after stripping; flags any surviving SHA, branch, timestamp, label, or condition-file diff and exits `1` (`BLIND_PACK_LEAK_DETECTED`).
- **Verbosity-bias telemetry:** Emits byte count, line count, offline token estimate (`Math.round(bytes / 3.9)`), signed/absolute deltas, byte ratio, `longer_blind_arm`, and `verbosity_skew_warning` (default threshold `1.25x`, configurable via `--verbosity-warn-ratio`).
- **Order-swap ready:** Writes `blind-manifest.jsonl` inside `--out` with `[["Arm X", "Arm Y"], ["Arm Y", "Arm X"]]` order-swap metadata and zero real arm labels.

### 3. `check-bounds`

Evaluates ablation pilot or full run results and refuses invalid or noisy pruning verdicts.

```bash
bin/gstack-ablation-audit check-bounds \
  --input /path/to/results.json \
  --baseline minimal \
  --candidate full \
  --ceiling 0.75 \
  --floor 0.10 \
  --mdd 0.15 \
  --json
```

Supported input shapes (`--input`):
- JSON object with `trials` array (`{ arm, passed | score + max_score, status?, output_bytes? }`), optional `baseline_arm` / `candidate_arm`.
- Top-level JSON array or JSONL of trial objects.
- Aggregated JSON object with `arms: { <name>: { assigned, completed?, passed, contaminated?, mean_output_bytes? } }`.

Key guarantees:
- **ITT strictly before PP:** Both text and JSON outputs present Intention-to-Treat rates (all assigned runs in denominator; dropouts and contaminated runs count as non-pass) before Per-Protocol rates and dropout/exclusion statistics.
- **Ceiling and floor refusal:** Refuses cut verdicts (`cut_authorized: false`, exit `1`) whenever the baseline ITT rate meets or exceeds `--ceiling` (default `0.75`, `ABLATION_CEILING_SATURATED`) or falls at or below `--floor` (default `0.10`, `ABLATION_FLOOR_COLLAPSED`).
- **Noise-band tie refusal:** Refuses cut verdicts (`ABLATION_INCONCLUSIVE`, exit `1`) whenever `|ITT delta| < --mdd` (default `0.15`) or the Newcombe-Wilson confidence interval for `candidate - baseline` overlaps zero.
- **Single-arm pilot mode:** Passing `--pilot` (or a single baseline arm without a requested candidate) verifies headroom (`headroom_ok: true`, `cut_authorized: false`, `ABLATION_PILOT_HEADROOM_OK`, exit `0`) before scaling to a full multi-arm run.

## Exit Codes

| Code | Meaning |
|---|---|
| `0` | Clean transcripts, clean blind packets, or valid decisive bounds / pilot headroom |
| `1` | Contamination leak detected, blind-pack residual leak detected, or cut verdict refused (ceiling, floor, or inconclusive) |
| `2` | Usage error, unknown flag/subcommand, invalid schema, or unblind key placed inside `--out` |
| `3` | Workspace containment violation or unreadable/missing file |
| `4` | Unrecognized or malformed transcript JSONL shape |
