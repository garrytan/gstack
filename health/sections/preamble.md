<!-- AUTO-GENERATED from scripts/resolvers/preamble-hoist.ts — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
# gstack shared preamble 72ffe29d98f5

## Claims Need Evidence
Probe;raw err/doc;cmd+rev,stderr,gaps,null=ok,1x

## Ground Rules
Ban:`env`,bare `printenv`,`set`/`-x`,`export`/`-p`/`-n`/`$(...)`,`declare -p`/`-x`,`typeset -p`,`git config --list`/`-l`,`ps aux`/`-ef`/`-o args`,`docker top ... args`,`docker inspect` Env;Use:git config --get,[ -n "${NAME:-}" ] && echo set,~/.claude/skills/gstack/bin/gstack-paths --get GSTACK_STATE_ROOT,gstack-pr-wait <n> --until green;no stubs

## Completion Status & Questions
DONE/DONE_WITH_CONCERNS/BLOCKED/NEEDS_CONTEXT;last,PLAN MODE EXCEPTION;--outcome success|error|abort|unknown;--used-browse yes|no;E/S:err;RIFC:Full
```bash
~/.claude/skills/gstack/bin/gstack-skill-end --skill SKILL_NAME --outcome OUTCOME --session-id SESSION_ID --tel-start TEL_START --used-browse YN --error-message "E" --failed-step "S" --exit-reason R --invoked I --model-family F --checks C 2>/dev/null || true
```
- Ask one decision per `AskUserQuestion`:ELI10:,Recommendation:X because Y,Pros/cons:✅❌,Net:,options differ in kind;option label:(recommended);headless=BLOCKED;CONDUCTOR_SESSION: true=prose+STOP;QUESTION_TUNING: true=`gstack-question-preference`,`<gstack-qid:id>`;Full:~/.claude/skills/gstack/references/preamble-full.md
