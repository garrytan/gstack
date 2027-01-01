import type { LeadLocation } from '../types';
import type { ParsedWorkflow, WorkflowJob } from '../yaml';
import type { StaticCheckContext } from './ci01-premium-labels';
import { calledScripts, makeLead, median, observedFor, seconds, shellText, workflowsSomeoneWaitsFor, type LeadCheck } from './lead-support';
import { isDeployOrReleaseJob } from './pr-scope';

type Engine = 'postgres' | 'mysql';

const ENGINE_BY_IMAGE: Array<[RegExp, Engine]> = [
  [/^(?:postgres|postgresql|pgvector|postgis|timescaledb(?:-ha)?|percona-postgresql)$/, 'postgres'],
  [/^(?:mysql|mysql-server|mariadb|percona|percona-server)$/, 'mysql'],
];

/** The job already trades crash protection for speed, or keeps the data in memory. */
const ALREADY_RELAXED_RE = /\b(?:fsync|synchronous_commit|full_page_writes)\b["']?\s*(?:=|:|to)?\s*["']?(?:off|false|no|0)\b|innodb[-_]flush[-_]log[-_]at[-_]trx[-_]commit\s*=\s*[02]\b|sync[-_]binlog\s*=\s*0\b|\btmpfs\b/i;

/** These jobs measure exactly what the setting changes, so their database must stay as it is. */
const MUST_KEEP_RE = /crash|durab|fsync|bench|perf(?:ormance)?\b|recover|replicat|failover|\bwal\b|power|soak|load[-_ ]?test|latency|throughput/i;
const LOOK_FIRST_RE = /crash|durab|kill -9|sigkill|fsync|power[-_ ]loss|\bwal\b/i;

const WORTH_STEP_SECONDS = 60;

function engineOfImage(image: string): Engine | null {
  const last = image.trim().toLowerCase().split('@')[0]!.split('/').pop()!.split(':')[0]!;
  for (const [re, engine] of ENGINE_BY_IMAGE) if (re.test(last)) return engine;
  return null;
}

function enginesInText(image: unknown, job: WorkflowJob): Set<Engine> {
  const out = new Set<Engine>();
  if (typeof image !== 'string') return out;
  const candidates = [image];
  if (image.includes('${{')) {
    candidates.push(...[...image.matchAll(/'([^']+)'/g)].map((m) => m[1]!));
    const matrix = JSON.stringify((job.raw.strategy as Record<string, unknown> | undefined)?.matrix ?? {});
    for (const key of image.matchAll(/matrix\.([\w-]+)/g)) {
      for (const m of matrix.matchAll(new RegExp(`"${key[1]}":(?:"([^"]+)"|\\[([^\\]]*)\\])`, 'g'))) {
        candidates.push(...(m[1] ?? m[2] ?? '').replace(/"/g, '').split(','));
      }
    }
  }
  for (const c of candidates) {
    const engine = engineOfImage(c);
    if (engine) out.add(engine);
  }
  return out;
}

function enginesFromDockerRun(text: string): Set<Engine> {
  const out = new Set<Engine>();
  for (const line of text.split('\n')) {
    const at = line.search(/\bdocker\s+(?:container\s+)?run\b/);
    if (at < 0) continue;
    for (const word of line.slice(at).split(/\s+/).slice(2)) {
      const engine = /^["']?[\w./-]+[:@][\w.:@-]+["']?$/.test(word) || /^(?:postgres|mysql|mariadb)$/.test(word)
        ? engineOfImage(word.replace(/["']/g, ''))
        : null;
      if (engine) { out.add(engine); break; }
    }
  }
  return out;
}

interface DatabaseJob {
  job: WorkflowJob;
  engines: Set<Engine>;
  lookFirst: boolean;
}

function databaseJobs(ctx: StaticCheckContext, wf: ParsedWorkflow): { candidates: DatabaseJob[]; keep: string[] } {
  const candidates: DatabaseJob[] = [];
  const keep: string[] = [];
  for (const job of Object.values(wf.jobs)) {
    if (isDeployOrReleaseJob(job)) continue;
    const services = (job.raw.services ?? {}) as Record<string, unknown>;
    const engines = new Set<Engine>();
    for (const service of Object.values(services)) {
      const image = service && typeof service === 'object' ? (service as Record<string, unknown>).image : service;
      for (const e of enginesInText(image, job)) engines.add(e);
    }
    const stepText = job.steps.map((s) => shellText(s.run)).join('\n');
    for (const e of enginesFromDockerRun(stepText)) engines.add(e);
    const scripts = calledScripts(ctx, stepText);
    for (const s of scripts) for (const e of enginesFromDockerRun(shellText(s.content))) engines.add(e);
    if (engines.size === 0) continue;
    if (MUST_KEEP_RE.test(`${job.id} ${job.name ?? ''}`)) { keep.push(job.id); continue; }
    const settings = [
      JSON.stringify(services),
      JSON.stringify(job.env ?? {}),
      JSON.stringify(job.steps.map((s) => s.env ?? {})),
      stepText,
      ...scripts.map((s) => shellText(s.content)),
    ].join('\n');
    if (ALREADY_RELAXED_RE.test(settings)) continue;
    candidates.push({ job, engines, lookFirst: LOOK_FIRST_RE.test(`${job.steps.map((s) => s.name ?? '').join('\n')}\n${stepText}`) });
  }
  return { candidates, keep };
}

const RECIPE: Record<Engine, string> = {
  postgres:
    'Postgres: give the service `command: postgres -c fsync=off -c synchronous_commit=off -c full_page_writes=off` (GitHub.com runs it; on an older GitHub Enterprise Server run `ALTER SYSTEM SET ...` for the three settings and `SELECT pg_reload_conf()` in the first step instead), then `SHOW fsync` in the job to prove it took effect.',
  mysql:
    'MySQL/MariaDB: run `SET GLOBAL innodb_flush_log_at_trx_commit = 0; SET GLOBAL sync_binlog = 0;` before the tests, then `SHOW VARIABLES` to prove it took effect.',
};

interface DatabaseWorkflow {
  wf: ParsedWorkflow;
  candidates: DatabaseJob[];
  keep: string[];
  waitedFor: boolean;
}

/** CI-15: a test database that is thrown away after the job still syncs every commit to disk. One lead per repository: it is one change. */
export const ci15ThrowawayDatabase: LeadCheck = {
  id: 'CI-15',
  find(ctx) {
    const waited = workflowsSomeoneWaitsFor(ctx);
    const found: DatabaseWorkflow[] = ctx.workflows
      .map((wf) => ({ wf, ...databaseJobs(ctx, wf), waitedFor: waited.has(wf.file) }))
      .filter((f) => f.candidates.length > 0)
      .sort((a, b) => Number(b.waitedFor) - Number(a.waitedFor));
    if (found.length === 0) return [];
    const list = (rows: DatabaseWorkflow[], pick: (f: DatabaseWorkflow) => string[]) =>
      rows.map((f) => ({ file: f.wf.file, jobs: pick(f) })).filter((f) => f.jobs.length > 0).map((f) => `${f.file} (${f.jobs.join(', ')})`).join('; ');
    const all = (f: DatabaseWorkflow) => f.candidates.map((c) => c.job.id);
    const waitedRows = found.filter((f) => f.waitedFor);
    const otherRows = found.filter((f) => !f.waitedFor);
    const look = list(found, (f) => f.candidates.filter((c) => c.lookFirst).map((c) => c.job.id));
    const keep = list(found, (f) => f.keep);
    const engines = [...new Set(found.flatMap((f) => f.candidates.flatMap((c) => [...c.engines])))].sort().reverse();
    const count = found.reduce((n, f) => n + f.candidates.length, 0);
    const first = found[0]!;
    return [makeLead({
      id: 'CI-15',
      key: '.github/workflows:throwaway-database',
      category: 'test-database',
      title: `Throwaway ${engines.map((e) => (e === 'postgres' ? 'Postgres' : 'MySQL')).join(' and ')} runs with crash protection on in ${count} job${count === 1 ? '' : 's'}`,
      file: first.wf.file,
      line: first.candidates[0]!.job.line,
      where: found.flatMap((f) => f.candidates.map((c) => ({ workflow: f.wf.file, job: c.job.id }))),
      evidence: [
        'The database dies with the job, yet nothing in these workflows or the scripts they call turns off the disk sync after each commit.',
        waitedRows.length > 0 ? `In workflows that run on pull requests or pushes: ${list(waitedRows, all)}.` : '',
        otherRows.length > 0 ? `In workflows that run only on a schedule or by hand, so nobody waits for them: ${list(otherRows, all)}.` : '',
        look ? `Read these first, their steps mention crashes or durability: ${look}.` : '',
        keep ? `Left out because their names say they test durability or speed: ${keep}.` : '',
      ].filter(Boolean).join(' '),
      recommendation: `${engines.map((e) => RECIPE[e]).join(' ')} Do this only for databases no one reads after the job, never for a test of durability, crash recovery or database speed. It helps suites that write a lot and does nothing for the rest, so compare runs before and after.`,
    })];
  },
  measure(lead, evidence) {
    const perJob = lead.where.flatMap((where: LeadLocation) => {
      const jobs = observedFor(evidence, where).filter((j) => j.conclusion === 'success');
      const byStep = new Map<string, number[]>();
      for (const j of jobs) for (const s of j.steps) byStep.set(s.name, [...(byStep.get(s.name) ?? []), s.seconds]);
      const longest = [...byStep].map(([step, all]) => ({ step, all, mid: median(all) })).sort((a, b) => b.mid - a.mid)[0];
      return longest ? [{ where, ...longest }] : [];
    }).sort((a, b) => b.mid - a.mid);
    if (perJob.length === 0) return null;
    const top = perJob[0]!;
    return {
      value: top.mid,
      unit: 's_per_run',
      samples: top.all.length,
      summary: `The longest step of these jobs, "${top.step}" in "${top.where.job}" (${top.where.workflow}), takes ${seconds(top.mid)} at the median of ${top.all.length} runs. The setting can only shorten the part of it that waits for the disk; a try shows how much that is.`,
      worth_trying: top.mid >= WORTH_STEP_SECONDS,
    };
  },
};
