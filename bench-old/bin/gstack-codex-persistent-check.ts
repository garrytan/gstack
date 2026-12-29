#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * gstack-codex-persistent-check — thin CLI for Codex Persistent-mode detection
 * and atomic per-thread claim tracking. Prints fixed enum stdout only.
 */
import {
  checkCodexPersistentGuard,
  classifyPersistentGuardSkill,
  type PersistentGuardClass,
} from '../lib/codex-persistent';

function parseArgs(argv: readonly string[]): { mode: 'guard' | 'help'; skill?: string; className?: PersistentGuardClass } {
  let mode: 'guard' | 'help' = 'guard';
  let skill: string | undefined;
  let className: PersistentGuardClass | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') return { mode: 'help' };
    if (arg === 'guard') { mode = 'guard'; continue; }
    if (arg === '--skill' && i + 1 < argv.length) { skill = argv[++i]; continue; }
    if (arg === '--class' && i + 1 < argv.length) {
      const val = argv[++i];
      if (val === 'general' || val === 'deploy-safety') className = val;
    }
  }
  return { mode, skill, className };
}

const parsed = parseArgs(process.argv.slice(2));
if (parsed.mode === 'help') {
  console.log('Usage: gstack-codex-persistent-check guard [--skill NAME] [--class general|deploy-safety]');
  process.exit(0);
}

const result = checkCodexPersistentGuard({
  skill: parsed.skill,
  className: parsed.className ?? classifyPersistentGuardSkill(parsed.skill),
});
console.log(`PERSISTENT_GUARD: ${result.status}`);
