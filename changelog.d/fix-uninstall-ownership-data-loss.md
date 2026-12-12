---
important: data-loss
---
- Fixed `bin/gstack-uninstall` deleting unowned user files outside its confirmation preview: preview, preflight checks, and removal now share one ownership-verified deletion plan across all global and project-local skill directories. Entries that are not provably gstack-managed (including user-authored `gstack-*` directories, non-gstack symlinks, plain files, and mixed directories) are left untouched and reported, preflight now also checks enclosing Git repositories for tracked or uncommitted files before deleting anything, project-local `.claude/skills` cleanup now removes inner gstack `SKILL.md` links and `_gstack-command` aliases cleanly without harming unrelated or mixed siblings, and `CODEX_HOME` is honored consistently for Codex skills as well as hooks.
