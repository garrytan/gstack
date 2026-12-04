import type { CheckSummary, Finding } from '../types';
import type { StaticCheckContext } from './ci01-premium-labels';

const ALWAYS_VOLATILE_RE = /github\.(?:run_id|run_number|run_attempt)|\$\(\s*date\b|date\s+\+/i;
const SHA_RE = /github\.sha\b/i;

function isCacheWriteAction(uses: string | undefined): boolean {
  if (!uses) return false;
  const action = uses.trim().split('@')[0]!.toLowerCase();
  if (action === 'actions/cache/restore') return false;
  return action === 'actions/cache' || action === 'actions/cache/save';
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

        if (ALWAYS_VOLATILE_RE.test(rawKey)) {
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
            evidence: `${step.uses} writes cache key "${rawKey.trim()}" containing a unique per-run token (run_id/run_number/run_attempt/timestamp).`,
            recommendation: 'Key caches on content hashes such as hashFiles("bun.lock") or lockfile versions; use workflow artifacts for single-run handoffs.',
          });
        } else if (SHA_RE.test(rawKey) && !/hashFiles\s*\(/i.test(rawKey)) {
          findings.push({
            id: 'CI-03c',
            fingerprint: `CI-03c:${wf.file}:jobs.${job.id}:${step.stableId}`,
            severity: 'medium',
            status: 'open',
            category: 'cache-churn',
            title: `Commit-SHA cache key without content hash in job "${job.id}"`,
            file: wf.file,
            key_path: `jobs.${job.id}.steps[${step.index}].with.key`,
            line: step.line,
            evidence: `${step.uses} writes cache key "${rawKey.trim()}" keyed on github.sha without hashFiles(), causing cache churn on every commit.`,
            recommendation: 'Key caches on lockfile/dependency hashes via hashFiles() rather than github.sha.',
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
