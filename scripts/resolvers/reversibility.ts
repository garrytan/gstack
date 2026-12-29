/**
 * Shared source for ETHOS.md Principle 11 ("Move fast where you can recover").
 *
 * Reused across:
 *   - Default lean hot-path preamble stub (sections/preamble.md across all tier 2+ skills,
 *     covering default AskUserQuestion decision prompts and default quick /review)
 *   - Full AskUserQuestion / owner-card format (references/preamble-full.md & full preamble)
 */
const RECOVERABLE_SPEED_PRINCIPLE = 'Move fast where you can recover';

export const RECOVERABLE_SPEED_HOT_PATH =
  'Recoverable:undo harm?,unknown!=reversible,keep controls';

export const RECOVERABLE_SPEED_CARD_GUIDANCE =
  `**${RECOVERABLE_SPEED_PRINCIPLE} (owner cards):** In \`ELI10\` and \`Stakes if we pick wrong\`, explain consequences in plain English (no internal jargon or acronyms) by answering: *can you undo the harm to the user, not just revert the code?* Ship faster for bounded, detectable, genuinely reversible behavior bugs when the time saved warrants it; prevent catastrophic data loss, privacy, or security harm before shipping (a fast patch cannot unpublish a document or recover erased history). Unknown reversibility is not evidence (unproven != reversible). Preserve human decisions, required checks, and existing mandatory controls — no new gate and no skipping required approvals.`;

export const RECOVERABLE_SPEED_CARD_SELF_CHECK =
  'When user harm or reversibility is at stake, user-harm reversibility is stated in plain English (can harm be undone, not just code reverted; unknown != reversible; no internal jargon or acronyms; controls intact).';
