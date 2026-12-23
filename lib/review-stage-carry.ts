/**
 * review-stage-carry — post-review stage-tree carry checker backed by the single
 * source of truth in lib/ship-receipt-depth.ts.
 *
 * Kept outside lib/review-stages-validate.ts so install-tree-safe review readers
 * (lib/review-eligibility.ts, lib/review-evidence.ts, bin/gstack-review-read) never
 * pull lib/ship-receipt-depth.ts or crew/ modules into copied host skill roots or
 * the paid/free dependency closure.
 */
import { spawnSync } from './spawn-sync';
import { baseMovedSince, docsChangeSince, hasDocsClaimSince, ownChangeSince, receiptReviewAtHead, ruledEditsSince, targetedClassesAtHead, targetedClassesSince } from './ship-receipt-depth';
import { classifyPath } from './review-depth';
import { DOC_SECRET_LINE } from './review-risk';
import { readRuledNotes } from './ruled-notes';
import { BIN_DIR } from './script-invocation';
import { isUnavailable, matchesAny } from './ship-policy';
import { loadPolicyAt } from './ship-policy-at';
import type {
  StageTreeCarryContext,
  StageTreeCarryInput,
  StageTreeCarryMode,
  StageTreeCarryResult,
} from './review-stages-validate';

function gitOut(workdir: string, args: string[]): string | null {
  const r = spawnSync('git', args, { cwd: workdir, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  return r.status === 0 ? (r.stdout ?? '').trim() : null;
}

function treeSha(tree: string | null | undefined): string | null {
  if (typeof tree !== 'string') return null;
  const sha = tree.trim().split(/\s+/)[0] ?? '';
  return /^[0-9a-f]{40,64}$/i.test(sha) ? sha.toLowerCase() : null;
}

function treeRoot(tree: string | null | undefined): string | null {
  if (typeof tree !== 'string') return null;
  const trimmed = tree.trim();
  const sp = trimmed.indexOf(' ');
  return sp > 0 ? trimmed.slice(sp + 1).trim() || null : null;
}

function resolveBase(read: (args: string[]) => string | null, base: string): { ref: string; sha: string | null } {
  const branch = base.replace(/^origin\//, '');
  const remoteSha = read(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`]);
  if (remoteSha) return { ref: `origin/${branch}`, sha: remoteSha };
  const localSha = read(['rev-parse', '--verify', '--quiet', `${branch}^{commit}`]);
  return { ref: branch, sha: localSha };
}

/** What one command read from git, shared by its checks of several earlier reviews against the same head and base. */
export interface CarryReads { git: Map<string, string | null>; policy?: ReturnType<typeof loadPolicyAt> }
const STAMPED_FILES = new Set(['VERSION', 'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'bun.lock']);

/**
 * The quick no, before the exact comparison: the branch changed a file since `from` that the base did not touch, that is not docs and
 * that no release stamps, so a review has to read it. Unsure (no merge base, a policy or diff it cannot read) is false.
 */
function changedCodeSince(workdir: string, read: (args: string[]) => string | null, policyAtBase: () => ReturnType<typeof loadPolicyAt>, o: { from: string; head: string; mbFrom: string | null; mbHead: string | null }): boolean {
  if (!o.mbFrom || !o.mbHead) return false;
  const names = (a: string, b: string) => (a === b ? [] : read(['diff', '--name-only', '--no-renames', '-z', a, b])?.split('\0').filter(Boolean));
  const changed = names(o.from, o.head), byBase = new Set(names(o.mbFrom, o.mbHead) ?? changed);
  const code = (changed ?? []).filter(p => !byBase.has(p) && !STAMPED_FILES.has(p.slice(p.lastIndexOf('/') + 1)) && classifyPath(p, workdir) !== 'docs');
  if (!code.length || changed!.includes('.gstack/version-path') || read(['cat-file', '-e', `${o.head}:.gstack/version-path`]) !== null) return false;
  const load = policyAtBase();
  if (isUnavailable(load) || load.errors.length) return false;
  const { stamp_files, stamp_paths, release_outputs, changelog } = load.policy;
  return code.some(p => p !== changelog && !matchesAny([...stamp_files, ...stamp_paths, ...release_outputs], p));
}

const SPECIAL_MODES = new Set(['100755', '120000', '160000']);

function hasExecutableOrSpecialPath(workdir: string, rev: string, paths: readonly string[]): boolean {
  if (!paths.length) return false;
  const r = spawnSync('git', ['--literal-pathspecs', 'ls-tree', '-r', '-z', rev, '--', ...paths], { cwd: workdir, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) return true;
  for (const rec of (r.stdout ?? '').split('\0').filter(Boolean)) {
    const m = /^(\d+) (?:blob|commit) ([0-9a-f]+)\t(.*)$/s.exec(rec);
    if (!m) return true;
    const [, mode, sha] = m;
    if (SPECIAL_MODES.has(mode!)) return true;
    const blob = spawnSync('git', ['cat-file', 'blob', sha!], { cwd: workdir, timeout: 30_000, maxBuffer: 64 });
    const buf = blob.stdout ?? Buffer.alloc(0);
    const read = blob.status === 0 || (blob.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS';
    if (!read || (blob.status !== 0 && buf.length < 2) || buf.subarray(0, 2).toString('latin1') === '#!') return true;
  }
  return false;
}

function hasDocSecretAddition(workdir: string, fromCommit: string, toCommit: string, paths: readonly string[]): boolean {
  if (!paths.length) return false;
  const r = spawnSync(
    'git',
    ['-c', 'core.quotePath=false', '--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '-U0', fromCommit, toCommit, '--', ...paths],
    { cwd: workdir, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 },
  );
  if (r.status !== 0) return true;
  let inHunk = false;
  for (const line of (r.stdout ?? '').split('\n')) {
    if (line.startsWith('diff --git ')) { inHunk = false; continue; }
    if (!inHunk) {
      if (line.startsWith('@@')) inHunk = true;
      continue;
    }
    if (line.startsWith('@@')) continue;
    if (line.startsWith('+')) {
      const added = line.slice(1);
      if (DOC_SECRET_LINE.some(re => re.test(added))) return true;
    }
  }
  return false;
}

/**
 * Determine whether a cleanly bound review tree `recordedTree` may carry forward to `expectedTree`
 * at `head` via the single source of truth in lib/ship-receipt-depth.ts:
 *   - exact tree match (with matching checkout root whenever expectedTree binds one), OR
 *   - clean working tree + resolvable base + reviewed commit on HEAD's first-parent history ahead
 *     of base + only behavior=0 pure base merge (byte-identical PR diff via ownChangeSince /
 *     baseMovedSince), release stamps (including valid post-review changelog_fragments entries when
 *     product_patch_id matches), and/or Step 14.5 plain-docs-only edits (docsChangeSince verdict
 *     === 'plain', excluding DOC_SECRET_LINE credential-printing doc edits, executable/symlink/shebang
 *     paths at either endpoint, bookkeeping tables, unavailable/invalid base policy, and non-stamp
 *     VERSION/agents-digest metadata).
 * Fails closed on any runtime code, test, script, agent Markdown, config, conflict-modified diff,
 * docs claim/secret/numeric edit, spliced hunk without scoped review, dirty tree, or unrelated tree.
 */
export function checkStageTreeCarry(opts: StageTreeCarryInput, reads: CarryReads = { git: new Map() }): StageTreeCarryResult {
  const read = (args: string[]): string | null => {
    const key = args.join('\0'), had = reads.git.get(key);
    if (had !== undefined) return had;
    const out = gitOut(opts.workdir, args);
    reads.git.set(key, out);
    return out;
  };
  if (!opts.workdirClean) return { ok: false, reason: 'dirty_working_tree' };
  const recordedSha = treeSha(opts.recordedTree);
  const expectedSha = treeSha(opts.expectedTree);
  if (!recordedSha || !expectedSha) return { ok: false, reason: 'missing_tree_binding' };
  const recRoot = treeRoot(opts.recordedTree);
  const expRoot = treeRoot(opts.expectedTree);
  if (expRoot && recRoot !== expRoot) return { ok: false, reason: 'tree_root_mismatch' };
  if (recordedSha === expectedSha) return { ok: true, mode: 'exact' };

  const headRef = opts.head?.trim() || 'HEAD';
  const headSha = read(['rev-parse', '--verify', '--quiet', `${headRef}^{commit}`]);
  if (!headSha) return { ok: false, reason: 'head_unreadable' };
  const headTree = read(['rev-parse', '--verify', '--quiet', `${headSha}^{tree}`])?.toLowerCase();
  if (!headTree || headTree !== expectedSha) return { ok: false, reason: 'head_tree_mismatch' };

  const { ref: baseRef, sha: baseSha } = resolveBase(read, opts.base);
  if (!baseSha) return { ok: false, reason: 'base_unreadable' };
  const logOut = read(['log', '--first-parent', '--max-count=200', '--format=%H %T', headSha, `^${baseSha}`]);
  if (!logOut) return { ok: false, reason: 'unrelated_tree' };
  const matchLine = logOut.split('\n').map(l => l.trim().split(' ')).find(([, t]) => t?.toLowerCase() === recordedSha);
  const fromCommit = matchLine?.[0];
  if (!fromCommit) return { ok: false, reason: 'unrelated_tree' };

  const mbFrom = read(['merge-base', baseSha, fromCommit]);
  const mbHead = read(['merge-base', baseSha, headSha]);
  const editNotes = readRuledNotes(opts.workdir, opts.env, opts.branch).filter(n => n.finding.startsWith('edit:'));
  if (!editNotes.length && changedCodeSince(opts.workdir, read, () => (reads.policy ??= loadPolicyAt(opts.workdir, baseSha, baseRef)), { from: fromCommit, head: headSha, mbFrom, mbHead })) return { ok: false, reason: 'non_docs_changed' };

  const moved = baseMovedSince(opts.workdir, fromCommit, headSha, opts.base, opts.scoped ?? []);
  if (!moved) return { ok: false, reason: 'base_diff_unreadable' };
  if (moved.uncovered.length > 0) return { ok: false, reason: `spliced_hunks_unreviewed:${moved.uncovered.join(',')}` };

  const hasBaseMove = Boolean(mbFrom && mbHead && mbFrom !== mbHead);

  const checkPlainDocsGuards = (ownCommit: string, paths: readonly string[], stamps: readonly string[]): { ok: true } | { ok: false; reason: string; allowRuledFallback: boolean } => {
    const checkedPaths = [...new Set([...paths, ...stamps])];
    if (
      hasExecutableOrSpecialPath(opts.workdir, fromCommit, checkedPaths) ||
      hasExecutableOrSpecialPath(opts.workdir, headSha, checkedPaths)
    ) {
      return { ok: false, reason: 'non_docs_changed', allowRuledFallback: true };
    }
    if (hasDocSecretAddition(opts.workdir, fromCommit, ownCommit, checkedPaths)) {
      return { ok: false, reason: 'docs_claim_changed', allowRuledFallback: true };
    }
    if (paths.some(p => p === 'VERSION' || p.startsWith('agents-digest/'))) {
      return { ok: false, reason: 'non_docs_release_metadata', allowRuledFallback: true };
    }
    if (paths.length > 0) {
      const load = loadPolicyAt(opts.workdir, baseSha, baseRef);
      if (isUnavailable(load)) return { ok: false, reason: 'base_policy_unavailable', allowRuledFallback: false };
      if (load.errors.length > 0) return { ok: false, reason: 'base_policy_invalid', allowRuledFallback: false };
      if (load.policy.bookkeeping.length > 0 && paths.some(p => matchesAny(load.policy.bookkeeping, p))) {
        return { ok: false, reason: 'bookkeeping_path_changed', allowRuledFallback: true };
      }
    }
    return { ok: true };
  };

  const tryRuledEdits = (): StageTreeCarryResult | null => {
    if (!editNotes.length) return null;
    let excluded: ReadonlySet<string> | undefined;
    const policyLoad = loadPolicyAt(opts.workdir, baseSha, baseRef);
    if (!isUnavailable(policyLoad) && policyLoad.errors.length === 0 && policyLoad.policy.review_exclude_paths.length > 0) {
      const reviewAt = receiptReviewAtHead(opts.workdir, opts.base, BIN_DIR, headSha, [], { env: opts.env, useCommitGateScan: true });
      if (reviewAt.exclude.state === 'active') excluded = reviewAt.exclude.excluded;
    }
    const ruledRes = ruledEditsSince(opts.workdir, fromCommit, headSha, opts.base, moved.carried, excluded, { env: opts.env, branch: opts.branch, allowDocsClaim: true });
    if (!ruledRes || ruledRes.ruled.length === 0) return null;
    if (ruledRes.unruled.length > 0) {
      const ruledPaths = ruledRes.ruled.map(n => n.finding.slice('edit:'.length));
      const skipAll = [...moved.carried, ...(excluded ?? []), ...ruledPaths];
      const unruledChange = docsChangeSince(opts.workdir, fromCommit, headSha, opts.base, skipAll);
      if (!unruledChange || unruledChange.verdict !== 'plain') return null;
      const unruledOwn = ownChangeSince(opts.workdir, opts.base, fromCommit, headSha, skipAll);
      if (!unruledOwn) return null;
      if (!checkPlainDocsGuards(unruledOwn, unruledChange.paths, unruledChange.stamps).ok) return null;
    }
    if (opts.readerRole === 'targeted' && !opts.targetedAtHead) {
      const prClasses = targetedClassesAtHead(opts.workdir, baseRef, headSha, excluded, opts.env);
      const deltaClasses = targetedClassesSince(opts.workdir, fromCommit, headSha, opts.base, excluded, moved.carried, opts.env);
      const deltaDocsClaim = hasDocsClaimSince(opts.workdir, fromCommit, headSha, opts.base, moved.carried, excluded);
      if (!prClasses || !deltaClasses) return null;
      const neededDelta = deltaClasses.filter(c => prClasses.includes(c));
      if (neededDelta.length > 0 || (deltaDocsClaim && prClasses.length > 0)) return null;
    }
    return { ok: true, mode: 'ruled_edits', fromCommit, docsPaths: [], carriedPaths: moved.carried };
  };

  const change = docsChangeSince(opts.workdir, fromCommit, headSha, opts.base, moved.carried);
  const own = ownChangeSince(opts.workdir, opts.base, fromCommit, headSha, moved.carried);
  if (!change) {
    if (!hasBaseMove || !own) return tryRuledEdits() ?? { ok: false, reason: 'delta_unreadable' };
    const ownTree = gitOut(opts.workdir, ['rev-parse', '--verify', '--quiet', `${own}^{tree}`])?.toLowerCase();
    if (!ownTree || ownTree !== recordedSha) return tryRuledEdits() ?? { ok: false, reason: 'non_docs_changed' };
    return { ok: true, mode: 'base_merge', fromCommit, docsPaths: [], carriedPaths: moved.carried };
  }
  if (change.verdict !== 'plain') {
    return tryRuledEdits() ?? { ok: false, reason: change.verdict === 'claim' ? 'docs_claim_changed' : 'non_docs_changed' };
  }
  if (!own) return { ok: false, reason: 'delta_unreadable' };
  const guard = checkPlainDocsGuards(own, change.paths, change.stamps);
  if (!guard.ok) {
    return (guard.allowRuledFallback ? tryRuledEdits() : null) ?? { ok: false, reason: guard.reason };
  }

  const hasPlainDocs = change.paths.length > 0 || change.stamps.length > 0;
  if (!hasBaseMove && !hasPlainDocs && moved.carried.length === 0) {
    return tryRuledEdits() ?? { ok: false, reason: 'unexplained_tree_change' };
  }
  const mode: Exclude<StageTreeCarryMode, 'exact'> =
    hasBaseMove && hasPlainDocs ? 'base_merge_and_plain_docs'
      : hasBaseMove ? 'base_merge'
        : 'plain_docs';
  return { ok: true, mode, fromCommit, docsPaths: change.paths, carriedPaths: moved.carried };
}

/** Build a StageTreeCarryContext wired to checkStageTreeCarry, memoized per (recordedTree, expectedTree, workdirClean, targetedRole). */
export function stageTreeCarry(opts: Omit<StageTreeCarryContext, 'checkCarry'>): StageTreeCarryContext {
  const cache = new Map<string, StageTreeCarryResult>();
  return {
    ...opts,
    checkCarry(input) {
      const roleKey = input.readerRole === 'targeted' ? 'targeted' : '';
      const key = `${input.recordedTree ?? ''}\0${input.expectedTree ?? ''}\0${input.workdirClean ? '1' : '0'}\0${roleKey}`;
      const hit = cache.get(key);
      if (hit) return hit;
      const res = checkStageTreeCarry(input);
      cache.set(key, res);
      return res;
    },
  };
}
