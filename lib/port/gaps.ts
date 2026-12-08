import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { atomicWriteSync } from '../fs-atomic';
import { assertOwnedPath, assertSafeReportRoot, readRegularFileBounded, SafeReportRootError } from '../safe-report-root';
import {
  assertAdapterSucceeded,
  redactCompleteOutput,
  REDACTED_WITHHELD,
  registerCleanupHook,
  resolveMaxOutputBytes,
  runAdapterCommand,
} from './exec';
import { expandSpecEnv } from './cmd-vars';
import { aggregateGapRows, diffGapRows, parseGapRows } from './gap-rows';
import {
  MAX_BASELINE_BYTES,
  UNREVIEWED_BASELINE_REASON,
  aggregateBaseline,
  aggregateByIdentity,
  canonGapRow as canon,
  citeResolves,
  gapIdentity as identity,
  parseBaselineRows,
  validateReviewedEntryEvidence,
  warnIfBaselineMissingCodeowners,
  type BaselineGroup,
} from './gaps-baseline';
import { assertFullHistory, createPrivateWorktree, isAncestor, readBaseBlob, revParse, runGit } from './git';
import { PortError, type CommandSpec, type GapRow, type LoadedPortConfig, type PortGapsConfig } from './types';

export { parseBaselineRows };
type AcceptPolicy = NonNullable<PortGapsConfig['accept_new_rows']>;

export interface GapFinding {
  kind: 'uncovered' | 'count_raised' | 'ambiguous_site' | 'new_gap' | 'weakened' | 'stale';
  path: string;
  symbol: string;
  member: string;
  callee: string;
  site_id?: string;
  cite?: string;
  status?: GapRow['status'];
  before: number;
  after: number;
  detail: string;
}

export interface GapsResult {
  source: string;
  base_sha: string;
  head_sha: string;
  baseline_file: string | null;
  baseline_state: 'none' | 'adopted' | 'compared' | 'initialized';
  detected_calls: number;
  baseline_safe_rows: number;
  baseline_known_gap_rows: number;
  regressions: GapFinding[];
  weakened: GapFinding[];
  stale: GapFinding[];
  accepted: Array<{ path: string; symbol: string; callee: string; status: GapRow['status']; accepted_by: string }>;
  initialized_path?: string;
  warnings: string[];
}

export interface ScopedLabelApproval {
  label: string;
  fromRef: string;
  toRef: string;
  anchorRef?: string;
}

export interface RunGapsOpts {
  repoRoot: string;
  loaded: LoadedPortConfig;
  headRef?: string;
  fromFile?: string;
  initBaseline?: boolean;
  labels?: readonly string[];
  approvedLabels?: readonly ScopedLabelApproval[];
  allowRepoCommands?: boolean;
  maxOutputBytesOverride?: number;
}

const GAP_TARGET_BINDING_RE = /\{(?:target|head|trunk)\}/;

function gapCmdBindsTarget(spec: CommandSpec): boolean {
  return (
    spec.argv.some((arg) => GAP_TARGET_BINDING_RE.test(arg)) ||
    Object.values(spec.env ?? {}).some((val) => GAP_TARGET_BINDING_RE.test(val))
  );
}

function scrub(text: string): string {
  return redactCompleteOutput(text, false);
}

function finding(kind: GapFinding['kind'], row: GapRow, before: number, after: number, detail: string): GapFinding {
  return {
    kind,
    path: scrub(row.path),
    symbol: scrub(row.symbol),
    member: scrub(row.member),
    callee: scrub(row.callee),
    ...(row.site_id ? { site_id: scrub(row.site_id) } : {}),
    ...(row.cite ? { cite: scrub(row.cite) } : {}),
    status: row.status,
    before,
    after,
    detail,
  };
}

interface ScopedAllowance {
  countBudget: number;
  allowsStatus: boolean;
}

interface RangeGrant {
  label: string;
  key: string;
  status: GapRow['status'];
  delta: number;
  statusChanged: boolean;
}

function computeRangeGrants(
  repoRoot: string,
  baselineFile: string,
  label: string,
  fromSha: string,
  toSha: string,
  headSha: string,
): RangeGrant[] {
  const toBlob = readBaseBlob(repoRoot, toSha, baselineFile, MAX_BASELINE_BYTES);
  if (!toBlob.found) return [];
  const fromBlob = readBaseBlob(repoRoot, fromSha, baselineFile, MAX_BASELINE_BYTES);
  const toMap = aggregateBaseline(parseBaselineRows(toBlob.content, { lenientStatus: toSha !== headSha }));
  const fromMap = fromBlob.found ? aggregateBaseline(parseBaselineRows(fromBlob.content, { lenientStatus: true })) : new Map<string, BaselineGroup>();
  const grants: RangeGrant[] = [];
  for (const [key, toGroup] of toMap) {
    const fromGroup = fromMap.get(key);
    const delta = Math.max(0, toGroup.row.count - (fromGroup?.row.count ?? 0));
    const statusChanged = !fromGroup || fromGroup.row.status !== toGroup.row.status;
    if (delta === 0 && !statusChanged) continue;
    grants.push({ label, key, status: toGroup.row.status, delta, statusChanged });
  }
  return grants;
}

function creditGrant(map: Map<string, ScopedAllowance>, g: RangeGrant): void {
  const allowKey = [g.label, g.key, g.status].join('\0');
  const cur = map.get(allowKey) ?? { countBudget: 0, allowsStatus: false };
  cur.countBudget += g.delta;
  if (g.statusChanged) cur.allowsStatus = true;
  map.set(allowKey, cur);
}

function revokeDroppedAllowances(
  map: Map<string, ScopedAllowance>,
  prevMap: ReadonlyMap<string, BaselineGroup>,
  curMap: ReadonlyMap<string, BaselineGroup>,
): void {
  for (const [key, prevGroup] of prevMap) {
    const curGroup = curMap.get(key);
    const removedOrChanged = !curGroup || curGroup.row.status !== prevGroup.row.status;
    const drop = removedOrChanged ? prevGroup.row.count : Math.max(0, prevGroup.row.count - curGroup.row.count);
    if (!removedOrChanged && drop === 0) continue;
    const suffix = '\0' + key + '\0' + prevGroup.row.status;
    for (const [allowKey, cur] of map) {
      if (!allowKey.endsWith(suffix)) continue;
      if (removedOrChanged) {
        map.delete(allowKey);
      } else {
        cur.countBudget = Math.max(0, cur.countBudget - drop);
      }
    }
  }
}

function buildScopedAllowances(
  repoRoot: string,
  baselineFile: string,
  approvedLabels: readonly ScopedLabelApproval[],
  baseSha: string,
  headSha: string,
): Map<string, ScopedAllowance> {
  const map = new Map<string, ScopedAllowance>();
  const seenRanges = new Set<string>();
  const resolved: Array<{ label: string; fromSha: string; toSha: string; anchorSha?: string }> = [];
  for (const item of approvedLabels) {
    const fromSha = revParse(repoRoot, item.fromRef);
    const toSha = revParse(repoRoot, item.toRef);
    const anchorSha = item.anchorRef ? revParse(repoRoot, item.anchorRef) : undefined;
    const rangeKey = [item.label, fromSha, toSha, anchorSha ?? ''].join('\0');
    if (seenRanges.has(rangeKey)) continue;
    seenRanges.add(rangeKey);
    resolved.push({ label: item.label, fromSha, toSha, anchorSha });
  }
  if (resolved.length === 0) return map;
  const revList = isAncestor(repoRoot, baseSha, headSha)
    ? runGit(repoRoot, ['rev-list', '--reverse', '--first-parent', baseSha + '..' + headSha])
    : null;
  const chain = revList?.ok ? revList.stdout.trim().split('\n').filter(Boolean) : [];
  if (chain.length === 0) {
    for (const r of resolved) for (const g of computeRangeGrants(repoRoot, baselineFile, r.label, r.fromSha, r.toSha, headSha)) creditGrant(map, g);
    return map;
  }
  const chainSet = new Set(chain);
  const byCommit = new Map<string, RangeGrant[]>();
  const pendingOffChain: RangeGrant[] = [];
  for (const r of resolved) {
    const grants = computeRangeGrants(repoRoot, baselineFile, r.label, r.fromSha, r.toSha, headSha);
    if (grants.length === 0) continue;
    const targetSha =
      (r.anchorSha && chainSet.has(r.anchorSha) ? r.anchorSha : undefined) ??
      (chainSet.has(r.toSha) ? r.toSha : undefined) ??
      chain.find((c) => isAncestor(repoRoot, r.toSha, c));
    if (targetSha) {
      byCommit.set(targetSha, [...(byCommit.get(targetSha) ?? []), ...grants]);
    } else {
      pendingOffChain.push(...grants);
    }
  }
  const readMap = (sha: string) => {
    const blob = readBaseBlob(repoRoot, sha, baselineFile, MAX_BASELINE_BYTES);
    return blob.found
      ? aggregateBaseline(parseBaselineRows(blob.content, { lenientStatus: sha !== headSha }))
      : new Map<string, BaselineGroup>();
  };
  let prevMap = readMap(baseSha);
  for (const sha of chain) {
    const curMap = readMap(sha);
    revokeDroppedAllowances(map, prevMap, curMap);
    for (const g of byCommit.get(sha) ?? []) creditGrant(map, g);
    for (let idx = pendingOffChain.length - 1; idx >= 0; idx -= 1) {
      const g = pendingOffChain[idx]!;
      const curG = curMap.get(g.key);
      const prevG = prevMap.get(g.key);
      const raisedHere = curG && curG.row.status === g.status && (curG.row.count > (prevG?.row.count ?? 0) || prevG?.row.status !== g.status);
      if (raisedHere) {
        creditGrant(map, g);
        pendingOffChain.splice(idx, 1);
      }
    }
    prevMap = curMap;
  }
  return map;
}

function unmatchedEntries(headEntries: readonly GapRow[], baseEntries: readonly GapRow[]): GapRow[] {
  const sig = (r: GapRow) => [r.count, r.status, r.reason ?? '', r.cite ?? ''].join('\0');
  const pool = new Map<string, number>();
  for (const b of baseEntries) {
    const k = sig(b);
    pool.set(k, (pool.get(k) ?? 0) + 1);
  }
  const delta: GapRow[] = [];
  for (const h of headEntries) {
    const k = sig(h);
    const left = pool.get(k) ?? 0;
    if (left > 0) pool.set(k, left - 1);
    else delta.push(h);
  }
  return delta.length > 0 ? delta : [...headEntries];
}

function judgeBaselineChange(cfg: {
  key: string;
  row: GapRow;
  entries: readonly GapRow[];
  prevStatus?: GapRow['status'];
  prevEntries?: readonly GapRow[];
  requiredDelta: number;
  needsStatusApproval: boolean;
  policy: AcceptPolicy;
  label: string | undefined;
  labels: readonly string[];
  scopedAllowances: ReadonlyMap<string, ScopedAllowance>;
  repoRoot: string;
  headSha: string;
}): { accepted_by: string } | { refused: string } {
  if (cfg.policy === 'never') return { refused: 'policy "never": this baseline may only shrink for ' + cfg.row.status + ' rows' };
  if (cfg.policy === 'label') {
    if (cfg.label && cfg.labels.includes(cfg.label)) return { accepted_by: 'label:' + cfg.label };
    if (cfg.label) {
      const allowance = cfg.scopedAllowances.get([cfg.label, cfg.key, cfg.row.status].join('\0'));
      if (allowance && allowance.countBudget >= cfg.requiredDelta && (!cfg.needsStatusApproval || allowance.allowsStatus)) {
        return { accepted_by: 'label:' + cfg.label };
      }
    }
    return { refused: 'needs the "' + (cfg.label ?? 'gaps.accept_label') + '" label passed with --label or --approved-label' };
  }
  const priorReasons = cfg.prevStatus && cfg.prevStatus !== cfg.row.status
    ? new Set((cfg.prevEntries ?? []).map((e) => (e.reason ?? '').trim().toLowerCase()).filter(Boolean))
    : null;
  for (const entry of cfg.entries) {
    const err = validateReviewedEntryEvidence({
      entry,
      repoRoot: cfg.repoRoot,
      headSha: cfg.headSha,
      priorReasons,
      prevStatus: cfg.prevStatus,
      newStatus: cfg.row.status,
    });
    if (err) return { refused: err };
  }
  return { accepted_by: 'codeowners' };
}

async function detectRows(ctx: {
  repoRoot: string;
  loaded: LoadedPortConfig;
  headSha: string;
  allowRepoCommands: boolean;
  maxOutputBytes: number;
}): Promise<{ baseRows: GapRow[]; headRows: GapRow[] }> {
  const { repoRoot, loaded, headSha, allowRepoCommands, maxOutputBytes } = ctx;
  const gapCmd = loaded.config.commands!.gap_cmd!;
  assertFullHistory(repoRoot, 'gaps');
  const wtParent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-port-gaps-')));
  const baseWt = createPrivateWorktree(repoRoot, wtParent, loaded.baseSha, 'gaps');
  const unhookBase = registerCleanupHook(baseWt.cleanup);
  let headWt: ReturnType<typeof createPrivateWorktree> | null = null;
  let unhookHead: (() => void) | null = null;
  try {
    headWt = createPrivateWorktree(repoRoot, wtParent, headSha, 'gaps');
    unhookHead = registerCleanupHook(headWt.cleanup);
    const trusted = loaded.trust === 'base';
    const provider = trusted ? baseWt.worktreeDir : headWt.worktreeDir;
    const common = {
      cwd: provider,
      allowRepoCommands,
      configProvenance: trusted ? ('base' as const) : ('candidate' as const),
      envPassthrough: loaded.config.commands?.env_passthrough,
      timeoutMs: loaded.config.commands?.timeout_ms,
      maxOutputBytes,
      skipCiEventCheck: trusted,
    };
    if (loaded.config.commands?.setup_cmd) {
      const sRes = await runAdapterCommand({ ...common, name: 'commands.setup_cmd', spec: loaded.config.commands.setup_cmd, vars: { worktree: provider } });
      assertAdapterSucceeded('commands.setup_cmd', sRes, maxOutputBytes);
    }
    const run = async (label: string, target: string, sha: string): Promise<GapRow[]> => {
      const vars = { worktree: provider, target, base: loaded.baseSha, head: sha, trunk: sha };
      const res = await runAdapterCommand({ ...common, name: 'commands.gap_cmd[' + label + ']', spec: gapCmd, vars, extraEnv: expandSpecEnv(gapCmd, vars) });
      assertAdapterSucceeded('commands.gap_cmd[' + label + ']', res, maxOutputBytes);
      if (res.stdoutTruncated || res.stdoutRedacted === REDACTED_WITHHELD) {
        throw new PortError('PORT_ADAPTER_OUTPUT_CAP', 'commands.gap_cmd output was truncated or withheld by redaction; cannot compare gap rows safely');
      }
      return parseGapRows(res.stdoutRaw.toString('utf8'));
    };
    const baseRows = await run('base', baseWt.worktreeDir, loaded.baseSha);
    const headRows = await run('head', headWt.worktreeDir, headSha);
    return { baseRows, headRows };
  } finally {
    unhookHead?.();
    headWt?.cleanup();
    unhookBase();
    baseWt.cleanup();
    fs.rmSync(wtParent, { recursive: true, force: true });
  }
}

function readFromFile(repoRoot: string, loaded: LoadedPortConfig, fromFile: string): GapRow[] {
  if (loaded.effectiveCi) throw new PortError('PORT_USAGE', '--from-file is refused in CI mode: an unbound local file does not prove what the candidate commit calls');
  const target = path.resolve(repoRoot, fromFile);
  if (!fs.existsSync(target)) throw new PortError('PORT_USAGE', '--from-file not found: ' + fromFile);
  const bounded = readRegularFileBounded(target, MAX_BASELINE_BYTES);
  if (bounded.oversize) throw new PortError('PORT_USAGE', '--from-file exceeds ' + MAX_BASELINE_BYTES + ' bytes');
  return parseGapRows(bounded.data.toString('utf8'));
}

function checkAmbiguousSites(detected: ReadonlyMap<string, GapRow>, out: GapFinding[]): void {
  const withSite = new Set<string>();
  const withoutSite = new Map<string, GapRow>();
  for (const row of detected.values()) {
    const key = identity({ ...row, site_id: undefined });
    if (row.site_id) withSite.add(key);
    else withoutSite.set(key, row);
  }
  for (const [key, row] of withoutSite) {
    if (withSite.has(key)) out.push(finding('ambiguous_site', row, row.count, row.count, 'some calls here carry a site_id and some do not; an equal-count swap could hide'));
  }
}

function initBaseline(repoRoot: string, loaded: LoadedPortConfig, relPath: string, detected: ReadonlyMap<string, GapRow>): string {
  if (loaded.effectiveCi) throw new PortError('PORT_USAGE', '--init-baseline is refused in CI mode');
  let target: string;
  try {
    target = assertOwnedPath(assertSafeReportRoot(repoRoot), relPath);
  } catch (err) {
    throw new PortError('PORT_UNSAFE_PATH', err instanceof SafeReportRootError ? err.message : (err as Error).message);
  }
  const rows = [...detected.values()].sort((a, b) => identity(a).localeCompare(identity(b)));
  let needsJsonl = false;
  for (const r of rows) {
    const fields: Array<[string, string]> = [
      ['path', r.path],
      ['symbol', r.symbol],
      ['member', r.member],
      ['callee', r.callee],
      ['site_id', r.site_id ?? ''],
    ];
    for (const [name, val] of fields) {
      if (val && redactCompleteOutput(val, false) !== val) {
        throw new PortError(
          'PORT_CONFIG_INVALID',
          `--init-baseline refused: scanner identity field "${name}" contains secret-shaped text; emit an opaque identifier instead`,
        );
      }
      if (/[\t\r\n\0]/.test(val) || val !== val.trim()) needsJsonl = true;
    }
    if (/^[#\[{]/.test(r.path.trimStart())) needsJsonl = true;
  }
  const lines = needsJsonl ? [] : ['path\tsymbol\tmember\tcallee\tsite_id\tcount\tstatus\treason'];
  for (const r of rows) {
    const rowLine = needsJsonl
      ? JSON.stringify({
        path: r.path, symbol: r.symbol, member: r.member, callee: r.callee,
        ...(r.site_id ? { site_id: r.site_id } : {}),
        count: r.count, status: 'known-gap', reason: UNREVIEWED_BASELINE_REASON,
      })
      : [r.path, r.symbol, r.member, r.callee, r.site_id ?? '', String(r.count), 'known-gap', UNREVIEWED_BASELINE_REASON].join('\t');
    if (redactCompleteOutput(rowLine, false) !== rowLine) {
      throw new PortError(
        'PORT_CONFIG_INVALID',
        '--init-baseline refused: scanner row contains secret-shaped text; emit opaque identifiers instead',
      );
    }
    lines.push(rowLine);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    atomicWriteSync(target, lines.join('\n') + '\n', { noReplace: true });
  } catch (err) {
    throw new PortError('PORT_USAGE', '--init-baseline will not overwrite ' + relPath + ': ' + (err as Error).message);
  }
  return relPath;
}

function checkEditedUnchangedEvidence(opts: {
  repoRoot: string;
  headSha: string;
  headGroup: BaselineGroup;
  prevGroup: BaselineGroup;
  policy: AcceptPolicy;
  label?: string;
  labels: readonly string[];
  result: GapsResult;
}): void {
  const { repoRoot, headSha, headGroup, prevGroup, policy, label, labels, result } = opts;
  const evKey = (r: GapRow) => (r.reason ?? '').trim() + '\0' + (r.cite ?? '').trim();
  const prevEvidence = new Set(prevGroup.entries.map(evKey));
  const edited = headGroup.entries.filter((e) => !prevEvidence.has(evKey(e)));
  if (edited.length === 0) return;
  const row = headGroup.row;
  const prevHadReason = prevGroup.entries.some((e) => Boolean((e.reason ?? '').trim()));
  const hasLabel = Boolean(label && labels.includes(label));
  for (const entry of edited) {
    if (row.status === 'safe') {
      if (policy === 'label') {
        if (citeResolves(repoRoot, headSha, entry) === false) {
          result.weakened.push(finding('weakened', row, prevGroup.row.count, row.count, 'unchanged safe row cite does not exist at the head commit'));
          return;
        }
        if (hasLabel) continue;
        result.weakened.push(finding('weakened', row, prevGroup.row.count, row.count, 'unchanged safe row edited without approval label "' + (label ?? '') + '"'));
        return;
      }
      const err = validateReviewedEntryEvidence({ entry, repoRoot, headSha });
      if (err) {
        result.weakened.push(finding('weakened', row, prevGroup.row.count, row.count, 'unchanged safe row evidence degraded: ' + err));
        return;
      }
    } else {
      if (prevHadReason && !(entry.reason ?? '').trim()) {
        result.weakened.push(finding('weakened', row, prevGroup.row.count, row.count, 'unchanged row reason was erased'));
        return;
      }
      if (citeResolves(repoRoot, headSha, entry) === false) {
        result.weakened.push(finding('weakened', row, prevGroup.row.count, row.count, 'unchanged row cite does not exist at the head commit'));
        return;
      }
    }
  }
}

function compareBaselines(ctx: {
  repoRoot: string;
  loaded: LoadedPortConfig;
  headSha: string;
  labels: readonly string[];
  scopedAllowances: ReadonlyMap<string, ScopedAllowance>;
  detected: ReadonlyMap<string, GapRow>;
  baseDetected: ReadonlyMap<string, GapRow> | null;
  headBaseline: readonly GapRow[];
  baseBaseline: readonly GapRow[] | null;
  result: GapsResult;
}): void {
  const { detected, result } = ctx;
  const head = aggregateBaseline(ctx.headBaseline);
  for (const [key, row] of detected) {
    const covered = head.get(key)?.row;
    if (!covered) result.regressions.push(finding('uncovered', row, 0, row.count, 'call is not in the baseline: replace it or add a reviewed row'));
    else if (row.count > covered.count) result.regressions.push(finding('count_raised', row, covered.count, row.count, 'more calls than the baseline row allows'));
  }
  for (const [key, group] of head) {
    const row = group.row;
    const seen = detected.get(key)?.count ?? 0;
    if (seen < row.count) result.stale.push(finding('stale', row, row.count, seen, 'baseline allows more calls than exist: lower or delete the row'));
  }
  const gapsCfg = ctx.loaded.config.gaps ?? {};
  if (!ctx.baseBaseline) {
    result.baseline_state = 'adopted';
    for (const [key, headGroup] of head) {
      const row = headGroup.row;
      const baseCount = ctx.baseDetected ? (ctx.baseDetected.get(key)?.count ?? 0) : row.count;
      if (!ctx.baseDetected || (row.count <= baseCount && row.status !== 'safe')) {
        result.accepted.push({ path: scrub(row.path), symbol: scrub(row.symbol), callee: scrub(row.callee), status: row.status, accepted_by: 'baseline-adoption' });
        continue;
      }
      const policy: AcceptPolicy = row.status === 'safe' ? gapsCfg.accept_new_rows ?? 'codeowners' : gapsCfg.accept_known_gap_rows ?? 'never';
      const verdict = judgeBaselineChange({
        key,
        row,
        entries: headGroup.entries,
        requiredDelta: Math.max(0, row.count - baseCount),
        needsStatusApproval: true,
        policy,
        label: gapsCfg.accept_label,
        labels: ctx.labels,
        scopedAllowances: ctx.scopedAllowances,
        repoRoot: ctx.repoRoot,
        headSha: ctx.headSha,
      });
      if ('accepted_by' in verdict) {
        result.accepted.push({ path: scrub(row.path), symbol: scrub(row.symbol), callee: scrub(row.callee), status: row.status, accepted_by: verdict.accepted_by });
      } else {
        const what = baseCount === 0 ? 'new ' + row.status + ' row during adoption' : 'row raised or marked ' + row.status + ' during adoption';
        result.weakened.push(finding('weakened', row, baseCount, row.count, what + ': ' + verdict.refused));
      }
    }
    if (
      gapsCfg.baseline_file &&
      (gapsCfg.accept_new_rows ?? 'codeowners') === 'codeowners' &&
      ctx.headBaseline.some((r) => r.status === 'safe')
    ) {
      warnIfBaselineMissingCodeowners(ctx.repoRoot, ctx.headSha, gapsCfg.baseline_file, result.warnings);
    }
    return;
  }
  result.baseline_state = 'compared';
  const base = aggregateBaseline(ctx.baseBaseline);
  for (const [key, headGroup] of head) {
    const row = headGroup.row;
    const prevGroup = base.get(key);
    const prev = prevGroup?.row;
    const statusChanged = Boolean(prev && prev.status !== row.status);
    const policy: AcceptPolicy = row.status === 'safe' ? gapsCfg.accept_new_rows ?? 'codeowners' : gapsCfg.accept_known_gap_rows ?? 'never';
    if (prev && row.count <= prev.count && !statusChanged) {
      checkEditedUnchangedEvidence({
        repoRoot: ctx.repoRoot,
        headSha: ctx.headSha,
        headGroup,
        prevGroup: prevGroup!,
        policy,
        label: gapsCfg.accept_label,
        labels: ctx.labels,
        result,
      });
      continue;
    }
    const verdict = judgeBaselineChange({
      key,
      row,
      entries: unmatchedEntries(headGroup.entries, prevGroup?.entries ?? []),
      prevStatus: prev?.status,
      prevEntries: prevGroup?.entries,
      requiredDelta: Math.max(0, row.count - (prev?.count ?? 0)),
      needsStatusApproval: !prev || statusChanged,
      policy,
      label: gapsCfg.accept_label,
      labels: ctx.labels,
      scopedAllowances: ctx.scopedAllowances,
      repoRoot: ctx.repoRoot,
      headSha: ctx.headSha,
    });
    if ('accepted_by' in verdict) {
      result.accepted.push({ path: scrub(row.path), symbol: scrub(row.symbol), callee: scrub(row.callee), status: row.status, accepted_by: verdict.accepted_by });
    } else {
      const what = !prev ? 'new ' + row.status + ' row' : statusChanged ? 'row changed from ' + prev.status + ' to ' + row.status : 'count raised';
      result.weakened.push(finding('weakened', row, prev?.count ?? 0, row.count, what + ': ' + verdict.refused));
    }
  }
  if (gapsCfg.baseline_file && result.accepted.some((a) => a.accepted_by === 'codeowners')) {
    warnIfBaselineMissingCodeowners(ctx.repoRoot, ctx.headSha, gapsCfg.baseline_file, result.warnings);
  }
}

export async function runGaps(opts: RunGapsOpts): Promise<GapsResult> {
  const { repoRoot, loaded } = opts;
  const baselineFile = loaded.config.gaps?.baseline_file ?? null;
  if (!opts.fromFile) {
    if (!loaded.config.commands?.gap_cmd) throw new PortError('PORT_CONFIG_INVALID', 'gaps needs commands.gap_cmd in .gstack/port.json (or --from-file <rows> for a local look)');
    if (!gapCmdBindsTarget(loaded.config.commands.gap_cmd)) {
      throw new PortError(
        'PORT_CONFIG_INVALID',
        'commands.gap_cmd must reference {target}, {head}, or {trunk} in argv or env: gaps runs the scanner from one trusted checkout against both base and head, so a cwd-only scanner would scan the same tree twice',
      );
    }
  }
  if (baselineFile && (path.isAbsolute(baselineFile) || baselineFile.split(/[\\/]/).includes('..'))) {
    throw new PortError('PORT_UNSAFE_PATH', 'gaps.baseline_file "' + baselineFile + '" escapes repository root');
  }
  const headSha = revParse(repoRoot, opts.headRef ?? 'HEAD');
  const result: GapsResult = {
    source: opts.fromFile ? 'file:' + opts.fromFile : 'gap_cmd',
    base_sha: loaded.baseSha,
    head_sha: headSha,
    baseline_file: baselineFile,
    baseline_state: 'none',
    detected_calls: 0,
    baseline_safe_rows: 0,
    baseline_known_gap_rows: 0,
    regressions: [],
    weakened: [],
    stale: [],
    accepted: [],
    warnings: [],
  };
  let baseRows: GapRow[] | null = null;
  let headRows: GapRow[];
  if (opts.fromFile) {
    headRows = readFromFile(repoRoot, loaded, opts.fromFile);
    result.warnings.push('rows came from ' + result.source + ', not from running gap_cmd on a commit; this does not satisfy a CI gate');
  } else {
    const maxOutputBytes = resolveMaxOutputBytes(opts.maxOutputBytesOverride, loaded.config.commands?.max_output_bytes);
    ({ baseRows, headRows } = await detectRows({ repoRoot, loaded, headSha, allowRepoCommands: Boolean(opts.allowRepoCommands), maxOutputBytes }));
  }
  const detected = aggregateByIdentity(headRows);
  result.detected_calls = [...detected.values()].reduce((sum, r) => sum + r.count, 0);
  checkAmbiguousSites(detected, result.regressions);

  if (opts.initBaseline) {
    if (!baselineFile) throw new PortError('PORT_CONFIG_INVALID', '--init-baseline needs gaps.baseline_file in .gstack/port.json');
    result.initialized_path = initBaseline(repoRoot, loaded, baselineFile, detected);
    result.baseline_state = 'initialized';
    return result;
  }
  if (baselineFile) {
    const headBlob = readBaseBlob(repoRoot, headSha, baselineFile, MAX_BASELINE_BYTES);
    if (!headBlob.found) throw new PortError('PORT_CONFIG_INVALID', 'gaps.baseline_file "' + baselineFile + '" is missing at ' + headSha.slice(0, 12) + '; create it with gstack-port gaps --init-baseline and commit it');
    const baseBlob = readBaseBlob(repoRoot, loaded.baseSha, baselineFile, MAX_BASELINE_BYTES);
    const headBaseline = parseBaselineRows(headBlob.content);
    result.baseline_safe_rows = headBaseline.filter((r) => r.status === 'safe').length;
    result.baseline_known_gap_rows = headBaseline.length - result.baseline_safe_rows;
    const scopedAllowances = opts.approvedLabels?.length
      ? buildScopedAllowances(repoRoot, baselineFile, opts.approvedLabels, loaded.baseSha, headSha)
      : new Map<string, ScopedAllowance>();
    compareBaselines({
      repoRoot, loaded, headSha, labels: opts.labels ?? [], scopedAllowances, detected,
      baseDetected: baseRows ? aggregateByIdentity(baseRows) : null, headBaseline,
      baseBaseline: baseBlob.found ? parseBaselineRows(baseBlob.content, { lenientStatus: true }) : null, result,
    });
  } else if (baseRows) {
    const diff = diffGapRows(baseRows.map(canon), headRows.map(canon));
    for (const row of diff.added) result.regressions.push(finding('new_gap', row, 0, row.count, 'the base commit does not make this call'));
    for (const inc of diff.increased) result.regressions.push(finding('count_raised', inc.row, inc.before, inc.after, 'more calls than at the base commit'));
  } else {
    result.warnings.push('no gaps.baseline_file and no base rows: nothing to compare ' + aggregateGapRows(headRows).size + ' row(s) against');
  }
  if (result.regressions.length > 0) throw new PortError('PORT_GAP_REGRESSION', result.regressions.length + ' new or uncovered call(s)', { gateResult: result });
  if (result.weakened.length > 0) throw new PortError('PORT_GAP_BASELINE_WEAKENED', result.weakened.length + ' baseline row(s) added or raised without acceptance', { gateResult: result });
  if (result.stale.length > 0) throw new PortError('PORT_GAP_BASELINE_STALE', result.stale.length + ' baseline row(s) allow more calls than exist', { gateResult: result });
  return result;
}
