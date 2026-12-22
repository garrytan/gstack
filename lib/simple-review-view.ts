/**
 * simple-review-view: what lib/simple-review.ts reviews. The branch's exact
 * commit and tree, the files it changes against the base, and whether any of
 * them is risky enough to need a second reviewer.
 */
import { createHash } from 'node:crypto';
import { isAuthPath } from './diff-scope';
import { AGENT_SKILL_PROMPT_PATH, matchRisk, PROSE_PATH, tokens } from './review-risk';
import { resolveBaseBranch } from './ship-policy';
import { loadPolicyAt } from './ship-policy-at';
import { spawnSync } from './spawn-sync';

export interface View {
  branch: string; base: string; mergeBase: string; commit: string; tree: string; clean: boolean;
  files: string[];
  /** The files that are neither tests nor prose: a new one here needs a full review, not a recheck. */
  product: string[];
  /** Why this diff needs a second reviewer from another model family; empty when it does not. */
  risk: string[];
  /** Files the base branch's policy marks as generated or data. Named to the reviewer, never hidden. */
  excluded: string[];
}

export const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const TEST_PATH = /(^|\/)(tests?|__tests__|testdata)\/|\.(test|spec)\.[a-z]+$|_(test|spec)\.(go|py|rb|exs?)$|(^|\/)test_[^/]+\.py$/i;
const RELEASE_PATH = /(^|\/)\.(github|gstack|circleci|buildkite)\/|(^|\/)\.gitlab-ci\.yml$/;
const RELEASE_TOKENS = ['ship', 'release', 'deploy', 'publish', 'gate', 'pregate', 'review', 'approval', 'approvals'];
const SECOND_REVIEWER_RISKS = new Set(['money', 'auth', 'secret', 'security', 'data', 'policy']);

export function git(cwd: string, args: readonly string[]): string {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', timeout: 120_000, maxBuffer: 512 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr ?? '').trim().split('\n')[0] || 'no detail'}`);
  return r.stdout;
}
const names = (cwd: string, args: readonly string[]) => git(cwd, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', ...args]).split('\0').filter(Boolean);
const isProduct = (p: string) => RELEASE_PATH.test(p) || (!TEST_PATH.test(p) && (!PROSE_PATH.test(p) || AGENT_SKILL_PROMPT_PATH.test(p)));

export function isAncestor(cwd: string, older: string, newer: string): boolean {
  const r = spawnSync('git', ['merge-base', '--is-ancestor', older, newer], { cwd, encoding: 'utf8', timeout: 30_000 });
  return r.status === 0;
}

/** The tree git gets from merging `base` into `commit` with no conflict; null on a conflict or when git cannot say. */
export function mergedTree(cwd: string, commit: string, base: string): string | null {
  const r = spawnSync('git', ['merge-tree', '--write-tree', '--no-messages', commit, base], { cwd, encoding: 'utf8', timeout: 60_000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

function changedLines(cwd: string, from: string, to: string, paths: readonly string[]) {
  const added: Record<string, string[]> = {}, removed: Record<string, string[]> = {};
  for (const p of paths) { added[p] = []; removed[p] = []; }
  let file = '', inHunk = false;
  for (const line of git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--text', '-U0', '--src-prefix=a/', '--dst-prefix=b/', from, to]).split('\n')) {
    if (line.startsWith('diff --git ')) { inHunk = false; file = ''; continue; }
    if (line.startsWith('@@ ')) {
      if (!added[file]) throw new Error('a changed file could not be matched to its lines');
      inHunk = true;
    } else if (!inHunk) {
      const m = /^(?:---|\+\+\+) [ab]\/(.*?)\t?$/.exec(line);
      if (m) file = m[1]!;
    } else if (line[0] === '+') added[file]!.push(line.slice(1));
    else if (line[0] === '-') removed[file]!.push(line.slice(1));
  }
  return { added, removed };
}

/** Risk classes of the product files among `paths` that changed from `from` to `to`. A classifier that fails says so, which counts as risky. */
export function riskOf(cwd: string, from: string, to: string, paths: readonly string[], riskPaths: readonly string[]): string[] {
  try {
    const product = paths.filter(isProduct);
    const { added, removed } = changedLines(cwd, from, to, names(cwd, [from, to]));
    const flagged = new Set(riskPaths.length ? names(cwd, [from, to, '--', ...riskPaths.map(p => `:(top,glob)${p}`)]) : []);
    const hits = matchRisk({ codePaths: product, added, removed, scopeAuth: product.some(isAuthPath), isRiskPath: p => flagged.has(p) });
    const why = [...hits].filter(([c]) => SECOND_REVIEWER_RISKS.has(c)).map(([c, reason]) => `${c}: ${reason}`);
    const release = product.find(p => RELEASE_PATH.test(p) || tokens(p).some(t => RELEASE_TOKENS.includes(t)));
    return release ? [...why, `release gate: ${release}`] : why;
  } catch (e) {
    return [`could not classify, so treated as risky: ${(e as Error).message}`];
  }
}

export function basePolicy(cwd: string, mergeBase: string, base: string): { excludes: string[]; riskPaths: string[] } {
  const load = loadPolicyAt(cwd, mergeBase, `origin/${base}`);
  if ('unavailable' in load) throw new Error(`the base branch's policy could not be read: ${load.detail}`);
  if (load.errors.length) throw new Error(`the base branch's policy is invalid: ${load.errors[0]!.message}`);
  return { excludes: load.policy.review_exclude_paths, riskPaths: load.policy.review.risk_paths };
}

export function readView(cwd: string, baseArg?: string): View {
  const branch = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  if (branch === 'HEAD') throw new Error('check out a branch first');
  const base = resolveBaseBranch(cwd, baseArg);
  const commit = git(cwd, ['rev-parse', 'HEAD']).trim();
  const mergeBase = git(cwd, ['merge-base', `origin/${base}`, commit]).trim();
  const files = names(cwd, [mergeBase, commit]);
  const { excludes, riskPaths } = basePolicy(cwd, mergeBase, base);
  return {
    branch, base, mergeBase, commit, files,
    tree: git(cwd, ['rev-parse', 'HEAD^{tree}']).trim(),
    clean: git(cwd, ['status', '--porcelain', '--untracked-files=normal']).trim() === '',
    product: files.filter(isProduct),
    risk: riskOf(cwd, mergeBase, commit, files, riskPaths),
    excluded: excludes.length ? names(cwd, [mergeBase, commit, '--', ...excludes.map(p => `:(top,glob)${p}`)]) : [],
  };
}
