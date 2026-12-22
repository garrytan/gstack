/** Where a branch's recorded review rounds live. Kept free of the round logic so gstack-review-log can find them without loading the ship code. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { branchKey, type Env } from './approval-record';
import { readVersionedSlugCache, sanitizeSlug } from './bin-context';
import { isAuthoritativeForChannel } from './lab-provenance';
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

export interface RecordedPass { pass_id?: string; out?: string; ledger?: string; started_at?: string }
/** Every review pass and second-opinion slot the branch's rounds file records for this channel; none when it has no file, and it throws when the file can't be read. */
export function recordedPasses(file: string, env: Env): RecordedPass[] {
  if (!fs.existsSync(file)) return [];
  const rounds = JSON.parse(fs.readFileSync(file, 'utf8'));
  return [...rounds.rounds, ...(rounds.voice_slots ?? [])].filter(p => isAuthoritativeForChannel(p, env));
}
/** The newest recorded pass kept in a directory of this name, else given this pass id, started by `before` when given; every /ship run starts again at `p1`. */
export function passNamed(passes: readonly RecordedPass[], passDir: string, before?: string): RecordedPass | undefined {
  const inTime = passes.filter(p => p.out && (!before || String(p.started_at ?? '') <= before)), inDir = inTime.filter(p => path.basename(p.out!) === passDir);
  return (inDir.length ? inDir : inTime.filter(p => p.pass_id === passDir))
    .sort((a, b) => String(a.started_at ?? '').localeCompare(String(b.started_at ?? ''))).at(-1);
}
