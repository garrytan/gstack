import * as fs from 'node:fs';
import { assertNoUserSymlinks, readRegularFileBounded } from '../safe-report-root';
import { PortError, type LineCountMode, type PlanResult, type SliceSpec, type StatusPlanFile, type StatusSliceProgress } from './types';

const MAX_PLAN_BYTES = 64 * 1024 * 1024;

export interface SavedPlan {
  slices: SliceSpec[];
  info: StatusPlanFile;
  refsCurrent: boolean;
  configCurrent: boolean;
}

function isSlice(s: unknown): s is SliceSpec {
  const r = s as Partial<SliceSpec> | null;
  const strings = (v: unknown): boolean => Array.isArray(v) && v.every((x) => typeof x === 'string');
  return Boolean(r) && typeof r!.id === 'string' && strings(r!.files) && strings(r!.deleted_files) &&
    (r!.file_parts === undefined || (Array.isArray(r!.file_parts) && r!.file_parts.every((fp) => fp && typeof fp.path === 'string' && Number.isInteger(fp.part_index) && Number.isInteger(fp.lines))));
}

export function loadSavedPlan(planPath: string, expect: { mergeBase: string; trunkSha: string; cap: number; verifyConfigSha?: string; lineMode?: LineCountMode }): SavedPlan {
  const safePath = assertNoUserSymlinks(planPath);
  if (!fs.existsSync(safePath)) throw new PortError('PORT_USAGE', '--plan not found: ' + planPath);
  const bounded = readRegularFileBounded(safePath, MAX_PLAN_BYTES);
  if (bounded.oversize) throw new PortError('PORT_USAGE', '--plan exceeds ' + MAX_PLAN_BYTES + ' bytes');
  let plan: Partial<PlanResult>;
  try {
    plan = JSON.parse(bounded.data.toString('utf8')) as Partial<PlanResult>;
  } catch (err) {
    throw new PortError('PORT_USAGE', '--plan invalid JSON: ' + (err as Error).message);
  }
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.slices) || !plan.slices.every(isSlice) || typeof plan.merge_base !== 'string' || typeof plan.trunk_sha !== 'string') {
    throw new PortError('PORT_USAGE', '--plan must be a plan file written by gstack-port plan --write');
  }
  if (plan.cap_source_lines !== expect.cap) {
    throw new PortError('PORT_USAGE', '--plan was made with cap ' + String(plan.cap_source_lines) + ' but the cap in force is ' + expect.cap + '; make the plan again');
  }
  const slices = plan.slices;
  const first = slices.findIndex((s) => s.verification !== 'verified');
  const verified = first === -1 ? slices.length : first;
  const refsCurrent = plan.merge_base === expect.mergeBase && plan.trunk_sha === expect.trunkSha;
  const claimsVerified = verified > 0 || plan.verify !== undefined;
  const configCurrent =
    !claimsVerified ||
    !expect.verifyConfigSha ||
    (plan.verify?.config_sha === expect.verifyConfigSha &&
      (expect.lineMode === undefined || plan.line_count_mode === undefined || plan.line_count_mode === expect.lineMode));
  return {
    slices,
    refsCurrent,
    configCurrent,
    info: {
      plan_status: verified === slices.length && slices.length > 0 ? 'verified' : verified > 0 || plan.verify ? 'partial' : 'draft',
      merge_base: plan.merge_base,
      trunk_sha: plan.trunk_sha,
      current: refsCurrent && configCurrent,
      verified_slices: verified,
      total_slices: slices.length,
      first_unverified_slice: first === -1 ? null : slices[first]!.id,
    },
  };
}

export const STATIC_PLAN_NOTE =
  'commands.deps_cmd is configured, so a plan made with --allow-repo-commands can order and name slices differently from this static count; pass --plan <file written by plan --write> to report against that plan';

export function savedPlanWarnings(saved: SavedPlan | undefined, nextSlice: StatusSliceProgress | null): string[] {
  if (!saved) return [];
  const out: string[] = [];
  if (!saved.refsCurrent) {
    out.push('the plan given with --plan was made at merge base ' + saved.info.merge_base.slice(0, 12) + ' and trunk ' + saved.info.trunk_sha.slice(0, 12) + ', which have moved; its slices may miss later changes, so make the plan again');
  }
  if (!saved.configCurrent) {
    out.push('the verification config or line-count mode changed since the plan given with --plan was verified; run plan --verify again before cutting slices');
  }
  if (nextSlice && nextSlice.verification !== 'verified') {
    out.push('the next slice to land (' + nextSlice.id + ') is unverified in the plan given with --plan (verified up to slice ' + saved.info.verified_slices + ' of ' + saved.info.total_slices + '); do not cut it until plan --verify passes it');
  }
  return out;
}
