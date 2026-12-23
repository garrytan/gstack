import type { TemplateContext } from '../types';
import { getHostConfig } from '../../../hosts/index';
import { generateModelOverlay } from '../model-overlay';
import { RECOVERABLE_SPEED_HOT_PATH } from '../reversibility';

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
export const HOT_PATH_GEMINI_OVERLAY_MAX_BYTES = 1200;
export const FULL_PREAMBLE_REFERENCE_PATH = 'references/preamble-full.md';

export function fullPreambleRefPath(ctx: TemplateContext): string {
  return `${ctx.paths.skillRoot}/${FULL_PREAMBLE_REFERENCE_PATH}`;
}

export function shouldAppendHotPathOverlay(ctx: TemplateContext): boolean {
  const hostDefault = getHostConfig(ctx.host).defaultModel;
  if (ctx.host === 'gemini') {
    return Boolean(ctx.model);
  }
  if (ctx.explicitModel === false) return false;
  if (ctx.explicitModel === true) {
    return Boolean(ctx.model && !(ctx.host === 'claude' && ctx.model === hostDefault));
  }
  return Boolean(ctx.model && ctx.model !== hostDefault);
}

export function generateHotPathPreambleStub(ctx: TemplateContext): string {
  const refPath = fullPreambleRefPath(ctx);
  const stub = [
    '## Claims Need Evidence',
    'Probe;err/doc;cmd+rev,stderr,gaps,null=ok,1x',
    '## Ground Rules',
    `Ban:\`env\`,bare \`printenv\`,\`set\`/\`-x\`,\`export\`/\`-p\`/\`-n\`/\`$(...)\`,\`declare -p\`/\`-x\`,\`typeset -p\`,\`git config --list\`/\`-l\`,\`ps aux\`/\`-ef\`/\`-o args\`,\`docker top ... args\`,\`docker inspect\` Env;Use:git config --get,[ -n "\${NAME:-}" ] && echo set,${ctx.paths.binDir}/gstack-paths --get GSTACK_STATE_ROOT,gstack-pr-wait <n> --until green`,
    '## Completion Status & Questions',
    'DONE/DONE_WITH_CONCERNS/BLOCKED/NEEDS_CONTEXT;last,PLAN MODE EXCEPTION;--outcome success|error|abort|unknown;--used-browse yes|no;E/S:err;RIFC:Full',
    '```bash',
    `${ctx.paths.binDir}/gstack-skill-end --skill SKILL_NAME --outcome OUTCOME --session-id ID --tel-start TS --used-browse YN --error-message "E" --failed-step "S" --exit-reason R --invoked I --model-family F --checks C 2>/dev/null || true`,
    '```',
    `- Ask one decision per \`AskUserQuestion\`: body:ELI10:,Recommendation: X because <why>,"Pros / cons:" (✅/❌),Net:,"options differ in kind" if kind-based;option label:(recommended);headless=BLOCKED;CONDUCTOR_SESSION: true=prose+STOP;QUESTION_TUNING: true=\`gstack-question-preference\`,\`<gstack-qid:id>\`;${RECOVERABLE_SPEED_HOT_PATH};Full:${refPath}`,
  ].join('\n');

  const bytes = Buffer.byteLength(stub, 'utf8');
  if (bytes > HOT_PATH_PREAMBLE_MAX_BYTES) {
    throw new Error(
      `Hot-path preamble stub exceeded ${HOT_PATH_PREAMBLE_MAX_BYTES}-byte cap (${bytes} bytes for host=${ctx.host}). Keep the hot-path stub within the byte budget.`,
    );
  }

  // Unpinned default renders stay strictly lean (no generic overlay bloat),
  // including default ./setup --host codex (explicitModel === false), except
  // --host gemini which inherently runs Gemini models and emits its overlay.
  // Explicit model pins (--model gpt-6.2-sol, --model gpt-6.3-astra,
  // --claude-model claude-fable-5-2, or Codex config.toml pins) set
  // explicitModel === true and always append their requested overlay even when
  // the normalized family matches the host default (e.g. gpt-6.2-sol -> gpt).
  // On Claude, --model claude is the generic default (W7 contract: --host claude --model claude
  // must stay byte-identical to unpinned --host claude). On Codex, explicit --model gpt-6.2-sol
  // normalizes to 'gpt' (hostDefault) yet must still emit its requested overlay.
  if (shouldAppendHotPathOverlay(ctx)) {
    const overlay = generateModelOverlay(ctx);
    if (overlay) return `${stub}\n\n${overlay}`;
  }
  return stub;
}
