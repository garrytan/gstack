# Opt-in experimental lab mode (`gstack-lab`)

Use `bin/gstack-lab` when you want to test private workflow changes against a real repository without risking your stable gstack installation or your project history.

**Core rule:** rolling back the tool must never roll back your work. Switching between a lab checkout and stable gstack never deletes or resets your repository edits, git history, approvals, open review blockers, or stable setup files.

## How isolation works

Each lab lives under `~/.local/share/gstack-labs/<name>/` (override with `GSTACK_LABS_ROOT`) and separates tool files from work history in two layers:

- **Standalone clone with fail-closed push locks.** `gstack-lab init` creates a separate `git clone --no-hardlinks` on branch `lab/<name>` (never a `git worktree`), locks the push URL on every remote to `https://disabled.invalid/private-lab.git`, and installs an executable `.git/hooks/pre-push` hook that exits `1`. Your stable checkout and its `.git/config` stay untouched.
- **Isolated setup directories.** When running `./setup --lab-mode`, `gstack-lab` points `GSTACK_STATE_ROOT` at `<lab>/setup-state`, Claude skills at `<lab>/claude/skills`, and Codex skills at `<lab>/codex`. Your stable `~/.gstack/installs.tsv`, `~/.gstack/config.yaml`, `~/.gstack/.last-setup-version`, `~/.claude`, and `~/.codex` stay byte-for-byte unchanged.
- **Shared work history with two-way provenance.** At runtime, `GSTACK_STATE_ROOT` stays on your normal state root so branch review history and project files remain visible. Every review row, ledger entry, approval, run manifest, and pregate file written from a lab session carries `tool_channel: "lab"` provenance, and `bin/gstack-skill-start` prints `LAB_ACTIVE`, `TOOL_ROOT`, and `TOOL_HEAD` so you can verify which checkout ran.
- **No background updates and no automatic publishing.** Lab mode disables automatic self-upgrades, skips telemetry and cross-machine artifact sync, and refuses remote-mutating `gstack-ship-queue` and `--pr` body mutations until you return to stable.
- **Trust boundary.** `gstack-lab` assumes the local user owns `~/.local/share/gstack-labs/<name>/`. Its checks guard against accidental `git worktree` checkouts, inherited `GIT_*` repo overrides, global `core.hooksPath`, `core.worktree`, and symlinks on managed lab paths rather than an adversary with write access to arbitrary `.git/*` internals inside the user's own lab directory.

## Quickstart (zero `eval`)

`gstack-lab` never asks you to run `eval`. Use `run` for a single scoped command, or dot-source the mode-0600 file that `on` and `off` write.

### Run one command in lab mode

```bash
# 1. Create an isolated lab clone from your stable checkout (or pass --from <path-or-bundle>)
bin/gstack-lab init my-exp

# 2. Edit files inside ~/.local/share/gstack-labs/my-exp/repo and commit locally
# 3. Run one command against your project using the lab tool checkout
bin/gstack-lab run my-exp -- gstack-skill-start --skill review
```

When that command exits, your shell is already back on stable gstack.

### Switch your current shell and roll back

```bash
# Activate a lab (creates it first if it does not exist)
bin/gstack-lab on my-exp
. ~/.local/share/gstack-labs/my-exp/launch.env

# Check active channel, lab commit, push-lock state, and drift
bin/gstack-lab status

# Return this shell to stable and restore prior environment variables
bin/gstack-lab off
. ~/.local/share/gstack-labs/my-exp/rollback.env
```

`use` is an alias for `on`, and `rollback` is an alias for `off`. To keep interactive Claude Code credentials intact, `CLAUDE_CONFIG_DIR` is left alone in interactive shells unless you pass `--isolated-claude-config` (unattended and headless sessions isolate it automatically). Without `--isolated-claude-config`, lab binaries on `PATH` and `channel=lab` provenance are active, while interactive Claude Code still reads stable `~/.claude/skills` until you pass `--isolated-claude-config`. Similarly, `CODEX_HOME` is redirected to `<lab>/codex` only when Codex skills are installed (`--host codex` or `--host auto`), keeping `~/.codex` credentials intact for Claude-only labs.

## Subcommands

| Command | What it does |
|---|---|
| `gstack-lab init <name> [--from <path-or-bundle>] [--host claude\|codex\|auto] [--skip-setup]` | Creates a push-locked standalone clone at `lab/<name>`, runs isolated `./setup --lab-mode`, and writes mode-0600 `launch.env` and `rollback.env`. |
| `gstack-lab on\|use <name> [--isolated-claude-config] [--env-file <path>]` | Initializes the lab if missing, verifies push locks and isolated setup, and writes the mode-0600 launch file to apply with `. <file>`. |
| `gstack-lab run <name> [--reload [--from <path-or-bundle>]] -- <cmd...>` | Runs `<cmd>` in a scoped lab child environment. `--reload` refuses dirty trees and non-ancestor commits, applying strict `--ff-only` updates only. |
| `gstack-lab off\|rollback [<name>] [--env-file <path>]` | Writes the mode-0600 rollback file that restores previously saved variables without modifying any repository or work history. |
| `gstack-lab status [<name>] [--json]` | Prints the active channel, stable root, work state root, push-lock status, dirty count, and commits ahead or behind base. |
| `gstack-lab list [--json]` | Lists every lab clone under `GSTACK_LABS_ROOT`. |
| `gstack-lab remove <name> [--force]` | Deletes a lab directory under `GSTACK_LABS_ROOT`. Refuses when the lab has dirty files or unbacked commits unless `--force` is passed. |

## How rollback protects your work

When you exit `gstack-lab run` or source `rollback.env`, three safeguards hold:

1. **Your project files and git history stay intact.** `gstack-lab` never runs `git reset`, `git checkout`, or file deletions in your working repository.
2. **Prior environment variables are restored cleanly.** The launch file snapshots pre-existing `GSTACK_CAPY_ROOT`, `GSTACK_ROOT`, `GSTACK_CLAUDE_INSTALL_ROOT`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GSTACK_PIN_REASON`, upgrade flags, and `PATH` once, and `rollback.env` puts those exact values back instead of blindly unsetting them.
3. **Stable review state stays authoritative.** After rollback, stable gstack still sees your branch review history and open critical blockers. A lab-originated clean review, stop clearance, approval, or pregate pass never overrides a stable blocker or authorizes stable publishing.

Already-running shells or background tools keep the environment they started with until you restart them or source `rollback.env`.

## Manual contribution workflow

`gstack-lab` never pushes commits or opens pull requests on your behalf. When an experiment proves useful and you want to contribute it upstream, package the change manually from the lab clone:

```bash
# 1. Inspect your experimental commits
git -C ~/.local/share/gstack-labs/my-exp/repo log --oneline origin/main..HEAD

# 2. Export clean patches to a local directory
git -C ~/.local/share/gstack-labs/my-exp/repo format-patch -o /tmp/my-exp-patches origin/main..HEAD

# 3. Scan every exported patch for secrets or local paths before applying them to a public branch
(set -e; for f in /tmp/my-exp-patches/*.patch; do bin/gstack-redact --repo-visibility public --from-file "$f"; done)
```

Apply only the reviewed patches you want onto a fresh branch in a normal fork checkout, run the test suite, and open a pull request through your normal GitHub workflow.

## Platform support

`gstack-lab` supports macOS and Linux. On Windows, `bin/gstack-lab` exits with `LAB_UNSUPPORTED_PLATFORM` rather than running untested symlink or shell isolation logic (see [support-tiers.md](support-tiers.md)).
