import type { TemplateContext } from '../types';
import { getHostConfig } from '../../../hosts/index';
import { newestModel } from '../../../lib/model-families';
import { resolveModel } from '../../models';
import { generateModelOverlay } from '../model-overlay';

const CODEX_DEFAULT_MODEL = resolveModel(newestModel('astra'));

/**
 * Lean hot-path preamble stub (GST-4723 / scale-v2 B1.2a).
 *
 * Replaces the 23.3 KB eager sections/preamble.md with a <= 350-token
 * (<= 1,400-byte including generated header and shared-id heading) stub
 * carrying ONLY essential pinned ground rules:
 *   - Claims Need Evidence
 *   - Ground Rules + safe state-root pointer
 *   - Completion Status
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
    '- Limitations need verbatim error, doc, or live probe; probe first.',
    '- Claimed runs: command + rev/fingerprint; never cite silenced stderr.',
    '- Evidence kind (static/unit/replay/live/prod); disclose gaps; checked null = ok; repeated reads = 1 datum.',
    '',
    '## Ground Rules',
    '',
    '- Never dump env/git config/proc args (`env`, bare `printenv`, `set`, `export`, `declare -p`, `git config --list`, `ps aux`/`-o args`, `docker inspect` Env); read by name (`git config --get <k>`).',
    '- State root: `bin/gstack-paths --get GSTACK_STATE_ROOT`. CI wait: `gstack-pr-wait <n> --until green`. Strip placeholders.',
    '',
    '## Completion Status & Questions',
    '',
    `- End **DONE**/**DONE_WITH_CONCERNS**/**BLOCKED**/**NEEDS_CONTEXT**; run \`${ctx.paths.binDir}/gstack-skill-end --skill <name> --outcome success|error|abort|unknown --session-id <ID> --tel-start <EPOCH> --used-browse yes|no\` last (PLAN MODE EXCEPTION).`,
    `- Ask one decision per \`AskUserQuestion\` (ELI10, Recommendation, options; \`headless\`→BLOCKED; \`CONDUCTOR_SESSION: true\`→prose+STOP; \`QUESTION_TUNING: true\`→\`gstack-question-preference\`, \`<gstack-qid:id>\`, \`(recommended)\`). Full: \`${refPath}\`.`,
  ].join('\n');

  const bytes = Buffer.byteLength(stub, 'utf8');
  if (bytes > HOT_PATH_PREAMBLE_MAX_BYTES) {
    throw new Error(
      `Hot-path preamble stub exceeded ${HOT_PATH_PREAMBLE_MAX_BYTES}-byte cap (${bytes} bytes for host=${ctx.host}). Keep the hot-path stub <= 350 tokens.`,
    );
  }

  // Default host renders stay strictly <= 1,400 bytes (no generic overlay bloat),
  // including default ./setup --host codex (CODEX_GENERATION_MODEL). Non-default
  // model pins (--model gpt-6.2-sol, --model claude, --claude-model claude-fable-5-2)
  // still append their requested model-specific overlay so opted-in tuning works.
  const hostDefault = getHostConfig(ctx.host).defaultModel;
  const isCodexDefault = ctx.host === 'codex' && CODEX_DEFAULT_MODEL != null && ctx.model === CODEX_DEFAULT_MODEL;
  if (ctx.model && ctx.model !== hostDefault && !isCodexDefault) {
    const overlay = generateModelOverlay(ctx);
    if (overlay) return `${stub}\n\n${overlay}`;
  }
  return stub;
}
