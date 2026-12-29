import type { GapsResult } from './gaps';
import type { ParityResult } from './parity';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { slugFromEnvironment } from '../bin-context';
import { atomicWriteSync } from '../fs-atomic';
import { resultLine } from '../result-codes';
import { PORT_RESULT_CODES, type PortResultCode } from '../result-codes-port';
import { assertNoUserSymlinks, ensurePrivateDirectory } from '../safe-report-root';
import { resolveStateRoot } from '../state-root';
import type { InitConfigResult } from './config';
import { REDACTED_WITHHELD, clipRedactedTail, redactCompleteOutput } from './exec';
import {
  PortError,
  type AuditResult,
  type CheckSliceResult,
  type CutResult,
  type PlanResult,
  type PortCommandName,
  type PortJsonEnvelope,
  type PortJsonError,
  type PortRefs,
  type PortTrustMode,
  type StatusResult,
  type SyncResult,
} from './types';

function stripLocalPaths(text: string, repoRoot?: string): string {
  let out = text;
  if (repoRoot) {
    const resolved = path.resolve(repoRoot);
    out = out.split(resolved).join('[repo]');
    const posix = resolved.split(path.sep).join('/');
    if (posix !== resolved) out = out.split(posix).join('[repo]');
  }
  const home = os.homedir();
  if (home) {
    out = out.split(home).join('[home]');
    const posixHome = home.split(path.sep).join('/');
    if (posixHome !== home) out = out.split(posixHome).join('[home]');
  }
  return out;
}

function escapeMentions(text: string): string {
  return text
    .split(/(`[^`]*`)/g)
    .map((seg, i) =>
      i % 2 === 1
        ? seg
        : seg.replace(/(^|[\s(\[{"'/:_-])(@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?)/g, '$1`$2`'),
    )
    .join('');
}

export function sanitizeText(text: string, opts: { publicSafe?: boolean; repoRoot?: string } = {}): string {
  const redacted = redactCompleteOutput(text, false);
  if (redacted === REDACTED_WITHHELD) return redacted;
  if (!opts.publicSafe) return redacted;
  let out = stripLocalPaths(redacted, opts.repoRoot);
  out = out.replace(/<REDACTED([^>]*)>/g, '[REDACTED$1]');
  out = out.replace(/<!--/g, '&lt;!--').replace(/-->/g, '--&gt;');
  out = out.replace(/<(\/?[a-zA-Z][^>]*)>/g, '&lt;$1&gt;');
  return escapeMentions(out);
}

export function sanitizeValue<T>(value: T, opts: { publicSafe?: boolean; repoRoot?: string } = {}): T {
  if (typeof value === 'string') return sanitizeText(value, opts) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, opts)) as unknown as T;
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const isFilePartObj =
      Boolean(opts.publicSafe) &&
      typeof rec.part_id === 'string' &&
      typeof rec.part_index === 'number' &&
      typeof rec.patch === 'string';
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      let safeKey = sanitizeText(k, opts);
      if (Object.prototype.hasOwnProperty.call(out, safeKey)) {
        let idx = 2;
        while (Object.prototype.hasOwnProperty.call(out, `${safeKey}#${idx}`)) idx++;
        safeKey = `${safeKey}#${idx}`;
      }
      const nextVal = isFilePartObj && k === 'patch' ? '[withheld in --public-safe mode]' : sanitizeValue(v, opts);
      Object.defineProperty(out, safeKey, {
        value: nextVal,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out as T;
  }
  return value;
}

export function buildPortJsonError(
  code: PortResultCode,
  detail?: string,
  opts: { fixOverride?: string; publicSafe?: boolean; repoRoot?: string } = {},
): PortJsonError {
  const row = PORT_RESULT_CODES[code];
  return {
    code,
    exit_code: row.exit_code,
    summary: row.summary,
    detail: detail ? sanitizeText(detail, opts) : undefined,
    fix: sanitizeText(opts.fixOverride ?? row.fix, opts),
    anchor: row.anchor,
    side_effects: row.side_effects,
    recovery: row.recovery,
    max_retries: row.max_retries,
  };
}

export function formatRedactedResultLine(
  command: PortCommandName,
  code: PortResultCode,
  detail?: string,
  opts: { fixOverride?: string; publicSafe?: boolean; repoRoot?: string } = {},
): string {
  const cleanDetail = detail ? sanitizeText(detail, opts) : undefined;
  if (opts.fixOverride) {
    const row = PORT_RESULT_CODES[code];
    const what = cleanDetail ? `${row.summary} (${cleanDetail})` : row.summary;
    return `gstack-port ${command}: ${what}; fix: ${sanitizeText(opts.fixOverride, opts)} (${code})`;
  }
  return sanitizeText(resultLine(`gstack-port ${command}`, code, cleanDetail), opts);
}

export function formatFooter(opts: {
  command: PortCommandName;
  status: string;
  extras?: Record<string, string | number | boolean | null | undefined>;
  configSource: string;
  trust: PortTrustMode;
  refs: PortRefs;
  sanOpts?: { publicSafe?: boolean; repoRoot?: string };
}): string {
  const parts: string[] = [`PORT: cmd=${opts.command}`, `status=${opts.status}`];
  for (const [k, v] of Object.entries(opts.extras ?? {})) {
    if (v !== undefined && v !== null) parts.push(`${k}=${v}`);
  }
  parts.push(`config=${opts.configSource}`);
  parts.push(`trust=${opts.trust}`);
  parts.push(`base=${opts.refs.base_sha ? opts.refs.base_sha.slice(0, 12) : 'none'}`);
  parts.push(`trunk=${opts.refs.trunk_sha ? opts.refs.trunk_sha.slice(0, 12) : 'none'}`);
  parts.push(`shallow=${opts.refs.shallow ? 'yes' : 'no'}`);
  return sanitizeText(parts.join(' '), opts.sanOpts);
}

export interface PlanVerifyProgress {
  status: 'verify_incomplete';
  first_unverified_slice: string;
  verified_slices: number;
  total_slices: number;
}

export function planVerifyProgress(gate: unknown): PlanVerifyProgress | null {
  const v = (gate as Partial<PlanResult> | null | undefined)?.verify;
  if (!v || !v.first_unverified_slice) return null;
  return { status: 'verify_incomplete', first_unverified_slice: v.first_unverified_slice, verified_slices: v.verified_slices, total_slices: v.total_slices };
}

export function formatErrorFooter(opts: {
  command: PortCommandName;
  code: PortResultCode;
  exitCode: number;
  progress?: PlanVerifyProgress | null;
  configSource: string;
  trust: PortTrustMode;
  refs: PortRefs;
  sanOpts?: { publicSafe?: boolean; repoRoot?: string };
}): string {
  return formatFooter({
    command: opts.command,
    status: opts.progress ? opts.progress.status : 'error',
    extras: {
      code: opts.code,
      exit: opts.exitCode,
      ...(opts.progress ? { verified: opts.progress.verified_slices + '/' + opts.progress.total_slices, first_unverified: opts.progress.first_unverified_slice } : {}),
    },
    configSource: opts.configSource,
    trust: opts.trust,
    refs: opts.refs,
    sanOpts: opts.sanOpts,
  });
}

export function formatJsonEnvelope(envelope: PortJsonEnvelope, opts: { publicSafe?: boolean; repoRoot?: string } = {}): string {
  return JSON.stringify(sanitizeValue(envelope, opts), null, 2) + '\n';
}

export function serializePlanForDisk(result: PlanResult, opts: { publicSafe?: boolean; repoRoot?: string } = {}): string {
  const payload = opts.publicSafe ? sanitizeValue(result, { publicSafe: true, repoRoot: opts.repoRoot }) : result;
  return JSON.stringify(payload, null, 2) + '\n';
}

export function renderInitConfigText(res: InitConfigResult, opts: { publicSafe?: boolean; repoRoot?: string }): string {
  const lines = [`Initialized ${sanitizeText(res.config_path, opts)}`, ''];
  lines.push('Detected / configured fields:');
  for (const e of res.evidence) {
    lines.push(`- ${e.field} = ${JSON.stringify(e.value)} (evidence: ${e.evidence})`);
  }
  return sanitizeText(lines.join('\n'), opts);
}

export const PLAN_VERIFIED_NOTE =
  'VERIFIED: every slice passed the configured verify_cmd (and smoke_cmd, when set) stacked on all earlier slices.';

export function renderParityText(res: ParityResult, opts: { publicSafe?: boolean; repoRoot?: string }): string {
  const lines = [
    `Port Parity (${res.executed_cases}/${res.expected_cases} cases, reference=${res.reference_arm}, port arms=${res.arms.join(',')}, today=${res.today})`,
    `Matched: ${res.matched} | Mismatched: ${res.mismatched} | Refused: ${res.refused} | Harness failed: ${res.harness_failed}`,
  ];
  for (const c of res.cases) {
    if (c.status === 'match') continue;
    lines.push(`- ${c.id} [${c.arm}] ${c.status}: ${c.detail ?? ''}`);
  }
  lines.push(`Named Losses Applied: ${res.named_losses_applied.length > 0 ? res.named_losses_applied.join(', ') : '(none)'}`);
  if (res.unused_tolerances.length > 0) lines.push(`Unused Tolerances: ${res.unused_tolerances.join(', ')}`);
  if (res.expired_tolerances.length > 0) lines.push(`Expired Tolerances: ${res.expired_tolerances.join(', ')}`);
  if (res.expiring_tolerances.length > 0) lines.push(`Tolerances Expiring Soon: ${res.expiring_tolerances.join(', ')}`);
  return sanitizeText(lines.join('\n'), opts);
}

export function renderGapsText(res: GapsResult, opts: { publicSafe?: boolean; repoRoot?: string }): string {
  const lines = [
    `Port Gaps (source=${res.source}, base=${res.base_sha.slice(0, 12)}, head=${res.head_sha.slice(0, 12)}, baseline=${res.baseline_file ?? '(none)'} [${res.baseline_state}])`,
    `Detected calls: ${res.detected_calls} | Baseline rows: ${res.baseline_safe_rows} safe + ${res.baseline_known_gap_rows} known-gap`,
    `Regressions: ${res.regressions.length} | Weakened: ${res.weakened.length} | Stale: ${res.stale.length} | Accepted: ${res.accepted.length}`,
  ];
  const show = (label: string, list: GapsResult['regressions']) => {
    for (const f of list) {
      const where = f.cite ?? f.path;
      const site = f.site_id ? ` site=${f.site_id}` : '';
      lines.push(`- [${label}:${f.kind}] ${where} symbol=${f.symbol || '-'} member=${f.member || '-'} callee=${f.callee || '-'}${site} count ${f.before} -> ${f.after}: ${f.detail}`);
    }
  };
  show('regression', res.regressions);
  show('weakened', res.weakened);
  show('stale', res.stale);
  for (const a of res.accepted.slice(0, 50)) lines.push(`- [accepted] ${a.path} symbol=${a.symbol || '-'} callee=${a.callee || '-'} status=${a.status} accepted_by=${a.accepted_by}`);
  if (res.accepted.length > 50) lines.push(`- ... ${res.accepted.length - 50} more accepted row(s)`);
  if (res.initialized_path) lines.push(`Initialized baseline: ${res.initialized_path} (every row starts as known-gap; review and commit it)`);
  for (const w of res.warnings) lines.push(`WARNING: ${w}`);
  return sanitizeText(lines.join('\n'), opts);
}

export const PLAN_DRAFT_NOTE =
  "DRAFT: this static plan is unverified. No slice is landable until it passes the repository's typecheck, build, and runtime smoke.";

export function planPartialNote(res: PlanResult): string {
  const v = res.verify;
  return `PARTIAL: verified up to slice ${v?.verified_slices ?? 0} of ${v?.total_slices ?? res.slices.length}. First unverified slice: ${v?.first_unverified_slice ?? 'unknown'}. That slice and every slice after it are unverified and not ready to cut.`;
}

export function renderPlanText(res: PlanResult, opts: { publicSafe?: boolean; repoRoot?: string }): string {
  const lines: string[] = [
    `Port Plan (${res.slices.length} slice${res.slices.length === 1 ? '' : 's'}, ${res.total_source_lines} source lines, ${res.total_excluded_lines} excluded, cap=${res.cap_source_lines}, mode=${res.line_count_mode}, dep_order=${res.dep_order})`,
    `Merge-base: ${res.merge_base.slice(0, 12)} | Base ancestor of trunk: ${res.base_is_ancestor_of_trunk ? 'yes' : 'no'}`,
    ...(res.base_is_ancestor_of_trunk
      ? []
      : ['WARNING: base is not an ancestor of trunk. This plan covers merge-base..trunk only; run `gstack-port sync` so trunk contains base before landing slices.']),
    res.plan_status === 'verified' ? PLAN_VERIFIED_NOTE : res.plan_status === 'partial' ? planPartialNote(res) : PLAN_DRAFT_NOTE,
    ...(res.verify ? [`Verification: ${res.verify.verified_slices}/${res.verify.total_slices} slices verified in ${res.verify.runs} run(s), ${res.verify.repairs.length} repair move(s), scope=${res.verify.scope}, smoke=${res.verify.smoke ? 'yes' : 'no'}`] : []),
    ...((res.verify?.warnings ?? []).map((w) => `WARNING [${w.code}]: ${w.message}`)),
    '',
    '| # | Slice | Members | Source Lines | Strict | Parity Files | Depends On | Verification |',
    '|---:|---|---|---:|---|---|---|---|',
  ];
  for (const s of res.slices) {
    lines.push(
      `| ${s.index} | ${s.id} | ${s.members.join(', ')} | ${s.source_lines} | ${s.strict ? `yes (${s.strict_reasons.join(',')})` : 'no'} | ${s.parity_files.length > 0 ? s.parity_files.join(', ') : '(none)'} | ${s.depends_on_slices.join(', ') || '-'} | ${s.verification === 'verified' && s.ready_to_cut !== false ? 'verified' : 'unverified'} |`,
    );
  }
  if (res.oversized_sccs.length > 0) {
    lines.push('', 'Oversized Dependency Cycles (SCC):');
    for (const scc of res.oversized_sccs) {
      lines.push(`- [${scc.members.join(', ')}] (${scc.source_lines} > ${scc.cap_source_lines}): cycle_break ${scc.cycle_break.from} -> ${scc.cycle_break.to} (${scc.cycle_break.suggestion})`);
    }
  }
  if (res.mixed_strict_sccs && res.mixed_strict_sccs.length > 0) {
    lines.push('', 'Mixed Strict/Non-Strict Dependency Cycles (SCC):');
    for (const scc of res.mixed_strict_sccs) {
      lines.push(`- [${scc.members.join(', ')}]: cycle_break ${scc.cycle_break.from} -> ${scc.cycle_break.to} (${scc.cycle_break.suggestion})`);
    }
  }
  if (res.oversized_units.length > 0) {
    lines.push('', 'Oversized Units:');
    for (const u of res.oversized_units) lines.push(`- ${u.id}: ${u.source_lines} > ${u.cap_source_lines}`);
  }
  if (res.missing_parity_slices.length > 0) {
    lines.push('', `Slices Missing Parity Coverage: ${res.missing_parity_slices.join(', ')}`);
  }
  if (res.uncountable_sources.length > 0) {
    lines.push('', `Uncountable Binary Source Files: ${res.uncountable_sources.join(', ')}`);
  }
  const verifyWarnLines = new Set((res.verify?.warnings ?? []).map((w) => `${w.code}: ${w.message}`));
  const extraWarnings = (res.warnings ?? []).filter((w) => !verifyWarnLines.has(w));
  if (extraWarnings.length > 0) {
    lines.push('', 'Warnings:');
    for (const w of extraWarnings) lines.push(`- ${w}`);
  }
  const splitSlices = res.slices.filter((s) => (s.file_parts?.length ?? 0) > 0);
  if (splitSlices.length > 0) {
    lines.push('', 'Sub-file Parts (apply patches from plan JSON file_parts in slice order):');
    for (const s of splitSlices) {
      for (const fp of s.file_parts ?? []) {
        const rangeStr = fp.ranges.map((r) => `L${r.start_line}-L${r.end_line}`).join(', ');
        const memStr = fp.members.length > 0 ? ` members=[${fp.members.join(', ')}]` : '';
        lines.push(`- ${s.id}: ${fp.part_id} (${fp.part_index}/${fp.total_parts}, ${fp.lines} lines${rangeStr ? `, ${rangeStr}` : ''})${memStr}`);
      }
    }
  }
  if (res.slices.length > 0) {
    if (res.verify && res.verify.repairs.length > 0) {
      lines.push('', 'Repair Moves (work moved between slices; the cap never changed):');
      for (const rp of res.verify.repairs.slice(0, 60)) lines.push(`- ${rp.slice} ${rp.action}: ${rp.items.slice(0, 6).join(', ')}${rp.items.length > 6 ? `, +${rp.items.length - 6} more` : ''} (${rp.reason})`);
      if (res.verify.repairs.length > 60) lines.push(`- ... ${res.verify.repairs.length - 60} more`);
    }
    if (res.verify?.unrepaired) {
      lines.push('', `Unrepaired Items: ${res.verify.unrepaired.items.join(', ')}`, res.verify.unrepaired.diagnostics);
    }
    const ready = res.verify ? res.slices.filter((s) => s.ready_to_cut === true) : res.slices;
    const held = res.slices.filter((s) => !ready.includes(s));
    lines.push('', res.plan_status === 'verified'
      ? `Slice Cut Recipes (mode=${res.slices[0]!.cut_mode}; every slice is verified):`
      : res.verify
        ? `Slice Cut Recipes (mode=${res.slices[0]!.cut_mode}; verified slices only, ${ready.length} of ${res.slices.length}):`
        : `Draft Slice Cut Recipes (mode=${res.slices[0]!.cut_mode}; every slice is unverified):`);
    for (const s of ready) {
      lines.push(`- ${s.id}:`);
      for (const cmd of s.cut_commands) lines.push(`    ${cmd}`);
    }
    if (held.length > 0) lines.push('', `Not ready to cut (unverified, no recipe shown): ${held.map((s) => s.id).join(', ')}`);
  }
  return sanitizeText(lines.join('\n'), opts);
}

export function renderCutText(res: CutResult, opts: { publicSafe?: boolean; repoRoot?: string }): string {
  const lines: string[] = [
    `Port Cut (${res.dry_run ? 'dry-run' : res.ref_state}): ${res.slice_id} -> ${res.branch}`,
    `Base: ${res.base_ref} (${res.base_sha.slice(0, 12)}) | Onto: ${res.onto_ref} (${res.onto_sha.slice(0, 12)}) | Behind base: ${res.behind_base}`,
    `Commit: ${res.commit_sha ? res.commit_sha.slice(0, 12) : 'none'} | Merged tree: ${res.merged_tree ? res.merged_tree.slice(0, 12) : 'none'}`,
  ];
  if (res.unlanded_predecessors.length > 0) {
    lines.push('', `Unlanded Predecessors (${res.unlanded_predecessors.length}):`);
    for (const u of res.unlanded_predecessors) {
      lines.push(`- ${u.slice_id}: ${u.paths.join(', ')}`);
    }
  }
  if (res.conflicts.length > 0) {
    lines.push('', `Merge Conflicts (${res.conflicts.length}):`);
    for (const c of res.conflicts) lines.push(`- ${c}`);
  }
  if (res.slice_check) {
    lines.push(`Slice check: ${res.slice_check.source_lines} / ${res.slice_check.cap_source_lines} source lines (${res.slice_check.line_count_mode}; strict=${res.slice_check.strict ? 'yes' : 'no'})`);
    for (const b of res.slice_check.blob_reverts ?? []) {
      lines.push(`- [blob-revert:${b.kind}] ${b.path}: ${b.detail}`);
    }
    for (const u of res.slice_check.unexplained_deletions ?? []) {
      lines.push(`- [unexplained-delete:${u.kind}] ${u.path}: ${u.detail}`);
    }
  }
  return sanitizeText(lines.join('\n'), opts);
}

export function renderCheckSliceText(res: CheckSliceResult, opts: { publicSafe?: boolean; repoRoot?: string }): string {
  const behindBase = res.behind_base ?? 0;
  const behindCap = res.max_base_behind === null ? 'unlimited' : String(res.max_base_behind ?? 0);
  const blobReverts = res.blob_reverts ?? [];
  const unexplainedDels = res.unexplained_deletions ?? [];
  const ackDels = res.acknowledged_deletions ?? [];
  const ackRevs = res.acknowledged_reverts ?? [];
  const lines: string[] = [
    `Slice Check: ${res.head_ref} (${res.head_sha.slice(0, 12)}, tree ${res.tree_oid.slice(0, 12)})`,
    `Source lines: ${res.source_lines} / ${res.cap_source_lines} (${res.line_count_mode}; excluded: ${res.excluded_lines}) | Strict: ${res.strict ? 'yes' : 'no'} | Behind base: ${behindBase} (limit ${behindCap})`,
    `Required parity files (${res.required_parity_files.length}): ${res.required_parity_files.join(', ') || '(none)'}`,
  ];
  if (res.missing_parity_files.length > 0) lines.push(`Missing parity files: ${res.missing_parity_files.join(', ')}`);
  if (res.strict_paths.length > 0) lines.push(`Strict paths: ${res.strict_paths.join(', ')}`);
  if (blobReverts.length > 0) {
    lines.push('', `Blob Reverts (${blobReverts.length}; recut via gstack-port cut --plan <plan.json> --slice <id>):`);
    for (const b of blobReverts) lines.push(`- [${b.kind}] ${b.path}: ${b.detail}`);
  }
  if (unexplainedDels.length > 0) {
    lines.push('', `Unexplained Test/Guard Deletions (${unexplainedDels.length}):`);
    for (const u of unexplainedDels) lines.push(`- [${u.kind}] ${u.path}: ${u.detail}`);
  }
  if (ackDels.length > 0) {
    lines.push('', `Acknowledged Deletions (${ackDels.length}):`);
    for (const a of ackDels) lines.push(`- ${a.path} [${a.accepted_by}]: ${a.reason}`);
  }
  if (ackRevs.length > 0) {
    lines.push('', `Acknowledged Reverts (${ackRevs.length}):`);
    for (const a of ackRevs) lines.push(`- ${a.path} [${a.accepted_by}]: ${a.reason}`);
  }
  if (res.arm_results.length > 0) {
    lines.push('', 'Parity Execution:');
    for (const a of res.arm_results) {
      lines.push(`- arm=${a.arm} ok=${a.ok} executed=${a.executed_cases} passed=${a.passed_cases} skipped=${a.skipped_cases} failed=${a.failed_cases} files=[${a.files_executed.join(', ')}]`);
      if (a.detail) lines.push(`  detail: ${sanitizeText(a.detail, opts)}`);
    }
  }
  if (res.receipt_path) lines.push(`Receipt: ${res.receipt_path} (verified=${Boolean(res.receipt_verified)})`);
  return sanitizeText(lines.join('\n'), opts);
}

export function renderStatusText(res: StatusResult, opts: { publicSafe?: boolean; repoRoot?: string }): string {
  const lines: string[] = [
    `Port Status (${res.overall_status.toUpperCase()}) at ${res.now_iso}`,
    `Commits: base_ahead=${res.base_ahead} | trunk_ahead=${res.trunk_ahead} | sync_lag=${res.sync_lag_hours}h (limit ${res.sync_hours}h, overdue=${res.sync_overdue ? 'yes' : 'no'})`,
    `Gap split: port_paths=${res.gap.port_paths.source_lines} src lines (${res.gap.port_paths.files} files) | port_named=${res.gap.port_named_globs.source_lines} (${res.gap.port_named_globs.files}) | shared=${res.gap.shared_paths.source_lines} (${res.gap.shared_paths.files})`,
    `Slices: ${res.slices_planned === null ? `plan=failed (estimated_unlanded=${res.unlanded_slices})` : `landed=${res.slices_landed}/${res.slices_planned} (unlanded=${res.unlanded_slices})`} | open=${res.open_slices ?? 'unknown'}/${res.max_open_slices} (source=${res.open_source}, cap_cleared=${res.open_cap_cleared ? 'yes' : 'no'}) | ref_freshness=${res.ref_freshness}`,
  ];
  const pf = res.plan_file;
  const overCapSuffix = pf?.over_cap_slices && pf.over_cap_slices.length > 0 ? ` over_cap=${pf.over_cap_slices.join(',')}` : '';
  lines.push(pf
    ? `Plan: source=plan_file status=${pf.plan_status} verified=${pf.verified_slices}/${pf.total_slices} first_unverified=${pf.first_unverified_slice ?? 'none'} current=${pf.current ? 'yes' : 'no'} next=${res.next_slice ?? 'none'}${overCapSuffix}`
    : `Plan: source=static (unverified draft order) next=${res.next_slice ?? 'none'}${res.plan_note ? ` | note: ${res.plan_note}` : ''}`);
  if (res.warnings.length > 0) {
    lines.push('', 'Warnings:');
    for (const w of res.warnings) lines.push(`- ${w}`);
  }
  return sanitizeText(lines.join('\n'), opts);
}

export function renderSyncText(res: SyncResult, opts: { publicSafe?: boolean; repoRoot?: string }): string {
  const lines: string[] = [
    `Port Sync (${res.dry_run ? 'dry-run' : 'apply'})`,
    `Base: ${res.base_sha.slice(0, 12)} -> Trunk: ${res.trunk_old.slice(0, 12)} | Candidate: ${res.candidate_sha ? res.candidate_sha.slice(0, 12) : 'none'}`,
    `Refs: local=${res.local_ref_state} | remote=${res.remote_ref_state} | push=${res.push} | new_gaps=${res.new_gaps}`,
  ];
  if (res.already_up_to_date) lines.push('Trunk already contains base (up to date).');
  if (res.ff_command) lines.push(`Manual fast-forward: ${res.ff_command}`);
  if (res.conflicts.length > 0) {
    lines.push('', `Conflicts (${res.conflicts.length}, sorted by risk tier):`);
    for (const c of res.conflicts) {
      lines.push(`- [Tier ${c.tier}: ${c.tier_label}] ${c.path} — ${sanitizeText(c.reason, opts)}`);
    }
  }
  if (res.gap_diff && (res.gap_diff.added.length > 0 || res.gap_diff.increased.length > 0)) {
    lines.push('', 'New / Increased Refused Calls:');
    for (const row of res.gap_diff.added) {
      lines.push(sanitizeText(`- [ADDED] ${row.path} ${row.symbol} ${row.member} ${row.callee} (count=${row.count})`, opts));
    }
    for (const inc of res.gap_diff.increased) {
      lines.push(`- [INCREASED +${inc.delta}] ${inc.row.path} ${inc.row.symbol} ${inc.row.member} ${inc.row.callee} (${inc.before} -> ${inc.after})`);
    }
  }
  return sanitizeText(lines.join('\n'), opts);
}

export function renderAuditText(res: AuditResult, opts: { publicSafe?: boolean; repoRoot?: string }): string {
  if (res.mode === 'cleanup' && res.cleanup) {
    return sanitizeText(
      [
        `Audit Worktree Cleanup:`,
        `- cleaned: ${res.cleanup.cleaned.length} (${res.cleanup.cleaned.join(', ') || 'none'})`,
        `- skipped_live: ${res.cleanup.skipped_live.length} (${res.cleanup.skipped_live.join(', ') || 'none'})`,
        `- skipped_unrelated: ${res.cleanup.skipped_unrelated.length}`,
      ].join('\n'),
      opts,
    );
  }
  if (res.mode === 'list' && res.listed) {
    const lines = [`Frozen Mutant Catalog (${res.listed.length} mutants, sha=${res.catalog_sha.slice(0, 12)}):`];
    for (const m of res.listed) {
      lines.push(`- ${m.id} [${m.file}]${m.equivalent ? ' (declared_equivalent)' : ''}${m.description ? `: ${m.description}` : ''}`);
    }
    return sanitizeText(lines.join('\n'), opts);
  }
  const lines: string[] = [
    `Mutation Audit (run=${res.run_id}, order=${res.order}, head=${res.head_sha.slice(0, 12)})`,
    `Summary: total=${res.total} reachable=${res.reachable} caught=${res.caught} survived=${res.survived} stale=${res.stale} unbuildable=${res.unbuildable} timeout=${res.timeout} equivalent=${res.declared_equivalent} reconciled=${res.reconciled}`,
    '',
  ];
  for (const v of res.verdicts) {
    const extra = v.caught_by ? ` caught_by=${v.caught_by}` : v.detail ? ` (${v.detail.replace(/\s+/g, ' ').slice(0, 140)})` : '';
    lines.push(`- [${v.status.toUpperCase()}] ${v.id} (${v.file}, ${v.duration_ms}ms)${extra}`);
  }
  return sanitizeText(lines.join('\n'), opts);
}

export function getPortStateDir(repoRoot: string): string {
  const stateRoot = resolveStateRoot();
  fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  const safeState = assertNoUserSymlinks(stateRoot);
  const slug = slugFromEnvironment(safeState, repoRoot) || 'unknown';
  const projectsDir = path.join(safeState, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true, mode: 0o700 });
  const slugDir = path.join(projectsDir, slug);
  fs.mkdirSync(slugDir, { recursive: true, mode: 0o700 });
  return ensurePrivateDirectory(slugDir, 'port');
}

export function writeRedactedPortErrorLog(
  err: unknown,
  cwd: string,
  opts: { publicSafe?: boolean } = {},
): { locator: string | null; runId: string; fallbackTrace: string } {
  const runId = crypto.randomBytes(4).toString('hex');
  const rawTrace = err instanceof Error ? (err.stack ?? err.message) : String(err);
  const redactedTrace = clipRedactedTail(sanitizeText(rawTrace, { publicSafe: true, repoRoot: cwd }), 2400);
  try {
    const stateRoot = resolveStateRoot();
    fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    const safeStateRoot = assertNoUserSymlinks(stateRoot);
    const slug = slugFromEnvironment(safeStateRoot, cwd) || 'unknown';
    const projectsDir = path.join(safeStateRoot, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true, mode: 0o700 });
    const slugDir = path.join(projectsDir, slug);
    fs.mkdirSync(slugDir, { recursive: true, mode: 0o700 });
    const dir = ensurePrivateDirectory(slugDir, 'port');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `error-${stamp}-${runId}.log`;
    const logPath = path.join(dir, filename);
    const body = [
      `timestamp: ${new Date().toISOString()}`,
      `run_id: ${runId}`,
      'code: PORT_INTERNAL',
      'trace:',
      redactedTrace,
    ].join('\n') + '\n';
    atomicWriteSync(logPath, body, { mode: 0o600 });
    const locator = opts.publicSafe
      ? `projects/${slug}/port/${filename} (run_id=${runId})`
      : logPath;
    return { locator, runId, fallbackTrace: redactedTrace };
  } catch {
    return { locator: null, runId, fallbackTrace: redactedTrace };
  }
}

export function isPortError(err: unknown): err is PortError {
  return err instanceof PortError;
}
