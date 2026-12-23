/**
 * A HIGH or CRITICAL finding is logged under the category its review recorded (docs/review-policy.md#the-blocking-floor).
 *
 * Every case drives the real commands in a throwaway repository: gstack-review-dispatch, gstack-review-log and gstack-review-scope
 * summary. Reader replies are canned; no model runs.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readBranchRoundSummary } from '../lib/branch-review-rounds';
import { hasUnlocatedVoiceBlockerAt, readVoiceOpenBlockersAt } from '../lib/branch-review-starts';
import { checkoutTree } from '../lib/review-brief';
import { readManifest } from '../lib/review-pass';
import { runScriptSync } from '../lib/script-invocation';
import { gitArgvIn } from './helpers/scratch-repo';
import { saveReaderAnswers } from './helpers/reviewer-answer';

const BIN = path.join(path.resolve(import.meta.dir, '..'), 'bin');
const onPosix = process.platform === 'win32' ? describe.skip : describe;
const tmps: string[] = [];
afterEach(() => { for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

type Finding = Record<string, unknown>;

function branch() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lfc-'));
  tmps.push(root);
  const work = path.join(root, 'w'), state = path.join(root, 's'), origin = path.join(root, 'o.git'), config = path.join(root, 'gitconfig');
  for (const d of [work, state, origin]) fs.mkdirSync(d);
  fs.writeFileSync(config, '[user]\n\tname = Test Author\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>), HOME: state, GSTACK_HOME: state, GSTACK_STATE_ROOT: state, GSTACK_STATE_DIR: state,
    GSTACK_APPROVALS_MIRROR: '0', GSTACK_CAPY: '', GSTACK_SESSION_KIND: 'unattended', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config,
  };
  const git = (...args: string[]): void => {
    const r = gitArgvIn(work, args, 30_000, env);
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  };
  const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true }); fs.writeFileSync(path.join(work, file), text); };
  gitArgvIn(origin, ['init', '-q', '--bare', '-b', 'main'], 30_000, env);
  git('init', '-q', '-b', 'main');
  put('src/app.ts', 'export const one = 1;\nexport const two = 2;\nexport const three = 3;\n');
  put('src/other.ts', 'export const other = 1;\n');
  put('src/third.ts', 'export const third = 1;\n');
  git('add', '-A'); git('commit', '-qm', 'base'); git('remote', 'add', 'origin', origin); git('push', '-q', 'origin', 'main');
  git('checkout', '-qb', 'feat');
  put('src/app.ts', "export const one = 1;\nexport const two = 2;\nexport const three = 'three';\n");
  git('commit', '-qam', 'feature');
  const bin = (name: string, ...args: string[]) => {
    const r = runScriptSync(path.join(BIN, name), args, { cwd: work, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    return { status: r.status, out: String(r.stdout ?? ''), err: String(r.stderr ?? '') };
  };
  const ok = (name: string, ...args: string[]) => { const r = bin(name, ...args); expect(r.status, `${name} ${args[0]}: ${r.err}${r.out}`).toBe(0); return r; };
  return { root, work, state, env, bin, ok };
}
type Branch = ReturnType<typeof branch>;

onPosix('a serious finding is logged under the category its review recorded', () => {
  /** One pass over canned replies: the red team's is `finding`, judged with `judged`. A `complete` one also runs the outside voice, which finds nothing. */
  function recordPass(b: Branch, finding: string, judged: Finding = {}, name = 'merged.jsonl', run = 'run', complete = false, n = 'p1') {
    const out = path.join(b.root, run, n), merged = path.join(out, name), judgedFile = path.join(out, 'judged.jsonl');
    b.ok('gstack-review-dispatch', 'pass', '--base', 'main', '--out', out, '--pass', n, '--', '--gate-tagged', '0');
    const mf = path.join(out, 'pass-manifest.json'), m = readManifest(mf), sent: string[] = [];
    for (const stage of ['red-team', ...(complete ? ['voices'] : [])]) {
      if (readManifest(mf).readers.some(r => r.stage === stage && r.state === 'planned')) b.ok('gstack-review-dispatch', 'stage', '--stage', stage, '--manifest', mf);
      for (const r of readManifest(mf).readers.filter(x => x.file && !sent.includes(x.reader))) {
        const who = ['--ledger', m.ledger, '--role', r.role ?? 'specialist', ...(r.name ? ['--name', r.name] : [])], reply = path.join(out, `reply-${sent.length}.txt`);
        fs.writeFileSync(reply, `REVIEWED_TREE: ${checkoutTree(b.work)}\n\n${sent.length ? 'NO FINDINGS' : finding}\nRecommendation: ship because nothing blocks\n`);
        b.ok('gstack-review-dispatch', 'sent', ...who, '--sent', r.file!);
        b.ok('gstack-review-dispatch', 'collect', ...who, '--output', reply, '--merged', merged, '--manifest', mf);
        sent.push(r.reader);
      }
    }
    const found = fs.readFileSync(merged, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(found).toHaveLength(finding.split('\n').filter(l => l.startsWith('{')).length || 1);
    const judge = (extra: Finding, file = judgedFile) => {
      fs.writeFileSync(file, found.map((f, i) => `${JSON.stringify({ id: f.id, severity: 'HIGH', ...(i ? {} : extra) })}\n`).join(''));
      const r = b.ok('gstack-review-dispatch', 'judge', '--ledger', m.ledger, '--merged', merged, '--judged', file);
      return r.out + r.err;
    };
    return { id: `${n}/${found[0].id}`, ledger: m.ledger, judged: judgedFile, judge, said: judge(judged) };
  }
  /** Commit a fix, so a reviewer has a change to confirm. */
  const fix = (b: Branch) => { fs.writeFileSync(path.join(b.work, 'src/app.ts'), "export const one = 1;\nexport const two = 2;\nexport const three = 'fixed';\n"); gitArgvIn(b.work, ['commit', '-qam', 'fix'], 30_000, b.env); };
  const start = (b: Branch) => b.ok('gstack-review-log', '--start', 'review').out.trim().split('\n')[0]!;
  const log = (b: Branch, token: string, f: Finding, pass = 1) => b.bin('gstack-review-log', '--finish', token, JSON.stringify({
    skill: 'review', via: 'ship', pass, review_scope: 'frozen', status: 'clean', issues_found: 0, critical: 0, informational: 0, completed: true, converged: true, findings: [f],
  }));
  const noted = (id: string, o: Finding): Finding => ({ ledger_id: id, severity: 'HIGH', action: 'noted', blocking: false, ...o });
  const summary = (b: Branch, ...flags: string[]) => b.bin('gstack-review-scope', 'summary', ...flags, '--since', new Date(Date.now() - 60_000).toISOString(), '--run', path.join(b.root, 'run'), '--base', 'main').out;
  const PROSE = 'The projection discloses a private field. Severity: High';
  const specialist = (category: string) => JSON.stringify({ severity: 'HIGH', confidence: 9, path: 'src/app.ts', line: 3, category, summary: 'the projection discloses a private field', specialist: 'core' });

  const recorded: Array<[string, string, Finding, string?]> = [
    ['no file', `1. ${PROSE}`, { category: 'privacy' }],
    ['a filename without a line', `1. app.ts: ${PROSE}`, { category: 'privacy' }],
    ['another file named first', `1. Compare src/other.ts:1 for context. src/app.ts:3: ${PROSE}`, { category: 'privacy' }],
    ['collected findings under another name', `1. src/app.ts:3: ${PROSE}`, { category: 'privacy' }, 'collected.jsonl'],
    ['the category in the reviewer\'s own record', specialist('privacy'), {}],
  ];
  for (const [what, reply, judged, name] of recorded) test(`a privacy HIGH with ${what} is not logged as a note without that category`, () => {
    const b = branch(), pass = recordPass(b, reply, judged, name), token = start(b);
    expect(pass.said).not.toContain('CATEGORY_MISSING');
    for (const f of [{}, { category: 'performance' }, { fingerprint: 'src/app.ts:3:outside-voice' }, { category: 'performance', severity: 'INFORMATIONAL' }]) {
      const r = log(b, token, noted(pass.id, f));
      expect([r.status, r.err.includes('REVIEW_NOTE_CATEGORY'), r.err.includes('privacy at HIGH')], r.err).toEqual([1, true, true]);
    }
    expect(log(b, token, noted(pass.id, { category: 'privacy' })).status).toBe(0);
    expect(summary(b)).toMatch(/blocking_found=1 deferred=0 noted=0 fixed=0 .*\bopen=1/);
    expect(summary(b)).not.toContain('unrecorded=');
  }, 120_000);

  test('an answer by id closes a protected HIGH in the same run, and a later note does not', () => {
    const b = branch(), pass = recordPass(b, `1. ${PROSE}`, { category: 'privacy' }), f = noted(pass.id, { category: 'privacy' });
    expect(log(b, start(b), f).status).toBe(0);
    expect(summary(b)).toMatch(/\bopen=1/);
    expect(log(b, start(b), noted(pass.id, { category: 'performance' }), 2).status).toBe(1);
    fix(b);
    saveReaderAnswers(b, [pass.id]);
    const token = start(b), closed = path.join(b.root, 'closed.jsonl');
    fs.writeFileSync(closed, `${JSON.stringify({ fingerprint: pass.id, severity: 'HIGH', disposition: 'fixed', status: 'verified_closed', evidence: { reproducer_ref: 'src/app.ts:3' } })}\n`);
    b.ok('gstack-review-log', '--finish', token, '--findings', closed, JSON.stringify({ skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', completed: true, converged: true }));
    expect(summary(b)).not.toMatch(/\bopen=/);
  }, 120_000);

  test('a later review closes by id a protected HIGH the second opinion logged at the same commit', () => {
    const b = branch(), pass = recordPass(b, specialist('privacy')), closed = path.join(b.root, 'closed.jsonl');
    expect(log(b, start(b), { fingerprint: 'docs/a.md:1:docs', severity: 'INFORMATIONAL', category: 'docs', action: 'noted', blocking: false }).status).toBe(0);
    b.ok('gstack-review-log', '--finish', b.ok('gstack-review-log', '--start', 'adversarial-review').out.trim().split('\n')[0]!, JSON.stringify({
      skill: 'adversarial-review', via: 'ship', pass: 1, status: 'issues_found', source: 'in-host', phase: 'adversarial', gate: 'informational', completed: true, converged: true,
      findings: [{ ledger_id: pass.id, fingerprint: 'src/app.ts:3:privacy', path: 'src/app.ts', line: 3, severity: 'HIGH', category: 'privacy', action: 'open', blocking: true }],
    }));
    expect(summary(b)).toMatch(/\bopen=1/);
    fix(b);
    saveReaderAnswers(b, [pass.id, 'src/app.ts:3:privacy']);
    fs.writeFileSync(closed, `${JSON.stringify({ fingerprint: pass.id, severity: 'HIGH', disposition: 'fixed', status: 'verified_closed', evidence: { reproducer_ref: 'src/app.ts:3' } })}\n`);
    b.ok('gstack-review-log', '--finish', start(b), '--findings', closed, JSON.stringify({ skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', completed: true, converged: true }));
    expect(summary(b)).not.toMatch(/\b(?:open|unrecorded)=/);
  }, 120_000);

  /** A second opinion on `finding` logged from a file, whose record then reads as it did before the blocking rules changed. */
  function secondOpinion(b: Branch, name: string, before: Finding, finding: Finding) {
    const file = path.join(b.root, `${name}.jsonl`), digest = () => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    fs.writeFileSync(file, `${JSON.stringify(before)}\n`);
    b.ok('gstack-review-log', '--finish', b.ok('gstack-review-log', '--start', 'adversarial-review').out.trim().split('\n')[0]!, '--findings', file, JSON.stringify({
      skill: 'adversarial-review', via: 'ship', pass: 1, source: 'in-host', phase: 'adversarial', gate: 'informational', completed: true, converged: true,
    }));
    const old = digest();
    fs.writeFileSync(file, `${JSON.stringify(finding)}\n`);
    for (const f of fs.readdirSync(b.root, { recursive: true, encoding: 'utf8' }).map(p => path.join(b.root, p))) if (f.endsWith('-reviews.jsonl')) fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replaceAll(old, digest()));
  }
  /** What the branch still waits on at this commit from its second opinions. */
  function waiting(b: Branch) {
    const s = readBranchRoundSummary(b.work, b.env, { base: 'main' })!;
    const at = [s.review_log, s.revision, () => s.revision, { stateRoot: b.state, cwd: b.work, base: 'main' }, b.env] as const;
    return { open: readVoiceOpenBlockersAt(...at), unlocated: hasUnlocatedVoiceBlockerAt(...at), branch: s.unresolved_blockers };
  }
  const closedFile = (b: Branch, id: string, severity = 'HIGH') => { const f = path.join(b.root, 'closed.jsonl'); fs.writeFileSync(f, `${JSON.stringify({ fingerprint: id, severity, disposition: 'fixed', status: 'verified_closed', evidence: { reproducer_ref: 'src/app.ts:3' } })}\n`); return f; };
  const again = JSON.stringify({ skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', completed: true, converged: true });

  test('a second opinion logged from a file before the rule clears with one answer by id or a fresh review', () => {
    const plain = { path: 'src/app.ts', line: 3, category: 'performance' }, id = 'p1/red-team#1', docs = { fingerprint: 'docs/a.md:1:docs', severity: 'INFORMATIONAL', category: 'docs', action: 'noted', blocking: false };
    const open = { open: [id], unlocated: false, branch: [id] };
    for (const how of ['closed', 'named', 'fresh']) {
      const b = branch(), pass = recordPass(b, specialist('performance'));
      expect(pass.id).toBe(id);
      expect(log(b, start(b), docs).status).toBe(0);
      secondOpinion(b, 'voice', noted(pass.id, plain), noted(pass.id, { ...plain, category: undefined }));
      expect(waiting(b), how).toEqual(open);
      if (how === 'closed') b.ok('gstack-review-log', '--finish', start(b), '--findings', closedFile(b, pass.id), again);
      if (how === 'named') expect(log(b, start(b), noted(pass.id, plain), 2).status).toBe(0);
      if (how === 'fresh') { secondOpinion(b, 'again', docs, docs); expect(log(b, start(b), docs, 2).status).toBe(0); }
      expect(waiting(b), how).toEqual({ open: [], unlocated: false, branch: [] });
    }
  }, 240_000);

  test('an answer from a later run does not close an earlier run\'s second-opinion finding with the same id', () => {
    const b = branch(), pass = recordPass(b, specialist('privacy')), held = { ledger_id: pass.id, path: 'src/app.ts', line: 3, severity: 'HIGH', category: 'privacy', action: 'open', blocking: true };
    secondOpinion(b, 'voice', held, held);
    recordPass(b, specialist('privacy'), {}, 'merged.jsonl', 'later');
    b.ok('gstack-review-log', '--finish', start(b), '--findings', closedFile(b, pass.id), again);
    expect(waiting(b).open).toEqual([pass.id]);
  }, 120_000);

  const closings: Finding[] = [{ action: undefined }, { action: 'open' }, { action: 'accepted' }, { action: undefined, disposition: 'accepted' }, { action: undefined, disposition: 'rejected', category: 'performance' }];
  test('no entry but a fix a reviewer confirmed lets a protected HIGH leave the open list', () => {
    const b = branch(), pass = recordPass(b, specialist('privacy')), token = start(b);
    for (const f of closings) {
      const r = log(b, token, noted(pass.id, f));
      expect([r.status, r.err.includes('REVIEW_NOTE_CATEGORY')], `${JSON.stringify(f)} ${r.err}`).toEqual([1, true]);
    }
    expect(log(b, token, noted(pass.id, { action: 'fixed' })).status).toBe(0);
    expect(summary(b)).toMatch(/ fixed=1 .*\bopen=1/);
    fix(b);
    saveReaderAnswers(b, ['src/app.ts:3:privacy']);
    expect(summary(b)).toMatch(/ fixed=1 /);
    expect(summary(b)).not.toMatch(/\b(?:open|unrecorded)=/);
  }, 120_000);

  test('an owner ruling clears a protected HIGH logged as a note, and nothing before it does', () => {
    const b = branch(), pass = recordPass(b, specialist('privacy'), {}, 'merged.jsonl', 'run', true), body = path.join(b.root, 'body.md'), loop = path.join(b.root, 'loop.json');
    const f = noted(pass.id, { category: 'privacy', fingerprint: 'src/app.ts:3:privacy' }), head = gitArgvIn(b.work, ['rev-parse', 'HEAD'], 30_000, b.env).stdout.toString().trim();
    expect(log(b, start(b), f).status).toBe(0);
    const receipt = (notes = '') => {
      fs.writeFileSync(body, `## Summary\n\nChange.\n\n## Review notes\n\n${notes}\n`);
      summary(b, '--out', loop);
      return b.bin('gstack-ship-receipt', 'write', '--base', 'main', '--session-kind', 'unattended', '--review-loop', `@${loop}`, '--body', body);
    };
    expect(receipt().status).toBe(3);
    b.ok('gstack-approvals', 'rule', '--finding', 'src/app.ts:3:privacy', '--head', head, '--reason', 'the field is public already', '--words', 'ship it as a note', '--by', 'Pat Reviewer');
    const ruled = receipt(b.ok('gstack-approvals', 'rulings').out.split('\n').filter(l => l.includes('Ruled note:')).join('\n'));
    expect(ruled.status, ruled.err).toBe(0);
  }, 120_000);

  test('a deferral outside the change closes a protected HIGH only when the review put it in that file', () => {
    const b = branch(), pass = recordPass(b, specialist('privacy'));
    const outside = noted(pass.id, { action: 'deferred', locus: 'outside', scope: 'defer', path: 'src/other.ts', line: 1, category: 'privacy' });
    expect(log(b, start(b), outside).status).toBe(0);
    expect(summary(b)).toMatch(/blocking_found=1 deferred=0 .*\bopen=1/);
    const d = branch(), elsewhere = recordPass(d, specialist('privacy').replace('src/app.ts', 'src/third.ts'));
    expect(log(d, start(d), { ...outside, ledger_id: elsewhere.id }).status).toBe(0);
    expect(summary(d)).toMatch(/blocking_found=1 deferred=0 .*\bopen=1/);
    const c = branch(), there = recordPass(c, specialist('privacy').replace('src/app.ts', 'src/other.ts'));
    expect(log(c, start(c), { ...outside, ledger_id: there.id }).status).toBe(0);
    expect(summary(c)).toMatch(/ deferred=1 /);
    expect(summary(c)).not.toMatch(/\b(?:open|unrecorded)=/);
  }, 120_000);

  test('a HIGH nobody named keeps its severity when it is logged under a protected category', () => {
    const b = branch(), pass = recordPass(b, `1. src/app.ts:3: ${PROSE}`), token = start(b);
    const r = log(b, token, noted(pass.id, { category: 'privacy', severity: 'INFORMATIONAL' }));
    expect([r.status, r.err.includes('log HIGH')], r.err).toEqual([1, true]);
  }, 120_000);

  test('the category survives a line the reviewer wrote after its record', () => {
    const b = branch(), pass = recordPass(b, `${specialist('privacy')}\n- Fix: omit the field`, { category: 'performance' });
    const r = log(b, start(b), noted(pass.id, { category: 'performance' }));
    expect([r.status, r.err.includes('privacy at HIGH')], r.err).toEqual([1, true]);
  }, 120_000);

  test('a pass ledger that is damaged or missing refuses the note', () => {
    const b = branch(), pass = recordPass(b, specialist('performance')), token = start(b);
    for (const spoil of [() => fs.appendFileSync(pass.ledger, '{\n'), () => fs.rmSync(pass.ledger)]) {
      spoil();
      const r = log(b, token, noted(pass.id, { category: 'performance' }));
      expect([r.status, r.err.includes("can't be read")], r.err).toEqual([1, true]);
    }
  }, 120_000);

  test('a protected finding stays unrecorded until a row carries its id, however close another row is', () => {
    const b = branch(), pass = recordPass(b, specialist('data-loss')), near = { path: 'src/app.ts', line: 3, severity: 'HIGH' };
    const others: Finding[] = [
      { ...near, category: 'auth', action: 'fixed' }, { ...near, action: 'fixed' }, { ...near, category: 'data-loss', action: 'fixed' },
      { ...near, category: 'performance', action: 'fixed' }, { ...near, severity: 'INFORMATIONAL', category: 'correctness', action: 'noted', blocking: false },
    ];
    const idOf = (f: Finding, i: number) => `src/app.ts:3:${f.category ?? 'unnamed'}-${i}`;
    for (const [i, f] of others.entries()) {
      expect(log(b, start(b), { ...f, fingerprint: idOf(f, i) }, i + 1).status).toBe(0);
      expect(summary(b), JSON.stringify(f)).toMatch(/\bunrecorded=1/);
    }
    expect(log(b, start(b), { ledger_id: pass.id, severity: 'HIGH', category: 'data-loss', action: 'fixed' }, others.length + 1).status).toBe(0);
    fix(b);
    saveReaderAnswers(b, [pass.id, ...others.map(idOf)]);
    expect(summary(b)).not.toMatch(/\b(?:open|unrecorded)=/);
  }, 120_000);

  test('an entry that gives the finding\'s id as its fingerprint is held to the review like any other', () => {
    const b = branch(), pass = recordPass(b, `1. src/app.ts:3: ${PROSE}`), token = start(b);
    for (const f of [{ category: 'performance' }, { category: 'privacy', severity: 'INFORMATIONAL' }]) {
      const r = log(b, token, noted(pass.id, { ledger_id: undefined, fingerprint: pass.id, ...f }));
      expect([r.status, r.err.includes('REVIEW_NOTE_CATEGORY')], r.err).toEqual([1, true]);
    }
  }, 120_000);

  test('a late deferral or fix without an id does not borrow a protected finding on its line', () => {
    const b = branch(), pass = recordPass(b, specialist('privacy')), here = { path: 'src/app.ts', line: 3, raised_by: 'core' };
    expect(log(b, start(b), noted(pass.id, { category: 'privacy', ...here })).status).toBe(0);
    b.ok('gstack-review-log', JSON.stringify({ skill: 'review-late-defer', via: 'ship', status: 'clean', timestamp: new Date().toISOString(), findings: [{ ...here, severity: 'HIGH', category: 'auth', action: 'fixed' }] }));
    saveReaderAnswers(b, ['src/app.ts:3:auth']);
    expect(summary(b)).toMatch(/\bopen=1/);
  }, 120_000);

  test('a serious finding nobody named waits for its category, whatever a row without its id says', () => {
    const b = branch(), pass = recordPass(b, `1. src/app.ts:3: The total is slow. Severity: High`);
    const other = { fingerprint: 'src/app.ts:3:performance', path: 'src/app.ts', line: 3, severity: 'HIGH', category: 'performance', action: 'noted', blocking: false };
    expect(log(b, start(b), other).status).toBe(0);
    expect(summary(b)).toMatch(/\bunrecorded=1/);
    pass.judge({ category: 'performance' });
    expect(summary(b)).toMatch(/blocking_found=0 .*noted=1 /);
    expect(summary(b)).not.toMatch(/\b(?:open|unrecorded)=/);
  }, 120_000);

  test('naming a finding in a copy of the judged file keeps the entry already logged from it', () => {
    const b = branch(), pass = recordPass(b, `1. src/app.ts:3: The total is slow. Severity: High`);
    pass.judge({ fingerprint: pass.id, action: 'open', blocking: true });
    const row = JSON.stringify({ skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true });
    b.ok('gstack-review-log', '--finish', start(b), '--findings', pass.judged, row);
    const token = start(b), refused = log(b, token, noted(pass.id, { category: 'performance' }), 2);
    expect([refused.status, refused.err.includes('copy judged.jsonl')], refused.err).toEqual([1, true]);
    pass.judge({ category: 'performance' }, path.join(path.dirname(pass.judged), 'judged-named.jsonl'));
    expect(log(b, token, noted(pass.id, { category: 'performance' }), 2).status).toBe(0);
    fix(b);
    saveReaderAnswers(b, [pass.id]);
    expect(summary(b)).not.toMatch(/\b(?:open|unrecorded)=/);
    const said = JSON.parse(summary(b, '--json'));
    expect([said.blocked, said.findings_unread]).toEqual([undefined, undefined]);
  }, 120_000);

  test('a protected category named only in the reviewer\'s fingerprint survives judgment', () => {
    const reply = JSON.stringify({ severity: 'HIGH', confidence: 9, path: 'src/app.ts', line: 3, summary: 'the projection discloses a private field', fingerprint: 'src/app.ts:3:privacy:outside-voice' });
    const b = branch(), pass = recordPass(b, reply, { category: 'performance' });
    const r = log(b, start(b), noted(pass.id, { category: 'performance' }));
    expect([r.status, r.err.includes('privacy at HIGH')], r.err).toEqual([1, true]);
  }, 120_000);

  test('a deferral closes no protected finding whose file was never recorded', () => {
    const b = branch(), pass = recordPass(b, `1. Compare src/other.ts:1 for context. src/app.ts:3: ${PROSE}`, { category: 'privacy' });
    expect(log(b, start(b), noted(pass.id, { action: 'deferred', locus: 'outside', scope: 'defer', path: 'src/other.ts', line: 1, category: 'privacy' })).status).toBe(0);
    expect(summary(b)).toMatch(/blocking_found=1 deferred=0 .*\bopen=1/);
  }, 120_000);

  test('a CRITICAL finding that blocks as reviewed is not logged as a note under another category', () => {
    const b = branch(), pass = recordPass(b, specialist('gate'), { severity: 'CRITICAL', reason: 'the check can be skipped' });
    const r = log(b, start(b), noted(pass.id, { severity: 'CRITICAL', category: 'correctness' }));
    expect([r.status, r.err.includes('gate at CRITICAL')], r.err).toEqual([1, true]);
    expect(log(b, start(b), { fingerprint: 'src/app.ts:3:correctness', path: 'src/app.ts', line: 3, severity: 'CRITICAL', category: 'correctness', action: 'noted', blocking: false }).status).toBe(0);
    expect(summary(b)).toMatch(/\bunrecorded=1/);
  }, 120_000);

  test('an ordinary note logged from a file before the rule counts once a later entry names its category', () => {
    const b = branch(), pass = recordPass(b, `1. src/app.ts:3: The total is slow. Severity: High`, { category: 'performance' }), file = path.join(b.root, 'findings.jsonl');
    const row = JSON.stringify({ skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true });
    const write = (f: Finding) => fs.writeFileSync(file, `${JSON.stringify(f)}\n`);
    const digest = () => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    write(noted(pass.id, { category: 'performance' }));
    b.ok('gstack-review-log', '--finish', start(b), '--findings', file, row);
    const before = digest(), old = noted(pass.id, {});
    write(old);
    let rewritten = 0;
    for (const f of fs.readdirSync(b.root, { recursive: true, encoding: 'utf8' }).map(p => path.join(b.root, p))) {
      if (!f.endsWith('.jsonl') || !fs.readFileSync(f, 'utf8').includes(before)) continue;
      fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replaceAll(before, digest()));
      rewritten++;
    }
    expect(rewritten).toBeGreaterThan(0);
    expect(summary(b)).toMatch(/\bopen=1/);
    const later = path.join(b.root, 'later.jsonl');
    fs.writeFileSync(later, `${JSON.stringify(noted(pass.id, { category: 'performance' }))}\n`);
    b.ok('gstack-review-log', '--finish', start(b), '--findings', later, row.replace('"pass":1', '"pass":2'));
    expect(summary(b)).toMatch(/blocking_found=0 .*noted=1 /);
    expect(summary(b)).not.toMatch(/\b(?:open|unrecorded)=/);
    const said = JSON.parse(summary(b, '--json'));
    expect([said.blocked, said.findings_unread]).toEqual([undefined, undefined]);
  }, 120_000);

  test('a HIGH nobody named is logged as a note once the judge says what it is about', () => {
    const b = branch(), pass = recordPass(b, `1. src/app.ts:3: The total is slow. Severity: High`), token = start(b);
    expect(pass.said).toContain(`CATEGORY_MISSING: ${pass.id.slice(3)}`);
    const r = log(b, token, noted(pass.id, { category: 'performance' }));
    expect([r.status, r.err.includes('REVIEW_NOTE_CATEGORY')], r.err).toEqual([1, true]);
    expect(pass.judge({ category: 'performance' })).not.toContain('CATEGORY_MISSING');
    expect(log(b, token, noted(pass.id, {})).status).toBe(1);
    expect(log(b, token, noted(pass.id, { category: 'performance' })).status).toBe(0);
    expect(summary(b)).toContain('blocking_found=0 deferred=0 noted=1');
  }, 120_000);

  test('a caption fix earns no ship receipt until the permanent draft loss on the same line is answered by its id', () => {
    const at = { confidence: 9, path: 'src/app.ts', line: 3 };
    for (const severity of ['CRITICAL', 'HIGH']) {
      const b = branch(), drafts = { ...at, severity, summary: 'saving the form permanently deletes all saved drafts' };
      const pass = recordPass(b, [drafts, { ...at, severity: 'HIGH', category: 'copy', summary: 'the caption has a spelling error' }].map(f => JSON.stringify(f)).join('\n'), { severity }, 'merged.jsonl', 'run', true);
      const receipt = () => {
        const file = path.join(b.root, 'body.md'), loop = path.join(b.root, 'loop.json');
        fs.writeFileSync(file, '## Summary\n\nChange.\n');
        summary(b, '--out', loop);
        const r = b.bin('gstack-ship-receipt', 'write', '--base', 'main', '--session-kind', 'unattended', '--review-loop', `@${loop}`, '--body', file);
        return [r.status, fs.readFileSync(file, 'utf8').includes('```gstack-ship-receipt'), r.status ? /REVIEW_UNRECORDED_BLOCKERS: unrecorded=1/.test(r.err) || r.err : true];
      };
      expect(log(b, start(b), { ...at, fingerprint: 'src/app.ts:3:copy', category: 'copy', severity: 'HIGH', action: 'fixed', blocking: true }).status, severity).toBe(0);
      fix(b);
      recordPass(b, JSON.stringify({ ...at, severity: 'LOW', category: 'copy', summary: 'the caption is long' }), { severity: 'LOW' }, 'merged.jsonl', 'run', true, 'p2');
      b.ok('gstack-review-log', '--finish', start(b), again);
      saveReaderAnswers(b, ['src/app.ts:3:copy']);
      expect(receipt(), severity).toEqual([3, false, true]);
      saveReaderAnswers(b, [pass.id]);
      const answer = JSON.stringify({ skill: 'adversarial-review', via: 'ship', status: 'clean', completed: true, converged: true });
      b.ok('gstack-review-log', '--finish', b.ok('gstack-review-log', '--start', 'adversarial-review').out.trim().split('\n')[0]!, '--findings', closedFile(b, pass.id, severity), answer);
      expect(receipt(), severity).toEqual([0, true, true]);
    }
  }, 240_000);

  test.each(['data-migration', 'performance'])('an ordinary %s HIGH its reviewer named still ships as a note', category => {
    const b = branch(), pass = recordPass(b, specialist(category));
    expect(log(b, start(b), noted(pass.id, { category })).status).toBe(0);
    expect(summary(b)).toContain('blocking_found=0 deferred=0 noted=1');
  }, 120_000);
});
