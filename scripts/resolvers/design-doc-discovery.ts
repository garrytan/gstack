/**
 * {{DESIGN_DOC_DISCOVERY}} — the canonical design-doc discovery block.
 *
 * One invocation of bin/gstack-design-doc-find, which owns the precedence
 * (exact raw Branch: metadata match before freshness, approved/non-draft docs
 * before Status: DRAFT with a one-line stderr note naming any newer draft and
 * --include-drafts override, disclosed legacy/off-branch fallbacks, and
 * repo-local docs/designs/*.md when at least as fresh; a root DESIGN.md is the
 * design system, never the doc) and resolves the state root through
 * bin/gstack-paths. Plan reviews, autoplan and the prerequisite-skill re-check
 * in spec-review.ts all render this one block, so they agree on which doc wins.
 *
 * The fragment carries no code fences — the {{DESIGN_DOC_DISCOVERY}} token
 * sits inside each caller's ```bash block. Callers must set $SLUG and
 * $BRANCH first; gstack-design-doc-find automatically resolves the raw git
 * branch name when $BRANCH holds gstack-slug's sanitized form (so feature/cart
 * stays distinct from feature-cart). The block sets $DESIGN and prints
 * "Design doc found: ..." or "No design doc found". Stderr carries any
 * newer-draft note, legacy/off-branch disclosure, and DESIGN_PLAN_COPY /
 * STALE_DESIGN_DOC write-through lines (#542), keeping this block compact in
 * every caller.
 */

import type { TemplateContext } from './types';

/**
 * Raw canonical fragment, exported so TS resolvers (spec-review.ts's
 * prerequisite re-check) can interpolate it into their own template strings.
 */
export const DESIGN_DOC_DISCOVERY_BLOCK = `DESIGN=$(~/.claude/skills/gstack/bin/gstack-design-doc-find "$SLUG" "$BRANCH")
[ -n "$DESIGN" ] && echo "Design doc found: $DESIGN" || echo "No design doc found"`;

export function generateDesignDocDiscovery(_ctx: TemplateContext): string {
  return DESIGN_DOC_DISCOVERY_BLOCK;
}
