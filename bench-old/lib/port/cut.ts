import * as path from 'node:path';
import { countBehindBase } from './base-fetch';
import { runCheckSlice } from './check-slice';
import { isRegularFileMode, parseCommitTrailers, readBlobStrict, runMergeFile3Way } from './content-guard';
import { registerCleanupHook } from './exec';
import {
  assertFullHistory,
  createPrivateWorktree,
  encodeGitPathspecsZ,
  findBranchWorktrees,
  getCommitterIdentity,
  listMergeBases,
  listTreeEntries,
  requireGitVersion,
  revParse,
  revParseOptional,
  revParseTree,
  runGit,
  runGitBuffer,
} from './git';
import { decodeGitPathBytes, splitBufferOnNul } from './hard-git';
import { computeVerifyConfigSha } from './plan';
import { getPortStateDir } from './report';
import { loadSavedPlan } from './status-plan';
import {
  PortError,
  type CheckSliceResult,
  type CutResult,
  type LineCountMode,
  type LoadedPortConfig,
  type SliceSpec,
  type TreeEntry,
} from './types';
import { gitIn } from './verify-slices';

export interface RunCutOpts {
  repoRoot: string;
  loaded: LoadedPortConfig;
  planPath?: string;
  sliceId?: string;
  branch?: string;
  onto?: string;
  capOverride?: number;
  lineCountModeOverride?: LineCountMode;
  dryRun?: boolean;
  allowUnverified?: boolean;
  force?: boolean;
}

function inBatches(items: readonly string[], run: (batch: string[]) => void): void {
  for (let i = 0; i < items.length; i += 200) run(items.slice(i, i + 200));
}

function applySliceInWorktree(wt: string, trunkSha: string, prevTree: string, spec: SliceSpec): string {
  gitIn(wt, ['read-tree', '--reset', '-u', prevTree]);
  inBatches(spec.deleted_files, (batch) =>
    gitIn(
      wt,
      ['--literal-pathspecs', 'rm', '-q', '-f', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'],
      encodeGitPathspecsZ(batch),
    ),
  );
  inBatches(spec.files, (batch) =>
    gitIn(
      wt,
      ['--literal-pathspecs', 'checkout', trunkSha, '--pathspec-from-file=-', '--pathspec-file-nul'],
      encodeGitPathspecsZ(batch),
    ),
  );
  const parts = [...(spec.file_parts ?? [])].sort((a, b) => a.path.localeCompare(b.path) || a.part_index - b.part_index);
  for (const part of parts) {
    const res = runGit(
      wt,
      ['-c', `core.hooksPath=${path.join(path.dirname(wt), 'no-hooks')}`, 'apply', '--index', '--whitespace=nowarn', '-'],
      { timeout: 60_000, input: part.patch },
    );
    if (!res.ok) {
      throw new PortError(
        'PORT_ADAPTER_FAILED',
        `${spec.id}: file_part ${part.part_id} failed to apply during cut materialization: ${res.stderr.trim().slice(0, 300)}`,
      );
    }
  }
  return gitIn(wt, ['write-tree']);
}

function materializeSliceTrees(opts: {
  repoRoot: string;
  planMergeBase: string;
  planTrunkSha: string;
  slices: readonly SliceSpec[];
  sliceIdx: number;
  allowUnverified: boolean;
}): { preSliceTree: string; postSliceTree: string } {
  const { repoRoot, planMergeBase, planTrunkSha, slices, sliceIdx, allowUnverified } = opts;
  const startTree = revParseTree(repoRoot, planMergeBase);
  const wtParent = path.join(getPortStateDir(repoRoot), 'worktrees');
  const wt = createPrivateWorktree(repoRoot, wtParent, planMergeBase, 'cut');
  const unhook = registerCleanupHook(wt.cleanup);
  try {
    let curTree = startTree;
    let preSliceTree = startTree;
    let postSliceTree = startTree;
    for (let i = 0; i <= sliceIdx; i += 1) {
      const spec = slices[i]!;
      const made = applySliceInWorktree(wt.worktreeDir, planTrunkSha, curTree, spec);
      if (!allowUnverified && spec.verified_tree && made !== spec.verified_tree) {
        throw new PortError(
          'PORT_SLICE_VERIFY_FAILED',
          `plan integrity mismatch on ${spec.id}: materialized tree ${made.slice(0, 12)} !== verified_tree ${spec.verified_tree.slice(0, 12)}`,
        );
      }
      if (i === sliceIdx) {
        preSliceTree = curTree;
        postSliceTree = made;
      }
      curTree = made;
    }
    return { preSliceTree, postSliceTree };
  } finally {
    unhook();
    wt.cleanup();
  }
}

function collectPrerequisiteSlices(slices: readonly SliceSpec[], sliceIdx: number): SliceSpec[] {
  const target = slices[sliceIdx]!;
  const byId = new Map<string, number>();
  slices.forEach((s, idx) => byId.set(s.id, idx));

  const needed = new Set<number>();
  const queue: number[] = [];
  const enqueue = (idx: number) => {
    if (idx >= 0 && idx < sliceIdx && !needed.has(idx)) {
      needed.add(idx);
      queue.push(idx);
    }
  };
  const resolveDep = (ownerId: string, ownerIdx: number, depId: string): number => {
    const depIdx = byId.get(depId);
    if (depIdx === undefined || depIdx >= ownerIdx) {
      throw new PortError(
        'PORT_USAGE',
        `slice "${ownerId}" references unknown or non-preceding dependency "${depId}"`,
      );
    }
    return depIdx;
  };
  for (const depId of target.depends_on_slices ?? []) {
    enqueue(resolveDep(target.id, sliceIdx, depId));
  }
  const targetPartPaths = new Set((target.file_parts ?? []).map((fp) => fp.path));
  if (targetPartPaths.size > 0) {
    for (let j = 0; j < sliceIdx; j += 1) {
      const s = slices[j]!;
      const touches =
        s.files.some((f) => targetPartPaths.has(f)) ||
        s.deleted_files.some((f) => targetPartPaths.has(f)) ||
        (s.file_parts ?? []).some((fp) => targetPartPaths.has(fp.path));
      if (touches) enqueue(j);
    }
  }
  while (queue.length > 0) {
    const idx = queue.shift()!;
    const owner = slices[idx]!;
    for (const depId of owner.depends_on_slices ?? []) {
      enqueue(resolveDep(owner.id, idx, depId));
    }
  }
  return [...needed].sort((a, b) => a - b).map((idx) => slices[idx]!);
}

function isPredecessorPathContained(
  repoRoot: string,
  mbEntry: TreeEntry | undefined,
  preEntry: TreeEntry | undefined,
  baseEntry: TreeEntry | undefined,
): boolean {
  if (!preEntry) return !baseEntry;
  if (!baseEntry) return false;
  if (baseEntry.oid === preEntry.oid && baseEntry.mode === preEntry.mode) return true;
  if ((!mbEntry || preEntry.mode !== mbEntry.mode) && baseEntry.mode !== preEntry.mode) return false;
  if (!isRegularFileMode(preEntry.mode) || !isRegularFileMode(baseEntry.mode)) return false;
  const baseBuf = readBlobStrict(repoRoot, baseEntry.oid);
  const mbBuf = mbEntry && isRegularFileMode(mbEntry.mode) ? readBlobStrict(repoRoot, mbEntry.oid) : Buffer.alloc(0);
  const preBuf = readBlobStrict(repoRoot, preEntry.oid);
  const merged = runMergeFile3Way(repoRoot, baseBuf, mbBuf, preBuf);
  return merged.clean && merged.output.equals(baseBuf);
}

function findUnlandedPredecessors(opts: {
  repoRoot: string;
  slices: readonly SliceSpec[];
  sliceIdx: number;
  planMergeBase: string;
  preSliceTree: string;
  targetBaseSha: string;
}): Array<{ slice_id: string; paths: string[] }> {
  const prereqs = collectPrerequisiteSlices(opts.slices, opts.sliceIdx);
  if (prereqs.length === 0) return [];
  const mbTree = listTreeEntries(opts.repoRoot, opts.planMergeBase);
  const preTree = listTreeEntries(opts.repoRoot, opts.preSliceTree);
  const targetTree = listTreeEntries(opts.repoRoot, opts.targetBaseSha);

  const unlanded: Array<{ slice_id: string; paths: string[] }> = [];
  for (const ps of prereqs) {
    const paths = [...new Set([...ps.files, ...(ps.file_parts ?? []).map((fp) => fp.path), ...ps.deleted_files])].sort();
    const missing: string[] = [];
    for (const p of paths) {
      if (!isPredecessorPathContained(opts.repoRoot, mbTree.get(p), preTree.get(p), targetTree.get(p))) {
        missing.push(p);
      }
    }
    if (missing.length > 0) unlanded.push({ slice_id: ps.id, paths: missing });
  }
  return unlanded;
}

function wrapTreeAsEphemeralCommit(repoRoot: string, treeOid: string, label: string): string {
  const r = runGit(
    repoRoot,
    ['-c', 'commit.gpgsign=false', 'commit-tree', treeOid, '-m', `gstack-port merge-tree ${label}`],
    {
      timeout: 15_000,
      env: {
        GIT_NO_LAZY_FETCH: '1',
        GIT_AUTHOR_NAME: 'gstack-port',
        GIT_AUTHOR_EMAIL: 'port@gstack.local',
        GIT_COMMITTER_NAME: 'gstack-port',
        GIT_COMMITTER_EMAIL: 'port@gstack.local',
      },
    },
  );
  if (!r.ok || !r.stdout.trim()) {
    throw new PortError('PORT_ADAPTER_FAILED', `git commit-tree failed for ${label}: ${r.stderr.trim() || 'exit ' + String(r.status)}`);
  }
  return r.stdout.trim();
}

function runMergeTree3Way(
  repoRoot: string,
  preSliceTree: string,
  targetBaseSha: string,
  postSliceTree: string,
): { clean: boolean; mergedTree: string | null; conflicts: string[] } {
  // Wrap tree OIDs in ephemeral commit objects so git merge-tree --write-tree --merge-base works on Git 2.40–2.44 (bare trees require Git >= 2.45).
  const preCommit = wrapTreeAsEphemeralCommit(repoRoot, preSliceTree, 'pre');
  const postCommit = wrapTreeAsEphemeralCommit(repoRoot, postSliceTree, 'post');
  const r = runGitBuffer(
    repoRoot,
    ['merge-tree', '--write-tree', '--name-only', '-z', `--merge-base=${preCommit}`, targetBaseSha, postCommit],
    { timeout: 60_000, env: { GIT_NO_LAZY_FETCH: '1' } },
  );
  if (r.status !== 0 && r.status !== 1) {
    throw new PortError('PORT_ADAPTER_FAILED', `git merge-tree --write-tree failed: ${r.stderr.trim() || 'exit ' + String(r.status)}`);
  }
  const tokens = splitBufferOnNul(r.stdoutBuf ?? Buffer.alloc(0));
  const mergedTree = tokens[0] ? tokens[0].toString('utf8').trim() : '';
  if (r.status === 0) {
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(mergedTree)) {
      throw new PortError('PORT_ADAPTER_FAILED', `git merge-tree returned unexpected tree OID: ${mergedTree}`);
    }
    return { clean: true, mergedTree, conflicts: [] };
  }
  const conflicts: string[] = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.length === 0) break;
    conflicts.push(decodeGitPathBytes(tok));
  }
  return { clean: false, mergedTree: mergedTree || null, conflicts: [...new Set(conflicts)].sort() };
}

function assertPlanReadyForCut(
  saved: ReturnType<typeof loadSavedPlan>,
  sliceIdx: number,
  sliceId: string,
  allowUnverified: boolean,
): void {
  if (allowUnverified) return;
  const spec = saved.slices[sliceIdx]!;
  if (saved.overCapSlices.length > 0) {
    throw new PortError(
      'PORT_SLICE_VERIFY_FAILED',
      `plan has over-cap slice(s): ${saved.overCapSlices.map((s) => s.id).join(', ')}; rerun plan --verify`,
    );
  }
  if (saved.outOfOrderPartPaths.length > 0) {
    throw new PortError(
      'PORT_SLICE_VERIFY_FAILED',
      `plan has out-of-order file_parts: ${saved.outOfOrderPartPaths.join(', ')}; rerun plan --verify`,
    );
  }
  if (!saved.configCurrent) {
    throw new PortError(
      'PORT_SLICE_VERIFY_FAILED',
      'plan verification config or line_count_mode is stale relative to current base config; rerun plan --verify',
    );
  }
  if (sliceIdx >= saved.info.verified_slices || !spec.verified_tree) {
    throw new PortError(
      'PORT_SLICE_VERIFY_FAILED',
      `slice "${sliceId}" is not verified (verified ${saved.info.verified_slices}/${saved.info.total_slices}); run plan --verify or pass --allow-unverified locally`,
    );
  }
}

export async function runCut(opts: RunCutOpts): Promise<CutResult> {
  const { repoRoot, loaded } = opts;
  if (!opts.planPath) throw new PortError('PORT_USAGE', 'cut requires --plan <plan.json>');
  if (!opts.sliceId) throw new PortError('PORT_USAGE', 'cut requires --slice <slice-id>');
  if (opts.allowUnverified && loaded.effectiveCi) {
    throw new PortError('PORT_USAGE', '--allow-unverified is refused in CI mode');
  }

  const branch = opts.branch ?? `port/${opts.sliceId}`;
  if (!runGit(repoRoot, ['check-ref-format', '--branch', branch], { timeout: 10_000 }).ok) {
    throw new PortError('PORT_USAGE', `invalid --branch name "${branch}"`);
  }

  requireGitVersion(repoRoot, 2, 40, 'cut');
  assertFullHistory(repoRoot, 'cut');
  let dryRunFallbackIdentity = false;
  if (!opts.dryRun) {
    getCommitterIdentity(repoRoot);
  } else {
    try {
      getCommitterIdentity(repoRoot);
    } catch {
      dryRunFallbackIdentity = true;
    }
  }
  const expectedOldOid = opts.dryRun ? null : revParseOptional(repoRoot, `refs/heads/${branch}`);
  if (expectedOldOid && !opts.force) {
    throw new PortError('PORT_USAGE', `branch "${branch}" already exists at ${expectedOldOid.slice(0, 12)} (pass --force to overwrite)`);
  }

  const cap = opts.capOverride ?? loaded.limits.cap_source_lines;
  const lineMode = opts.lineCountModeOverride ?? loaded.limits.line_count_mode;
  const verifyConfigSha = computeVerifyConfigSha(loaded, lineMode);
  const currentMb = loaded.trunkSha ? (listMergeBases(repoRoot, loaded.baseSha, loaded.trunkSha)[0] ?? '') : '';
  const saved = loadSavedPlan(opts.planPath, {
    mergeBase: currentMb,
    trunkSha: loaded.trunkSha ?? '',
    cap,
    verifyConfigSha,
    lineMode,
  });
  if (!saved.refsCurrent) {
    loaded.warnings.push(
      `plan ${opts.planPath} was generated for ${saved.info.merge_base.slice(0, 12)}..${saved.info.trunk_sha.slice(0, 12)}, which differs from current refs`,
    );
  }
  const sliceIdx = saved.slices.findIndex((s) => s.id === opts.sliceId);
  if (sliceIdx < 0) {
    throw new PortError('PORT_USAGE', `slice "${opts.sliceId}" not found in ${opts.planPath}`);
  }
  assertPlanReadyForCut(saved, sliceIdx, opts.sliceId, Boolean(opts.allowUnverified));
  const targetSlice = saved.slices[sliceIdx]!;
  const planMergeBase = revParse(repoRoot, saved.info.merge_base);
  const planTrunkSha = revParse(repoRoot, saved.info.trunk_sha);

  const liveBaseSha = loaded.baseSha;
  const ontoRef = opts.onto ?? loaded.baseRef;
  const ontoSha = opts.onto ? revParse(repoRoot, opts.onto) : liveBaseSha;
  const behindBase = countBehindBase(repoRoot, liveBaseSha, ontoSha);

  const result: CutResult = {
    slice_id: targetSlice.id,
    plan_path: opts.planPath,
    branch,
    dry_run: Boolean(opts.dryRun),
    base_ref: loaded.baseRef,
    base_sha: liveBaseSha,
    onto_ref: ontoRef,
    onto_sha: ontoSha,
    pre_slice_tree: '',
    post_slice_tree: '',
    merged_tree: null,
    commit_sha: null,
    behind_base: behindBase,
    ref_state: 'unchanged',
    conflicts: [],
    unlanded_predecessors: [],
  };

  if (behindBase > 0) {
    throw new PortError(
      'PORT_BASE_STALE',
      `--onto "${ontoRef}" (${ontoSha.slice(0, 12)}) is ${behindBase} commit(s) behind live base ${loaded.baseRef} (${liveBaseSha.slice(0, 12)})`,
      { gateResult: result },
    );
  }

  const { preSliceTree, postSliceTree } = materializeSliceTrees({
    repoRoot,
    planMergeBase,
    planTrunkSha,
    slices: saved.slices,
    sliceIdx,
    allowUnverified: Boolean(opts.allowUnverified),
  });
  result.pre_slice_tree = preSliceTree;
  result.post_slice_tree = postSliceTree;

  const unlanded = findUnlandedPredecessors({
    repoRoot,
    slices: saved.slices,
    sliceIdx,
    planMergeBase,
    preSliceTree,
    targetBaseSha: ontoSha,
  });
  if (unlanded.length > 0) {
    result.unlanded_predecessors = unlanded;
    throw new PortError(
      'PORT_CUT_PREDECESSOR_UNLANDED',
      `unlanded predecessor slice(s): ${unlanded.map((u) => `${u.slice_id} (${u.paths.join(', ')})`).join('; ')}`,
      { gateResult: result },
    );
  }

  const merged = runMergeTree3Way(repoRoot, preSliceTree, ontoSha, postSliceTree);
  result.merged_tree = merged.mergedTree;
  if (!merged.clean || !merged.mergedTree) {
    result.conflicts = merged.conflicts;
    throw new PortError(
      'PORT_CUT_CONFLICT',
      `3-way merge of ${targetSlice.id} onto ${ontoRef} (${ontoSha.slice(0, 12)}) conflicted in ${merged.conflicts.length} file(s): ${merged.conflicts.join(', ')}`,
      { gateResult: result },
    );
  }

  const candidateSha = await commitAndSelfCheckCut({
    repoRoot,
    loaded,
    mergedTree: merged.mergedTree,
    planMergeBase,
    planTrunkSha,
    targetSlice,
    ontoRef,
    ontoSha,
    cap,
    lineMode,
    dryRunFallbackIdentity,
    result,
  });

  return publishCutBranch(repoRoot, branch, candidateSha, expectedOldOid, Boolean(opts.dryRun), Boolean(opts.force), result);
}

async function commitAndSelfCheckCut(opts: {
  repoRoot: string;
  loaded: LoadedPortConfig;
  mergedTree: string;
  planMergeBase: string;
  planTrunkSha: string;
  targetSlice: SliceSpec;
  ontoRef: string;
  ontoSha: string;
  cap: number;
  lineMode: LineCountMode;
  dryRunFallbackIdentity: boolean;
  result: CutResult;
}): Promise<string> {
  const { repoRoot, loaded, mergedTree, planMergeBase, planTrunkSha, targetSlice, ontoRef, ontoSha, cap, lineMode, dryRunFallbackIdentity, result } = opts;
  const commitMsg = buildCutCommitMessage(repoRoot, planMergeBase, planTrunkSha, targetSlice, ontoRef, ontoSha);
  const ctEnv = dryRunFallbackIdentity
    ? {
        GIT_AUTHOR_NAME: 'gstack-port',
        GIT_AUTHOR_EMAIL: 'port@gstack.local',
        GIT_COMMITTER_NAME: 'gstack-port',
        GIT_COMMITTER_EMAIL: 'port@gstack.local',
      }
    : undefined;
  const ct = runGit(
    repoRoot,
    ['-c', 'commit.gpgsign=false', 'commit-tree', mergedTree, '-p', ontoSha, '-m', commitMsg],
    { timeout: 15_000, ...(ctEnv ? { env: ctEnv } : {}) },
  );
  if (!ct.ok || !ct.stdout.trim()) {
    throw new PortError('PORT_ADAPTER_FAILED', `git commit-tree failed: ${ct.stderr.trim()}`, { gateResult: result });
  }
  const candidateSha = ct.stdout.trim();
  result.commit_sha = candidateSha;

  try {
    result.slice_check = await runCheckSlice({
      repoRoot,
      loaded,
      headRef: candidateSha,
      capOverride: cap,
      lineCountModeOverride: lineMode,
      baseShaOverride: ontoSha,
      trunkShaOverride: planTrunkSha,
      planMergeBase,
      planDeletedFiles: targetSlice.deleted_files,
      skipParityCheck: true,
    });
  } catch (err) {
    if (err instanceof PortError) {
      if (err.gateResult && typeof err.gateResult === 'object' && 'head_ref' in err.gateResult) {
        result.slice_check = err.gateResult as CheckSliceResult;
      }
      throw new PortError(err.code, err.detail, {
        gateResult: result,
        ...(err.fixOverride ? { fixOverride: err.fixOverride } : {}),
      });
    }
    throw err;
  }
  return candidateSha;
}

function buildCutCommitMessage(
  repoRoot: string,
  planMergeBase: string,
  planTrunkSha: string,
  slice: SliceSpec,
  ontoRef: string,
  ontoSha: string,
): string {
  const subject = `port: cut ${slice.id} onto ${ontoRef} (${ontoSha.slice(0, 12)})`;
  const slicePaths = new Set<string>([
    ...slice.files,
    ...(slice.file_parts ?? []).map((fp) => fp.path),
    ...slice.deleted_files,
  ]);
  const delTrailers = parseCommitTrailers(repoRoot, planMergeBase, planTrunkSha, 'Port-Delete-Reason');
  const revTrailers = parseCommitTrailers(repoRoot, planMergeBase, planTrunkSha, 'Port-Revert-Reason');
  const lines: string[] = [];
  for (const p of [...slicePaths].sort()) {
    const delReason = delTrailers.get(p);
    if (delReason) lines.push(`Port-Delete-Reason: ${p} -- ${delReason}`);
    const revReason = revTrailers.get(p);
    if (revReason) lines.push(`Port-Revert-Reason: ${p} -- ${revReason}`);
  }
  return lines.length > 0 ? `${subject}\n\n${lines.join('\n')}` : subject;
}

function publishCutBranch(
  repoRoot: string,
  branch: string,
  candidateSha: string,
  expectedOldOid: string | null,
  dryRun: boolean,
  force: boolean,
  result: CutResult,
): CutResult {
  if (dryRun) {
    result.ref_state = 'dry_run';
    return result;
  }
  const checkedOut = findBranchWorktrees(repoRoot, branch);
  if (checkedOut.length > 0) {
    throw new PortError('PORT_TRUNK_CHECKED_OUT', `refusing to update checked-out branch "${branch}" at ${checkedOut[0]!.path}`, { gateResult: result });
  }
  const fullRef = `refs/heads/${branch}`;
  if (expectedOldOid && !force) {
    throw new PortError('PORT_USAGE', `branch "${branch}" already exists at ${expectedOldOid.slice(0, 12)} (pass --force to overwrite)`, { gateResult: result });
  }
  const oldOid = expectedOldOid ?? '0'.repeat(candidateSha.length);
  const cas = runGit(repoRoot, ['update-ref', fullRef, candidateSha, oldOid], { timeout: 10_000 });
  if (!cas.ok) {
    throw new PortError('PORT_SYNC_RACED', `compare-and-swap update of ${fullRef} failed: ${cas.stderr.trim()}`, { gateResult: result });
  }
  result.ref_state = 'updated';
  return result;
}
