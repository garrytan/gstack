import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { mergeBodySections } from '../lib/gstack-post';
import { withHoldMarkers } from '../lib/owner-hold';
import { branchRoundsPath, readBranchRoundSummary, recordBranchStop, reviewRecordIds, seriousUnjudged } from '../lib/branch-review-rounds';
import { checkReviewSummary, evaluateReviewRun, releaseReviewProblem, saveFinishReviewContext } from '../lib/review-eligibility';
import { DEFAULT_POLICY, MERGE_KEY_VERSION } from '../lib/ship-policy';
import { CHECK_IDS } from '../lib/pregate';
import { bindReceipt, extractReceipt, orderReceipt, placeReceipt, receiptRuns, renderReceiptBlock, validateReceipt } from '../lib/ship-receipt';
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
  repo.reviewed = false;
  Object.assign(repo.env, { GSTACK_MODEL_FAMILY: 'google', GSTACK_SESSION_KIND: 'spawned' });
  const { git, work, root } = repo;
  fs.mkdirSync(repo.home, { recursive: true });
  fs.writeFileSync(path.join(repo.home, '.redact-prepush-prompted'), '');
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
function dispatch(f: Fixture, blockers = 0, folder = 'p1', logged: object = {}, voicesFolder = `${folder}-voices`) {
  const { run, work, tree, ok } = f;
  const cli = (...args: string[]) => ok('review-dispatch', ...args);
  const notes: object[] = [];
  for (const voices of [false, true]) {
    const dir = path.join(run, voices ? voicesFolder : folder);
    const manifest = path.join(dir, 'pass-manifest.json');
    const ledger = path.join(dir, 'review-ledger.jsonl');
    const merged = path.join(dir, 'merged.jsonl');
    const judged = path.join(dir, 'judged.jsonl');
    cli('pass', '--base', 'main', '--out', dir, '--pass', folder, ...(voices ? ['--voices'] : []),
      '--', ...(voices ? ['--pass', '1', '--last', 'full'] : []), '--prior-rounds', '1', '--prior-full', '1', '--depth-floor', 'full', '--gate-tagged', '1');
    if (voices) cli('stage', '--manifest', manifest, '--stage', 'voices');
    for (const [i, role] of (voices ? ['outside-voice'] : ['red-team']).entries()) {
      if (role === 'red-team') cli('stage', '--manifest', manifest, '--stage', role);
      const reader = json(manifest).readers.find((r: any) => r.role === role);
      const mark = (state: string, ...a: string[]) => cli('mark', '--manifest', manifest, '--reader', reader.reader, '--state', state, ...a);
      mark('intent');
      mark('created', '--path', String(i + (voices ? 2 : 1)));
      const who = ['--ledger', ledger, '--role', role, ...(reader.name ? ['--name', reader.name] : [])];
      cli('sent', ...who, '--sent', reader.file);
      const count = role === 'red-team' ? blockers : 0;
      const infoCount = voices ? 2 : count;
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
      expect(decisions.length).toBe(voices ? 2 : blockers);
      fs.writeFileSync(judged, decisions.map(d => JSON.stringify(d) + '\n').join(''));
      if (voices) notes.push(...decisions.map(d => ({ ...d, ledger_id: `${voicesFolder}/${d.id}`, action: 'noted' })));
    }
    cli('judge', '--ledger', ledger, '--merged', merged, '--judged', judged);
    expect(cli('verify', '--ledger', ledger, ...(voices ? ['--outside-voice-out', path.join(run, 'voice.json')] : []))).toContain('VERIFY: clean');
  }
  ok('review-log', '--finish', f.start(), ...(blockers ? [] : ['--findings', path.join(run, folder, 'judged.jsonl')]), JSON.stringify({ ...pass, ...logged }));
  ok('review-log', '--finish', ok('review-log', '--start', 'adversarial-review'), JSON.stringify({ ...pass, ...logged, skill: 'adversarial-review', review_scope: undefined, findings: notes }));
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
  const landing = () => {
    const opts = { pr, pin: head, dryRun: true, acceptGateDispositions: [] };
    return withState(() => [ready(ctx, { pr, pregate }), verifyPin(ctx, opts), landDirect(ctx, opts)]);
  };
  const refusesToLand = (code: string) => {
    const v = call('ship-receipt', 'verify', '--body', body, '--root', work, '--json');
    expect(v.status, v.err + v.out).toBe(1);
    expect(v.err).toContain(code);
    for (const result of landing()) {
      expect(result.ok, JSON.stringify(result)).toBe(false);
      expect(JSON.stringify(result)).toContain(code);
    }
  };
  return { issue, verify, landing, refusesToLand, text, body };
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
    expect(json(f.summary)).toMatchObject({ passes: 1, noted: 2, review_complete: true });
    expect(json(f.summary).mode).toBeUndefined();
    const issued = p.issue();
    expect(issued.status, issued.err).toBe(0);
    p.verify();
    const original = extractReceipt(p.text()).receipt!;
    f.changeRow({ pass: undefined, review_scope: undefined });
    const before = fs.readFileSync(f.log, 'utf8');
    original.reviews = reviewRecordIds(readBranchRoundSummary(f.work, { ...process.env, ...f.repo.env }, { base: 'main' }));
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

  test('a wrong or missing round number changes nothing: the receipt is written and the change lands', () => {
    for (const [folder, logged] of [['p2', { pass: 1 }], ['p1', { pass: 3 }], ['p4', { pass: 2 }]] as const) {
      const f = fixture();
      dispatch(f, 0, folder, logged);
      const before = fs.readFileSync(f.log, 'utf8');
      const p = pipeline({ ...f, ledger: path.join(f.run, folder, 'review-ledger.jsonl') });
      const read = f.summarize();
      expect(read.status, `${folder}: ${read.err}`).toBe(0);
      expect(json(f.summary)).toMatchObject({ passes: 1, noted: 2, review_complete: true });
      expect(read.err).not.toMatch(/REVIEW_ROWS_MISSING|REVIEW_SCOPE_UNBOUND/);
      const issued = p.issue();
      expect(issued.status, issued.err).toBe(0);
      p.verify();
      expect(fs.readFileSync(f.log, 'utf8')).toBe(before);
      const receipt = extractReceipt(p.text()).receipt!;
      for (const count of [undefined, 0, 7]) {
        fs.writeFileSync(p.body, renderReceiptBlock({ ...receipt, review_loop: { ...receipt.review_loop!, passes: count as number } }));
        p.verify();
      }
    }
    const missing = fixture();
    dispatch(missing, 0, 'p2');
    missing.changeRow({ pass: undefined });
    const p = pipeline({ ...missing, ledger: path.join(missing.run, 'p2', 'review-ledger.jsonl') });
    expect(missing.summarize().status).toBe(0);
    expect(p.issue().status).toBe(0);
    p.verify();
  }, 240_000);

  test('with a wrong round number, a review of other code, a changed answer and an unlogged round are still refused', () => {
    const f = fixture();
    dispatch(f, 0, 'p2', { pass: 1 });
    const p = pipeline({ ...f, ledger: path.join(f.run, 'p2', 'review-ledger.jsonl') });
    expect(f.summarize().status).toBe(0);
    const saved = lines(f.log)[1], log = fs.readFileSync(f.log, 'utf8');
    const refused = () => {
      const r = f.summarize();
      expect(r.status, r.out).toBe(3);
      expect(p.issue().status).toBe(3);
    };
    f.changeRow({ review_binding: { ...saved.review_binding, start_wtree: 'c'.repeat(40) } });
    refused();
    fs.writeFileSync(f.log, log);
    const answer = path.join(f.run, 'p2', 'review-ledger.jsonl'), events = fs.readFileSync(answer, 'utf8');
    fs.writeFileSync(answer, events.replaceAll(f.tree, 'd'.repeat(40)));
    refused();
    fs.writeFileSync(answer, events);
    fs.cpSync(path.join(f.run, 'p2'), path.join(f.run, 'p3'), { recursive: true });
    refused();
    fs.rmSync(path.join(f.run, 'p3'), { recursive: true });
    expect(f.summarize().status).toBe(0);
  }, 240_000);

  test('an outside voice saved under a number no other reader has does not hide a changed red-team answer', () => {
    for (const [folder, voices] of [['p1', 'p2-voices'], ['p2', 'p1-voices']] as const) {
      const f = fixture();
      dispatch(f, 0, folder, {}, voices);
      const p = pipeline({ ...f, ledger: path.join(f.run, folder, 'review-ledger.jsonl') });
      for (const answer of [path.join(folder, 'red-team.md'), path.join(voices, 'outside-voice.md')]) {
        const file = path.join(f.run, answer), saved = fs.readFileSync(file, 'utf8');
        fs.writeFileSync(file, saved.replace(/\n/, '\nedited\n'));
        const read = f.summarize();
        expect(p.issue().status, `${folder} ${voices} ${answer}: ${read.err}`).toBe(3);
        fs.writeFileSync(file, saved);
      }
      expect(f.summarize().status).toBe(0);
      expect(p.issue().status).toBe(0);
    }
  }, 240_000);

  for (const [earlier, folder, voices] of [['p2-voices', 'p3', 'p3-voices'], ['p2-voices', 'p2', 'p3-voices'], ['p2-voices', 'p2', 'p1-voices']] as const) {
    test(`an earlier outside voice saved in ${earlier} does not refuse the next round in ${folder} with its voice in ${voices}`, () => {
      const f = fixture();
      dispatch(f, 0, 'p1', {}, earlier);
      fs.writeFileSync(path.join(f.work, 'worker.ts'), 'export const size = 2;\n');
      f.repo.git('commit', '-qam', 'fix');
      f.repo.git('push', '-q', 'origin', branch);
      dispatch({ ...f, head: f.repo.git('rev-parse', 'HEAD'), tree: f.repo.git('rev-parse', 'HEAD^{tree}') }, 0, folder, { pass: Number(folder.slice(1)) }, voices);
      const read = f.summarize();
      expect(read.status, read.err).toBe(0);
      const answer = path.join(f.run, voices, 'outside-voice.md'), saved = fs.readFileSync(answer, 'utf8');
      fs.writeFileSync(answer, saved.replace(/\n/, '\nedited\n'));
      expect(f.summarize().status).toBe(3);
    }, 240_000);
  }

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

  describe('receipts and the review records behind them', () => {
    const critical = (f: Fixture, more: object = {}, row: object = {}) => f.ok('review-log', '--finish', f.start(), JSON.stringify({ ...pass, ...row, converged: false, status: 'issues_found', issues_found: 1, critical: 1,
      findings: [{ fingerprint: 'worker.ts:1:logic', severity: 'CRITICAL', blocking: true, action: 'open', ...more }] }));
    const clean = { ...pass, status: 'clean', issues_found: 0, critical: 0 };
    const log = (skill: string, row: object) => (f: Fixture) => f.ok('review-log', '--finish', f.ok('review-log', '--start', skill), JSON.stringify({ ...row, skill }));
    /** Changes the log's last line the way only gstack can write it. */
    const lastRow = (f: Fixture, patch: object) => fs.writeFileSync(f.log, lines(f.log).map((r, i, all) => JSON.stringify(i === all.length - 1 ? { ...r, ...patch } : r) + '\n').join(''));
    const partial = (f: Fixture, row: object = {}) => { log('review', { ...clean, ...row })(f); lastRow(f, { scope: 'scoped' }); };
    const moved = (f: Fixture, file = 'other.ts', message = 'more', force = false): Fixture => {
      fs.writeFileSync(path.join(f.work, file), 'export const other = 1;\n');
      f.repo.git('add', '.');
      f.repo.git('commit', '-qm', message);
      f.repo.git('push', '-q', ...(force ? ['-f'] : []), 'origin', branch);
      return { ...f, head: f.repo.git('rev-parse', 'HEAD'), tree: f.repo.git('rev-parse', 'HEAD^{tree}') };
    };
    const rewrite = (f: Fixture, p: ReturnType<typeof pipeline>, ...args: string[]) => f.call('ship-receipt', 'write', '--pr', '42', '--head', f.head, '--base', 'main', '--ci', `@${path.join(f.run, 'ci.json')}`,
        '--pregate', path.join(f.run, 'pregate.json'), '--run', 'second', '--body', p.body, ...args);
    const written = (f: Fixture, p: ReturnType<typeof pipeline>, ...args: string[]) => {
      const ruled = f.call('approvals', 'rulings').out.split('\n').filter(l => l.startsWith('Ruled note:')).join('\n');
      fs.writeFileSync(p.body, `Check size.\n\n${ruled}\n<!-- gstack:agent-notes -->\n`);
      const issued = rewrite(f, p, ...args);
      expect(issued.status, issued.err).toBe(0);
      return extractReceipt(p.text()).receipt!;
    };
    /** Runs `fn` as another machine would, holding only the log lines `keep` lets through. */
    const elsewhere = (f: Fixture, fn: () => void, keep?: (row: any, i: number) => boolean) => {
      const dir = path.dirname(f.log);
      const rows = fs.readFileSync(f.log, 'utf8').split('\n').filter(Boolean);
      fs.renameSync(dir, `${dir}.aside`);
      try {
        if (keep) {
          fs.mkdirSync(dir);
          fs.writeFileSync(f.log, rows.filter((l, i) => keep(JSON.parse(l), i)).map(l => l + '\n').join(''));
        }
        fn();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.renameSync(`${dir}.aside`, dir);
      }
    };
    /** The receipt as an earlier version wrote it: with no look at the log, and no list of the reviews in it. */
    const writtenBlind = (f: Fixture, passes = 1) => {
      const p = pipeline(f);
      elsewhere(f, () => {
        f.repo.reviewed = true;
        const receipt = written(f, p);
        f.repo.reviewed = false;
        delete receipt.reviews;
        fs.writeFileSync(p.body, renderReceiptBlock({ ...receipt, review_loop: { passes, blocking_found: 0, deferred: 0 } }));
      });
      return p;
    };
    const rule = (f: Fixture, finding: string) => f.ok('approvals', 'rule', '--finding', finding, '--head', f.head, '--reason', 'ships as a disclosed note', '--by', 'Repo Owner', '--words', 'Ship it as a note', '--owner-ref', 'TEST-1:1');

    test('a receipt an earlier version wrote over an open critical is refused by verify, ready and land, until the owner rules on it', () => {
      const f = fixture();
      dispatch(f);
      critical(f);
      const later = moved(f);
      const p = writtenBlind(later);
      p.refusesToLand('worker.ts:1:logic');
      p.refusesToLand('have its owner rule on it');
      elsewhere(later, () => p.refusesToLand('does not say which reviews ran'));
      elsewhere(later, () => p.refusesToLand('does not say which reviews ran'), row => !row.critical);
      rule(later, 'worker.ts:1:logic');
      p.refusesToLand('run /gstack-ship again on the machine where the reviews ran');
      expect(written(later, p, '--review-loop', '{"passes":1,"blocking_found":0,"deferred":0}').reviews).toHaveLength(4);
      p.verify();
    }, 240_000);

    test('a clean receipt lands, and is replaced, only where every review it lists is on record', () => {
      const f = fixture();
      dispatch(f);
      expect(f.summarize().status).toBe(0);
      const p = pipeline(f);
      expect(p.issue().status).toBe(0);
      p.verify();
      elsewhere(f, () => {
        p.refusesToLand('3 of the 3 its receipt lists are missing');
        for (const r of p.landing()) expect(JSON.stringify(r)).not.toContain('blocking findings open');
      });
      elsewhere(f, () => {
        p.refusesToLand('2 of the 3 its receipt lists are missing');
        const replaced = rewrite(f, p);
        expect(replaced.status, replaced.out).toBe(3);
        expect(replaced.err).toContain('REVIEW_RECORDS_MISSING');
      }, (_, i) => i > 1);
    }, 240_000);

    test('when the machine that reviewed a change is gone, one complete clean review of the commit on another lets it land', () => {
      const f = fixture();
      dispatch(f);
      expect(f.summarize().status).toBe(0);
      const p = pipeline(f);
      expect(p.issue().status).toBe(0);
      const { reviews: _, ...counted } = extractReceipt(p.text()).receipt!;
      const listed = p.text(), onlyCounts = renderReceiptBlock({ ...counted, review_loop: { passes: 5, blocking_found: 0, deferred: 0 } });
      const refused = (at: Fixture, q: ReturnType<typeof pipeline>, why: string) => {
        const r = rewrite(at, q);
        expect([r.status, r.err.includes(why)], r.err).toEqual([3, true]);
        expect(q.landing().filter(l => l.ok)).toEqual([]);
      };
      for (const receipt of [listed, onlyCounts]) {
        const back = () => fs.writeFileSync(p.body, receipt);
        for (const [what, review] of [
          ['one second-model reader', log('codex-review', { ...clean, review_scope: undefined })],
          ['a review of part of it', partial],
          ['an unfinished review', log('review', { ...clean, completed: false, converged: false, status: 'incomplete' })],
        ] as [string, (f: Fixture) => unknown][]) elsewhere(f, () => {
          back();
          review(f);
          const r = rewrite(f, p);
          expect(r.status, `${what}: ${r.err}`).toBe(3);
          expect(p.landing().filter(l => l.ok), what).toEqual([]);
        });
        elsewhere(f, () => {
          back();
          log('review', clean)(f);
          p.refusesToLand(receipt === listed ? 'its receipt lists are missing' : 'does not say which reviews ran');
          const r = rewrite(f, p);
          expect(r.status, r.err).toBe(0);
          expect(extractReceipt(p.text()).receipt!.reviews).toHaveLength(1);
          p.verify();
        });
        elsewhere(f, () => {
          back();
          critical(f);
          log('review', { ...clean, pass: 2 })(f);
          refused(f, p, 'worker.ts:1:logic');
        });
      }
      elsewhere(f, () => {
        fs.writeFileSync(p.body, listed);
        log('review', clean)(f);
        f.ok('approvals', 'add', '--branch', branch, '--scope', 'ship_hold', '--outcome', 'rejected', '--by', 'Repo Owner', '--ask', 'Ship it?', '--words', 'hold this until Monday');
        refused(f, p, 'ship_hold');
      });
    }, 480_000);

    test('a clean review of the code before a critical never closes it when that code comes back in a new commit', () => {
      const f = fixture(), { git } = f.repo;
      const bad = moved(f);
      critical(bad, { fingerprint: 'other.ts:1:auth' });
      git('reset', '-q', '--hard', f.head);
      log('review', { ...clean, pass: 2 })(f);
      git('cherry-pick', '-n', bad.head);
      const back = moved(f, 'third.ts', 'again', true);
      const p = pipeline(back);
      fs.writeFileSync(p.body, 'Check size.\n\n<!-- gstack:agent-notes -->\n');
      const refused = rewrite(back, p);
      expect(refused.status, refused.out).toBe(3);
      expect(refused.err).toContain('other.ts:1:auth');
      log('review', { ...clean, pass: 3 })(back);
      written(back, p);
      p.verify();
    }, 240_000);

    test('a finding fixed and reviewed clean stays closed when the branch is squashed, and across the next base merge', () => {
      const f = fixture();
      critical(f);
      const later = moved(f);
      log('review', { ...clean, pass: 2 })(later);
      const p = pipeline(later), { git } = f.repo;
      written(later, p, '--review-loop', '{"passes":2,"blocking_found":1,"deferred":0}');
      p.verify();
      const carry = () => {
        const at = path.join(f.run, 'pregate.json');
        write(at, { ...json(at), head: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}') });
        return f.call('ship-receipt', 'carry', '--body', p.body, '--base', 'main', '--pregate', at);
      };
      git('reset', '-q', '--soft', git('merge-base', 'origin/main', 'HEAD'));
      git('commit', '-qm', 'squashed');
      git('push', '-qf', 'origin', branch);
      const squashed = carry();
      expect(squashed.status, squashed.err).toBe(0);
      expect(extractReceipt(p.text()).receipt!.head).toBe(git('rev-parse', 'HEAD'));
      git('checkout', '-q', 'main');
      fs.mkdirSync(path.join(f.work, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(f.work, 'docs', 'guide.md'), 'How to set the size.\n');
      git('add', '.');
      git('commit', '-qm', 'main moves');
      git('push', '-q', 'origin', 'main');
      git('checkout', '-q', branch);
      git('merge', '-q', '--no-edit', 'origin/main');
      const merged = carry();
      expect(merged.status, merged.err).toBe(0);
    }, 240_000);

    test('a new commit reviewed in full on another machine lands there, unless the pull request shows a hold', () => {
      const f = fixture();
      dispatch(f);
      expect(f.summarize().status).toBe(0);
      const p = pipeline(f);
      expect(p.issue().status).toBe(0);
      const listed = p.text(), later = moved(f), q = pipeline(later);
      elsewhere(later, () => {
        fs.writeFileSync(q.body, listed);
        log('review', clean)(later);
        const r = rewrite(later, q);
        expect(r.status, r.err).toBe(0);
        q.verify();
        const held = withHoldMarkers(listed, [{ run: 'held-1', head: f.head, tree: f.tree, at: new Date().toISOString(), reason: 'owner hold' }]);
        fs.writeFileSync(q.body, held);
        const refused = rewrite(later, q);
        expect(refused.status, refused.err).toBe(3);
        expect(q.landing().filter(l => l.ok)).toEqual([]);
      });
    }, 240_000);

    test('a receipt that only counts reviews is replaced once this machine has one full review of the commit, whatever the count', () => {
      const f = fixture();
      const p = writtenBlind(f, 9);
      const refused = rewrite(f, p);
      expect(refused.status, refused.out).toBe(3);
      expect(refused.err).toContain('this machine has no finished one of that code on record');
      const worker = path.join(f.work, 'worker.ts'), committed = fs.readFileSync(worker, 'utf8');
      fs.writeFileSync(worker, 'export const size = 7;\n');
      log('review', clean)(f);
      fs.writeFileSync(worker, committed);
      expect(rewrite(f, p).err).toContain('this machine has no finished one of that code on record');
      dispatch(f);
      const counted = p.text();
      expect(rewrite(f, p).status).toBe(0);
      p.verify();
      const unread = (at: Fixture, body = counted) => {
        const after = pipeline(at);
        fs.writeFileSync(after.body, body);
        const r = rewrite(at, after);
        expect(r.status, r.out).toBe(3);
        expect(r.err).toContain('this machine has no finished one of that code on record');
      };
      f.repo.git('checkout', '-qb', 'stack', 'main');
      const stacked = moved(f, 'stacked.ts');
      f.repo.git('push', '-q', 'origin', 'stack');
      f.repo.git('checkout', '-q', branch);
      f.repo.git('merge', '-q', '--no-edit', 'stack');
      f.repo.git('push', '-q', 'origin', branch);
      const at = () => ({ ...stacked, head: f.repo.git('rev-parse', 'HEAD'), tree: f.repo.git('rev-parse', 'HEAD^{tree}') });
      unread(at(), renderReceiptBlock({ ...extractReceipt(counted).receipt!, base: 'stack' }));
      log('review', { ...pass, status: 'issues_found', completed: false, converged: false, issues_found: 1, findings: [{ fingerprint: 'worker.ts:1:logic', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }] })(at());
      f.repo.git('commit', '-q', '--allow-empty', '-m', 'same code');
      f.repo.git('push', '-q', 'origin', branch);
      unread(at());
    }, 180_000);

    test('a docs-only change with no reviews lands on a machine with no log, and its receipt says none ran', () => {
      const f = fixture();
      const { git } = f.repo;
      git('checkout', '-q', '--detach', 'origin/main');
      git('branch', '-qf', branch);
      git('checkout', '-q', branch);
      fs.mkdirSync(path.join(f.work, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(f.work, 'docs', 'guide.md'), 'How to set the size.\n');
      git('add', '.');
      git('commit', '-qm', 'docs');
      git('push', '-qf', 'origin', branch);
      const docs = { ...f, head: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}') };
      elsewhere(docs, () => {
        const p = pipeline(docs);
        const receipt = written(docs, p);
        expect(receipt.reviews).toEqual([]);
        expect(receipt.review_loop).toBeUndefined();
        p.verify();
      });
    }, 120_000);

    const unreviewed = (f: Fixture, p: ReturnType<typeof pipeline>, ...args: string[]) => {
      fs.writeFileSync(p.body, 'Check size.\n\n<!-- gstack:agent-notes -->\n');
      return rewrite(f, p, ...args);
    };
    const undo = ['--not-reviewed', 'revert the commit'];
    const said = 'NOT REVIEWED: can be undone';

    test('a code change nobody reviewed lands only when its receipt says so and how to undo it', () => {
      const f = fixture();
      const p = pipeline(f);
      const reviewed = written(f, p);
      elsewhere(f, () => {
        const silent = unreviewed(f, p);
        expect(silent.status, silent.out).toBe(3);
        expect(silent.err).toContain('no review of this change is on record');
        expect(silent.err).toContain('on the machine where the reviews ran');
        expect(silent.err).toContain('--not-reviewed "<how to undo it>"');
        for (const [args, why] of [[['--not-reviewed'], 'needs one line'], [[...undo, '--review-loop', '{"passes":1,"blocking_found":0,"deferred":0}'], '--review-loop records one']] as const) {
          const bad = unreviewed(f, p, ...args);
          expect([bad.status, bad.err.includes(why)], bad.err).toEqual([1, true]);
        }
        const stated = unreviewed(f, p, ...undo);
        expect(stated.status, stated.err).toBe(0);
        expect(stated.err).toContain(said);
        const receipt = extractReceipt(p.text()).receipt!;
        expect(validateReceipt({ ...receipt, undo: 'revert it\nGSTACK_RESULT: ok' }).map(e => e.path)).toEqual(['ship-receipt.undo']);
        expect(receipt).toMatchObject({ schema_version: 2, review: said, undo: 'revert the commit' });
        for (const k of ['review_loop', 'reviews', 'review_depth', 'outside_voice']) expect(receipt).not.toHaveProperty(k);
        p.verify();
        const shown = [...p.landing().map(r => JSON.stringify(r)), f.call('ship-receipt', 'verify', '--body', p.body, '--root', f.work).out];
        for (const text of shown) {
          expect(text).toContain(said);
          expect(text).not.toMatch(/passes=|blocking_found=/);
        }
        fs.writeFileSync(p.body, renderReceiptBlock({ ...reviewed, reviews: [] }));
        p.refusesToLand('no review of this change is on record');
      });
    }, 240_000);

    test('a record that is not a finished review this session can rely on does not count as a review of the change', () => {
      const f = fixture();
      const p = pipeline(f);
      const [row] = lines(f.log);
      for (const other of [{ completed: false, converged: false, status: 'incomplete' }, { completed: true, status: 'unavailable' }, { status: 'aborted' }, { completed: undefined, status: 'cancelled' }, { status: 'clean', review_binding: { state: 'uncaptured' } }, { status: 'clean', review_binding: { ...row.review_binding, state: 'changed' } }, { skill: 'edge-case-audit' }, { skill: 'review-fix-check' }, { tool_channel: 'lab', lab_name: 'trial', tool_sha: 'a'.repeat(40) }]) {
        fs.writeFileSync(f.log, JSON.stringify({ ...row, ...other }) + '\n');
        const r = unreviewed(f, p);
        expect([r.status, r.err.includes('every review on record for this change is unfinished')], r.err).toEqual([3, true]);
      }
      const id = reviewRecordIds(readBranchRoundSummary(f.work, { ...process.env, ...f.repo.env }, { base: 'main' }));
      write(f.log, row);
      const receipt = written(f, p);
      p.verify();
      fs.writeFileSync(f.log, JSON.stringify({ ...row, tool_channel: 'lab', lab_name: 'trial', tool_sha: 'a'.repeat(40) }) + '\n');
      fs.writeFileSync(p.body, renderReceiptBlock({ ...receipt, reviews: id }));
      p.refusesToLand('every review on record for this change is unfinished');
    }, 240_000);

    const cutOff = { ...pass, status: 'incomplete', completed: false, converged: false, issues_found: 0, critical: 0, findings: [] };
    /** Starts the change's review and leaves its one reader unfinished, with `reply` saved when it gave one. */
    const unfinished = (f: Fixture, reply?: string) => {
      const manifest = path.join(f.primary, 'pass-manifest.json');
      f.ok('review-dispatch', 'pass', '--base', 'main', '--out', f.primary, '--pass', 'p1', '--', '--prior-rounds', '1', '--prior-full', '1', '--depth-floor', 'full', '--gate-tagged', '1');
      f.ok('review-dispatch', 'stage', '--manifest', manifest, '--stage', 'red-team');
      f.start();
      if (reply) fs.writeFileSync(path.join(f.primary, 'red-team.md'), `REVIEWED_TREE: ${f.tree} ${f.work}\n${reply}\n`);
    };
    const stopped = (f: Fixture, p: ReturnType<typeof pipeline>) => {
      fs.writeFileSync(p.body, 'Check size.\n\n<!-- gstack:agent-notes -->\n');
      f.ok('ship-receipt', 'stop', '--body', p.body, '--run', 'second', '--since', f.since);
      return receiptRuns(p.text()).at(-1)!;
    };

    test('a change that can be undone lands when a review of it started, stopped or finished clean and nothing it found is open', () => {
      const f = fixture();
      const p = pipeline(f);
      const lands = () => {
        const r = rewrite(f, p, ...undo);
        expect(r.status, r.err).toBe(0);
        p.verify();
      };
      const fresh = () => fs.writeFileSync(p.body, 'Check size.\n\n<!-- gstack:agent-notes -->\n');
      fresh();
      lands();
      unfinished(f);
      fresh();
      lands();
      log('review', cutOff)(f);
      fresh();
      lands();
      log('review', { ...clean, converged: false })(f);
      expect(stopped(f, p)).toMatchObject({ mark: 'stop', review_loop: { blocking_found: 0 } });
      lands();
      elsewhere(f, () => {
        for (const more of [{ reviews: ['0123456789abcdef'] }, { review_loop: { passes: 1, blocking_found: 0, deferred: 0 } }]) {
          fs.writeFileSync(p.body, renderReceiptBlock({ schema_version: 1, pr: 42, head: f.head, base: 'main', ...more }));
          lands();
        }
      });
      log('review', clean)(f);
      fresh();
      lands();
    }, 240_000);

    test('a serious finding from a review that did not finish still blocks a change that can be undone', () => {
      for (const raise of [(f: Fixture) => unfinished(f, 'REVIEW_VERDICT: blocking=1\n\n[CRITICAL] [F-1] worker.ts:1 — Deletes the rows\nBlocks: yes'), (f: Fixture) => unfinished(f, '[CRITICAL] worker.ts:1 — Deletes the rows'), (f: Fixture) => { unfinished(f); critical(f); }]) {
        const f = fixture();
        const p = pipeline(f);
        expect(unreviewed(f, p, ...undo).status).toBe(0);
        const before = p.text();
        raise(f);
        const refused = rewrite(f, p, ...undo);
        expect([refused.status, refused.err.includes('worker.ts:1:')], refused.err).toEqual([3, true]);
        fs.writeFileSync(p.body, before);
        p.refusesToLand('worker.ts:1:');
      }
      const f = fixture(), p = pipeline(f), retry = path.join(path.dirname(path.dirname(f.primary)), 'retry', 'p1');
      const attempt = (out: string) => {
        f.ok('review-dispatch', 'pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--prior-rounds', '1', '--prior-full', '1', '--depth-floor', 'full', '--gate-tagged', '1');
        f.ok('review-dispatch', 'stage', '--manifest', path.join(out, 'pass-manifest.json'), '--stage', 'red-team');
      };
      const blocked = () => {
        const refused = unreviewed(f, p, ...undo);
        expect([refused.status, refused.err.includes('worker.ts:1:')], refused.err).toEqual([3, true]);
      };
      attempt(f.primary);
      fs.writeFileSync(path.join(f.primary, 'red-team.md'), `REVIEWED_TREE: ${f.tree} ${f.work}\n[CRITICAL] worker.ts:1 — Deletes the rows\n`);
      f.ok('review-dispatch', 'mark', '--manifest', path.join(f.primary, 'pass-manifest.json'), '--reader', 'red-team', '--state', 'failed');
      blocked();
      attempt(retry);
      f.ok('review-dispatch', 'cancel', '--ledger', path.join(retry, 'review-ledger.jsonl'), '--role', 'red-team', '--reason', 'started again');
      blocked();
    }, 240_000);

    const body = 'Check size.\n\n<!-- gstack:agent-notes -->\n';
    const unfinishedHere = (f: Fixture, p: ReturnType<typeof pipeline>) => {
      const r = rewrite(f, p, ...undo);
      expect([r.status, r.err.includes('records a review at')], r.err).toEqual([3, true]);
    };

    test('a serious finding in the pull request\'s record of an unfinished review blocks on any machine until a review finishes', () => {
      const f = fixture();
      unfinished(f);
      critical(f);
      const p = pipeline(f);
      const stop = stopped(f, p);
      expect(stop).toMatchObject({ mark: 'stop', review_loop: { blocking_found: 1 } });
      const later = moved(f), there = pipeline(later);
      const none = { head: later.head, run: 'third', status: 'started', review_loop: { passes: 0, blocking_found: 0, deferred: 0 } };
      const started = { ...none, run: 'second', review_loop: { passes: 1, blocking_found: 1, deferred: 0 } }, unrecorded = { ...started, review_loop: { passes: 1, blocking_found: 0, unrecorded: 1, deferred: 0 } };
      const says = (...runs: object[]) => fs.writeFileSync(there.body, `${body}\n\`\`\`gstack-receipt-runs\n${runs.map(r => JSON.stringify(r)).join('\n')}\n\`\`\`\n`);
      elsewhere(later, () => {
        says({ head: f.head, run: 'first', reviews: 1, review_loop: started.review_loop }, none);
        expect(rewrite(later, there, ...undo).status).toBe(0);
        says(none);
        expect(rewrite(later, there, ...undo).status).toBe(0);
        const landed = there.text(), mine = extractReceipt(landed).receipt!;
        for (const runs of [[stop], [started], [unrecorded], [stop, none], [stop, { head: later.head, run: 'second', review_loop: started.review_loop }], [{ head: f.head, run: 'first', review_loop: started.review_loop }], [stop, { head: f.head, run: 'second', mark: 'abandoned', by: 'Sam', reason: 'machine gone' }]]) {
          says(...runs);
          unfinishedHere(later, there);
        }
        fs.writeFileSync(there.body, landed.replace(JSON.stringify(none), JSON.stringify(stop)));
        there.refusesToLand('records a review at');
        for (const more of [{ blocking_found: 1 }, { blocking_found: 0, unrecorded: 1 }]) {
          const older = `${body}\n${renderReceiptBlock({ schema_version: 1, pr: 42, head: later.head, base: 'main', review_loop: { passes: 1, deferred: 0, ...more } })}`;
          fs.writeFileSync(there.body, older);
          const refused = rewrite(later, there, ...undo);
          expect([refused.status, refused.err.includes('REVIEW_RECORDS_MISSING'), there.text()], refused.err).toEqual([3, true, older]);
          for (const run of ['first', 'second']) {
            fs.writeFileSync(there.body, placeReceipt(older.replace('"pr"', () => `"run": ${JSON.stringify(run)},\n  "pr"`), mine));
            there.refusesToLand('unrecorded' in more ? '' : 'records a review at');
          }
        }
      });
      f.ok('approvals', 'rule', '--finding', 'worker.ts:1:logic', '--head', later.head, '--by', 'Sam Reviewer', '--owner-ref', 'TEAM-7:2026-12-23T03:40:00Z', '--words', 'accept it', '--reason', 'the row can be hidden again');
      says(none);
      const ruled = f.call('approvals', 'rulings').out.split('\n').filter(l => l.startsWith('Ruled note:')).join('\n');
      fs.writeFileSync(there.body, there.text().replace('Check size.', () => `Check size.\n\n${ruled}`));
      const held = rewrite(later, there, ...undo);
      expect(held.status, held.err).toBe(0);
    }, 240_000);

    test('the pull request keeps an unfinished review\'s serious finding when the run is voided, trimmed, or counted nothing itself', () => {
      const f = fixture(), p = pipeline(f);
      const fresh = () => fs.writeFileSync(p.body, body);
      const stub = (at: Fixture, ...args: string[]) => { at.ok('ship-receipt', 'stub', '--body', p.body, '--run', 'second', ...args); return receiptRuns(p.text()).at(-1)!; };
      const one = { review_loop: { blocking_found: 1 } }, counted = ['--review-loop', '{"passes":1,"blocking_found":1,"deferred":0}'];
      fresh();
      stub(f, ...counted);
      expect(stub(f, '--void')).toMatchObject({ status: 'voided', ...one });
      unfinishedHere(f, p);
      for (let n = 0; n < 32; n++) fs.writeFileSync(p.body, placeRunEntry(p.text(), { head: f.head, run: `later-${n}`, status: 'started', review_loop: { passes: 1, blocking_found: 0, deferred: 0 } }));
      unfinishedHere(f, p);
      const clear = { head: f.head, run: 'first', status: 'started', review_loop: { passes: 1, blocking_found: 0, deferred: 0 } }, found = { ...clear, ...one, run: 'second', review_loop: { ...clear.review_loop, blocking_found: 1 } };
      const fence = (run: object) => `\n\`\`\`gstack-receipt-runs\n${JSON.stringify(run)}\n\`\`\`\n`;
      fs.writeFileSync(p.body, body + fence(clear) + fence(found));
      const torn = rewrite(f, p, ...undo);
      expect([torn.status, torn.err.includes('part of the run history')], torn.err).toEqual([3, true]);
      f.ok('ship-receipt', 'stub', '--body', p.body, '--run', 'third');
      const kept = rewrite(f, p, ...undo);
      expect([kept.status, kept.err.includes('part of the run history')], kept.err).toEqual([3, true]);
      fresh();
      expect(rewrite(f, p, '--run', 'second', ...undo).status).toBe(0);
      const mine = extractReceipt(p.text()).receipt!;
      expect(receiptRuns(placeReceipt(body + fence(found), { ...mine, run: 'second' })) as object[]).toEqual([found]);
      expect(receiptRuns(placeRunEntry(body + fence(found), runStub({ head: f.head, run: 'second', status: 'voided', loop: { passes: 0, blocking_found: 0, deferred: 0 } }))).at(-1)).toMatchObject({ status: 'voided', ...one });
      expect(receiptRuns(mergeBodySections(body + fence(found), `${body}Extra notes\n`).body) as object[]).toEqual([found]);
      for (const raise of [
        (at: Fixture) => unfinished(at, '[CRITICAL] worker.ts:1 — Deletes the rows'),
        (at: Fixture) => at.ok('review-log', JSON.stringify({ skill: 'codex-review', status: 'issues_found', gate: 'fail', findings: 1, findings_fixed: 0, commit: at.head.slice(0, 7), commit_full: at.head, timestamp: new Date().toISOString() })),
        (at: Fixture) => recordBranchStop(at.work, { ...process.env, ...at.repo.env }, { run: 'earlier', head: at.head, tree: at.tree, passes: 1, unresolvedBlockers: ['worker.ts:1:logic'] }),
      ]) {
        const at = fixture();
        raise(at);
        fresh();
        expect(stub(at)).toMatchObject(one);
        fresh();
        expect(stub(at, '--void')).toMatchObject(one);
      }
      log('codex-review', { ...pass, converged: false, status: 'issues_found', issues_found: 1, critical: 1, findings: [{ fingerprint: 'worker.ts:1:logic', severity: 'CRITICAL', blocking: true, action: 'open' }] })(f);
      fresh();
      f.ok('ship-receipt', 'stop', '--body', p.body, '--run', 'second', '--since', f.since);
      expect(receiptRuns(p.text()).at(-1)).toMatchObject({ mark: 'stop', ...one });
    }, 240_000);

    // Value: protects=a serious finding only a stop in this machine's ledger still names, after the next commit; fails_when=the stop
    //   counts at its own tree alone, or a finished review of the fixed code no longer settles it; seam=none (real CLIs); no_claim=a lost ledger
    test('a serious finding a stop left open blocks after the next commit, with its row gone from the log, until a review finishes', () => {
      const f = fixture();
      unfinished(f);
      const rows = fs.readFileSync(f.log, 'utf8');
      critical(f);
      stopped(f, pipeline(f));
      fs.writeFileSync(f.log, rows);
      const later = moved(f), p = pipeline(later);
      const refused = unreviewed(later, p, ...undo);
      expect([refused.status, refused.err.includes('does not say whether it was answered')], refused.err).toEqual([3, true]);
      fs.writeFileSync(p.body, body);
      later.ok('ship-receipt', 'stub', '--body', p.body, '--run', 'second');
      expect(receiptRuns(p.text()).at(-1)).toMatchObject({ review_loop: { blocking_found: 1 } });
      log('review', clean)(later);
      fs.writeFileSync(p.body, body);
      expect(unreviewed(later, p, ...undo).status).toBe(0);
    }, 240_000);

    // Value: protects=a serious finding on the pull request's branch when its interrupted run is voided from another checkout; fails_when=the
    //   entry counts only the checked-out branch's reviews; seam=none (real CLI, a gh that keeps the posted body); no_claim=GitHub
    test('voiding a run from another branch still counts what the pull request\'s own branch has open', () => {
      const f = fixture(), shim = path.join(f.run, 'shim'), posted = path.join(f.run, 'posted.md');
      critical(f);
      fs.mkdirSync(shim);
      const view = path.join(f.run, 'view.json');
      write(view, { body, baseRefName: 'main', headRefName: branch });
      fs.writeFileSync(path.join(shim, 'gh'), `#!/bin/sh\ncase "$1 $2" in\n"pr view") cat '${view}';;\n"pr edit") for a; do last=$a; done; cp "$last" '${posted}';;\n*) exit 1;;\nesac\n`, { mode: 0o755 });
      Object.assign(f.repo.env, { PATH: `${shim}:${process.env.PATH}` });
      for (const to of [['-b', 'elsewhere', 'main'], ['--detach', f.head]]) {
        f.repo.git('checkout', '-q', ...to);
        f.ok('ship-receipt', 'stub', '--pr', '42', '--head', f.head, '--run', 'second', '--void');
        expect(receiptRuns(fs.readFileSync(posted, 'utf8')).at(-1)).toMatchObject({ status: 'voided', review_loop: { blocking_found: 1 } });
      }
      log('review', { ...clean, completed: true })(f);
      f.ok('ship-receipt', 'stop', '--pr', '42', '--run', 'second', '--since', f.since);
      expect(receiptRuns(fs.readFileSync(posted, 'utf8')).at(-1)).toMatchObject({ mark: 'stop', review_loop: { blocking_found: 1 } });
      f.repo.git('checkout', '-q', branch);
      f.repo.git('push', '-q', 'origin', 'main:refs/heads/clean');
      f.repo.git('branch', 'clean', 'main');
      write(view, { body, baseRefName: 'main', headRefName: 'clean' });
      f.ok('ship-receipt', 'stub', '--pr', '42', '--head', f.repo.git('rev-parse', 'main'), '--run', 'second', '--void');
      expect(receiptRuns(fs.readFileSync(posted, 'utf8')).at(-1)).toMatchObject({ status: 'voided', review_loop: { blocking_found: 0 } });
    }, 240_000);

    // Value: protects=a serious finding a review saved before it was cut off, with no log row and no dispatched reader; fails_when=only the
    //   log and the readers' folders are read, or an empty start blocks; seam=none (real CLIs); no_claim=findings saved nowhere
    test('a serious finding saved by a review that was never logged blocks a change that can be undone', () => {
      const f = fixture(), p = pipeline(f), saved = path.join(f.repo.env.GSTACK_STATE_ROOT ?? f.repo.env.GSTACK_HOME!, 'review-runs', f.start());
      expect(unreviewed(f, p, ...undo).status).toBe(0);
      fs.mkdirSync(saved, { recursive: true });
      for (const [status, name, text] of [
        [0, 'findings.jsonl', '{"severity":"INFORMATIONAL","summary":"A longer name reads better"}\n'],
        [3, 'findings.jsonl', '{"severity":"CRITICAL","summary":"Deletes the rows"}\n'],
        [3, 'findings.jsonl', '{"severity":"CRITICAL","summ'],
        [3, 'reply.md', '[CRITICAL] worker.ts:1 — Deletes the rows\n\nREVIEW_VERDICT: blocking=1 at=worker.ts:1\n'],
        [0, 'notes', 'Nothing yet\n'],
        [0, 'reply.md', '[INFORMATIONAL] worker.ts:1 — A longer name reads better\n\nREVIEW_VERDICT: blocking=0\n'],
        [0, 'findings.json', '[]\n'],
        [0, 'reply.md', '{"severity":"INFORMATIONAL","summary":"A longer name"}\n\nREVIEW_VERDICT: blocking=0\n'],
        [0, 'reply.md', '{"severity":"INFORMATIONAL","summary":"A longer name reads better"}\n\nREVIEW_VERDICT: blocking=0\n'],
        [3, 'classified.json', '{"findings":[{"severity":"CRITICAL","summary":"Deletes the rows"}]}\n'],
        [3, 'reply.md', '{"type":"result","result":"[CRITICAL] worker.ts:1 — Deletes the rows\\n\\nREVIEW_VERDICT: blocking=1 at=worker.ts:1"}\n'],
        [3, 'findings.json', '{\n  "findings": [\n    {\n      "severity": "CRITICAL",\n      "summary": "Del'],
        [3, 'findings.json', '[\n  { "severity": "CRITICAL", "summary": "Deletes the rows" }\n]\n'],
        [3, 'findings.ndjson', '{"severity":"INFORMATIONAL","summary":"A longer name"}\n{"severity":"CRITICAL","summary":"Deletes the rows"}\n'],
        [0, 'row.json', '{"skill":"codex-review","gate":"pass","status":"clean","findings":0}\n'],
        [3, 'row.json', '{"skill":"codex-review","gate":"fail","status":"issues_found","findings":2}\n'],
        [3, 'reply.json', '{"critical":1,"findings":[]}\n'],
        [3, 'reply.json', '{"blocking":true,"findings":[]}\n'],
        [3, 'reply.json', '{"blocking":true,"path":"worker.ts","line":1,"summary":"Deletes the rows"}\n'],
        [3, 'reply.json', '{"blocking":2,"findings":[{"severity":"CRITICAL","summary":"Deletes the rows"}]}\n'],
        [0, 'reply.json', '{"critical":0,"gate":"pass","findings":[]}\n'],
        [3, 'findings', '{"severity":"CRITICAL","summary":"Deletes the rows"}\n'],
      ] as const) {
        fs.rmSync(saved, { recursive: true });
        fs.mkdirSync(saved);
        fs.writeFileSync(path.join(saved, name), text);
        fs.writeFileSync(p.body, body);
        const wrote = unreviewed(f, p, ...undo);
        expect(wrote.status, `${text}: ${wrote.err}`).toBe(status);
      }
      const inside = path.join(f.work, 'inside');
      fs.mkdirSync(inside);
      fs.writeFileSync(p.body, body);
      expect(runBin(f.repo, 'gstack-ship-receipt', ['stub', '--body', p.body, '--run', 'second', '--void'], {}, inside).status).toBe(0);
      expect(receiptRuns(p.text()).at(-1)).toMatchObject({ review_loop: { blocking_found: 1 } });
      expect(runBin(f.repo, 'gstack-ship-receipt', ['abandoned', '--body', p.body, '--run', 'second', '--by', 'Sam', '--reason', 'machine gone']).status).toBe(0);
      expect(receiptRuns(p.text()).at(-1)).toMatchObject({ mark: 'abandoned', review_loop: { blocking_found: 1 } });

      const sent = fixture(), there = pipeline(sent);
      dispatch(sent);
      const token = sent.start();
      sent.ok('review-dispatch', 'mark', '--manifest', path.join(sent.primary, 'pass-manifest.json'), '--log-start', 'pass:review#2', '--token', token);
      const free = unreviewed(sent, there, ...undo);
      expect(free.status, free.err).toBe(0);
      fs.mkdirSync(path.dirname(saved).replace(f.root, sent.root) + `/${token}`, { recursive: true });
      const serious = { fingerprint: 'worker.ts:1:logic', severity: 'CRITICAL', blocking: true, summary: 'Deletes the rows' };
      write(path.join(path.dirname(saved), token, 'findings.jsonl').replace(f.root, sent.root), serious);
      fs.writeFileSync(there.body, body);
      expect(unreviewed(sent, there, ...undo).status).toBe(3);

      sent.ok('review-continuity', 'snapshot', '--task', 'T1', '--base', 'main');
      sent.repo.git('checkout', '-qb', 'moved');
      sent.ok('review-continuity', 'transition', '--task', 'T1', '--from', branch, '--to', 'moved', '--base', 'main');
      fs.writeFileSync(there.body, body);
      expect(unreviewed(sent, there, ...undo).status).toBe(3);
      sent.repo.git('checkout', '-q', branch);

      const rows = fs.readFileSync(sent.log, 'utf8'), empty = { ...pass, via: undefined, completed: false, converged: false, status: 'incomplete', findings: [] };
      sent.ok('review-log', '--finish', token, JSON.stringify(empty));
      fs.writeFileSync(there.body, body);
      expect(unreviewed(sent, there, ...undo).status).toBe(3);
      fs.writeFileSync(sent.log, rows + JSON.stringify({ ...lines(sent.log).at(-1), findings: [{ ...serious, fingerprint: 'worker.ts:9:logic', action: 'fixed' }] }) + '\n');
      fs.writeFileSync(there.body, body);
      expect(unreviewed(sent, there, ...undo).status).toBe(3);
      fs.writeFileSync(sent.log, rows + JSON.stringify({ ...lines(sent.log).at(-1), completed: true, status: 'clean', findings: [{ ...serious, action: 'fixed' }] }) + '\n');
      fs.writeFileSync(there.body, body);
      const answered = unreviewed(sent, there, ...undo);
      expect(answered.status, answered.err).toBe(0);

      const left = sent.start();
      fs.mkdirSync(path.join(path.dirname(saved).replace(f.root, sent.root), left), { recursive: true });
      write(path.join(path.dirname(saved).replace(f.root, sent.root), left, 'findings.jsonl'), serious);
      sent.repo.git('checkout', '-q', 'moved');
      sent.ok('review-log', '--finish', left, JSON.stringify(empty));
      for (const at of ['moved', branch]) {
        sent.repo.git('checkout', '-q', at);
        fs.writeFileSync(there.body, body);
        expect(unreviewed(sent, there, ...undo).status, at).toBe(3);
      }

      const alone = fixture(), last = pipeline(alone), folderOf = (at: string) => path.join(path.dirname(saved).replace(f.root, alone.root), at);
      const status = () => { fs.writeFileSync(last.body, body); return unreviewed(alone, last, ...undo).status; };
      const pair = alone.start(), at = { severity: 'CRITICAL', path: 'worker.ts', line: 1 };
      fs.mkdirSync(folderOf(pair), { recursive: true });
      fs.writeFileSync(path.join(folderOf(pair), 'findings.jsonl'), [{ ...at, summary: 'Deletes the rows' }, { ...at, summary: 'Anyone can call this' }].map(x => JSON.stringify(x) + '\n').join(''));
      const before = fs.readFileSync(alone.log, 'utf8'), two = [serious, { ...serious, fingerprint: 'worker.ts:1:security' }].map(x => ({ ...x, action: 'fixed' }));
      alone.ok('review-log', '--finish', pair, JSON.stringify({ ...empty, completed: true, status: 'clean', findings: two }));
      expect(status()).toBe(0);
      const answer = lines(alone.log).at(-1)!;
      fs.writeFileSync(alone.log, before + JSON.stringify({ ...answer, findings: two.slice(1) }) + '\n');
      expect(status()).toBe(3);
      fs.appendFileSync(alone.log, JSON.stringify({ ...answer, findings: two.slice(1) }) + '\n');
      expect(status()).toBe(3);
      const [mine, other] = [1, 2].map(n => ({ ledger_id: `p1/red-team#${n}`, severity: 'CRITICAL', path: 'worker.ts', line: 1, summary: `Problem ${n}` }));
      const logs = (...findings: object[]) => fs.writeFileSync(alone.log, before + JSON.stringify({ ...answer, findings }) + '\n');
      write(path.join(folderOf(pair), 'findings.jsonl'), mine!);
      logs({ ...other, action: 'fixed' });
      expect(status()).toBe(3);
      logs({ ...mine, action: 'fixed' });
      expect(status()).toBe(0);
      write(path.join(folderOf(pair), 'findings.jsonl'), { ...mine, ledger_id: undefined, id: 'red-team#1' });
      expect(status()).toBe(0);
      fs.writeFileSync(path.join(folderOf(pair), 'findings.jsonl'), `REVIEW_VERDICT: blocking=1 at=worker.ts:1\n${JSON.stringify({ ...mine, ledger_id: undefined })}\n`);
      expect(status()).toBe(0);
      logs(two[1]!);
      write(path.join(folderOf(pair), 'findings.jsonl'), { severity: 'CRITICAL', file: 'orders.ts', line: 1, summary: serious.summary });
      expect(status()).toBe(3);
      write(path.join(folderOf(pair), 'findings.jsonl'), { severity: 'CRITICAL', file: 'worker.ts', line: 1, summary: serious.summary });
      expect(status()).toBe(0);
      fs.writeFileSync(alone.log, before);
      expect(status()).toBe(3);
      fs.rmSync(folderOf(pair), { recursive: true });
      expect(status()).toBe(0);
      alone.repo.git('checkout', '-q', '--detach');
      const detached = alone.start();
      alone.repo.git('checkout', '-q', branch);
      fs.mkdirSync(folderOf(detached), { recursive: true });
      write(path.join(folderOf(detached), 'findings.jsonl'), serious);
      expect(status()).toBe(3);
      fs.rmSync(folderOf(detached), { recursive: true });
      const again = alone.start(), open = { ...empty, via: 'ship', findings: [{ ...serious, action: 'open' }] };
      alone.ok('review-log', '--finish', again, JSON.stringify(open));
      expect(status()).toBe(3);
      const row = lines(alone.log).at(-1)!, log = fs.readFileSync(alone.log, 'utf8');
      fs.appendFileSync(alone.log, JSON.stringify({ ...row, findings: [{ ...serious, severity: 'INFORMATIONAL', blocking: false, action: 'noted' }] }) + '\n');
      expect(status()).toBe(3);
      fs.appendFileSync(alone.log, JSON.stringify({ ...row, findings: [{ ...serious, action: 'fixed' }] }) + '\n');
      expect(status()).toBe(0);
      const said = (pass: number, action: string, more = {}) => JSON.stringify({ ...row, pass, findings: [{ ...serious, action }], ...more }) + '\n';
      fs.writeFileSync(alone.log, log);
      fs.appendFileSync(alone.log, said(1, 'fixed'));
      fs.mkdirSync(folderOf(again), { recursive: true });
      write(path.join(folderOf(again), 'findings.jsonl'), serious);
      expect(status()).toBe(0);
      fs.writeFileSync(alone.log, log.replace(JSON.stringify(row), JSON.stringify({ ...row, findings: [{ ...serious, action: 'fixed' }], review_binding: { ...row.review_binding, branch_id: '0'.repeat(64) } })));
      expect(status()).toBe(3);
      fs.rmSync(folderOf(again), { recursive: true });
      expect(status()).toBe(0);
      const voice = { skill: 'adversarial-review' }, on = moved(alone), next = pipeline(on), after = (...rows: string[]) => { fs.writeFileSync(alone.log, before + rows.join('')); return unreviewed(on, next, ...undo).status; };
      expect(after(said(1, 'fixed'), said(1, 'open', { ...voice, completed: true, status: 'issues_found' }))).toBe(3);
      expect(after(said(1, 'fixed'), said(1, 'open', { ...voice, pass: undefined, completed: true, status: 'issues_found' }))).toBe(3);
      expect(after(said(1, 'fixed'), said(2, 'open', { ...voice, commit_full: undefined, commit: String(row.commit_full).slice(0, 7), completed: true, status: 'issues_found' }))).toBe(3);
      expect(after(said(1, 'fixed'), said(1, 'open', { ...voice, completed: true, status: 'issues_found' }), JSON.stringify({ ...row, pass: 2, commit: 'd'.repeat(7), commit_full: 'd'.repeat(40), findings: [] }) + '\n')).toBe(3);
      expect(after(said(1, 'fixed'), said(1, 'fixed', { ...voice, completed: true, status: 'clean' }))).toBe(0);
      fs.writeFileSync(alone.log, before);
      const renamed = alone.start();
      fs.mkdirSync(folderOf(renamed), { recursive: true });
      write(path.join(folderOf(renamed), 'findings.jsonl'), serious);
      alone.repo.git('branch', '-m', 'renamed');
      alone.ok('review-log', '--finish', renamed, JSON.stringify(empty));
      expect(unreviewed(on, next, ...undo).status).toBe(3);
      fs.rmSync(folderOf(renamed), { recursive: true });
      expect(unreviewed(on, next, ...undo).status).toBe(0);
    }, 480_000);

    test('a fix check that found something serious blocks a change that can be undone until a review finishes', () => {
      const f = fixture(), p = pipeline(f);
      log('review-fix-check', { ...pass, pass: 2, completed: false, converged: false, status: 'incomplete' })(f);
      log('review-fix-check', { ...pass, pass: 2, completed: false, converged: false, status: 'issues_found', issues_found: 1, critical: 0, findings: [{ fingerprint: 'worker.ts:1:note', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }] })(f);
      expect(unreviewed(f, p, ...undo).status).toBe(0);
      const before = p.text();
      log('review-fix-check', { ...pass, pass: 2, converged: false, status: 'issues_found', issues_found: 1, critical: 1, findings: [{ fingerprint: 'worker.ts:1:fix-check', severity: 'CRITICAL', blocking: true, action: 'open' }] })(f);
      log('review', clean)(f);
      const refused = rewrite(f, p, ...undo);
      expect([refused.status, refused.err.includes('does not say whether it was answered')], refused.err).toEqual([3, true]);
      fs.writeFileSync(p.body, before);
      p.refusesToLand('does not say whether it was answered');
      f.ok('ship-receipt', 'stub', '--body', p.body, '--run', 'second');
      expect(receiptRuns(p.text()).at(-1)).toMatchObject({ review_loop: { blocking_found: 1 } });

      const counted = fixture(), there = pipeline(counted);
      log('review', { ...pass, via: undefined, converged: false, status: 'issues_found', issues_found: 1, critical: 1, findings: [{ fingerprint: 'worker.ts:1:logic', severity: 'CRITICAL', blocking: true, action: 'fixed' }] })(counted);
      const unlisted = unreviewed(counted, there, ...undo);
      expect([unlisted.status, unlisted.err.includes('does not say whether it was answered')], unlisted.err).toEqual([3, true]);
      lastRow(counted, { logged_branch_id: '0'.repeat(64), review_binding: undefined });
      expect(unreviewed(counted, there, ...undo).status).toBe(0);
    }, 240_000);

    test('a serious finding in a record that is no finished review, or that only counts it, blocks a change that can be undone', () => {
      const f = fixture(), rows = fs.readFileSync(f.log, 'utf8'), file = path.join(f.repo.home, 'open.jsonl');
      const serious = { fingerprint: 'worker.ts:1:logic', severity: 'CRITICAL', blocking: true, action: 'open' };
      write(file, serious);
      const later = moved(f), p = pipeline(later);
      const elsewhereFound = { ...serious, fingerprint: 'changelog.d/README.md:1:logic', locus: 'outside', scope: 'defer', action: 'deferred' };
      for (const [status, skill, row] of [
        [0, 'review', cutOff],
        [3, 'review', { ...cutOff, critical: undefined, blocking_count: 1 }],
        [3, 'review', { ...cutOff, critical: undefined, critical_gaps: 1 }],
        [3, 'review-fix-check', { ...cutOff, critical: undefined, blocking_count: 1 }],
        [3, 'review-fix-check', { ...cutOff, critical: undefined, blocking_found: 1 }],
        [3, 'review', { ...cutOff, critical: undefined, unrecorded: 1 }],
        [3, 'codex-review', { completed: true, status: 'issues_found', findings: 1, findings_fixed: 0, blocking_count: 1 }],
        [3, 'review', { ...cutOff, critical: undefined, issues_found: 1 }],
        [0, 'review', { ...cutOff, issues_found: 1, informational: 1 }],
        [3, 'codex-review', { completed: true, status: 'issues_found', gate: 'fail', findings: 0, findings_fixed: 0 }],
        [0, 'codex-review', { completed: true, status: 'issues_found', gate: 'pass', findings: 1, findings_fixed: 0 }],
        [0, 'review-late-defer', { via: 'ship', review_scope: 'frozen', status: 'issues_found', issues_found: 0, critical: 0, findings: [elsewhereFound] }],
        [3, 'review-late-defer', { via: 'ship', status: 'issues_found', critical: 1, findings: [{ ...serious, action: 'deferred' }] }],
        [3, 'adversarial-review', { via: 'ship', completed: false, status: 'issues_open', status_source: 'derived', findings_file: file, unresolved: 1, issues_found: 1, critical_gaps: 1, findings_total: 1, findings_open: 1, findings_resolved: 0 }],
        [3, 'adversarial-review', { via: 'ship', completed: false, status: 'incomplete', findings: [serious] }],
      ] as const) {
        fs.writeFileSync(f.log, rows + JSON.stringify({ skill, timestamp: new Date().toISOString(), commit_full: f.head, commit: f.head.slice(0, 7), tree: f.tree, ...row }) + '\n');
        const r = unreviewed(later, p, ...undo);
        expect(r.status, `${skill} ${JSON.stringify(row)}: ${r.err}`).toBe(status);
      }
      f.repo.git('push', '-q', 'origin', 'main~1:refs/heads/release');
      fs.writeFileSync(f.log, rows + JSON.stringify({ skill: 'review-late-defer', timestamp: new Date().toISOString(), commit_full: f.head, commit: f.head.slice(0, 7), tree: f.tree, via: 'ship', review_scope: 'frozen', status: 'issues_found', issues_found: 0, critical: 0, findings: [elsewhereFound] }) + '\n');
      const env = { ...process.env, ...f.repo.env }, summary = readBranchRoundSummary(f.work, env);
      expect(['main', 'release', undefined].map(base => seriousUnjudged(f.work, env, summary, { base: base && `origin/${base}`, head: later.head }))).toEqual([false, true, true]);
      fs.writeFileSync(f.log, rows + JSON.stringify({ timestamp: new Date().toISOString(), commit_full: f.head, commit: f.head.slice(0, 7), tree: f.tree, ...cutOff, findings: [elsewhereFound] }) + '\n');
      expect(['main', 'release'].map(base => {
        fs.writeFileSync(p.body, body);
        f.ok('ship-receipt', 'stub', '--body', p.body, '--run', 'second', '--base', base);
        return receiptRuns(p.text()).at(-1)!.review_loop!.blocking_found;
      })).toEqual([0, 1]);
    }, 240_000);

    test('a change that cannot be undone still needs its review finished', () => {
      const f = fixture();
      const p = pipeline(f);
      fs.rmSync(f.log);
      unfinished(f);
      log('review', cutOff)(f);
      fs.writeFileSync(p.body, 'Check size.\n\n<!-- gstack:agent-notes -->\n');
      const r = rewrite(f, p);
      expect([r.status, r.err.includes('every review on record for this change is unfinished')], r.err).toEqual([3, true]);
    }, 120_000);

    test('an open critical is refused on the commit itself when the branch has had fewer than two reviews', () => {
      const f = fixture();
      fs.rmSync(f.log);
      critical(f);
      expect(readBranchRoundSummary(f.work, { ...process.env, ...f.repo.env }, { base: 'main' })!.rounds).toBe(1);
      writtenBlind(f).refusesToLand('worker.ts:1:logic');
    }, 120_000);

    const noted = [{ fingerprint: 'worker.ts:1:logic', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }];
    for (const [what, answer, secondModel] of [
      ['a clean single-reader row', log('codex-review', { ...clean, review_scope: undefined, pass: 3 })],
      ['a single-reader row of the same pass that lists it only as a note', log('codex-review', { ...clean, review_scope: undefined, pass: 2, findings: noted })],
      ['a second second-model row of the same pass that lists it only as a note', (f: Fixture) => {
        const row = { ...clean, review_scope: undefined, pass: 2 };
        log('codex-review', { ...row, converged: false, status: 'issues_found', issues_found: 1, critical: 1, findings: [{ fingerprint: 'worker.ts:9:lost-update', severity: 'CRITICAL', blocking: true, action: 'open' }] })(f);
        log('codex-review', { ...row, findings: [{ ...noted[0], fingerprint: 'worker.ts:9:lost-update' }] })(f);
      }, 'worker.ts:9:lost-update'],
      ['a clean full review that never mentions it', log('review', { ...clean, pass: 3 })],
      ['a clean full review that lists it only as a note', log('review', { ...clean, pass: 3, findings: noted })],
      ['a clean first pass of a new run', log('review', clean)],
    ] as [string, (f: Fixture) => unknown, string?][]) test(`an open critical logged after a good receipt still refuses it on the same commit after ${what}`, () => {
      const f = fixture();
      dispatch(f);
      expect(f.summarize().status).toBe(0);
      const p = pipeline(f);
      const issued = p.issue();
      expect(issued.status, issued.err).toBe(0);
      p.verify();
      const { reviews: _, ...earlier } = extractReceipt(p.text()).receipt!;
      if (!secondModel) critical(f, {}, { pass: 2 });
      answer(f);
      p.refusesToLand(secondModel ?? 'worker.ts:1:logic');
      fs.writeFileSync(p.body, renderReceiptBlock(earlier));
      p.refusesToLand(secondModel ?? 'worker.ts:1:logic');
    }, 240_000);

    test('an owner hold recorded as a rejected ship_hold stops landing, and the owner approving it later lets the same receipt land', () => {
      const f = fixture();
      dispatch(f);
      expect(f.summarize().status).toBe(0);
      const p = pipeline(f);
      const issued = p.issue();
      expect(issued.status, issued.err).toBe(0);
      p.verify();
      const say = (outcome: string, words: string) => {
        Bun.sleepSync(1100);
        f.ok('approvals', 'add', '--branch', branch, '--scope', 'ship_hold', '--outcome', outcome, '--by', 'Repo Owner', '--ask', 'Ship it?', '--words', words);
      };
      say('rejected', 'hold this until Monday');
      p.refusesToLand('ship_hold');
      say('approved', 'yes, ship it');
      p.verify();
    }, 240_000);

    for (const [what, skill, via, start] of [
      ['/review', 'review', undefined, 'good'], ['/review with no start token', 'review', undefined, 'none'], ['/review while someone commits', 'review', 'review', 'changed'],
      ['/codex', 'codex-review', undefined, 'good'], ['/codex with no start token', 'codex-review', undefined, 'none'], ['/gstack-ship while someone commits', 'review', 'ship', 'changed'],
    ] as const) test(`an open critical logged by ${what} is refused until it is fixed and reviewed again, or ruled on`, () => {
      const f = fixture();
      dispatch(f);
      expect(f.summarize().status).toBe(0);
      const p = pipeline(f);
      const issued = p.issue();
      expect(issued.status, issued.err).toBe(0);
      p.verify();
      const found = (at: Fixture) => {
        const row = JSON.stringify(skill === 'codex-review' ? { skill, status: 'issues_found', gate: 'fail', findings: 1, findings_fixed: 0, completed: true, converged: false } : { ...pass, skill, via, pass: via && 2, review_scope: via && 'frozen', converged: false, status: 'issues_found', issues_found: 1, critical: 1,
          findings: [{ fingerprint: 'worker.ts:1:logic', severity: 'CRITICAL', blocking: true, action: 'open' }] });
        if (start === 'none') { at.ok('review-log', row); return at; }
        const token = at.ok('review-log', '--start', skill);
        const then = start === 'changed' ? moved(at, 'during.ts') : at;
        at.ok('review-log', '--finish', token, row);
        return then;
      };
      if (skill === 'codex-review') for (const fine of [{ gate: 'pass', findings: 2 }, { gate: 'fail', findings: 2, findings_fixed: 2 }]) {
        f.ok('review-log', JSON.stringify({ skill, status: fine.gate === 'pass' ? 'clean' : 'issues_found', findings_fixed: 0, completed: true, converged: true, ...fine }));
        p.verify();
      }
      const at = found(f), runId = () => `codex-review@${f.head.slice(0, 12)}-${createHash('sha256').update(fs.readFileSync(f.log, 'utf8').trim().split('\n').at(-1)!).digest('hex').slice(0, 8)}`;
      const id = skill === 'codex-review' ? runId() : 'worker.ts:1:logic';
      expect(lines(f.log).at(-1).review_binding.state).toBe(start === 'good' ? 'incomplete' : start === 'none' ? 'uncaptured' : 'changed');
      const q = pipeline(at);
      if (at === f) p.refusesToLand(id);
      fs.writeFileSync(q.body, 'Check size.\n\n<!-- gstack:agent-notes -->\n');
      const again = rewrite(at, q);
      expect(again.status, again.out).toBe(3);
      expect(again.err).toContain(id);
      const kept = fs.readFileSync(f.log);
      rule(at, id);
      written(at, q);
      q.verify();
      if (skill === 'codex-review' && start === 'good') {
        found(at);
        expect(runId()).not.toBe(id);
        q.refusesToLand(runId());
      }
      fs.rmSync(path.join(f.repo.home, 'projects', path.basename(path.dirname(f.log)), 'approvals'), { recursive: true, force: true });
      fs.writeFileSync(f.log, kept);
      const fixed = moved(at, 'worker.ts');
      const r = pipeline(fixed);
      fs.writeFileSync(r.body, 'Check size.\n\n<!-- gstack:agent-notes -->\n');
      expect(rewrite(fixed, r).err).toContain(id);
      log('review', { ...clean, pass: 3, completed: undefined })(fixed);
      expect(rewrite(fixed, r).err).toContain(id);
      log('review', { ...clean, pass: 3 })(fixed);
      written(fixed, r);
      r.verify();
    }, 300_000);

    test('a fixed critical lands once a fix and a later clean review close it, or when the receipt records that they did', () => {
      const f = fixture();
      const rows = lines(f.log);
      Object.assign(rows[0], { critical: 1, findings: [{ fingerprint: 'worker.ts:1:logic', severity: 'CRITICAL', blocking: true, action: 'open' }] });
      fs.writeFileSync(f.log, rows.map(r => JSON.stringify(r) + '\n').join(''));
      writtenBlind(f).refusesToLand('worker.ts:1:logic');
      dispatch(f);
      expect(f.summarize().status).toBe(0);
      const p = pipeline(f);
      const issued = p.issue();
      expect(issued.status, issued.err).toBe(0);
      p.verify();
      critical(f, { ledger_id: 'p1/testing#1' });
      const later = moved(f, 'worker.ts', 'fix it\n\nReview-Finding: p1/testing#1 reader=testing');
      const q = writtenBlind(later);
      q.refusesToLand('worker.ts:1:logic');
      const { receipt } = extractReceipt(q.text());
      const claim = (commit: string, review: string) => fs.writeFileSync(q.body, renderReceiptBlock({ ...receipt!, reviews: reviewRecordIds(readBranchRoundSummary(f.work, { ...process.env, ...f.repo.env }, { base: 'main' })),
        cleared_by_trailer: [{ id: 'p1/testing#1', commit, review }] }));
      claim(later.head, later.head);
      q.refusesToLand('worker.ts:1:logic');
      const before = fs.readFileSync(f.log);
      partial(later, { pass: 2, completed: false, converged: false });
      claim(later.head, later.head);
      q.refusesToLand('worker.ts:1:logic');
      partial(later, { pass: 2 });
      claim(later.head, later.head);
      q.refusesToLand('worker.ts:1:logic');
      fs.writeFileSync(f.log, before);
      expect(recordBranchStop(f.work, { ...process.env, ...f.repo.env }, { run: 'stopped', head: later.head, tree: later.tree, passes: 1, unresolvedBlockers: ['worker.ts:1:logic'] }).ok).toBe(true);
      log('review', { ...clean, pass: 3 })(later);
      claim(later.head, later.head);
      const claimed = extractReceipt(q.text()).receipt!;
      fs.writeFileSync(q.body, renderReceiptBlock({ ...claimed, cleared_by_trailer: undefined }));
      q.refusesToLand('worker.ts:1:logic');
      claim(later.head, later.head);
      q.verify();
      const kept = fs.readFileSync(f.log);
      for (const [fingerprint, more] of [['other.ts:1:auth', { ledger_id: 'p1/testing#1' }], ['worker.ts:1:logic', { ledger_id: 'p1/testing#1' }], ['worker.ts:1:logic', {}]] as const) {
        critical(later, { fingerprint, ...more });
        log('codex-review', { ...clean, review_scope: undefined })(later);
        q.refusesToLand(fingerprint);
        fs.writeFileSync(f.log, kept);
      }
      for (const more of [{ action: 'skipped' }, { action: 'reopened' }, { ledger_id: 'p2/outside-voice#1' }]) {
        critical(later, more, { via: undefined, pass: undefined, review_scope: undefined });
        q.refusesToLand('worker.ts:1:logic');
        fs.writeFileSync(f.log, kept);
      }
      log('review', { ...clean, findings: [{ fingerprint: 'worker.ts:1:logic', ledger_id: 'p1/testing#1', severity: 'CRITICAL', blocking: true, action: 'fixed' }] })(later);
      q.verify();
    }, 240_000);
  });

  describe('rounds an earlier version added only to match a claimed count', () => {
    const env = (f: Fixture) => ({ ...process.env, ...f.repo.env });
    const claim = (f: Fixture) => {
      const { file, branch: name, slug } = branchRoundsPath(f.work, env(f));
      const at = new Date().toISOString();
      const [head, tree] = [f.repo.git('rev-parse', 'HEAD'), f.repo.git('rev-parse', 'HEAD^{tree}')];
      const kept = fs.existsSync(file) ? json(file) : { v: 1, branch: name, slug, updated_at: at, rounds: [], stops: [] };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      write(file, { ...kept, rounds: [...kept.rounds, ...['receipt', 'lab:receipt', 'stop'].map((kind, i) => ({ id: `${kind}:earlier:${head.slice(0, 12)}:${i + 1}`, round_kind: 'full', source: kind === 'stop' ? 'stop' : 'receipt', head, tree, base: 'main',
        started_at: at, completed_at: at, status: 'clean', blocking_open: [], evidence_paths: [file] }))] });
    };
    const next = (f: Fixture) => f.ok('review-plan', '--base', 'main').split('\n').find(l => l.startsWith('NEXT:'));

    test('never close the finding a stop left open, in the receipt or at landing', () => {
      const f = fixture();
      dispatch(f);
      expect(f.summarize().status).toBe(0);
      const p = pipeline(f);
      expect(p.issue().status).toBe(0);
      p.verify();
      expect(recordBranchStop(f.work, env(f), { run: 'stopped', head: f.head, tree: f.tree, passes: 1, unresolvedBlockers: ['worker.ts:1:logic'] }).ok).toBe(true);
      claim(f);
      expect(recordBranchStop(f.work, env(f), { run: 'stopped', head: f.head, tree: f.tree, passes: 9, unresolvedBlockers: [] }).ok).toBe(true);
      const summary = readBranchRoundSummary(f.work, env(f), { base: 'main' })!;
      expect(summary.unresolved_blockers).toEqual(['worker.ts:1:logic']);
      expect(summary.evidence.valid).toBe(false);
      const body = p.text();
      const again = p.issue();
      expect(again.status, again.out + again.err).toBe(3);
      expect(again.err).toContain('worker.ts:1:logic');
      fs.writeFileSync(p.body, body);
      p.refusesToLand('worker.ts:1:logic');
    }, 180_000);

    test('a receipt that claims extra passes does not close a critical logged after it', () => {
      const f = fixture();
      dispatch(f);
      const p = pipeline(f);
      write(f.summary, { passes: 5, blocking_found: 0, deferred: 0 });
      expect(p.issue().status).toBe(0);
      p.verify();
      f.ok('review-log', '--finish', f.start(), JSON.stringify({ ...pass, converged: false, status: 'issues_found', issues_found: 1, critical: 1,
        findings: [{ fingerprint: 'worker.ts:1:logic', severity: 'CRITICAL', blocking: true, action: 'open' }] }));
      const again = p.issue();
      expect(again.status, again.out + again.err).toBe(3);
      expect(again.err).toContain('worker.ts:1:logic');
    }, 120_000);

    test('count as no review, so a branch moved from another build gets its full review', () => {
      const f = fixture();
      fs.rmSync(f.log);
      claim(f);
      expect(readBranchRoundSummary(f.work, env(f), { base: 'main' })).toMatchObject({ rounds: 0, full: 0, records: [], evidence: { valid: false } });
      expect(next(f)).toStartWith('NEXT: full');
      f.ok('review-continuity', 'snapshot', '--task', 'T1', '--base', 'main');
      f.repo.git('checkout', '-qb', 'moved');
      f.ok('review-continuity', 'transition', '--task', 'T1', '--from', branch, '--to', 'moved', '--base', 'main');
      expect(next(f)).toStartWith('NEXT: full');
    }, 120_000);
  });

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
    // Unattended run must refuse push; the parent shell pushes at the verified head
    const refused = f.call('ship-release', 'push', '--branch', branch, '--base', 'main');
    expect(refused.status, refused.out + refused.err).toBe(3);
    expect(refused.out).toContain('PUSH: failed reason=PUSH_REFUSED');
    f.repo.env.GSTACK_SESSION_KIND = 'interactive';
    fs.writeFileSync(path.join(f.repo.home, '.redact-prepush-prompted'), '');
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
    const runRole = (stage: 'red-team' | 'voices', role: string, subIdx: number, body: string, extraCollect: string[] = []) => {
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

    cli('stage', '--manifest', manifest, '--stage', 'red-team');
    cli('sweep', '--manifest', manifest, '--stage', 'red-team', '--phase', 'start');
    runRole('red-team', 'red-team', 1, 'NO FINDINGS');
    cli('sweep', '--manifest', manifest, '--stage', 'red-team', '--phase', 'end');

    cli('judge', '--ledger', ledger, '--merged', merged, '--judged', judged);

    cli('stage', '--manifest', manifest, '--stage', 'voices');
    cli('sweep', '--manifest', manifest, '--stage', 'voices', '--phase', 'start');
    runRole('voices', 'outside-voice', 2, '[LOW] [V-1] worker.ts:1 — Minor note\nBlocks: no\n\n[MEDIUM] [V-2] worker.ts:2 — Advisory note\nBlocks: no',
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
    expect(baseEvents.filter((e: any) => e.event === 'rendered')).toHaveLength(2);
    expect(baseEvents.filter((e: any) => e.event === 'fetch-sweep')).toHaveLength(2);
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
    mWithExtra.readers.push({ reader: 'outside-voice/second', stage: 'voices', role: 'outside-voice', title: 'outside-voice/second', state: 'planned' });
    write(manifest, mWithExtra);
    expect(f.summarize(legacy).status).toBe(3);
    restore();

    expect(f.summarize(legacy).status).toBe(0);
  }, 180_000);

  test('carried stage tree accepts Pass 1 at carriedFromTree and Pass 2 at currentTree after a changelog.d HTML-comment edit, while failing closed on third trees, dirty workdirs, and code changes', () => {
    const f = fixture();
    dispatch(f);
    const tree1 = f.tree;

    // 1-line changelog.d/ HTML-comment edit between Pass 1 (tree1) and Pass 2 (tree2).
    const frag = path.join(f.work, 'changelog.d', `${branch}.md`);
    fs.appendFileSync(frag, '<!-- release-note: verified wording -->\n');
    f.repo.git('commit', '-qam', 'docs: add changelog fragment html comment');
    const tree2 = f.repo.git('rev-parse', 'HEAD^{tree}');
    expect(tree2).not.toBe(tree1);

    // Positive 1: Pass 1 alone carried from tree1 -> tree2 still clears cleanly.
    const carriedPass1 = f.summarize();
    expect(carriedPass1.status, carriedPass1.err + carriedPass1.out).toBe(0);
    expect(carriedPass1.err).toContain(`STAGE_TREE_CARRIED: recorded_tree=${tree1.slice(0, 12)} current_tree=${tree2.slice(0, 12)} mode=plain_docs`);
    expect(carriedPass1.err).toContain('REVIEW_ELIGIBILITY: mode=strict');
    expect(JSON.parse(carriedPass1.out)).toMatchObject({ passes: 1, review_complete: true, blocking_found: 0 });

    // Positive 2 (GBRA-1543 / gbrain#11830): Pass 2 started & finished at tree2 while Pass 1 stages carried from tree1 -> tree2.
    f.ok('review-log', '--finish', f.start(), JSON.stringify({ ...pass, pass: 2 }));
    const carriedPass2 = f.summarize();
    expect(carriedPass2.status, carriedPass2.err + carriedPass2.out).toBe(0);
    expect(carriedPass2.err).toContain(`STAGE_TREE_CARRIED: recorded_tree=${tree1.slice(0, 12)} current_tree=${tree2.slice(0, 12)} mode=plain_docs`);
    expect(carriedPass2.err).toContain('REVIEW_ELIGIBILITY: mode=strict');
    expect(JSON.parse(carriedPass2.out)).toMatchObject({ passes: 2, review_complete: true, blocking_found: 0 });

    // Negative 1: Pass 2 bound to a third stale/mutated tree (neither tree1 nor tree2) must fail closed with REVIEW_TREE_MISMATCH.
    const logBackup = fs.readFileSync(f.log, 'utf8');
    const thirdTree = 'c'.repeat(40);
    const mutatedRows = lines(f.log);
    const pass2Idx = mutatedRows.map((r: any) => r.skill === 'review' && r.pass === 2).lastIndexOf(true);
    expect(pass2Idx).toBeGreaterThanOrEqual(0);
    mutatedRows[pass2Idx] = {
      ...mutatedRows[pass2Idx],
      tree: thirdTree,
      wtree: thirdTree,
      review_binding: { ...mutatedRows[pass2Idx].review_binding, start_wtree: thirdTree, end_wtree: thirdTree },
    };
    fs.writeFileSync(f.log, mutatedRows.map((r: any) => JSON.stringify(r) + '\n').join(''));
    const thirdRes = f.summarize();
    expect(thirdRes.status).toBe(3);
    expect(thirdRes.err).toContain('REVIEW_TREE_MISMATCH');
    fs.writeFileSync(f.log, logBackup);

    // Negative 2: dirty working tree must fail closed even for a plain changelog.d edit.
    fs.appendFileSync(frag, '<!-- uncommitted edit -->\n');
    const dirtyRes = f.summarize();
    expect(dirtyRes.status).toBe(3);
    expect(dirtyRes.err).toContain('REVIEW_TREE_MISMATCH');
    expect(JSON.parse(dirtyRes.out).review_complete).toBe(false);
    f.repo.git('checkout', '--', frag);

    // Negative 3: code change between tree1 and HEAD must fail closed even alongside a changelog.d comment.
    fs.writeFileSync(path.join(f.work, 'worker.ts'), 'export const size = 2;\n');
    fs.appendFileSync(frag, '<!-- comment paired with code change -->\n');
    f.repo.git('commit', '-qam', 'feat: unreviewed code change');
    const codeRes = f.summarize();
    expect(codeRes.status).toBe(3);
    expect(codeRes.err).toContain('REVIEW_TREE_MISMATCH');
    expect(JSON.parse(codeRes.out).review_complete).toBe(false);
  }, 120_000);

  test('superseded pre-resume unavailable outside-voice output clears review-scope summary and ship-receipt write while unsuperseded unavailable still fails closed', () => {
    const setupTimedOutOutsideVoice = (f: Fixture) => {
      const cli = (...args: string[]) => f.ok('review-dispatch', ...args);
      const dir = f.primary;
      const manifest = path.join(dir, 'pass-manifest.json');
      const ledger = f.ledger;
      const merged = path.join(dir, 'merged.jsonl');
      const judged = f.judged;

      cli('pass', '--base', 'main', '--out', dir, '--pass', 'p1', '--', '--prior-rounds', '1', '--prior-full', '1', '--depth-floor', 'full', '--gate-tagged', '0');

      const runCleanReader = (role: string, subIdx: number, body: string) => {
        const reader = json(manifest).readers.find((r: any) => r.role === role);
        expect(reader, `missing planned reader ${role}`).toBeTruthy();
        cli('mark', '--manifest', manifest, '--reader', reader.reader, '--state', 'intent');
        cli('mark', '--manifest', manifest, '--reader', reader.reader, '--state', 'created', '--path', String(subIdx));
        const who = ['--ledger', ledger, '--role', role, ...(reader.name ? ['--name', reader.name] : [])];
        cli('sent', ...who, '--sent', reader.file);
        const outPath = path.join(dir, `${role}-${subIdx}.md`);
        fs.writeFileSync(outPath, `REVIEWED_TREE: ${f.tree} ${f.work}\nREVIEW_VERDICT: blocking=0\n\n${body}\n`);
        cli('collect', ...who, '--output', outPath, '--merged', merged, '--manifest', manifest);
        cli('mark', '--manifest', manifest, '--reader', reader.reader, '--state', 'collected');
      };

      cli('stage', '--manifest', manifest, '--stage', 'red-team');
      runCleanReader('red-team', 1, 'NO FINDINGS');
      cli('stage', '--manifest', manifest, '--stage', 'voices');

      const ov1 = json(manifest).readers.find((r: any) => r.reader === 'outside-voice');
      cli('mark', '--manifest', manifest, '--reader', ov1.reader, '--state', 'intent');
      cli('mark', '--manifest', manifest, '--reader', ov1.reader, '--state', 'created', '--path', '4');
      cli('sent', '--ledger', ledger, '--role', 'outside-voice', '--sent', ov1.file);
      const timeoutOut = path.join(dir, 'outside-voice-timeout.txt');
      fs.writeFileSync(timeoutOut, 'subagent timed out after 20m\n');
      cli('collect', '--ledger', ledger, '--role', 'outside-voice', '--output', timeoutOut, '--merged', merged, '--manifest', manifest,
        '--unavailable', 'subagent timed out after 20m',
        '--outside-model', 'anthropic/claude-opus-5-5', '--outside-provider', 'host-subagent', '--native-model', 'google/gemini-4-neon');
      cli('mark', '--manifest', manifest, '--reader', ov1.reader, '--state', 'failed', '--error', 'timeout');
      return { cli, dir, manifest, ledger, merged, judged };
    };

    const fUnresumed = fixture();
    const u = setupTimedOutOutsideVoice(fUnresumed);
    u.cli('judge', '--ledger', u.ledger, '--merged', u.merged, '--judged', u.judged);
    u.cli('verify', '--ledger', u.ledger, '--outside-voice-out', path.join(fUnresumed.run, 'voice.json'));
    fUnresumed.ok('review-log', '--finish', fUnresumed.start(), '--findings', u.judged, JSON.stringify(pass));
    fUnresumed.ok('review-log', '--finish', fUnresumed.ok('review-log', '--start', 'adversarial-review'), JSON.stringify({ ...pass, skill: 'adversarial-review', review_scope: undefined, findings: [] }));
    const unresumed = fUnresumed.summarize();
    expect(unresumed.status).toBe(3);
    expect(unresumed.err).toContain('REVIEW_STAGES_INCOMPLETE');
    const pUnresumed = pipeline(fUnresumed);
    const unresumedReceipt = pUnresumed.issue();
    expect(unresumedReceipt.status, unresumedReceipt.err + unresumedReceipt.out).toBe(3);
    expect(unresumedReceipt.err).toContain('RECEIPT_REVIEW_INCOMPLETE');

    const f = fixture();
    const s = setupTimedOutOutsideVoice(f);
    const resumed = s.cli('resume', '--manifest', s.manifest, '--reader', 'outside-voice');
    expect(resumed).toContain('STAGE_RESUME: reader=outside-voice');
    const ov2 = json(s.manifest).readers.find((r: any) => r.reader === 'outside-voice');
    s.cli('mark', '--manifest', s.manifest, '--reader', ov2.reader, '--state', 'intent');
    s.cli('mark', '--manifest', s.manifest, '--reader', ov2.reader, '--state', 'created', '--path', '5');
    s.cli('sent', '--ledger', s.ledger, '--role', 'outside-voice', '--sent', ov2.file);
    const resumedOut = path.join(s.dir, 'outside-voice-resumed.md');
    fs.writeFileSync(resumedOut, `REVIEWED_TREE: ${f.tree} ${f.work}\nREVIEW_VERDICT: blocking=0\n\nRecommendation: Ship as-is.\n`);
    s.cli('collect', '--ledger', s.ledger, '--role', 'outside-voice', '--output', resumedOut, '--merged', s.merged, '--manifest', s.manifest,
      '--outside-model', 'anthropic/claude-opus-5-5', '--outside-provider', 'host-subagent', '--native-model', 'google/gemini-4-neon');
    s.cli('mark', '--manifest', s.manifest, '--reader', ov2.reader, '--state', 'collected');
    s.cli('judge', '--ledger', s.ledger, '--merged', s.merged, '--judged', s.judged);

    const verified = s.cli('verify', '--ledger', s.ledger, '--manifest', s.manifest, '--outside-voice-out', path.join(f.run, 'voice.json'));
    expect(verified).toContain('VERIFY: clean');
    expect(verified).toContain('REVIEW_STAGES: complete=yes');
    expect(verified).toContain('unavailable=1');

    f.ok('review-log', '--finish', f.start(), '--findings', s.judged, JSON.stringify(pass));
    f.ok('review-log', '--finish', f.ok('review-log', '--start', 'adversarial-review'), JSON.stringify({ ...pass, skill: 'adversarial-review', review_scope: undefined, findings: [] }));

    const recoveredSummary = f.summarize();
    expect(recoveredSummary.status, recoveredSummary.err + recoveredSummary.out).toBe(0);
    expect(recoveredSummary.err).toContain('REVIEW_ELIGIBILITY: mode=strict');
    expect(json(f.summary)).toMatchObject({ passes: 1, review_complete: true, blocking_found: 0 });
    const p = pipeline(f);
    const issued = p.issue();
    expect(issued.status, issued.err + issued.out).toBe(0);
    expect(extractReceipt(p.text()).receipt!.outside_voice?.status).toBe('completed');
    p.verify();
  }, 120_000);

  test('superseded inline cyber_policy_refused returned_refusal clears review-scope summary and ship-receipt write after planCyberRetry while unsuperseded fails closed', () => {
    const setupInlineCyberRefusal = (f: Fixture) => {
      const cli = (...args: string[]) => f.ok('review-dispatch', ...args);
      const dir = f.primary;
      const manifest = path.join(dir, 'pass-manifest.json');
      const ledger = f.ledger;
      const merged = path.join(dir, 'merged.jsonl');
      const judged = f.judged;

      cli('pass', '--base', 'main', '--out', dir, '--pass', 'p1', '--', '--prior-rounds', '1', '--prior-full', '1', '--depth-floor', 'full', '--gate-tagged', '0');

      const runCleanReader = (role: string, subIdx: number, body: string) => {
        const reader = json(manifest).readers.find((r: any) => r.role === role);
        expect(reader, `missing planned reader ${role}`).toBeTruthy();
        cli('mark', '--manifest', manifest, '--reader', reader.reader, '--state', 'intent');
        cli('mark', '--manifest', manifest, '--reader', reader.reader, '--state', 'created', '--path', String(subIdx));
        const who = ['--ledger', ledger, '--role', role, ...(reader.name ? ['--name', reader.name] : [])];
        cli('sent', ...who, '--sent', reader.file);
        const outPath = path.join(dir, `${role}-${subIdx}.md`);
        fs.writeFileSync(outPath, `REVIEWED_TREE: ${f.tree} ${f.work}\nREVIEW_VERDICT: blocking=0\n\n${body}\n`);
        cli('collect', ...who, '--output', outPath, '--merged', merged, '--manifest', manifest);
        cli('mark', '--manifest', manifest, '--reader', reader.reader, '--state', 'collected');
      };

      cli('stage', '--manifest', manifest, '--stage', 'red-team');
      runCleanReader('red-team', 1, 'NO FINDINGS');
      cli('stage', '--manifest', manifest, '--stage', 'voices');

      fs.writeFileSync(path.join(dir, 'voice-models.json'), JSON.stringify({
        laneModel: 'google/gemini-4-neon',
        readers: {
          'outside-voice': { model_id: 'openai/gpt-5.4' },
        },
      }));

      const ov1 = json(manifest).readers.find((r: any) => r.reader === 'outside-voice');
      cli('mark', '--manifest', manifest, '--reader', ov1.reader, '--state', 'intent');
      cli('mark', '--manifest', manifest, '--reader', ov1.reader, '--state', 'created', '--path', '4');
      cli('sent', '--ledger', ledger, '--role', 'outside-voice', '--sent', ov1.file);
      const refusalOut = path.join(dir, 'outside-voice-refusal.txt');
      fs.writeFileSync(refusalOut, 'OpenAI key declined the request: cyber_policy: cannot review this security-sensitive change.\n');
      const collectedRefusal = f.call('review-dispatch', 'collect', '--ledger', ledger, '--role', 'outside-voice', '--output', refusalOut, '--merged', merged, '--manifest', manifest,
        '--outside-model', 'openai/gpt-5.4', '--outside-provider', 'host-subagent', '--native-model', 'google/gemini-4-neon');
      expect(collectedRefusal.status).toBe(1);
      expect(collectedRefusal.out).toContain('kind=returned_refusal');
      expect(collectedRefusal.out).toContain('refusal_code=cyber_policy_refused');
      return { cli, dir, manifest, ledger, merged, judged, refusalOut };
    };

    const fBlocked = fixture();
    const b = setupInlineCyberRefusal(fBlocked);
    b.cli('judge', '--ledger', b.ledger, '--merged', b.merged, '--judged', b.judged);
    fBlocked.ok('review-log', '--finish', fBlocked.start(), '--findings', b.judged, JSON.stringify(pass));
    fBlocked.ok('review-log', '--finish', fBlocked.ok('review-log', '--start', 'adversarial-review'), JSON.stringify({ ...pass, skill: 'adversarial-review', review_scope: undefined, findings: [] }));
    const blockedSummary = fBlocked.summarize();
    expect(blockedSummary.status).toBe(3);
    expect(blockedSummary.err).toContain('REVIEW_STAGES_INCOMPLETE');

    const f = fixture();
    const s = setupInlineCyberRefusal(f);
    const plannedRetry = s.cli('retry', '--manifest', s.manifest, '--reader', 'outside-voice', '--error-file', s.refusalOut);
    expect(plannedRetry).toContain('RETRY: reader=outside-voice/opus-read-only');
    s.cli('stage', '--manifest', s.manifest, '--stage', 'voices');
    const retryReader = json(s.manifest).readers.find((r: any) => r.reader === 'outside-voice/opus-read-only');
    expect(retryReader, 'missing planned retry reader outside-voice/opus-read-only').toBeTruthy();
    s.cli('mark', '--manifest', s.manifest, '--reader', retryReader.reader, '--state', 'intent');
    s.cli('mark', '--manifest', s.manifest, '--reader', retryReader.reader, '--state', 'created', '--path', '5');
    s.cli('sent', '--ledger', s.ledger, '--role', 'outside-voice', '--name', retryReader.name, '--sent', retryReader.file);
    const retryOut = path.join(s.dir, 'outside-voice-retry.md');
    fs.writeFileSync(retryOut, `REVIEWED_TREE: ${f.tree} ${f.work}\nREVIEW_VERDICT: blocking=0\n\nRecommendation: Ship as-is.\n`);
    s.cli('collect', '--ledger', s.ledger, '--role', 'outside-voice', '--name', retryReader.name, '--output', retryOut, '--merged', s.merged, '--manifest', s.manifest,
      '--outside-model', 'anthropic/claude-opus-5-5', '--outside-provider', 'host-subagent', '--native-model', 'google/gemini-4-neon');
    s.cli('mark', '--manifest', s.manifest, '--reader', retryReader.reader, '--state', 'collected');
    s.cli('judge', '--ledger', s.ledger, '--merged', s.merged, '--judged', s.judged);

    const verified = s.cli('verify', '--ledger', s.ledger, '--manifest', s.manifest, '--outside-voice-out', path.join(f.run, 'voice.json'));
    expect(verified).toContain('VERIFY: clean');
    expect(verified).toContain('REVIEW_STAGES: complete=yes');

    f.ok('review-log', '--finish', f.start(), '--findings', s.judged, JSON.stringify(pass));
    f.ok('review-log', '--finish', f.ok('review-log', '--start', 'adversarial-review'), JSON.stringify({ ...pass, skill: 'adversarial-review', review_scope: undefined, findings: [] }));

    const recoveredSummary = f.summarize();
    expect(recoveredSummary.status, recoveredSummary.err + recoveredSummary.out).toBe(0);
    expect(recoveredSummary.err).toContain('REVIEW_ELIGIBILITY: mode=strict');
    expect(json(f.summary)).toMatchObject({ passes: 1, review_complete: true, blocking_found: 0 });
    const p = pipeline(f);
    const issued = p.issue();
    expect(issued.status, issued.err + issued.out).toBe(0);
    expect(extractReceipt(p.text()).receipt!.outside_voice?.status).toBe('completed');
    p.verify();
  }, 120_000);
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

describe('evaluateReviewRun carried stage tree eligibility', () => {
  const T0 = '0'.repeat(40);
  const T1 = '1'.repeat(40);
  const T2 = '2'.repeat(40);
  const T3 = '3'.repeat(40);
  const ROOT = '/tmp/carry-eval-repo';
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  const makeRow = (passNum: number, tree: string, overrides: Record<string, unknown> = {}) => ({
    skill: 'review',
    via: 'ship',
    pass: passNum,
    review_scope: 'frozen',
    completed: true,
    converged: true,
    tree,
    wtree: tree,
    review_binding: { state: 'verified', start_wtree: tree, end_wtree: tree, started_at: '2026-12-14T20:00:00Z' },
    findings: [],
    ...overrides,
  });

  const makeLedger = (runDir: string, dirName: string, tree: string, reportedTree = tree) => {
    const dir = path.join(runDir, dirName);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'review-ledger.jsonl');
    const fullTree = `${tree} ${ROOT}`;
    const fullReported = `${reportedTree} ${ROOT}`;
    fs.writeFileSync(file, [
      JSON.stringify({ event: 'rendered', reader: 'specialist:batched', sha256: 'carry-sha', tree: fullTree }),
      JSON.stringify({ event: 'sent', reader: 'specialist:batched', sha256: 'carry-sha' }),
      JSON.stringify({ event: 'output', reader: 'specialist:batched', review: true, ids: [], tree: fullTree, reported_tree: fullReported, tree_ok: true }),
    ].join('\n') + '\n');
    return file;
  };

  const baseSummary = (overrides: Record<string, unknown> = {}) => ({
    passes: 2,
    blocking_found: 0,
    deferred: 0,
    noted: 0,
    fixed: 0,
    scope: 'frozen' as const,
    review_complete: true,
    review_tree: `${T2} ${ROOT}` as string | null | undefined,
    ...overrides,
  });

  const baseInput = (overrides: Partial<Parameters<typeof evaluateReviewRun>[0]> = {}): Parameters<typeof evaluateReviewRun>[0] => ({
    summary: baseSummary(),
    rows: [makeRow(1, T1), makeRow(2, T2)],
    files: [],
    since: '2026-12-14T19:00:00Z',
    base: 'main',
    unlogged: [],
    blockers: 0,
    allowLegacy: false,
    carriedFromTree: T1,
    ...overrides,
  });

  test('accepts carried Pass 1 at carriedFromTree and Pass 2 at currentTree, including carried pass ledgers', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-carry-pos-'));
    tempDirs.push(runDir);
    const p1Ledger = makeLedger(runDir, 'p1', T1);
    const p2LedgerCarried = makeLedger(runDir, 'p2', T1);
    const p1VoicesCurrent = makeLedger(runDir, 'p1-voices', T2);

    // Pass 1 carried from T1 -> T2 (final pass bound to carriedFromTree).
    expect(evaluateReviewRun(baseInput({
      summary: baseSummary({ passes: 1 }),
      rows: [makeRow(1, T1)],
      files: [p1Ledger],
    }))).toEqual({ mode: 'strict' });

    // Pass 1 at T1 + Pass 2 at T2 (currentTree), with Pass 1 ledger at T1.
    expect(evaluateReviewRun(baseInput({
      rows: [makeRow(1, T1), makeRow(2, T2)],
      files: [p1Ledger],
    }))).toEqual({ mode: 'strict' });

    // Pass 2 ledger rendered on T1 (carriedFromTree) while Pass 2 row logged at T2 (currentTree).
    expect(evaluateReviewRun(baseInput({
      rows: [makeRow(1, T1), makeRow(2, T2)],
      files: [p1Ledger, p2LedgerCarried],
    }))).toEqual({ mode: 'strict' });

    // Pass 1 ledger at T1 + p1-voices ledger at T2 with Pass 1 row bound to T1 during active carry.
    expect(evaluateReviewRun(baseInput({
      summary: baseSummary({ passes: 1 }),
      rows: [makeRow(1, T1)],
      files: [p1Ledger, p1VoicesCurrent],
    }))).toEqual({ mode: 'strict' });

    // Earlier Pass 1 at T0 (before a code fix) + carried Pass 2 at T2 (with p2 ledger at T1) passes when Pass 1 ledger matches T0.
    const priorRunDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-carry-prior-'));
    tempDirs.push(priorRunDir);
    const p1T0Ledger = makeLedger(priorRunDir, 'p1', T0);
    const p2T1Ledger = makeLedger(priorRunDir, 'p2', T1);
    expect(evaluateReviewRun(baseInput({
      rows: [makeRow(1, T0, { converged: false }), makeRow(2, T2)],
      files: [p1T0Ledger, p2T1Ledger],
    }))).toEqual({ mode: 'strict' });

    // Open-blocker summary during active carry accepts incomplete state bound cleanly to currentTree or carriedFromTree.
    for (const openTree of [T2, T1]) {
      expect(evaluateReviewRun(baseInput({
        summary: baseSummary({ blocking_found: 1, open: ['worker.ts:1:check'] }),
        rows: [makeRow(1, T1), makeRow(2, openTree, { converged: false, review_binding: { state: 'incomplete', start_wtree: openTree, end_wtree: openTree } })],
      }))).toEqual({ mode: 'strict' });
    }
  });

  test('fails closed on third trees, split-tree rows, absent or invalid carriedFromTree, missing currentTree, and tampered ledgers', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-carry-neg-'));
    tempDirs.push(runDir);
    const p2T3 = makeLedger(runDir, 'p2', T3);

    // 1. Third stale/mutated tree matching neither currentTree (T2) nor carriedFromTree (T1).
    expect(evaluateReviewRun(baseInput({ rows: [makeRow(1, T1), makeRow(2, T3)] }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // 2. Single row straddling carriedFromTree and currentTree across binding/row fields must fail closed.
    const splitCases = [
      makeRow(2, T2, { review_binding: { state: 'verified', start_wtree: T1, end_wtree: T2 } }),
      makeRow(2, T2, { review_binding: { state: 'verified', start_wtree: T2, end_wtree: T1 } }),
      makeRow(2, T2, { tree: T1 }),
      makeRow(2, T2, { wtree: T1 }),
    ];
    for (const badRow of splitCases) {
      expect(evaluateReviewRun(baseInput({ rows: [makeRow(1, T1), badRow] }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
    }

    // 3. Non-carried tree mismatch (carriedFromTree absent) refuses mismatched row AND mismatched ledger.
    expect(evaluateReviewRun(baseInput({
      carriedFromTree: undefined,
      rows: [makeRow(1, T1)],
      summary: baseSummary({ passes: 1 }),
    }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
    const noCarryDir = path.join(runDir, 'no-carry');
    const p2T1NoCarry = makeLedger(noCarryDir, 'p2', T1);
    expect(evaluateReviewRun(baseInput({
      carriedFromTree: undefined,
      rows: [makeRow(1, T1), makeRow(2, T2)],
      files: [p2T1NoCarry],
    }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // 4. Invalid carriedFromTree fails closed even if Pass 2 matches currentTree OR matches the forged string.
    for (const badCarry of ['', '   ', 'not-a-sha', T1.slice(0, 12), `${T1} ${ROOT}`]) {
      expect(evaluateReviewRun(baseInput({ carriedFromTree: badCarry }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
      expect(evaluateReviewRun(baseInput({ carriedFromTree: badCarry, rows: [makeRow(1, T1), makeRow(2, badCarry)] }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
    }

    // 5. Missing or malformed summary.review_tree fails closed even with a valid carriedFromTree.
    for (const badCurrent of [undefined, null, '', 'not-a-sha'] as const) {
      expect(evaluateReviewRun(baseInput({
        summary: baseSummary({ review_tree: badCurrent }),
      }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
    }

    // 6. Ledger event bound to a third tree T3 fails closed during an active T1 -> T2 carry.
    expect(evaluateReviewRun(baseInput({ files: [p2T3] }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // 7. Ledger output whose reported_tree disagrees with rendered tree fails closed even when both are in {T1, T2}.
    const p2BadDir = path.join(runDir, 'bad-report-run');
    const p2BadFile = makeLedger(p2BadDir, 'p2', T1, T2);
    expect(evaluateReviewRun(baseInput({ files: [p2BadFile] }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // 8. Earlier pass (Pass 1 at T0 before a code fix) tampered to T1 or T2 fails closed during T1 -> T2 carry.
    const tamperRun = path.join(runDir, 'tamper-p1');
    const tamperedP1 = makeLedger(tamperRun, 'p1', T1);
    const legitP2 = makeLedger(tamperRun, 'p2', T1);
    expect(evaluateReviewRun(baseInput({
      rows: [makeRow(1, T0), makeRow(2, T2)],
      files: [tamperedP1, legitP2],
    }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // 9. Unverified or incomplete Pass 2 row fails closed with REVIEW_SUBSTANTIVE_MISSING even during active carry.
    expect(evaluateReviewRun(baseInput({
      rows: [makeRow(1, T1), makeRow(2, T2, { review_binding: { state: 'changed', start_wtree: T2, end_wtree: T2 } })],
    }))).toEqual({ refusal: 'REVIEW_SUBSTANTIVE_MISSING' });
  });
});

describe('evaluateReviewRun superseded unavailable, refusal, and voided output rows', () => {
  const T1 = '1'.repeat(40);
  const T2 = '2'.repeat(40);
  const T3 = '3'.repeat(40);
  const ROOT = '/tmp/unavail-eval-repo';
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  const full = (tree: string) => `${tree} ${ROOT}`;
  const makeRow = (passNum: number, tree: string, overrides: Record<string, unknown> = {}) => ({
    skill: 'review',
    via: 'ship',
    pass: passNum,
    review_scope: 'frozen',
    completed: true,
    converged: true,
    tree,
    wtree: tree,
    review_binding: { state: 'verified', start_wtree: tree, end_wtree: tree, started_at: '2026-12-17T10:00:00Z' },
    findings: [],
    ...overrides,
  });

  const writeLedger = (events: Record<string, unknown>[], dirName = 'p1') => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-unavail-eval-'));
    tempDirs.push(runDir);
    const dir = path.join(runDir, dirName);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'review-ledger.jsonl');
    fs.writeFileSync(file, events.map(e => JSON.stringify(e)).join('\n') + '\n');
    return file;
  };

  const evalWith = (
    events: Record<string, unknown>[],
    opts: { tree?: string; carriedFromTree?: string; rowTree?: string; dirName?: string } = {},
  ) => {
    const summaryTree = opts.tree ?? T1;
    const rowTree = opts.rowTree ?? summaryTree;
    const file = writeLedger(events, opts.dirName ?? 'p1');
    return evaluateReviewRun({
      summary: {
        passes: 1,
        blocking_found: 0,
        deferred: 0,
        noted: 0,
        fixed: 0,
        scope: 'frozen',
        review_complete: true,
        review_tree: full(summaryTree),
      },
      rows: [makeRow(1, rowTree)],
      files: [file],
      since: '2026-12-17T09:00:00Z',
      base: 'main',
      unlogged: [],
      blockers: 0,
      allowLegacy: false,
      ...(opts.carriedFromTree ? { carriedFromTree: opts.carriedFromTree } : {}),
    });
  };

  const rs = (reader: string, sha: string, tree = T1, extra: Record<string, unknown> = {}) => [
    { event: 'rendered', reader, sha256: sha, tree: full(tree), ...extra },
    { event: 'sent', reader, sha256: sha },
  ];
  const cleanOut = (reader: string, tree = T1, extra: Record<string, unknown> = {}) => ({
    event: 'output', reader, review: true, tree: full(tree), reported_tree: full(tree), tree_ok: true, ids: [], ...extra,
  });

  test('passes when pre-resume unavailable, cyber_policy retry, or same-episode VOIDED replaced_by_a_review rows are validly superseded', () => {
    // 1. Standard resume recovery: Attempt 1 unavailable (no tree/reported_tree) -> stage-resumed -> Attempt 2 bound cleanly.
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout after 20m', ids: [] },
      { event: 'stage-resumed', pass: 'p1', reader: 'outside-voice', stage: 'voices', tree: full(T1), attempt: 1 },
      ...rs('outside-voice', 'sha-2'),
      cleanOut('outside-voice'),
    ])).toEqual({ mode: 'strict' });

    // 2. Pre-resume unavailable emitted by collect() for wrong-tree outside-voice clears once superseded.
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, unavailable: 'reviewed another tree: reported T2, expected T1', ids: [] },
      ...rs('outside-voice', 'sha-2'),
      cleanOut('outside-voice'),
    ])).toEqual({ mode: 'strict' });

    // 3. Bounded retry chain (1-hop and 2-hop retry_of) supersedes prior unavailable outputs.
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, unavailable: 'cyber_policy_refused', ids: [] },
      ...rs('outside-voice/opus-read-only', 'sha-2', T1, { retry_of: 'outside-voice' }),
      { event: 'output', reader: 'outside-voice/opus-read-only', review: false, unavailable: 'timeout', ids: [] },
      ...rs('outside-voice/gemini-4-carbon', 'sha-3', T1, { retry_of: 'outside-voice/opus-read-only' }),
      cleanOut('outside-voice/gemini-4-carbon'),
    ])).toEqual({ mode: 'strict' });

    // 4. Inline cyber_policy_refused returned_refusal (tree-less and tree-bearing) clears after retry chain or unchained outside-voice replacement.
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
      ...rs('outside-voice/opus-read-only', 'sha-2', T1, { retry_of: 'outside-voice' }),
      cleanOut('outside-voice/opus-read-only'),
    ])).toEqual({ mode: 'strict' });
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
      ...rs('outside-voice/opus-read-only', 'sha-2', T1, { retry_of: 'outside-voice' }),
      cleanOut('outside-voice/opus-read-only'),
    ])).toEqual({ mode: 'strict' });
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
      ...rs('outside-voice/astra', 'sha-2'),
      cleanOut('outside-voice/astra'),
    ])).toEqual({ mode: 'strict' });

    // 5. Same-episode verbatim resend (VOIDED replaced_by_a_review parity with verify()) clears outside-voice AND native returned_refusal (tree-less & tree-bearing) and wrong-tree non-review.
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', ids: [] },
      { event: 'sent', reader: 'outside-voice', sha256: 'sha-1' },
      cleanOut('outside-voice'),
    ])).toEqual({ mode: 'strict' });
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
      { event: 'sent', reader: 'outside-voice', sha256: 'sha-1' },
      cleanOut('outside-voice'),
    ])).toEqual({ mode: 'strict' });
    expect(evalWith([
      ...rs('red-team', 'sha-1'),
      { event: 'output', reader: 'red-team', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
      { event: 'sent', reader: 'red-team', sha256: 'sha-1' },
      cleanOut('red-team'),
    ])).toEqual({ mode: 'strict' });
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, tree: full(T1), reported_tree: full(T2), tree_ok: false, ids: [] },
      { event: 'sent', reader: 'outside-voice', sha256: 'sha-1' },
      cleanOut('outside-voice'),
    ])).toEqual({ mode: 'strict' });

    // 6. Clean episode-3 recovery after a quarantined episode 2 and voided mismatched send before matching send.
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
      ...rs('outside-voice', 'sha-2'),
      cleanOut('outside-voice'),
      { event: 'quarantined', reader: 'outside-voice', ids: [] },
      { event: 'rendered', reader: 'outside-voice', sha256: 'sha-3', tree: full(T1) },
      { event: 'sent', reader: 'outside-voice', sha256: 'sha-wrong' },
      { event: 'sent', reader: 'outside-voice', sha256: 'sha-3' },
      cleanOut('outside-voice'),
    ])).toEqual({ mode: 'strict' });

    // 7. Quarantined cyber_policy episode 1 followed by clean same-reader episode 2 clears (quarantineStage rerun).
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
      { event: 'quarantined', reader: 'outside-voice', ids: [] },
      ...rs('outside-voice', 'sha-2'),
      cleanOut('outside-voice'),
    ])).toEqual({ mode: 'strict' });

    // 8. Superseded unavailable row also clears during active carriedFromTree (T1 -> T2) and p1-voices ledger dir.
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
      ...rs('outside-voice', 'sha-2'),
      cleanOut('outside-voice'),
    ], { tree: T2, carriedFromTree: T1, rowTree: T1, dirName: 'p1-voices' })).toEqual({ mode: 'strict' });
  });

  test('handles cross-pass, native-refusal cross-pass, split-ledger, slice completeness, and symlink safety cleanly', () => {
    const evalMulti = (
      ledgers: Array<{ dirName: string; events: Record<string, unknown>[] }>,
      rows: Record<string, unknown>[],
      summaryTree: string,
    ) => {
      const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-unavail-multi-'));
      tempDirs.push(runDir);
      const files = ledgers.map(({ dirName, events }) => {
        const dir = path.join(runDir, dirName);
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'review-ledger.jsonl');
        fs.writeFileSync(file, events.map(e => JSON.stringify(e)).join('\n') + '\n');
        return file;
      });
      return evaluateReviewRun({
        summary: {
          passes: rows.length,
          blocking_found: 0,
          deferred: 0,
          noted: 0,
          fixed: 0,
          scope: 'frozen',
          review_complete: true,
          review_tree: full(summaryTree),
        },
        rows,
        files,
        since: '2026-12-17T09:00:00Z',
        base: 'main',
        unlogged: [],
        blockers: 0,
        allowLegacy: false,
      });
    };

    const p1Row = makeRow(1, T1, { converged: false, review_binding: { state: 'changed', start_wtree: T1, end_wtree: T2, started_at: '2026-12-17T10:00:00Z' } });
    const p2Row = makeRow(2, T2);

    // 1. 2-pass: p1-voices unavailable timeout on T1 superseded by clean p2-voices on T2.
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice', 's2', T2), cleanOut('outside-voice', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ mode: 'strict' });

    // 2. 2-pass: p1-voices outside-voice AND p1 native returned_refusal (tree-less & tree-bearing) superseded by clean p2.
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice', 's2', T2), cleanOut('outside-voice', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ mode: 'strict' });
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice', 's2', T2), cleanOut('outside-voice', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ mode: 'strict' });
    expect(evalMulti([
      { dirName: 'p1', events: [...rs('red-team', 's1', T1), { event: 'output', reader: 'red-team', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', ids: [] }] },
      { dirName: 'p2', events: [...rs('red-team', 's2', T2), cleanOut('red-team', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ mode: 'strict' });

    // 3. 2-pass negative: p1 failure fails closed if scoped p2 omits that reader/role or runs only the other reader.
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p2', events: [...rs('red-team', 's2', T2), cleanOut('red-team', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] }] },
      { dirName: 'p2', events: [...rs('red-team', 's2', T2), cleanOut('red-team', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    expect(evalMulti([
      { dirName: 'p1', events: [...rs('red-team', 's1', T1), { event: 'output', reader: 'red-team', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', ids: [] }] },
      { dirName: 'p2', events: [...rs('outside-voice', 's2', T2), cleanOut('outside-voice', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    // 4. 3-pass run: p1 failure superseded by clean intermediate p2 clears even when latest p3 is a scoped pass omitting outside-voice.
    const p2MidRow = makeRow(2, T2, { converged: false, review_binding: { state: 'changed', start_wtree: T2, end_wtree: T3, started_at: '2026-12-17T10:10:00Z' } });
    const p3Row = makeRow(3, T3);
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice', 's2', T2), cleanOut('outside-voice', T2)] },
      { dirName: 'p3', events: [...rs('red-team', 's3', T3), cleanOut('red-team', T3)] },
    ], [p1Row, p2MidRow, p3Row], T3)).toEqual({ mode: 'strict' });

    // A voice saved under another round's number answers for the round that read its code: a later answer clears an earlier refusal, never the other way round.
    const timed = (at: string, events: Record<string, unknown>[]) => events.map(e => ({ ...e, at: `2026-12-17T${at}:00Z` }));
    const refused = (sha: string, tree: string) => [...rs('outside-voice', sha, tree), { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', tree: full(tree), reported_tree: full(tree), tree_ok: true, ids: [] }];
    const answered = (sha: string, tree: string) => [...rs('outside-voice', sha, tree), cleanOut('outside-voice', tree)];
    const p3Red = { dirName: 'p3', events: [...rs('red-team', 's3', T3), cleanOut('red-team', T3)] };
    expect(evalMulti([{ dirName: 'p1-voices', events: timed('10:10', refused('s2', T2)) }, { dirName: 'p2-voices', events: timed('10:01', answered('s1', T1)) }, p3Red], [p1Row, p2MidRow, p3Row], T3)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    expect(evalMulti([{ dirName: 'p1-voices', events: timed('10:10', answered('s2', T2)) }, { dirName: 'p2-voices', events: timed('10:01', refused('s1', T1)) }, p3Red], [p1Row, p2MidRow, p3Row], T3)).toEqual({ mode: 'strict' });
    expect(evalMulti([{ dirName: 'p1-voices', events: timed('10:10', answered('s2', T2)) }, { dirName: 'p2-voices', events: timed('10:01', [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }]) }, p3Red], [p1Row, p2MidRow, p3Row], T3)).toEqual({ mode: 'strict' });

    const rerun = (first: string, second: string, dirName = 'p1-voices') => evalMulti([{ dirName, events: timed(first, refused('s1', T1)) }, { dirName: 'p2-voices', events: timed(second, answered('s2', T1)) }], [makeRow(1, T1)], T1);
    expect(rerun('10:01', '10:05'), 'a later answer about the same code, saved under a number no round has').toEqual({ mode: 'strict' });
    expect(rerun('10:01', '10:05', 'p1')).toEqual({ mode: 'strict' });
    expect(rerun('10:05', '10:01')).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    const T4 = '4'.repeat(40);
    const p4 = (first: string) => evalMulti([{ dirName: 'p4-voices', events: timed(first, answered('s1', T1)) }, { dirName: 'p2-voices', events: timed('10:10', refused('s2', T2)) }, { dirName: 'p4', events: [...rs('red-team', 's4', T4), cleanOut('red-team', T4)] }],
      [makeRow(1, T1), makeRow(2, T2), makeRow(3, T1), makeRow(4, T4)], T4);
    expect(p4('10:01'), 'an answer older than the refusal, although the code went back to what it read').toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    expect(p4('10:15')).toEqual({ mode: 'strict' });

    // 5. Cross-pass slice guard: partial sliced p2 (even matching #2/2 without #1/2!), huge denominator, and malformed slices ALL fail closed; complete #1/2 + #2/2 clears.
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice#2/2', 's1', T1), { event: 'output', reader: 'outside-voice#2/2', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice#2/2', 's2', T2), cleanOut('outside-voice#2/2', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice#2/2', 's1', T1), { event: 'output', reader: 'outside-voice#2/2', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice#1/2', 's2', T2), cleanOut('outside-voice#1/2', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice#1/2', 's2', T2), cleanOut('outside-voice#1/2', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    for (const badSlice of ['outside-voice#1/999999999', 'outside-voice#0/2', 'outside-voice#3/2', 'outside-voice#1/1', 'outside-voice#bad']) {
      expect(evalMulti([
        { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
        { dirName: 'p2-voices', events: [...rs(badSlice, 's2', T2), cleanOut(badSlice, T2)] },
      ], [p1Row, p2Row], T2), badSlice).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    }
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice#2/2', 's1', T1), { event: 'output', reader: 'outside-voice#2/2', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice#1/2', 's2a', T2), cleanOut('outside-voice#1/2', T2), ...rs('outside-voice#2/2', 's2b', T2), cleanOut('outside-voice#2/2', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ mode: 'strict' });
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice#1/2', 's2a', T2), cleanOut('outside-voice#1/2', T2), ...rs('outside-voice#2/2', 's2b', T2), cleanOut('outside-voice#2/2', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ mode: 'strict' });

    // 6. Quarantined p1-voices failure (e.g. FETCH_RERUN_SPENT) recovers cleanly on a fresh p2-voices pass.
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }, { event: 'quarantined', reader: 'outside-voice', ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice', 's2', T2), cleanOut('outside-voice', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ mode: 'strict' });

    // 7. Same-pass split ledgers: p1 unavailable -> p1-voices clean passes; older/missing-at/pre-target 2-hop/duplicate-path fail closed.
    expect(evalMulti([
      { dirName: 'p1', events: [...rs('outside-voice', 's1', T1, { at: '2026-12-17T10:00:00Z' }), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's2', T1, { at: '2026-12-17T10:05:00Z' }), cleanOut('outside-voice', T1)] },
    ], [makeRow(1, T1)], T1)).toEqual({ mode: 'strict' });
    expect(evalMulti([
      { dirName: 'p1', events: [...rs('outside-voice', 's1', T1, { at: '2026-12-17T10:00:00Z' }), cleanOut('outside-voice', T1)] },
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's2', T1, { at: '2026-12-17T10:05:00Z' }), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
    ], [makeRow(1, T1)], T1)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    expect(evalMulti([
      { dirName: 'p1', events: [...rs('outside-voice', 's1', T1), cleanOut('outside-voice', T1)] },
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's2', T1, { at: '2026-12-17T10:05:00Z' }), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
    ], [makeRow(1, T1)], T1)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    expect(evalMulti([
      { dirName: 'p1', events: [...rs('outside-voice', 's1', T1, { at: '2026-12-17T10:05:00Z' }), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p1-voices', events: [
        ...rs('outside-voice/opus-read-only', 'sr1', T1, { retry_of: 'outside-voice', at: '2026-12-17T10:00:00Z' }),
        ...rs('outside-voice/gemini-4-carbon', 'sr2', T1, { retry_of: 'outside-voice/opus-read-only', at: '2026-12-17T10:06:00Z' }),
        cleanOut('outside-voice/gemini-4-carbon', T1),
      ] },
    ], [makeRow(1, T1)], T1)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    // 8. Duplicate identical paths in input.files cannot let an earlier clean output supersede a later failure in the same file.
    const dupFile = writeLedger([
      ...rs('outside-voice', 's1', T1, { at: '2026-12-17T10:00:00Z' }),
      cleanOut('outside-voice', T1),
      ...rs('outside-voice', 's2', T1, { at: '2026-12-17T10:05:00Z' }),
      { event: 'output', reader: 'outside-voice', review: false, unavailable: 'late timeout', ids: [] },
    ]);
    expect(evaluateReviewRun({
      summary: { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T1) },
      rows: [makeRow(1, T1)],
      files: [dupFile, dupFile],
      since: '2026-12-17T09:00:00Z',
      base: 'main',
      unlogged: [],
      blockers: 0,
      allowLegacy: false,
    })).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    // 9. Symlink poisoning (non-pass / voided dir before real pass dir) and cross-dir aliases fail closed without throwing.
    if (process.platform !== 'win32') {
      const symDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-sym-elig-'));
      tempDirs.push(symDir);
      const realP1Dir = path.join(symDir, 'p1');
      const miscDir = path.join(symDir, 'misc');
      const voidedDir = path.join(symDir, 'p2');
      const voicesDir = path.join(symDir, 'p1-voices');
      fs.mkdirSync(realP1Dir, { recursive: true });
      fs.mkdirSync(miscDir, { recursive: true });
      fs.mkdirSync(voidedDir, { recursive: true });
      fs.mkdirSync(voicesDir, { recursive: true });
      const badP1 = path.join(realP1Dir, 'review-ledger.jsonl');
      fs.writeFileSync(badP1, [...rs('outside-voice', 's1', T3), cleanOut('outside-voice', T3)].map(e => JSON.stringify(e)).join('\n') + '\n');
      const miscLink = path.join(miscDir, 'review-ledger.jsonl');
      const voidedLink = path.join(voidedDir, 'review-ledger.jsonl');
      const voicesLink = path.join(voicesDir, 'review-ledger.jsonl');
      fs.symlinkSync(badP1, miscLink);
      fs.symlinkSync(badP1, voidedLink);
      fs.symlinkSync(badP1, voicesLink);

      // Earlier non-pass symlink MUST NOT poison seenFiles to skip validating p1.
      expect(evaluateReviewRun({
        summary: { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T1) },
        rows: [makeRow(1, T1)],
        files: [miscLink, badP1],
        since: '2026-12-17T09:00:00Z',
        base: 'main',
        unlogged: [],
        blockers: 0,
        allowLegacy: false,
      })).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

      // Earlier voided-dir symlink MUST NOT poison seenFiles to skip validating p1.
      expect(evaluateReviewRun({
        summary: { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T1), voided: ['pass p2: voided'] },
        rows: [makeRow(1, T1)],
        files: [voidedLink, badP1],
        since: '2026-12-17T09:00:00Z',
        base: 'main',
        unlogged: [],
        blockers: 0,
        allowLegacy: false,
      })).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

      // Cross-dir active symlink alias (p1 + p1-voices -> same canonical file) MUST fail closed with REVIEW_EVIDENCE_AMBIGUOUS.
      const cleanP1 = path.join(realP1Dir, 'clean.jsonl');
      fs.writeFileSync(cleanP1, [...rs('outside-voice', 's1', T1), cleanOut('outside-voice', T1)].map(e => JSON.stringify(e)).join('\n') + '\n');
      fs.rmSync(badP1);
      fs.renameSync(cleanP1, badP1);
      expect(evaluateReviewRun({
        summary: { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T1) },
        rows: [makeRow(1, T1)],
        files: [badP1, voicesLink],
        since: '2026-12-17T09:00:00Z',
        base: 'main',
        unlogged: [],
        blockers: 0,
        allowLegacy: false,
      })).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });

      // Dangling symlink does not throw realpathSync ENOENT.
      const danglingLink = path.join(symDir, 'p3', 'review-ledger.jsonl');
      fs.mkdirSync(path.dirname(danglingLink), { recursive: true });
      fs.symlinkSync(path.join(symDir, 'missing-target.jsonl'), danglingLink);
      expect(evaluateReviewRun({
        summary: { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T1) },
        rows: [makeRow(1, T1)],
        files: [badP1, danglingLink],
        since: '2026-12-17T09:00:00Z',
        base: 'main',
        unlogged: [],
        blockers: 0,
        allowLegacy: false,
      })).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
    }
  });

  test('fails closed on unsuperseded unavailable/refusal rows and invalid supersession attempts', () => {
    const cases: Array<[string, Record<string, unknown>[]]> = [
      ['unsuperseded unavailable without tree', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
      ]],
      ['unavailable appearing after an earlier valid bound output', [
        ...rs('outside-voice', 'sha-1'),
        cleanOut('outside-voice'),
        ...rs('outside-voice', 'sha-2'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'late timeout', ids: [] },
      ]],
      ['different outside-voice slice cannot supersede failed slice', [
        ...rs('outside-voice#1/2', 'sha-1'),
        { event: 'output', reader: 'outside-voice#1/2', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice#2/2', 'sha-2'),
        cleanOut('outside-voice#2/2'),
      ]],
      ['non-outside-voice reader cannot supersede outside-voice even with retry_of', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('red-team', 'sha-2', T1, { retry_of: 'outside-voice' }),
        cleanOut('red-team'),
      ]],
      ['non-outside-voice unavailable output cannot be skipped even with later bound output', [
        ...rs('red-team', 'sha-1'),
        { event: 'output', reader: 'red-team', review: false, unavailable: 'timeout', ids: [] },
        ...rs('red-team', 'sha-2'),
        cleanOut('red-team'),
      ]],
      ['later output with review=false cannot supersede unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice', T1, { review: false }),
      ]],
      ['later quarantined output cannot supersede unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
        { event: 'quarantined', reader: 'outside-voice', ids: [] },
      ]],
      ['later output after cancel in same episode cannot supersede unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        { event: 'cancelled', reader: 'outside-voice', reason: 'stopped', rendered: 'sha-2' },
        cleanOut('outside-voice'),
      ]],
      ['later output after cancel without rendered field still fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        { event: 'cancelled', reader: 'outside-voice', reason: 'stopped' },
        cleanOut('outside-voice'),
      ]],
      ['later output after blocked before output cannot supersede unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        { event: 'blocked', reader: 'outside-voice', kind: 'pre_dispatch_incompatible', reason: 'bad', brief_sha: 'sha-2' },
        cleanOut('outside-voice'),
      ]],
      ['later output after quarantined before output cannot supersede unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        { event: 'quarantined', reader: 'outside-voice', ids: [] },
        cleanOut('outside-voice'),
      ]],
      ['trailing verbatim sent after clean superseding output fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
        { event: 'sent', reader: 'outside-voice', sha256: 'sha-2' },
      ]],
      ['earlier output before first matching sent in superseding episode fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        { event: 'rendered', reader: 'outside-voice', sha256: 'sha-2', tree: full(T1) },
        cleanOut('outside-voice'),
        { event: 'sent', reader: 'outside-voice', sha256: 'sha-2' },
        cleanOut('outside-voice'),
      ]],
      ['output collected between mismatched sent and later matching sent fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        { event: 'rendered', reader: 'outside-voice', sha256: 'sha-2', tree: full(T1) },
        { event: 'sent', reader: 'outside-voice', sha256: 'sha-wrong' },
        cleanOut('outside-voice'),
        { event: 'sent', reader: 'outside-voice', sha256: 'sha-2' },
        cleanOut('outside-voice'),
      ]],
      ['unvoided mismatched sent after superseding output fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
        { event: 'sent', reader: 'outside-voice', sha256: 'sha-wrong' },
      ]],
      ['later output with incomplete_input cannot supersede unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice', T1, { incomplete_input: 'missing diff' }),
      ]],
      ['later output with blocked_kind cannot supersede unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice', T1, { blocked_kind: 'pre_dispatch_incompatible' }),
      ]],
      ['later output with tree_ok=false and matching reported_tree cannot supersede unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice', T1, { tree_ok: false }),
      ]],
      ['unrendered target unavailable row fails closed even with later bound output', [
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['target unavailable row after cancel fails closed even with later bound output', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'cancelled', reader: 'outside-voice', reason: 'stopped', rendered: 'sha-1' },
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['target unavailable row after blocked fails closed even with later bound output', [
        { event: 'rendered', reader: 'outside-voice', sha256: 'sha-1', tree: full(T1) },
        { event: 'blocked', reader: 'outside-voice', kind: 'pre_dispatch_incompatible', reason: 'bad', brief_sha: 'sha-1' },
        { event: 'sent', reader: 'outside-voice', sha256: 'sha-1' },
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['target unavailable row without matching sent fails closed', [
        { event: 'rendered', reader: 'outside-voice', sha256: 'sha-1', tree: full(T1) },
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['later bound output without matching sent fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        { event: 'rendered', reader: 'outside-voice', sha256: 'sha-2', tree: full(T1) },
        { event: 'sent', reader: 'outside-voice', sha256: 'sha-wrong' },
        cleanOut('outside-voice'),
      ]],
      ['pre-episode retry render cannot supersede later episode failure', [
        ...rs('outside-voice', 'sha-1'),
        ...rs('outside-voice/opus-read-only', 'sha-r', T1, { retry_of: 'outside-voice' }),
        ...rs('outside-voice', 'sha-2'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        cleanOut('outside-voice/opus-read-only'),
      ]],
      ['2-hop retry chain anchored before target episode cannot supersede later episode failure', [
        ...rs('outside-voice', 'sha-1'),
        ...rs('outside-voice/opus-read-only', 'sha-r1', T1, { retry_of: 'outside-voice' }),
        ...rs('outside-voice', 'sha-2'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice/gemini-4-carbon', 'sha-r2', T1, { retry_of: 'outside-voice/opus-read-only' }),
        cleanOut('outside-voice/gemini-4-carbon'),
      ]],
      ['cyclic retry_of fails closed without hanging', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice/a', 'sha-2', T1, { retry_of: 'outside-voice/b' }),
        ...rs('outside-voice/b', 'sha-3', T1, { retry_of: 'outside-voice/a' }),
        cleanOut('outside-voice/b'),
      ]],
      ['non-outside-voice intermediate retry_of fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('red-team', 'sha-2', T1, { retry_of: 'outside-voice' }),
        ...rs('outside-voice/opus-read-only', 'sha-3', T1, { retry_of: 'red-team' }),
        cleanOut('outside-voice/opus-read-only'),
      ]],
      ['same-reader new render cannot supersede tree-less or tree-bearing cyber_policy_refused returned_refusal', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['same-episode refusal without verbatim resend fails closed', [
        ...rs('red-team', 'sha-1'),
        { event: 'output', reader: 'red-team', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
        cleanOut('red-team'),
      ]],
      ['unsuperseded tree-bearing returned_refusal fails closed even on matching tree', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
      ]],
      ['unsuperseded native tree-bearing returned_refusal fails closed even on matching tree', [
        ...rs('red-team', 'sha-1'),
        { event: 'output', reader: 'red-team', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
      ]],
      ['unavailable row with non-array ids fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: 'bad' },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['same-reader resume cannot supersede unavailable cyber_policy_refused', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'cyber_policy_refused', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['non-cyber_policy returned_refusal cannot be superseded by a retry chain', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', ids: [] },
        ...rs('outside-voice/opus-read-only', 'sha-2', T1, { retry_of: 'outside-voice' }),
        cleanOut('outside-voice/opus-read-only'),
      ]],
      ['native reader returned_refusal cannot be superseded even with cyber_policy_refused retry', [
        ...rs('red-team', 'sha-1'),
        { event: 'output', reader: 'red-team', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
        ...rs('outside-voice/opus-read-only', 'sha-2', T1, { retry_of: 'red-team' }),
        cleanOut('outside-voice/opus-read-only'),
      ]],
      ['target quarantined after failed output without same-reader replacement fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
        { event: 'quarantined', reader: 'outside-voice', ids: [] },
        ...rs('outside-voice/opus-read-only', 'sha-2', T1, { retry_of: 'outside-voice' }),
        cleanOut('outside-voice/opus-read-only'),
      ]],
      ['unavailable output carrying findings cannot be skipped', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: ['outside-voice#1'] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['contradictory review=true with unavailable fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: true, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['whitespace-only unavailable fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: '   ', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['later output with mismatched tree cannot supersede unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice', T1, { reported_tree: full(T2), tree_ok: false }),
      ]],
      ['same-family outside-voice output cannot supersede prior unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice/same-family', 'sha-2', T1, { retry_of: 'outside-voice' }),
        cleanOut('outside-voice/same-family', T1, { outside: { provider: 'google', model: 'gemini', family: 'google', native_family: 'google' } }),
      ]],
    ];
    // Quarantined episode in p1 cannot be cleared by a same-pass sibling ledger (p1-voices).
    {
      const f1 = writeLedger([
        ...rs('outside-voice', 'sha-1', T1, { at: '2026-12-17T10:00:00Z' }),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        { event: 'quarantined', reader: 'outside-voice', ids: [] },
      ], 'p1');
      const f2 = writeLedger([
        ...rs('outside-voice', 'sha-2', T1, { at: '2026-12-17T10:05:00Z' }),
        cleanOut('outside-voice', T1),
      ], 'p1-voices');
      const res = evaluateReviewRun({
        summary: { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T1) },
        rows: [makeRow(1, T1)],
        files: [f1, f2],
        since: '2026-12-17T09:00:00Z',
        base: 'main',
        unlogged: [],
        blockers: 0,
        allowLegacy: false,
      });
      expect(res.refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    }
    // Superseded quarantined output carrying a foreign tree still fails closed with REVIEW_TREE_MISMATCH.
    expect(evalWith([
      ...rs('outside-voice', 'sha-1', T1),
      { event: 'output', reader: 'outside-voice', review: false, tree: full(T2), reported_tree: full(T2), tree_ok: true, ids: [] },
      { event: 'quarantined', reader: 'outside-voice', ids: [] },
      ...rs('outside-voice', 'sha-2', T1),
      cleanOut('outside-voice', T1),
    ]).refusal).toContain('REVIEW_TREE_MISMATCH');

    for (const [label, events] of cases) {
      expect(evalWith(events), label).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    }

    // Real fetch-quarantined review: true output in p1 cannot clear when scoped p2 omits that reader, and clears once p2 re-runs it cleanly.
    {
      const f1 = writeLedger([
        ...rs('red-team', 'sha-1', T1),
        cleanOut('red-team', T1),
        { event: 'quarantined', reader: 'red-team', ids: [] },
      ], 'p1');
      const f2Omit = writeLedger([...rs('outside-voice', 'sha-2', T2), cleanOut('outside-voice', T2)], 'p2');
      const f2Clean = writeLedger([...rs('red-team', 'sha-3', T2), cleanOut('red-team', T2)], 'p2');
      expect(evaluateReviewRun({
        summary: { passes: 2, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T2) },
        rows: [makeRow(1, T1), makeRow(2, T2)],
        files: [f1, f2Omit],
        since: '2026-12-17T09:00:00Z', base: 'main', unlogged: [], blockers: 0, allowLegacy: false, carriedFromTree: T1,
      }).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
      expect(evaluateReviewRun({
        summary: { passes: 2, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T2) },
        rows: [makeRow(1, T1), makeRow(2, T2)],
        files: [f1, f2Clean],
        since: '2026-12-17T09:00:00Z', base: 'main', unlogged: [], blockers: 0, allowLegacy: false, carriedFromTree: T1,
      })).toEqual({ mode: 'strict' });
    }

    // review: true output with sameFamilyOutput or incomplete_input fails closed in evaluateReviewRun().
    expect(evalWith([
      ...rs('outside-voice', 'sha-1', T1),
      cleanOut('outside-voice', T1, { outside: { provider: 'google', model: 'gemini', family: 'google', native_family: 'google' } }),
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    expect(evalWith([
      ...rs('red-team', 'sha-1', T1),
      cleanOut('red-team', T1, { incomplete_input: 'missing diff' }),
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');

    // Well-formed not_reviewed (incomplete_input / missing clean marker) in p1 recovers cleanly on p2, fails closed if omitted or single-pass.
    {
      const f1 = writeLedger([
        ...rs('red-team', 'sha-1', T1),
        { event: 'output', reader: 'red-team', review: false, incomplete_input: 'missing diff', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
      ], 'p1');
      const f2Clean = writeLedger([...rs('red-team', 'sha-2', T2), cleanOut('red-team', T2)], 'p2');
      const f2Omit = writeLedger([...rs('outside-voice', 'sha-2', T2), cleanOut('outside-voice', T2)], 'p2');
      expect(evaluateReviewRun({
        summary: { passes: 2, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T2) },
        rows: [makeRow(1, T1), makeRow(2, T2)],
        files: [f1, f2Clean],
        since: '2026-12-17T09:00:00Z', base: 'main', unlogged: [], blockers: 0, allowLegacy: false, carriedFromTree: T1,
      })).toEqual({ mode: 'strict' });
      expect(evaluateReviewRun({
        summary: { passes: 2, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T2) },
        rows: [makeRow(1, T1), makeRow(2, T2)],
        files: [f1, f2Omit],
        since: '2026-12-17T09:00:00Z', base: 'main', unlogged: [], blockers: 0, allowLegacy: false, carriedFromTree: T1,
      }).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    }

    // Quarantine -> cyber_policy_refused -> planCyberRetry (retry_of: 'outside-voice#2') clears in evaluateReviewRun().
    expect(evalWith([
      ...rs('outside-voice', 'sha-1', T1),
      cleanOut('outside-voice', T1),
      { event: 'quarantined', reader: 'outside-voice', ids: [] },
      ...rs('outside-voice', 'sha-2', T1),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
      ...rs('outside-voice/opus-read-only', 'sha-3', T1, { retry_of: 'outside-voice#2' }),
      cleanOut('outside-voice/opus-read-only', T1),
    ])).toEqual({ mode: 'strict' });

    // Split-ledger boundaries: cyber_policy_refused requireRetry, split mid-chain multi-hop, directional equal-timestamp, slice mismatch, p01 ignored, mixed-model p2 slices rejected.
    {
      const mkMulti = (specs: Array<{ dirName: string; events: Record<string, unknown>[] }>, rows: ReturnType<typeof makeRow>[], summaryTree = T1) => {
        const files = specs.map(s => writeLedger(s.events, s.dirName));
        return evaluateReviewRun({
          summary: { passes: rows.length, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(summaryTree) },
          rows, files, since: '2026-12-17T09:00:00Z', base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
          ...(summaryTree !== T1 ? { carriedFromTree: T1 } : {}),
        });
      };
      expect(mkMulti([
        { dirName: 'p1', events: [...rs('outside-voice', 's1', T1, { at: '2026-12-17T10:00:00Z' }), { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] }] },
        { dirName: 'p1-voices', events: [...rs('outside-voice', 's2', T1, { at: '2026-12-17T10:01:00Z' }), cleanOut('outside-voice', T1)] },
      ], [makeRow(1, T1)]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
      expect(mkMulti([
        { dirName: 'p1', events: [...rs('outside-voice', 's1', T1, { at: '2026-12-17T10:00:00Z' }), { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] }] },
        { dirName: 'p1-voices', events: [...rs('outside-voice/opus-read-only', 's2', T1, { retry_of: 'outside-voice', at: '2026-12-17T10:01:00Z' }), cleanOut('outside-voice/opus-read-only', T1)] },
      ], [makeRow(1, T1)])).toEqual({ mode: 'strict' });
      expect(mkMulti([
        { dirName: 'p1', events: [
          ...rs('outside-voice/codex', 's1', T1, { at: '2026-12-17T10:00:00Z' }),
          { event: 'output', reader: 'outside-voice/codex', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
          ...rs('outside-voice/opus-read-only', 's2', T1, { retry_of: 'outside-voice/codex', at: '2026-12-17T10:01:00Z' }),
          { event: 'output', reader: 'outside-voice/opus-read-only', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
        ] },
        { dirName: 'p1-voices', events: [
          ...rs('outside-voice/gemini-4-carbon', 's3', T1, { retry_of: 'outside-voice/opus-read-only', at: '2026-12-17T10:02:00Z' }),
          cleanOut('outside-voice/gemini-4-carbon', T1),
        ] },
      ], [makeRow(1, T1)])).toEqual({ mode: 'strict' });
      expect(mkMulti([
        { dirName: 'p1', events: [...rs('outside-voice', 's1', T1, { at: '2026-12-17T10:00:00Z' }), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
        { dirName: 'p1-voices', events: [...rs('outside-voice', 's2', T1, { at: '2026-12-17T10:00:00Z' }), cleanOut('outside-voice', T1)] },
      ], [makeRow(1, T1)])).toEqual({ mode: 'strict' });
      expect(mkMulti([
        { dirName: 'p1', events: [...rs('outside-voice', 's1', T1, { at: '2026-12-17T10:00:00Z' }), cleanOut('outside-voice', T1)] },
        { dirName: 'p1-voices', events: [...rs('outside-voice', 's2', T1, { at: '2026-12-17T10:00:00Z' }), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
      ], [makeRow(1, T1)]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
      expect(mkMulti([
        { dirName: 'p1', events: [...rs('outside-voice#1/2', 's1', T1, { at: '2026-12-17T10:00:00Z' }), { event: 'output', reader: 'outside-voice#1/2', review: false, unavailable: 'timeout', ids: [] }] },
        { dirName: 'p1-voices', events: [...rs('outside-voice/opus#2/2', 's2', T1, { at: '2026-12-17T10:01:00Z' }), cleanOut('outside-voice/opus#2/2', T1)] },
      ], [makeRow(1, T1)]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
      expect(mkMulti([
        { dirName: 'p1', events: [...rs('outside-voice', 's1', T1, { at: '2026-12-17T10:00:00Z' }), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
        { dirName: 'p01', events: [...rs('outside-voice', 's2', T1, { at: '2026-12-17T10:01:00Z' }), cleanOut('outside-voice', T1)] },
      ], [makeRow(1, T1)]).refusal).toBe('REVIEW_EVIDENCE_AMBIGUOUS');
      expect(mkMulti([
        { dirName: 'p0', events: [...rs('outside-voice', 's1', T1), cleanOut('outside-voice', T1)] },
      ], [makeRow(1, T1)]).refusal).toBe('REVIEW_EVIDENCE_AMBIGUOUS');
      // Mixed-model unrelated half-slices in p2 still fail closed, while sliced p2 planCyberRetry clears p1 outside-voice unavailable.
      expect(mkMulti([
        { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
        { dirName: 'p2-voices', events: [...rs('outside-voice/a#1/2', 's2a', T2), cleanOut('outside-voice/a#1/2', T2), ...rs('outside-voice/b#2/2', 's2b', T2), cleanOut('outside-voice/b#2/2', T2)] },
      ], [makeRow(1, T1), makeRow(2, T2)], T2).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
      expect(mkMulti([
        { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
        { dirName: 'p2-voices', events: [
          ...rs('outside-voice#1/2', 's2a', T2), cleanOut('outside-voice#1/2', T2),
          ...rs('outside-voice#2/2', 's2b', T2), { event: 'output', reader: 'outside-voice#2/2', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
          ...rs('outside-voice/opus-read-only#2/2', 's2c', T2, { retry_of: 'outside-voice#2/2' }), cleanOut('outside-voice/opus-read-only#2/2', T2),
        ] },
      ], [makeRow(1, T1), makeRow(2, T2)], T2)).toEqual({ mode: 'strict' });
      expect(mkMulti([
        { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
        { dirName: 'p2-voices', events: [
          ...rs('outside-voice#1/2', 's2a', T2), cleanOut('outside-voice#1/2', T2),
          ...rs('outside-voice#2/2', 's2b', T2), { event: 'output', reader: 'outside-voice#2/2', review: false, unavailable: 'timeout', ids: [] },
          ...rs('outside-voice/opus-read-only#2/2', 's2c', T2, { retry_of: 'outside-voice#2/2' }), cleanOut('outside-voice/opus-read-only#2/2', T2),
        ] },
      ], [makeRow(1, T1), makeRow(2, T2)], T2)).toEqual({ mode: 'strict' });
    }

    // Omitted or non-boolean review outputs (unrendered, wrong-send, null/string review, non-array ids) fail closed.
    expect(evalWith([
      { event: 'output', reader: 'red-team', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    expect(evalWith([
      { event: 'rendered', reader: 'red-team', sha256: 'sha-1', tree: full(T1) },
      { event: 'sent', reader: 'red-team', sha256: 'sha-wrong' },
      { event: 'output', reader: 'red-team', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    expect(evalWith([
      ...rs('red-team', 'sha-1', T1),
      { event: 'output', reader: 'red-team', review: null, tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    expect(evalWith([
      ...rs('red-team', 'sha-1', T1),
      { event: 'output', reader: 'red-team', review: 'false', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    expect(evalWith([
      ...rs('red-team', 'sha-1', T1),
      { event: 'output', reader: 'red-team', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: 'bad' },
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');

    // Unrendered disqualified outputs, unsent/mismatched-send review:true outputs, single-pass not_reviewed, and mismatched-tree quarantined/not_reviewed fail closed.
    expect(evalWith([
      cleanOut('outside-voice', T1, { outside: { provider: 'google', model: 'gemini', family: 'google', native_family: 'google' } }),
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    expect(evalWith([
      { event: 'rendered', reader: 'red-team', sha256: 'sha-1', tree: full(T1) },
      { event: 'sent', reader: 'red-team', sha256: 'sha-wrong' },
      cleanOut('red-team', T1),
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    expect(evalWith([
      ...rs('red-team', 'sha-1', T1),
      { event: 'output', reader: 'red-team', review: false, incomplete_input: 'missing diff', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    expect(evalWith([
      ...rs('red-team', 'sha-1', T1),
      cleanOut('red-team', T1, { reported_tree: full(T2), tree_ok: false }),
      { event: 'quarantined', reader: 'red-team', ids: [] },
      ...rs('red-team', 'sha-2', T1),
      cleanOut('red-team', T1),
    ]).refusal).toBe('REVIEW_TREE_MISMATCH');
    expect(evalWith([
      ...rs('red-team', 'sha-1', T1),
      { event: 'output', reader: 'red-team', review: false, incomplete_input: 'missing diff', tree: full(T2), reported_tree: full(T2), tree_ok: true, ids: [] },
    ]).refusal).toBe('REVIEW_TREE_MISMATCH');
    // Same-family quarantined or cyber_policy_refused outputs stay invalid even if rerun/retried cleanly.
    expect(evalWith([
      ...rs('outside-voice', 'sha-1', T1),
      cleanOut('outside-voice', T1, { outside: { provider: 'google', model: 'gemini', family: 'google', native_family: 'google' } }),
      { event: 'quarantined', reader: 'outside-voice', ids: [] },
      ...rs('outside-voice', 'sha-2', T1),
      cleanOut('outside-voice', T1),
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    expect(evalWith([
      ...rs('outside-voice', 'sha-1', T1),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [], outside: { provider: 'google', model: 'gemini', family: 'google', native_family: 'google' } },
      ...rs('outside-voice/opus-read-only', 'sha-2', T1, { retry_of: 'outside-voice' }),
      cleanOut('outside-voice/opus-read-only', T1),
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
  });

  test('fails closed with REVIEW_TREE_MISMATCH on missing or mismatched tree in active/final review outputs', () => {
    const cases: Array<[string, Record<string, unknown>[]]> = [
      ['active output missing tree/reported_tree', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: true, ids: [] },
      ]],
      ['active output with mismatched reported_tree', [
        ...rs('outside-voice', 'sha-1'),
        cleanOut('outside-voice', T1, { reported_tree: full(T2) }),
      ]],
      ['active output with tree_ok=false', [
        ...rs('outside-voice', 'sha-1'),
        cleanOut('outside-voice', T1, { tree_ok: false }),
      ]],
      ['active output on wrong tree', [
        ...rs('outside-voice', 'sha-1'),
        cleanOut('outside-voice', T3),
      ]],
      ['inline cyber_policy_refused returned_refusal carrying wrong tree fails with REVIEW_TREE_MISMATCH', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', tree: full(T3), reported_tree: full(T3), tree_ok: true, ids: [] },
        ...rs('outside-voice/opus-read-only', 'sha-2', T1, { retry_of: 'outside-voice' }),
        cleanOut('outside-voice/opus-read-only'),
      ]],
      ['tree-less returned_refusal carrying forged tree_ok=false fails with REVIEW_TREE_MISMATCH', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', tree_ok: false, ids: [] },
        ...rs('outside-voice/opus-read-only', 'sha-2', T1, { retry_of: 'outside-voice' }),
        cleanOut('outside-voice/opus-read-only'),
      ]],
      ['unavailable row carrying forged tree/reported_tree/tree_ok fails with REVIEW_TREE_MISMATCH even if superseded', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', tree: full(T3), reported_tree: full(T2), tree_ok: false, ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['unsuperseded unavailable carrying unexpected matching tree/reported_tree fails with REVIEW_TREE_MISMATCH', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
      ]],
      ['non-unavailable review=false output with mismatched tree and new render (not same-episode resend) fails with REVIEW_TREE_MISMATCH', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, tree: full(T1), reported_tree: full(T2), tree_ok: false, ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['superseded outside-voice does not mask mismatched tree on another active reader', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
        ...rs('red-team', 'sha-3'),
        cleanOut('red-team', T1, { reported_tree: full(T2), tree_ok: false }),
      ]],
      ['pre-resume rendered brief on stale tree still fails closed even after clean resume output', [
        ...rs('outside-voice', 'sha-1', T3),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
    ];

    for (const [label, events] of cases) {
      expect(evalWith(events), label).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
    }
  });
});


describe.skipIf(process.platform === 'win32')('checkReviewSummary whole-PR security clearing, cap-stop, and base resolution', () => {
  test('clears a fixed ledger-identified security blocker via clearByReview and fails closed on post-review cap-stop', () => {
    const repo = makeFixtureRepo({ policy: {
      ...DEFAULT_POLICY, merge: 'direct', release_tool: null, release_outputs: [], min_gstack_version: MERGE_KEY_VERSION,
      changelog_fragments: { dir: 'changelog.d', required_checks: ['unit-tests'] },
    } });
    repos.push(repo);
    Object.assign(repo.env, { GSTACK_MODEL_FAMILY: 'google', GSTACK_SESSION_KIND: 'spawned' });
    const { git, work } = repo;
    const call = (tool: string, ...args: string[]) => runBin(repo, 'gstack-' + tool, args);
    const ok = (tool: string, ...args: string[]) => {
      const r = call(tool, ...args);
      expect(r.status, tool + ' ' + args[0] + ': ' + r.err + ' ' + r.out).toBe(0);
      return r.out.trim();
    };
    fs.writeFileSync(path.join(work, 'auth.ts'), 'export function check(x: string) {\n  return x === "ok";\n}\n');
    git('add', '.');
    git('commit', '-qm', 'base auth');
    git('push', '-q', 'origin', 'main');
    git('checkout', '-qb', 'sec-clear-elig');
    fs.writeFileSync(path.join(work, 'auth.ts'), 'export function check(x: string) {\n  return x.length > 0;\n}\n');
    git('commit', '-qam', 'intro auth bug');
    const h1 = git('rev-parse', 'HEAD');
    const t1 = git('rev-parse', 'HEAD^{tree}');
    const since = new Date(Date.now() - 60_000).toISOString();
    const slug = ok('slug', '--get', 'SLUG');
    const log = path.join(repo.home, 'projects', slug, 'sec-clear-elig-reviews.jsonl');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const fp = 'auth.ts:2:security';
    const ledgerId = 'p1/red-team#1';
    const tRaise = new Date(Date.now() - 30_000).toISOString();
    const raiseRow = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false,
      status: 'issues_found', issues_found: 1, critical: 1, findings_open: 1, commit_full: h1, tree: t1, wtree: t1,
      timestamp: tRaise, review_binding: { state: 'verified', started_at: tRaise, start_wtree: t1, end_wtree: t1 },
      findings: [{ id: ledgerId, ledger_id: ledgerId, fingerprint: fp, severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'red-team' }],
    };
    fs.writeFileSync(log, JSON.stringify(raiseRow) + '\n');
    fs.writeFileSync(path.join(work, 'auth.ts'), 'export function check(x: string) {\n  return x === "verified";\n}\n');
    git('commit', '-qam', 'fix auth check');
    const h2 = git('rev-parse', 'HEAD');
    const t2 = git('rev-parse', 'HEAD^{tree}');
    const tClean = new Date(Date.now() - 10_000).toISOString();
    const cleanRow = {
      skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', completed: true, converged: true,
      status: 'clean', issues_found: 0, critical: 0, findings_open: 0, commit_full: h2, tree: t2, wtree: t2,
      timestamp: tClean, review_binding: { state: 'verified', started_at: tClean, start_wtree: t2, end_wtree: t2 },
      findings: [],
    };
    fs.appendFileSync(log, JSON.stringify(cleanRow) + '\n');
    const prevHome = process.env.GSTACK_HOME;
    const prevState = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_HOME = repo.home;
    process.env.GSTACK_STATE_ROOT = repo.home;
    try {
      expect(checkReviewSummary(work, ['--base', 'main', '--since', since, '--no-ledger'])).toBeUndefined();
      const ledgerPath = branchRoundsPath(work, process.env, 'sec-clear-elig').file;
      fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
      fs.writeFileSync(ledgerPath, JSON.stringify({
        v: 1, branch: 'sec-clear-elig', slug, updated_at: new Date().toISOString(), rounds: [],
        stops: [{ at: new Date(Date.now() + 5_000).toISOString(), source: 'stop', head: h2, tree: t2, rounds: 2, cap: 2, reason: 'post-review stop', unresolved_blockers: [fp], evidence_paths: [] }],
      }, null, 2) + '\n');
      const blockedRes = checkReviewSummary(work, ['--base', 'main', '--since', since, '--no-ledger']);
      expect(blockedRes).toBeDefined();
      expect(blockedRes).toContain('REVIEW_UNRECORDED_BLOCKERS');
      expect(blockedRes).toContain(fp);

      // A cap-refusal stop whose only change since the reviewed head is a ruled docs edit is cleared.
      fs.writeFileSync(path.join(work, 'README.md'), 'Auth check verifies every token on checkout.\n');
      git('add', 'README.md');
      git('commit', '-qm', 'docs claim on ruled branch');
      const h3 = git('rev-parse', 'HEAD');
      const t3 = git('rev-parse', 'HEAD^{tree}');
      ok('approvals', 'rule', '--finding', 'edit:README.md', '--head', h3, '--reason', 'ruled docs edit', '--words', 'approved edit:README.md', '--by', 'Captain Fixture (FX-1)');
      ok('approvals', 'rule', '--finding', fp, '--head', h2, '--reason', 'fixed on h2', '--words', 'approved note', '--by', 'Captain Fixture (FX-1)');
      fs.writeFileSync(ledgerPath, JSON.stringify({
        v: 1, branch: 'sec-clear-elig', slug, updated_at: new Date().toISOString(), rounds: [
          { id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: h1, tree: t1, wtree: t1, started_at: tRaise, completed_at: tRaise, status: 'issues_found', blocking_open: [fp], evidence_paths: [log] },
          { id: 'r2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: h2, tree: t2, wtree: t2, started_at: tClean, completed_at: tClean, status: 'clean', blocking_open: [], evidence_paths: [log] },
        ],
        stops: [{ at: new Date(Date.now() + 5_000).toISOString(), source: 'cap-refusal', head: h3, tree: t3, rounds: 2, cap: 2, reason: 'REVIEW_STOPPED', unresolved_blockers: [], evidence_paths: [log] }],
      }, null, 2) + '\n');
      const scopeOut = runBin(repo, 'gstack-review-scope', ['summary', '--json', '--base', 'main', '--since', since, '--no-ledger'], { GSTACK_STATE_ROOT: repo.home, GSTACK_HOME: repo.home });
      expect(scopeOut.err).toContain('REVIEW_ELIGIBILITY:');
      expect(scopeOut.err).not.toContain('REVIEW_CAP_STOP:');
      expect(checkReviewSummary(work, ['--base', 'main', '--since', since, '--no-ledger'])).toBeUndefined();
    } finally {
      if (prevHome === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = prevHome;
      if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prevState;
    }
  }, 60_000);

  test('releaseReviewProblem gates saved.base on savedMatchesHead, differentiates stacked base verdicts, and rejects malformed or dash-prefixed --base args', () => {
    const repo = makeFixtureRepo({ policy: {
      ...DEFAULT_POLICY, merge: 'direct', release_tool: null, release_outputs: [], min_gstack_version: MERGE_KEY_VERSION,
      changelog_fragments: { dir: 'changelog.d', required_checks: ['unit-tests'] },
    } });
    repos.push(repo);
    Object.assign(repo.env, { GSTACK_MODEL_FAMILY: 'google', GSTACK_SESSION_KIND: 'spawned' });
    const { git, work } = repo;
    git('branch', '-m', 'main', 'master');
    fs.writeFileSync(path.join(work, 'auth.ts'), 'export function check(x: string) {\n  return x === "ok";\n}\n');
    git('add', 'auth.ts');
    git('commit', '-qm', 'base on master');
    git('push', '-qu', 'origin', 'master');
    git('--git-dir', path.join(repo.root, 'origin.git'), 'symbolic-ref', 'HEAD', 'refs/heads/master');
    git('push', '-q', 'origin', ':main');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master');
    git('checkout', '-qb', 'feat-master');
    fs.writeFileSync(path.join(work, 'auth.ts'), 'export function check(x: string) {\n  return x.length > 0;\n}\n');
    git('commit', '-qam', 'intro auth bug');
    const h1 = git('rev-parse', 'HEAD');
    const t1 = git('rev-parse', 'HEAD^{tree}');
    const since = new Date(Date.now() - 60_000).toISOString();
    const slugRes = runBin(repo, 'gstack-slug', ['--get', 'SLUG']);
    expect(slugRes.status).toBe(0);
    const slug = slugRes.out.trim();
    const log = path.join(repo.home, 'projects', slug, 'feat-master-reviews.jsonl');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const fp = 'auth.ts:2:security';
    const ledgerId = 'p1/red-team#1';
    const tRaise = new Date(Date.now() - 30_000).toISOString();
    fs.writeFileSync(log, JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false,
      status: 'issues_found', issues_found: 1, critical: 1, findings_open: 1, commit_full: h1, tree: t1, wtree: t1,
      timestamp: tRaise, review_binding: { state: 'verified', started_at: tRaise, start_wtree: t1, end_wtree: t1 },
      findings: [{ id: ledgerId, ledger_id: ledgerId, fingerprint: fp, severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'red-team' }],
    }) + '\n');
    fs.writeFileSync(path.join(work, 'auth.ts'), 'export function check(x: string) {\n  return x === "verified";\n}\n');
    git('commit', '-qam', 'fix auth bug');
    const h2 = git('rev-parse', 'HEAD');
    const t2 = git('rev-parse', 'HEAD^{tree}');
    const tClean = new Date(Date.now() - 10_000).toISOString();
    fs.appendFileSync(log, JSON.stringify({
      skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', completed: true, converged: true,
      status: 'clean', issues_found: 0, critical: 0, findings_open: 0, commit_full: h2, tree: t2, wtree: t2,
      timestamp: tClean, review_binding: { state: 'verified', started_at: tClean, start_wtree: t2, end_wtree: t2 },
      findings: [],
    }) + '\n');
    // Unrelated commit h3 after h2 so parent-stack at h2 differentiates from master:
    // master..h3 contains fix commit h2 (clears), whereas parent-stack..h3 excludes h2 (fails closed!).
    fs.writeFileSync(path.join(work, 'notes.ts'), 'export const note = 1;\n');
    git('add', 'notes.ts');
    git('commit', '-qm', 'unrelated commit after clean review');
    git('branch', 'parent-stack', h2);
    const prevHome = process.env.GSTACK_HOME;
    const prevState = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_HOME = repo.home;
    process.env.GSTACK_STATE_ROOT = repo.home;
    try {
      // Valid --base forms, superseded empty --base, and default master fallback all succeed.
      expect(checkReviewSummary(work, ['--base=master', '--since', since, '--no-ledger'])).toBeUndefined();
      expect(checkReviewSummary(work, ['--base', 'main', '--base', 'master', '--since', since, '--no-ledger'])).toBeUndefined();
      expect(checkReviewSummary(work, ['--base', '', '--base', 'master', '--since', since, '--no-ledger'])).toBeUndefined();
      expect(checkReviewSummary(work, ['--base=', '--base', 'master', '--since', since, '--no-ledger'])).toBeUndefined();
      expect(checkReviewSummary(work, ['--since', since, '--no-ledger'])).toBeUndefined();

      // Malformed, empty, dangling, and dash-prefixed --base args fail closed in BOTH checkReviewSummary and releaseReviewProblem.
      const invalidBaseCases: string[][] = [
        ['--base=--output=/tmp/x'],
        ['--base', '--output=/tmp/x'],
        ['--base', 'origin/--foo'],
        ['--base=origin/--foo'],
        ['--base', '-x'],
        ['--base=-x'],
        ['--base', ''],
        ['--base='],
        ['--base', 'origin/'],
        ['--base', 'main..HEAD'],
        ['--base', 'HEAD'],
        ['--base', '--output=/tmp/x', '--base', 'master'],
      ];
      for (const badArgs of invalidBaseCases) {
        expect(checkReviewSummary(work, [...badArgs, '--since', since, '--no-ledger']), 'checkReviewSummary ' + badArgs.join(' ')).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
        expect(releaseReviewProblem(work, [...badArgs, '--branch', 'feat-master', '--review-since', since]), 'releaseReviewProblem ' + badArgs.join(' ')).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
      }
      expect(checkReviewSummary(work, ['--since', since, '--no-ledger', '--base'])).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
      expect(releaseReviewProblem(work, ['--branch', 'feat-master', '--review-since', since, '--base'])).toContain('REVIEW_EVIDENCE_AMBIGUOUS');

      // Differentiating saved.base test: saved.base='parent-stack' at h3 excludes h2 from parent-stack..h3 -> refuses;
      // saved.base='master' at h3 includes h2 in master..h3 -> succeeds!
      saveFinishReviewContext(work, ['--base', 'parent-stack', '--review-since', since]);
      const ctxFile = path.resolve(work, git('rev-parse', '--git-path', 'gstack/review-finish.json'));
      expect(JSON.parse(fs.readFileSync(ctxFile, 'utf8')).base).toBe('parent-stack');
      expect(releaseReviewProblem(work, ['--branch', 'feat-master', '--review-since', since])).toContain('REVIEW_UNRECORDED_BLOCKERS');

      // Stale cross-branch saved.base test: switching to a different head/branch without --review-run ignores saved.base='parent-stack'
      // (gated on savedMatchesHead) and falls back cleanly to defaultBaseBranch ('master').
      git('checkout', '-qb', 'feat-other');
      fs.writeFileSync(path.join(work, 'other.ts'), 'export const other = 1;\n');
      git('add', 'other.ts');
      git('commit', '-qm', 'branch switch commit');
      const otherLog = path.join(repo.home, 'projects', slug, 'feat-other-reviews.jsonl');
      fs.copyFileSync(log, otherLog);
      expect(releaseReviewProblem(work, ['--branch', 'feat-other', '--review-since', since])).toBeUndefined();

      // Switch back to feat-master at h3 and verify corrupted saved.base ('origin/' or '--evil') is coerced to undefined -> falls back to master.
      git('checkout', '-q', 'feat-master');
      const savedCtx = JSON.parse(fs.readFileSync(ctxFile, 'utf8'));
      fs.writeFileSync(ctxFile, JSON.stringify({ ...savedCtx, base: 'origin/' }) + '\n');
      expect(releaseReviewProblem(work, ['--branch', 'feat-master', '--review-since', since])).toBeUndefined();
      fs.writeFileSync(ctxFile, JSON.stringify({ ...savedCtx, base: '--evil' }) + '\n');
      expect(releaseReviewProblem(work, ['--branch', 'feat-master', '--review-since', since])).toBeUndefined();
    } finally {
      if (prevHome === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = prevHome;
      if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prevState;
    }
  }, 60_000);

  test('checkReviewSummary clears open blockers via clearByTrailer and shiftedRulings (p1/specialist-batched#3)', () => {
    const repo = makeFixtureRepo({ policy: {
      ...DEFAULT_POLICY, merge: 'direct', release_tool: null, release_outputs: [], min_gstack_version: MERGE_KEY_VERSION,
      changelog_fragments: { dir: 'changelog.d', required_checks: ['unit-tests'] },
    } });
    repos.push(repo);
    Object.assign(repo.env, { GSTACK_MODEL_FAMILY: 'google', GSTACK_SESSION_KIND: 'spawned', GSTACK_APPROVALS_MIRROR: '0' });
    const { work, git } = repo;
    git('checkout', '-qb', 'feat-trailer-shift');
    fs.writeFileSync(path.join(work, 'app.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n');
    git('add', 'app.ts');
    git('commit', '-qm', 'intro app changes');
    const h1 = git('rev-parse', 'HEAD');
    const t1 = git('rev-parse', 'HEAD^{tree}');
    const since = new Date(Date.now() - 60_000).toISOString();
    const slugRes = runBin(repo, 'gstack-slug', ['--get', 'SLUG']);
    expect(slugRes.status).toBe(0);
    const slug = slugRes.out.trim();
    const log = path.join(repo.home, 'projects', slug, 'feat-trailer-shift-reviews.jsonl');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const trailerId = 'p1/outside-voice#1';
    const trailerFp = 'app.ts:1:logic';
    const shiftedId = 'p1/outside-voice#2';
    const shiftedOldFp = 'app.ts:3:style';
    const shiftedNewFp = 'app.ts:4:style';
    const tRaise = new Date(Date.now() - 30_000).toISOString();
    fs.writeFileSync(log, JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false,
      status: 'issues_found', issues_found: 2, critical: 2, findings_open: 2, commit_full: h1, tree: t1, wtree: t1,
      timestamp: tRaise, review_binding: { state: 'verified', started_at: tRaise, start_wtree: t1, end_wtree: t1 },
      findings: [
        { id: trailerId, ledger_id: trailerId, fingerprint: trailerFp, severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'outside-voice' },
        { id: shiftedId, ledger_id: shiftedId, fingerprint: shiftedOldFp, severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'outside-voice' },
      ],
    }) + '\n');
    // Owner rules shiftedOldFp at h1 before line 3 shifts down to line 4
    const ruleRes = runBin(repo, 'gstack-approvals', [
      'rule', '--finding', shiftedOldFp, '--head', h1, '--reason', 'accepted style', '--words', 'ship style', '--by', 'Captain Fixture (FX-1)',
    ]);
    expect(ruleRes.status, ruleRes.err).toBe(0);
    // Commit h2 shifts line 3 -> line 4 by inserting a line above and fixes app.ts:1:logic with a Review-Finding trailer
    fs.writeFileSync(path.join(work, 'app.ts'), '// header\nexport const a = 10;\nexport const b = 2;\nexport const c = 3;\n');
    git('add', 'app.ts');
    git('commit', '-qm', 'fix logic with trailer and shift style line', '--trailer', `Review-Finding: ${trailerId} reader=outside-voice`);
    const h2 = git('rev-parse', 'HEAD');
    const t2 = git('rev-parse', 'HEAD^{tree}');
    const tClean = new Date(Date.now() - 10_000).toISOString();
    // Pass 2 clean repeat review (with range_base: h1 so clearByReview cannot clear trailerId — only clearByTrailer can!)
    // plus re-raised shiftedNewFp on an adversarial row cleared via shiftedRulings
    fs.appendFileSync(log, JSON.stringify({
      skill: 'review', via: 'ship', pass: 2, range_base: h1, review_scope: 'frozen', completed: true, converged: true,
      status: 'clean', issues_found: 0, critical: 0, findings_open: 0, commit_full: h2, tree: t2, wtree: t2,
      timestamp: tClean, review_binding: { state: 'verified', started_at: tClean, start_wtree: t2, end_wtree: t2 },
      findings: [],
    }) + '\n');
    const prevHome = process.env.GSTACK_HOME;
    const prevState = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_HOME = repo.home;
    process.env.GSTACK_STATE_ROOT = repo.home;
    try {
      // 1. trailerId cleared via clearByTrailer (range_base: h1 rules out clearByReview); shiftedOldFp ruled directly at h1
      expect(checkReviewSummary(work, ['--base', 'main', '--since', since, '--no-ledger'])).toBeUndefined();
      // 2. Re-raised shiftedNewFp at h2 (after line 3 shifted unchanged to line 4) clears via shiftedRulings in an isolated repo
      const repo2 = makeFixtureRepo({ policy: {
        ...DEFAULT_POLICY, merge: 'direct', release_tool: null, release_outputs: [], min_gstack_version: MERGE_KEY_VERSION,
        changelog_fragments: { dir: 'changelog.d', required_checks: ['unit-tests'] },
      } });
      repos.push(repo2);
      Object.assign(repo2.env, { GSTACK_MODEL_FAMILY: 'google', GSTACK_SESSION_KIND: 'spawned', GSTACK_APPROVALS_MIRROR: '0' });
      repo2.git('checkout', '-qb', 'feat-shifted-only');
      fs.writeFileSync(path.join(repo2.work, 'app.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n');
      repo2.git('add', 'app.ts');
      repo2.git('commit', '-qm', 'intro app');
      const sh1 = repo2.git('rev-parse', 'HEAD');
      expect(runBin(repo2, 'gstack-approvals', [
        'rule', '--finding', shiftedOldFp, '--head', sh1, '--reason', 'accepted style', '--words', 'ship style', '--by', 'Captain Fixture (FX-1)',
      ]).status).toBe(0);
      fs.writeFileSync(path.join(repo2.work, 'app.ts'), '// header\nexport const a = 1;\nexport const b = 2;\nexport const c = 3;\n');
      repo2.git('add', 'app.ts');
      repo2.git('commit', '-qm', 'shift line 3 to line 4');
      const sh2 = repo2.git('rev-parse', 'HEAD');
      const st2 = repo2.git('rev-parse', 'HEAD^{tree}');
      const slug2 = runBin(repo2, 'gstack-slug', ['--get', 'SLUG']).out.trim();
      const log2 = path.join(repo2.home, 'projects', slug2, 'feat-shifted-only-reviews.jsonl');
      fs.mkdirSync(path.dirname(log2), { recursive: true });
      fs.writeFileSync(log2, JSON.stringify({
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true,
        status: 'clean', issues_found: 0, critical: 0, findings_open: 0, commit_full: sh2, tree: st2, wtree: st2,
        timestamp: tClean, review_binding: { state: 'verified', started_at: tClean, start_wtree: st2, end_wtree: st2 },
        findings: [],
      }) + '\n' + JSON.stringify({
        skill: 'adversarial-review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true,
        status: 'issues_found', issues_found: 1, critical: 1, findings_open: 1, commit_full: sh2, tree: st2, wtree: st2,
        timestamp: new Date(Date.now() - 5_000).toISOString(),
        findings: [{ id: 'p1/outside-voice#9', ledger_id: 'p1/outside-voice#9', fingerprint: shiftedNewFp, severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'outside-voice' }],
      }) + '\n');
      process.env.GSTACK_HOME = repo2.home;
      process.env.GSTACK_STATE_ROOT = repo2.home;
      expect(checkReviewSummary(repo2.work, ['--base', 'main', '--since', since, '--no-ledger'])).toBeUndefined();
      // Negative control: re-raising the finding after editing the ruled line itself breaks shiftedRulings
      fs.writeFileSync(path.join(repo2.work, 'app.ts'), '// header\nexport const a = 1;\nexport const b = 2;\nexport const c = 999;\n');
      repo2.git('add', 'app.ts');
      repo2.git('commit', '-qm', 'edit shifted line');
      const sh3 = repo2.git('rev-parse', 'HEAD');
      const st3 = repo2.git('rev-parse', 'HEAD^{tree}');
      fs.appendFileSync(log2, JSON.stringify({
        skill: 'adversarial-review', via: 'ship', pass: 2, review_scope: 'frozen', completed: true,
        status: 'issues_found', issues_found: 1, critical: 1, findings_open: 1, commit_full: sh3, tree: st3, wtree: st3,
        timestamp: new Date(Date.now() - 2_000).toISOString(),
        findings: [{ id: 'p2/outside-voice#10', ledger_id: 'p2/outside-voice#10', fingerprint: shiftedNewFp, severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'outside-voice' }],
      }) + '\n');
      expect(checkReviewSummary(repo2.work, ['--base', 'main', '--since', since, '--no-ledger'])).toContain('REVIEW_UNRECORDED_BLOCKERS');
    } finally {
      if (prevHome === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = prevHome;
      if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prevState;
    }
  }, 60_000);
});
