import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { executeParityCommandForArm, getPortStateDir } from './check-slice';
import { expandSpecEnv } from './cmd-vars';
import {
  REDACTED_WITHHELD,
  assertAdapterSucceeded,
  assertRepoCommandsAllowed,
  assertSafeCandidateCiEvent,
  redactCompleteOutput,
  registerCleanupHook,
  resolveMaxOutputBytes,
  runAdapterCommand,
} from './exec';
import { diffGapRows, parseGapRows } from './gap-rows';
import {
  assertFullHistory,
  createPrivateWorktree,
  findBranchWorktrees,
  getCommitterIdentity,
  getGitCommonDir,
  isAncestor,
  isWorkingTreeClean,
  listMergeBases,
  listTreeEntries,
  matchesAnyGlob,
  requireGitVersion,
  revParse,
  revParseOptional,
  revParseTree,
  runGit,
  symbolicRefShort,
} from './git';
import {
  PortError,
  type LoadedPortConfig,
  type PortPathsConfig,
  type SliceParityArmResult,
  type SyncConflict,
  type SyncResult,
} from './types';

const LOCK_STALE_MS = 60 * 60 * 1000;

export function stripBranchName(ref: string, remote?: string, repoRoot?: string): string {
  if (ref.startsWith('refs/heads/')) {
    return ref.slice('refs/heads/'.length);
  }
  if (/^refs\/remotes\/[^/]+\//.test(ref)) {
    return ref.replace(/^refs\/remotes\/[^/]+\//, '');
  }
  if (remote && ref.startsWith(`${remote}/`)) {
    return ref.slice(remote.length + 1);
  }
  if (ref.startsWith('origin/')) {
    return ref.slice('origin/'.length);
  }
  if (repoRoot && ref.includes('/') && revParseOptional(repoRoot, `refs/remotes/${ref}`)) {
    return ref.slice(ref.indexOf('/') + 1);
  }
  return ref;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function acquireTrunkLock(repoRoot: string, trunkName: string): () => void {
  const commonDir = getGitCommonDir(repoRoot);
  const hash = crypto.createHash('sha256').update(trunkName).digest('hex').slice(0, 12);
  const lockPath = path.join(commonDir, `gstack-port-sync-${hash}.lock`);
  const token = crypto.randomBytes(8).toString('hex');
  const payload = JSON.stringify({ pid: process.pid, token, trunk: trunkName, created_at: new Date().toISOString() }) + '\n';

  const tryCreate = (): boolean => {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeSync(fd, payload);
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
      return false;
    }
  };

  if (!tryCreate()) {
    let alive = true;
    try {
      const held = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: number; created_at?: string };
      const st = fs.statSync(lockPath);
      const staleByAge = Date.now() - st.mtimeMs > LOCK_STALE_MS;
      if (typeof held.pid === 'number') {
        alive = pidAlive(held.pid);
      } else if (staleByAge) {
        alive = false;
      }
    } catch {
      try {
        alive = Date.now() - fs.statSync(lockPath).mtimeMs <= LOCK_STALE_MS;
      } catch {
        alive = false;
      }
    }
    if (!alive) {
      try { fs.unlinkSync(lockPath); } catch {}
      if (!tryCreate()) {
        throw new PortError('PORT_SYNC_LOCKED', `trunk "${trunkName}" lock held concurrently (${lockPath})`);
      }
    } else {
      throw new PortError('PORT_SYNC_LOCKED', `trunk "${trunkName}" sync lock is held by an active process (${lockPath})`);
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: number; token?: string };
      if (cur.pid === process.pid && cur.token === token) fs.unlinkSync(lockPath);
    } catch {
      // Lock already removed or owned by another process.
    }
  };
}

function classifyConflictTier(filePath: string, pathsCfg: PortPathsConfig): { tier: SyncConflict['tier']; label: string } {
  if (matchesAnyGlob(filePath, pathsCfg.shared_paths)) {
    return { tier: 1, label: 'shared_paths' };
  }
  const lockGlobs = pathsCfg.lockfile_globs ?? ['**/Cargo.lock', '**/bun.lock', '**/package-lock.json', '**/pnpm-lock.yaml', '**/yarn.lock', 'Cargo.lock', 'bun.lock', 'package-lock.json'];
  if (
    matchesAnyGlob(filePath, lockGlobs) ||
    matchesAnyGlob(filePath, pathsCfg.strict_globs) ||
    matchesAnyGlob(filePath, ['.github/workflows/**', '.github/workflows/*']) ||
    /(?:^|\/)migrations?\//i.test(filePath)
  ) {
    return { tier: 2, label: 'strict_lockfile_ci_migration' };
  }
  if (matchesAnyGlob(filePath, pathsCfg.port_paths) || matchesAnyGlob(filePath, pathsCfg.port_named_globs)) {
    return { tier: 3, label: 'port_paths' };
  }
  if (matchesAnyGlob(filePath, pathsCfg.test_globs) || matchesAnyGlob(filePath, pathsCfg.fixture_globs)) {
    return { tier: 4, label: 'tests_fixtures' };
  }
  return { tier: 5, label: 'other' };
}

function parseMergeTreeConflicts(stdout: string, pathsCfg: PortPathsConfig): { treeOid: string; conflicts: SyncConflict[] } {
  const dblNull = stdout.indexOf('\0\0');
  const headSection = dblNull >= 0 ? stdout.slice(0, dblNull) : stdout;
  const msgSection = dblNull >= 0 ? stdout.slice(dblNull + 2) : '';
  const headTokens = headSection.split('\0').filter((t) => t.length > 0);
  const treeOid = headTokens[0] ?? '';
  const conflictPaths = [...new Set(headTokens.slice(1))];

  const reasons = new Map<string, string>();
  if (msgSection) {
    const parts = msgSection.split('\0');
    let i = 0;
    while (i < parts.length) {
      const count = Number.parseInt(parts[i] ?? '', 10);
      if (!Number.isFinite(count) || count < 1) {
        i++;
        continue;
      }
      const affected = parts.slice(i + 1, i + 1 + count);
      const kind = parts[i + 1 + count] ?? '';
      const msg = (parts[i + 2 + count] ?? '').trim();
      if (kind.startsWith('CONFLICT')) {
        for (const p of affected) {
          if (p && !reasons.has(p)) reasons.set(p, msg || kind);
        }
      }
      i += count + 3;
    }
  }

  const conflicts: SyncConflict[] = conflictPaths.map((p) => {
    const cls = classifyConflictTier(p, pathsCfg);
    return {
      path: p,
      tier: cls.tier,
      tier_label: cls.label,
      reason: reasons.get(p) ?? 'merge conflict',
    };
  });
  conflicts.sort((a, b) => a.tier - b.tier || a.path.localeCompare(b.path));
  return { treeOid, conflicts };
}

async function runSyncGapDiff(opts: {
  repoRoot: string;
  loaded: LoadedPortConfig;
  wtParent: string;
  candidateWtDir: string;
  trunkOld: string;
  candidateSha: string;
  allowRepoCommands: boolean;
  maxOutputBytes: number;
}): Promise<{ newGaps: SyncResult['new_gaps']; gapDiff?: SyncResult['gap_diff'] }> {
  const { repoRoot, loaded, wtParent, candidateWtDir, trunkOld, candidateSha, allowRepoCommands, maxOutputBytes } = opts;
  const gapCmd = loaded.config.commands?.gap_cmd;
  if (!gapCmd) return { newGaps: 'skipped' };
  const provenance = loaded.trust === 'base' ? 'base' : 'candidate';
  const envPass = loaded.config.commands?.env_passthrough;
  const timeoutMs = loaded.config.commands?.timeout_ms;

  const beforeWt = createPrivateWorktree(repoRoot, wtParent, trunkOld, 'sync');
  const unhookBefore = registerCleanupHook(beforeWt.cleanup);
  try {
    if (loaded.config.commands?.setup_cmd) {
      const sRes = await runAdapterCommand({
        name: 'commands.setup_cmd[before]',
        spec: loaded.config.commands.setup_cmd,
        cwd: beforeWt.worktreeDir,
        allowRepoCommands,
        configProvenance: provenance,
        vars: { worktree: beforeWt.worktreeDir, base: loaded.baseSha, trunk: trunkOld },
        envPassthrough: envPass,
        timeoutMs,
        maxOutputBytes,
      });
      assertAdapterSucceeded('commands.setup_cmd[before]', sRes, maxOutputBytes);
    }
    if (loaded.config.commands?.build_cmd) {
      const bRes = await runAdapterCommand({
        name: 'commands.build_cmd[before]',
        spec: loaded.config.commands.build_cmd,
        cwd: beforeWt.worktreeDir,
        allowRepoCommands,
        configProvenance: provenance,
        vars: { worktree: beforeWt.worktreeDir, base: loaded.baseSha, trunk: trunkOld },
        envPassthrough: envPass,
        timeoutMs,
        maxOutputBytes,
      });
      assertAdapterSucceeded('commands.build_cmd[before]', bRes, maxOutputBytes);
    }
    const beforeVars = { worktree: beforeWt.worktreeDir, target: beforeWt.worktreeDir, base: loaded.baseSha, head: trunkOld, trunk: trunkOld };
    const beforeRes = await runAdapterCommand({
      name: 'commands.gap_cmd[before]',
      spec: gapCmd,
      cwd: beforeWt.worktreeDir,
      allowRepoCommands,
      configProvenance: provenance,
      vars: beforeVars,
      envPassthrough: envPass,
      extraEnv: expandSpecEnv(gapCmd, beforeVars),
      timeoutMs,
      maxOutputBytes,
    });
    assertAdapterSucceeded('commands.gap_cmd[before]', beforeRes, maxOutputBytes);
    const afterVars = { worktree: candidateWtDir, target: candidateWtDir, base: loaded.baseSha, head: candidateSha, trunk: candidateSha };
    const afterRes = await runAdapterCommand({
      name: 'commands.gap_cmd[after]',
      spec: gapCmd,
      cwd: candidateWtDir,
      allowRepoCommands,
      configProvenance: provenance,
      vars: afterVars,
      envPassthrough: envPass,
      extraEnv: expandSpecEnv(gapCmd, afterVars),
      timeoutMs,
      maxOutputBytes,
    });
    assertAdapterSucceeded('commands.gap_cmd[after]', afterRes, maxOutputBytes);
    if (
      beforeRes.stdoutTruncated ||
      afterRes.stdoutTruncated ||
      beforeRes.stdoutRedacted === REDACTED_WITHHELD ||
      afterRes.stdoutRedacted === REDACTED_WITHHELD
    ) {
      throw new PortError('PORT_ADAPTER_OUTPUT_CAP', 'commands.gap_cmd output was truncated or withheld by redaction; cannot diff gap rows safely');
    }
    const rawDiff = diffGapRows(
      parseGapRows(beforeRes.stdoutRaw.toString('utf8')),
      parseGapRows(afterRes.stdoutRaw.toString('utf8')),
    );
    const scrubExtraColumns = (extra: Record<string, string>): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(extra)) {
        const safeKey = redactCompleteOutput(k, false);
        const kvRedacted = redactCompleteOutput(`${k}=${v}`, false);
        let safeVal: string;
        if (kvRedacted === REDACTED_WITHHELD) {
          safeVal = REDACTED_WITHHELD;
        } else if (kvRedacted.startsWith(`${k}=`)) {
          safeVal = kvRedacted.slice(k.length + 1);
        } else {
          const eqIdx = kvRedacted.indexOf('=');
          safeVal = eqIdx >= 0 ? kvRedacted.slice(eqIdx + 1) : kvRedacted;
        }
        out[safeKey] = redactCompleteOutput(safeVal, false);
      }
      return out;
    };
    const scrubRow = <T extends { path: string; symbol: string; member: string; callee: string; site_id?: string; cite?: string; location?: string; reason?: string; extra_columns?: Record<string, string> }>(r: T): T => ({
      ...r,
      path: redactCompleteOutput(r.path, false),
      symbol: redactCompleteOutput(r.symbol, false),
      member: redactCompleteOutput(r.member, false),
      callee: redactCompleteOutput(r.callee, false),
      ...(r.site_id ? { site_id: redactCompleteOutput(r.site_id, false) } : {}),
      ...(r.cite ? { cite: redactCompleteOutput(r.cite, false) } : {}),
      ...(r.location ? { location: redactCompleteOutput(r.location, false) } : {}),
      ...(r.reason ? { reason: redactCompleteOutput(r.reason, false) } : {}),
      ...(r.extra_columns ? { extra_columns: scrubExtraColumns(r.extra_columns) } : {}),
    });
    const gapDiff = {
      added: rawDiff.added.map(scrubRow),
      removed: rawDiff.removed.map(scrubRow),
      increased: rawDiff.increased.map((x) => ({ ...x, row: scrubRow(x.row) })),
      decreased: rawDiff.decreased.map((x) => ({ ...x, row: scrubRow(x.row) })),
    };
    return { newGaps: gapDiff.added.length + gapDiff.increased.length, gapDiff };
  } finally {
    unhookBefore();
    beforeWt.cleanup();
  }
}

function publishVerifiedCandidate(opts: {
  repoRoot: string;
  trunkName: string;
  localTrunkRef: string;
  remoteTrackingRef: string;
  remote: string;
  trunkOld: string;
  localTrunkOld: string | null;
  candidateSha: string;
  push: boolean;
  verifiedRes: SyncResult;
}): SyncResult {
  const { repoRoot, trunkName, localTrunkRef, remoteTrackingRef, remote, trunkOld, localTrunkOld, candidateSha, push, verifiedRes } = opts;
  if (push) {
    const pushRes = runGit(
      repoRoot,
      ['push', `--force-with-lease=refs/heads/${trunkName}:${trunkOld}`, remote, `${candidateSha}:refs/heads/${trunkName}`],
      { timeout: 60_000 },
    );
    if (!pushRes.ok) {
      verifiedRes.remote_ref_state = 'rejected';
      verifiedRes.push = 'rejected';
      throw new PortError('PORT_SYNC_PUSH_REJECTED', `exact-OID push of ${candidateSha.slice(0, 12)} to ${remote}/${trunkName} rejected: ${pushRes.stderr.trim()}`, { gateResult: verifiedRes });
    }
    verifiedRes.remote_ref_state = 'pushed';
    verifiedRes.push = 'pushed';
    runGit(repoRoot, ['update-ref', remoteTrackingRef, candidateSha, trunkOld], { timeout: 10_000 });
    if (!localTrunkOld) {
      verifiedRes.local_ref_state = 'skipped';
      return verifiedRes;
    }
    if (!isAncestor(repoRoot, localTrunkOld, candidateSha)) {
      verifiedRes.local_ref_state = 'skipped';
      verifiedRes.ff_command = `git fetch ${remote} ${trunkName} && git rebase ${remote}/${trunkName}`;
      return verifiedRes;
    }
    const postPushWts = findBranchWorktrees(repoRoot, trunkName);
    if (postPushWts.length > 0) {
      verifiedRes.local_ref_state = 'checked_out';
      verifiedRes.trunk_checked_out_worktree = postPushWts[0]!.path;
      verifiedRes.ff_command = `git merge --ff-only ${candidateSha}`;
      throw new PortError('PORT_TRUNK_CHECKED_OUT', `pushed ${candidateSha.slice(0, 12)} to remote, but local ${trunkName} is checked out at ${postPushWts[0]!.path}; run: git merge --ff-only ${candidateSha}`, { gateResult: verifiedRes });
    }
    const cas = runGit(repoRoot, ['update-ref', localTrunkRef, candidateSha, localTrunkOld], { timeout: 10_000 });
    if (!cas.ok) {
      verifiedRes.local_ref_state = 'raced';
      throw new PortError('PORT_SYNC_RACED', `remote pushed ${candidateSha.slice(0, 12)}, but local ${localTrunkRef} moved concurrently from ${localTrunkOld.slice(0, 12)}`, { gateResult: verifiedRes });
    }
    verifiedRes.local_ref_state = 'updated';
    return verifiedRes;
  }

  if (localTrunkOld && !isAncestor(repoRoot, localTrunkOld, candidateSha)) {
    verifiedRes.local_ref_state = 'skipped';
    verifiedRes.ff_command = `git rebase ${candidateSha}`;
    return verifiedRes;
  }
  const checkedOutWts = findBranchWorktrees(repoRoot, trunkName);
  if (checkedOutWts.length > 0) {
    verifiedRes.local_ref_state = 'checked_out';
    verifiedRes.trunk_checked_out_worktree = checkedOutWts[0]!.path;
    verifiedRes.ff_command = `git merge --ff-only ${candidateSha}`;
    throw new PortError('PORT_TRUNK_CHECKED_OUT', `refused to update checked-out ${trunkName} at ${checkedOutWts[0]!.path}; verified candidate_sha=${candidateSha}; run: git merge --ff-only ${candidateSha}`, { gateResult: verifiedRes });
  }
  const expectedLocalOld = localTrunkOld ?? '0'.repeat(candidateSha.length);
  const cas = runGit(repoRoot, ['update-ref', localTrunkRef, candidateSha, expectedLocalOld], { timeout: 10_000 });
  if (!cas.ok) {
    verifiedRes.local_ref_state = 'raced';
    throw new PortError('PORT_SYNC_RACED', `CAS update-ref failed because ${localTrunkRef} moved from ${trunkOld.slice(0, 12)}`, { gateResult: verifiedRes });
  }
  verifiedRes.local_ref_state = 'updated';
  return verifiedRes;
}

async function runSyncVerification(opts: {
  repoRoot: string;
  loaded: LoadedPortConfig;
  trunkOld: string;
  candidateSha: string;
  allowRepoCommands: boolean;
  maxOutputBytes: number;
}): Promise<{ armResults: SliceParityArmResult[]; newGaps: SyncResult['new_gaps']; gapDiff?: SyncResult['gap_diff'] }> {
  const { repoRoot, loaded, trunkOld, candidateSha, allowRepoCommands, maxOutputBytes } = opts;
  const arms = loaded.config.arms;
  if (!arms || !arms.reference_arm || arms.port_arms.length === 0) {
    throw new PortError('PORT_CONFIG_INVALID', 'sync requires non-empty arms.reference_arm and arms.port_arms[] before publishing');
  }
  const parityCmd = loaded.config.commands?.parity_test_cmd;
  if (!parityCmd) {
    throw new PortError('PORT_CONFIG_INVALID', 'sync requires commands.parity_test_cmd before publishing');
  }

  const candidateTree = listTreeEntries(repoRoot, candidateSha);
  const ciGlobs = loaded.config.ci_parity?.globs ?? [];
  const parityFilesSet = new Set<string>();
  const missingDeclared: string[] = [];
  for (const m of loaded.memberMap) {
    for (const pf of m.parity_files ?? []) {
      if (candidateTree.has(pf)) parityFilesSet.add(pf);
      else missingDeclared.push(pf);
    }
  }
  if (missingDeclared.length > 0) {
    throw new PortError(
      'PORT_SLICE_MISSING_PARITY',
      `declared member_map parity file(s) missing from sync candidate tree: ${[...new Set(missingDeclared)].sort().join(', ')}`,
    );
  }
  for (const p of candidateTree.keys()) {
    if (matchesAnyGlob(p, ciGlobs)) parityFilesSet.add(p);
  }
  const parityFiles = [...parityFilesSet].sort();
  if (parityFiles.length === 0) {
    throw new PortError('PORT_SLICE_MISSING_PARITY', 'sync requires non-empty parity test files in candidate tree before publishing');
  }
  const candidateTreeOid = revParseTree(repoRoot, candidateSha);

  const wtParent = path.join(getPortStateDir(repoRoot), 'worktrees');
  const wt = createPrivateWorktree(repoRoot, wtParent, candidateSha, 'sync');
  const unhook = registerCleanupHook(wt.cleanup);
  const provenance = loaded.trust === 'base' ? 'base' : 'candidate';
  const envPass = loaded.config.commands?.env_passthrough;
  const armEnvVar = loaded.config.audit?.arm_env_var;
  const allArms = [arms.reference_arm, ...arms.port_arms];
  const armResults: SliceParityArmResult[] = [];

  try {
    if (loaded.config.commands?.setup_cmd) {
      const sRes = await runAdapterCommand({
        name: 'commands.setup_cmd',
        spec: loaded.config.commands.setup_cmd,
        cwd: wt.worktreeDir,
        allowRepoCommands,
        configProvenance: provenance,
        vars: { worktree: wt.worktreeDir, base: loaded.baseSha, trunk: candidateSha },
        envPassthrough: envPass,
        timeoutMs: loaded.config.commands.timeout_ms,
        maxOutputBytes,
      });
      assertAdapterSucceeded('commands.setup_cmd', sRes, maxOutputBytes);
    }
    if (loaded.config.commands?.build_cmd) {
      const bRes = await runAdapterCommand({
        name: 'commands.build_cmd',
        spec: loaded.config.commands.build_cmd,
        cwd: wt.worktreeDir,
        allowRepoCommands,
        configProvenance: provenance,
        vars: { worktree: wt.worktreeDir, base: loaded.baseSha, trunk: candidateSha },
        envPassthrough: envPass,
        timeoutMs: loaded.config.commands.timeout_ms,
        maxOutputBytes,
      });
      assertAdapterSucceeded('commands.build_cmd', bRes, maxOutputBytes);
    }

    for (const arm of allArms) {
      const armRun = await executeParityCommandForArm({
        arm,
        parityCmd,
        cwd: wt.worktreeDir,
        allowRepoCommands,
        provenance,
        filesToRun: parityFiles,
        requiredFiles: parityFiles,
        extraVars: { worktree: wt.worktreeDir, base: loaded.baseSha, trunk: candidateSha },
        envPassthrough: envPass,
        extraEnv: {
          GSTACK_PORT_ARM: arm,
          ...(armEnvVar ? { [armEnvVar]: arm } : {}),
        },
        timeoutMs: loaded.config.commands?.timeout_ms,
        maxOutputBytes,
      });
      armResults.push(armRun.armResult);
    }

    const wtTreeOid = revParseTree(wt.worktreeDir, 'HEAD');
    const trackedDirty = !runGit(wt.worktreeDir, ['diff', '--quiet', 'HEAD'], { timeout: 10_000 }).ok;
    if (wtTreeOid !== candidateTreeOid || trackedDirty) {
      throw new PortError(
        'PORT_UNTRUSTED_RECEIPT',
        `sync candidate worktree modified tracked files during verification (expected tree ${candidateTreeOid.slice(0, 12)})`,
      );
    }

    const gapRes = await runSyncGapDiff({
      repoRoot, loaded, wtParent, candidateWtDir: wt.worktreeDir, trunkOld, candidateSha, allowRepoCommands, maxOutputBytes,
    });
    return { armResults, newGaps: gapRes.newGaps, gapDiff: gapRes.gapDiff };
  } finally {
    unhook();
    wt.cleanup();
  }
}

export interface RunSyncOpts {
  repoRoot: string;
  loaded: LoadedPortConfig;
  dryRun?: boolean;
  allowRepoCommands?: boolean;
  push?: boolean;
  remote?: string;
  materializeConflicts?: boolean;
  maxOutputBytesOverride?: number;
}

function materializeMergeConflicts(
  repoRoot: string,
  trunkName: string,
  trunkOld: string,
  baseSha: string,
): void {
  if (!isWorkingTreeClean(repoRoot)) {
    throw new PortError('PORT_DIRTY_WORKTREE', '--materialize-conflicts requires a clean working tree');
  }
  const curBranch = symbolicRefShort(repoRoot, 'HEAD');
  if (curBranch !== trunkName) {
    throw new PortError('PORT_USAGE', `--materialize-conflicts requires HEAD == ${trunkName} (currently ${curBranch ?? 'detached'})`);
  }
  const headOid = revParse(repoRoot, 'HEAD');
  if (headOid !== trunkOld) {
    throw new PortError(
      'PORT_USAGE',
      `--materialize-conflicts requires HEAD (${headOid.slice(0, 12)}) to match resolved trunk commit ${trunkOld.slice(0, 12)}`,
    );
  }
  const mergeRes = runGit(
    repoRoot,
    ['-c', 'rerere.enabled=false', 'merge', '--no-commit', '--no-ff', baseSha],
    { timeout: 60_000 },
  );
  const unmerged = runGit(repoRoot, ['diff', '--name-only', '--diff-filter=U'], { timeout: 10_000 });
  if (mergeRes.status !== 1 || !unmerged.ok || !unmerged.stdout.trim()) {
    runGit(repoRoot, ['merge', '--abort'], { timeout: 15_000 });
    throw new PortError('PORT_ADAPTER_FAILED', `git merge --no-commit failed to materialize conflicts: ${mergeRes.stderr.trim()}`);
  }
}

export async function runSync(opts: RunSyncOpts): Promise<SyncResult> {
  const { repoRoot, loaded } = opts;
  if (opts.dryRun && opts.materializeConflicts) {
    throw new PortError('PORT_USAGE', '--dry-run and --materialize-conflicts cannot be used together');
  }
  assertFullHistory(repoRoot, 'sync');
  requireGitVersion(repoRoot, 2, 38, 'sync (git merge-tree --write-tree)');

  const remote = opts.remote ?? 'origin';
  const trunkName = stripBranchName(loaded.trunkRef, remote, repoRoot);
  const localTrunkRef = `refs/heads/${trunkName}`;
  const remoteTrackingRef = `refs/remotes/${remote}/${trunkName}`;

  const trunkOld = opts.push
    ? revParse(repoRoot, remoteTrackingRef)
    : opts.remote && (!revParseOptional(repoRoot, loaded.trunkRef) || loaded.trunkRef === `origin/${trunkName}` || loaded.trunkRef === `refs/remotes/origin/${trunkName}`)
      ? revParse(repoRoot, remoteTrackingRef)
      : revParse(repoRoot, loaded.trunkRef);
  const localTrunkOld = revParseOptional(repoRoot, localTrunkRef);
  const maxOutputBytes = resolveMaxOutputBytes(opts.maxOutputBytesOverride, loaded.config.commands?.max_output_bytes);

  const baseResult = (partial: Partial<SyncResult>): SyncResult => ({
    dry_run: Boolean(opts.dryRun),
    already_up_to_date: false,
    merge_bases: [],
    trunk_old: trunkOld,
    base_sha: loaded.baseSha,
    candidate_sha: null,
    conflicts: [],
    materialized_conflicts: false,
    parity_verified: false,
    arm_results: [],
    new_gaps: 'skipped',
    local_ref_state: 'unchanged',
    remote_ref_state: 'skipped',
    push: 'skipped',
    ...partial,
  });

  if (isAncestor(repoRoot, loaded.baseSha, trunkOld)) {
    return baseResult({ already_up_to_date: true, merge_bases: [loaded.baseSha] });
  }

  const mergeBases = listMergeBases(repoRoot, trunkOld, loaded.baseSha);
  if (mergeBases.length > 1) {
    throw new PortError(
      'PORT_MULTI_MERGE_BASE',
      `${mergeBases.length} merge bases between ${trunkOld.slice(0, 12)} and ${loaded.baseSha.slice(0, 12)}: ${mergeBases.map((s) => s.slice(0, 12)).join(', ')}`,
      { gateResult: baseResult({ merge_bases: mergeBases }) },
    );
  }

  const mt = runGit(repoRoot, ['merge-tree', '--write-tree', '--name-only', '-z', trunkOld, loaded.baseSha], {
    timeout: 60_000,
  });
  if (mt.status === 1) {
    const { conflicts } = parseMergeTreeConflicts(mt.stdout, loaded.config.paths);
    let materialized = false;
    if (opts.materializeConflicts) {
      materializeMergeConflicts(repoRoot, trunkName, trunkOld, loaded.baseSha);
      materialized = true;
    }
    throw new PortError(
      'PORT_SYNC_CONFLICTS',
      `${conflicts.length} conflicted file(s); Tier 1 shared: ${conflicts.filter((c) => c.tier === 1).length}`,
      { gateResult: baseResult({ merge_bases: mergeBases, conflicts, materialized_conflicts: materialized }) },
    );
  }
  if (!mt.ok) {
    throw new PortError('PORT_ADAPTER_FAILED', `git merge-tree failed: ${mt.stderr.trim()}`);
  }
  const treeOid = mt.stdout.split('\0')[0]?.trim() ?? '';
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(treeOid)) {
    throw new PortError('PORT_INTERNAL', `unexpected merge-tree tree OID: "${treeOid}"`);
  }

  if (opts.dryRun) {
    return baseResult({ merge_bases: mergeBases });
  }

  assertSafeCandidateCiEvent();
  const paritySpec = loaded.config.commands?.parity_test_cmd;
  if (paritySpec) {
    assertRepoCommandsAllowed(
      'commands.parity_test_cmd',
      loaded.config.commands?.setup_cmd ?? loaded.config.commands?.build_cmd ?? paritySpec,
      Boolean(opts.allowRepoCommands),
      loaded.trust === 'base' ? 'base' : 'candidate',
    );
  }
  getCommitterIdentity(repoRoot);

  const releaseLock = acquireTrunkLock(repoRoot, trunkName);
  const unhookLock = registerCleanupHook(releaseLock);
  try {
    const commitMsg = `Merge ${loaded.baseRef} (${loaded.baseSha.slice(0, 12)}) into ${trunkName} (gstack-port sync)`;
    const ct = runGit(
      repoRoot,
      ['-c', 'commit.gpgsign=false', 'commit-tree', treeOid, '-p', trunkOld, '-p', loaded.baseSha, '-m', commitMsg],
      { timeout: 15_000 },
    );
    if (!ct.ok || !ct.stdout.trim()) {
      throw new PortError('PORT_ADAPTER_FAILED', `git commit-tree failed: ${ct.stderr.trim()}`);
    }
    const candidateSha = ct.stdout.trim();

    const verify = await runSyncVerification({
      repoRoot,
      loaded,
      trunkOld,
      candidateSha,
      allowRepoCommands: Boolean(opts.allowRepoCommands),
      maxOutputBytes,
    });

    const failedArms = verify.armResults.filter((a) => !a.ok);
    const verifiedRes = baseResult({
      merge_bases: mergeBases,
      candidate_sha: candidateSha,
      parity_verified: failedArms.length === 0,
      arm_results: verify.armResults,
      new_gaps: verify.newGaps,
      gap_diff: verify.gapDiff,
    });

    if (failedArms.length > 0) {
      throw new PortError(
        'PORT_PARITY_FAILED',
        `candidate ${candidateSha.slice(0, 12)} failed parity on arm(s): ${failedArms.map((a) => a.arm).join(', ')}; trunk ref preserved`,
        { gateResult: verifiedRes },
      );
    }

    return publishVerifiedCandidate({
      repoRoot, trunkName, localTrunkRef, remoteTrackingRef, remote, trunkOld, localTrunkOld, candidateSha, push: Boolean(opts.push), verifiedRes,
    });
  } finally {
    unhookLock();
    releaseLock();
  }
}
