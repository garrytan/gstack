import * as fs from 'node:fs';
import { assertNoUserSymlinks, readRegularFileBounded } from '../safe-report-root';
import { PortError, type LineCountMode, type PlanResult, type SliceSpec, type StatusPlanFile, type StatusSliceProgress } from './types';

const MAX_PLAN_BYTES = 64 * 1024 * 1024;

export interface OverCapSlice {
  id: string;
  source_lines: number;
}

export interface SavedPlan {
  slices: SliceSpec[];
  info: StatusPlanFile;
  refsCurrent: boolean;
  configCurrent: boolean;
  cap: number;
  overCapSlices: OverCapSlice[];
  outOfOrderPartPaths: string[];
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
    const validPlanCap =
      typeof plan.cap_source_lines === 'number' && Number.isInteger(plan.cap_source_lines) && plan.cap_source_lines > 0;
    const fixOverride = validPlanCap
      ? 'pass --cap ' + plan.cap_source_lines + ' to match the saved plan, or re-run gstack-port plan with cap ' + expect.cap
      : 're-run gstack-port plan --write to regenerate the plan file';
    const detail = validPlanCap
      ? '--plan was made with cap ' + plan.cap_source_lines + ' but the cap in force is ' + expect.cap + '; pass --cap ' + plan.cap_source_lines + ' or make the plan again'
      : '--plan has invalid cap_source_lines (' + String(plan.cap_source_lines) + '); expected cap ' + expect.cap;
    throw new PortError('PORT_USAGE', detail, { fixOverride });
  }
  const slices = plan.slices;
  const overCapSlices: OverCapSlice[] = [];
  const invalidSliceIndices = new Set<number>();
  const partsByPath = new Map<string, Array<{ sliceIdx: number; partIndex: number; totalParts?: number }>>();
  slices.forEach((s, sliceIdx) => {
    const lines = typeof s.source_lines === 'number' && Number.isFinite(s.source_lines) ? s.source_lines : 0;
    if (lines > expect.cap) {
      overCapSlices.push({ id: s.id, source_lines: lines });
      invalidSliceIndices.add(sliceIdx);
    }
    for (const fp of s.file_parts ?? []) {
      const list = partsByPath.get(fp.path) ?? [];
      list.push({ sliceIdx, partIndex: fp.part_index, totalParts: fp.total_parts });
      partsByPath.set(fp.path, list);
    }
  });
  const outOfOrderPartPaths: string[] = [];
  for (const [p, entries] of partsByPath) {
    let bad = false;
    entries.forEach((e, idx) => {
      if (e.partIndex !== idx + 1 || (e.totalParts !== undefined && e.totalParts !== entries.length)) {
        bad = true;
        invalidSliceIndices.add(e.sliceIdx);
      }
    });
    if (bad) outOfOrderPartPaths.push(p);
  }
  outOfOrderPartPaths.sort();
  const first = slices.findIndex((s, i) => s.verification !== 'verified' || invalidSliceIndices.has(i));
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
    cap: expect.cap,
    overCapSlices,
    outOfOrderPartPaths,
    info: {
      plan_status: verified === slices.length && slices.length > 0 ? 'verified' : verified > 0 || plan.verify ? 'partial' : 'draft',
      merge_base: plan.merge_base,
      trunk_sha: plan.trunk_sha,
      current: refsCurrent && configCurrent,
      verified_slices: verified,
      total_slices: slices.length,
      first_unverified_slice: first === -1 ? null : slices[first]!.id,
      ...(overCapSlices.length > 0 ? { over_cap_slices: overCapSlices.map((s) => s.id) } : {}),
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
  if (saved.overCapSlices.length > 0) {
    out.push(
      'the plan given with --plan has ' +
        saved.overCapSlices.length +
        ' slice(s) over cap ' +
        saved.cap +
        ': ' +
        saved.overCapSlices.map((s) => s.id + ' (' + s.source_lines + ' > ' + saved.cap + ')').join(', ') +
        '; re-run plan --verify to re-pack slices within the cap',
    );
  }
  if (saved.outOfOrderPartPaths.length > 0) {
    out.push(
      'the plan given with --plan has incomplete or out-of-order file_parts for ' +
        saved.outOfOrderPartPaths.slice(0, 6).join(', ') +
        (saved.outOfOrderPartPaths.length > 6 ? ' (+' + (saved.outOfOrderPartPaths.length - 6) + ' more)' : '') +
        '; re-run plan --verify before cutting',
    );
  }
  if (nextSlice && nextSlice.verification !== 'verified') {
    out.push('the next slice to land (' + nextSlice.id + ') is unverified in the plan given with --plan (verified up to slice ' + saved.info.verified_slices + ' of ' + saved.info.total_slices + '); do not cut it until plan --verify passes it');
  }
  return out;
}
