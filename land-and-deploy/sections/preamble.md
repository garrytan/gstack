<!-- AUTO-GENERATED from scripts/resolvers/preamble-hoist.ts — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
# gstack shared preamble f8d13c870224

## Claims Need Evidence

- Limits: verbatim err/doc/probe; probe 1st. Runs: cmd+rev; no muted stderr; kind+gaps; null=ok; repeat=1.

## Ground Rules

- No dumps (`env`, bare `printenv`, `set`/`-x`, `export`/`-p`/`-n`/`$(...)`, `declare -p`/`-x`, `typeset -p`, `git config --list`/`-l`, `ps aux`/`-ef`/`-o args`, `docker top ... args`, `docker inspect` Env); use `git config --get <k>`, `[ -n "${NAME:-}" ] && echo set`.
- State `~/.claude/skills/gstack/bin/gstack-paths --get GSTACK_STATE_ROOT`; CI `gstack-pr-wait <n> --until green`; no placeholders.

## Completion Status & Questions

- **DONE**/**DONE_WITH_CONCERNS**/**BLOCKED**/**NEEDS_CONTEXT**; last (PLAN MODE EXCEPTION; set `SKILL_NAME`, `--outcome success|error|abort|unknown`, `--used-browse yes|no`):
```bash
~/.claude/skills/gstack/bin/gstack-skill-end --skill "SKILL_NAME" --outcome OUTCOME --session-id "SESSION_ID" --tel-start "TEL_START" --used-browse USED_BROWSE
```
- Ask one decision per `AskUserQuestion` (ELI10, Recommendation; `headless`→BLOCKED; `CONDUCTOR_SESSION: true`→prose+STOP; `QUESTION_TUNING: true`→`gstack-question-preference`, `<gstack-qid:id>`, `(recommended)`). Full: `~/.claude/skills/gstack/references/preamble-full.md`.
