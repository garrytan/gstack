import { parseArgs } from 'node:util';
import { drainPreview, inventory, prefixes } from './inventory';
import { Failure, git, GitHub, requireData, slug, type Pull } from './provider';
import { bounds, evidence, retro } from './retro';

const help = `gstack-merge-queue [inventory|drain|retro] [--repo owner/name] [--base branch] [--json]
  [--handoff label:name|events:file] [--events file]
  drain [--dry-run] [--depth-two]
  retro --since date [--until date]
Read-only inventory, dry-run drain preview, and wait-time retro; makes no writes. See docs/merge-queue.md.`;
const string = { type: 'string' } as const, flag = { type: 'boolean' } as const;
export function parse(args: string[]) {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        repo: string, base: string, handoff: string, events: string, since: string, until: string,
        json: flag, 'dry-run': flag, 'depth-two': flag,
      },
    });
  } catch {
    throw new Failure('MQ_INCOMPLETE', help);
  }
  const v = parsed.values as {
    repo?: string; base?: string; handoff?: string; events?: string; since?: string; until?: string;
    json?: boolean; 'dry-run'?: boolean; 'depth-two'?: boolean;
  };
  const [cmd = 'inventory', ...rest] = parsed.positionals;
  const nonEmpty = (s: string | undefined) => s === undefined || s.length > 0;
  requireData(!rest.length && ['inventory', 'drain', 'retro'].includes(cmd) &&
    nonEmpty(v.repo) && nonEmpty(v.base) && nonEmpty(v.events) && nonEmpty(v.since) && nonEmpty(v.until) &&
    (cmd === 'drain' || !(v['dry-run'] || v['depth-two'])) &&
    (cmd === 'retro' || (v.since === undefined && v.until === undefined)) &&
    (v.handoff === undefined || /^(label|events):.+$/.test(v.handoff)) &&
    !(v.events !== undefined && v.handoff?.startsWith('events:')),
  help);
  return { ...v, cmd };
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
  if (result.preview) lines.push(
    `Dry-run drain preview (no writes) · layers: ${JSON.stringify(result.preview.layers)} · unresolved: ${JSON.stringify(result.preview.unresolved)}`,
    `Serial order: ${result.preview.serialOrder.join(', ') || 'none'}`,
    `Scope: ${JSON.stringify(result.preview.scope)}`,
  );
  if (result.prefixes) lines.push(JSON.stringify(result.prefixes));
  return lines.join('\n');
}
export async function main(args: string[], clock = Date.now) {
  if (args.includes('--help') || args.includes('-h')) { console.log(help); return 0; }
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
    if (v.cmd === 'retro') {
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
      api.list(base, false, observed);
      const report = await inventory(api, t, observed, who, readEvents(), v.handoff, clock());
      current();
      Object.assign(output, report);
      if (v['depth-two']) { output.prefixes = prefixes(api, t, observed); current(); }
      if (v.cmd === 'drain') output.preview = drainPreview(t, who.actor, report);
    }
    output.coverage = { complete: true, observed: observed.length };
    console.log(json ? JSON.stringify(output) : text(output));
    return 0;
  } catch (err) {
    const failure = err instanceof Failure ? err : new Failure('MQ_INCOMPLETE', 'Check options, local evidence and provider response; run --help.');
    const { code, message: fix, details } = failure;
    const exit = ['MQ_INCOMPLETE', 'MQ_RATE_LIMIT'].includes(code) ? 3 : 2;
    const doc = `docs/troubleshooting.md#${code.toLowerCase().replaceAll('_', '-')}`;
    const scope = `${repo || 'origin'}:${base || 'default'}@${pin || 'unknown'}`;
    const coverage = { complete: false, observed: observed.length, lastPage: Math.ceil(observed.length / 50) };
    const rows = observed.map(p => ({ pr: p.number, head: p.headRefOid, url: p.url, state: 'unknown' }));
    const error = { schema_version: 1, code, exit, fix, doc, scope, effects: 'none', retry: 0, coverage, rows, ...details };
    console.error(`${code} · ${scope} · last page: ${coverage.lastPage} · side effects: ${error.effects} · retry: 0 · fix: ${fix} · ${doc}`);
    if (json) console.log(JSON.stringify(error));
    else if (rows.length) console.log(JSON.stringify(rows));
    return exit;
  }
}
