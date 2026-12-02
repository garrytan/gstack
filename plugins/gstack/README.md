# gstack installer plugin for Claude Code

Install gstack in Claude Code from the gstack marketplace:

```bash
/plugin install gstack --marketplace garrytan/gstack
```

Or on earlier Claude Code versions:

```bash
/plugin marketplace add garrytan/gstack
/plugin install gstack@gstack
```

## What this plugin does

gstack's skills rely on compiled browser and document binaries built on your machine by `./setup`. Because Claude Code plugins do not run post-install build scripts, this plugin acts as a lightweight installer companion:

1. **SessionStart check (`hooks/hooks.json` -> `scripts/session-start.sh`)**: Runs locally on `SessionStart` events with no network calls and checks only an absolute user-scoped Claude skills directory (`${CLAUDE_CONFIG_DIR:-~/.claude}/skills/gstack`) for gstack's compiled tools and linked Claude skills—never scanning untrusted project repositories or relative paths. When setup is missing or incomplete, it tells Claude the exact one-step fix. When gstack is already set up, it stays silent.
2. **Installer command (`/gstack:gstack-setup`)**: Walks Claude through cloning `https://github.com/garrytan/gstack.git` into `${CLAUDE_CONFIG_DIR:-~/.claude}/skills/gstack`, running `./setup` (which installs the Core-10 workflow skills by default; pass `--pack <name>`, `--include <skill>`, or `--pack full` to add opt-in packs), and verifying the installation with `gstack-paths --explain` and `gstack-doctor`.
3. **Unified state root**: Both the `SessionStart` hook and `/gstack:gstack-setup` clear `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA` before invoking gstack tools, so gstack always uses your normal state root (`~/.gstack`, or `GSTACK_HOME` if configured) rather than splitting settings into a separate plugin data directory.

## Requirements

- Claude Code
- Git (on Windows, Git Bash must be on `PATH` for both the `SessionStart` hook and `./setup`)
- Bun v1.4.2 or later (Windows also requires Node.js)

## Privacy and network behavior

The `SessionStart` hook makes no network requests, reads no files outside your local gstack installation path, and does not collect or transmit data. Running `/gstack:gstack-setup` clones the public `garrytan/gstack` repository from GitHub and runs `./setup` locally at your request. Full documentation: [docs/claude-plugin.md](https://github.com/garrytan/gstack/blob/main/docs/claude-plugin.md).

## License

MIT
