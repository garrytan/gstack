<!-- AUTO-GENERATED from scripts/resolvers/preamble-hoist.ts — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
# gstack shared preamble 61cf07a4830e

## Claims Need Evidence

- Limits: verbatim error/doc/probe; probe first. Runs: cmd+rev; no silenced stderr; evidence kind+gaps; checked null=ok; repeat reads=1 datum.

## Ground Rules

- No env/git/proc dumps (`env`, bare `printenv`, `set`/`-x`, `export`/`-p`/`-n`/`$(...)`, `declare -p`/`-x`, `typeset -p`, `git config --list`/`-l`, `ps aux`/`-ef`/`-o args`, `docker top ... args`, `docker inspect` Env); by name (`git config --get <k>`, `[ -n "${NAME:-}" ] && echo set`).
- State `bin/gstack-paths --get GSTACK_STATE_ROOT`; CI `gstack-pr-wait <n> --until green`; no placeholders.

## Completion Status

- End **DONE**/**DONE_WITH_CONCERNS**/**BLOCKED**/**NEEDS_CONTEXT**; last (PLAN MODE EXCEPTION; `--outcome success|error|abort|unknown`, `--used-browse yes|no`):
```bash
~/.claude/skills/gstack/bin/gstack-skill-end --skill "SKILL_NAME" --outcome OUTCOME --session-id "SESSION_ID" --tel-start "TEL_START" --used-browse USED_BROWSE
```
- Ask one decision per `AskUserQuestion` (ELI10, Recommendation; `headless`→BLOCKED; `CONDUCTOR_SESSION: true`→prose+STOP; `QUESTION_TUNING: true`→`gstack-question-preference`, `<gstack-qid:id>`, `(recommended)`). Full: `~/.claude/skills/gstack/references/preamble-full.md`.
