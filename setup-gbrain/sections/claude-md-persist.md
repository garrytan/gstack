<!-- AUTO-GENERATED from claude-md-persist.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
Find-and-replace (or append) the section. Block format depends on mode:

### Path 4 (Remote MCP)

```markdown
## GBrain Configuration (configured by /setup-gbrain)
- Mode: remote-http
- MCP URL: {MCP_URL}
- Server version: gbrain v{SERVER_VERSION}  (from Step 4c verify)
- Setup date: {today}
- MCP registered: {Claude Code, Codex, or none} (user scope)
- Token: Claude Code keeps it in ~/.claude.json; Codex reads GBRAIN_MCP_TOKEN at launch (do not commit; never written to CLAUDE.md or AGENTS.md)
- Artifacts repo: {gstack_artifacts_remote URL or "none"}
- Artifacts sync: {off|artifacts-only|full}
- Current repo policy: {read-write|read-only|deny|unset}
```

The bearer token is **never** written to CLAUDE.md or AGENTS.md (both are
checked in to git in many projects). It lives only in `~/.claude.json` where
`claude mcp add` placed it, and in whatever environment the user starts
Codex from.

### Paths 1, 2a, 2b, 3 (Local stdio)

```markdown
## GBrain Configuration (configured by /setup-gbrain)
- Mode: local-stdio
- Engine: {pglite|postgres}
- Config file: ~/.gbrain/config.json (mode 0600)
- Setup date: {today}
- MCP registered: {Claude Code, Codex, or none}
- Artifacts sync: {off|artifacts-only|full}
- Current repo policy: {read-write|read-only|deny|unset}
```

### Where to write it

Write the block to the repo root's CLAUDE.md, and to AGENTS.md (Codex reads
AGENTS.md, not CLAUDE.md) when AGENTS.md already exists or Step 5a registered
Codex. Each file gets exactly one block: replace the existing
`## GBrain Configuration (configured by /setup-gbrain)` section through the
next `## ` heading or EOF, else append it.

Resolve each file first (`realpath`): AGENTS.md is often a symlink to
CLAUDE.md or the reverse, so write each resolved file once. Write the complete
new content to `<resolved>.setup-gbrain.tmp` beside the resolved file and
`mv` it over that resolved path, never over the link (which would replace the
link with a copy). Start the tmp with `cp -p <resolved> <tmp>` so it keeps the
file's mode on macOS and Linux, then write the new content into it. A file
that does not exist yet skips `realpath` and `cp -p`: write the tmp fresh
beside the repo-root path and `mv` it there. Skip, with a warning, a resolved file outside the repo
(`git rev-parse --show-toplevel`). Do not crash if a file is unwritable: warn
and continue.

Do not write a `## GBrain Search Guidance` block here. `/sync-gbrain` is its
only writer: it writes the block after its read check confirms this repo's
code index answers, and replaces any older block under the same heading.
Step 10 offers to run `/sync-gbrain`.
