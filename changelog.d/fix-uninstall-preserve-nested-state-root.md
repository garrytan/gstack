---
important: data-loss
---
- **Prevent `gstack-uninstall` from deleting relocated state roots nested inside project `.gstack/` or `.gstack-worktrees/`:** When `GSTACK_STATE_ROOT`, `GSTACK_HOME`, `GSTACK_STATE_DIR`, or `CLAUDE_PLUGIN_DATA` points to a directory inside a repository's `.gstack/` or `.gstack-worktrees/` (whether unindexed or mixed with git-tracked policy files and gitignored state), `gstack-uninstall` now refuses with exit 2 before modifying or deleting any file, names the conflicting kept state root, and advises passing `--keep-state` or relocating the state root. Symlinked parent directories are normalized before containment checks, symlinked targets that are only being unlinked are never followed, and ordinary `.gstack/` cleanup and `--keep-state` behavior are unchanged.
