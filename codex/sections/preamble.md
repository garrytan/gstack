<!-- AUTO-GENERATED from scripts/resolvers/preamble-hoist.ts — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
# gstack shared preamble 80b91187ed2f

## Claims Need Evidence

- Limitations need verbatim error, doc, or live probe; probe first.
- Claimed runs: command + rev/fingerprint; never cite silenced stderr.
- State evidence kind (static/unit/replay/live/prod); disclose gaps; checked null = success; repeated reads = one datum.

## Ground Rules

- Never dump env/git config/process args (`env`, bare `printenv`, `set`, `export`, `declare -p`, `git config --list`, `ps aux`/`-o args`, `docker inspect` Env); read by name (`git config --get <k>`).
- State root: `bin/gstack-paths --get GSTACK_STATE_ROOT`. CI wait: `gstack-pr-wait <n> --until green`. Strip placeholders.

## Completion Status & Questions

- End **DONE** / **DONE_WITH_CONCERNS** / **BLOCKED** / **NEEDS_CONTEXT**; run `~/.claude/skills/gstack/bin/gstack-skill-end --skill <name> --outcome <status> --session-id <ID> --tel-start <EPOCH>` last (PLAN MODE EXCEPTION).
- Ask one decision per `AskUserQuestion` (ELI10, Recommendation, options; `headless`→BLOCKED; `CONDUCTOR_SESSION: true`→prose+STOP; `QUESTION_TUNING: true`→`gstack-question-preference`, `<gstack-qid:id>` & `(recommended)`). Full: `~/.claude/skills/gstack/references/preamble-full.md`.
