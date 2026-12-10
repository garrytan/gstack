import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveRangeScopedRevertApprovals } from './base-fetch';
import {
  assertFullHistory,
  isAncestor,
  listMergeBases,
  listTreeEntries,
  matchesAnyGlob,
  revParseOptional,
  runGit,
  runGitBuffer,
} from './git';
import { decodeGitPathBytes, splitBufferOnNul } from './hard-git';
import { findRustCrateRoots, readTextBlobsBounded } from './name-deps';
import { isCountedSourcePath } from './plan';
import { extractResolvedImportsFromFile } from './test-attach';
import { extractSourceStems, extractTestStem, scoreStemMatch } from './test-attach-stems';
import {
  PortError,
  type AcknowledgedGuardEntry,
  type BlobRevertFinding,
  type ContentGuardResult,
  type GitDiffEntry,
  type LoadedPortConfig,
  type ScopedLabelApproval,
  type TreeEntry,
  type UnexplainedDeleteFinding,
} from './types';

export const BUILTIN_GUARD_GLOBS = [
  '.github/workflows/**',
  '.gstack/**',
  'CODEOWNERS',
  '.github/CODEOWNERS',
] as const;

const NO_LAZY_ENV: Record<string, string> = { GIT_NO_LAZY_FETCH: '1' };
const WINDOW_FIRST_PARENTS = 500;
const MAX_FLOOR_FIRST_PARENTS = 5000;
const MIN_REASON_NON_WS = 10;

export function isRegularFileMode(mode: string): boolean {
  return mode === '100644' || mode === '100755';
}

function isZeroOid(oid: string): boolean {
  return !oid || /^0+$/.test(oid);
}

export function readBlobStrict(repoRoot: string, oid: string): Buffer {
  const r = runGitBuffer(repoRoot, ['cat-file', 'blob', oid], { timeout: 30_000, env: NO_LAZY_ENV });
  if (!r.ok || !r.stdoutBuf) {
    throw new PortError(
      'PORT_SHALLOW_CLONE',
      `blob ${oid.slice(0, 12)} is unavailable locally under GIT_NO_LAZY_FETCH=1: ${r.stderr.trim()}`,
    );
  }
  return r.stdoutBuf;
}

export function runMergeFile3Way(
  repoRoot: string,
  ours: Buffer,
  base: Buffer,
  theirs: Buffer,
): { clean: boolean; output: Buffer } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-port-mf-'));
  try {
    const pOurs = path.join(tmpDir, 'ours');
    const pBase = path.join(tmpDir, 'base');
    const pTheirs = path.join(tmpDir, 'theirs');
    fs.writeFileSync(pOurs, ours);
    fs.writeFileSync(pBase, base);
    fs.writeFileSync(pTheirs, theirs);
    const r = runGitBuffer(repoRoot, ['merge-file', '-p', pOurs, pBase, pTheirs], {
      timeout: 30_000,
      env: NO_LAZY_ENV,
    });
    return { clean: r.status === 0, output: r.stdoutBuf ?? Buffer.alloc(0) };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function parseCommitTrailers(
  repoRoot: string,
  mergeBase: string,
  headSha: string,
  trailerName: 'Port-Delete-Reason' | 'Port-Revert-Reason',
): Map<string, string> {
  const out = new Map<string, string>();
  const r = runGit(
    repoRoot,
    ['log', `--format=%(trailers:key=${trailerName},valueonly=true)`, `${mergeBase}..${headSha}`],
    { timeout: 15_000, env: NO_LAZY_ENV },
  );
  if (!r.ok) {
    throw new PortError(
      'PORT_SHALLOW_CLONE',
      `failed to read ${trailerName} trailers in ${mergeBase.slice(0, 12)}..${headSha.slice(0, 12)}: ${r.stderr.trim() || 'exit ' + String(r.status)}`,
    );
  }
  for (const rawLine of r.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const sep = line.indexOf(' -- ');
    if (sep <= 0) continue;
    const targetPath = line.slice(0, sep).trim();
    const reason = line.slice(sep + 4).trim();
    if (!targetPath || reason.replace(/\s+/g, '').length < MIN_REASON_NON_WS) continue;
    if (!out.has(targetPath)) out.set(targetPath, reason);
  }
  return out;
}

interface MergeSourceInfo {
  ref: string;
  sha: string;
  mergeBase: string;
}

interface HistoryFloors {
  historyFloor: string;
  windowFloor: string;
  divergeFloor: string | null;
  trunkMb: string | null;
  mergeSources: MergeSourceInfo[];
}

function firstParentWindow(repoRoot: string, baseSha: string, maxSteps: number): string[] {
  const r = runGit(repoRoot, ['rev-list', '--first-parent', `--max-count=${maxSteps + 1}`, baseSha], {
    timeout: 30_000,
    env: NO_LAZY_ENV,
  });
  if (!r.ok) {
    throw new PortError('PORT_SHALLOW_CLONE', `failed to walk base history from ${baseSha.slice(0, 12)}: ${r.stderr.trim() || 'exit ' + String(r.status)}`);
  }
  const commits = r.stdout.trim().split('\n').filter(Boolean);
  if (commits.length === 0) {
    throw new PortError('PORT_SHALLOW_CLONE', `empty first-parent history from ${baseSha.slice(0, 12)}`);
  }
  return commits;
}

function collectDivergedMergeSources(
  repoRoot: string,
  baseSha: string,
  mergeBase: string,
  headSha: string,
): MergeSourceInfo[] {
  const r = runGit(repoRoot, ['rev-list', '--merges', '--parents', `${mergeBase}..${headSha}`], {
    timeout: 15_000,
    env: NO_LAZY_ENV,
  });
  if (!r.ok) {
    throw new PortError('PORT_SHALLOW_CLONE', `failed to scan merge parents in ${mergeBase.slice(0, 12)}..${headSha.slice(0, 12)}: ${r.stderr.trim() || 'exit ' + String(r.status)}`);
  }
  if (!r.stdout.trim()) return [];
  const seen = new Set<string>();
  const out: MergeSourceInfo[] = [];
  for (const line of r.stdout.trim().split('\n')) {
    const parents = line.trim().split(/\s+/).slice(1);
    for (const p of parents) {
      if (!p || seen.has(p)) continue;
      seen.add(p);
      if (isAncestor(repoRoot, p, baseSha) || isAncestor(repoRoot, baseSha, p)) continue;
      const mbs = listMergeBases(repoRoot, baseSha, p);
      if (mbs.length > 0) out.push({ ref: p.slice(0, 12), sha: p, mergeBase: mbs[0]! });
    }
  }
  return out;
}

function computeHistoryFloors(
  repoRoot: string,
  baseSha: string,
  headSha: string,
  mergeBase: string,
  trunkSha: string | null,
  planMergeBase?: string,
): HistoryFloors {
  const winCommits = firstParentWindow(repoRoot, baseSha, WINDOW_FIRST_PARENTS);
  const windowFloor = winCommits[winCommits.length - 1]!;
  const trunkMb = trunkSha ? (listMergeBases(repoRoot, baseSha, trunkSha)[0] ?? null) : null;
  const mergeSources = collectDivergedMergeSources(repoRoot, baseSha, mergeBase, headSha);

  const divergeCandidates: string[] = [];
  if (planMergeBase && planMergeBase !== baseSha && isAncestor(repoRoot, planMergeBase, baseSha)) {
    divergeCandidates.push(planMergeBase);
  }
  if (!planMergeBase) {
    if (mergeBase !== baseSha && isAncestor(repoRoot, mergeBase, baseSha)) {
      divergeCandidates.push(mergeBase);
    }
    if (trunkMb && trunkMb !== baseSha && isAncestor(repoRoot, trunkMb, baseSha)) {
      divergeCandidates.push(trunkMb);
    }
    for (const ms of mergeSources) {
      if (ms.mergeBase !== baseSha && isAncestor(repoRoot, ms.mergeBase, baseSha)) {
        divergeCandidates.push(ms.mergeBase);
      }
    }
  }

  let oldestDiverge: string | null = null;
  for (const cand of divergeCandidates) {
    if (!oldestDiverge || isAncestor(repoRoot, cand, oldestDiverge)) oldestDiverge = cand;
  }

  let capFloor: string | null = null;
  const clampToCap = (sha: string): string => {
    if (isAncestor(repoRoot, windowFloor, sha)) return sha;
    if (!capFloor) {
      const capCommits = firstParentWindow(repoRoot, baseSha, MAX_FLOOR_FIRST_PARENTS);
      capFloor = capCommits[capCommits.length - 1]!;
    }
    return isAncestor(repoRoot, capFloor, sha) ? sha : capFloor;
  };

  const divergeFloor = oldestDiverge ? clampToCap(oldestDiverge) : null;
  const historyFloor =
    divergeFloor && !isAncestor(repoRoot, windowFloor, divergeFloor) ? divergeFloor : windowFloor;

  return { historyFloor, windowFloor, divergeFloor, trunkMb, mergeSources };
}

interface BaseHistoryIndex {
  blobsByPath: Map<string, Set<string>>;
  supersedingCommitByPathBlob: Map<string, Map<string, string>>;
  latestCommitByPath: Map<string, string>;
  modifiedAfterDiverge: Map<string, string>;
  addedAfterDiverge: Map<string, string>;
}

function scanBaseHistory(
  repoRoot: string,
  floors: HistoryFloors,
  baseSha: string,
  watchedPaths: ReadonlySet<string>,
): BaseHistoryIndex {
  const idx: BaseHistoryIndex = {
    blobsByPath: new Map(),
    supersedingCommitByPathBlob: new Map(),
    latestCommitByPath: new Map(),
    modifiedAfterDiverge: new Map(),
    addedAfterDiverge: new Map(),
  };
  if (watchedPaths.size === 0 || floors.historyFloor === baseSha) return idx;

  const listRangeSet = (fromSha: string): Set<string> => {
    if (fromSha === baseSha) return new Set();
    const r = runGit(repoRoot, ['rev-list', '--first-parent', `${fromSha}..${baseSha}`], {
      timeout: 30_000,
      env: NO_LAZY_ENV,
    });
    if (!r.ok) {
      throw new PortError('PORT_SHALLOW_CLONE', `failed to list base commits ${fromSha.slice(0, 12)}..${baseSha.slice(0, 12)}: ${r.stderr.trim() || 'exit ' + String(r.status)}`);
    }
    return new Set(r.stdout.trim().split('\n').filter(Boolean));
  };
  const divergeCommits = floors.divergeFloor ? listRangeSet(floors.divergeFloor) : null;

  const allPaths = [...watchedPaths];
  const CHUNK_SIZE = 200;
  for (let start = 0; start < allPaths.length; start += CHUNK_SIZE) {
    const chunk = allPaths.slice(start, start + CHUNK_SIZE);
    const logRes = runGitBuffer(
      repoRoot,
      [
        '--literal-pathspecs',
        'log',
        '--first-parent',
        '--diff-merges=first-parent',
        '--raw',
        '--no-abbrev',
        '-z',
        '--no-renames',
        '--format=COMMIT:%H',
        `${floors.historyFloor}..${baseSha}`,
        '--',
        ...chunk,
      ],
      { timeout: 60_000, env: NO_LAZY_ENV },
    );
    if (!logRes.ok || !logRes.stdoutBuf) {
      throw new PortError('PORT_SHALLOW_CLONE', `failed to scan base history ${floors.historyFloor.slice(0, 12)}..${baseSha.slice(0, 12)}: ${logRes.stderr.trim()}`);
    }
    parseBaseHistoryTokens(logRes.stdoutBuf, watchedPaths, divergeCommits, idx);
  }
  return idx;
}

function parseBaseHistoryTokens(
  buf: Buffer,
  watchedPaths: ReadonlySet<string>,
  divergeCommits: ReadonlySet<string> | null,
  idx: BaseHistoryIndex,
): void {
  const tokens = splitBufferOnNul(buf);
  let curCommit = '';
  let i = 0;
  while (i < tokens.length) {
    const rawTok = tokens[i]!;
    if (rawTok.length === 0) {
      i += 1;
      continue;
    }
    const trimmed = rawTok[0] === 0x0a ? rawTok.subarray(1) : rawTok;
    if (trimmed.length === 0) {
      i += 1;
      continue;
    }
    if (trimmed[0] === 0x3a) {
      const parts = trimmed.subarray(1).toString('utf8').split(/\s+/);
      const oldMode = parts[0] ?? '000000';
      const newMode = parts[1] ?? '000000';
      const oldOid = parts[2] ?? '';
      const newOid = parts[3] ?? '';
      const status = parts[4] ?? 'M';
      const filePath = tokens[i + 1] ? decodeGitPathBytes(tokens[i + 1]!) : '';
      i += 2;
      if (!filePath || !watchedPaths.has(filePath) || !curCommit) continue;

      if (!idx.latestCommitByPath.has(filePath)) idx.latestCommitByPath.set(filePath, curCommit);
      const blobSet = idx.blobsByPath.get(filePath) ?? new Set<string>();
      if (!isZeroOid(oldOid) && isRegularFileMode(oldMode)) {
        blobSet.add(oldOid);
        if (oldOid !== newOid) {
          const supMap = idx.supersedingCommitByPathBlob.get(filePath) ?? new Map<string, string>();
          if (!supMap.has(oldOid)) supMap.set(oldOid, curCommit);
          idx.supersedingCommitByPathBlob.set(filePath, supMap);
        }
      }
      if (!isZeroOid(newOid) && isRegularFileMode(newMode)) blobSet.add(newOid);
      if (blobSet.size > 0) idx.blobsByPath.set(filePath, blobSet);

      const inDiv = divergeCommits !== null && divergeCommits.has(curCommit);
      if (inDiv && (status === 'M' || status === 'T') && !idx.modifiedAfterDiverge.has(filePath)) {
        idx.modifiedAfterDiverge.set(filePath, curCommit);
      } else if (inDiv && status === 'A' && !idx.addedAfterDiverge.has(filePath)) {
        idx.addedAfterDiverge.set(filePath, curCommit);
      }
      continue;
    }
    const str = trimmed.toString('utf8').trim();
    if (str.startsWith('COMMIT:')) curCommit = str.slice('COMMIT:'.length).trim();
    i += 1;
  }
}

function isCleanReplayCoincidence(opts: {
  repoRoot: string;
  filePath: string;
  baseOid: string;
  headOid: string;
  trunkTree: ReadonlyMap<string, TreeEntry> | null;
  trunkMbTree: ReadonlyMap<string, TreeEntry> | null;
}): boolean {
  const { repoRoot, filePath, baseOid, headOid, trunkTree, trunkMbTree } = opts;
  if (!trunkTree || !trunkMbTree) return false;
  const sEntry = trunkTree.get(filePath);
  const msEntry = trunkMbTree.get(filePath);
  if (!sEntry || !msEntry || !isRegularFileMode(sEntry.mode) || !isRegularFileMode(msEntry.mode)) return false;
  if (sEntry.oid === msEntry.oid || baseOid === msEntry.oid) return false;
  const merged = runMergeFile3Way(
    repoRoot,
    readBlobStrict(repoRoot, baseOid),
    readBlobStrict(repoRoot, msEntry.oid),
    readBlobStrict(repoRoot, sEntry.oid),
  );
  return merged.clean && merged.output.equals(readBlobStrict(repoRoot, headOid));
}

function checkBlobReverts(opts: {
  repoRoot: string;
  loaded: LoadedPortConfig;
  baseSha: string;
  diffEntries: readonly GitDiffEntry[];
  liveBaseTree: ReadonlyMap<string, TreeEntry>;
  headTree: ReadonlyMap<string, TreeEntry>;
  floors: HistoryFloors;
  history: BaseHistoryIndex;
  trunkSha: string | null;
  trunkTree: ReadonlyMap<string, TreeEntry> | null;
}): BlobRevertFinding[] {
  const { repoRoot, loaded, baseSha, diffEntries, liveBaseTree, headTree, floors, history, trunkSha, trunkTree } = opts;
  const findings: BlobRevertFinding[] = [];
  const flaggedPaths = new Set<string>();
  const floorTree =
    floors.historyFloor !== baseSha && diffEntries.some((d) => d.status !== 'D')
      ? listTreeEntries(repoRoot, floors.historyFloor)
      : null;
  const trunkMbTree = trunkSha && floors.trunkMb ? listTreeEntries(repoRoot, floors.trunkMb) : null;

  const lookupPathsFor = (entry: GitDiffEntry): string[] => {
    if (entry.status.startsWith('R') && entry.oldPath && entry.oldPath !== entry.path) {
      return [entry.oldPath, entry.path];
    }
    return [entry.path];
  };

  // Check 1: superseded base-history blobs (with clean 3-way replay exemption; handles R* via oldPath)
  for (const entry of diffEntries) {
    if (entry.status === 'D') continue;
    const headEntry = headTree.get(entry.path);
    if (!headEntry || !isRegularFileMode(headEntry.mode)) continue;
    for (const basePath of lookupPathsFor(entry)) {
      if (flaggedPaths.has(entry.path)) break;
      const baseEntry = liveBaseTree.get(basePath);
      if (!baseEntry || !isRegularFileMode(baseEntry.mode) || headEntry.oid === baseEntry.oid) continue;
      const histBlobs = new Set(history.blobsByPath.get(basePath) ?? []);
      const floorEntry = floorTree?.get(basePath);
      if (floorEntry && isRegularFileMode(floorEntry.mode)) histBlobs.add(floorEntry.oid);
      histBlobs.delete(baseEntry.oid);
      if (!histBlobs.has(headEntry.oid)) continue;

      if (
        isCleanReplayCoincidence({
          repoRoot,
          filePath: basePath,
          baseOid: baseEntry.oid,
          headOid: headEntry.oid,
          trunkTree,
          trunkMbTree,
        })
      ) {
        continue;
      }
      const supCommit =
        history.supersedingCommitByPathBlob.get(basePath)?.get(headEntry.oid) ??
        history.latestCommitByPath.get(basePath);
      const viaNote = basePath !== entry.path ? ` via rename from ${basePath}` : '';
      flaggedPaths.add(entry.path);
      findings.push({
        path: entry.path,
        kind: 'superseded_base_blob',
        reverted_to_oid: headEntry.oid,
        base_oid: baseEntry.oid,
        ...(supCommit ? { superseding_commit: supCommit } : {}),
        detail: `reverts to superseded base blob ${headEntry.oid.slice(0, 12)}${viaNote} (current base ${baseEntry.oid.slice(0, 12)}${supCommit ? `, superseded by ${supCommit.slice(0, 12)}` : ''})`,
      });
    }
  }

  // Check 2: unsynced-trunk / evil-merge overwrite (3-way subset verified; handles R* via oldPath)
  const sources: MergeSourceInfo[] = [];
  const seenSrc = new Set<string>();
  if (trunkSha && floors.trunkMb && !isAncestor(repoRoot, baseSha, trunkSha)) {
    seenSrc.add(trunkSha);
    sources.push({ ref: loaded.trunkRef, sha: trunkSha, mergeBase: floors.trunkMb });
  }
  for (const ms of floors.mergeSources) {
    if (!seenSrc.has(ms.sha)) {
      seenSrc.add(ms.sha);
      sources.push(ms);
    }
  }
  const modEntries = diffEntries.filter(
    (d) => d.status !== 'D' && !flaggedPaths.has(d.path) && headTree.has(d.path) && lookupPathsFor(d).some((p) => liveBaseTree.has(p)),
  );
  if (modEntries.length > 0 && sources.length > 0) {
    for (const src of sources) {
      const sTree = src.sha === trunkSha && trunkTree ? trunkTree : listTreeEntries(repoRoot, src.sha);
      const msTree = src.mergeBase === floors.trunkMb && trunkMbTree ? trunkMbTree : listTreeEntries(repoRoot, src.mergeBase);
      for (const entry of modEntries) {
        if (flaggedPaths.has(entry.path)) continue;
        const headEntry = headTree.get(entry.path)!;
        if (!isRegularFileMode(headEntry.mode)) continue;
        for (const basePath of lookupPathsFor(entry)) {
          if (flaggedPaths.has(entry.path)) break;
          const baseEntry = liveBaseTree.get(basePath);
          const sEntry = sTree.get(basePath);
          const msEntry = msTree.get(basePath);
          if (!baseEntry || !sEntry || !isRegularFileMode(baseEntry.mode) || !isRegularFileMode(sEntry.mode)) continue;
          if (baseEntry.oid === (msEntry?.oid ?? '')) continue;
          if (sEntry.oid === baseEntry.oid || headEntry.oid !== sEntry.oid) continue;

          const sBuf = readBlobStrict(repoRoot, sEntry.oid);
          const msBuf = msEntry && isRegularFileMode(msEntry.mode) ? readBlobStrict(repoRoot, msEntry.oid) : Buffer.alloc(0);
          const baseBuf = readBlobStrict(repoRoot, baseEntry.oid);
          const merged = runMergeFile3Way(repoRoot, sBuf, msBuf, baseBuf);
          if (merged.clean && merged.output.equals(sBuf)) continue;

          const viaNote = basePath !== entry.path ? ` via rename from ${basePath}` : '';
          flaggedPaths.add(entry.path);
          findings.push({
            path: entry.path,
            kind: 'unsynced_trunk_overwrite',
            reverted_to_oid: headEntry.oid,
            base_oid: baseEntry.oid,
            source_ref: src.ref,
            detail: `overwrites concurrent base edits${viaNote} with whole blob from ${src.ref} (${sEntry.oid.slice(0, 12)}, base ${baseEntry.oid.slice(0, 12)})`,
          });
        }
      }
    }
  }

  // Check 3: base-changed file deleted by candidate (only changes after genuine divergence floor; Priority 1 over Guard 2)
  for (const entry of diffEntries) {
    if (entry.status !== 'D') continue;
    const commit = history.addedAfterDiverge.get(entry.path) ?? history.modifiedAfterDiverge.get(entry.path);
    if (!commit) continue;
    const baseEntry = liveBaseTree.get(entry.path);
    findings.push({
      path: entry.path,
      kind: 'base_changed_file_deleted',
      ...(baseEntry ? { base_oid: baseEntry.oid } : {}),
      superseding_commit: commit,
      detail: `deletes file changed on base in ${commit.slice(0, 12)}`,
    });
  }

  return findings;
}

function checkTestAndGuardDeletions(opts: {
  repoRoot: string;
  loaded: LoadedPortConfig;
  diffEntries: readonly GitDiffEntry[];
  mergeBaseTree: ReadonlyMap<string, TreeEntry>;
  headTree: ReadonlyMap<string, TreeEntry>;
  deletedSourceSet: ReadonlySet<string>;
  handledByGuard1: ReadonlySet<string>;
  deleteReasons: ReadonlyMap<string, string>;
  planDeletedFiles?: readonly string[];
}): { unexplained: UnexplainedDeleteFinding[]; acknowledged: AcknowledgedGuardEntry[] } {
  const { repoRoot, loaded, diffEntries, mergeBaseTree, headTree, deletedSourceSet, handledByGuard1, deleteReasons, planDeletedFiles } = opts;
  const unexplained: UnexplainedDeleteFinding[] = [];
  const acknowledged: AcknowledgedGuardEntry[] = [];

  if (planDeletedFiles !== undefined) {
    const allowed = new Set(planDeletedFiles);
    for (const entry of diffEntries) {
      if (entry.status === 'D' && !allowed.has(entry.path)) {
        unexplained.push({
          path: entry.path,
          kind: 'unlisted_plan_deletion',
          status: entry.status,
          detail: 'file deleted outside planned slice.deleted_files',
        });
      } else if (entry.status.startsWith('R') && entry.oldPath && !allowed.has(entry.oldPath)) {
        unexplained.push({
          path: entry.oldPath,
          new_path: entry.path,
          kind: 'unlisted_plan_deletion',
          status: entry.status,
          detail: `file renamed from ${entry.oldPath} outside planned slice.deleted_files`,
        });
      }
    }
  }

  const testGlobs = [...(loaded.config.paths.test_globs ?? []), ...(loaded.config.ci_parity?.globs ?? [])];
  const declaredParitySet = new Set(loaded.memberMap.flatMap((m) => m.parity_files ?? []));
  const guardGlobs = [
    ...(loaded.config.paths.strict_globs ?? []),
    ...(loaded.config.paths.guard_globs ?? []),
    ...(loaded.config.ci_parity?.workflow_globs ?? []),
    ...BUILTIN_GUARD_GLOBS,
  ];
  const isTest = (p: string): boolean => matchesAnyGlob(p, testGlobs) || declaredParitySet.has(p);
  const isGuard = (p: string): boolean => matchesAnyGlob(p, guardGlobs);

  const deletedTestCandidates = diffEntries
    .filter((e) => e.status === 'D' && !handledByGuard1.has(e.path) && !isGuard(e.path) && isTest(e.path))
    .map((e) => e.path);

  const coRetiredTests = new Set<string>();
  if (deletedTestCandidates.length > 0 && deletedSourceSet.size > 0) {
    const basePaths = new Set(mergeBaseTree.keys());
    const crateRoots = findRustCrateRoots(basePaths);
    const deletedSources = [...deletedSourceSet];
    const remainingSources = [...headTree.keys()].filter((p) => isCountedSourcePath(p, loaded.config.paths));
    const remainingSourceSet = new Set(remainingSources);
    const oids: string[] = [];
    for (const f of deletedTestCandidates) {
      const entry = mergeBaseTree.get(f);
      if (entry && entry.type === 'blob') oids.push(entry.oid);
    }
    const blobs = readTextBlobsBounded(repoRoot, oids);
    const activeDeclaredParity = new Set<string>();
    for (const m of loaded.memberMap) {
      if ((m.parity_files?.length ?? 0) === 0) continue;
      if ([...headTree.keys()].some((p) => matchesAnyGlob(p, m.paths))) {
        for (const pf of m.parity_files!) activeDeclaredParity.add(pf);
      }
    }
    for (const f of deletedTestCandidates) {
      if (activeDeclaredParity.has(f)) continue;
      const entry = mergeBaseTree.get(f);
      const body = entry ? blobs.get(entry.oid) : undefined;
      if (body === undefined) continue;
      const imported = extractResolvedImportsFromFile(f, body, basePaths, crateRoots);
      const stem = extractTestStem(f);
      const coversDeleted =
        imported.some((imp) => deletedSourceSet.has(imp)) ||
        Boolean(stem && deletedSources.some((sf) => extractSourceStems(sf).some((s) => scoreStemMatch(stem, s) >= 45)));
      if (!coversDeleted) continue;
      const coversRemaining =
        imported.some((imp) => remainingSourceSet.has(imp)) ||
        Boolean(stem && remainingSources.some((sf) => extractSourceStems(sf).some((s) => scoreStemMatch(stem, s) >= 45)));
      if (!coversRemaining) coRetiredTests.add(f);
    }
  }

  for (const entry of diffEntries) {
    let finding: UnexplainedDeleteFinding | null = null;
    if (entry.status === 'D') {
      if (handledByGuard1.has(entry.path)) continue;
      if (isGuard(entry.path)) {
        finding = { path: entry.path, kind: 'guard_deleted', status: 'D', detail: 'guard file deleted without Port-Delete-Reason trailer' };
      } else if (isTest(entry.path) && !coRetiredTests.has(entry.path)) {
        finding = { path: entry.path, kind: 'test_deleted', status: 'D', detail: 'test file deleted without Port-Delete-Reason trailer' };
      }
    } else if (entry.status.startsWith('R') && entry.oldPath) {
      if (isGuard(entry.oldPath) && !isGuard(entry.path)) {
        finding = {
          path: entry.oldPath,
          new_path: entry.path,
          kind: 'renamed_out',
          status: entry.status,
          detail: `guard file renamed out of protected globs (${entry.oldPath} -> ${entry.path})`,
        };
      } else if (isTest(entry.oldPath) && !isTest(entry.path)) {
        finding = {
          path: entry.oldPath,
          new_path: entry.path,
          kind: 'renamed_out',
          status: entry.status,
          detail: `test file renamed out of test/parity globs (${entry.oldPath} -> ${entry.path})`,
        };
      }
    } else if (
      entry.status === 'T' ||
      (entry.oldMode !== '000000' && entry.oldMode !== '120000' && entry.newMode === '120000')
    ) {
      if (isGuard(entry.path) || isTest(entry.path)) {
        finding = {
          path: entry.path,
          kind: 'type_changed',
          status: entry.status,
          detail: `protected file type changed (${entry.oldMode} -> ${entry.newMode})`,
        };
      }
    }
    if (!finding) continue;
    const reason = deleteReasons.get(finding.path);
    if (reason) {
      acknowledged.push({
        path: finding.path,
        reason,
        kind: 'delete',
        accepted_by: 'trailer:Port-Delete-Reason',
      });
    } else {
      unexplained.push(finding);
    }
  }

  return { unexplained, acknowledged };
}

export interface RunContentGuardsOpts {
  repoRoot: string;
  loaded: LoadedPortConfig;
  baseSha: string;
  headSha: string;
  mergeBase: string;
  diffEntries: readonly GitDiffEntry[];
  mergeBaseTree: ReadonlyMap<string, TreeEntry>;
  headTree: ReadonlyMap<string, TreeEntry>;
  deletedSourceSet: ReadonlySet<string>;
  trunkShaOverride?: string | null;
  planMergeBase?: string;
  planDeletedFiles?: readonly string[];
  labels?: readonly string[];
  approvedLabels?: readonly ScopedLabelApproval[];
  ci: boolean;
}

export function runContentGuards(opts: RunContentGuardsOpts): ContentGuardResult {
  const { repoRoot, loaded, baseSha, headSha, mergeBase, diffEntries, mergeBaseTree, headTree, deletedSourceSet } = opts;
  assertFullHistory(repoRoot, 'check-slice');

  if (diffEntries.length === 0) {
    return {
      history_floor: baseSha,
      blob_reverts: [],
      unexplained_deletions: [],
      acknowledged_deletions: [],
      acknowledged_reverts: [],
    };
  }

  const rawTrunk = opts.trunkShaOverride !== undefined ? opts.trunkShaOverride : loaded.trunkSha;
  const trunkSha = rawTrunk ? revParseOptional(repoRoot, rawTrunk) : null;
  const floors = computeHistoryFloors(repoRoot, baseSha, headSha, mergeBase, trunkSha, opts.planMergeBase);
  const liveBaseTree = mergeBase === baseSha ? mergeBaseTree : listTreeEntries(repoRoot, baseSha);
  const trunkTree = trunkSha ? listTreeEntries(repoRoot, trunkSha) : null;

  const watchedPaths = new Set<string>();
  for (const e of diffEntries) {
    watchedPaths.add(e.path);
    if (e.oldPath) watchedPaths.add(e.oldPath);
  }
  const history = scanBaseHistory(repoRoot, floors, baseSha, watchedPaths);
  const rawReverts = checkBlobReverts({
    repoRoot,
    loaded,
    baseSha,
    diffEntries,
    liveBaseTree,
    headTree,
    floors,
    history,
    trunkSha,
    trunkTree,
  });

  const deleteReasons = parseCommitTrailers(repoRoot, mergeBase, headSha, 'Port-Delete-Reason');
  const revertReasons = parseCommitTrailers(repoRoot, mergeBase, headSha, 'Port-Revert-Reason');
  const acceptRevertLabel = loaded.config.guards?.accept_revert_label ?? null;
  const directLabelOk = Boolean(acceptRevertLabel && (opts.labels ?? []).includes(acceptRevertLabel));
  const revertPaths = new Set(rawReverts.map((r) => r.path));
  const rangeApproved =
    opts.ci && acceptRevertLabel && !directLabelOk && (opts.approvedLabels?.length ?? 0) > 0
      ? resolveRangeScopedRevertApprovals({
          repoRoot,
          baseSha,
          headSha,
          acceptLabel: acceptRevertLabel,
          approvedLabels: opts.approvedLabels!,
          headTree,
          targetPaths: revertPaths,
        })
      : new Set<string>();

  const blob_reverts: BlobRevertFinding[] = [];
  const acknowledged_reverts: AcknowledgedGuardEntry[] = [];
  const handledByGuard1 = new Set<string>();
  for (const f of rawReverts) {
    handledByGuard1.add(f.path);
    const reason = revertReasons.get(f.path);
    if (!opts.ci && reason) {
      acknowledged_reverts.push({ path: f.path, reason, kind: 'revert', accepted_by: 'trailer:Port-Revert-Reason' });
    } else if (opts.ci && reason && acceptRevertLabel && (directLabelOk || rangeApproved.has(f.path))) {
      acknowledged_reverts.push({
        path: f.path,
        reason,
        kind: 'revert',
        accepted_by: `trailer:Port-Revert-Reason+label:${acceptRevertLabel}`,
      });
    } else {
      const ciHint = opts.ci && reason
        ? acceptRevertLabel
          ? ` (CI also requires maintainer label "${acceptRevertLabel}")`
          : ' (CI revert approvals are disabled; set guards.accept_revert_label in base .gstack/port.json)'
        : '';
      blob_reverts.push(ciHint ? { ...f, detail: f.detail + ciHint } : f);
    }
  }

  const { unexplained, acknowledged } = checkTestAndGuardDeletions({
    repoRoot,
    loaded,
    diffEntries,
    mergeBaseTree,
    headTree,
    deletedSourceSet,
    handledByGuard1,
    deleteReasons,
    planDeletedFiles: opts.planDeletedFiles,
  });

  return {
    history_floor: floors.historyFloor,
    blob_reverts,
    unexplained_deletions: unexplained,
    acknowledged_deletions: acknowledged,
    acknowledged_reverts,
  };
}
