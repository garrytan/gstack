import { compareAscii } from '../sources';
import { SEVERITY_RANK, type CheckSummary, type Finding } from '../types';
import { runCi01Static, type StaticCheckContext } from './ci01-premium-labels';
import { runCi03cStatic } from './ci03c-volatile-cache';
import { runCi04Static } from './ci04-soak-paid-runner';
import { runCi05Static } from './ci05-free-runner-candidates';
import { runCi06Static } from './ci06-concurrency';
import { runCi08Static } from './ci08-cost-scripts';
import { runCi09aStatic, runCi09cStatic } from './ci09-ephemeral-vms';
import { runCi10Static } from './ci10-checkout-depth';
import { runCi11Static } from './ci11-timeout';
import { runCi12Static } from './ci12-serialized-dag';
import { runCi14Static } from './ci14-cache-static';

export interface StaticSuiteOptions {
  /** Include CI-05 static candidate inventory (used by static/diff, replaced by verified runtime CI-05 in run). */
  includeCi05Static?: boolean;
  /** Include CI-08 and CI-09a local script checks (false for remote-only repos without a local checkout). */
  includeLocalScripts?: boolean;
  /** Optional repo slug used to scope fingerprints in multi-repo fleet rollups to prevent cross-repo collisions. */
  repoScope?: string;
}

function scopeFindingFingerprint(f: Finding, repoScope: string | undefined): Finding {
  if (!repoScope) return f;
  const idx = f.fingerprint.indexOf(':');
  if (idx < 0) return { ...f, fingerprint: `${repoScope}:${f.fingerprint}` };
  const prefix = f.fingerprint.slice(0, idx);
  const rest = f.fingerprint.slice(idx + 1);
  if (rest.startsWith(`${repoScope}:`)) return f;
  return { ...f, fingerprint: `${prefix}:${repoScope}:${rest}` };
}

/**
 * Single unified static check suite invoked by static, diff, run, run --offline, and speed.
 * Omits runtime-only CI-13 from static/diff summaries (matching CI-00/CI-02/CI-03a/CI-07).
 */
export function runStaticCheckSuite(
  ctx: StaticCheckContext,
  opts: StaticSuiteOptions = {},
): {
  checks: CheckSummary[];
  findings: Finding[];
  ci04Findings: Finding[];
  ci14Findings: Finding[];
} {
  const includeLocalScripts = opts.includeLocalScripts ?? true;
  const includeCi05Static = opts.includeCi05Static ?? true;

  const c1 = runCi01Static(ctx);
  const c3c = runCi03cStatic(ctx);
  const c4 = runCi04Static(ctx);
  const c5 = includeCi05Static ? runCi05Static(ctx) : null;
  const c6 = runCi06Static(ctx);
  const c8 = includeLocalScripts
    ? runCi08Static(ctx)
    : {
        summary: {
          id: 'CI-08' as const,
          status: 'unavailable' as const,
          findings_count: 0,
          note: 'unavailable: no_local_checkout',
        },
        findings: [],
      };
  const c9a = includeLocalScripts
    ? runCi09aStatic(ctx)
    : {
        summary: {
          id: 'CI-09a' as const,
          status: 'unavailable' as const,
          findings_count: 0,
          note: 'unavailable: no_local_checkout',
        },
        findings: [],
        hasVmScripts: false,
      };
  const c9c = runCi09cStatic(ctx, c9a.hasVmScripts);
  const c10 = runCi10Static(ctx);
  const c11 = runCi11Static(ctx);
  const c12 = runCi12Static(ctx);
  const c14 = runCi14Static(ctx);

  const checks: CheckSummary[] = [
    c1.summary,
    c3c.summary,
    c4.summary,
    ...(c5 ? [c5.summary] : []),
    c6.summary,
    c8.summary,
    c9a.summary,
    c9c.summary,
    c10.summary,
    c11.summary,
    c12.summary,
    c14.summary,
  ];

  const scoped = (list: Finding[]) => list.map((f) => scopeFindingFingerprint(f, opts.repoScope));
  const ci04Findings = scoped(c4.findings);
  const ci14Findings = scoped(c14.findings);

  const findings = [
    ...scoped(c1.findings),
    ...scoped(c3c.findings),
    ...ci04Findings,
    ...(c5 ? scoped(c5.findings) : []),
    ...scoped(c6.findings),
    ...scoped(c8.findings),
    ...scoped(c9a.findings),
    ...scoped(c9c.findings),
    ...scoped(c10.findings),
    ...scoped(c11.findings),
    ...scoped(c12.findings),
    ...ci14Findings,
  ].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || compareAscii(a.fingerprint, b.fingerprint));

  return { checks, findings, ci04Findings, ci14Findings };
}
