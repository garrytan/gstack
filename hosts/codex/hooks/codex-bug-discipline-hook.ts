#!/usr/bin/env -S bun --no-env-file --config=/dev/null
/**
 * codex-bug-discipline-hook — the bug-fix discipline hook on Codex. Runs the same
 * UserPromptSubmit hook as Claude Code's (hosts/claude/hooks/bug-discipline-hook.ts)
 * with host codex. Same switch (bug_discipline), same deadline, same trace log.
 */
import { runBugDisciplineHook } from '../../claude/hooks/bug-discipline-hook.ts';

runBugDisciplineHook('codex');
