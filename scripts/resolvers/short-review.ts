/** `{{SHORT_REVIEW:<part>}}`: the review text in lib/short-review.ts, which lib/ code also reads without scripts/. */
import type { TemplateContext } from './types';
import { BOUNDARY_PRECEDENCE, LASTING_HARM, REVIEW_BOUNDARIES, REVIEW_CRITERIA } from '../../lib/short-review';

const PARTS: Record<string, string> = {
  boundaries: `${REVIEW_BOUNDARIES}\n\n${BOUNDARY_PRECEDENCE}`,
  criteria: REVIEW_CRITERIA,
  harm: LASTING_HARM,
};

export function generateShortReview(_ctx: TemplateContext, args?: string[]): string {
  const part = args?.length === 1 ? args[0]! : '';
  if (!Object.hasOwn(PARTS, part)) throw new Error(`{{SHORT_REVIEW}} takes one of ${Object.keys(PARTS).join(', ')} (got ${args?.join(':') || 'nothing'})`);
  return PARTS[part]!;
}
