import type { CheckSummary, Finding } from '../types';
import type { StaticCheckContext } from './ci01-premium-labels';

const EXPR_BLOCK_RE = /\$\{\{([\s\S]*?)\}\}/g;
const ALWAYS_VOLATILE_EXPR_RE = /\bgithub\.(?:run_id|run_number|run_attempt)\b/i;
const SHA_EXPR_RE = /\bgithub\.sha\b/i;
const HASH_FILES_RE = /\bhashFiles\s*\(/i;

function isCacheWriteAction(uses: string | undefined): boolean {
  if (!uses) return false;
  const action = uses.trim().split('@')[0]!.toLowerCase();
  if (action === 'actions/cache/restore') return false;
  return action === 'actions/cache' || action === 'actions/cache/save';
}

function classifyCacheKeyVolatility(rawKey: string): 'always_volatile' | 'commit_sha' | 'stable' {
  let hasCommitSha = false;
  for (const m of rawKey.matchAll(EXPR_BLOCK_RE)) {
    const expr = (m[1] ?? '').trim();
    if (!expr) continue;
    if (ALWAYS_VOLATILE_EXPR_RE.test(expr)) {
      const branches = expr.split('||');
      const primary = branches[0] ?? '';
      if (ALWAYS_VOLATILE_EXPR_RE.test(primary) || !HASH_FILES_RE.test(primary)) {
        return 'always_volatile';
      }
    }
    if (SHA_EXPR_RE.test(expr)) {
      const branches = expr.split('||');
      const primary = branches[0] ?? '';
      // hashFiles(...) || github.sha only falls back when no lockfile matched;
      // any other use (including separate ${{ github.sha }} next to hashFiles()) busts every commit.
      if (SHA_EXPR_RE.test(primary) || !HASH_FILES_RE.test(primary)) {
        hasCommitSha = true;
      }
    }
  }
  return hasCommitSha ? 'commit_sha' : 'stable';
}

/** CI-03c (static): volatile cache keys that churn the 10 GB Actions cache quota every run. */
export function runCi03cStatic(ctx: StaticCheckContext): { summary: CheckSummary; findings: Finding[] } {
  const findings: Finding[] = [];
  let sawCacheStep = false;

  for (const wf of ctx.workflows) {
    for (const job of Object.values(wf.jobs)) {
      for (const step of job.steps) {
        if (!isCacheWriteAction(step.uses)) continue;
        sawCacheStep = true;
        const rawKey = step.with?.key;
        if (typeof rawKey !== 'string' || !rawKey.trim()) continue;

        const kind = classifyCacheKeyVolatility(rawKey);
        if (kind === 'always_volatile') {
          findings.push({
            id: 'CI-03c',
            fingerprint: `CI-03c:${wf.file}:jobs.${job.id}:${step.stableId}`,
            severity: 'high',
            status: 'open',
            category: 'cache-churn',
            title: `Per-run volatile cache key in job "${job.id}"`,
            file: wf.file,
            key_path: `jobs.${job.id}.steps[${step.index}].with.key`,
            line: step.line,
            evidence: `${step.uses} writes cache key "${rawKey.trim()}" containing a unique per-run expression token (run_id/run_number/run_attempt).`,
            recommendation: 'Key caches on content hashes such as hashFiles("bun.lock") or lockfile versions; use workflow artifacts for single-run handoffs.',
          });
        } else if (kind === 'commit_sha') {
          findings.push({
            id: 'CI-03c',
            fingerprint: `CI-03c:${wf.file}:jobs.${job.id}:${step.stableId}`,
            severity: 'medium',
            status: 'open',
            category: 'cache-churn',
            title: `Commit-SHA cache key busts cache every commit in job "${job.id}"`,
            file: wf.file,
            key_path: `jobs.${job.id}.steps[${step.index}].with.key`,
            line: step.line,
            evidence: `${step.uses} writes cache key "${rawKey.trim()}" incorporating github.sha, creating a fresh cache entry on every commit.`,
            recommendation: 'Key caches on lockfile/dependency hashes via hashFiles() without appending github.sha.',
          });
        }
      }
    }
  }

  return {
    summary: {
      id: 'CI-03c',
      status: !sawCacheStep ? 'not_applicable' : findings.length > 0 ? 'findings' : 'pass',
      findings_count: findings.length,
      note: !sawCacheStep ? 'No actions/cache write steps found.' : undefined,
    },
    findings,
  };
}
