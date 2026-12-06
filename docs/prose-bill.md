# Repo agent-prose bill (`gstack-prose-bill`)

`bin/gstack-prose-bill` is a free, offline, zero-dependency CLI that measures
any repository's agent instruction prose footprint across load tiers, detects
deterministic static bloat, and ratchets always-on context budgets in CI.

Use `gstack-prose-bill` when auditing a repository's `AGENTS.md`, `CLAUDE.md`,
`GEMINI.md`, `.cursorrules`, `.cursor/rules/*`, `.claude/rules/*`, skills,
and architecture specs. For installed gstack skill catalogs, see
[Per-skill context bill](context-bill.md); for a single skill folder, use
`bin/gstack-skill-bill`.

## Usage

```bash
gstack-prose-bill [options] [repo-dir]
```

### Options

| Flag | Description |
|---|---|
| `--repo <dir>` | Target repository directory (defaults to current working directory). |
| `--include-docs` | Also bill `docs/adr/**`, `docs/architecture/**`, and Markdown/text specs linked from root always-on instructions under the `reference-doc` tier. Off by default. |
| `--json` | Emit machine-readable JSON (`schemaVersion: 1`). |
| `--markdown` | Emit Markdown summary tables for PR comments or docs. |
| `--budget <tokens>` | Exit `1` if `always-on` estimated tokens exceed `<tokens>` or if the scan was truncated/unreadable. |
| `--budget-bytes <n>` | Exit `1` if `always-on` bytes exceed `<n>` or if the scan was truncated/unreadable. |
| `--diff <base-ref>` | Compare the live working tree against a tracked git commit, branch, or tag (offline via `GIT_NO_LAZY_FETCH=1`, read-only; warns when gitignored local files such as `CLAUDE.local.md` are billed). |
| `-h, --help` | Show usage text and exit `0`. |

### Exit codes

- `0`: report generated (and within budget when `--budget` or `--budget-bytes` is set).
- `1`: always-on prose exceeded the configured budget, or `--diff <base-ref>` could not resolve the git ref.
- `2`: usage error (unknown flag, conflicting flags, invalid budget, or missing/non-directory repository path).

## Load tiers

Every discovered file is assigned to one of four load tiers so on-demand skills
are never conflated with always-on prompt overhead:

| Tier | Matched files | Ablation safety |
|---|---|---|
| `always-on` | Root `AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, `GEMINI.md`, `CODEX.md`, `.cursorrules`, `.windsurfrules`, `.clinerules`, `.github/copilot-instructions.md`, `.claude/CLAUDE.md`, unconditional `.claude/rules/*` (no `paths:`/`globs:`), `.cursor/rules/*` with `alwaysApply: true`, and global `.github/instructions/*` (`applyTo: "**"`). | Gated by `--budget` and `--budget-bytes` (fails closed on truncated scans). |
| `scoped` | `.cursor/rules/*` (without `alwaysApply: true`), path-scoped `.claude/rules/*` (with `paths:`/`globs:`), `.github/instructions/*`, `.windsurf/rules/*`, `.clinerules/*`, and nested subdirectory `AGENTS.md` / `CLAUDE.md` / `GEMINI.md` / `CODEX.md`. | Loaded only when matching paths or subdirectories are in scope. |
| `on-demand` | `SKILL.md`, `skills/**`, `.agents/skills/**`, `.claude/skills/**`, `.codex/skills/**`, `.cursor/skills/**`, `.claude/commands/**`, and `.claude/agents/**`. | Marked `exemptFromSingleTaskAblation: true` so single-task checks do not misclassify dormant skills as dead prose. |
| `reference-doc` | Opt-in via `--include-docs`: `docs/adr/**`, `docs/adrs/**`, `docs/architecture/**`, plus repo-relative Markdown/text files linked or `@file`-included from root `always-on` files. | Separate from `always-on` budget. |

Source templates (`*.tmpl`), dependency/build folders (`node_modules`, `.git`,
`dist`, `build`, `.venv`, `target`, `vendor`, etc.), and nested test fixture
folders (`test/fixtures`, `tests/fixtures`, `__fixtures__`) are excluded.
Intra-repo symlinks pointing to another file in the same tier (for example,
`CLAUDE.md -> AGENTS.md`) are listed in `files` with `symlinkTarget` and
`deduplicated: true`, counted once in tier totals, and never flagged as duplicate
host prose.

## Token estimates and re-read cost

Token counts use the offline calibrated estimate `bytes / 3.9` (shared with
`bin/gstack-context-bill`; bytes are exact, single-file estimate band ±40%).
Each file and tier also reports cumulative cached re-read tokens across
10-turn and 25-turn sessions (`tokens × 10` and `tokens × 25`).

## Static bloat checks

All checks are deterministic and run locally with zero LLM calls:

- `DUPLICATE_HOST_PROSE`: flags root or sibling instruction files sharing at least 50% of normalized meaningful lines (minimum 5 lines each) and suggests consolidating behind a symlink or `@AGENTS.md` include.
- `DUPLICATE_BLOCK`: flags verbatim 5+ line (`>= 240` character) prose blocks repeated across distinct instruction files.
- `TREE_DUMP`: flags directory tree dumps of 5 or more box-drawing (`├──`, `└──`) or ASCII (`|--`, `+--`, `` `-- ``) connector lines that restate the filesystem.
- `STALE_REPO_PATH`: checks backticked repo-relative paths and Markdown links outside fenced code blocks in `always-on` and `scoped` files against disk, ignoring URLs, placeholders, globs, and code fences.
- `RESTATED_SCRIPTS`: flags `always-on` files that mirror large catalogs of `package.json` scripts or `Makefile` targets.
- `SYMLINK_ESCAPE`: flags any symlink or `--include-docs` link resolving outside the target repository root.

## CI ratchet examples

```bash
# Print a human-readable bill for the current repository
bun --no-env-file --config=/dev/null bin/gstack-prose-bill

# Fail CI if always-on instructions exceed 8,000 estimated tokens
bun --no-env-file --config=/dev/null bin/gstack-prose-bill --budget 8000

# Compare branch delta against main, including ADRs and root-linked specs
bun --no-env-file --config=/dev/null bin/gstack-prose-bill --include-docs --diff main --markdown
```

## Security invariants

- Strictly read-only: never writes files inside the target repository.
- Zero third-party npm dependencies: uses Node/Bun builtins and local repo helpers only, so copied runtime roots without `node_modules` run standalone.
- Symlink and path-traversal containment: inspects path components, refuses symlinks or `../` links resolving outside the repository's real root, verifies opened file descriptors on Linux via `/proc/self/fd`, skips FIFOs/sockets/device nodes without blocking, and bounds walk depth, entry count, symlink expansion, and read bytes (failing `--budget` closed on any truncation).
