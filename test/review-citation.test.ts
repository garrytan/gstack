import { afterAll, afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { GitFixtureTemplate } from './helpers/git-fixture-template';
import { cleanup, cloneFixture, fixtureTemplate, runBin, type FixtureRepo } from './helpers/restamp-fixture';
import { extractReceipt } from '../lib/ship-receipt';

const repos: FixtureRepo[] = [];
let baseTemplate: GitFixtureTemplate<null> | null = null;
afterAll(() => { baseTemplate?.dispose(); });
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });
const longSequenceMs = process.platform === 'win32' ? 225_000 : 120_000;
const id = 'p1-voices/outside-voice#1';
const claim = (n: number) => `Sample ${n}: ${n}.5 ms`;
const issue = { ledger_id: id, action: 'open', fingerprint: 'docs/guide.md:3:citation', raised_by: 'outside-voice', severity: 'CRITICAL', blocking: true };

function setup(initial = 2, finding = 'The missing citation leaves the timings unsupported.', date = '2026-01-02') {
  const repo = cloneFixture((baseTemplate ??= fixtureTemplate({ policy: null, prefix: 'citation-tpl-' })), 'citation-');
  repos.push(repo);
  repo.reviewed = false;
  const { root, work, git } = repo;
  const run = (cmd: string, ...args: string[]) => {
    const r = runBin(repo, `gstack-${cmd}`, args, { GSTACK_SESSION_KIND: 'unattended' });
    expect(r.status, `${cmd} did not exit: ${r.err}`).not.toBeNull();
    return r;
  };
  const ok = (cmd: string, ...args: string[]) => {
    const r = run(cmd, ...args);
    expect(r.status, `${cmd}: ${r.err}\n${r.out}`).toBe(0);
    return r.out.trim();
  };
  const write = (file: string, text: string) => fs.writeFileSync(path.join(work, file), text);
  const commit = (message: string) => {
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  const measurements = Array.from({ length: 15 }, (_, n) => claim(n + 1));
  write('docs/record.md', `# Observations 2026-01-02\n\nBuild measured on 2026-01-02. Report captured on 2026-01-03.\nPreviously measured values.\n${measurements.join('\n')}\n`);
  commit('archive sample measurements');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-qb', 'guide');
  const guide = `# Guide\n\nSee [source](missing.md).\n\n${measurements.slice(0, initial).join('\n')}\n`;
  write('docs/guide.md', guide);
  const from = commit('add numeric guide');
  const since = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(path.join(work, '.git/gstack-ship-run'), JSON.stringify({ v: 1, state: 'open', run: 'ship-example', head: from, started_at: since, beat_at: since }));
  const pass = (n: number) => {
    const name = `p${n}-voices`, out = path.join(root, name);
    const ledger = path.join(out, 'review-ledger.jsonl'), manifest = path.join(out, 'pass-manifest.json');
    const start = ['pass', '--base', 'main', '--out', out, '--pass', name, '--voices'];
    const stage = ['stage', '--manifest', manifest, '--stage', 'voices'];
    const reader = ['--ledger', ledger, '--role', 'outside-voice'];
    const brief = path.join(out, 'briefs/outside-voice.prompt.md');
    const sent = ['sent', ...reader, '--sent', brief];
    const execute = (reply: string, blocker = n === 1 ? issue : undefined, afterSent?: () => void, answer?: object) => {
      const token = ok('review-log', '--start', 'adversarial-review');
      if (afterSent) ok('review-dispatch', 'mark', '--manifest', manifest, '--log-start', 'voices:adversarial-review', '--token', token);
      ok('review-dispatch', ...sent);
      afterSent?.();
      const output = path.join(out, 'example.txt'), merged = path.join(out, 'merged.jsonl'), judged = path.join(out, 'judged.jsonl');
      fs.writeFileSync(output, `REVIEWED_TREE: ${git('rev-parse', 'HEAD^{tree}')} ${fs.realpathSync(work)}\n${reply}\n`);
      ok('review-dispatch', 'collect', ...reader, '--output', output, '--merged', merged, '--manifest', manifest,
        '--outside-model', 'openai/gpt-6.3-astra', '--native-model', 'google/gemini-4-neon', '--outside-provider', 'host-subagent');
      if (blocker) fs.writeFileSync(judged, JSON.stringify({ id: 'outside-voice#1', severity: 'CRITICAL' }) + '\n');
      ok('review-dispatch', 'judge', '--ledger', ledger, '--merged', merged, '--judged', judged);
      ok('review-dispatch', 'verify', '--ledger', ledger, '--outside-voice-out', path.join(out, 'voice.json'));
      ok('review-log', '--finish', token, '--payload', JSON.stringify({
        skill: 'adversarial-review', via: 'ship', timestamp: new Date().toISOString(), status: blocker ? 'issues_found' : 'clean',
        source: 'host-subagent', outside_status: 'completed', outside_provider: 'host-subagent', outside_model: 'openai/gpt-6.3-astra',
        completed: true, converged: true, dispatches: [{ role: 'outside-voice' }], findings: blocker ? [blocker] : answer ? [answer] : [],
      }));
    };
    return { start, stage, ledger, brief, sent, execute, out, manifest };
  };
  const first = pass(1), last = pass(2);
  expect(ok('review-dispatch', ...first.start)).toContain(`numbers=yes(${initial})`);
  ok('review-dispatch', ...first.stage);
  first.execute(`- docs/guide.md:3: ${finding} Severity: Critical. Blocks: yes\nRecommendation: fix the guide because the timings cannot be checked.\nVERDICT: FINDINGS`);
  const corrected = guide.replace('missing.md', 'evidence.md');
  const quote = initial === 2 ? measurements.slice(2) : ['Previously measured values.'];
  const evidence = `# Build evidence ${date}\n\n[Source](record.md)\n\n${quote.map(l => `> ${l}\n`).join('')}`;
  write('docs/guide.md', corrected);
  write('docs/evidence.md', evidence);
  const message = `cite the original sample measurements\n\nReview-Finding: ${id} reader=outside-voice`;
  const head = commit(message);
  const flags = ['--pass', '0', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--pass1-depth', 'light', '--range-base', from];
  const request = [...flags, '--citation-ledger', first.ledger];
  const summary = ['summary', '--since', since, '--ledger', first.ledger, '--ledger', last.ledger, '--json'];
  return { repo, ok, run, from, head, message, flags, request, first, last, pass, summary, corrected, evidence, write, commit };
}

test('the second and final factual read checks both docs, the full correction and all 2 → 15 supported claims; no Step 9 is invented', () => {
  const { repo, ok, run, from, head, request, flags, last, pass, summary } = setup();
  const plan = ok('review-plan', '--base', 'main', ...request);
  expect(plan).toContain('numbers=yes(15)');
  expect(plan).toContain('PASS_COUNT: finished=0');
  expect(plan).toContain('CITATION_REVIEW: spent=1 final=2');
  expect(ok('review-plan', '--base', 'main', ...request, '--prior-rounds', '1', '--prior-full', '1')).toContain('CITATION_REVIEW: spent=1 final=2');
  expect(plan.match(/^DISPATCH: .+$/gm)).toEqual(['DISPATCH: outside-voice outside-voice effort=host']);
  expect(ok('review-plan', '--base', 'main', ...flags)).toContain('DISPATCH: red-team');
  expect(run('review-plan', '--base', 'main', '--pass', '1', '--last', 'full').status).toBe(2);
  ok('review-dispatch', ...last.start, '--', ...request);
  ok('review-dispatch', ...last.stage);
  const brief = fs.readFileSync(last.brief, 'utf8');
  expect(brief).toContain('read-only factual and technical accuracy check');
  expect(brief).toContain('every claim and measurement');
  const payload = fs.readFileSync(path.join(last.out, 'briefs/outside-voice.diff'), 'utf8');
  expect(payload).toContain(`Full citation correction (${from}..${head})`);
  expect(payload).toContain('-See [source](missing.md).');
  expect(payload).toContain('+See [source](evidence.md).');
  expect(payload).toContain('# Observations 2026-01-02');
  const packet = path.join(last.out, 'briefs/outside-voice.diff');
  fs.writeFileSync(packet, payload.slice(1));
  expect(run('review-dispatch', ...last.sent).status).not.toBe(0);
  fs.writeFileSync(packet, payload);
  for (let i = 1; i <= 15; i++) expect(payload).toContain(claim(i));
  const resolution = brief.match(/^.*CITATION_RESOLVED: .*$/m)![0]!.split('CITATION_RESOLVED: ')[1]!;
  const resume = ['resume', '--manifest', last.manifest, '--reader', 'outside-voice'];
  const snapshot = () => [last.ledger, last.manifest].map(file => fs.readFileSync(file, 'utf8'));
  const preRefused = run('review-dispatch', ...pass(3).start);
  expect(preRefused.status).toBe(3);
  expect(preRefused.out + preRefused.err).toContain('PR_ROUND_CAP');
  expect(fs.existsSync(pass(3).out)).toBe(false);
  const unsent = snapshot();
  ok('review-dispatch', ...resume);
  expect(snapshot()).toEqual(unsent);
  let pendingChecked = false;
  last.execute(`CITATION_RESOLVED: ${resolution}\nRecommendation: approve because all timings match the source.\nVERDICT: CLEAN`, undefined, () => {
    pendingChecked = true;
    const pending = snapshot();
    expect(run('review-dispatch', ...resume).status).toBe(3);
    expect(snapshot()).toEqual(pending);
  }, { ...issue, action: undefined, status: 'verified_closed', evidence: { revision_sha: head, reproducer_type: 'trace_or_diff_proof', reproducer_ref: 'docs/guide.md:3', verification_receipt: `outside-voice: ${resolution}` } });
  expect(pendingChecked).toBe(true);
  expect(run('review-dispatch', ...last.sent).status).not.toBe(0);
  expect(run('review-dispatch', ...pass(3).start, '--', ...request).status).not.toBe(0);
  expect(fs.existsSync(pass(3).out)).toBe(false);
  const loop = JSON.parse(ok('review-scope', ...summary));
  expect(loop).toMatchObject({ passes: 0, rounds: 2, blocking_found: 1, fixed: 1, dispatches: { 'outside-voice': 2 } });
  const body = path.join(repo.root, 'body.md');
  fs.writeFileSync(body, '## Summary\n');
  const args = ['write', '--head', head, '--base', 'main', '--body', body, '--review-loop', JSON.stringify(loop), '--outside-voice', '@' + path.join(last.out, 'voice.json')];
  expect(run('ship-receipt', ...args).status).not.toBe(0);
  expect(run('ship-receipt', ...args.slice(0, -2), '--ledger', last.ledger).status).not.toBe(0);
  fs.renameSync(last.manifest, last.manifest + '.held');
  expect(run('review-scope', ...summary).status).not.toBe(0);
  fs.renameSync(last.manifest + '.held', last.manifest);
  ok('ship-receipt', ...args, '--ledger', last.ledger);
  expect(extractReceipt(fs.readFileSync(body, 'utf8')).receipt).toMatchObject({ head, review_loop: { passes: 0, rounds: 2 }, cleared_by_trailer: [{ id, commit: head, review: head }] });
  expect(ok('ship-receipt', 'history', '--body', body, '--pr', '98')).toContain('PR_REVIEW_FLAGS: --prior-rounds 2 --prior-full 2');
  expect(ok('review-plan', '--base', 'main')).toContain('PR_ROUND_CAP:');
  const postRefused = run('review-dispatch', ...pass(3).start);
  expect(postRefused.status).toBe(3);
  expect(postRefused.out + postRefused.err).toContain('PR_ROUND_CAP');
  expect(fs.existsSync(pass(3).out)).toBe(false);
  repo.git('commit', '-q', '--allow-empty', '-m', 'new head with identical bytes');
  expect(run('review-scope', ...summary).status).not.toBe(0);
  expect(run('ship-receipt', ...args.slice(0, 2), repo.git('rev-parse', 'HEAD'), ...args.slice(3), '--ledger', last.ledger).status).not.toBe(0);
}, longSequenceMs);

test('an unchanged 15-claim guide still requires the final reader to explicitly resolve the original finding', () => {
  const { ok, run, request, last, summary } = setup(15);
  expect(ok('review-dispatch', ...last.start, '--', ...request)).toContain('numbers=yes(15)');
  ok('review-dispatch', ...last.stage);
  last.execute('Recommendation: approve because the guide reads well.\nVERDICT: CLEAN');
  expect(run('review-scope', ...summary).err).toContain('explicit disposition');
}, 90_000);

test('unproven edits, a different blocker and stricter coverage cannot use the citation route', () => {
  const { repo, run, request, message, write, evidence, corrected, first } = setup();
  const deny = (...extra: string[]) => {
    const r = run('review-plan', '--base', 'main', ...request, ...extra);
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).not.toContain('DISPATCH:');
  };
  deny('--force', 'security');
  deny('--depth-floor', 'standard');
  deny('--declare-risk', 'data');
  deny('--blocking-open');
  deny('--prior-full', '2', '--prior-rounds', '2');
  const amend = (msg = message) => { repo.git('add', '-A'); repo.git('commit', '--amend', '-qm', msg); };
  amend('no trailer'); deny();
  amend(message.replace('#1', '#2')); deny();
  write('docs/evidence.md', evidence.replace('2026-01-02', '2026-02-04')); amend(); deny();
  write('docs/evidence.md', evidence.replace('3.5 ms', '3.9 ms')); amend(); deny();
  write('docs/evidence.md', evidence + '\nNew timing: 4.2 ms.\n'); amend(); deny();
  write('docs/evidence.md', evidence);
  write('docs/guide.md', corrected.replace('1.5 ms', '1.6 ms')); amend(); deny();
  write('docs/guide.md', corrected + '\nRun `auth show`.\n'); amend(); deny();
  write('docs/guide.md', corrected);
  for (const p of ['AGENTS.md', 'other.md', 'main.ts']) {
    write(p, 'New content.\n'); amend(); deny(); repo.git('rm', '-q', p);
  }
  amend();
  fs.renameSync(first.manifest, first.manifest + '.missing');
  deny();
}, longSequenceMs);

test('a changed head between rendering and sending invalidates the final read', () => {
  const { ok, run, request, last, repo } = setup();
  ok('review-dispatch', ...last.start, '--', ...request);
  ok('review-dispatch', ...last.stage);
  repo.git('commit', '-q', '--allow-empty', '-m', 'late change');
  expect(run('review-dispatch', ...last.start, '--', ...request).status).not.toBe(0);
  expect(run('review-dispatch', ...last.sent).status).not.toBe(0);
  expect(fs.readFileSync(last.ledger, 'utf8')).not.toContain('"event":"sent"');
}, 90_000);

test('wrong numbers are not a citation failure even when the reviewer mentions a source', () => {
  const { run, request } = setup(2, 'The first timing is twice the value in the source.');
  expect(run('review-plan', '--base', 'main', ...request).status).not.toBe(0);
}, 60_000);

test('explicit clearance on the prior revision does not close the blocker on this one', () => {
  const { ok, run, from, head, request, last, summary } = setup();
  ok('review-dispatch', ...last.start, '--', ...request);
  ok('review-dispatch', ...last.stage);
  const brief = fs.readFileSync(last.brief, 'utf8');
  const resolution = brief.match(/CITATION_RESOLVED: .+$/m)![0].replace(head, from);
  last.execute(`${resolution}\nRecommendation: approve because the guide reads well.\nVERDICT: CLEAN`);
  expect(run('review-scope', ...summary).err).toContain('did not explicitly resolve');
}, 90_000);

test('a date in the source is not clearance when the note confuses capture with measurement', () => {
  const { ok, run, request, last, summary } = setup(2, undefined, '2026-01-03');
  ok('review-dispatch', ...last.start, '--', ...request);
  ok('review-dispatch', ...last.stage);
  const brief = fs.readFileSync(last.brief, 'utf8');
  expect(brief).toMatch(/every claim and measurement.*unit.*source/i);
  expect(brief).toMatch(/each date.*context.*measurement.*capture/i);
  expect(brief).toMatch(/matching date alone.*not/i);
  const payload = fs.readFileSync(path.join(last.out, 'briefs/outside-voice.diff'), 'utf8');
  expect(payload).toContain('Build measured on 2026-01-02. Report captured on 2026-01-03.');
  expect(payload).toContain('# Build evidence 2026-01-03');
  last.execute('- docs/evidence.md:1: The note uses the capture date as the measurement date. Severity: Critical. Blocks: yes\nRecommendation: hold because the source dates the build a day earlier.\nVERDICT: FINDINGS',
    { ...issue, ledger_id: 'p2-voices/outside-voice#1', fingerprint: 'docs/evidence.md:1:date' });
  expect(run('review-scope', ...summary).status).not.toBe(0);
}, 90_000);
