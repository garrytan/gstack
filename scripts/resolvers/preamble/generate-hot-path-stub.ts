import type { TemplateContext } from '../types';
import { getHostConfig } from '../../../hosts/index';
import { generateModelOverlay } from '../model-overlay';

/**
 * Lean hot-path preamble stub (GST-4723 / scale-v2 B1.2a).
 *
 * Replaces the 23.3 KB eager sections/preamble.md with a lean startup stub
 * (<= 1,400 bytes / ~350-360 estimated tokens on Claude; <= 1,800 bytes on
 * fresh-shell env-var hosts including the runtime-root prelude) carrying ONLY
 * essential pinned ground rules:
 *   - Claims Need Evidence
 *   - Ground Rules (full banned secret-dump list + safe state-root pointer)
 *   - Completion Status (self-contained fenced gstack-skill-end command)
 *   - AskUserQuestion contract pointer + opt-in references/preamble-full.md
 *
 * Non-hot-path coaching, voice, writing-style, lake-completeness, telemetry
 * prose, upgrade-check, brain-sync, and full AUQ templates live in opt-in
 * references/preamble-full.md (or --loadout full) and are never eagerly loaded.
 */
export const HOT_PATH_PREAMBLE_MAX_BYTES = 1400;
export const FULL_PREAMBLE_REFERENCE_PATH = 'references/preamble-full.md';

export function fullPreambleRefPath(ctx: TemplateContext): string {
  return `${ctx.paths.skillRoot}/${FULL_PREAMBLE_REFERENCE_PATH}`;
}

export function generateHotPathPreambleStub(ctx: TemplateContext): string {
  const refPath = fullPreambleRefPath(ctx);
  const stub = [
    '## Claims Need Evidence',
    '',
    '- Limits: verbatim err/doc/probe; probe 1st. Runs: cmd+rev; no muted stderr; kind+gaps; null=ok; repeat=1.',
    '',
    '## Ground Rules',
    '',
    '- No dumps (`env`, bare `printenv`, `set`/`-x`, `export`/`-p`/`-n`/`$(...)`, `declare -p`/`-x`, `typeset -p`, `git config --list`/`-l`, `ps aux`/`-ef`/`-o args`, `docker top ... args`, `docker inspect` Env); use `git config --get <k>`, `[ -n "${NAME:-}" ] && echo set`.',
    `- State \`${ctx.paths.binDir}/gstack-paths --get GSTACK_STATE_ROOT\`; CI \`gstack-pr-wait <n> --until green\`; no placeholders.`,
    '',
    '## Completion Status & Questions',
    '',
    '- **DONE**/**DONE_WITH_CONCERNS**/**BLOCKED**/**NEEDS_CONTEXT**; last (PLAN MODE EXCEPTION; set `SKILL_NAME`, `--outcome success|error|abort|unknown`, `--used-browse yes|no`):',
    '```bash',
    `${ctx.paths.binDir}/gstack-skill-end --skill "SKILL_NAME" --outcome OUTCOME --session-id "SESSION_ID" --tel-start "TEL_START" --used-browse USED_BROWSE`,
    '```',
    `- Ask one decision per \`AskUserQuestion\` (ELI10, Recommendation; \`headless\`→BLOCKED; \`CONDUCTOR_SESSION: true\`→prose+STOP; \`QUESTION_TUNING: true\`→\`gstack-question-preference\`, \`<gstack-qid:id>\`, \`(recommended)\`). Full: \`${refPath}\`.`,
  ].join('\n');

  const bytes = Buffer.byteLength(stub, 'utf8');
  if (bytes > HOT_PATH_PREAMBLE_MAX_BYTES) {
    throw new Error(
      `Hot-path preamble stub exceeded ${HOT_PATH_PREAMBLE_MAX_BYTES}-byte cap (${bytes} bytes for host=${ctx.host}). Keep the hot-path stub within the byte budget.`,
    );
  }

  // Unpinned default renders stay strictly lean (no generic overlay bloat),
  // including default ./setup --host codex (explicitModel === false).
  // Explicit model pins (--model gpt-6.2-sol, --model gpt-6.2-astra,
  // --claude-model claude-fable-5-2, or Codex config.toml pins) set
  // explicitModel === true and always append their requested overlay even when
  // the normalized family matches the host default (e.g. gpt-6.2-sol -> gpt).
  // On Claude, --model claude is the generic default (W7 contract: --host claude --model claude
  // must stay byte-identical to unpinned --host claude). On Codex, explicit --model gpt-6.2-sol
  // normalizes to 'gpt' (hostDefault) yet must still emit its requested overlay.
  const hostDefault = getHostConfig(ctx.host).defaultModel;
  const shouldAppendOverlay =
    ctx.explicitModel === false
      ? false
      : ctx.explicitModel === true
        ? Boolean(ctx.model && !(ctx.host === 'claude' && ctx.model === hostDefault))
        : Boolean(ctx.model && ctx.model !== hostDefault);
  if (shouldAppendOverlay) {
    const overlay = generateModelOverlay(ctx);
    if (overlay) return `${stub}\n\n${overlay}`;
  }
  return stub;
}
