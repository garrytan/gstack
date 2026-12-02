import type { TemplateContext } from '../types';
import { getHostConfig } from '../../../hosts/index';
import { generateModelOverlay } from '../model-overlay';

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
    '- Limitations ("API can\'t", "needs credential") need verbatim error, doc, or live probe; probe before blocking.',
    '- Claimed runs: name command + revision/fingerprint; never cite stderr-silenced output.',
    '- State evidence kind (static read, unit test, replay, live, prod); a mock is not a live check.',
    '- Disclose gaps that change conclusions; "done, unverified" != "done". Checked null = success; repeated reads = one datum.',
    '',
    '## Ground Rules',
    '',
    '- Never dump env/git config/process args (`env`, bare `printenv`, `set`, `export`, `declare -p`, `git config --list`, `ps aux`/`-o args`, `docker inspect` Env); read by name (`git config --get <k>`, `[ -n "${NAME:-}" ] && echo set`).',
    '- State root: `bin/gstack-paths --get GSTACK_STATE_ROOT`. CI wait: `gstack-pr-wait <n> --until green`. Strip placeholders before handoff.',
    '',
    '## Completion Status & Questions',
    '',
    '- End with **DONE** (evidence covers final consumed inputs or named reuse), **DONE_WITH_CONCERNS**, **BLOCKED**, or **NEEDS_CONTEXT**.',
    `- Ask one decision per \`AskUserQuestion\` (ELI10, Recommendation, options). Full contract & coaching (opt-in only): \`${refPath}\`.`,
  ].join('\n');

  const bytes = Buffer.byteLength(stub, 'utf8');
  if (bytes > HOT_PATH_PREAMBLE_MAX_BYTES) {
    throw new Error(
      `Hot-path preamble stub exceeded ${HOT_PATH_PREAMBLE_MAX_BYTES}-byte cap (${bytes} bytes for host=${ctx.host}). Keep the hot-path stub <= 350 tokens.`,
    );
  }

  // Default host renders stay strictly <= 1,400 bytes (no generic overlay bloat).
  // Explicit non-default model pins (--claude-model claude-opus-5-5, --model gpt-5.4)
  // still append their requested model-specific overlay so opted-in model tuning works.
  const hostDefault = getHostConfig(ctx.host).defaultModel;
  if (ctx.model && ctx.model !== hostDefault) {
    const overlay = generateModelOverlay(ctx);
    if (overlay) return `${stub}\n\n${overlay}`;
  }
  return stub;
}
