import { parseArgs } from 'node:util';
import { inventory } from './inventory';
import { Failure, git, GitHub, requireData, slug, type Pull } from './provider';
import { bounds, evidence, retro } from './retro';
import { actions, execute, plan, prefixes, reconcile, resume, type Step } from './writer';

const help = `gstack-merge-queue [inventory|drain|retro] [--repo owner/name] [--base branch] [--json]
  [--handoff label:name|events:file] [--events file] [--dry-run]
  retro --since date [--until date]
  drain [acquire] [--land N | --enqueue N[,M] | --assign N:login[,M:login] | --prepare N[,M]]
  drain [renew|arm|release] --op ID | drain --reconcile ID [--abort]
  drain --depth-two
Preview only unless drain has --execute --confirm DIGEST after approval. See docs/merge-queue.md.`;
const string = { type: 'string' } as const, flag = { type: 'boolean' } as const;
export function parse(args: string[]) {
  const { values: v, positionals: [cmd = 'inventory', sub, ...rest] } = parseArgs({ args, allowPositionals: true,
    options: { repo: string, base: string, handoff: string, events: string, since: string, until: string,
      json: flag, 'dry-run': flag, execute: flag, confirm: string, land: string, assign: string, prepare: string,
      enqueue: string, 'depth-two': flag, reconcile: string, op: string, abort: flag } });
  const kinds = (['land', 'assign', 'prepare', 'enqueue'] as const).filter(k => v[k] !== undefined);
  const hasReconcile = v.reconcile !== undefined;
  const hasOp = v.op !== undefined;
  const step = (hasReconcile ? 'reconcile' : sub ?? 'acquire') as Step;
  const op = hasReconcile ? v.reconcile : v.op;
  const nonEmpty = (s: string | undefined) => s === undefined || s.length > 0;
  requireData(!rest.length && ['inventory', 'drain', 'retro'].includes(cmd) &&
    nonEmpty(v.repo) && nonEmpty(v.base) && nonEmpty(v.events) && nonEmpty(v.since) && nonEmpty(v.until) && nonEmpty(v.confirm) &&
    (cmd === 'drain' || !(kinds.length || hasOp || hasReconcile || sub !== undefined || v.execute || v.confirm !== undefined || v['depth-two'] || v.abort)) &&
    (cmd === 'retro' || (v.since === undefined && v.until === undefined)) &&
    (v.handoff === undefined || /^(label|events):.+$/.test(v.handoff)) &&
    !(v.events !== undefined && v.handoff?.startsWith('events:')) && !(hasReconcile && (sub !== undefined || hasOp)) &&
    (!v.abort || (cmd === 'drain' && step === 'reconcile')) &&
    ['acquire', 'renew', 'arm', 'release', 'reconcile'].includes(step) &&
    (step === 'acquire' ? (!hasOp && !hasReconcile) : typeof op === 'string' && /^[a-f0-9]{32}$/.test(op) && !kinds.length) &&
    kinds.length <= 1,
  help);
  return { ...v, cmd, step, op, execute: !!v.execute && !!v.confirm && !v['dry-run'],
    requested: kinds.length ? actions(kinds[0], v[kinds[0]]!) : [] };
}
function text(result: any) {
  const lines = [`${result.host}/${result.repo} → ${result.base}@${result.pin} · ${result.asOf} · ${result.actor} · ${result.coverage.observed} observed`];
  if (result.retro) {
    const r = result.retro;
    lines.push(`Handoff: ${r.source} · [${r.since}, ${r.until})`,
      `Landed minutes: median ${r.landedMinutes.median ?? 'unknown'}, p90 ${r.landedMinutes.p90 ?? 'unknown'}, N=${r.landedMinutes.n}`,
      `Observed only; missing data is unknown. ${JSON.stringify(r, null, 2)}`);
  }
  if (result.rows) {
    for (const [key, label] of [['landNow', 'Land now (not consent)'], ['finishNext', 'Finish next'], ['followUp', 'Follow up']]) {
      lines.push(`${label}: ${result[key].length}`);
      for (const n of result[key]) {
        const row = result.rows.find((r: any) => r.pr === n);
        lines.push(`  ${n}@${row.head} · ${row.owner} · ${row.state} ${row.reasons.join(', ')} · ${row.next} · unblocks ${row.unblocks}`,
          `    ${row.url} · ${row.command ?? 'route unknown'} · ${row.advisory.join(' ')}`);
      }
    }
    if (result.children.length) lines.push(`Stacks outside target: ${JSON.stringify(result.children)}`);
  }
  if (result.preview) lines.push(`Dependency layers: ${JSON.stringify(result.groups)} · unresolved: ${JSON.stringify(result.unsorted)}`,
    `Serial order: ${result.landNow.join(', ') || 'none'}`, `Scope: ${JSON.stringify(result.preview.scope)}`,
    `Operation: ${result.preview.op} · digest: ${result.preview.confirm}`);
  if (result.prefixes) lines.push(JSON.stringify(result.prefixes));
  if (result.action) lines.push(JSON.stringify(result.action));
  return lines.join('\n');
}
export async function main(args: string[], clock = Date.now) {
  if (args.includes('--help')) { console.log(help); return 0; }
  const observed: Pull[] = [], now = clock();
  let repo = '', base = '', pin = '';
  const json = args.includes('--json');
  try {
    const v = parse(args);
    repo = v.repo?.toLowerCase() ?? slug(git('remote', 'get-url', 'origin'));
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split('/').some(s => ['.', '..'].includes(s)))
      throw new Failure('MQ_HOST_UNSUPPORTED', 'Use owner/name on github.com; other hosts are advice only.');
    const api = new GitHub(repo);
    api.preflight();
    const who = api.identity();
    base = v.base ?? who.defaultBase;
    const t = api.target(base);
    pin = t.pin;
    const output: Record<string, unknown> = { schema_version: 1, host: 'github.com', repo, base, pin, actor: who.actor,
      asOf: new Date(now).toISOString(), policyDigest: t.policyDigest };
    const readEvents = () => evidence(v.handoff?.startsWith('events:') ? v.handoff.slice(7) : v.events, t);
    const current = () => {
      const latest = api.target(base);
      requireData(latest.pin === pin && latest.policyDigest === t.policyDigest, 'Destination or policy changed; refresh.');
    };
    if (v.execute && !['ADMIN', 'MAINTAIN', 'WRITE'].includes(who.permission))
      throw new Failure('MQ_GH_AUTH', 'Ask a maintainer with write access to preview this request.');
    const saved = v.op ? resume(t, who.actor, v.op, v.confirm, v.execute) : undefined;
    if (saved && (v.step === 'reconcile' || v.step === 'release')) {
      output.action = reconcile(api, t, saved, v.execute, v.step, clock, !!v.abort);
    } else if (v.cmd === 'retro') {
      const window = bounds(v.since ?? '', v.until, now);
      api.list(base, true, observed, false, window[0]);
      output.retro = retro(observed, window, v.handoff, readEvents(), Math.max(clock(), window[1]), p => api.landed(p, t), p => api.checks(p));
      const last: Pull[] = [];
      api.list(base, true, last, true, window[0]);
      const byNum = (xs: Pull[]) => [...xs].sort((a, b) => a.number - b.number);
      const before = byNum(observed), after = byNum(last);
      requireData(after.length === before.length && after.every((p, i) => p.id === before[i].id &&
        p.headRefOid === before[i].headRefOid && p.state === before[i].state));
      current();
    } else {
      const requested = saved ? saved.j.actions.map(({ kind, pr, user }) => ({ kind, pr, user })) : v.requested;
      const collect = async (pulls: Pull[], prior: { op: string } | undefined = saved?.j) => {
        api.list(base, false, pulls);
        const report = await inventory(api, t, pulls, who, readEvents(), v.handoff, clock());
        const preview = plan(api, t, who.actor, report.rows, pulls, requested, prior);
        current();
        return { report, preview };
      };
      const { report, preview } = await collect(observed);
      Object.assign(output, report);
      if (v['depth-two']) { output.prefixes = prefixes(api, t, observed); current(); }
      if (v.cmd === 'drain') {
        if (saved && preview.confirm !== saved.j.scope) {
          if (saved.j.pending) throw new Failure('MQ_WRITE_UNKNOWN', `/merge-queue drain --reconcile ${saved.j.op}`, { op: saved.j.op, effects: 'unknown' });
          throw new Failure('MQ_SCOPE_CHANGED',
            `Acquired handoff ${saved.j.op} scope drifted; reconcile and release with the original --confirm digest before acquiring a new preview: /merge-queue drain --reconcile ${saved.j.op}`,
            { op: saved.j.op });
        }
        output.preview = preview;
        if (v.execute) output.action = await execute(api, t, preview, v.confirm!, v.step, saved, async () => {
          const fresh = api.identity();
          requireData(fresh.actor === who.actor && fresh.permission === who.permission);
          return (await collect([], { op: preview.op })).preview;
        }, clock);
      }
    }
    output.coverage = { complete: true, observed: observed.length };
    console.log(json ? JSON.stringify(output) : text(output));
    return 0;
  } catch (err) {
    const failure = err instanceof Failure ? err : new Failure('MQ_INCOMPLETE', 'Check options, local evidence and provider response; run --help.');
    const { code, message: fix, details } = failure;
    const exit = code === 'MQ_WRITE_UNKNOWN' ? 5 : code === 'MQ_SCOPE_CHANGED' ? 4 :
      ['MQ_INCOMPLETE', 'MQ_RATE_LIMIT'].includes(code) ? 3 : 2;
    const doc = `docs/troubleshooting.md#${code.toLowerCase().replaceAll('_', '-')}`;
    const scope = `${repo || 'origin'}:${base || 'default'}@${pin || 'unknown'}`;
    const coverage = { complete: false, observed: observed.length, lastPage: Math.ceil(observed.length / 50) };
    const rows = observed.map(p => ({ pr: p.number, head: p.headRefOid, url: p.url, state: 'unknown' }));
    const error = { schema_version: 1, code, exit, fix, doc, scope, effects: 'none', retry: 0, coverage, rows, ...details };
    console.error(`${code} · ${scope} · last page: ${coverage.lastPage} · side effects: ${error.effects} · retry: 0 · fix: ${fix} · ${doc}`);
    if (json) console.log(JSON.stringify(error));
    else if (details.preview || rows.length) console.log(JSON.stringify(details.preview ?? rows));
    return exit;
  }
}
