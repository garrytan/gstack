import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertNoUserSymlinks, readRegularFileBounded } from '../safe-report-root';
import {
  countBlobLines,
  diffNumstatAndRaw,
  getGitCommonDir,
  listMergeBases,
  listTreeEntries,
  matchesAnyGlob,
  revParse,
  runGit,
} from './git';
import { classifyDiffEntry } from './plan';
import {
  PortError,
  type LoadedPortConfig,
  type StatusResult,
  type StatusSliceProgress,
  type TreeEntry,
} from './types';

const MAX_OPEN_PRS_BYTES = 512 * 1024;

function treeEntriesEqual(a: TreeEntry | undefined, b: TreeEntry | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.type === b.type && a.mode === b.mode && a.oid === b.oid;
}

function measureRefFreshness(
  repoRoot: string,
  baseRef: string,
  nowMs: number,
  staleHours: number,
): 'ok' | 'stale' | 'unknown' {
  const commonDir = getGitCommonDir(repoRoot);
  const candidates: string[] = [path.join(commonDir, 'FETCH_HEAD')];
  const bare = baseRef.replace(/^refs\/remotes\//, '');
  if (bare.includes('/')) {
    candidates.push(path.join(commonDir, 'refs', 'remotes', bare));
  } else {
    candidates.push(path.join(commonDir, 'refs', 'remotes', 'origin', bare));
  }
  let newestMs: number | null = null;
  for (const p of candidates) {
    try {
      const st = fs.statSync(p);
      if (st.size > 0 && (newestMs === null || st.mtimeMs > newestMs)) {
        newestMs = st.mtimeMs;
      }
    } catch {
      // Candidate does not exist.
    }
  }
  if (newestMs === null) return 'unknown';
  const ageHours = Math.max(0, (nowMs - newestMs) / 3_600_000);
  return ageHours <= staleHours ? 'ok' : 'stale';
}

function stripBranchPrefix(ref: string): string {
  return ref
    .replace(/^refs\/remotes\/[^/]+\//, '')
    .replace(/^refs\/heads\//, '')
    .replace(/^origin\//, '');
}

function resolveOpenSlices(
  repoRoot: string,
  loaded: LoadedPortConfig,
  opts: { openPrsFile?: string; openSourceMode?: 'auto' | 'local_branches' | 'none' },
): { count: number | null; source: StatusResult['open_source'] } {
  if (opts.openPrsFile) {
    const safePath = assertNoUserSymlinks(opts.openPrsFile);
    if (!fs.existsSync(safePath)) {
      throw new PortError('PORT_USAGE', `--open-prs-file not found: ${opts.openPrsFile}`);
    }
    const bounded = readRegularFileBounded(safePath, MAX_OPEN_PRS_BYTES);
    if (bounded.oversize) {
      throw new PortError('PORT_USAGE', `--open-prs-file exceeds ${MAX_OPEN_PRS_BYTES} bytes`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bounded.data.toString('utf8'));
    } catch (err) {
      throw new PortError('PORT_USAGE', `--open-prs-file invalid JSON: ${(err as Error).message}`);
    }
    if (Array.isArray(parsed)) return { count: parsed.length, source: 'open_prs_file' };
    if (parsed && typeof parsed === 'object') {
      const rec = parsed as Record<string, unknown>;
      if (Array.isArray(rec.open_prs)) return { count: rec.open_prs.length, source: 'open_prs_file' };
      if (typeof rec.count === 'number' && Number.isInteger(rec.count) && rec.count >= 0) {
        return { count: rec.count, source: 'open_prs_file' };
      }
    }
    throw new PortError('PORT_USAGE', '--open-prs-file must be a JSON array or object with open_prs[] or integer count');
  }

  if (opts.openSourceMode === 'local_branches') {
    const r = runGit(
      repoRoot,
      ['for-each-ref', '--format=%(refname:short)', 'refs/heads/port/*', 'refs/heads/slice/*'],
      { timeout: 10_000 },
    );
    const excludedBranches = new Set([
      stripBranchPrefix(loaded.trunkRef),
      stripBranchPrefix(loaded.baseRef),
      stripBranchPrefix(loaded.config.trunk_branch),
      stripBranchPrefix(loaded.config.base_branch),
    ]);
    const branches = r.ok
      ? r.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((b) => Boolean(b) && !excludedBranches.has(b))
      : [];
    return { count: branches.length, source: 'local_branches' };
  }

  return { count: null, source: 'unknown' };
}

function computeSliceLandingProgress(
  loaded: LoadedPortConfig,
  baseTree: ReadonlyMap<string, TreeEntry>,
  trunkTree: ReadonlyMap<string, TreeEntry>,
): StatusSliceProgress[] {
  const allPaths = new Set<string>([...baseTree.keys(), ...trunkTree.keys()]);
  const groups = new Map<string, Set<string>>();

  if (loaded.memberMap.length > 0) {
    for (const m of loaded.memberMap) {
      const set = new Set<string>();
      for (const p of allPaths) {
        if (matchesAnyGlob(p, m.paths)) set.add(p);
      }
      groups.set(m.id, set);
    }
  } else {
    for (const p of allPaths) {
      if (
        !matchesAnyGlob(p, loaded.config.paths.port_paths) &&
        !matchesAnyGlob(p, loaded.config.paths.shared_paths) &&
        !matchesAnyGlob(p, loaded.config.paths.port_named_globs)
      ) {
        continue;
      }
      if (
        matchesAnyGlob(p, loaded.config.paths.test_globs) ||
        matchesAnyGlob(p, loaded.config.paths.fixture_globs)
      ) {
        continue;
      }
      const segs = p.split('/');
      const gid = segs.length <= 1 ? 'dir:root' : segs.length === 2 ? `dir:${segs[0]}` : `dir:${segs[0]}/${segs[1]}`;
      let set = groups.get(gid);
      if (!set) {
        set = new Set();
        groups.set(gid, set);
      }
      set.add(p);
    }
  }

  const out: StatusSliceProgress[] = [];
  for (const id of [...groups.keys()].sort()) {
    const paths = [...groups.get(id)!].sort();
    const unlanded: string[] = [];
    for (const p of paths) {
      if (!treeEntriesEqual(baseTree.get(p), trunkTree.get(p))) {
        unlanded.push(p);
      }
    }
    out.push({
      id,
      paths_checked: paths.length,
      landed: unlanded.length === 0,
      unlanded_paths: unlanded,
    });
  }
  return out;
}

export interface RunStatusOpts {
  repoRoot: string;
  loaded: LoadedPortConfig;
  nowIso?: string;
  openPrsFile?: string;
  openSourceMode?: 'auto' | 'local_branches' | 'none';
  strictWarnings?: boolean;
}

function computeRemainingGap(
  repoRoot: string,
  loaded: LoadedPortConfig,
  mergeBase: string,
  trunkSha: string,
  baseTree: ReadonlyMap<string, TreeEntry>,
  trunkTree: ReadonlyMap<string, TreeEntry>,
): StatusResult['gap'] {
  const diffEntries = diffNumstatAndRaw(repoRoot, mergeBase, trunkSha);
  const gap: StatusResult['gap'] = {
    port_paths: { files: 0, source_lines: 0, total_lines: 0 },
    port_named_globs: { files: 0, source_lines: 0, total_lines: 0 },
    shared_paths: { files: 0, source_lines: 0, total_lines: 0 },
  };
  const lineMode = loaded.limits.line_count_mode;
  const countLines = (oid: string) => countBlobLines(repoRoot, oid);
  for (const entry of diffEntries) {
    if (
      treeEntriesEqual(baseTree.get(entry.path), trunkTree.get(entry.path)) &&
      (!entry.oldPath || treeEntriesEqual(baseTree.get(entry.oldPath), trunkTree.get(entry.oldPath)))
    ) {
      continue;
    }
    const cls = classifyDiffEntry(entry, loaded.config.paths, lineMode, countLines);
    const totalL = entry.binary ? 0 : lineMode === 'added' ? entry.added : entry.added + entry.deleted;
    const isPort = matchesAnyGlob(entry.path, loaded.config.paths.port_paths);
    const isPortNamed = !isPort && matchesAnyGlob(entry.path, loaded.config.paths.port_named_globs);
    const isShared = matchesAnyGlob(entry.path, loaded.config.paths.shared_paths);
    if (isPort) {
      gap.port_paths.files++;
      gap.port_paths.total_lines += totalL;
      if (cls.countedSource) gap.port_paths.source_lines += cls.lines;
    } else if (isPortNamed) {
      gap.port_named_globs.files++;
      gap.port_named_globs.total_lines += totalL;
      if (cls.countedSource) gap.port_named_globs.source_lines += cls.lines;
    }
    if (isShared) {
      gap.shared_paths.files++;
      gap.shared_paths.total_lines += totalL;
      if (cls.countedSource) gap.shared_paths.source_lines += cls.lines;
    }
  }
  return gap;
}

export function runStatus(opts: RunStatusOpts): StatusResult {
  const { repoRoot, loaded } = opts;
  const trunkSha = loaded.trunkSha ?? revParse(repoRoot, loaded.trunkRef);
  const nowMs = opts.nowIso ? Date.parse(opts.nowIso) : Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new PortError('PORT_USAGE', `invalid --now timestamp: "${opts.nowIso}"`);
  }
  const nowIso = new Date(nowMs).toISOString();

  const mergeBase = listMergeBases(repoRoot, loaded.baseSha, trunkSha)[0] ?? loaded.baseSha;
  const baseTree = listTreeEntries(repoRoot, loaded.baseSha);
  const trunkTree = listTreeEntries(repoRoot, trunkSha);
  const gap = computeRemainingGap(repoRoot, loaded, mergeBase, trunkSha, baseTree, trunkTree);

  const sliceProgress = computeSliceLandingProgress(loaded, baseTree, trunkTree);
  const slicesPlanned = sliceProgress.length;
  const slicesLanded = sliceProgress.filter((s) => s.landed).length;
  const totalGapSourceLines = gap.port_paths.source_lines + gap.port_named_globs.source_lines + gap.shared_paths.source_lines;
  const estimatedByLines = totalGapSourceLines > 0
    ? Math.ceil(totalGapSourceLines / loaded.limits.cap_source_lines)
    : 0;
  const unlandedByUnits = slicesPlanned - slicesLanded;
  const unlandedSlices = Math.max(estimatedByLines, unlandedByUnits);

  const baseRevList = runGit(
    repoRoot,
    ['rev-list', '--first-parent', '--reverse', `${trunkSha}..${loaded.baseSha}`],
    { timeout: 15_000 },
  );
  if (!baseRevList.ok) {
    throw new PortError('PORT_BASE_REF_MISSING', `git rev-list failed for ${trunkSha}..${loaded.baseSha}: ${baseRevList.stderr.trim()}`);
  }
  const baseCommits = baseRevList.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const baseAhead = baseCommits.length;

  const trunkCountRes = runGit(repoRoot, ['rev-list', '--count', `${loaded.baseSha}..${trunkSha}`], { timeout: 15_000 });
  if (!trunkCountRes.ok) {
    throw new PortError('PORT_BASE_REF_MISSING', `git rev-list --count failed for ${loaded.baseSha}..${trunkSha}: ${trunkCountRes.stderr.trim()}`);
  }
  const trunkAhead = Number.parseInt(trunkCountRes.stdout.trim(), 10) || 0;

  let syncLagHours = 0;
  if (baseAhead > 0) {
    const oldest = baseCommits[0]!;
    const ctRes = runGit(repoRoot, ['show', '-s', '--format=%ct', oldest], { timeout: 10_000 });
    const ctSec = ctRes.ok ? Number.parseInt(ctRes.stdout.trim(), 10) : NaN;
    if (!ctRes.ok || !Number.isFinite(ctSec)) {
      throw new PortError('PORT_BASE_REF_MISSING', `failed to read commit timestamp for ${oldest}: ${ctRes.stderr.trim()}`);
    }
    syncLagHours = Number(Math.max(0, (nowMs - ctSec * 1000) / 3_600_000).toFixed(2));
  }
  const syncOverdue = baseAhead > 0 && syncLagHours > loaded.limits.sync_hours;

  const refFreshness = measureRefFreshness(repoRoot, loaded.baseRef, nowMs, loaded.limits.ref_stale_hours);
  const openInfo = resolveOpenSlices(repoRoot, loaded, {
    openPrsFile: opts.openPrsFile,
    openSourceMode: opts.openSourceMode,
  });
  const openCapCleared =
    openInfo.source !== 'unknown' &&
    openInfo.count !== null &&
    openInfo.count <= loaded.limits.max_open_slices;

  const warnings: string[] = [];
  if (unlandedSlices > loaded.limits.gap_warn_slices) {
    warnings.push(
      `unlanded gap is ${unlandedSlices} slices (> ${loaded.limits.gap_warn_slices}): stop new trunk work and land existing slices`,
    );
  }
  if (openInfo.source === 'unknown') {
    warnings.push('open_source=unknown: open-slice cap cannot be verified offline without --open-prs-file or --open-source local_branches');
  } else if (openInfo.count !== null && openInfo.count > loaded.limits.max_open_slices) {
    warnings.push(`open slices (${openInfo.count}) exceed max_open_slices (${loaded.limits.max_open_slices})`);
  }
  if (refFreshness === 'stale') {
    warnings.push(`ref_freshness=stale: remote-tracking refs are older than ${loaded.limits.ref_stale_hours}h; fetch before trusting drift counts`);
  } else if (refFreshness === 'unknown') {
    warnings.push('ref_freshness=unknown: no remote fetch timestamp found (local-only refs)');
  }

  const overallStatus: StatusResult['overall_status'] = syncOverdue
    ? 'incident'
    : warnings.length > 0
      ? 'warn'
      : 'pass';

  const result: StatusResult = {
    now_iso: nowIso,
    base_ahead: baseAhead,
    trunk_ahead: trunkAhead,
    gap,
    slices_planned: slicesPlanned,
    slices_landed: slicesLanded,
    unlanded_slices: unlandedSlices,
    slice_progress: sliceProgress,
    open_slices: openInfo.count,
    max_open_slices: loaded.limits.max_open_slices,
    open_source: openInfo.source,
    open_cap_cleared: openCapCleared,
    ref_freshness: refFreshness,
    sync_lag_hours: syncLagHours,
    sync_hours: loaded.limits.sync_hours,
    sync_overdue: syncOverdue,
    overall_status: overallStatus,
    warnings,
  };

  if (syncOverdue) {
    throw new PortError(
      'PORT_SYNC_OVERDUE',
      `base is ${baseAhead} commit(s) ahead and oldest unmerged commit lag is ${syncLagHours}h (> ${loaded.limits.sync_hours}h)`,
      { gateResult: result },
    );
  }
  if (opts.strictWarnings && overallStatus === 'warn') {
    throw new PortError(
      'PORT_STATUS_WARN',
      warnings.join('; '),
      { gateResult: result },
    );
  }
  return result;
}
