/**
 * Shared advisory selective handoff-disagreement trigger wording for
 * engineering review, unattended AutoPlan, /test-audit, and QM plan skills.
 *
 * Advisory guidance (no new stage, no mandatory report, no new command):
 *   1. Before drawing a handoff trace, name all three from source:
 *      (a) the changed handoff
 *      (b) two actors or paths relying on the same outcome
 *      (c) one concrete consequence of disagreement (lost/duplicated work,
 *          wrong permission, incorrect durable result, or external effect)
 *   2. If any of the three cannot be named from source, skip the diagram
 *      silently; ordinary inspection stays.
 *   3. Read-only observations and local display caches alone do not qualify.
 */

export const FLOW_AUDIT_TRIGGER_RULE =
  'Before drawing a handoff trace, name all three from source: (1) the changed handoff, (2) two actors or paths relying on the same outcome, and (3) one concrete consequence of disagreement (lost/duplicated work, wrong permission, incorrect durable result, or external effect). If you cannot name all three from source, skip the diagram silently; ordinary inspection stays. Read-only observations and local display caches alone do not qualify.';

export const FLOW_AUDIT_INLINE_GUIDANCE =
  'Alongside normal local inspection, before drawing a handoff trace name all three from source: (1) the changed handoff, (2) two actors or paths relying on the same outcome, and (3) one concrete consequence of disagreement (lost/duplicated work, wrong permission, incorrect durable result, or external effect). If you cannot name all three from source, skip the diagram silently; ordinary inspection stays. Read-only observations and local display caches alone do not qualify. When all three hold, trace one object from source (`file:line`), interrupt at each handoff, check what survives and what resumes, and require executable evidence before deleting safeguards or recovery paths.';
