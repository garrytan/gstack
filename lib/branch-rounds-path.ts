/** Where a branch's recorded review rounds live. Kept free of the round logic so gstack-review-log can find them without loading the ship code. */
import * as path from 'node:path';
import { branchKey, type Env } from './approval-record';
import { readVersionedSlugCache, sanitizeSlug } from './bin-context';
import { remoteSlug } from './remote-identity';
import { spawnSync } from './spawn-sync';
import { resolveStateRoot } from './state-root';

function git(cwd: string, args: string[]): string | null {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 });
  return r.status === 0 ? (r.stdout ?? '').trim() : null;
}

const sanitizeReviewBranch = (branch: string) => sanitizeSlug(branch.replace(/\//g, '-')) || 'unknown';

export function resolveSlug(cwd: string, env: Env): string {
  const envSlug = sanitizeSlug((env.GSTACK_PROJECT_SLUG || '').trim());
  if (envSlug && envSlug !== '.' && envSlug !== '..') return envSlug;
  const cached = readVersionedSlugCache(resolveStateRoot(env), cwd, { scope: 'repository' });
  if (cached && cached !== '.' && cached !== '..') return cached;
  const origin = git(cwd, ['remote', 'get-url', 'origin']);
  if (origin) {
    const rs = remoteSlug(origin);
    if (rs && rs !== '.' && rs !== '..' && !rs.includes('/')) return rs;
  }
  const common = git(cwd, ['rev-parse', '--git-common-dir']);
  if (common) {
    const absCommon = path.resolve(cwd, common);
    if (path.basename(absCommon) === '.git') {
      const base = sanitizeSlug(path.basename(path.dirname(absCommon)));
      if (base && base !== '.' && base !== '..') return base;
    }
  }
  const top = git(cwd, ['rev-parse', '--show-toplevel']) || cwd;
  return sanitizeSlug(path.basename(top)) || 'unknown';
}

export function resolveBranchName(cwd: string, explicitBranch?: string): string {
  if (explicitBranch?.trim()) return explicitBranch.trim();
  const sym = git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (sym) return sym;
  const head = git(cwd, ['rev-parse', 'HEAD']);
  return head ? `detached-${head.slice(0, 12).toLowerCase()}` : 'unknown';
}

export function branchRoundsPath(cwd: string, env: Env = process.env, explicitBranch?: string) {
  const stateRoot = resolveStateRoot(env);
  const slug = resolveSlug(cwd, env);
  const branch = resolveBranchName(cwd, explicitBranch);
  const file = path.join(stateRoot, 'projects', slug, 'review-rounds', `${branchKey(branch)}.json`);
  const reviewLog = path.join(stateRoot, 'projects', slug, `${sanitizeReviewBranch(branch)}-reviews.jsonl`);
  return { file, reviewLog, branch, slug };
}
