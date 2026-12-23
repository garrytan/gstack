import type { TemplateContext } from './types';
import { FLOW_AUDIT_TRIGGER_RULE } from '../../lib/flow-audit-trigger';

/**
 * Selective handoff-disagreement trace guidance across plan-eng-review,
 * autoplan, review (full workflow), test-audit, and QM edition.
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
  'plan-arch',
  'plan-quality',
  'plan',
  'plan-checklist',
  'review-full',
  'test-audit',
] as const;

export type FlowAuditMode = (typeof FLOW_AUDIT_MODES)[number];

const FLOW_AUDIT_TRIGGER_CLAUSE =
  FLOW_AUDIT_TRIGGER_RULE.charAt(0).toLowerCase() + FLOW_AUDIT_TRIGGER_RULE.slice(1);

const FLOW_AUDIT_BLOCKS: Record<FlowAuditMode, string> = {
  'plan-arch':
    `* **Selective handoff trace (advisory — no new stage, no mandatory report):** Alongside normal local code inspection, ${FLOW_AUDIT_TRIGGER_CLAUSE} When all three hold, trace one object from source (exact \`file:line\`), interrupt at each handoff, check what survives and what resumes, and reuse that single trace in Sections 2 and 3.`,

  'plan-quality':
    '* **Executable safeguard/recovery deletion bar (advisory):** Keep normal local inspection; reuse Section 1\'s handoff trace if triggered. Require executable evidence (before/after handoff trace, disappearing failure path, safeguard-preserving shortest failing trace, and passing behavior check) before deleting safeguards or recovery paths.',

  plan:
    `**Stateful systems (advisory — no new gate):** Alongside normal local inspection, ${FLOW_AUDIT_TRIGGER_CLAUSE} When all three hold, reuse Section 1's single trace (one object from source, interrupted at each handoff to check what survives and what resumes) and require executable evidence before deleting safeguards or recovery paths. When handoff interleavings compose, require the plan to define externally observable invariants and a small independent code-level reference model before patching, plan deterministic virtual-time interleavings covering (a) conflict + expiry, (b) cancellation + retries, (c) starvation under continuous traffic, and (d) restart recovery as applicable, minimize failing traces into permanent regression tests that fail on broken behavior and pass on the fix, and switch from spot fixes to comparing against the reference model on the first repeat failure class (the same invariant failing again after a fix).`,

  'plan-checklist':
    `**Selective handoff trace (advisory — no new stage, no mandatory report):** Alongside normal local inspection, ${FLOW_AUDIT_TRIGGER_CLAUSE} When all three hold, trace one object from source (\`file:line\`), interrupt at each handoff, check what survives and what resumes, and reuse that trace across Architecture, Simplification, Failure Modes, and Test Review; require executable evidence before deleting safeguards or recovery paths.`,

  'review-full':
    `**Stateful changes (advisory — no new gate):** Alongside normal local inspection, ${FLOW_AUDIT_TRIGGER_CLAUSE} When all three hold, trace one object from source (\`file:line\`), interrupt at each handoff, and check what survives and what resumes; require executable evidence (before/after handoff trace, full-repo writer check, disappearing failure path, safeguard-preserving trace, and executable check) before recommending deletion of safeguards or recovery paths. When handoff interleavings compose, flag missing externally observable invariants, a small independent code-level reference model (defined before patching), or deterministic virtual-time interleavings covering (a) conflict + expiry, (b) cancellation + retries, (c) starvation under continuous traffic, and (d) restart recovery as applicable. Wait for Step 5d approval before writing tests: minimize failing traces into permanent regression tests proven red on broken behavior and green on the fix, and on the first repeat failure class (the same invariant failing again after a fix), stop spot fixes and switch to comparing against the reference model.`,

  'test-audit':
    `## Stateful test guidance (advisory — no new gate)\n\nAlongside normal local test-value inspection, ${FLOW_AUDIT_TRIGGER_CLAUSE} When all three hold, trace one object from source (\`file:line\`), interrupt at each handoff to check what survives and what resumes, and require executable evidence before deleting safeguards, recovery paths, or their tests. When handoff interleavings compose, define externally observable invariants and a small independent code-level reference model before patching or rewriting tests. Run deterministic virtual-time interleavings for (a) conflict + expiry, (b) cancellation + retries, (c) starvation under continuous traffic, and (d) restart recovery as applicable. Minimize failing traces into permanent regression tests (red on broken, green on fix). On the first repeat failure class (same invariant failing after a fix), stop spot fixes and switch to reference-model comparison.`,
};

export function generateFlowAudit(_ctx: TemplateContext, args?: string[]): string {
  const raw = args?.[0] ?? 'plan';
  if (!Object.hasOwn(FLOW_AUDIT_BLOCKS, raw)) {
    throw new Error(`Unknown FLOW_AUDIT mode "${raw}". Expected one of: ${FLOW_AUDIT_MODES.join(', ')}`);
  }
  return FLOW_AUDIT_BLOCKS[raw as FlowAuditMode];
}
