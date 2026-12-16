import type { TemplateContext } from './types';

/**
 * Shared source for ETHOS.md Principle 11 ("Move fast where you can recover").
 *
 * Reused across:
 *   - Default lean hot-path preamble stub (sections/preamble.md across all tier 2+ skills,
 *     covering default AskUserQuestion decision prompts and default quick /review)
 *   - Full AskUserQuestion / owner-card format (references/preamble-full.md & full preamble)
 *   - /plan-eng-review, /review, and /gstack-ship skeletons + decision sections
 */
const RECOVERABLE_SPEED_PRINCIPLE = 'Move fast where you can recover';

export const RECOVERABLE_SPEED_HOT_PATH =
  'Recoverable speed:undo harm?,unknown!=reversible,controls intact';

const RECOVERABLE_SPEED_COMPACT =
  '**Recoverable speed:** can harm be undone?';

export const RECOVERABLE_SPEED_CARD_GUIDANCE =
  `**${RECOVERABLE_SPEED_PRINCIPLE} (owner cards):** In \`ELI10\` and \`Stakes if we pick wrong\`, explain consequences in plain English (no internal jargon or acronyms) by answering: *can you undo the harm to the user, not just revert the code?* Ship faster for bounded, detectable, genuinely reversible behavior bugs when the time saved warrants it; prevent catastrophic data loss, privacy, or security harm before shipping (a fast patch cannot unpublish a document or recover erased history). Unknown reversibility is not evidence (unproven != reversible). Preserve human decisions, required checks, and existing mandatory controls — no new gate and no skipping required approvals.`;

export const RECOVERABLE_SPEED_CARD_SELF_CHECK =
  'When user harm or reversibility is at stake, user-harm reversibility is stated in plain English (can harm be undone, not just code reverted; unknown != reversible; no internal jargon or acronyms; controls intact).';

const SHARED_DECISION_GUIDANCE = [
  `**${RECOVERABLE_SPEED_PRINCIPLE} (ETHOS.md §11):** At existing decision points, ask: *can you undo the harm to the user, not just revert the code?*`,
  '- **Reversible speed:** Ship faster for bounded, detectable, genuinely reversible behavior bugs when the time saved warrants it instead of adding speculative ceremony.',
  '- **Irreversible protection:** Prevent catastrophic data loss, privacy, or security harm before shipping — a fast patch cannot unpublish a document or recover erased history.',
  '- **Epistemic discipline:** Unknown reversibility is not evidence (unproven != reversible); verify rollback, backups, and external side effects before treating harm as reversible.',
  '- **Plain English, controls intact:** Explain user consequences in plain English (no internal jargon or acronyms on owner cards) and preserve human decisions, existing mandatory controls, and requirements — no new gate and no skipping required approvals.',
].join('\n');

const ROLE_NOTES: Record<'plan' | 'review' | 'ship', string> = {
  plan: '- **In engineering review:** Weigh option risk, proof depth, and scope recommendations by user-harm reversibility without inventing new gates or dropping required coverage.',
  review: '- **In pre-landing review:** Keep verified CRITICAL defects blocking and mandatory controls intact; apply reversibility judgment when prioritizing fixes, framing ASK tradeoffs, and avoiding extra ceremony on bounded, recoverable behavior issues.',
  ship: '- **In shipping:** Keep every required test, review, and approval gate intact; state user-harm reversibility in plain English whenever surfacing release risks, trade-offs, or unresolved choices.',
};

export function generateRecoverableSpeed(_ctx: TemplateContext, args?: string[]): string {
  if (!args || args.length !== 1) {
    throw new Error(`RECOVERABLE_SPEED requires exactly 1 mode argument (got ${args?.length ?? 0})`);
  }
  const mode = args[0]!;
  if (mode === 'compact') return RECOVERABLE_SPEED_COMPACT;
  if (Object.hasOwn(ROLE_NOTES, mode)) {
    return `${SHARED_DECISION_GUIDANCE}\n${ROLE_NOTES[mode as keyof typeof ROLE_NOTES]}`;
  }
  throw new Error(`RECOVERABLE_SPEED: unknown mode "${mode}" (expected compact, plan, review, or ship)`);
}
