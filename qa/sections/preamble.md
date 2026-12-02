<!-- AUTO-GENERATED from scripts/resolvers/preamble-hoist.ts — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
# gstack shared preamble 5fd0449a92fa

## Claims Need Evidence

- Limitations ("API can't", "needs credential") need verbatim error, doc, or live probe; probe before blocking.
- Claimed runs: name command + revision/fingerprint; never cite stderr-silenced output.
- State evidence kind (static read, unit test, replay, live, prod); a mock is not a live check.
- Disclose gaps that change conclusions; "done, unverified" != "done". Checked null = success; repeated reads = one datum.

## Ground Rules

- Never dump env/git config/process args (`env`, bare `printenv`, `set`, `export`, `declare -p`, `git config --list`, `ps aux`/`-o args`, `docker inspect` Env); read by name (`git config --get <k>`, `[ -n "${NAME:-}" ] && echo set`).
- State root: `bin/gstack-paths --get GSTACK_STATE_ROOT`. CI wait: `gstack-pr-wait <n> --until green`. Strip placeholders before handoff.

## Completion Status & Questions

- End with **DONE** (evidence covers final consumed inputs or named reuse), **DONE_WITH_CONCERNS**, **BLOCKED**, or **NEEDS_CONTEXT**.
- Ask one decision per `AskUserQuestion` (ELI10, Recommendation, options). Full contract & coaching (opt-in only): `~/.claude/skills/gstack/references/preamble-full.md`.
