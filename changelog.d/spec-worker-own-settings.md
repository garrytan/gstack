---
important: security
---
### Fixed
- Includes a security fix. Please update.

### Changed
- When you start `/spec --execute` from a tool other than Claude Code, such as Codex, the Claude Code worker now uses only your own Claude Code settings, not the project's. If only the project's settings let it edit files, the worker stops and tells you which tool to allow in `~/.claude/settings.json`. It's told to read the project's `CLAUDE.md` and `AGENTS.md` first. Nothing changes when you start it from Claude Code.
