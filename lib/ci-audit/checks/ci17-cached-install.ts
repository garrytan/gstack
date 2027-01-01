import type { Lead } from '../types';
import type { WorkflowJob, WorkflowStep } from '../yaml';
import { actionName, makeLead, median, observedFor, seconds, shellText, stepLabel, stepNameMatches, type LeadCheck } from './lead-support';

/** Which tool a step installs for, and what a cache must hold to help it. */
const TOOLS: Array<{ tool: string; install: RegExp; cache: RegExp }> = [
  { tool: 'browser', install: /playwright\s+install|install[^\n]*(?:chromium|playwright|browsers?)\b|cypress\s+install|puppeteer[^\n]*install/i, cache: /playwright|chromium|cypress|puppeteer|browser/i },
  { tool: 'apt', install: /\bapt(?:-get)?\s+(?:-\S+\s+)*install\b|install[^\n]*system packages/i, cache: /\bapt\b|\/var\/cache|\.deb|archives/i },
  { tool: 'node', install: /\bnpm\s+(?:ci|install|i)\b|\bpnpm\s+(?:i|install)\b|\byarn(?:\s+install\b|\s*$)|\bbun\s+(?:i|install)\b/im, cache: /node_modules|\.npm|npm|pnpm|yarn|bun/i },
  { tool: 'python', install: /\bpip3?\s+install\b|\buv\s+(?:sync|pip\s+install)\b|\bpoetry\s+install\b|\bpdm\s+install\b/i, cache: /pip|\buv\b|poetry|venv|site-packages|pdm/i },
  { tool: 'ruby', install: /\bbundle\s+install\b/i, cache: /bundle|gems?\b/i },
  { tool: 'cargo', install: /\bcargo\s+(?:install|fetch|binstall)\b/i, cache: /cargo|rust/i },
  { tool: 'go', install: /\bgo\s+(?:mod\s+download|install)\b/i, cache: /go-build|go\/pkg|gomod|\bgo\b/i },
  { tool: 'homebrew', install: /\bbrew\s+(?:install|bundle)\b/i, cache: /homebrew|brew/i },
];

const MIN_SAMPLES = 8;
const SLOW_SECONDS = 30;
const MIN_SHARE = 0.2;

function cachesFor(step: WorkflowStep, cache: RegExp): boolean {
  const action = actionName(step.uses);
  const opts = step.with ?? {};
  if (action === 'actions/cache' || action === 'actions/cache/restore') return cache.test(`${opts.path ?? ''} ${opts.key ?? ''} ${step.name ?? ''}`);
  if (action === 'actions/setup-node' || action === 'actions/setup-python' || action === 'pnpm/action-setup') return Boolean(opts.cache) && String(opts.cache) !== 'false' && cache.test(String(opts.cache === true ? 'pnpm' : opts.cache));
  if (action === 'actions/setup-go') return String(opts.cache ?? 'true') !== 'false' && cache.test('go-build');
  if (action === 'astral-sh/setup-uv') return String(opts['enable-cache'] ?? 'auto') !== 'false' && cache.test('uv');
  if (action === 'swatinem/rust-cache') return cache.test('cargo');
  return false;
}

function cachedInstalls(job: WorkflowJob): Array<{ step: WorkflowStep; tool: string }> {
  return job.steps.flatMap((step) => {
    if (!step.run) return [];
    const text = `${step.name ?? ''}\n${shellText(step.run)}`;
    const hit = TOOLS.find((t) => t.install.test(text));
    return hit && job.steps.some((s) => cachesFor(s, hit.cache)) ? [{ step, tool: hit.tool }] : [];
  });
}

function labelCounts(values: Array<{ labels: string[] }>): string {
  const counts = new Map<string, number>();
  for (const v of values) {
    const key = v.labels.join('+') || 'unknown runner';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} on ${k}`).join(', ');
}

/** CI-17 (run times only): an install step is slow although its job restores a cache for it. */
export const ci17CachedInstall: LeadCheck = {
  id: 'CI-17',
  findInRuns(ctx, evidence) {
    const leads: Lead[] = [];
    for (const wf of ctx.workflows) {
      for (const job of Object.values(wf.jobs)) {
        const installs = cachedInstalls(job);
        if (installs.length === 0) continue;
        const observed = observedFor(evidence, { workflow: wf.file, job: job.id }).filter((j) => j.conclusion === 'success');
        for (const { step, tool } of installs) {
          const label = stepLabel(step);
          const samples = observed.flatMap((j) => j.steps
            .filter((s) => s.conclusion === 'success' && stepNameMatches(s.name, label)).slice(0, 1)
            .map((s) => ({ s: s.seconds, labels: j.labels })));
          if (samples.length < MIN_SAMPLES) continue;
          const slow = samples.filter((x) => x.s >= SLOW_SECONDS);
          if (slow.length / samples.length < MIN_SHARE) continue;
          const slowMid = median(slow.map((x) => x.s));
          const fast = samples.filter((x) => x.s <= slowMid / 4);
          const split = fast.length / samples.length >= MIN_SHARE;
          if (!split && median(samples.map((x) => x.s)) < SLOW_SECONDS) continue;
          const evidenceText = split
            ? `It took ${seconds(slowMid)} in ${slow.length} of ${samples.length} jobs and ${seconds(median(fast.map((x) => x.s)))} in ${fast.length}. Slow: ${labelCounts(slow)}. Fast: ${labelCounts(fast)}.`
            : `It took ${seconds(slowMid)} at the median of ${slow.length} of ${samples.length} jobs (${labelCounts(slow)}).`;
          leads.push(makeLead({
            id: 'CI-17',
            key: `${wf.file}:jobs.${job.id}:${step.stableId}:slow-cached-install`,
            category: 'cache-miss',
            title: split
              ? `"${label}" is fast in some jobs and slow in others although job "${job.id}" restores a cache`
              : `"${label}" stays slow although job "${job.id}" restores a cache for it`,
            file: wf.file,
            line: step.line ?? job.line,
            where: [{ workflow: wf.file, job: job.id, step: label }],
            evidence: evidenceText,
            recommendation: (split
              ? 'Open one slow and one fast job and compare three things: the machine image under "Set up job", the line that says whether the cache was found, and which branch saved it. Common causes: two machine images behind one label while the key names only the operating system; a second part of the install, such as system packages, that the cache does not hold; a cache only a pull request saved. '
              : 'Check the cache-hit line first. If the cache was found, the time goes into something it does not hold: unpacking, install scripts, system packages or a browser. ')
              + `Then cache what is really missing and put what it depends on into the key (${tool === 'browser' || tool === 'apt' ? 'tool version and machine image' : 'lockfile and tool version'}), or use an image that already has it.`,
            measured: {
              value: slowMid,
              unit: 's_per_run',
              samples: samples.length,
              summary: `${slow.length} of ${samples.length} jobs lost about ${seconds(slowMid)} here.`,
              worth_trying: true,
            },
          }));
        }
      }
    }
    return leads;
  },
};
