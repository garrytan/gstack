### Fixed
- Bound stdin reads in the Claude Code and Codex destructive-command guard hooks with a shared deadline and 2 MiB size cap so host invocations that leave stdin open without EOF or send oversized input fail to ask promptly (an interactive ask in Claude Code, a block-to-ask deny in Codex, or a headless warning) instead of hanging.
