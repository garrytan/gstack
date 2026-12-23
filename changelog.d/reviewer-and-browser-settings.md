---
important: security
---
### Fixed
- Includes a security fix. Please update.

### Changed
- When Claude Code gives a second opinion on a project, it now uses only your own Claude Code settings. It still reads the project's `CLAUDE.md` and rules, and still skips files the project tells Claude not to read. It no longer loads `CLAUDE.local.md`, a subfolder's own `CLAUDE.md`, or settings saved only in the project, such as a model or provider. If a review needs that model or provider, set it in your own `~/.claude/settings.json`.
- `/modernize` now says, before it opens a pull request's files and runs its tests, that trusting the author is your call.
