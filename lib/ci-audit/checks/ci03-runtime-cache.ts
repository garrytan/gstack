import type { HistoryCacheEntry } from '../../github-actions-history';
import type { JobAttemptMetric } from '../github';
import type { CheckSummary, Finding, ResolvedThresholds } from '../types';

const CACHE_QUOTA_BYTES = 10 * 1024 * 1024 * 1024;
const MIN_REUSE_ELIGIBLE_RUNS = 5;

/** CI-03a (runtime): CI-reuse hit rate (<70% across configured reuse_jobs). Returns not_applicable when repo has no reuse jobs. */
export function runCi03aReuseHitRate(
  repo: string,
  jobMetrics: JobAttemptMetric[],
  reuseJobs: string[],
  thresholds: ResolvedThresholds,
): { summary: CheckSummary; findings: Finding[] } {
  const reuseSet = new Set(reuseJobs.map((j) => j.toLowerCase()));
  const reuseByWf = new Map<string, { total: number; hits: number }>();

  for (const m of jobMetrics) {
    if (!reuseSet.has(m.jobName.toLowerCase())) continue;
    const slot = reuseByWf.get(m.workflowPath) ?? { total: 0, hits: 0 };
    slot.total += m.weight;
    if (m.conclusion === 'success') slot.hits += m.weight;
    reuseByWf.set(m.workflowPath, slot);
  }

  if (reuseByWf.size === 0) {
    return {
      summary: {
        id: 'CI-03a',
        status: 'not_applicable',
        findings_count: 0,
        note: `No jobs matching reuse_jobs [${reuseJobs.join(', ')}] observed in sampled runs.`,
      },
      findings: [],
    };
  }

  const findings: Finding[] = [];
  for (const [wfPath, slot] of [...reuseByWf.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (slot.total < MIN_REUSE_ELIGIBLE_RUNS) continue;
    const hitPct = (slot.hits / slot.total) * 100;
    if (hitPct >= thresholds.reuse_hit_rate_min_pct) continue;

    findings.push({
      id: 'CI-03a',
      fingerprint: `CI-03a:${repo}:${wfPath}:reuse-hit-rate`,
      severity: hitPct < 40 ? 'high' : 'medium',
      status: 'open',
      category: 'ci-reuse',
      title: `Low CI reuse hit rate (${hitPct.toFixed(1)}% < ${thresholds.reuse_hit_rate_min_pct}%) in "${wfPath}"`,
      file: wfPath,
      key_path: `workflow:${wfPath}:reuse`,
      evidence: `Reuse job(s) [${reuseJobs.join(', ')}] succeeded in ${slot.hits.toFixed(1)} of ${slot.total.toFixed(1)} eligible runs (${hitPct.toFixed(1)}%).`,
      recommendation: 'Inspect why post-merge or re-triggered runs miss CI reuse (cache eviction, volatile keys, or non-deterministic tree inputs).',
    });
  }

  return {
    summary: {
      id: 'CI-03a',
      status: findings.length > 0 ? 'findings' : 'pass',
      findings_count: findings.length,
    },
    findings,
  };
}

/** CI-03b (runtime): Actions cache quota pressure (>=85% of 10 GB) or unaccessed churn (>40% stale entries). */
export function runCi03bCacheChurn(
  repo: string,
  caches: HistoryCacheEntry[],
  thresholds: ResolvedThresholds,
  nowIso: string,
): { summary: CheckSummary; findings: Finding[] } {
  if (caches.length === 0) {
    return {
      summary: { id: 'CI-03b', status: 'pass', findings_count: 0, note: 'No active Actions cache entries.' },
      findings: [],
    };
  }

  const nowMs = Date.parse(nowIso);
  let totalBytes = 0;
  let unaccessedBytes = 0;
  let unaccessedCount = 0;

  for (const c of caches) {
    totalBytes += c.size_in_bytes;
    const createdMs = Date.parse(c.created_at);
    const accessedMs = Date.parse(c.last_accessed_at);
    const olderThan1d = Number.isFinite(nowMs) && Number.isFinite(createdMs) && (nowMs - createdMs) >= 86_400_000;
    const neverReaccessed = olderThan1d && (!Number.isFinite(accessedMs) || Math.abs(accessedMs - createdMs) <= 60_000);
    if (neverReaccessed) {
      unaccessedBytes += c.size_in_bytes;
      unaccessedCount++;
    }
  }

  const quotaPct = (totalBytes / CACHE_QUOTA_BYTES) * 100;
  const unaccessedPct = totalBytes > 0 ? (unaccessedBytes / totalBytes) * 100 : 0;
  const totalGb = totalBytes / (1024 * 1024 * 1024);
  const findings: Finding[] = [];

  if (quotaPct >= thresholds.cache_quota_max_pct) {
    findings.push({
      id: 'CI-03b',
      fingerprint: `CI-03b:${repo}:cache-quota`,
      severity: quotaPct >= 95 ? 'high' : 'medium',
      status: 'open',
      category: 'cache-churn',
      title: `Actions cache usage at ${quotaPct.toFixed(1)}% of 10 GB quota (${totalGb.toFixed(2)} GB)`,
      file: '.github/workflows',
      key_path: 'actions:caches:quota',
      evidence: `${caches.length} cache entries consume ${totalGb.toFixed(2)} GB (${quotaPct.toFixed(1)}% >= ${thresholds.cache_quota_max_pct}% threshold), risking LRU eviction churn.`,
      recommendation: 'Prune stale branch caches, stabilize cache keys with hashFiles(), and move single-run handoffs to workflow artifacts.',
    });
  }

  if (unaccessedPct > thresholds.cache_unaccessed_max_pct && unaccessedBytes >= 50 * 1024 * 1024) {
    findings.push({
      id: 'CI-03b',
      fingerprint: `CI-03b:${repo}:cache-unaccessed`,
      severity: 'medium',
      status: 'open',
      category: 'cache-churn',
      title: `${unaccessedPct.toFixed(1)}% of cached bytes (${unaccessedCount} entries) never re-accessed`,
      file: '.github/workflows',
      key_path: 'actions:caches:unaccessed',
      evidence: `${unaccessedCount} cache entries older than 24h (${(unaccessedBytes / (1024 * 1024)).toFixed(1)} MB / ${unaccessedPct.toFixed(1)}% of total) were never read after creation.`,
      recommendation: 'Remove per-run or commit-SHA cache keys so written caches are actually reused across runs.',
    });
  }

  return {
    summary: {
      id: 'CI-03b',
      status: findings.length > 0 ? 'findings' : 'pass',
      findings_count: findings.length,
      note: `${caches.length} cache entries (${totalGb.toFixed(2)} GB / ${quotaPct.toFixed(1)}% of 10 GB quota).`,
    },
    findings,
  };
}
