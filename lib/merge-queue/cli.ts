import { parseArgs } from 'node:util';
import { repoIdentity } from '../../crew/lib/ship-queue-train-record';
import { buildConfidence, drainPreview, inventory, order, prefixes, resolveAuthority } from './inventory';
import { readyHandoffEventsAsync, repoKeysFor, resolveNotesSource } from './notes';
import { Failure, git, GitHub, requireData, runConcurrentPair, sha, slug, type Pull } from './provider';
import { bounds, evidence, retro, type Evidence } from './retro';

const help = `gstack-merge-queue [inventory|drain|retro] [--repo owner/name] [--base branch] [--json]
  [--handoff label:name|events:file|notes] [--events file] [--first-party] [--author login]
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
        repo: string, base: string, handoff: string, events: string, since: string, until: string, author: string,
        json: flag, 'dry-run': flag, 'depth-two': flag, 'first-party': flag,
      },
    });
  } catch {
    throw new Failure('MQ_INCOMPLETE', help);
  }
  const v = parsed.values as {
    repo?: string; base?: string; handoff?: string; events?: string; since?: string; until?: string; author?: string;
    json?: boolean; 'dry-run'?: boolean; 'depth-two'?: boolean; 'first-party'?: boolean;
  };
  const [cmd = 'inventory', ...rest] = parsed.positionals;
  const nonEmpty = (s: string | undefined) => s === undefined || s.length > 0;
  requireData(!rest.length && ['inventory', 'drain', 'retro'].includes(cmd) &&
    nonEmpty(v.repo) && nonEmpty(v.base) && nonEmpty(v.events) && nonEmpty(v.since) && nonEmpty(v.until) && nonEmpty(v.author) &&
    (cmd === 'drain' || !(v['dry-run'] || v['depth-two'])) &&
    (cmd !== 'retro' || !(v['first-party'] || v.author !== undefined)) &&
    (cmd === 'retro' || (v.since === undefined && v.until === undefined)) &&
    (v.handoff === undefined || v.handoff === 'notes' || /^(label|events):.+$/.test(v.handoff)) &&
    !(v.events !== undefined && v.handoff?.startsWith('events:')),
  help);
  return { ...v, cmd };
}
function text(result: any) {
  const authLabel = `authority=${result.authority ?? 'unknown'}${result.permission ? ` (${result.permission})` : ''}`;
  const lines = [`${result.host}/${result.repo} → ${result.base}@${result.pin} · ${result.asOf} · ${result.actor} · ${authLabel} · ${result.coverage.observed} observed`];
  if (result.retro) {
    const r = result.retro;
    const tc = r.timingCoverage;
    const cov = result.coverage;
    const pct = tc?.usablePct === null || tc?.usablePct === undefined ? 'n/a' : `${tc.usablePct}%`;
    const scopeNote = r.notesScope ? ` (${r.notesScope})` : '';
    const driftNote = cov?.drifted
      ? ` · drifted: added=${cov.added?.length ?? 0} removed=${cov.removed?.length ?? 0} headChanged=${cov.headChanged?.length ?? 0}${cov.baseMoved ? ' baseMoved=1' : ''}`
      : '';
    lines.push(
      `Handoff: ${r.source}${scopeNote} · [${r.since}, ${r.until})${driftNote}`,
      ...(tc ? [
        `Start-time coverage: ${tc.startCoverage} (${tc.missingStarts} missing starts) · Usable timing coverage: ${pct} (${tc.usableCoverage} measured; ${tc.missingStarts} missing starts, ${tc.missingEnds} missing ends)`,
      ] : []),
      ...(r.handoffExtraction ? [
        `Handoff extraction: scope=${r.handoffExtraction.scope} · exhaustive=${r.handoffExtraction.exhaustive} · missingStartsReason=${r.handoffExtraction.missingStartsReason}`,
      ] : []),
      `Landed minutes: median ${r.landedMinutes.median ?? 'unknown'}, p90 ${r.landedMinutes.p90 ?? 'unknown'}, N=${r.landedMinutes.n}`,
      `Observed only; missing data is unknown. ${JSON.stringify(r, null, 2)}`,
    );
  }
  if (result.rows) {
    const cov = result.coverage;
    const compLabel = cov.complete ? 'complete' : cov.drifted ? 'partial (drifted)' : cov.filtered ? 'filtered' : 'incomplete';
    const denom = cov.targetTotal !== undefined ? `/${cov.targetTotal}` : '';
    const driftNote = cov.drifted ? ` · added=${cov.added?.length ?? 0} removed=${cov.removed?.length ?? 0} headChanged=${cov.headChanged?.length ?? 0}${cov.baseMoved ? ' baseMoved=1' : ''}` : '';
    lines.push(`Inventory completeness: ${compLabel} (${cov.observed}${denom} observed${driftNote})`);
    if (result.confidence) {
      const cf = result.confidence;
      lines.push(`Recommendation confidence: ${cf.level} (verifiedAuthority=${cf.verifiedAuthority}, unknown=${cf.unknownCount}, drifted=${cf.driftedCount}${cf.reasons.length ? `, reasons=${cf.reasons.join(',')}` : ''})`);
    }
    if (result.stateCounts) {
      const sc = result.stateCounts;
      lines.push(`States: eligible=${sc.eligible} unknown=${sc.unknown} ci=${sc.ci} review=${sc.review} conflict=${sc.conflict} draft=${sc.draft} hold=${sc.hold} dependency=${sc.dependency} queued=${sc.queued}`);
    }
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
  if (result.metrics) {
    const m = result.metrics, a = m.apiCalls;
    lines.push(`Metrics: ${(m.elapsedMs / 1000).toFixed(2)}s · ${a.total} GitHub API calls (${a.graphql} graphql, ${a.rest} rest, ${a.cli} cli)`);
  }
  return lines.join('\n');
}
function mergeEvents(a: Evidence[], b: Evidence[]) {
  const seen = new Set(a.map(e => `${e.pr}:${e.id}`));
  return [...a, ...b.filter(e => !seen.has(`${e.pr}:${e.id}`))];
}
async function runRetroCmd(
  api: GitHub, t: ReturnType<GitHub['target']>, v: ReturnType<typeof parse>,
  observed: Pull[], now: number, clock: () => number, localRepo: boolean,
  repoKeys: readonly string[], readEvents: () => Evidence[], output: Record<string, unknown>,
) {
  const window = bounds(v.since ?? '', v.until, now);
  const includeBody = v.handoff === 'notes';
  api.list(t.base, true, observed, false, window[0], true, includeBody);
  const retroNow = Math.max(clock(), window[1]);
  let evs = readEvents();
  let handoffSource = v.handoff;
  let notesScope: 'all-heads' | 'candidate-heads' | undefined;
  if (v.handoff === 'notes') {
    const notes = resolveNotesSource(api, localRepo, true);
    if (!notes.ok) throw new Failure('MQ_INCOMPLETE', 'Cannot read refs/notes/gstack-trains; sync notes or check access.');
    const noteEvs = await readyHandoffEventsAsync(notes, repoKeys, t, observed, retroNow);
    handoffSource = 'notes:gstack-trains';
    notesScope = notes.notesScope;
    evs = mergeEvents(evs.filter(e => e.kind !== 'handoff'), noteEvs);
  }
  const inWindow = (p: Pull) => {
    const created = Date.parse(p.createdAt);
    if (Number.isFinite(created) && created >= window[1]) return false;
    if (p.mergedAt) { const merged = Date.parse(p.mergedAt); if (Number.isFinite(merged) && merged < window[0]) return false; }
    return true;
  };
  const handoffPrs = new Set(evs.filter(e => e.kind === 'handoff').map(e => e.pr));
  const checkTargets = !handoffSource ? []
    : handoffSource.startsWith('label:')
      ? observed.filter(p => inWindow(p) && p.timelineItems?.some(e => e.__typename === 'LabeledEvent' && e.label?.name === handoffSource!.slice(6)))
      : observed.filter(p => inWindow(p) && handoffPrs.has(p.number));
  const landedCandidates = checkTargets.filter(p =>
    p.state === 'MERGED' && p.baseRefName === t.base && p.mergedAt && sha(p.mergeCommit?.oid));
  const [retroChecks, landedCache] = await runConcurrentPair(
    async signal => checkTargets.length > 0 && typeof api.checksBatchAsync === 'function'
      ? api.checksBatchAsync(checkTargets.filter(p => sha(p.headRefOid)), { allowMissing: true, includeSuites: false, signal })
      : null,
    async signal => landedCandidates.length > 0 && typeof api.landedBatchAsync === 'function'
      ? api.landedBatchAsync(landedCandidates, t, signal)
      : new Map<number, boolean>(),
  );
  const isLanded = (p: Pull) => {
    if (p.state !== 'MERGED' || p.baseRefName !== t.base || !p.mergedAt || !sha(p.mergeCommit?.oid)) return false;
    return landedCache.has(p.number) ? landedCache.get(p.number)! : api.landed(p, t);
  };
  const retroOut = retro(observed, window, handoffSource, evs, retroNow, isLanded, p =>
    retroChecks?.has(p.number) ? retroChecks.get(p.number)! : (sha(p.headRefOid) ? api.checks(p, p.headRefOid, true) : []));
  const handoffExtraction = !handoffSource
    ? { source: 'unknown', scope: 'none', exhaustive: false, missingStartsReason: 'no_handoff_source' }
    : handoffSource === 'notes:gstack-trains'
      ? {
          source: handoffSource, scope: notesScope ?? 'all-heads',
          exhaustive: (notesScope ?? 'all-heads') === 'all-heads', candidateBodiesIncluded: includeBody,
          missingStartsReason: (notesScope ?? 'all-heads') === 'all-heads' ? 'genuinely_unavailable_in_source' : 'partial_candidate_head_scan',
        }
      : { source: handoffSource, scope: handoffSource.startsWith('label:') ? 'label-timeline' : 'explicit-events', exhaustive: true, missingStartsReason: 'genuinely_unavailable_in_source' };
  output.retro = { ...retroOut, ...(notesScope ? { notesScope } : {}), handoffExtraction };
  const last: Pull[] = [];
  api.list(t.base, true, last, true, window[0]);
  const beforeById = new Map(observed.map(p => [p.id, p])), afterById = new Map(last.map(p => [p.id, p]));
  const added = last.filter(p => !beforeById.has(p.id)).map(p => p.number).sort((a, b) => a - b);
  const removed = observed.filter(p => !afterById.has(p.id)).map(p => p.number).sort((a, b) => a - b);
  const changed = observed.filter(p => {
    const cur = afterById.get(p.id);
    return cur && (cur.headRefOid !== p.headRefOid || cur.state !== p.state);
  }).map(p => p.number).sort((a, b) => a - b);
  const latest = api.target(t.base);
  requireData(latest.policyDigest === t.policyDigest, 'Destination or policy changed; refresh.');
  const baseMoved = latest.pin !== t.pin ? { from: t.pin, to: latest.pin } : undefined;
  const retroDrifted = Boolean(added.length || removed.length || changed.length || baseMoved);
  output.coverage = !retroDrifted
    ? { complete: true, observed: observed.length }
    : { complete: false, drifted: true, observed: observed.length, added, removed, headChanged: changed, ...(baseMoved ? { baseMoved } : {}) };
}
async function runInventoryCmd(
  api: GitHub, t: ReturnType<GitHub['target']>, who: ReturnType<GitHub['identity']>,
  effectiveAuth: ReturnType<typeof resolveAuthority>, v: ReturnType<typeof parse>,
  observed: Pull[], clock: () => number, localRepo: boolean,
  repoKeys: readonly string[], readEvents: () => Evidence[], output: Record<string, unknown>,
) {
  const needTimeline = Boolean(v.handoff?.startsWith('label:'));
  api.list(t.base, false, observed, false, undefined, needTimeline);
  const targetTotal = observed.length;
  const initialTargetIds = new Set(observed.map(p => p.id));
  const filtered = Boolean(v['first-party'] || v.author !== undefined);
  const authorNorm = v.author?.toLowerCase();
  const scoped = filtered ? observed.filter(p =>
    (!v['first-party'] || (p.isCrossRepository === false && p.headRepository?.nameWithOwner?.toLowerCase() === t.repo)) &&
    (!authorNorm || p.author?.login?.toLowerCase() === authorNorm)) : observed;
  const invNow = clock();
  let evs = readEvents();
  let handoffSource = v.handoff;
  const needsNotes = Boolean(v.handoff === 'notes' || (t.policy && (t.policy.merge === 'direct' || t.policy.train || t.policy.changelog_fragments)));
  const notes = resolveNotesSource(api, localRepo, needsNotes);
  if (v.handoff === 'notes') {
    if (!notes.ok) throw new Failure('MQ_INCOMPLETE', 'Cannot read refs/notes/gstack-trains; sync notes or check access.');
    handoffSource = 'notes:gstack-trains';
    evs = mergeEvents(evs.filter(e => e.kind !== 'handoff'), await readyHandoffEventsAsync(notes, repoKeys, t, scoped, invNow));
  }
  let report = await inventory(api, t, scoped, who, evs, handoffSource, invNow, notes, initialTargetIds, filtered);
  const latest = api.target(t.base);
  requireData(latest.policyDigest === t.policyDigest, 'Destination or policy changed; refresh.');
  const baseMoved = latest.pin !== t.pin ? { from: t.pin, to: latest.pin } : undefined;
  if (baseMoved) {
    for (const r of report.rows) {
      if (r.state === 'eligible' || r.route === 'stamp' || r.route === 'train') {
        r.state = 'unknown';
        if (!r.reasons.includes('base_changed')) r.reasons.push('base_changed');
        r.next = 'Destination branch moved during scan; refresh';
        r.command = null;
      }
    }
    const reordered = order(report.rows, report.children);
    const driftedCount = report.drift.added.length + report.drift.removed.length + report.drift.headChanged.length;
    report = {
      ...reordered, drift: report.drift,
      confidence: buildConfidence({ authority: effectiveAuth.authority, unknownCount: reordered.stateCounts.unknown, observed: reordered.rows.length, driftedCount, baseMoved: true, filtered }),
    };
  }
  const { drift, ...reportRest } = report;
  Object.assign(output, reportRest);
  if (v['depth-two']) {
    if (baseMoved) output.prefixes = { proof: [], stop: 'Destination branch moved during scan; refresh.' };
    else {
      output.prefixes = prefixes(api, t, observed);
      const afterPrefix = api.target(t.base);
      requireData(afterPrefix.pin === t.pin && afterPrefix.policyDigest === t.policyDigest, 'Destination or policy changed; refresh.');
    }
  }
  if (v.cmd === 'drain') output.preview = drainPreview(t, who.actor, report);
  const drifted = Boolean(drift.added.length || drift.removed.length || drift.headChanged.length || baseMoved);
  output.coverage = !drifted && !filtered
    ? { complete: true, observed: report.rows.length }
    : {
        complete: !drifted && !filtered, observed: report.rows.length,
        targetTotal: filtered ? targetTotal : Math.max(targetTotal, report.rows.length),
        ...(filtered ? { filtered: true, filter: { ...(v['first-party'] ? { firstParty: true } : {}), ...(v.author ? { author: v.author } : {}) } } : {}),
        ...(drifted ? { drifted: true, added: drift.added, removed: drift.removed, headChanged: drift.headChanged, ...(baseMoved ? { baseMoved } : {}) } : {}),
      };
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
    const effectiveAuth = resolveAuthority(who, t);
    const output: Record<string, unknown> = {
      schema_version: 1, host: 'github.com', repo, base, pin, actor: who.actor,
      ...(who.authenticatedUser ? { authenticatedUser: who.authenticatedUser } : {}),
      authority: effectiveAuth.authority, authoritySource: effectiveAuth.source, permission: effectiveAuth.permission,
      asOf: new Date(now).toISOString(), policyDigest: t.policyDigest,
    };
    const readEvents = () => evidence(v.handoff?.startsWith('events:') ? v.handoff.slice(7) : v.events, t);
    const identityLocal = repoIdentity(process.cwd());
    const localRepo = identityLocal.url.toLowerCase() === `https://github.com/${t.repo}`;
    const repoKeys = repoKeysFor(t.repo, localRepo ? identityLocal.keys : []);
    if (v.cmd === 'retro') await runRetroCmd(api, t, v, observed, now, clock, localRepo, repoKeys, readEvents, output);
    else await runInventoryCmd(api, t, who, effectiveAuth, v, observed, clock, localRepo, repoKeys, readEvents, output);
    output.metrics = { elapsedMs: Math.max(0, clock() - now), apiCalls: api.apiStats() };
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
