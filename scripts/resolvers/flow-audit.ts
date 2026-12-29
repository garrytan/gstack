import type { TemplateContext } from './types';
import { FLOW_AUDIT_TRIGGER_RULE } from '../../lib/flow-audit-trigger';

/**
 * Selective handoff-disagreement trace guidance of test-audit. /autoplan's
 * eng reviewer carries the same rule inline (lib/flow-audit-trigger.ts).
 *
 * Advisory gate (no new stage, no mandatory report, no new command):
 *   1. Require naming all three from source before drawing:
 *      (a) the changed handoff
 *      (b) two actors or paths relying on the same outcome
 *      (c) one concrete consequence of disagreement (lost/duplicated work,
 *          wrong permission, incorrect durable result, or external effect)
 *   2. If any of the three cannot be named from source, skip the diagram
 *      silently; ordinary inspection stays.
 *   3. Read-only observations and local display caches alone do not qualify.
 *   4. When triggered: trace one object from source, interrupt at each handoff,
 *      check what survives and what resumes.
 *   5. Keep normal local inspection; require executable evidence before
 *      deleting safeguards or recovery paths.
 */

const FLOW_AUDIT_MODES = [
  'test-audit',
] as const;

export type FlowAuditMode = (typeof FLOW_AUDIT_MODES)[number];

const FLOW_AUDIT_TRIGGER_CLAUSE =
  FLOW_AUDIT_TRIGGER_RULE.charAt(0).toLowerCase() + FLOW_AUDIT_TRIGGER_RULE.slice(1);

const FLOW_AUDIT_BLOCKS: Record<FlowAuditMode, string> = {
  'test-audit':
    `## Stateful test guidance (advisory — no new gate)\n\nAlongside normal local test-value inspection, ${FLOW_AUDIT_TRIGGER_CLAUSE} When all three hold, trace one object from source (\`file:line\`), interrupt at each handoff to check what survives and what resumes, and require executable evidence before deleting safeguards, recovery paths, or their tests. When handoff interleavings compose, define externally observable invariants and a small independent code-level reference model before patching or rewriting tests. Run deterministic virtual-time interleavings for (a) conflict + expiry, (b) cancellation + retries, (c) starvation under continuous traffic, and (d) restart recovery as applicable. Minimize failing traces into permanent regression tests (red on broken, green on fix). On the first repeat failure class (same invariant failing after a fix), stop spot fixes and switch to reference-model comparison.`,
};

export function generateFlowAudit(_ctx: TemplateContext, args?: string[]): string {
  const raw = args?.[0] ?? 'test-audit';
  if (!Object.hasOwn(FLOW_AUDIT_BLOCKS, raw)) {
    throw new Error(`Unknown FLOW_AUDIT mode "${raw}". Expected one of: ${FLOW_AUDIT_MODES.join(', ')}`);
  }
  return FLOW_AUDIT_BLOCKS[raw as FlowAuditMode];
}
