import type { TemplateContext } from './types';

/**
 * Selective handoff-disagreement trace guidance across plan-eng-review,
 * autoplan, review (full workflow), test-audit, and QM edition.
 *
 * Trigger gate (advisory — no new stage, no mandatory report, no new command):
 *   1. Ask: "Can every individual function be correct while the system as a whole is wrong?"
 *   2. Require a concrete handoff where components can disagree on what happened
 *      or what's allowed next — NOT file count, keywords, or statefulness alone.
 *   3. If yes: trace one object from source, interrupt at each handoff, check
 *      what survives and what resumes.
 *   4. Keep normal local inspection; require executable evidence before deleting
 *      safeguards or recovery paths.
 *   5. Skip routine UI/CRUD, pure helpers, and locally owned state without such risk.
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

const FLOW_AUDIT_BLOCKS: Record<FlowAuditMode, string> = {
  'plan-arch':
    '* **Selective handoff trace (advisory — no new stage, no mandatory report):** Alongside normal local code inspection, ask: "Can every individual function be correct while the system as a whole is wrong?" Trigger only on a concrete handoff where components can disagree on what happened or what\'s allowed next (not file count, keywords, or statefulness alone). Skip routine UI/CRUD, pure helpers, and locally owned state without such risk. If triggered, trace one object from source (exact `file:line`), interrupt at each handoff, check what survives and what resumes, and reuse that single trace in Sections 2 and 3.',

  'plan-quality':
    '* **Executable safeguard/recovery deletion bar (advisory):** Keep normal local inspection; reuse Section 1\'s handoff trace if triggered. Require executable evidence (before/after handoff trace, disappearing failure path, safeguard-preserving shortest failing trace, and passing behavior check) before deleting safeguards or recovery paths.',

  plan:
    '**Stateful systems (advisory — no new gate):** Apply only when a concrete handoff lets components disagree on what happened or what\'s allowed next ("Can every individual function be correct while the system as a whole is wrong?" — skip routine UI/CRUD, pure helpers, and locally owned state without such risk). Alongside normal local inspection, reuse Section 1\'s single trace (one object from source, interrupted at each handoff to check what survives and what resumes) and require executable evidence before deleting safeguards or recovery paths. When handoff interleavings compose, require the plan to define externally observable invariants and a small independent code-level reference model before patching, plan deterministic virtual-time interleavings covering (a) conflict + expiry, (b) cancellation + retries, (c) starvation under continuous traffic, and (d) restart recovery as applicable, minimize failing traces into permanent regression tests that fail on broken behavior and pass on the fix, and switch from spot fixes to comparing against the reference model on the first repeat failure class (the same invariant failing again after a fix).',

  'plan-checklist':
    '**Selective handoff trace (advisory — no new stage, no mandatory report):** Alongside normal local inspection, ask "Can every individual function be correct while the system as a whole is wrong?" Trigger only on a concrete handoff where components can disagree on what happened or what\'s allowed next (not file count, keywords, or statefulness alone); skip routine UI/CRUD, pure helpers, and locally owned state without such risk. If triggered, trace one object from source (`file:line`), interrupt at each handoff, check what survives and what resumes, and reuse that trace across Architecture, Simplification, Failure Modes, and Test Review; require executable evidence before deleting safeguards or recovery paths.',

  'review-full':
    '**Stateful changes (advisory — no new gate):** Alongside normal local inspection, ask "Can every individual function be correct while the system as a whole is wrong?" Trigger only on a concrete handoff where components can disagree on what happened or what\'s allowed next (not file count, keywords, or statefulness alone); skip routine UI/CRUD, pure helpers, and locally owned state without such risk. When triggered, trace one object from source (`file:line`), interrupt at each handoff, and check what survives and what resumes; require executable evidence (before/after handoff trace, full-repo writer check, disappearing failure path, safeguard-preserving trace, and executable check) before recommending deletion of safeguards or recovery paths. When handoff interleavings compose, flag missing externally observable invariants, a small independent code-level reference model (defined before patching), or deterministic virtual-time interleavings covering (a) conflict + expiry, (b) cancellation + retries, (c) starvation under continuous traffic, and (d) restart recovery as applicable. Wait for Step 5d approval before writing tests: minimize failing traces into permanent regression tests proven red on broken behavior and green on the fix, and on the first repeat failure class (the same invariant failing again after a fix), stop spot fixes and switch to comparing against the reference model.',

  'test-audit':
    '## Stateful test guidance (advisory — no new gate)\n\nAlongside normal local test-value inspection, ask "Can every individual function be correct while the system as a whole is wrong?" Trigger only on a concrete handoff where components can disagree on what happened or what\'s allowed next (not file count, keywords, or statefulness alone); skip routine UI/CRUD, pure helpers, and locally owned state without such risk. When triggered, trace one object from source (`file:line`), interrupt at each handoff to check what survives and what resumes, and require executable evidence before deleting safeguards, recovery paths, or their tests. When handoff interleavings compose, define externally observable invariants and a small independent code-level reference model before patching or rewriting tests. Run deterministic virtual-time interleavings for (a) conflict + expiry, (b) cancellation + retries, (c) starvation under continuous traffic, and (d) restart recovery as applicable. Minimize failing traces into permanent regression tests (red on broken, green on fix). On the first repeat failure class (same invariant failing after a fix), stop spot fixes and switch to reference-model comparison.',
};

export function generateFlowAudit(_ctx: TemplateContext, args?: string[]): string {
  const raw = args?.[0] ?? 'plan';
  if (!Object.hasOwn(FLOW_AUDIT_BLOCKS, raw)) {
    throw new Error(`Unknown FLOW_AUDIT mode "${raw}". Expected one of: ${FLOW_AUDIT_MODES.join(', ')}`);
  }
  return FLOW_AUDIT_BLOCKS[raw as FlowAuditMode];
}
