/**
 * The `release_gate` block of .gstack/ship-policy.json
 * (docs/ship-policy.md#release-gate): what a commit on the base branch must pass
 * before crew/scripts/release-cut.ts may release it, run by
 * crew/bin/gstack-release-gate from .github/workflows/release-gate.yml.
 * Validated here so lib/ship-policy.ts stays one schema file.
 */
import type { PolicyError } from './ship-policy';

export interface ReleaseGatePolicy {
  /** Least hours between two gate dispatches; at least RELEASE_GATE_SCHEDULE_HOURS, the workflow's schedule. */
  cadence_hours: number;
  /** Workflow file dispatched for the full paid gate and the bisect; it accepts the eval-bg dispatch inputs. */
  gate_workflow: string;
  /** The branch the gate tests (its head at each run). */
  branch: string;
  /** The branch crew/scripts/release-cut.ts moves; the gate only reads it to count pending commits. */
  stable_ref: string;
  /** The check run published on a gated commit, read by release-cut as gated. */
  check_name: string;
}

/** The cron step of release-gate.yml's schedule (crew/test/release-gate-workflow.test.ts pins it): no cadence gates more often. */
export const RELEASE_GATE_SCHEDULE_HOURS = 8;
const REF = /^(?!.*\.\.)(?!\/)(?!.*\/$)[A-Za-z0-9._/-]{1,100}$/;
const FIELDS: Record<keyof ReleaseGatePolicy, (v: unknown) => string | null> = {
  cadence_hours: v => (Number.isInteger(v) && (v as number) >= RELEASE_GATE_SCHEDULE_HOURS && (v as number) <= 168 ? null : `must be a whole number of hours from ${RELEASE_GATE_SCHEDULE_HOURS} (the workflow's schedule) to 168`),
  gate_workflow: v => (typeof v === 'string' && /^[A-Za-z0-9_.-]{1,64}\.ya?ml$/.test(v) ? null : 'must be a workflow file name such as evals.yml'),
  branch: v => (typeof v === 'string' && REF.test(v) ? null : 'must be a branch name'),
  stable_ref: v => (typeof v === 'string' && REF.test(v) ? null : 'must be a branch name'),
  check_name: v => (typeof v === 'string' && /^[A-Za-z0-9_./-]{1,64}$/.test(v) ? null : 'must be a check-run name ([A-Za-z0-9_./-]{1,64})'),
};
/** Ignored here. gstack releases up to 1.113 refuse a policy without them. */
const RETIRED = ['on_red', 'bisect_spend_cap_usd'];

export const RELEASE_GATE_EXPLANATION = '{ cadence_hours, gate_workflow, branch, stable_ref, check_name } or null: the release gate (docs/ship-policy.md#release-gate). crew/bin/gstack-release-gate runs gate_workflow on the newest commit of branch that could be released, at most once per cadence_hours: only the cases a change since the last gated commit reaches, or the full gate when no earlier one counts. It records the verdict in refs/notes/gstack-trains and publishes check_name on the commit, which crew/scripts/release-cut.ts needs before it moves stable_ref. A case that also fails on stable_ref does not block. While the block is set, the per-push main backstop stands down. null keeps the per-push backstop.';

export function releaseGateErrors(raw: unknown): PolicyError[] {
  const g = raw as Record<string, unknown> | null;
  if (!g || typeof g !== 'object' || Array.isArray(g)) return [{ code: 'POLICY_INVALID', path: 'release_gate', message: `must be { ${Object.keys(FIELDS).join(', ')} } or null` }];
  const out: PolicyError[] = [];
  for (const k of Object.keys(g)) if (!(k in FIELDS) && !RETIRED.includes(k)) out.push({ code: 'POLICY_INVALID', path: `release_gate.${k}`, message: 'unknown key' });
  for (const [k, check] of Object.entries(FIELDS)) {
    if (!(k in g)) { out.push({ code: 'POLICY_INVALID', path: `release_gate.${k}`, message: 'missing (every release_gate field is required)' }); continue; }
    const why = check(g[k]);
    if (why) out.push({ code: 'POLICY_INVALID', path: `release_gate.${k}`, message: `${JSON.stringify(g[k])} ${why}` });
  }
  if (typeof g.branch === 'string' && g.branch === g.stable_ref) out.push({ code: 'POLICY_INVALID', path: 'release_gate.stable_ref', message: 'must differ from branch' });
  return out;
}
