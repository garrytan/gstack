### Fixed
- **Hermes and external host installs under `~/.claude/skills/gstack`:** Keep the absolute install path intact when rewriting Claude paths for Hermes and other external hosts so generated skill start commands and runtime root assignments point to the real checkout instead of a missing host directory (Fixes #5386, reported by @Ruanon; rebuilt from #5482 by @RealAdhi).
