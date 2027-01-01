import type { StaticCheckContext } from './checks/ci01-premium-labels';
import { ci15ThrowawayDatabase } from './checks/ci15-throwaway-database';
import { ci16ImageBuild } from './checks/ci16-image-build';
import { ci17CachedInstall } from './checks/ci17-cached-install';
import { ci18DefaultPush } from './checks/ci18-default-push';
import { ci19EventJobs } from './checks/ci19-event-jobs';
import { ci20PrOnlyCache } from './checks/ci20-pr-only-cache';
import { collectRunEvidence, type LeadCheck, type RunEvidence } from './checks/lead-support';
import type { HistoryJob, HistoryRun } from '../github-actions-history';
import { compareAscii, type DiscoveredSources } from './sources';
import type { Lead } from './types';

/** To take a check out, delete its line here, its file and its id in ORDERED_CHECK_IDS. */
export const LEAD_CHECKS: readonly LeadCheck[] = [
  ci15ThrowawayDatabase,
  ci16ImageBuild,
  ci17CachedInstall,
  ci18DefaultPush,
  ci19EventJobs,
  ci20PrOnlyCache,
];

function rank(lead: Lead): number {
  if (!lead.measured) return 1;
  return lead.measured.worth_trying ? 0 : 2;
}

/** Find speed leads, and measure them when sampled runs are given. Measured costs come first. */
export function collectLeads(ctx: StaticCheckContext, evidence?: RunEvidence, repoScope?: string): Lead[] {
  const byFingerprint = new Map<string, Lead>();
  for (const check of LEAD_CHECKS) {
    for (const lead of check.find?.(ctx) ?? []) {
      const measured = evidence && check.measure ? check.measure(lead, evidence, ctx) : null;
      byFingerprint.set(lead.fingerprint, measured
        ? { ...lead, measured, severity: measured.worth_trying ? 'medium' : 'low', status: measured.worth_trying ? 'open' : 'candidate' }
        : lead);
    }
    if (evidence) for (const lead of check.findInRuns?.(ctx, evidence) ?? []) byFingerprint.set(lead.fingerprint, lead);
  }
  const leads = [...byFingerprint.values()].map((lead) => (repoScope
    ? { ...lead, fingerprint: lead.fingerprint.replace(':', `:${repoScope}:`) }
    : lead));
  return leads.sort((a, b) =>
    rank(a) - rank(b)
    || (a.measured && b.measured && a.measured.unit === b.measured.unit ? b.measured.value - a.measured.value : 0)
    || compareAscii(a.fingerprint, b.fingerprint));
}

export function collectRunLeads(
  ctx: StaticCheckContext,
  collected: { sources: DiscoveredSources; runs: HistoryRun[]; jobsByRunAttempt: Map<string, HistoryJob[]> },
  repoScope?: string,
): Lead[] {
  return collectLeads(ctx, collectRunEvidence({ ...collected, workflows: collected.sources.workflows }), repoScope);
}
