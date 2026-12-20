import type { TemplateContext } from './types';

/**
 * Shared source-grounded Flow Audit guidance across plan-eng-review, autoplan,
 * review (inline + full workflow), and test-audit.
 *
 * Keeps one authored source of truth so interactive and unattended engineering
 * review paths never drift apart:
 *   - Level 0 no-op gate first (zero churn on stateless/trivial diffs)
 *   - ONE shared source-grounded state/data flow map alongside normal code inspection
 *   - Three red flags: conflicting owners, ambiguous external effects across crash
 *     boundaries, and impossible/stale states
 *   - Proof-gated safe path deletion (before/after, disappearing path, shortest
 *     failing trace preserving necessary safeguards, executable check)
 *   - Proportional verification depth (no-op -> executable check -> stateful
 *     reference model + virtual-time interleavings -> bounded model check only
 *     for risky concurrency -> formal proof only when unbounded safety is
 *     justified with explicit assumptions)
 */

export const FLOW_AUDIT_MODES = [
  'plan-arch',
  'plan-quality',
  'plan',
  'plan-checklist',
  'review-full',
  'test-audit',
] as const;

export type FlowAuditMode = (typeof FLOW_AUDIT_MODES)[number];

export const FLOW_AUDIT_BLOCKS: Record<FlowAuditMode, string> = {
  'plan-arch':
    '* **Shared flow map (advisory — skip stateless/trivial):** Alongside normal code inspection, if the plan touches stateful, pipeline, or side-effecting logic (locks, leases, queues, retries, caches, workflows, persisted state), build ONE compact source-grounded flow map anchored to exact `file:line` (`state | single owner | transitions | external effects | recovery paths`), flag (1) conflicting owners, (2) ambiguous external effects across crash boundaries, and (3) impossible/stale states, and reuse this same map in Sections 2 and 3 (otherwise note `Flow map: n/a (stateless/trivial)` and stop).',

  'plan-quality':
    '* **Proof-gated path deletion (advisory):** Reuse Section 1\'s flow map alongside normal code inspection; simplify by deleting a redundant recovery branch or duplicate owner only when backed by before/after flow state, full-repo writer check, exact disappearing path, shortest failing trace separating necessary safeguards from redundant code, and an executable check of real behavior.',

  plan:
    '**Stateful systems (advisory — no new gate):** Skip stateless or trivial changes (`Flow map: n/a`). When the plan changes stateful code (locks, leases, queues, retries, caches, workflows, or persisted state), reuse Section 1\'s single source-grounded flow map alongside normal code inspection and scale depth proportionally: start with an executable behavior check; when interleavings compose, require the plan to define externally observable invariants and a small independent code-level reference model before patching, plan deterministic virtual-time interleavings covering (a) conflict + expiry, (b) cancellation + retries, (c) starvation under continuous traffic, and (d) restart recovery as applicable, minimize failing traces into permanent regression tests that fail on broken behavior and pass on the fix, and switch from spot fixes to comparing against the reference model on the first repeat failure class (the same invariant failing again after a fix); escalate to bounded model checking only for risky concurrency, or formal proof only when unbounded safety is justified with explicit assumptions.',

  'plan-checklist':
    '**Flow audit (advisory — skip stateless/trivial):** Alongside normal code inspection, build ONE source-grounded flow map (`state | owner | transitions | external effects | recovery`, `file:line`) for stateful/pipeline work (else `Flow map: n/a`) and reuse it across Architecture, Code Quality/Simplification, Failure Modes, and Test Review; flag conflicting owners, ambiguous external effects across crash boundaries, and impossible/stale states; delete redundant recovery/owner paths only with before/after, disappearing path, shortest failing trace keeping safeguards intact, and executable check; scale depth proportionally (no-op -> executable check -> stateful virtual-time tests -> bounded model check only for risky concurrency -> formal proof only with explicit assumptions).',

  'review-full':
    '**Stateful changes (advisory — no new gate):** Skip stateless or trivial diffs (`Flow map: n/a`). Alongside normal code inspection, when reviewing stateful code (locks, leases, queues, retries, caches, workflows, or persisted state), build ONE compact source-grounded flow map (`state | owner | transitions | external effects | recovery`, `file:line`) and reuse it across critical pass and simplification: flag conflicting owners, ambiguous external effects across crash boundaries, and impossible/stale states; allow advisory deletion of redundant recovery/owner paths only with before/after, full-repo writer check, disappearing path, shortest failing trace preserving necessary safeguards, and an executable check. Scale verification depth proportionally (no-op -> executable check -> stateful tests -> bounded model check only for risky concurrency -> formal proof only with explicit assumptions): flag missing externally observable invariants, a small independent code-level reference model (defined before patching), or deterministic virtual-time interleavings covering (a) conflict + expiry, (b) cancellation + retries, (c) starvation under continuous traffic, and (d) restart recovery as applicable. Wait for Step 5d approval before writing tests: minimize failing traces into permanent regression tests proven red on broken behavior and green on the fix, and on the first repeat failure class (the same invariant failing again after a fix), stop spot fixes and switch to comparing against the reference model.',

  'test-audit':
    '## Stateful test guidance (advisory — no new gate)\n\nSkip stateless or trivial code (`Flow map: n/a`). Alongside normal test-value inspection, for stateful code (locks, leases, queues, retries, caches, persistence), ground checks in ONE source-grounded flow map (`state | owner | transitions | external effects | recovery`, `file:line`), flag conflicting owners, crash-ambiguous external effects, and impossible/stale states, and retire or delete a recovery path or its tests only with before/after proof, a safeguard-preserving shortest failing trace, and an executable check. Scale depth proportionally (no-op -> executable check -> stateful sequence tests -> bounded model check only for risky concurrency -> formal proof only with explicit assumptions): define externally observable invariants and a small independent code-level reference model before patching or rewriting tests. Run deterministic virtual-time interleavings for (a) conflict + expiry, (b) cancellation + retries, (c) starvation under continuous traffic, and (d) restart recovery as applicable. Minimize failing traces into permanent regression tests (red on broken, green on fix). On the first repeat failure class (same invariant failing after a fix), stop spot fixes and switch to reference-model comparison.',
};

export function generateFlowAudit(_ctx: TemplateContext, args?: string[]): string {
  const raw = args?.[0] ?? 'plan';
  if (!(raw in FLOW_AUDIT_BLOCKS)) {
    throw new Error(`Unknown FLOW_AUDIT mode "${raw}". Expected one of: ${FLOW_AUDIT_MODES.join(', ')}`);
  }
  return FLOW_AUDIT_BLOCKS[raw as FlowAuditMode];
}
