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
import { assertFullHistory, createPrivateWorktree, isAncestor, readBaseBlob, revParse, runGit } from './git';
import { PortError, type CommandSpec, type GapRow, type LoadedPortConfig, type PortGapsConfig } from './types';

const MAX_BASELINE_BYTES = 4 * 1024 * 1024;
const MIN_REASON_CHARS = 30;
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

/** Folds a lone member or callee into one slot so three-column and four-column emitters agree. */
function canon(row: GapRow): GapRow {
  if (row.member && !row.callee) return { ...row, member: '', callee: row.member };
  return row;
}

function identity(row: Pick<GapRow, 'path' | 'symbol' | 'member' | 'callee' | 'site_id'>): string {
  return JSON.stringify([row.path, row.symbol, row.member, row.callee, row.site_id ?? '']);
}

const GAP_TARGET_BINDING_RE = /\{(?:target|head|trunk)\}/;

function gapCmdBindsTarget(spec: CommandSpec): boolean {
  return (
    spec.argv.some((arg) => GAP_TARGET_BINDING_RE.test(arg)) ||
    Object.values(spec.env ?? {}).some((val) => GAP_TARGET_BINDING_RE.test(val))
  );
}

interface BaselineGroup {
  row: GapRow;
  entries: GapRow[];
}

function assertNoConflictingBaselineIdentities(rows: readonly GapRow[]): void {
  const seen = new Map<string, GapRow['status']>();
  for (const raw of rows) {
    const row = canon(raw);
    const key = identity(row);
    const prev = seen.get(key);
    if (prev !== undefined && prev !== row.status) {
      throw new PortError(
        'PORT_CONFIG_INVALID',
        `gaps.baseline_file has conflicting duplicate identity "${row.path}" (${row.symbol || '-'} ${row.callee || '-'}): statuses "${prev}" and "${row.status}"`,
      );
    }
    seen.set(key, row.status);
  }
}

function aggregateByIdentity(rows: readonly GapRow[]): Map<string, GapRow> {
  const map = new Map<string, GapRow>();
  for (const raw of rows) {
    const row = canon(raw);
    const key = identity(row);
    const prev = map.get(key);
    if (!prev) map.set(key, { ...row });
    else {
      prev.count += row.count;
      if (!prev.cite && row.cite) prev.cite = row.cite;
    }
  }
  return map;
}

function aggregateBaseline(rows: readonly GapRow[]): Map<string, BaselineGroup> {
  assertNoConflictingBaselineIdentities(rows);
  const map = new Map<string, BaselineGroup>();
  for (const raw of rows) {
    const row = canon(raw);
    const key = identity(row);
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { row: { ...row }, entries: [row] });
    } else {
      prev.row.count += row.count;
      if (!prev.row.cite && row.cite) prev.row.cite = row.cite;
      prev.entries.push(row);
    }
  }
  return map;
}

function baselineInvalid(lineNo: number, message: string): never {
  throw new PortError('PORT_CONFIG_INVALID', 'gaps.baseline_file line ' + lineNo + ': ' + message);
}

const COLUMN_ALIASES: Record<string, string> = { function: 'symbol', fn: 'symbol', kind: 'status', file: 'path', location: 'cite' };

function baselineHeader(lines: readonly string[]): { header: string[]; skipFirstData: boolean } | null {
  for (const line of lines) {
    const m = /^#\s*columns:\s*(.+)$/i.exec(line.trim());
    if (!m) continue;
    const header: string[] = [];
    for (const piece of m[1]!.split(/<TAB>|\t|,\s*/i)) {
      const name = /^[a-z0-9_]+/.exec(piece.trim().toLowerCase());
      if (!name) break;
      header.push(name[0]);
      if (name[0].length !== piece.trim().length) break;
    }
    if (header.length >= 2) return { header, skipFirstData: false };
  }
  const first = lines.find((l) => l.trim() && !l.trim().startsWith('#'));
  if (!first) return null;
  const cols = first.split('\t').map((c) => c.trim().toLowerCase());
  if (cols.some((c) => ['path', 'file', 'symbol', 'function', 'callee'].includes(c))) return { header: cols, skipFirstData: true };
  return null;
}

/** Baseline rows: any status other than known-gap or refused is a reviewed, named safe category. */
export function parseBaselineRows(text: string): GapRow[] {
  const lines = text.split(/\r?\n/);
  const firstData = lines.find((l) => l.trim() && !l.trim().startsWith('#'))?.trim() ?? '';
  if (firstData.startsWith('{') || firstData.startsWith('[')) {
    const jsonRows = parseGapRows(text).map(canon);
    assertNoConflictingBaselineIdentities(jsonRows);
    return jsonRows;
  }
  const hdr = baselineHeader(lines);
  if (!hdr) {
    if (!firstData) return [];
    throw new PortError('PORT_CONFIG_INVALID', 'gaps.baseline_file needs a header row or a "# Columns:" comment naming its columns');
  }
  const header = hdr.header.map((h) => COLUMN_ALIASES[h] ?? h);
  const rows: GapRow[] = [];
  let skipped = !hdr.skipFirstData;
  lines.forEach((line, idx) => {
    if (!line.trim() || line.trim().startsWith('#')) return;
    if (!skipped) {
      skipped = true;
      return;
    }
    const cols = line.split('\t');
    const by: Record<string, string> = {};
    header.forEach((name, c) => {
      by[name] = (cols[c] ?? '').trim();
    });
    if (!by.path) baselineInvalid(idx + 1, 'missing path');
    const count = by.count ? Number(by.count) : 1;
    if (!Number.isInteger(count) || count < 1) baselineInvalid(idx + 1, 'count must be a positive integer');
    const rawStatus = (by.status ?? '').toLowerCase();
    const status: GapRow['status'] = rawStatus === 'known-gap' ? 'known-gap' : rawStatus === 'refused' ? 'refused' : 'safe';
    rows.push(canon({
      path: by.path!,
      symbol: by.symbol ?? '',
      member: by.member ?? '',
      callee: by.callee ?? '',
      site_id: by.site_id || undefined,
      count,
      status,
      cite: by.cite || undefined,
      reason: by.reason || undefined,
    }));
  });
  assertNoConflictingBaselineIdentities(rows);
  return rows;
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

const UNREVIEWED_BASELINE_REASON = 'unreviewed: mark safe with a cited reason, or replace the call';
const UNREVIEWED_REASON_RE = /^unreviewed\b/i;
const QUOTED_CITE_RE = /`([^`\r\n]+?):(\d+)`|"([^"\r\n]+?):(\d+)"|'([^'\r\n]+?):(\d+)'/g;
const UNQUOTED_CITE_RE = /(?:^|[\s([,])([A-Za-z0-9_@.\/-]+\.[A-Za-z0-9]+):(\d+)(?=$|[\s,.;:)\]}])/g;

function countBlobLines(text: string): number {
  if (text.length === 0) return 0;
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (trimmed.length === 0) return 1;
  let lines = 1;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

function extractCitations(row: GapRow): Array<{ file: string; line: number }> {
  const out: Array<{ file: string; line: number }> = [];
  const citeRaw = (row.cite ?? '').trim();
  if (citeRaw) {
    const m = /^(.+):(\d+)$/.exec(citeRaw);
    if (m && m[1]!.trim()) out.push({ file: m[1]!.trim(), line: Number(m[2]!) });
  }
  const reason = row.reason ?? '';
  const stripped = reason.replace(QUOTED_CITE_RE, (full, b1, b2, d1, d2, s1, s2) => {
    const file = (b1 ?? d1 ?? s1 ?? '').trim();
    const line = Number(b2 ?? d2 ?? s2);
    if (file && !file.includes('://') && (file.includes('/') || /\.[A-Za-z0-9]+$/.test(file) || b1 !== undefined)) {
      out.push({ file, line });
      return ' ';
    }
    return full;
  });
  for (const m of stripped.matchAll(UNQUOTED_CITE_RE)) {
    out.push({ file: m[1]!, line: Number(m[2]!) });
  }
  return out;
}

function citeResolves(repoRoot: string, headSha: string, row: GapRow): boolean | null {
  const citations = extractCitations(row);
  if (citations.length === 0) return null;
  const lineCounts = new Map<string, number | null>();
  for (const { file, line } of citations) {
    if (file.startsWith('/') || file.includes('\0')) return false;
    let total = lineCounts.get(file);
    if (total === undefined) {
      const blob = runGit(repoRoot, ['show', headSha + ':' + file], { timeout: 15_000, maxBuffer: MAX_BASELINE_BYTES * 4 });
      total = blob.ok ? countBlobLines(blob.stdout) : null;
      lineCounts.set(file, total);
    }
    if (total === null || !Number.isInteger(line) || line < 1 || line > total) return false;
  }
  return true;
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
): RangeGrant[] {
  const toBlob = readBaseBlob(repoRoot, toSha, baselineFile, MAX_BASELINE_BYTES);
  if (!toBlob.found) return [];
  const fromBlob = readBaseBlob(repoRoot, fromSha, baselineFile, MAX_BASELINE_BYTES);
  const toMap = aggregateBaseline(parseBaselineRows(toBlob.content));
  const fromMap = fromBlob.found ? aggregateBaseline(parseBaselineRows(fromBlob.content)) : new Map<string, BaselineGroup>();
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
    for (const r of resolved) for (const g of computeRangeGrants(repoRoot, baselineFile, r.label, r.fromSha, r.toSha)) creditGrant(map, g);
    return map;
  }
  const chainSet = new Set(chain);
  const byCommit = new Map<string, RangeGrant[]>();
  const pendingOffChain: RangeGrant[] = [];
  for (const r of resolved) {
    const grants = computeRangeGrants(repoRoot, baselineFile, r.label, r.fromSha, r.toSha);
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
    return blob.found ? aggregateBaseline(parseBaselineRows(blob.content)) : new Map<string, BaselineGroup>();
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
    const reason = (entry.reason ?? '').trim();
    if (reason.length < MIN_REASON_CHARS) {
      return { refused: 'needs a reason of at least ' + MIN_REASON_CHARS + ' characters' };
    }
    if (UNREVIEWED_REASON_RE.test(reason)) {
      return { refused: 'placeholder unreviewed reason is not accepted; write a reviewed reason' };
    }
    if (priorReasons?.has(reason.toLowerCase())) {
      return { refused: 'reclassifying from ' + cfg.prevStatus + ' to ' + cfg.row.status + ' requires a new reason instead of reusing the prior reason' };
    }
    if (citeResolves(cfg.repoRoot, cfg.headSha, entry) === false) {
      return { refused: 'its cited file:line does not exist at the head commit' };
    }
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

function compareBaselines(ctx: {
  repoRoot: string;
  loaded: LoadedPortConfig;
  headSha: string;
  labels: readonly string[];
  scopedAllowances: ReadonlyMap<string, ScopedAllowance>;
  detected: ReadonlyMap<string, GapRow>;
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
    for (const { row } of head.values()) result.accepted.push({ path: scrub(row.path), symbol: scrub(row.symbol), callee: scrub(row.callee), status: row.status, accepted_by: 'baseline-adoption' });
    return;
  }
  result.baseline_state = 'compared';
  const base = aggregateBaseline(ctx.baseBaseline);
  for (const [key, headGroup] of head) {
    const row = headGroup.row;
    const prevGroup = base.get(key);
    const prev = prevGroup?.row;
    const statusChanged = Boolean(prev && prev.status !== row.status);
    if (prev && row.count <= prev.count && !statusChanged) continue;
    const policy: AcceptPolicy = row.status === 'safe' ? gapsCfg.accept_new_rows ?? 'codeowners' : gapsCfg.accept_known_gap_rows ?? 'never';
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
      repoRoot, loaded, headSha, labels: opts.labels ?? [], scopedAllowances, detected, headBaseline,
      baseBaseline: baseBlob.found ? parseBaselineRows(baseBlob.content) : null, result,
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
