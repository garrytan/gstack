/**
 * Plan reality rows (multi-agent wave D1, release promise P5).
 *
 * {{PLAN_REALITY_ROWS:ceo}} renders lib/plan-reality.ts's one row table into the
 * CEO review, so the rows a review must carry, the `REALITY:` line a reviewer
 * emits and the check a parent runs never drift apart: the tier 1 row ids, the
 * bin that prints every applicable row, the line grammar, the miss rule.
 *
 * The rows themselves are printed by `gstack-plan-reality rows` at run time so
 * the zero-headroom skills carry the contract, not eighteen rows of prose.
 */
import type { TemplateContext } from './types';
import { REALITY_LINE_SHAPE, TIER1_ROW_IDS } from '../../lib/plan-reality';

const BIN = '~/.claude/skills/gstack/bin/gstack-plan-reality';

function phaseFor(ctx: TemplateContext, arg: string | undefined): string {
  if (arg) return arg;
  const m = /^plan-(ceo|eng|devex|design)-review$/.exec(ctx.skillName);
  return m ? (m[1] === 'devex' ? 'dx' : m[1]) : 'eng';
}

export function generatePlanRealityRows(ctx: TemplateContext, args?: string[]): string {
  const phase = phaseFor(ctx, args?.[0]);
  return `**Reality rows (required):** run \`${BIN} rows --phase ${phase}\` and work its
rows (tier 1 always, never \`n/a\`: ${TIER1_ROW_IDS.join(', ')}; tier 2 by detected scope, \`--scope <csv>\`).
Every row cites a file:line receipt (with no linked issue, deferred-asks is \`pass\`); the premise table counts \`unverified=<n>\`. End with
one line per row, \`${REALITY_LINE_SHAPE}\`, then run
\`${BIN} check --phase ${phase} <review-file|->\` (prints \`PLAN_REALITY\`): a missing row is \`incomplete\`
unattended; interactive runs repair twice, then warn at the gate.`;
}
