<!-- AUTO-GENERATED from scripts/resolvers/preamble-hoist.ts — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
# gstack shared preamble 16d345f02157

## Claims Need Evidence
- Probe 1st;verbatim err/doc;cmd+rev,stderr on,kind+gaps,null=ok,1x

## Ground Rules
- No dump:`env`,bare `printenv`,`set`/`-x`,`export`/`-p`/`-n`/`$(...)`,`declare -p`/`-x`,`typeset -p`,`git config --list`/`-l`,`ps aux`/`-ef`/`-o args`,`docker top ... args`,`docker inspect` Env;git config --get;[ -n "${NAME:-}" ] && echo set;~/.claude/skills/gstack/bin/gstack-paths --get GSTACK_STATE_ROOT;gstack-pr-wait <n> --until green;no placeholders

## Completion Status & Questions
- DONE/DONE_WITH_CONCERNS/BLOCKED/NEEDS_CONTEXT;PLAN MODE EXCEPTION;--outcome success|error|abort|unknown;--used-browse yes|no
```bash
~/.claude/skills/gstack/bin/gstack-skill-end --skill SKILL_NAME --outcome OUTCOME --session-id SESSION_ID --tel-start TEL_START --used-browse YN --error-message "" --failed-step "" --exit-reason R --invoked I --model-family F --checks C 2>/dev/null || true
```
- Ask one decision per `AskUserQuestion`:ELI10:,Recommendation:X because Y,Pros/cons:✅❌,Net:,options differ in kind;option label:(recommended);headless=BLOCKED;CONDUCTOR_SESSION: true=prose+STOP;QUESTION_TUNING: true=`gstack-question-preference`,`<gstack-qid:id>`;~/.claude/skills/gstack/references/preamble-full.md
