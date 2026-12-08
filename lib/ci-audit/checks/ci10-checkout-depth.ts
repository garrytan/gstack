import type { CheckSummary, Finding } from '../types';
import type { WorkflowJob } from '../yaml';
import type { StaticCheckContext } from './ci01-premium-labels';
import { isPrGatingJob } from './pr-scope';

const FULL_BLOB_CONSUMER_RE = /\b(?:gstack-ci-audit\s+diff|gitleaks|trufflehog|GIT_NO_LAZY_FETCH\s*=\s*1|git\s+(?:cat-file|ls-tree|blame)|git\s+(?:rev-list|log)\s+[^\n]*--all|semantic-release|changeset)\b/i;

function isCheckoutAction(uses: string | undefined): boolean {
  if (!uses) return false;
  return uses.trim().split('@')[0]!.toLowerCase() === 'actions/checkout';
}

function isFullFetchDepth(raw: unknown): boolean {
  if (raw === 0) return true;
  if (typeof raw === 'string' && raw.trim() === '0') return true;
  return false;
}

function hasPartialCloneFilter(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const f = raw.trim().toLowerCase();
  return f.includes('blob:none') || f.includes('tree:0');
}

function detectOfflineBlobConsumer(job: WorkflowJob): string | null {
  for (const step of job.steps) {
    const hay = [
      step.uses ?? '',
      step.run ?? '',
      step.env ? JSON.stringify(step.env) : '',
      step.with ? JSON.stringify(step.with) : '',
    ].join('\n');
    const m = hay.match(FULL_BLOB_CONSUMER_RE);
    if (m) return m[0]!;
  }
  return null;
}

/** CI-10 (static): full git history checkout (fetch-depth: 0) on PR-gating jobs. */
export function runCi10Static(ctx: StaticCheckContext): { summary: CheckSummary; findings: Finding[] } {
  const findings: Finding[] = [];
  let sawPrCheckout = false;

  for (const wf of ctx.workflows) {
    for (const job of Object.values(wf.jobs)) {
      if (!isPrGatingJob(wf, job)) continue;
      const blobConsumer = detectOfflineBlobConsumer(job);

      for (const step of job.steps) {
        if (!isCheckoutAction(step.uses)) continue;
        sawPrCheckout = true;
        if (!isFullFetchDepth(step.with?.['fetch-depth'])) continue;
        if (hasPartialCloneFilter(step.with?.filter)) continue;

        if (blobConsumer) {
          findings.push({
            id: 'CI-10',
            fingerprint: `CI-10:${wf.file}:jobs.${job.id}:${step.stableId}`,
            severity: 'info',
            status: 'open',
            category: 'checkout-depth',
            title: `Full checkout (fetch-depth: 0) in PR job "${job.id}" with offline blob reader (${blobConsumer})`,
            file: wf.file,
            key_path: `jobs.${job.id}.steps[${step.index}].with.fetch-depth`,
            line: step.line ?? job.line,
            evidence: `${step.uses} sets fetch-depth: 0 on a PR-gating job that invokes "${blobConsumer}".`,
            recommendation: 'Prefer fetch-depth: 1 plus an explicit single-ref base fetch (`git fetch --no-tags --depth=1 origin "refs/heads/${GITHUB_BASE_REF}:refs/remotes/origin/${GITHUB_BASE_REF}"`) rather than filter: blob:none (partial clones break offline blob readers under GIT_NO_LAZY_FETCH=1).',
          });
        } else {
          findings.push({
            id: 'CI-10',
            fingerprint: `CI-10:${wf.file}:jobs.${job.id}:${step.stableId}`,
            severity: 'medium',
            status: 'open',
            category: 'checkout-depth',
            title: `Full git history checkout (fetch-depth: 0) on PR-gating job "${job.id}"`,
            file: wf.file,
            key_path: `jobs.${job.id}.steps[${step.index}].with.fetch-depth`,
            line: step.line ?? job.line,
            evidence: `${step.uses} clones full commit history (fetch-depth: 0) without a partial-clone filter on PR-gating job "${job.id}".`,
            recommendation: 'Use fetch-depth: 1 (default) or fetch-depth: 2 for PR diffs. If commit graph metadata is needed, add filter: blob:none; if base-commit file contents are needed offline, use fetch-depth: 1 with a single-ref `git fetch --no-tags --depth=1` of the base branch.',
          });
        }
      }
    }
  }

  return {
    summary: {
      id: 'CI-10',
      status: !sawPrCheckout ? 'not_applicable' : findings.length > 0 ? 'findings' : 'pass',
      findings_count: findings.length,
      note: !sawPrCheckout ? 'No PR-gating actions/checkout steps found.' : undefined,
    },
    findings,
  };
}
