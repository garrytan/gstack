import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_POLICY, MERGE_KEY_VERSION } from '../lib/ship-policy';
import { CHECK_IDS } from '../lib/pregate';
import { bindReceipt, extractReceipt, orderReceipt, renderReceiptBlock } from '../lib/ship-receipt';
import { changeRunRecord, runRecordPath } from '../lib/ship-run-record';
import { abandonMarker, placeRunEntry, runStub, stopMarker } from '../lib/pr-review-history';
import { ready, type QueueContext } from '../lib/ship-queue';
import { landDirect, verifyPin } from '../lib/ship-queue-land-direct';
import { promptHash } from '../lib/review-brief-check';
import { cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });
const branch = 'review-proof';
const pass = { skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true, findings: [] };
const legacy = '--legacy-unique-proof';
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file: string, data: unknown) => fs.writeFileSync(file, JSON.stringify(data) + '\n');
const lines = (file: string) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(s => JSON.parse(s));

function fixture() {
  const repo = makeFixtureRepo({ policy: {
    ...DEFAULT_POLICY, merge: 'direct', release_tool: null, release_outputs: [], min_gstack_version: MERGE_KEY_VERSION,
    changelog_fragments: { dir: 'changelog.d', required_checks: ['unit-tests'] },
  } });
  repos.push(repo);
  Object.assign(repo.env, { GSTACK_MODEL_FAMILY: 'google', GSTACK_SESSION_KIND: 'spawned' });
  const { git, work, root } = repo;
  fs.mkdirSync(path.join(work, 'changelog.d'), { recursive: true });
  fs.writeFileSync(path.join(work, 'changelog.d', 'README.md'), '# changelog\n');
  fs.writeFileSync(path.join(work, 'worker.ts'), 'export const size = -1;\n');
  git('add', '.');
  git('commit', '-qm', 'base files');
  git('push', '-q', 'origin', 'main');
  git('checkout', '-qb', branch);
  fs.writeFileSync(path.join(work, 'changelog.d', `${branch}.md`), 'Check the buffer size.\n');
  fs.writeFileSync(path.join(work, 'worker.ts'), 'export const size = 0;\n');
  git('add', '.');
  git('commit', '-qm', 'first version');
  const call = (tool: string, ...args: string[]) => runBin(repo, `gstack-${tool}`, args);
  const ok = (tool: string, ...args: string[]) => {
    const r = call(tool, ...args);
    expect(r.status, `${tool} ${args[0]}: ${r.err} ${r.out}`).toBe(0);
    return r.out.trim();
  };
  const log = path.join(repo.home, 'projects', ok('slug', '--get', 'SLUG'), `${branch}-reviews.jsonl`);
  const start = () => ok('review-log', '--start', 'review');
  ok('review-log', '--finish', start(), JSON.stringify({ ...pass, converged: false, findings: [{ id: 'first', action: 'fixed', severity: 'CRITICAL' }] }));
  fs.writeFileSync(path.join(work, 'worker.ts'), 'export const size = 1;\n');
  git('commit', '-qam', 'fix size');
  git('push', '-qu', 'origin', branch);
  const head = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const run = path.join(root, 'second');
  fs.mkdirSync(run);
  const since = new Date().toISOString();
  const primary = path.join(run, 'p1');
  const ledger = path.join(primary, 'review-ledger.jsonl');
  const judged = path.join(primary, 'judged.jsonl');
  const summary = path.join(run, 'summary.json');
  const summarize = (...extra: string[]) => call('review-scope', 'summary', '--run', run, '--base', 'main', '--since', since, '--json', '--out', summary, ...extra);
  const changeRow = (patch: object) => {
    const rows = lines(log);
    Object.assign(rows[1], patch);
    fs.writeFileSync(log, rows.map(r => JSON.stringify(r) + '\n').join(''));
  };
  return { repo, work, root, log, head, tree, run, since, primary, ledger, judged, summary, call, ok, start, summarize, changeRow };
}

type Fixture = ReturnType<typeof fixture>;
function dispatch(f: Fixture, blockers = 0) {
  const { run, work, tree, ok } = f;
  const cli = (...args: string[]) => ok('review-dispatch', ...args);
  const notes: object[] = [];
  for (const voices of [false, true]) {
    const dir = path.join(run, voices ? 'p1-voices' : 'p1');
    const manifest = path.join(dir, 'pass-manifest.json');
    const ledger = path.join(dir, 'review-ledger.jsonl');
    const merged = path.join(dir, 'merged.jsonl');
    const judged = path.join(dir, 'judged.jsonl');
    cli('pass', '--base', 'main', '--out', dir, '--pass', 'p1', ...(voices ? ['--voices'] : []),
      '--', ...(voices ? ['--pass', '1', '--last', 'full'] : []), '--prior-rounds', '1', '--prior-full', '1', '--depth-floor', 'full', '--gate-tagged', '1');
    if (voices) cli('stage', '--manifest', manifest, '--stage', 'voices');
    for (const [i, role] of (voices ? ['adversarial-native', 'outside-voice', 'targeted'] : ['specialist-batched', 'red-team']).entries()) {
      if (role === 'red-team') cli('stage', '--manifest', manifest, '--stage', role);
      const reader = json(manifest).readers.find((r: any) => r.role === role);
      const mark = (state: string, ...a: string[]) => cli('mark', '--manifest', manifest, '--reader', reader.reader, '--state', state, ...a);
      mark('intent');
      mark('created', '--path', String(i + (voices ? 3 : 1)));
      const who = ['--ledger', ledger, '--role', role, ...(reader.name ? ['--name', reader.name] : [])];
      cli('sent', ...who, '--sent', reader.file);
      const count = role === 'specialist-batched' ? blockers : 0;
      const infoCount = voices && role !== 'targeted' ? 2 : count;
      const findings = Array.from({ length: infoCount }, (_, n) =>
        `[${voices ? 'INFORMATIONAL' : 'CRITICAL'}] [F-${n + 1}] worker.ts:${n + 1} — Check size ${n + 1}\nBlocks: ${voices ? 'no' : 'yes'}\n`);
      const output = path.join(dir, `${role}.md`);
      fs.writeFileSync(output, `REVIEWED_TREE: ${tree} ${work}\nREVIEW_VERDICT: blocking=${count}\n\n${findings.join('\n') || 'NO FINDINGS'}\n`);
      cli('collect', ...who, '--output', output, '--merged', merged, '--manifest', manifest,
        ...(role === 'outside-voice' ? ['--outside-model', 'openai/gpt-6.3-astra', '--outside-provider', 'openai', '--native-model', 'google/gemini-4-neon'] : []));
      mark('collected');
    }
    if (voices || blockers) {
      const decisions = lines(merged).map(m => ({ id: m.id, severity: voices ? 'INFORMATIONAL' : 'CRITICAL', reason: 'size check' }));
      expect(decisions.length).toBe(voices ? 4 : blockers);
      fs.writeFileSync(judged, decisions.map(d => JSON.stringify(d) + '\n').join(''));
      if (voices) notes.push(...decisions.map(d => ({ ...d, ledger_id: `p1-voices/${d.id}`, action: 'noted' })));
    }
    cli('judge', '--ledger', ledger, '--merged', merged, '--judged', judged);
    expect(cli('verify', '--ledger', ledger, ...(voices ? ['--outside-voice-out', path.join(run, 'voice.json')] : []))).toContain('VERIFY: clean');
  }
  ok('review-log', '--finish', f.start(), ...(blockers ? [] : ['--findings', f.judged]), JSON.stringify(pass));
  ok('review-log', '--finish', ok('review-log', '--start', 'adversarial-review'), JSON.stringify({ ...pass, skill: 'adversarial-review', review_scope: undefined, findings: notes }));
}

function pipeline(f: Fixture) {
  const { run, tree, head, work, call } = f;
  const body = path.join(run, 'body.md');
  const ci = path.join(run, 'ci.json');
  const pregate = path.join(run, 'pregate.json');
  const pr = '42';
  const checks = [{ name: 'unit-tests', conclusion: 'SUCCESS', status: 'COMPLETED' }];
  write(ci, { head, checks });
  write(pregate, { schema_version: 1, head, tree, base: 'main', generated_at: new Date().toISOString(), verdict: 'pass',
    checks: CHECK_IDS.map(id => ({ id, status: 'pass' })), requires_remote: [] });
  const issue = (...args: string[]) => {
    fs.writeFileSync(body, 'Check size.\n\n<!-- gstack:agent-notes -->\n');
    return call('ship-receipt', 'write', '--pr', pr, '--head', head, '--base', 'main', '--ci', `@${ci}`, '--pregate', pregate,
      '--review-loop', `@${f.summary}`, '--outside-voice', `@${path.join(run, 'voice.json')}`, '--ledger', f.ledger, '--run', 'second', '--body', body, ...args);
  };
  const text = () => fs.readFileSync(body, 'utf8');
  const ctx: QueueContext = { repoRoot: work, base: 'main', gh: ([cmd, sub = '']) => {
    const ok = (v: unknown) => ({ ok: true, out: JSON.stringify(v) });
    if (cmd === 'pr' && sub === 'view') return ok({ state: 'OPEN', headRefOid: head, body: text(), mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
      title: 'Check size', url: 'https://github.com/example/app/pull/42', headRefName: branch, isCrossRepository: false, baseRefName: 'main' });
    if (cmd === 'pr' && sub === 'checks') return ok([{ name: 'unit-tests', state: 'SUCCESS', bucket: 'pass', workflow: 'ci' }]);
    if (cmd === 'api' && sub.includes('check-runs')) return ok({ total_count: 1, check_runs: [{ ...checks[0], id: 1, status: 'completed', conclusion: 'success', completed_at: new Date().toISOString(), app: { id: 1 } }] });
    if (cmd === 'api' && sub.includes('actions/runs')) return ok({ total_count: 0, workflow_runs: [] });
    if (cmd === 'api' && /\/status(\?|$)/.test(sub)) return ok({ total_count: 0, statuses: [] });
    return ok([]);
  } };
  const withState = <T>(fn: () => T): T => {
    const prevHome = process.env.GSTACK_HOME;
    const prevRoot = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_HOME = f.repo.home;
    process.env.GSTACK_STATE_ROOT = f.repo.home;
    try { return fn(); } finally {
      if (prevHome === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = prevHome;
      if (prevRoot === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prevRoot;
    }
  };
  const verify = (refusal?: string) => {
    const v = call('ship-receipt', 'verify', '--body', body, '--root', work, '--json');
    expect(v.status === 0, v.err + v.out).toBe(!refusal);
    const opts = { pr, pin: head, dryRun: true, acceptGateDispositions: [] };
    const results = withState(() => [bindReceipt(text(), pr, [head]), ready(ctx, { pr, pregate }), verifyPin(ctx, opts), landDirect(ctx, opts)]);
    for (const result of results) {
      expect(result.ok, JSON.stringify(result)).toBe(!refusal);
      if (refusal) expect(JSON.stringify(result)).toContain(refusal);
    }
  };
  return { issue, verify, text, body };
}

describe.skipIf(process.platform === 'win32')('review evidence across logging, release and landing', () => {
  test('invalid new ship rows cannot consume a review start or silently omit blockers', () => {
    const f = fixture();
    const token = f.start();
    const finish = (patch: object) => f.call('review-log', '--finish', token, JSON.stringify({ ...pass, ...patch }));
    for (const bad of [{ pass: undefined }, { pass: '1' }, { pass: 0 }, { review_scope: 'unknown' }, { review_scope: undefined }]) {
      expect(finish(bad).err).toContain('REVIEW_METADATA_MISSING');
    }
    for (const bad of [{ critical: 4 }, { issues_found: 3 }, { critical: 1, findings: [{ action: 'fixed', severity: 'INFORMATIONAL' }] }]) {
      expect(finish(bad).err).toContain('REVIEW_CRITICAL_WITHOUT_FINDINGS');
    }
    const derivedFile = path.join(f.run, 'derived-findings.jsonl');
    fs.writeFileSync(derivedFile, JSON.stringify({ fingerprint: 'worker.ts:1:check', severity: 'CRITICAL', action: 'open', blocking: true }) + '\n');
    expect(f.call('review-log', '--finish', token, '--findings', derivedFile, JSON.stringify({ ...pass, findings: undefined, completed: true, converged: false, critical: 2 })).err).toContain('REVIEW_CRITICAL_WITHOUT_FINDINGS');
    expect(lines(f.log)).toHaveLength(1);
    expect(f.call('review-log', '--finish', token, '--findings', derivedFile, JSON.stringify({ ...pass, findings: undefined, completed: true, converged: false, critical: 1 })).status).toBe(0);
    expect(lines(f.log)[1].status_source).toBe('derived');
    const token2 = f.start();
    expect(f.call('review-log', '--finish', token2, JSON.stringify(pass)).status).toBe(0);
    expect(lines(f.log)[2].review_binding.state).toBe('verified');
  }, 60_000);

  test('only the original, unique clean run can recover a missing association, without changing its log', () => {
    const f = fixture();
    dispatch(f);
    const p = pipeline(f);
    const strict = f.summarize();
    expect(strict.status, strict.err).toBe(0);
    expect(strict.err).toContain('REVIEW_ELIGIBILITY: mode=strict');
    expect(json(f.summary)).toMatchObject({ passes: 1, noted: 4, review_complete: true });
    expect(json(f.summary).mode).toBeUndefined();
    const issued = p.issue();
    expect(issued.status, issued.err).toBe(0);
    p.verify();
    const original = extractReceipt(p.text()).receipt!;
    f.changeRow({ pass: undefined, review_scope: undefined });
    const before = fs.readFileSync(f.log, 'utf8');
    const refused = f.summarize();
    expect(refused.status).toBe(3);
    expect(refused.err).toContain('REVIEW_METADATA_MISSING');
    const recovered = f.summarize(legacy);
    expect(recovered.status, recovered.err).toBe(0);
    expect(json(f.summary)).toMatchObject({ mode: 'legacy-unique-proof', scope: 'unknown', passes: 1, proof: { head: f.head, tree: f.tree, run: 'second' } });
    expect(p.issue().status).toBe(3);
    const written = p.issue(legacy);
    expect(written.status, written.err).toBe(0);
    expect(extractReceipt(p.text()).receipt!.review_loop?.mode).toBe('legacy-unique-proof');
    p.verify();
    expect(fs.readFileSync(f.log, 'utf8')).toBe(before);
    fs.mkdirSync(path.join(f.run, 'p2'));
    expect(f.summarize(legacy).err).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
    expect(p.issue(legacy).status).toBe(3);
    fs.rmdirSync(path.join(f.run, 'p2'));
    fs.mkdirSync(path.join(f.run, 'p2-voices'));
    expect(f.summarize(legacy).err).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
    fs.rmdirSync(path.join(f.run, 'p2-voices'));
    const saved = lines(f.log)[1];
    const wholeSec = saved.review_binding.started_at.replace(/\.\d+Z$/, 'Z');
    f.changeRow({ timestamp: wholeSec });
    expect(f.summarize(legacy).status).toBe(0);
    fs.writeFileSync(f.log, before);
    const outside = path.join(f.root, 'outside-judged.jsonl');
    fs.writeFileSync(outside, '');
    const escapeLink = path.join(f.primary, 'escape.jsonl');
    fs.symlinkSync(outside, escapeLink);
    f.changeRow({ findings_file: escapeLink });
    expect(f.summarize(legacy).err).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
    fs.unlinkSync(escapeLink);
    fs.writeFileSync(f.log, before);
    for (const bad of [{ tree: 'a'.repeat(40) }, { commit_full: 'b'.repeat(40) }, { timestamp: '2000-01-01T00:00:00Z' }, { run: 'other' }]) {
      f.changeRow(bad);
      expect(f.summarize(legacy).status).toBe(3);
      fs.writeFileSync(f.log, before);
    }
    f.changeRow({ review_binding: { ...saved.review_binding, state: 'incomplete' } });
    expect(f.summarize(legacy).err).toContain('REVIEW_SUBSTANTIVE_MISSING');
    fs.writeFileSync(f.log, before);
    // Strict log-vs-ledger tree mismatch refuses cleanly.
    f.changeRow({ pass: 1, review_scope: 'frozen', review_binding: { ...saved.review_binding, start_wtree: 'c'.repeat(40) } });
    expect(f.summarize().err).toContain('REVIEW_TREE_MISMATCH');
    fs.writeFileSync(f.log, before);
    for (const [patch, code] of [
      [{ unbound: 1, scope: 'unknown' }, 'REVIEW_EVIDENCE_AMBIGUOUS'],
      [{ unrecorded: 3 }, 'REVIEW_UNRECORDED_BLOCKERS'],
      [{ review_complete: false }, 'REVIEW_STAGES_INCOMPLETE'],
    ] as const) {
      fs.writeFileSync(p.body, renderReceiptBlock({ ...original, review_loop: { ...original.review_loop!, ...patch } }));
      p.verify(code);
    }
    // Voided, 2-line abandoned, and superseded 2-line stopped prior runs with unrecorded blockers do not poison a clean successor;
    // active prior runs and same-head stops still fail closed across verify, bindReceipt, ready, verifyPin, and landDirect.
    const priorHead = 'b'.repeat(40);
    const priorTree = '1'.repeat(40);
    const unrecLoop = { ...original.review_loop!, unrecorded: 3 };
    fs.writeFileSync(p.body, placeRunEntry(renderReceiptBlock(original), runStub({ head: priorHead, run: 'prior-void', status: 'voided', loop: unrecLoop })));
    p.verify();
    const twoLineAbandoned = placeRunEntry(
      placeRunEntry(renderReceiptBlock(original), runStub({ head: priorHead, run: 'prior-abandoned', status: 'started', loop: unrecLoop })),
      abandonMarker({ head: priorHead, run: 'prior-abandoned', by: 'Captain', reason: 'superseded by clean rerun' }),
    );
    fs.writeFileSync(p.body, twoLineAbandoned);
    p.verify();
    const twoLineStopped = placeRunEntry(
      placeRunEntry(renderReceiptBlock(original), runStub({ head: priorHead, run: 'prior-stopped', status: 'started', loop: unrecLoop })),
      stopMarker({ head: priorHead, tree: priorTree, run: 'prior-stopped', review_loop: { passes: 1, blocking_found: 1, deferred: 0, rounds: 1 } }),
    );
    fs.writeFileSync(p.body, twoLineStopped);
    p.verify();
    const sameHeadStopped = placeRunEntry(
      placeRunEntry(renderReceiptBlock(original), runStub({ head: original.head, run: 'prior-same-head', status: 'started', loop: unrecLoop })),
      stopMarker({ head: original.head, tree: priorTree, run: 'prior-same-head', review_loop: { passes: 1, blocking_found: 1, deferred: 0, rounds: 1 } }),
    );
    fs.writeFileSync(p.body, sameHeadStopped);
    p.verify('REVIEW_UNRECORDED_BLOCKERS');
    fs.writeFileSync(p.body, placeRunEntry(renderReceiptBlock(original), { head: priorHead, run: 'prior', review_loop: unrecLoop }));
    p.verify('REVIEW_UNRECORDED_BLOCKERS');
  }, 180_000);

  test('four omitted judged blockers stop both post-review release commands and receipt write despite a completed voice', () => {
    const f = fixture();
    dispatch(f, 4);
    const p = pipeline(f);
    const s = f.summarize(legacy);
    expect(s.status).toBe(3);
    expect(JSON.parse(s.out)).toMatchObject({ unrecorded: 4 });
    expect(s.err).toContain('REVIEW_UNRECORDED_BLOCKERS');
    write(f.summary, JSON.parse(s.out));
    expect(p.issue(legacy).err).toContain('REVIEW_UNRECORDED_BLOCKERS');
    f.changeRow({ pass: undefined, review_scope: undefined, critical: 4, issues_found: 4, converged: false });
    expect(f.summarize(legacy).err).toContain('REVIEW_CRITICAL_WITHOUT_FINDINGS');
    for (const args of [['push', '--branch', branch], ['finish', '--reviewed-tree', f.tree, '--docs-post', 'absent']]) {
      const r = f.call('ship-release', ...args, '--review-run', f.run, '--review-since', f.since, '--base', 'main', legacy);
      expect(r.status).toBe(3);
      expect(r.out + r.err).toContain('REVIEW_CRITICAL_WITHOUT_FINDINGS');
    }
  }, 120_000);

  test('recovered legacy receipts carry cleanly across same-tree and metadata commits and refuse tampered carry proofs', () => {
    const f = fixture();
    dispatch(f);
    const p = pipeline(f);
    f.changeRow({ pass: undefined, review_scope: undefined });
    expect(f.summarize(legacy).status).toBe(0);
    expect(p.issue(legacy).status).toBe(0);
    const writePregate = (name: string, head: string, tree: string) => {
      const file = path.join(f.run, name);
      write(file, { schema_version: 1, head, tree, base: 'main', generated_at: new Date().toISOString(), verdict: 'pass', checks: CHECK_IDS.map(id => ({ id, status: 'pass' })), requires_remote: [] });
      return file;
    };
    f.repo.git('commit', '--allow-empty', '-qm', 'empty retrigger');
    const emptyHead = f.repo.git('rev-parse', 'HEAD');
    const c1 = f.call('ship-receipt', 'carry', '--body', p.body, '--head', emptyHead, '--base', 'main', '--pregate', writePregate('pregate-empty.json', emptyHead, f.tree));
    expect(c1.status, c1.err + c1.out).toBe(0);
    const v1 = f.call('ship-receipt', 'verify', '--body', p.body, '--root', f.work, '--json');
    expect(v1.status, v1.err + v1.out).toBe(0);
    expect(bindReceipt(p.text(), '42', [emptyHead], { base: 'origin/main', root: f.work }).ok).toBe(true);
    fs.writeFileSync(path.join(f.work, 'changelog.d', `${branch}.md`), 'Check the buffer size before writing.\n');
    f.repo.git('commit', '-qam', 'refine release note');
    const metaHead = f.repo.git('rev-parse', 'HEAD');
    const metaTree = f.repo.git('rev-parse', 'HEAD^{tree}');
    const c2 = f.call('ship-receipt', 'carry', '--body', p.body, '--head', metaHead, '--base', 'main', '--pregate', writePregate('pregate-meta.json', metaHead, metaTree));
    expect(c2.status, c2.err + c2.out).toBe(0);
    const v2 = f.call('ship-receipt', 'verify', '--body', p.body, '--root', f.work, '--json');
    expect(v2.status, v2.err + v2.out).toBe(0);
    expect(bindReceipt(p.text(), '42', [metaHead], { base: 'origin/main', root: f.work }).ok).toBe(true);
    const carried = extractReceipt(p.text()).receipt!;
    fs.writeFileSync(p.body, renderReceiptBlock({ ...carried, carry: { ...carried.carry!, from: 'd'.repeat(40) } }));
    expect(f.call('ship-receipt', 'verify', '--body', p.body, '--root', f.work, '--json').status).not.toBe(0);
    fs.writeFileSync(p.body, renderReceiptBlock({ ...carried, review_loop: { ...carried.review_loop!, proof: { ...carried.review_loop!.proof!, tree: 'e'.repeat(40) } } }));
    expect(f.call('ship-receipt', 'verify', '--body', p.body, '--root', f.work, '--json').status).not.toBe(0);
    // Hand-crafted carried receipt over an unreviewed product descendant commit must refuse on both verify and bindReceipt
    fs.writeFileSync(path.join(f.work, 'worker.ts'), 'export const size = 42;\n');
    f.repo.git('commit', '-qam', 'unreviewed product edit');
    const unreviewedHead = f.repo.git('rev-parse', 'HEAD');
    const unreviewedTree = f.repo.git('rev-parse', 'HEAD^{tree}');
    fs.writeFileSync(p.body, renderReceiptBlock({ ...carried, head: unreviewedHead, head_tree: unreviewedTree }));
    expect(f.call('ship-receipt', 'verify', '--body', p.body, '--root', f.work, '--json').status).not.toBe(0);
    expect(bindReceipt(p.text(), '42', [unreviewedHead], { base: 'origin/main', root: f.work }).ok).toBe(false);
    // Spoofed head_tree keeping old tree on new commit also refuses
    fs.writeFileSync(p.body, renderReceiptBlock({ ...carried, head: unreviewedHead, head_tree: f.tree }));
    expect(f.call('ship-receipt', 'verify', '--body', p.body, '--root', f.work, '--json').status).not.toBe(0);
  }, 120_000);

  test('phase-managed finish allows post-review release metadata edits and hands the verified review context cleanly to push', () => {
    const f = fixture();
    dispatch(f);
    const phaseDir = path.join(f.run, 'phases', 'release');
    fs.mkdirSync(phaseDir, { recursive: true });
    f.repo.env.GSTACK_SHIP_PHASE_LOG = path.join(phaseDir, '01.log');
    f.repo.env.GSTACK_SESSION_KIND = 'unattended';
    const recFile = runRecordPath(f.work)!;
    expect(changeRunRecord(f.work, 'preflight', 'second', { started_at: f.since }).ok).toBe(true);
    fs.writeFileSync(path.join(f.work, 'changelog.d', `${branch}.md`), 'Check the buffer size on every write.\n');
    const lane = 'unit-tests=printf " 1 pass\\n 0 fail\\nRan 1 tests across 1 file. [1.00ms]\\n"';
    const docsPost = path.join(f.run, 'docs-post.json');
    f.ok('docs-candidate', 'snapshot', '--out', docsPost, '--audit-id', 'a1', '--mode', 'edit', '--base', 'main');
    const fin = f.call('ship-release', 'finish', '--base', 'main', '--reviewed-tree', f.tree, '--docs-post', docsPost, '--lane', lane);
    expect(fin.status, fin.out + fin.err).toBe(0);
    expect(fs.existsSync(recFile)).toBe(false);
    const pushed = f.call('ship-release', 'push', '--branch', branch, '--base', 'main');
    expect(pushed.status, pushed.out + pushed.err).toBe(0);
    expect(pushed.out).toContain('PUSH: pushed');
    fs.writeFileSync(path.join(f.work, 'worker.ts'), 'export const size = 99;\n');
    f.repo.git('commit', '-qam', 'unreviewed post-finish edit');
    const blocked = f.call('ship-release', 'push', '--branch', branch, '--base', 'main');
    expect(blocked.status, blocked.out + blocked.err).toBe(3);
    expect(blocked.out + blocked.err).toContain('REVIEW_TREE_MISMATCH');
    // Passing --reviewed-tree directly to push must be refused rather than bypassing HEAD binding
    const bypassed = f.call('ship-release', 'push', '--branch', branch, '--base', 'main', '--review-run', f.run, '--review-since', f.since, '--reviewed-tree', f.tree);
    expect(bypassed.status, bypassed.out + bypassed.err).toBe(3);
    expect(bypassed.out + bypassed.err).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
  }, 120_000);

  test('legacy proof accepts consistent custom pass labels and combined-pass voices judge while refusing drift, blockers, escapes, and duplicates', () => {
    const f = fixture();
    const cli = (...args: string[]) => f.ok('review-dispatch', ...args);
    const dir = f.primary;
    const manifest = path.join(dir, 'pass-manifest.json');
    const ledger = f.ledger;
    const merged = path.join(dir, 'merged.jsonl');
    const judged = f.judged;
    const judgedVoices = path.join(dir, 'judged-voices.jsonl');

    cli('pass', '--base', 'main', '--out', dir, '--pass', 'final-p1', '--', '--prior-rounds', '1', '--prior-full', '1', '--depth-floor', 'full', '--gate-tagged', '0');
    const runRole = (stage: 'specialists' | 'red-team' | 'voices', role: string, subIdx: number, body: string, extraCollect: string[] = []) => {
      const reader = json(manifest).readers.find((r: any) => r.role === role);
      expect(reader, `missing planned reader ${role} in ${stage}`).toBeTruthy();
      cli('mark', '--manifest', manifest, '--reader', reader.reader, '--state', 'intent');
      cli('mark', '--manifest', manifest, '--reader', reader.reader, '--state', 'created', '--path', String(subIdx));
      const who = ['--ledger', ledger, '--role', role, ...(reader.name ? ['--name', reader.name] : [])];
      cli('sent', ...who, '--sent', reader.file);
      const output = path.join(dir, `${role}.md`);
      fs.writeFileSync(output, `REVIEWED_TREE: ${f.tree} ${f.work}\nREVIEW_VERDICT: blocking=0\n\n${body}\n`);
      cli('collect', ...who, '--output', output, '--merged', merged, '--manifest', manifest, ...extraCollect);
      cli('mark', '--manifest', manifest, '--reader', reader.reader, '--state', 'collected');
    };

    cli('sweep', '--manifest', manifest, '--stage', 'specialists', '--phase', 'start');
    runRole('specialists', 'specialist-batched', 1, 'NO FINDINGS');
    cli('sweep', '--manifest', manifest, '--stage', 'specialists', '--phase', 'end');

    cli('stage', '--manifest', manifest, '--stage', 'red-team');
    cli('sweep', '--manifest', manifest, '--stage', 'red-team', '--phase', 'start');
    runRole('red-team', 'red-team', 2, 'NO FINDINGS');
    cli('sweep', '--manifest', manifest, '--stage', 'red-team', '--phase', 'end');

    cli('judge', '--ledger', ledger, '--merged', merged, '--judged', judged);

    cli('stage', '--manifest', manifest, '--stage', 'voices');
    cli('sweep', '--manifest', manifest, '--stage', 'voices', '--phase', 'start');
    runRole('voices', 'adversarial-native', 3, '[LOW] [V-1] worker.ts:1 — Minor note\nBlocks: no');
    runRole('voices', 'outside-voice', 4, '[MEDIUM] [V-2] worker.ts:1 — Advisory note\nBlocks: no',
      ['--outside-model', 'openai/gpt-6.3-astra', '--outside-provider', 'openai', '--native-model', 'google/gemini-4-neon']);
    cli('sweep', '--manifest', manifest, '--stage', 'voices', '--phase', 'end');

    const voiceDecisions = lines(merged).map((m: any, idx: number) => ({
      id: m.id,
      severity: idx === 0 ? 'LOW' : 'MEDIUM',
      reason: 'non-blocking voice note',
    }));
    expect(voiceDecisions).toHaveLength(2);
    fs.writeFileSync(judgedVoices, voiceDecisions.map(d => JSON.stringify(d) + '\n').join(''));
    cli('judge', '--ledger', ledger, '--merged', merged, '--judged', judgedVoices);
    expect(cli('verify', '--ledger', ledger, '--outside-voice-out', path.join(f.run, 'voice.json'))).toContain('VERIFY: clean');
    f.ok('review-log', '--finish', f.start(), '--findings', judged, JSON.stringify(pass));
    const voiceNotes = voiceDecisions.map(d => ({ ...d, ledger_id: `p1/${d.id}`, action: 'noted' }));
    f.ok('review-log', '--finish', f.ok('review-log', '--start', 'adversarial-review'), JSON.stringify({ ...pass, skill: 'adversarial-review', review_scope: undefined, findings: voiceNotes }));

    const baseEvents = lines(ledger);
    expect(baseEvents.filter((e: any) => e.event === 'rendered')).toHaveLength(4);
    expect(baseEvents.filter((e: any) => e.event === 'fetch-sweep')).toHaveLength(3);
    expect(baseEvents.filter((e: any) => e.event === 'judge')).toHaveLength(2);
    expect(json(manifest).pass).toBe('final-p1');

    f.changeRow({ pass: undefined, review_scope: undefined });
    const p = pipeline(f);
    expect(f.summarize().err).toContain('REVIEW_METADATA_MISSING');
    const recovered = f.summarize(legacy);
    expect(recovered.status, recovered.err).toBe(0);
    expect(json(f.summary)).toMatchObject({
      mode: 'legacy-unique-proof',
      scope: 'unknown',
      passes: 1,
      noted: 2,
      ledgers_read: 1,
      proof: { head: f.head, tree: f.tree, run: 'second', pass: 'p1' },
    });
    const written = p.issue(legacy);
    expect(written.status, written.err).toBe(0);
    expect(extractReceipt(p.text()).receipt!.review_loop?.mode).toBe('legacy-unique-proof');
    p.verify();

    const manifestOrig = fs.readFileSync(manifest, 'utf8');
    const ledgerOrig = fs.readFileSync(ledger, 'utf8');
    const judgedOrig = fs.readFileSync(judged, 'utf8');
    const judgedVoicesOrig = fs.readFileSync(judgedVoices, 'utf8');
    const restore = () => {
      if (fs.existsSync(judgedVoices) && fs.lstatSync(judgedVoices).isSymbolicLink()) fs.unlinkSync(judgedVoices);
      fs.writeFileSync(manifest, manifestOrig);
      fs.writeFileSync(ledger, ledgerOrig);
      fs.writeFileSync(judged, judgedOrig);
      fs.writeFileSync(judgedVoices, judgedVoicesOrig);
    };
    const writeLedger = (events: any[]) => fs.writeFileSync(ledger, events.map(e => JSON.stringify(e) + '\n').join(''));

    for (const badPass of ['', '   ']) {
      write(manifest, { ...json(manifest), pass: badPass });
      expect(f.summarize(legacy).err).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
      restore();
    }
    for (const eventKind of ['rendered', 'fetch-sweep'] as const) {
      for (const wrongPass of ['p1', 'final-p2']) {
        const mutated = lines(ledger);
        const idx = mutated.findIndex((e: any) => e.event === eventKind);
        expect(idx).toBeGreaterThanOrEqual(0);
        mutated[idx] = { ...mutated[idx], pass: wrongPass };
        writeLedger(mutated);
        expect(f.summarize(legacy).err).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
        restore();
      }
    }

    const criticalVoices = [
      { ...voiceDecisions[0], severity: 'CRITICAL', reason: 'promoted blocker' },
      voiceDecisions[1],
    ];
    const criticalText = criticalVoices.map(d => JSON.stringify(d) + '\n').join('');
    fs.writeFileSync(judgedVoices, criticalText);
    const critLedger = lines(ledger);
    const lastJudgeIdx = critLedger.map((e: any) => e.event).lastIndexOf('judge');
    critLedger[lastJudgeIdx] = { ...critLedger[lastJudgeIdx], judged_sha256: promptHash(criticalText), promoted: 1 };
    writeLedger(critLedger);
    const critRes = f.summarize(legacy);
    expect(critRes.status).toBe(3);
    expect(critRes.err).toContain('REVIEW_UNRECORDED_BLOCKERS');
    restore();

    for (const which of ['first', 'last'] as const) {
      const mutated = lines(ledger);
      const idx = which === 'first'
        ? mutated.findIndex((e: any) => e.event === 'judge')
        : mutated.map((e: any) => e.event).lastIndexOf('judge');
      mutated[idx] = { ...mutated[idx], ok: false };
      writeLedger(mutated);
      expect(f.summarize(legacy).status).toBe(3);
      restore();
    }

    const outsideVoices = path.join(f.root, 'outside-voices.jsonl');
    fs.writeFileSync(outsideVoices, judgedVoicesOrig);
    fs.unlinkSync(judgedVoices);
    fs.symlinkSync(outsideVoices, judgedVoices);
    expect(f.summarize(legacy).err).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
    restore();

    const siblingVoices = path.join(dir, 'judged-copy.jsonl');
    fs.writeFileSync(siblingVoices, judgedVoicesOrig);
    fs.unlinkSync(judgedVoices);
    fs.symlinkSync(siblingVoices, judgedVoices);
    expect(f.summarize(legacy).err).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
    fs.unlinkSync(siblingVoices);
    restore();

    const dupVoiceJudge = lines(ledger);
    const firstJudgeIdx = dupVoiceJudge.findIndex((e: any) => e.event === 'judge');
    const lastVoiceJudgeIdx = dupVoiceJudge.map((e: any) => e.event).lastIndexOf('judge');
    const voiceJudge = dupVoiceJudge[lastVoiceJudgeIdx];
    dupVoiceJudge.push({ ...voiceJudge, at: new Date(Date.parse(voiceJudge.at) + 100).toISOString() });
    writeLedger(dupVoiceJudge);
    expect(f.summarize(legacy).err).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
    restore();

    const onlyVoiceJudge = lines(ledger).filter((_: any, i: number) => i !== firstJudgeIdx);
    writeLedger(onlyVoiceJudge);
    expect(f.summarize(legacy).err).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
    restore();

    const extraJudged = path.join(dir, 'judged-extra.jsonl');
    fs.writeFileSync(extraJudged, judgedVoicesOrig);
    const extraJudgeLedger = lines(ledger);
    extraJudgeLedger.push({
      ...voiceJudge,
      judged: extraJudged,
      judged_sha256: promptHash(judgedVoicesOrig),
      at: new Date(Date.parse(voiceJudge.at) + 100).toISOString(),
    });
    writeLedger(extraJudgeLedger);
    expect(f.summarize(legacy).err).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
    fs.unlinkSync(extraJudged);
    restore();

    fs.writeFileSync(judged, JSON.stringify({ id: 'extra', severity: 'LOW', reason: 'tampered' }) + '\n');
    expect(f.summarize(legacy).err).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
    restore();

    const dupOutputLedger = lines(ledger);
    const outIdx = dupOutputLedger.findIndex((e: any) => e.event === 'output' && e.reader === 'outside-voice');
    expect(outIdx).toBeGreaterThanOrEqual(0);
    const dupOut = dupOutputLedger[outIdx];
    dupOutputLedger.splice(outIdx + 1, 0, { ...dupOut, ids: [], at: dupOut.at });
    writeLedger(dupOutputLedger);
    expect(f.summarize(legacy).status).toBe(3);
    restore();

    const mWithExtra = json(manifest);
    mWithExtra.readers.push({ reader: 'targeted', stage: 'voices', role: 'targeted', title: 'targeted', state: 'planned' });
    write(manifest, mWithExtra);
    expect(f.summarize(legacy).status).toBe(3);
    restore();

    expect(f.summarize(legacy).status).toBe(0);
  }, 180_000);
});

describe('extractReceipt prior-run aggregation by run ID', () => {
  const HEAD_OLD = 'a'.repeat(40);
  const HEAD_OLD_2 = 'c'.repeat(40);
  const HEAD_CUR = 'b'.repeat(40);
  const TREE_OLD = '1'.repeat(40);
  const TREE_OLD_2 = '2'.repeat(40);
  const cleanLoop = { passes: 1, blocking_found: 0, deferred: 0, scope: 'frozen', rounds: 1 };
  const unrecLoop = { passes: 1, blocking_found: 1, deferred: 0, unrecorded: 1, rounds: 1 };
  const cleanReceipt = (overrides: Record<string, unknown> = {}) =>
    orderReceipt({ schema_version: 1, pr: 33, head: HEAD_CUR, base: 'main', version: '1.111.5.0', run: 'ship-2', review_loop: cleanLoop, ...overrides } as any);
  const withRawRuns = (receiptObj: ReturnType<typeof cleanReceipt>, linesText: readonly string[]) =>
    `${renderReceiptBlock(receiptObj)}\n\`\`\`gstack-receipt-runs\n${linesText.join('\n')}\n\`\`\`\n`;

  test('2-line abandonMarker, voided sibling, and superseded stopMarker close prior unrecorded blockers for the same non-empty run ID', () => {
    const baseBody = renderReceiptBlock(cleanReceipt());

    const abandoned2Line = placeRunEntry(
      placeRunEntry(baseBody, runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
      abandonMarker({ head: HEAD_OLD, run: 'ship-1', by: 'Captain', reason: 'superseded' }),
    );
    expect(extractReceipt(abandoned2Line).errors).toEqual([]);
    expect(bindReceipt(abandoned2Line, '33', [HEAD_CUR]).ok).toBe(true);

    // Abandoning a prior run that occurred on the same head still closes that abandoned run when a clean successor receipt exists.
    const abandonedSameHead = placeRunEntry(
      placeRunEntry(baseBody, runStub({ head: HEAD_CUR, run: 'ship-1', status: 'started', loop: unrecLoop })),
      abandonMarker({ head: HEAD_CUR, run: 'ship-1', by: 'Captain', reason: 'infra restart' }),
    );
    expect(extractReceipt(abandonedSameHead).errors).toEqual([]);

    // Path-prefixed legacy run IDs normalize to the same run ID as their sibling abandon marker.
    const pathPrefixedRun = withRawRuns(cleanReceipt(), [
      JSON.stringify({ head: HEAD_OLD, run: '/home/u/.capy/work/ship-1', status: 'started', review_loop: unrecLoop }),
      JSON.stringify(abandonMarker({ head: HEAD_OLD, run: 'ship-1', by: 'Captain', reason: 'superseded' })),
    ]);
    expect(extractReceipt(pathPrefixedRun).errors).toEqual([]);

    // 2-line voided sibling (in addition to 1-line voided stub) closes the run.
    const voided2Line = withRawRuns(cleanReceipt(), [
      JSON.stringify(runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
      JSON.stringify(runStub({ head: HEAD_OLD, run: 'ship-1', status: 'voided', loop: cleanLoop })),
    ]);
    expect(extractReceipt(voided2Line).errors).toEqual([]);

    // Real 2-line stopMarker on a superseded head (both same old head and cross-head fix commit before stop) clears when current receipt is clean.
    const stopped2Line = placeRunEntry(
      placeRunEntry(baseBody, runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
      stopMarker({ head: HEAD_OLD, tree: TREE_OLD, run: 'ship-1', review_loop: { passes: 1, blocking_found: 1, deferred: 0, rounds: 1 } }),
    );
    expect(extractReceipt(stopped2Line).errors).toEqual([]);
    expect(bindReceipt(stopped2Line, '33', [HEAD_CUR]).ok).toBe(true);

    const stoppedCrossOldHead = placeRunEntry(
      placeRunEntry(baseBody, runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
      stopMarker({ head: HEAD_OLD_2, tree: TREE_OLD_2, run: 'ship-1', review_loop: unrecLoop }),
    );
    expect(extractReceipt(stoppedCrossOldHead).errors).toEqual([]);

    // Multiple distinct closed prior runs (one abandoned, one superseded stop) coexist cleanly.
    const multiClosed = placeRunEntry(stopped2Line, runStub({ head: HEAD_OLD_2, run: 'ship-0', status: 'started', loop: unrecLoop }));
    const multiClosedDone = placeRunEntry(multiClosed, abandonMarker({ head: HEAD_OLD_2, run: 'ship-0', by: 'Captain', reason: 'parked' }));
    expect(extractReceipt(multiClosedDone).errors).toEqual([]);

    // Clean current receipt backed by fix_checks or cleared_by_trailer also supersedes an older stopped run.
    const fixCheckClean = cleanReceipt({ review_loop: { passes: 0, blocking_found: 0, deferred: 0, fix_checks: 1 } });
    const stoppedWithFixCheck = placeRunEntry(
      placeRunEntry(renderReceiptBlock(fixCheckClean), runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
      stopMarker({ head: HEAD_OLD, tree: TREE_OLD, run: 'ship-1' }),
    );
    expect(extractReceipt(stoppedWithFixCheck).errors).toEqual([]);
  });

  test('fails closed on unclosed prior runs, mismatched run IDs, and missing or empty run IDs', () => {
    const baseBody = renderReceiptBlock(cleanReceipt());

    // Unclosed prior run with unrecorded > 0 fails closed.
    const unclosed = placeRunEntry(baseBody, runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop }));
    expect(extractReceipt(unclosed).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');
    expect(bindReceipt(unclosed, '33', [HEAD_CUR]).ok).toBe(false);

    // Sibling abandon/stop/void on a DIFFERENT run ID never closes ship-1.
    for (const marker of [
      abandonMarker({ head: HEAD_OLD, run: 'ship-other', by: 'Captain', reason: 'wrong run' }),
      stopMarker({ head: HEAD_OLD, tree: TREE_OLD, run: 'ship-other' }),
      runStub({ head: HEAD_OLD, run: 'ship-other', status: 'voided', loop: cleanLoop }),
    ]) {
      const mismatched = placeRunEntry(unclosed, marker);
      expect(extractReceipt(mismatched).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');
      expect(bindReceipt(mismatched, '33', [HEAD_CUR]).ok).toBe(false);
    }

    // Missing, empty, whitespace-only, or separator-only run IDs are NEVER grouped together and always fail closed.
    for (const badRun of [undefined, '', '   ', '/', '///'] as const) {
      const runProp = badRun === undefined ? {} : { run: badRun };
      const twoMissingAbandon = withRawRuns(cleanReceipt(), [
        JSON.stringify({ head: HEAD_OLD, ...runProp, status: 'started', review_loop: unrecLoop }),
        JSON.stringify({ head: HEAD_OLD, ...runProp, mark: 'abandoned', by: 'Captain', reason: 'cannot group empty run' }),
      ]);
      expect(extractReceipt(twoMissingAbandon).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');
      expect(bindReceipt(twoMissingAbandon, '33', [HEAD_CUR]).ok).toBe(false);

      const twoMissingStop = withRawRuns(cleanReceipt(), [
        JSON.stringify({ head: HEAD_OLD, ...runProp, status: 'started', review_loop: unrecLoop }),
        JSON.stringify({ head: HEAD_OLD, ...runProp, mark: 'stop', tree: TREE_OLD }),
      ]);
      expect(extractReceipt(twoMissingStop).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');

      const singleEmptyVoid = withRawRuns(cleanReceipt(), [
        JSON.stringify({ head: HEAD_OLD, ...runProp, status: 'voided', review_loop: unrecLoop }),
      ]);
      expect(extractReceipt(singleEmptyVoid).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');
    }
  });

  test('fails closed on same-head stop, carried-from-stopped-head receipt, missing prior head, and missing or incomplete current review', () => {
    const baseBody = renderReceiptBlock(cleanReceipt());

    // Exact same-head, uppercase same-head, and short-SHA same-head stops must fail closed.
    for (const sameHeadVal of [HEAD_CUR, HEAD_CUR.toUpperCase(), HEAD_CUR.slice(0, 12)]) {
      const sameStop = withRawRuns(cleanReceipt(), [
        JSON.stringify({ head: sameHeadVal, run: 'ship-1', status: 'started', review_loop: unrecLoop }),
        JSON.stringify({ head: sameHeadVal, run: 'ship-1', mark: 'stop', tree: TREE_OLD }),
      ]);
      expect(extractReceipt(sameStop).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');
      expect(bindReceipt(sameStop, '33', [HEAD_CUR]).ok).toBe(false);
    }

    // Started at HEAD_OLD + stop at HEAD_CUR (or started at HEAD_CUR + stop at HEAD_OLD) must fail closed.
    const stopOnCurrent = placeRunEntry(
      placeRunEntry(baseBody, runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
      stopMarker({ head: HEAD_CUR, tree: TREE_OLD, run: 'ship-1' }),
    );
    expect(extractReceipt(stopOnCurrent).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');

    const startedOnCurrent = placeRunEntry(
      placeRunEntry(baseBody, runStub({ head: HEAD_CUR, run: 'ship-1', status: 'started', loop: unrecLoop })),
      stopMarker({ head: HEAD_OLD, tree: TREE_OLD, run: 'ship-1' }),
    );
    expect(extractReceipt(startedOnCurrent).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');

    // A receipt carried from the stopped head (carry.from === HEAD_OLD) did not review a superseding head and must fail closed.
    const carriedFromStopped = cleanReceipt({
      carry: { from: HEAD_OLD, reason: 'release metadata', product_patch_id: 'none', changed_paths: ['metadata:changelog.d/x.md'], merge_commits: 0, range_diff: '', covers: [], reruns: [] },
    });
    const carriedBody = placeRunEntry(
      placeRunEntry(renderReceiptBlock(carriedFromStopped), runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
      stopMarker({ head: HEAD_OLD, tree: TREE_OLD, run: 'ship-1' }),
    );
    expect(extractReceipt(carriedBody).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');

    // Missing or empty prior.head with unrecorded > 0 (or empty stop.head) must fail closed.
    for (const rawLines of [
      [
        JSON.stringify({ head: '', run: 'ship-1', status: 'started', review_loop: unrecLoop }),
        JSON.stringify(stopMarker({ head: HEAD_OLD, tree: TREE_OLD, run: 'ship-1' })),
      ],
      [
        JSON.stringify({ run: 'ship-1', status: 'started', review_loop: unrecLoop }),
        JSON.stringify(stopMarker({ head: HEAD_OLD, tree: TREE_OLD, run: 'ship-1' })),
      ],
      [
        JSON.stringify(runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
        JSON.stringify({ head: '', run: 'ship-1', mark: 'stop', tree: TREE_OLD }),
      ],
    ]) {
      const missingHead = withRawRuns(cleanReceipt(), rawLines);
      expect(extractReceipt(missingHead).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');
      expect(bindReceipt(missingHead, '33', [HEAD_CUR]).ok).toBe(false);
    }

    // Current receipt missing review_loop, having zero review passes, incomplete review, or unrecorded > 0 must fail closed.
    const noLoopReceipt = orderReceipt({ schema_version: 1, pr: 33, head: HEAD_CUR, base: 'main', version: '1.111.5.0', run: 'ship-2' });
    const zeroPassReceipt = cleanReceipt({ review_loop: { passes: 0, blocking_found: 0, deferred: 0 } });
    const incompleteReceipt = cleanReceipt({ review_loop: { ...cleanLoop, review_complete: false } });
    const unrecCurrentReceipt = cleanReceipt({ review_loop: unrecLoop });
    for (const [cur, expected] of [
      [noLoopReceipt, 'REVIEW_UNRECORDED_BLOCKERS'],
      [zeroPassReceipt, 'REVIEW_UNRECORDED_BLOCKERS'],
      [incompleteReceipt, 'REVIEW_STAGES_INCOMPLETE'],
      [unrecCurrentReceipt, 'REVIEW_UNRECORDED_BLOCKERS'],
    ] as const) {
      const body = placeRunEntry(
        placeRunEntry(renderReceiptBlock(cur), runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
        stopMarker({ head: HEAD_OLD, tree: TREE_OLD, run: 'ship-1' }),
      );
      expect(extractReceipt(body).errors[0]?.message).toContain(expected);
      expect(bindReceipt(body, '33', [HEAD_CUR]).ok).toBe(false);
    }

    // Current receipt with unrecorded > 0 still fails closed even when prior run was abandoned.
    const unrecCurWithAbandon = placeRunEntry(
      placeRunEntry(renderReceiptBlock(unrecCurrentReceipt), runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
      abandonMarker({ head: HEAD_OLD, run: 'ship-1', by: 'Captain', reason: 'superseded' }),
    );
    expect(extractReceipt(unrecCurWithAbandon).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');
  });

  test('fails closed on malformed or tampered gstack-receipt-runs entries and unclosed runs blocks', () => {
    const cases: Array<[string, string]> = [
      ['invalid JSON line', withRawRuns(cleanReceipt(), ['{not-json'])],
      ['non-object JSON line', withRawRuns(cleanReceipt(), ['["array"]'])],
      ['entry missing head', withRawRuns(cleanReceipt(), [JSON.stringify({ run: 'ship-1', status: 'started', review_loop: cleanLoop })])],
      ['entry with non-string run', withRawRuns(cleanReceipt(), [JSON.stringify({ head: HEAD_OLD, run: 123, status: 'started' })])],
      ['entry with invalid status', withRawRuns(cleanReceipt(), [JSON.stringify({ head: HEAD_OLD, run: 'ship-1', status: 'closed' })])],
      ['entry with invalid mark', withRawRuns(cleanReceipt(), [JSON.stringify({ head: HEAD_OLD, run: 'ship-1', mark: 'waived' })])],
      ['entry with non-object review_loop', withRawRuns(cleanReceipt(), [JSON.stringify({ head: HEAD_OLD, run: 'ship-1', review_loop: 'none' })])],
      ['entry with negative unrecorded even with abandon', withRawRuns(cleanReceipt(), [
        JSON.stringify({ head: HEAD_OLD, run: 'ship-1', status: 'started', review_loop: { passes: 1, blocking_found: 1, deferred: 0, unrecorded: -1 } }),
        JSON.stringify(abandonMarker({ head: HEAD_OLD, run: 'ship-1', by: 'Captain', reason: 'tampered' })),
      ])],
      ['entry with string unrecorded even with abandon', withRawRuns(cleanReceipt(), [
        JSON.stringify({ head: HEAD_OLD, run: 'ship-1', status: 'started', review_loop: { passes: 1, blocking_found: 1, deferred: 0, unrecorded: '1' } }),
        JSON.stringify(abandonMarker({ head: HEAD_OLD, run: 'ship-1', by: 'Captain', reason: 'tampered' })),
      ])],
      ['malformed abandon marker missing head cannot close run', withRawRuns(cleanReceipt(), [
        JSON.stringify(runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
        JSON.stringify({ head: '', run: 'ship-1', mark: 'abandoned', by: 'Captain', reason: 'missing head' }),
      ])],
      ['unclosed gstack-receipt-runs block', `${renderReceiptBlock(cleanReceipt())}\n\`\`\`gstack-receipt-runs\n${JSON.stringify(runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop }))}\n`],
      ['second runs block hiding unclosed unrecorded run', `${withRawRuns(cleanReceipt(), [JSON.stringify({ head: HEAD_OLD, run: 'ship-0', review_loop: cleanLoop })])}\n\`\`\`gstack-receipt-runs\n${JSON.stringify(runStub({ head: HEAD_OLD_2, run: 'ship-1', status: 'started', loop: unrecLoop }))}\n\`\`\`\n`],
    ];
    for (const [label, body] of cases) {
      const ex = extractReceipt(body);
      expect(ex.errors.length, label).toBeGreaterThan(0);
      expect(bindReceipt(body, '33', [HEAD_CUR]).ok, label).toBe(false);
    }
  });
});
