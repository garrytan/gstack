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
  revParseOptional,
  runGit,
} from './git';
import { classifyDiffEntry, computeStaticPlannedSlices } from './plan';
import { loadSavedPlan, type SavedPlan } from './status-plan';
import {
  PortError,
  type GitDiffEntry,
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

function resolveRemoteTrackingRef(
  repoRoot: string,
  baseRef: string,
): { remoteName: string; remoteFullRef: string; shortBranch: string; explicitRemote: boolean } {
  if (baseRef.startsWith('refs/remotes/')) {
    const rest = baseRef.slice('refs/remotes/'.length);
    const slash = rest.indexOf('/');
    return {
      remoteName: slash >= 0 ? rest.slice(0, slash) : 'origin',
      remoteFullRef: baseRef,
      shortBranch: slash >= 0 ? rest.slice(slash + 1) : rest,
      explicitRemote: true,
    };
  }
  if (baseRef.startsWith('refs/heads/')) {
    const shortBranch = baseRef.slice('refs/heads/'.length);
    return { remoteName: 'origin', remoteFullRef: `refs/remotes/origin/${shortBranch}`, shortBranch, explicitRemote: false };
  }
  if (baseRef.includes('/')) {
    const asRemote = `refs/remotes/${baseRef}`;
    if (baseRef.startsWith('origin/') || revParseOptional(repoRoot, asRemote)) {
      const slash = baseRef.indexOf('/');
      return {
        remoteName: baseRef.slice(0, slash),
        remoteFullRef: asRemote,
        shortBranch: baseRef.slice(slash + 1),
        explicitRemote: true,
      };
    }
  }
  return { remoteName: 'origin', remoteFullRef: `refs/remotes/origin/${baseRef}`, shortBranch: baseRef, explicitRemote: false };
}

function normalizeRemoteUrl(raw: string): string {
  let s = raw.trim();
  if (!s) return '';
  if (s.startsWith('file://')) s = s.slice('file://'.length);
  if (!/^[a-z]+:\/\//i.test(s) && !/^[^/\s]+:[^/\s]/.test(s)) {
    try {
      if (fs.existsSync(s)) s = fs.realpathSync(s);
    } catch {
      // Keep original string if path cannot be resolved.
    }
  }
  s = s.replace(/\\/g, '/');
  s = s.replace(/^[a-z]+:\/\//i, '');
  s = s.replace(/^[^/@]+@/, '');
  s = s.replace(/^([^/:]+):([^/])/, '$1/$2');
  s = s.replace(/\/+$/, '');
  if (s.endsWith('.git')) s = s.slice(0, -4);
  return s.replace(/\/+$/, '');
}

function fetchHeadMatchesRef(
  fetchHeadText: string,
  baseSha: string,
  shortBranch: string,
  remoteFullRef: string,
  expectedRemoteUrl: string | null,
): boolean {
  const wantOid = baseSha.trim().toLowerCase();
  const wantRemote = expectedRemoteUrl ? normalizeRemoteUrl(expectedRemoteUrl) : '';
  for (const rawLine of fetchHeadText.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const parts = rawLine.split('\t');
    const oid = (parts[0] ?? '').trim().toLowerCase();
    const desc = parts.slice(2).join('\t').trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) continue;
    if (wantOid && oid !== wantOid) continue;
    const refMatch =
      desc.includes(`branch '${shortBranch}'`) ||
      desc.includes(`'refs/heads/${shortBranch}'`) ||
      desc.includes(`refs/heads/${shortBranch}`) ||
      desc.includes(remoteFullRef);
    if (!refMatch) continue;
    if (wantRemote) {
      const ofIdx = desc.lastIndexOf(' of ');
      if (ofIdx < 0) continue;
      const fetchedRemote = normalizeRemoteUrl(desc.slice(ofIdx + 4));
      if (fetchedRemote !== wantRemote) continue;
    }
    return true;
  }
  return false;
}

function packedRefsHasRemoteRef(
  packedText: string,
  remoteFullRef: string,
  shortBranch: string,
  explicitRemote: boolean,
  baseSha: string,
): boolean {
  const suffix = `/${shortBranch}`;
  const wantOid = baseSha.trim().toLowerCase();
  for (const rawLine of packedText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('^')) continue;
    const sp = line.indexOf(' ');
    if (sp < 0) continue;
    const oid = line.slice(0, sp).trim().toLowerCase();
    const refName = line.slice(sp + 1).trim();
    if (wantOid && oid !== wantOid) continue;
    if (refName === remoteFullRef) return true;
    if (!explicitRemote && refName.startsWith('refs/remotes/') && refName.endsWith(suffix)) {
      const rest = refName.slice('refs/remotes/'.length);
      if (rest.indexOf('/') >= 0 && rest.slice(rest.indexOf('/') + 1) === shortBranch) return true;
    }
  }
  return false;
}

function measureRefFreshness(
  repoRoot: string,
  baseRef: string,
  baseSha: string,
  nowMs: number,
  staleHours: number,
): 'ok' | 'stale' | 'unknown' {
  const commonDir = getGitCommonDir(repoRoot);
  const { remoteName, remoteFullRef, shortBranch, explicitRemote } = resolveRemoteTrackingRef(repoRoot, baseRef);
  const remoteUrlRes = runGit(repoRoot, ['config', '--get', `remote.${remoteName}.url`], { timeout: 5_000 });
  const remoteUrl = remoteUrlRes.ok && remoteUrlRes.stdout.trim() ? remoteUrlRes.stdout.trim() : null;
  let newestMs: number | null = null;
  const recordMs = (ms: number) => {
    if (newestMs === null || ms > newestMs) newestMs = ms;
  };

  // 1. Match the measured ref against FETCH_HEAD (binding both object ID and remote).
  const fetchHeadPath = path.join(commonDir, 'FETCH_HEAD');
  try {
    const st = fs.statSync(fetchHeadPath);
    if (st.size > 0 && st.size <= 2 * 1024 * 1024) {
      const content = fs.readFileSync(fetchHeadPath, 'utf8');
      if (fetchHeadMatchesRef(content, baseSha, shortBranch, remoteFullRef, remoteUrl)) {
        recordMs(st.mtimeMs);
      }
    }
  } catch {
    // FETCH_HEAD missing.
  }

  // 2. Check loose remote-tracking ref file (.git/refs/remotes/...).
  let foundLoose = false;
  const loosePath = path.join(commonDir, ...remoteFullRef.split('/'));
  try {
    const st = fs.statSync(loosePath);
    if (st.size > 0) {
      foundLoose = true;
      const looseOid = revParseOptional(repoRoot, remoteFullRef);
      if (!baseSha || looseOid === baseSha) {
        recordMs(st.mtimeMs);
      }
    }
  } catch {
    // Loose ref missing.
  }

  // 3. Fall back to .git/packed-refs mtime when FETCH_HEAD/loose ref are absent (fresh full clone).
  if (!foundLoose) {
    const packedPath = path.join(commonDir, 'packed-refs');
    try {
      const st = fs.statSync(packedPath);
      if (st.size > 0 && st.size <= 16 * 1024 * 1024) {
        const packedText = fs.readFileSync(packedPath, 'utf8');
        if (packedRefsHasRemoteRef(packedText, remoteFullRef, shortBranch, explicitRemote, baseSha)) {
          recordMs(st.mtimeMs);
        }
      }
    } catch {
      // packed-refs missing.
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

export function resolveOpenSlices(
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
    if (!r.ok || /ignoring broken ref/i.test(r.stderr)) {
      return { count: null, source: 'unknown' };
    }
    const branches = r.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((b) => Boolean(b) && !excludedBranches.has(b));
    return { count: branches.length, source: 'local_branches' };
  }

  return { count: null, source: 'unknown' };
}

function computeSliceLandingProgress(
  repoRoot: string,
  loaded: LoadedPortConfig,
  mergeBase: string,
  trunkSha: string,
  diffEntries: readonly GitDiffEntry[],
  baseTree: ReadonlyMap<string, TreeEntry>,
  trunkTree: ReadonlyMap<string, TreeEntry>,
  saved?: SavedPlan,
): {
  ok: boolean;
  progress: StatusSliceProgress[];
  landedPartLinesByPath: Map<string, number>;
  planError?: string;
  warnings: string[];
} {
  const landedPartLinesByPath = new Map<string, number>();
  const outcome = saved
    ? { ok: true, slices: saved.slices, warnings: [] as string[], planError: undefined }
    : computeStaticPlannedSlices({ repoRoot, loaded, mergeBase, trunkSha, diffEntries, trunkTree });
  if (!outcome.ok) {
    return { ok: false, progress: [], landedPartLinesByPath, planError: outcome.planError, warnings: outcome.warnings };
  }

  const partTargetsByPath = new Map<string, Array<{ partIndex: number; oid?: string; mode: string }>>();
  for (const slice of outcome.slices) {
    for (const fp of slice.file_parts ?? []) {
      const list = partTargetsByPath.get(fp.path) ?? [];
      list.push({
        partIndex: fp.part_index,
        oid: fp.expected_blob_oid,
        mode: fp.expected_mode ?? trunkTree.get(fp.path)?.mode ?? '100644',
      });
      partTargetsByPath.set(fp.path, list);
    }
  }

  const countedParts = new Set<string>();
  const out: StatusSliceProgress[] = [];
  for (const slice of outcome.slices) {
    const wholePaths = [...new Set([...slice.files, ...slice.deleted_files])].sort();
    const parts = slice.file_parts ?? [];
    const checkedPaths = new Set<string>(wholePaths);
    const unlandedSet = new Set<string>();
    for (const p of wholePaths) {
      if (!treeEntriesEqual(baseTree.get(p), trunkTree.get(p))) {
        unlandedSet.add(p);
      }
    }
    for (const fp of parts) {
      checkedPaths.add(fp.path);
      const baseEnt = baseTree.get(fp.path);
      const trunkEnt = trunkTree.get(fp.path);
      if (treeEntriesEqual(baseEnt, trunkEnt)) continue;
      const targets = partTargetsByPath.get(fp.path) ?? [];
      const prefixLanded =
        baseEnt !== undefined &&
        targets.some(
          (t) => t.partIndex >= fp.part_index && Boolean(t.oid) && baseEnt.oid === t.oid && baseEnt.mode === t.mode,
        );
      if (!prefixLanded) {
        unlandedSet.add(fp.path);
      } else {
        const partKey = `${fp.path}\0${fp.part_index}`;
        if (!countedParts.has(partKey)) {
          countedParts.add(partKey);
          landedPartLinesByPath.set(fp.path, (landedPartLinesByPath.get(fp.path) ?? 0) + fp.lines);
        }
      }
    }
    const unlanded = [...unlandedSet].sort();
    const ready = saved !== undefined && slice.verification === 'verified' && out.length < saved.info.verified_slices;
    out.push({
      id: slice.id,
      paths_checked: checkedPaths.size,
      landed: unlanded.length === 0,
      unlanded_paths: unlanded,
      ...(saved ? { verification: ready ? 'verified' as const : 'unverified' as const, ready_to_cut: ready } : {}),
    });
  }
  return { ok: true, progress: out, landedPartLinesByPath, warnings: outcome.warnings };
}

export interface RunStatusOpts {
  repoRoot: string;
  loaded: LoadedPortConfig;
  nowIso?: string;
  openPrsFile?: string;
  openSourceMode?: 'auto' | 'local_branches' | 'none';
  strictWarnings?: boolean;
  planPath?: string;
}

function computeRemainingGap(
  repoRoot: string,
  loaded: LoadedPortConfig,
  diffEntries: readonly GitDiffEntry[],
  baseTree: ReadonlyMap<string, TreeEntry>,
  trunkTree: ReadonlyMap<string, TreeEntry>,
  landedPartLinesByPath: ReadonlyMap<string, number> = new Map(),
): { gap: StatusResult['gap']; distinctSourceLines: number } {
  const gap: StatusResult['gap'] = {
    port_paths: { files: 0, source_lines: 0, total_lines: 0 },
    port_named_globs: { files: 0, source_lines: 0, total_lines: 0 },
    shared_paths: { files: 0, source_lines: 0, total_lines: 0 },
  };
  let distinctSourceLines = 0;
  const seenSourcePaths = new Set<string>();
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
    const landedPartLines = landedPartLinesByPath.get(entry.path) ?? 0;
    const remSourceLines = Math.max(0, cls.lines - landedPartLines);
    const totalL = entry.binary ? 0 : lineMode === 'added' ? entry.added : entry.added + entry.deleted;
    const remTotalL = Math.max(0, totalL - landedPartLines);
    const isPort = matchesAnyGlob(entry.path, loaded.config.paths.port_paths);
    const isPortNamed = !isPort && matchesAnyGlob(entry.path, loaded.config.paths.port_named_globs);
    const isShared = matchesAnyGlob(entry.path, loaded.config.paths.shared_paths);
    if (isPort) {
      gap.port_paths.files++;
      gap.port_paths.total_lines += remTotalL;
      if (cls.countedSource) gap.port_paths.source_lines += remSourceLines;
    } else if (isPortNamed) {
      gap.port_named_globs.files++;
      gap.port_named_globs.total_lines += remTotalL;
      if (cls.countedSource) gap.port_named_globs.source_lines += remSourceLines;
    }
    if (isShared) {
      gap.shared_paths.files++;
      gap.shared_paths.total_lines += remTotalL;
      if (cls.countedSource) gap.shared_paths.source_lines += remSourceLines;
    }
    if ((isPort || isPortNamed || isShared) && cls.countedSource && !seenSourcePaths.has(entry.path)) {
      seenSourcePaths.add(entry.path);
      distinctSourceLines += remSourceLines;
    }
  }
  return { gap, distinctSourceLines };
}

export function runStatus(opts: RunStatusOpts): StatusResult {
  const { repoRoot, loaded } = opts;
  const trunkSha = loaded.trunkSha ?? revParse(repoRoot, loaded.trunkRef);
  const nowMs = opts.nowIso ? Date.parse(opts.nowIso) : Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new PortError('PORT_USAGE', `invalid --now timestamp: "${opts.nowIso}"`);
  }
  const nowIso = new Date(nowMs).toISOString();

  const mergeBases = listMergeBases(repoRoot, loaded.baseSha, trunkSha);
  if (mergeBases.length === 0) {
    throw new PortError(
      'PORT_SHALLOW_CLONE',
      `no common merge-base found between ${loaded.baseRef} (${loaded.baseSha.slice(0, 12)}) and ${loaded.trunkRef} (${trunkSha.slice(0, 12)}); fetch full history before running status`,
    );
  }
  const mergeBase = mergeBases[0]!;
  const baseTree = listTreeEntries(repoRoot, loaded.baseSha);
  const trunkTree = listTreeEntries(repoRoot, trunkSha);
  const diffEntries = diffNumstatAndRaw(repoRoot, mergeBase, trunkSha);
  const saved = opts.planPath ? loadSavedPlan(opts.planPath, { mergeBase, trunkSha, cap: loaded.limits.cap_source_lines }) : undefined;
  const slicePlan = computeSliceLandingProgress(repoRoot, loaded, mergeBase, trunkSha, diffEntries, baseTree, trunkTree, saved);
  const { gap, distinctSourceLines } = computeRemainingGap(repoRoot, loaded, diffEntries, baseTree, trunkTree, slicePlan.landedPartLinesByPath);
  const sliceProgress = slicePlan.progress;
  const slicesPlanned = slicePlan.ok ? sliceProgress.length : null;
  const slicesLanded = slicePlan.ok ? sliceProgress.filter((s) => s.landed).length : null;
  const totalGapSourceLines = distinctSourceLines;
  const estimatedByLines = totalGapSourceLines > 0
    ? Math.ceil(totalGapSourceLines / loaded.limits.cap_source_lines)
    : 0;
  const unlandedSlices = slicePlan.ok
    ? Math.max(estimatedByLines, (slicesPlanned ?? 0) - (slicesLanded ?? 0))
    : estimatedByLines;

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

  const refFreshness = measureRefFreshness(repoRoot, loaded.baseRef, loaded.baseSha, nowMs, loaded.limits.ref_stale_hours);
  const openInfo = resolveOpenSlices(repoRoot, loaded, {
    openPrsFile: opts.openPrsFile,
    openSourceMode: opts.openSourceMode,
  });
  const openCapCleared =
    openInfo.source !== 'unknown' &&
    openInfo.count !== null &&
    openInfo.count <= loaded.limits.max_open_slices;

  const warnings: string[] = [...slicePlan.warnings];
  const nextSlice = sliceProgress.find((s) => !s.landed) ?? null;
  if (saved && !saved.info.current) {
    warnings.push('the plan given with --plan was made at merge base ' + saved.info.merge_base.slice(0, 12) + ' and trunk ' + saved.info.trunk_sha.slice(0, 12) + ', which have moved; its slices may miss later changes, so make the plan again');
  }
  if (saved && nextSlice && nextSlice.ready_to_cut !== true) {
    warnings.push('the next slice to land (' + nextSlice.id + ') is unverified in the plan given with --plan (verified up to slice ' + saved.info.verified_slices + ' of ' + saved.info.total_slices + '); do not cut it until plan --verify passes it');
  }
  const planNote = !saved && loaded.config.commands?.deps_cmd
    ? 'commands.deps_cmd is configured, so a plan made with --allow-repo-commands can order and name slices differently from this static count; pass --plan <file written by plan --write> to report against that plan'
    : undefined;
  if (!slicePlan.ok && slicePlan.planError) {
    warnings.push(`slice planning failed (${slicePlan.planError}); run gstack-port plan to inspect blockers`);
  }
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
    plan_source: saved ? 'plan_file' : 'static',
    ...(saved ? { plan_file: saved.info } : {}),
    ...(planNote ? { plan_note: planNote } : {}),
    next_slice: nextSlice ? nextSlice.id : null,
    ...(slicePlan.planError ? { plan_error: slicePlan.planError } : {}),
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
