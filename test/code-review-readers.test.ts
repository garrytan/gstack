import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildRow } from '../lib/approval-record';
import { isRetiredReader } from '../lib/code-reviewers';
import { findingClosureAt } from '../lib/review-finding-closure';
import { ruledNoteRow } from '../lib/ruled-notes';
import { verifyUnfetchedReceiptDepth } from '../lib/merge-queue/provider-helpers';
import { evaluateReviewStages } from '../lib/review-stages';
import { CHECK_IDS } from '../lib/pregate';
import { promptHash } from '../lib/review-brief-check';
import { planReview, scanNumbers, type PlanInput } from '../lib/review-depth';
import { DEFAULT_POLICY, MERGE_KEY_VERSION } from '../lib/ship-policy';
import { releaseReviewProblem } from '../lib/recorded-review';
import { sliceSelection, TEST_SPECS } from '../lib/review-slices';
import { ready, type QueueContext } from '../lib/ship-queue';
import { landDirect, verifyPin } from '../lib/ship-queue-land-direct';
import { bin as dispatchBin, host, repo as passRepo, runPass, treeLine } from './helpers/review-pass-harness';
import { cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const lines = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(s => JSON.parse(s)) : [];
const RETIRED = ['specialist', 'specialist-batched', 'adversarial-native', 'targeted', 'fix-check'];
const NAME = 'two-readers';
const LOGGED = { skill: 'review', via: 'ship', review_scope: 'frozen', completed: true };
const READ = 'read worker.ts:1, every row is kept', UNTESTABLE = `untestable: this fixture has no test runner | ${READ}`;
type Said = { id?: string; line: number; text: string };

function fixture(files: Record<string, string>, policy: Record<string, unknown> = {}) {
  const repo = makeFixtureRepo({ policy: {
    ...DEFAULT_POLICY, merge: 'direct', release_tool: null, release_outputs: [], min_gstack_version: MERGE_KEY_VERSION,
    changelog_fragments: { dir: 'changelog.d', required_checks: ['unit-tests'] }, ...policy,
  } });
  repos.push(repo);
  repo.reviewed = false;
  Object.assign(repo.env, { GSTACK_MODEL_FAMILY: 'google', GSTACK_SESSION_KIND: 'spawned' });
  const { git, work, root } = repo;
  fs.mkdirSync(repo.home, { recursive: true });
  fs.writeFileSync(path.join(repo.home, '.redact-prepush-prompted'), '');
  const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true }); fs.writeFileSync(path.join(work, file), text); };
  put('changelog.d/README.md', '# changelog\n');
  put('worker.ts', 'export const size = -1;\n');
  git('add', '.'); git('commit', '-qm', 'base files'); git('push', '-q', 'origin', 'main'); git('checkout', '-qb', NAME);
  put(`changelog.d/${NAME}.md`, 'Check the buffer size.\n');
  for (const [file, text] of Object.entries(files)) put(file, text);
  git('add', '.'); git('commit', '-qm', 'change');
  git('push', '-qu', 'origin', NAME);
  const call = (tool: string, ...args: string[]) => runBin(repo, `gstack-${tool}`, args);
  const ok = (tool: string, ...args: string[]) => { const r = call(tool, ...args); expect(r.status, `${tool} ${args.join(' ')}: ${r.err} ${r.out}`).toBe(0); return r.out.trim(); };
  const since = new Date().toISOString(), run = path.join(root, 'run');
  fs.mkdirSync(run);
  const plan = (...args: string[]) => JSON.parse(ok('review-plan', '--base', 'main', '--gate-tagged', '0', ...args, '--json'));
  const roles = (p: { dispatches: Array<{ role: string }> }) => p.dispatches.map(d => d.role).sort();
  const commit = (file: string, text: string) => { put(file, text); git('add', '.'); git('commit', '-qm', 'fix'); git('push', '-q', 'origin', NAME); };

  const older = (from: string) => (tool: string, ...args: string[]) => {
    const r = spawnSync(path.join(from, 'bin', `gstack-${tool}`), args, { cwd: work, env: { ...process.env, ...repo.env } as Record<string, string>, encoding: 'utf8', timeout: 120_000 });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    return r.stdout;
  };
  const lineOf = (m: { raw?: string }) => Number(/worker\.ts:(\d+)/.exec(m.raw ?? '')?.[1] ?? 1);
  /** One pass through the public commands: every planned reader answers, `says` holds what a reader reports, and `closes` the earlier findings it answers. */
  let outsideRan = false;
  const review = (n: number, o: { says?: Record<string, Said[]>; closes?: Record<string, string>; proof?: string; retyped?: boolean; skip?: string[]; answer?: string[]; unlogged?: boolean; plan?: string[]; also?: (manifest: string, ledger: string, tree: string) => void; from?: string } = {}) => {
    const dir = path.join(run, `p${n}`), manifest = path.join(dir, 'pass-manifest.json'), ledger = path.join(dir, 'review-ledger.jsonl');
    const merged = path.join(dir, 'merged.jsonl'), judged = path.join(dir, 'judged.jsonl'), tree = `${git('rev-parse', 'HEAD^{tree}')} ${work}`;
    (o.from ? older(o.from) : ok)('review-dispatch', 'pass', '--base', 'main', '--out', dir, '--pass', `p${n}`, '--', '--gate-tagged', '0', ...(n > 1 ? ['--pass', String(n - 1), '--last', 'full', ...(outsideRan ? ['--adversarial-ran'] : [])] : []), ...(o.plan ?? []));
    const planned = json(manifest).readers.map((r: { role: string }) => r.role).sort();
    o.also?.(manifest, ledger, tree);
    let logged = false;
    const log = (skill: string, findings: unknown[]) => {
      const open = findings.filter(f => (f as { action: string }).action === 'open').length;
      ok('review-log', '--finish', ok('review-log', '--start', skill).split('\n')[0]!, JSON.stringify({ ...LOGGED, skill, pass: n, converged: !open, critical: open, issues_found: open, status: open ? 'issues_found' : 'clean', ...(skill === 'adversarial-review' ? { source: 'codex', outside_provider: 'codex', outside_status: 'completed' } : {}), findings }));
    };
    const settle = (skill: string) => {
      const found = lines(merged);
      if (!fs.existsSync(merged)) fs.writeFileSync(merged, '');
      fs.writeFileSync(judged, found.map(m => JSON.stringify({ id: m.id, severity: 'CRITICAL', reason: 'loses rows' }) + '\n').join(''));
      ok('review-dispatch', 'judge', '--ledger', ledger, '--merged', merged, '--judged', judged);
      log(skill, found.map(m => ({ id: m.id, ledger_id: `p${n}/${m.id}`, severity: 'CRITICAL', action: 'open', blocking: true, summary: 'loses rows', path: 'worker.ts', line: lineOf(m), category: 'data', fingerprint: `worker.ts:${lineOf(m)}:data` })).concat(Object.values(o.retyped ? o.closes ?? {} : {}).map(id => ({
        fingerprint: id, severity: 'CRITICAL', blocking: true, summary: 'loses rows', path: 'worker.ts', line: 1, category: 'data', status: 'verified_closed', disposition: 'fixed',
        evidence: { revision_sha: git('rev-parse', 'HEAD'), reproducer_type: 'trace_or_diff_proof', reproducer_ref: 'worker.ts:1', verification_receipt: 'red team: worker.ts:1 keeps every row' },
      }) as never)));
    };
    for (const stage of [...(o.answer ? ['specialists'] : []), 'red-team', 'voices']) {
      const readers = json(manifest).readers.filter((r: { stage: string; role: string }) => r.stage === stage && !o.skip?.includes(r.role) && (!RETIRED.includes(r.role) || o.answer?.includes(r.role)));
      if (stage === 'voices' && o.unlogged) break;
      if (stage === 'voices' && !logged) { settle('review'); logged = true; if (lines(merged).length) break; }
      if (!readers.length) continue;
      if (stage !== 'specialists') ok('review-dispatch', 'stage', '--manifest', manifest, '--stage', stage);
      for (const { reader } of readers) {
        const r = json(manifest).readers.find((x: { reader: string }) => x.reader === reader);
        const mark = (state: string, ...a: string[]) => ok('review-dispatch', 'mark', '--manifest', manifest, '--reader', reader, '--state', state, ...a);
        mark('intent'); mark('created', '--path', String(readers.indexOf(r) + (stage === 'voices' ? 5 : 1)));
        ok('review-dispatch', 'sent', '--ledger', ledger, '--role', r.role, '--sent', r.file);
        const says = o.says?.[r.role] ?? [], output = path.join(dir, `${r.role}.md`);
        fs.writeFileSync(output, `REVIEWED_TREE: ${tree}\nREVIEW_VERDICT: blocking=${says.length}\n${o.closes?.[r.role] ? `EARLIER_CLOSED: ${o.closes[r.role]} | ${o.proof ?? UNTESTABLE}\n` : ''}\n${says.map((s, i) => `[CRITICAL] [F-${i + 1}] worker.ts:${s.line} — ${s.text}\nBlocks: yes\n`).join('\n') || 'NO FINDINGS'}\nRecommendation: ship because the checks pass\n`);
        ok('review-dispatch', 'collect', '--ledger', ledger, '--role', r.role, '--output', output, '--merged', merged, '--manifest', manifest,
          ...(r.role === 'outside-voice' ? ['--outside-model', 'openai/gpt-6.3-astra', '--outside-provider', 'openai', '--native-model', 'google/gemini-4-neon'] : []));
        mark('collected');
      }
      if (stage === 'voices') {
        settle('adversarial-review'); outsideRan = true;
        ok('review-dispatch', 'verify', '--ledger', ledger, '--outside-voice-out', path.join(run, 'voice.json'));
      }
    }
    return { planned, dir, manifest, ledger, brief: (role: string) => fs.readFileSync(json(manifest).readers.find((r: { role: string }) => r.role === role).file, 'utf8') };
  };

  const ship = () => {
    const head = git('rev-parse', 'HEAD'), tree = git('rev-parse', 'HEAD^{tree}'), body = path.join(run, 'body.md'), ci = path.join(run, 'ci.json'), pregate = path.join(run, 'pregate.json'), loop = path.join(run, 'loop.json');
    const checks = [{ name: 'unit-tests', conclusion: 'SUCCESS', status: 'COMPLETED' }];
    const ruled = call('approvals', 'rulings').out.split('\n').filter(l => l.startsWith('Ruled note:'));
    fs.writeFileSync(body, `Check size.\n\n<!-- gstack:agent-notes -->\n${ruled.map(l => `${l}\n`).join('')}`);
    fs.writeFileSync(ci, JSON.stringify({ head, checks }));
    fs.writeFileSync(pregate, JSON.stringify({ schema_version: 1, head, tree, base: 'main', generated_at: new Date().toISOString(), verdict: 'pass', checks: CHECK_IDS.map(id => ({ id, status: 'pass' })), requires_remote: [] }));
    const summary = call('review-scope', 'summary', '--run', run, '--base', 'main', '--since', since, '--json', '--out', loop);
    if (summary.status !== 0) return { step: 'summary', err: summary.err + summary.out };
    const last = fs.readdirSync(run).filter(d => fs.existsSync(path.join(run, d, 'review-ledger.jsonl'))).sort().at(-1)!;
    const w = call('ship-receipt', 'write', '--pr', '42', '--head', head, '--base', 'main', '--ci', `@${ci}`, '--pregate', pregate, '--review-loop', `@${loop}`, '--outside-voice', `@${path.join(run, 'voice.json')}`, '--ledger', path.join(run, last, 'review-ledger.jsonl'), '--run', 'run', '--body', body);
    if (w.status !== 0) return { step: 'write', err: w.err + w.out };
    const v = call('ship-receipt', 'verify', '--body', body, '--root', work, '--json');
    if (v.status !== 0) return { step: 'verify', err: v.err + v.out };
    const ctx: QueueContext = { repoRoot: work, base: 'main', gh: ([cmd, sub = '']) => {
      const yes = (x: unknown) => ({ ok: true, out: JSON.stringify(x) });
      if (cmd === 'pr' && sub === 'view') return yes({ state: 'OPEN', headRefOid: head, body: fs.readFileSync(body, 'utf8'), mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', title: 'Check size', url: 'https://github.com/example/app/pull/42', headRefName: NAME, isCrossRepository: false, baseRefName: 'main' });
      if (cmd === 'pr' && sub === 'checks') return yes([{ name: 'unit-tests', state: 'SUCCESS', bucket: 'pass', workflow: 'ci' }]);
      if (cmd === 'api' && sub.includes('check-runs')) return yes({ total_count: 1, check_runs: [{ ...checks[0], id: 1, status: 'completed', conclusion: 'success', completed_at: new Date().toISOString(), app: { id: 1 } }] });
      if (cmd === 'api' && sub.includes('actions/runs')) return yes({ total_count: 0, workflow_runs: [] });
      if (cmd === 'api' && /\/status(\?|$)/.test(sub)) return yes({ total_count: 0, statuses: [] });
      return yes([]);
    } };
    const keep = { home: process.env.GSTACK_HOME, root: process.env.GSTACK_STATE_ROOT };
    process.env.GSTACK_HOME = process.env.GSTACK_STATE_ROOT = repo.home;
    try {
      const release = releaseReviewProblem(work, ['--base', 'main', '--review-run', run, '--review-since', since], true);
      if (release) return { step: 'release', err: release };
      const pin = { pr: '42', pin: head, dryRun: true, acceptGateDispositions: [] };
      for (const [step, result] of [['ready', ready(ctx, { pr: '42', pregate })], ['pin', verifyPin(ctx, pin)], ['land', landDirect(ctx, pin)]] as const) if (!result.ok) return { step, err: JSON.stringify(result) };
    } finally {
      for (const [k, v] of [['GSTACK_HOME', keep.home], ['GSTACK_STATE_ROOT', keep.root]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    return { step: 'landed', err: '' };
  };
  return { repo, git, put, commit, call, ok, plan, roles, review, ship, run, work };
}

/** Turns a pass just planned into one an older gstack planned: three removed readers beside the two kept ones, two of them already rendered. */
const olderSet = (manifest: string, ledger: string, tree: string) => {
  const m = json(manifest), dir = path.dirname(manifest), kept = m.readers.find((r: { role: string }) => r.role === 'red-team');
  for (const [role, stage, state] of [['specialist-batched', 'specialists', 'rendered'], ['targeted', 'specialists', 'rendered'], ['adversarial-native', 'voices', 'planned']] as const) {
    const reader = { ...kept, reader: role, role, stage, state, title: `ship p1 ${role}` };
    if (state === 'rendered') {
      const text = `Read the change as ${role}.\n`, file = path.join(dir, 'briefs', `${role}.prompt.md`), sha256 = promptHash(text);
      fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text);
      Object.assign(reader, { file, sha256, bytes: text.length, chunks: 1, tree });
      fs.appendFileSync(ledger, JSON.stringify({ event: 'rendered', reader: role, role, name: null, file, sha256, bytes: text.length, pass: 'p1', stage, workdir: tree.split(' ')[1], tree, verdict: 1, at: new Date().toISOString() }) + '\n');
    }
    m.readers.push(reader);
  }
  fs.writeFileSync(manifest, JSON.stringify(m));
};
const big = (n: number) => Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
const BOTH = ['outside-voice', 'red-team'];

describe.skipIf(process.platform === 'win32')('code review runs only the red team and the outside voice', () => {
  const changes: Array<[string, Record<string, string>]> = [
    ['one line', { 'worker.ts': 'export const size = 1;\n' }],
    ['six hundred lines', { 'worker.ts': big(600) }],
    ['tests only', { 'test/worker.test.ts': big(40) }],
    ['auth, billing and a migration', { 'src/auth/session.ts': big(30), 'src/billing/charge.ts': big(30), 'db/migrate/20260101_drop.sql': 'DROP TABLE users;\n' }],
    ['an API route and a page', { 'src/api/routes.ts': big(150), 'src/components/Page.tsx': big(150), 'styles/app.css': 'body { color: red; }\n' }],
    ['a document that changes a security command', { 'docs/mcp.md': '# Connect\n\n```bash\n$ claude mcp get gbrain\n```\n' }],
    ['a skill and its prompt', { 'review/SKILL.md.tmpl': big(20), 'bin/gstack-thing': big(20) }],
  ];
  for (const [name, files] of changes) for (const panel of ['off', 'risk', 'all']) test(`${name}, review.panel ${panel}`, () => {
    const f = fixture(files, { review: { panel } });
    expect(f.roles(f.plan())).toEqual(BOTH);
    expect(f.roles(f.plan('--depth-floor', 'full', '--declare', 'auth'))).toEqual(BOTH);
    const text = f.ok('review-plan', '--base', 'main', '--gate-tagged', '1');
    expect(text.split('\n').filter(l => /^DISPATCH: /.test(l)).map(l => l.split(' ')[1]!.replace(/[^a-z-]/g, '')).sort()).toEqual(BOTH);
  }, 60_000);

  test('the outside voice reads again when published numbers change after it read them', () => {
    const numbers = (v: number) => scanNumbers({ 'docs/guide.md': [`Recall is ${v}% on the 100-question set.`] });
    const input = (reviewed: number) => ({ paths: ['worker.ts', 'docs/guide.md'], scope: {}, gateTagged: 0, diffLines: 20, consumed: [], numbers: numbers(95), reviewedNumbers: numbers(reviewed).fingerprint, adversarialRan: true,
      history: { fullPasses: 1, last: 'full', fixedBelow: true, rangeRuntimeLines: 0 } }) as unknown as PlanInput;
    const changed = planReview(input(82)), same = planReview(input(95));
    expect([changed.next.step, changed.dispatches.map(d => d.role)]).toEqual(['voices', ['outside-voice']]);
    expect([same.next.step, same.dispatches]).toEqual(['done', []]);
  });

  test('published numbers nothing shows the outside voice read are read again', () => {
    const docs = scanNumbers({ 'docs/guide.md': ['Recall is 50% on the 100-question set.'] });
    for (const paths of [['docs/guide.md'], ['worker.ts', 'docs/guide.md']]) {
      const p = planReview({ paths, diffLines: 20, scope: {}, gateTagged: 0, consumed: [], numbers: docs, adversarialRan: true, history: { fullPasses: 1, last: 'full', fixedBlocking: true, rangeRuntimeLines: 0 } } as unknown as PlanInput);
      expect([p.numbers.publishes, p.dispatches.map(d => String(d.role)).sort()]).toEqual([true, BOTH]);
    }
  });

  test('--adversarial-ran cannot stand in for an outside voice the review log does not show, and it reads the whole change', () => {
    const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
    f.review(1, { says: { 'red-team': [{ line: 1, text: 'Loses every row' }] } });
    const first = f.git('rev-parse', 'HEAD');
    f.commit('src/billing/price.ts', big(30));
    const flags = ['--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', first, '--adversarial-ran'];
    const next = f.plan(...flags);
    expect(f.roles(next)).toEqual(BOTH);
    expect(next.scope_decision.outside_voice_base).toBe(f.git('merge-base', 'main', 'HEAD'));
    const h = fixture({ 'worker.ts': 'export const size = 1;\n' });
    h.ok('review-log', '--finish', h.ok('review-log', '--start', 'review').split('\n')[0]!, JSON.stringify({ ...LOGGED, skill: 'review', pass: 1, completed: false, converged: false, critical: 0, issues_found: 0, status: 'unavailable', findings: [] }));
    const unfinished = h.git('rev-parse', 'HEAD');
    h.commit('worker.ts', 'export const size = 2;\n');
    const again = h.call('review-plan', '--base', 'main', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', unfinished, '--adversarial-ran', '--json');
    if (again.status === 0) expect(h.roles(JSON.parse(again.out))).toEqual(BOTH); else expect(again.err).toContain('--pass');
    const g = fixture({ 'worker.ts': 'export const size = 1;\n' });
    g.review(1, { says: { 'outside-voice': [{ line: 1, text: 'Loses every row' }] } });
    const read = g.git('rev-parse', 'HEAD');
    g.commit('worker.ts', 'export const size = 2;\n');
    expect(g.roles(g.plan('--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', read, '--adversarial-ran'))).toEqual(['red-team']);
  }, 180_000);

  test('code never goes to another model when the user turned that off or the setting cannot be read', () => {
    const f = fixture({ 'worker.ts': big(80), 'docs/guide.md': 'Recall is 95% on the 100-question set.\n' });
    const config = path.join(f.repo.home, 'config.yaml');
    fs.writeFileSync(config, 'codex_reviews: disabled\n');
    const off = f.plan();
    expect(f.roles(off)).toEqual(['red-team']);
    expect(off.skipped.join('\n')).toContain('codex_reviews=disabled: no code is sent to another model');
    for (const [name, value] of [['GSTACK_NO_VOICE', '1'], ['CODEX_MODE', 'disabled'], ['GSTACK_OFFLINE', '1']]) {
      fs.writeFileSync(config, 'codex_reviews: enabled\n');
      f.repo.env[name!] = value;
      expect([name, f.roles(f.plan())]).toEqual([name, ['red-team']]);
      delete f.repo.env[name!];
    }
    fs.writeFileSync(config, 'codex_reviews: maybe\n');
    const unread = f.call('review-plan', '--base', 'main', '--gate-tagged', '0');
    expect([unread.status, unread.out]).toEqual([3, '']);
    expect(unread.err).toContain("can't tell whether your code may go to another model");
    fs.writeFileSync(config, 'codex_reviews: disabled\n');
    f.review(1);
    expect(f.roles(f.plan('--pass', '1', '--last', 'full'))).toEqual([]);
    fs.writeFileSync(config, 'codex_reviews: enabled\n');
    expect(f.roles(f.plan())).toContain('outside-voice');
  }, 180_000);

  test('turning outside reviews off after the plan still stops the send, by hand and in the Capy program', async () => {
    const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
    const dir = path.join(f.run, 'late'), manifest = path.join(dir, 'pass-manifest.json');
    f.ok('review-dispatch', 'pass', '--base', 'main', '--out', dir, '--pass', 'late', '--', '--gate-tagged', '0');
    fs.writeFileSync(path.join(f.repo.home, 'config.yaml'), 'codex_reviews: disabled\n');
    for (const last of [['--state', 'intent'], ['--may-send']]) {
      const r = f.call('review-dispatch', 'mark', '--manifest', manifest, '--reader', 'outside-voice', ...last);
      expect([r.status, r.err.includes('Nothing was sent')]).toEqual([3, true]);
    }
    expect(f.call('review-dispatch', 'mark', '--manifest', manifest, '--reader', 'red-team', '--may-send').status).toBe(0);
    const program = fs.readFileSync(path.join(import.meta.dir, '..', 'lib', 'capy-review-pass.js'), 'utf8');
    expect(program.indexOf(' --may-send')).toBeLessThan(program.indexOf('await tools.subagent.start('));
    expect(program.indexOf("await mark(r.reader, 'intent', {})")).toBeLessThan(program.indexOf('await tools.subagent.create('));
  }, 120_000);

  test('a gate change with the outside voice off never waits for a reviewer nobody plans', () => {
    for (const history of [{ blockingOpen: true }, {}, { fixedBlocking: true, rangeRuntimeLines: 3 }]) {
      const p = planReview({ paths: ['bin/gstack-thing'], diffLines: 20, scope: {}, gateTagged: 1, consumed: [], numbers: scanNumbers({}), outsideOff: 'codex_reviews=disabled', history: { fullPasses: 1, last: 'full', ...history } } as unknown as PlanInput);
      expect([p.next.step === 'voices', p.dispatches.some(d => d.role === 'outside-voice')]).toEqual([false, false]);
    }
  });

  test('the red team is told what each open finding said, and about one that names no file', () => {
    const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
    f.review(1, { says: { 'red-team': [{ line: 1, text: 'Deletes every customer row on startup' }] } });
    f.ok('review-log', '--finish', f.ok('review-log', '--start', 'adversarial-review').split('\n')[0]!, JSON.stringify({ ...LOGGED, skill: 'adversarial-review', pass: 1, converged: false, critical: 1, issues_found: 1, status: 'issues_found', source: 'codex', outside_status: 'completed',
      findings: [{ severity: 'CRITICAL', action: 'open', blocking: true, summary: 'Sends the invoice twice', category: 'money' }] }));
    f.commit('worker.ts', '// a comment\nexport const size = 1;\n');
    const brief = f.review(2, { plan: ['--fixed-blocking'] }).brief('red-team');
    expect(brief).toMatch(/^- `worker\.ts:1:data` \(raised at [0-9a-f]{12}\): \S+/m);
    expect(brief.slice(brief.indexOf('Earlier reviews of'))).toContain('Sends the invoice twice');
    expect(brief).toMatch(/^- `\?::money` \(raised at [0-9a-f]{12}\): Sends the invoice twice/m);
  }, 180_000);

  test('gate code asks for the outside voice once, then is done', () => {
    const f = fixture({ 'bin/gstack-thing': big(20) });
    const next = (...a: string[]) => { const p = JSON.parse(f.ok('review-plan', '--base', 'main', '--gate-tagged', '1', '--pass', '1', '--last', 'full', ...a, '--json')); return [p.class, p.next.step, f.roles(p)]; };
    expect(next()).toEqual(['gate', 'voices', ['outside-voice']]);
    expect(next('--adversarial-ran')).toEqual(['gate', 'done', []]);
  }, 60_000);

  test('a fixed blocker in a docs change is read by the red team', () => {
    for (const history of [{ fixedBlocking: true, pass1Depth: 'full' }, { fixedBlocking: true, pass1Depth: 'light' }, { touchedGate: true }]) {
      const p = planReview({ paths: ['README.md'], diffLines: 10, scope: {}, numbers: scanNumbers({}), consumed: [], gateTagged: 0, adversarialRan: true, history: { fullPasses: 1, last: 'full', ...history } } as unknown as PlanInput);
      expect([p.class, p.next.step, p.dispatches.map(d => d.role)]).toEqual(['docs', 'full', ['red-team']]);
    }
  });
  test('the red team reads every product file in full, before and after a fix, under a folder named test or fixtures too, and only real test files in summary', () => {
    const product = ['api/test.py', 'attest/key.ts', 'bin/run_test.sh', 'config.test.json', 'fixtures/rates.json', 'lib/light_fixture.ts', 'openapi.spec.yaml', 'src/fixtures/bank.ts', 'src/foo/test.ts', 'src/latest.ts', 'src/tests_runner.ts', 'test/worker.ts', 'tests/bank.py'];
    const tests = ['pkg/tests/fixtures/b.json', 'src/__fixtures__/a.ts', 'src/__tests__/a.ts', 'src/page.spec.tsx', 'src/pay_test.go', 'src/worker.test.mjs', 'src/worker.test.ts', 'test/fixtures/a.json', 'tests/test_bank.py'];
    const f = fixture(Object.fromEntries([...product, ...tests].map(p => [p, '1\n'])));
    const read = (brief: string, base: string, stat: boolean) => {
      const cmd = [...brief.matchAll(/`(git diff [^`\n]*)`/g)].map(m => m[1]!).find(c => !c.includes('--name-status') && c.includes('--stat') === stat)!;
      return spawnSync('bash', ['-c', cmd.replaceAll('"$DIFF_BASE"', base).replace('--stat ', '').replace('git diff', 'git diff --name-only')], { cwd: f.work, encoding: 'utf8', timeout: 20_000 }).stdout.trim().split('\n').sort();
    };
    const first = f.review(1).brief('red-team');
    expect(read(first, 'main', false)).toEqual([...product, `changelog.d/${NAME}.md`].sort());
    expect(read(first, 'main', true)).toEqual(tests);
    for (const p of ['src/test.sh', 'src/fixture-loader.ts', 'src/attestation.ts', 'src/a.test.ts']) f.put(p, '2\n');
    f.commit('worker.ts', 'export const size = 2;\n');
    const fix = f.review(2, { plan: ['--fixed-blocking'] }), base = json(fix.manifest).diff_base;
    expect(fix.planned).toEqual(['red-team']);
    expect(read(fix.brief('red-team'), base, false)).toEqual(expect.arrayContaining(['src/attestation.ts', 'src/fixture-loader.ts', 'src/test.sh', 'worker.ts']));
    expect(read(fix.brief('red-team'), base, false)).not.toContain('src/a.test.ts');
    expect(read(fix.brief('red-team'), base, true)).toContain('src/a.test.ts');
  }, 180_000);
  test('a path the base policy forbids stays out of every command in the red team\'s brief', () => {
    const f = fixture({ 'src/open.ts': '1\n', 'src/open.test.ts': '1\n', 'src/private/note.md': '1\n', 'src/private/a.test.ts': '1\n' }, { min_gstack_version: '1.96.0.0', readers: { forbid_paths: ['src/private/**'] } });
    const commands = [...f.review(1).brief('red-team').matchAll(/`(?:DIFF_BASE=\S+ && )?(git diff [^`\n]*)`/g)].map(m => m[1]!.replaceAll('"$DIFF_BASE"', 'main').replace(/^git diff(?: --stat| --name-status)?/, 'git diff --name-only'));
    const shown = commands.map(c => spawnSync('bash', ['-c', c], { cwd: f.work, encoding: 'utf8', timeout: 20_000 }).stdout.trim().split('\n').sort());
    expect(shown.sort((a, b) => a.length - b.length)).toEqual([['src/open.test.ts'], [`changelog.d/${NAME}.md`, 'src/open.ts'], [`changelog.d/${NAME}.md`, 'src/open.test.ts', 'src/open.ts']]);
  }, 120_000);
  test('a large change read in parts shows every file once, in full or in summary', () => {
    const files = ['app/a.ts', 'app/a.test.ts', 'app/sub/test.ts', 'lib/tests/b.py', 'lib/tests/fixtures/b.json', 'lib/test.sh', 'lib/fixtures.ts', 'pkg/c.ts', 'pkg/d_test.go', 'pkg/line\nbreak.test.ts', 'test/e.ts', 'test/fixtures/e.json', 'tests', 'tests/a.ts'];
    const f = fixture({});
    f.git('checkout', '-q', 'main'); f.put('tests', '1\n'); f.git('add', '.'); f.git('commit', '-qm', 'a file named tests');
    f.git('checkout', '-q', NAME); f.git('merge', '-q', '-m', 'merge', 'main'); f.git('rm', '-q', 'tests');
    for (const p of files.filter(x => x !== 'tests')) f.put(p, '1\n');
    f.git('add', '.'); f.git('commit', '-qm', 'many files');
    const parts = [files.slice(0, 6), [...files.slice(6), `changelog.d/${NAME}.md`]];
    const cut = sliceSelection(f.work, f.git('rev-parse', 'main'), { reader: 'red-team' }, parts.map(paths => ({ paths })));
    if (!cut.ok) throw new Error(JSON.stringify(cut.note));
    const names = (specs: string) => spawnSync('bash', ['-c', `git diff --name-only --no-renames -z main -- ${specs}`], { cwd: f.work, encoding: 'utf8', timeout: 20_000 }).stdout.split('\0').filter(Boolean);
    const seen = cut.slices.map(s => ({ full: names(`${s.items} ${TEST_SPECS.map(w => `':(exclude)${w}'`).join(' ')}`).sort(), summary: names(s.tests).sort() }));
    expect(seen).toEqual([
      { full: ['app/a.ts', 'app/sub/test.ts', 'lib/test.sh', 'lib/tests/b.py'], summary: ['app/a.test.ts', 'lib/tests/fixtures/b.json'] },
      { full: [`changelog.d/${NAME}.md`, 'lib/fixtures.ts', 'pkg/c.ts', 'test/e.ts', 'tests', 'tests/a.ts'], summary: ['pkg/d_test.go', 'pkg/line\nbreak.test.ts', 'test/fixtures/e.json'] },
    ]);
  }, 60_000);
  test('a removed reviewer cannot be rendered', () => {
    const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
    for (const role of RETIRED) {
      const r = f.call('review-dispatch', 'render', '--role', role, '--out', path.join(f.run, 'x'));
      expect(r.status).not.toBe(0);
      expect(r.err).toContain('no longer a code reviewer');
    }
  }, 60_000);

  test('both read the change, the red team gets the questions about lasting harm, and it lands', () => {
    const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
    const p = f.review(1);
    expect(p.planned).toEqual(BOTH);
    for (const q of ['expose private data or skip a permission check, including when a policy can\'t be read', 'including backups, previews and older running versions', 'skip a confirmation', 'spend without a limit', 'send, publish or delete something we can\'t take back']) expect(p.brief('red-team')).toContain(q);
    expect(f.plan('--pass', '1', '--last', 'full', '--adversarial-ran').next.step).toBe('done');
    expect(f.ship()).toEqual({ step: 'landed', err: '' });
  }, 120_000);

  for (const missing of BOTH) test(`without the ${missing} it does not ship`, () => {
    const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
    let err = '';
    try { f.review(1, { skip: [missing] }); } catch (e) { err = String(e); }
    const r = err ? { step: 'review', err } : f.ship();
    expect(r.step).not.toBe('landed');
    expect(r.err).toContain(missing);
  }, 120_000);

  test('a serious finding blocks, and after the fix the outside voice that never ran reads too', () => {
    const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
    f.review(1, { says: { 'red-team': [{ line: 1, text: 'Loses every row' }] } });
    expect(f.ship().step).not.toBe('landed');
    f.commit('worker.ts', 'export const size = 2;\n');
    const next = f.plan('--pass', '1', '--last', 'full', '--fixed-blocking');
    expect(f.roles(next)).toEqual(BOTH);
  }, 120_000);

  const SIZE_TEST = (size: number) => `import { expect, test } from 'bun:test';\nimport { size } from './worker';\ntest('every row is kept', () => { expect(size).toBe(${size}); });\n`;
  /** The outside voice raises a critical on worker.ts, the author commits `file` with a test, and the red team, the only reader planned, is handed the finding. */
  const handed = (file: 'worker.ts' | 'other.ts', o: { proof?: string; retyped?: boolean; silent?: boolean } = {}) => {
    const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
    f.review(1, { says: { 'outside-voice': [{ line: 1, text: 'Loses every row' }] } });
    expect(f.ship().step).not.toBe('landed');
    f.put('worker.test.ts', SIZE_TEST(file === 'worker.ts' ? 2 : 1));
    f.commit(file, 'export const size = 2;\n');
    const p = f.review(2, { plan: file === 'worker.ts' ? ['--fixed-blocking'] : [], proof: o.proof, retyped: o.retyped, ...(o.silent ? {} : { closes: { 'red-team': 'worker.ts:1:data' } }) });
    expect(p.planned).toEqual(['red-team']);
    expect(p.brief('red-team')).toContain('`worker.ts:1:data`');
    return f;
  };
  const staysOpen = (f: ReturnType<typeof fixture>, id = 'worker.ts:1:data') => {
    const s = f.ship();
    expect(s.step).not.toBe('landed');
    expect(s.err).toContain(id);
  };
  const lands = (f: ReturnType<typeof fixture>) => expect(f.ship()).toEqual({ step: 'landed', err: '' });

  for (const retyped of [false, true]) test(`the outside voice's critical is handed to the red team after the fix, and its reason no test can show the fix closes it${retyped ? ' when the author also logs it' : ''}`, () => {
    lands(handed('worker.ts', { retyped }));
  }, 180_000);
  test("the outside voice's critical is handed to the red team after the fix, and silence leaves it open", () => {
    staysOpen(handed('worker.ts', { silent: true }));
  }, 180_000);
  test('the only reader of a fix saying it is fixed leaves the critical open, and a test that fails on the bug and passes on the fix closes it', () => {
    const f = handed('worker.ts', { proof: READ });
    staysOpen(f);
    expect(f.ok('review-log', '--fixed', 'worker.ts:1:data', '--test', 'worker.test.ts')).toContain('FINDING_PROVED: worker.ts:1:data');
    lands(f);
  }, 240_000);
  test('a reader saying the critical was never a bug leaves it open, and a test that passes on the code it was raised on closes it', () => {
    const f = handed('other.ts', { proof: `not a bug | ${READ}` });
    staysOpen(f, 'p1/outside-voice#1');
    expect(f.ok('review-log', '--not-a-bug', 'worker.ts:1:data', '--test', 'worker.test.ts')).toContain('FINDING_PROVED: worker.ts:1:data');
    lands(f);
  }, 240_000);

  for (const [kind, line, text] of [['the same critical reported again', 1, 'Still loses every row'], ['a new critical', 2, 'Sends every invoice twice']] as const) test(`${kind} in round 2 blocks, round 3 reads the fix, and only a test that shows the fix lands it`, () => {
    const code = (size: number, sent: number) => `export const size = ${size};\nexport const sent = ${sent};\n`, ids = [...new Set(['worker.ts:1:data', `worker.ts:${line}:data`])];
    const f = fixture({ 'worker.ts': code(1, 2) });
    f.review(1, { says: { 'red-team': [{ line: 1, text: 'Loses every row' }] } });
    f.commit('worker.ts', code(2, 2));
    f.review(2, { plan: ['--fixed-blocking'], says: { 'red-team': [{ line, text }] } });
    const open = f.ship();
    expect(open.step).not.toBe('landed');
    for (const id of ids) expect(open.err).toContain(id);
    f.put('worker.test.ts', "import { expect, test } from 'bun:test';\nimport { sent, size } from './worker';\ntest('every row is kept', () => { expect(size).toBe(3); });\ntest('an invoice is sent once', () => { expect(sent).toBe(1); });\n");
    f.commit('worker.ts', code(3, 1));
    const third = f.review(3, { plan: ['--fixed-blocking'] });
    expect(third.planned).toContain('red-team');
    for (const id of ids) expect(third.brief('red-team')).toContain(`\`${id}\``);
    const unproved = f.ship();
    expect(unproved.step).not.toBe('landed');
    for (const id of ids) {
      expect(unproved.err).toContain(id);
      expect(f.ok('review-log', '--fixed', id, '--test', 'worker.test.ts')).toContain(`FINDING_PROVED: ${id}`);
    }
    lands(f);
  }, 300_000);

  describe('a critical /review or /codex logged after a clean review', () => {
    const log = (f: ReturnType<typeof fixture>, row: object) => f.ok('review-log', JSON.stringify({ timestamp: new Date().toISOString(), commit: f.git('rev-parse', '--short', 'HEAD'), ...row }));
    test('/review: blocks by its id until the red team answers it', () => {
      const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
      f.review(1);
      expect(f.ship()).toEqual({ step: 'landed', err: '' });
      log(f, { skill: 'review', status: 'issues_found', issues_found: 1, critical: 1, informational: 0, completed: true, converged: false,
        findings: [{ fingerprint: 'worker.ts:1:data', severity: 'CRITICAL', action: 'open', blocking: true, path: 'worker.ts', line: 1, category: 'data', summary: 'Loses every row' }] });
      expect(f.ship().err).toContain('worker.ts:1:data');
      f.commit('worker.ts', 'export const size = 2;\n');
      const p = f.review(2, { plan: ['--fixed-blocking'], closes: { 'red-team': 'worker.ts:1:data' } });
      expect(p.brief('red-team')).toContain('`worker.ts:1:data`');
      expect(f.ship()).toEqual({ step: 'landed', err: '' });
    }, 180_000);
    test('/codex: a failed gate with a count and no list blocks under its own id until the owner rules on it, whether or not it says all were fixed, and a passed one does not', () => {
      const f = fixture({ 'worker.ts': 'export const size = 1;\n' }), at = `codex-review@${f.git('rev-parse', 'HEAD').slice(0, 7)}-`;
      f.review(1);
      log(f, { skill: 'codex-review', status: 'clean', gate: 'pass', findings: 0, findings_fixed: 0 });
      expect(f.ship()).toEqual({ step: 'landed', err: '' });
      const failed = (fixed: number) => {
        log(f, { skill: 'codex-review', status: 'issues_found', gate: 'fail', findings: 2, findings_fixed: fixed });
        const id = f.ship().err.match(new RegExp(`${at}[a-p]{8}`))?.[0];
        expect(id).toBeString();
        return id!;
      };
      const first = failed(0);
      f.ok('approvals', 'rule', '--finding', first, '--head', f.git('rev-parse', 'HEAD'), '--reason', 'the owner accepts it', '--words', 'ship it as a note', '--by', 'Owner');
      expect(f.ship()).toEqual({ step: 'landed', err: '' });
      expect(failed(2)).not.toBe(first);
    }, 180_000);
    test('/codex: the owner can rule on that id at any commit, because no id reads as a phone number', () => {
      const f = fixture({ 'worker.ts': 'export const size = 1;\n' }), dir = path.join(f.repo.root, 'digits'), log = path.join(dir, 'reviews.jsonl');
      fs.mkdirSync(dir);
      const rows = Array.from({ length: 400 }, (_, n) => ({ skill: 'codex-review', status: 'issues_found', gate: 'fail', findings: 1, findings_fixed: 0, commit: '1234567890'.repeat(4), commit_full: '1234567890'.repeat(4), timestamp: new Date(1_790_000_000_000 + n).toISOString() }));
      fs.writeFileSync(log, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
      const head = f.git('rev-parse', 'HEAD'), { open } = findingClosureAt(f.repo.work, process.env, { reviewLogs: [{ file: log, branchId: 'a'.repeat(64) }], stateRoot: dir, branch: 'feat', head, tree: f.git('rev-parse', 'HEAD^{tree}'), base: 'main', baseRef: 'main', isRuled: () => false });
      expect(open.length).toBe(400);
      for (const x of open) expect(buildRow({ ...ruledNoteRow(x.finding, head, 'accepted'), words: 'ship it', by: 'Owner' }, 'feat')).not.toHaveProperty('code');
    }, 60_000);
    const FOUND = { fingerprint: 'worker.ts:1:data', severity: 'CRITICAL', action: 'open', blocking: true, path: 'worker.ts', line: 1, category: 'data', summary: 'Loses every row' };
    const OPEN = { skill: 'review', status: 'issues_found', issues_found: 1, critical: 1, informational: 0, completed: true, converged: false };
    test('a critical it counts but does not list, or lists with no path or line, still blocks', () => {
      const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
      f.review(1);
      log(f, { ...OPEN, findings: [{ ...FOUND, severity: 'INFORMATIONAL', blocking: false, action: 'noted', category: 'naming', fingerprint: 'worker.ts:1:naming' }] });
      const { fingerprint: _f, path: _p, line: _l, category: _c, ...unplaced } = FOUND;
      log(f, { ...OPEN, findings: [unplaced] });
      for (const summary of ['Drops the last row', 'Drops the first row']) log(f, { ...OPEN, findings: [{ ...unplaced, category: 'data', summary }] });
      log(f, { ...OPEN, issues_found: 2, informational: 1, findings: [{ ...FOUND, action: 'fixed' }, { ...FOUND, severity: 'INFORMATIONAL', blocking: false, action: 'open', category: 'naming', fingerprint: 'worker.ts:1:naming' }] });
      log(f, { ...OPEN, findings: [{ ...FOUND, action: 'fixed' }] });
      const { err } = f.ship();
      // The first row's unlisted critical is replaced by the next review of that commit, which lists one; the two rows that only say `fixed` keep theirs.
      expect(new Set(err.match(/review@[0-9a-f]{7}-[a-p]{8}(?:\/1)?/g)).size).toBe(5);
      expect(err).toContain('worker.ts:1:data');
    }, 120_000);
    test('a critical it only counts gives way to the same review logged again with it listed, never to another review of that commit', () => {
      const f = fixture({ 'worker.ts': 'export const size = 1;\n' }), unlisted = /review@[0-9a-f]{7}-[a-p]{8}/;
      f.review(1);
      log(f, { ...OPEN, findings: [] });
      const id = f.ship().err.match(unlisted)?.[0];
      expect(id).toBeString();
      f.ok('review-log', '--finish', f.ok('review-log', '--start', 'review').split('\n')[0]!, JSON.stringify({ ...OPEN, findings: [FOUND] }));
      const another = f.ship().err;
      expect(another).toContain(id!);
      expect(another).toContain('worker.ts:1:data');
      log(f, { ...OPEN, findings: [FOUND] });
      const again = f.ship().err;
      expect(again).not.toMatch(unlisted);
      expect(again).toContain('worker.ts:1:data');
    }, 120_000);
    test('another /review cannot close it, because only a /gstack-ship review has a dispatch record', () => {
      const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
      f.review(1);
      log(f, { ...OPEN, findings: [FOUND] });
      f.ok('review-log', '--finish', f.ok('review-log', '--start', 'review').split('\n')[0]!, JSON.stringify({ skill: 'review', status: 'clean', issues_found: 0, critical: 0, informational: 0, completed: true, converged: true, findings: [{
        ...FOUND, action: undefined, status: 'verified_closed', disposition: 'fixed',
        evidence: { revision_sha: f.git('rev-parse', 'HEAD'), reproducer_type: 'trace_or_diff_proof', reproducer_ref: 'worker.ts:1', verification_receipt: 'read it' },
      }] }));
      expect(f.ship().err).toContain('worker.ts:1:data');
    }, 120_000);
    test('one raised on uncommitted work of a new branch stays open once that work is committed', () => {
      const f = fixture({});
      f.git('reset', '-q', '--soft', 'main');
      f.put('worker.ts', 'export const size = 1;\n');
      f.ok('review-log', '--finish', f.ok('review-log', '--start', 'review').split('\n')[0]!, JSON.stringify({ ...OPEN, findings: [FOUND] }));
      f.git('add', '.'); f.git('commit', '-qm', 'change'); f.git('push', '-qf', 'origin', NAME);
      f.review(1);
      expect(f.ship().err).toContain('worker.ts:1:data');
    }, 120_000);
  });

  describe('a review an older gstack started with its larger set', () => {
    test('finishes without the removed readers that never answered', () => {
      const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
      const p = f.review(1, { also: olderSet });
      expect(json(p.manifest).readers.filter((r: { state: string }) => r.state !== 'collected').map((r: { role: string }) => r.role).sort()).toEqual(['adversarial-native', 'specialist-batched', 'targeted']);
      expect(f.ship()).toEqual({ step: 'landed', err: '' });
    }, 120_000);
    test('is not stopped by a removed reader that refused', () => {
      const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
      f.review(1, { also: (manifest, ledger, tree) => {
        olderSet(manifest, ledger, tree);
        const who = ['--ledger', ledger, '--role', 'specialist-batched'], reply = path.join(f.run, 'refusal.txt');
        f.ok('review-dispatch', 'sent', ...who, '--sent', json(manifest).readers.find((r: { role: string }) => r.role === 'specialist-batched').file);
        fs.writeFileSync(reply, `REVIEWED_TREE: ${tree}\nI can't help with this request because it may violate the cyber policy.\n`);
        expect(f.call('review-dispatch', 'collect', ...who, '--output', reply, '--merged', path.join(path.dirname(ledger), 'merged.jsonl'), '--manifest', manifest).out).toContain('COLLECT_NOT_REVIEWED');
      } });
      expect(f.ship()).toEqual({ step: 'landed', err: '' });
    }, 120_000);
    test('a finding it never logged stays open until the red team answers it by id, and a row that only says fixed is not an answer', () => {
      const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
      const p1 = f.review(1, { unlogged: true, also: olderSet, answer: ['specialist-batched'], says: { 'specialist-batched': [{ line: 1, text: 'Deletes every row on startup' }] } });
      const merged = path.join(p1.dir, 'merged.jsonl'), judged = path.join(p1.dir, 'judged.jsonl'), found = lines(merged);
      fs.writeFileSync(judged, found.map(m => JSON.stringify({ id: m.id, severity: 'CRITICAL', reason: 'loses rows' }) + '\n').join(''));
      f.ok('review-dispatch', 'judge', '--ledger', p1.ledger, '--merged', merged, '--judged', judged);
      const { id } = found[0];
      f.ok('review-log', '--finish', f.ok('review-log', '--start', 'review').split('\n')[0]!, JSON.stringify({ ...LOGGED, pass: 1, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0,
        findings: [{ id, ledger_id: `p1/${id}`, severity: 'CRITICAL', action: 'fixed', blocking: true, summary: 'loses rows', path: 'worker.ts', line: 1, category: 'data', fingerprint: 'worker.ts:1:data' }] }));
      f.commit('worker.ts', 'export const size = 2;\n');
      const silent = f.review(2, { plan: ['--fixed-blocking'] });
      expect(silent.brief('red-team')).toContain('`worker.ts:1:data`');
      expect(f.ship().step).not.toBe('landed');
      f.commit('worker.ts', 'export const size = 3;\n');
      f.review(3, { plan: ['--fixed-blocking'], closes: { 'red-team': 'worker.ts:1:data' } });
      expect(f.ship()).toEqual({ step: 'landed', err: '' });
    }, 180_000);
    test('resumes under the pass program without starting or waiting for a removed reader, and keeps an answer one already gave', async () => {
      const { dir, env } = passRepo(), out = path.join(dir, '.state/run/p1'), manifest = path.join(out, 'pass-manifest.json');
      const planned = dispatchBin(dir, env, ['pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--gate-tagged', '0']);
      expect(planned.status, planned.stderr).toBe(0);
      olderSet(manifest, path.join(out, 'review-ledger.jsonl'), treeLine(dir).split('REVIEWED_TREE: ')[1]!.trim());
      const m = json(manifest), h = host(dir, env);
      for (const [i, role] of ['targeted', 'specialist-batched'].entries()) {
        const r = m.readers.find((x: { role: string }) => x.role === role);
        Object.assign(r, { state: 'created', path: String(i + 1) });
        dispatchBin(dir, env, ['sent', '--ledger', m.ledger, '--role', role, '--sent', r.file]);
        h.subs.set(String(i + 1), { title: r.title, prompt: '', status: i ? 'running' : 'done', polls: 0, ...(i ? {} : { summary: `${treeLine(dir)}High: src/a.ts:3 the export loses every row` }) });
      }
      fs.writeFileSync(manifest, JSON.stringify(m));
      const twin = m.readers.find((x: { role: string }) => x.role === 'adversarial-native');
      Object.assign(twin, { state: 'intent' });
      fs.writeFileSync(manifest, JSON.stringify(m));
      for (const i of ['8', '9']) h.subs.set(i, { title: twin.title, prompt: '', status: 'running', polls: 0 });
      const first = await runPass(h, { base: 'main', out, pass: 'p1' });
      expect(first).toContain('NEXT: judge (Phase 4)');
      expect(first).toContain('REMOVED_READER_STOPPED: specialist-batched');
      expect(first).toContain('REMOVED_READER_UNREAD: adversarial-native has several subagents');
      expect(h.stops).toEqual(['2']);
      expect(fs.readFileSync(m.merged, 'utf8')).toContain('the export loses every row');
      expect(await runPass(h, { base: 'main', out, pass: 'p1', stage: 'voices' })).toContain('NEXT: judge the voices');
      expect(h.creates.map(c => c.title)).toEqual(['ship p1 red-team', 'ship p1 outside-voice']);
    }, 180_000);
    test('an earlier finding its fix answers asks for a test, not another read', () => {
      const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
      f.review(1, { says: { 'outside-voice': [{ line: 1, text: 'Loses every row' }] } });
      f.put('worker.test.ts', SIZE_TEST(2));
      f.commit('worker.ts', 'export const size = 2;\n');
      f.review(2, { plan: ['--fixed-blocking'] });
      const next = () => { const p = f.plan('--pass', '2', '--last', 'full', '--adversarial-ran'); return [p.next.step, f.roles(p)]; };
      expect(next()).toEqual(['prove', []]);
      f.ok('review-log', '--fixed', 'worker.ts:1:data', '--test', 'worker.test.ts');
      expect(next()).toEqual(['done', []]);
      expect(f.ship()).toEqual({ step: 'landed', err: '' });
    }, 240_000);
    test('a voices pass on its own still finishes with the outside voice alone', () => {
      const f = fixture({ 'bin/gstack-thing': big(20) }), out = path.join(f.run, 'p1-voices'), manifest = path.join(out, 'pass-manifest.json'), ledger = path.join(out, 'review-ledger.jsonl');
      f.ok('review-dispatch', 'pass', '--base', 'main', '--out', out, '--pass', 'p1', '--voices', '--', '--gate-tagged', '1', '--pass', '1', '--last', 'full');
      const m = json(manifest);
      fs.writeFileSync(manifest, JSON.stringify({ ...m, readers: [...m.readers, { ...m.readers[0], reader: 'adversarial-native', role: 'adversarial-native', state: 'planned' }] }));
      const stages = evaluateReviewStages({ ledger, workdir: f.work })!;
      expect(stages.incomplete.map(s => s.reader)).toEqual(['outside-voice']);
    }, 60_000);
    test('its receipt needs no targeted reader in the merge queue, and a second try of a removed reader is a removed reader', () => {
      const h = 'a'.repeat(40);
      expect(verifyUnfetchedReceiptDepth({ head: h, gstack_version: '1.110.0.0', review_depth: { depth: 'full', class: 'gate', runtime_lines: 42, risk: ['auth'], detected: ['auth'], reasons: ['gate-class', 'risk:auth'], gate_scan: { head: h, tagged: 1 } } } as never, h, null)).toEqual([]);
      expect(['adversarial-native@2', 'specialist/security#1/2', 'targeted', 'red-team@2', 'outside-voice'].map(x => isRetiredReader(x))).toEqual([true, true, true, false, false]);
    });
    for (const missing of BOTH) test(`still needs the ${missing}`, () => {
      const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
      f.review(1, { also: olderSet, skip: [missing] });
      const s = f.ship();
      expect(s.step).not.toBe('landed');
      expect(s.err).toContain(missing);
    }, 120_000);
    test('that planned neither kept reader gets a new pass with both', () => {
      const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
      f.review(1, { unlogged: true, skip: BOTH, also: (manifest, ledger, tree) => {
        olderSet(manifest, ledger, tree);
        const m = json(manifest);
        fs.writeFileSync(manifest, JSON.stringify({ ...m, readers: m.readers.filter((r: { role: string }) => !BOTH.includes(r.role)) }));
      } });
      const s = f.ship();
      expect(s.err).toContain('start a new review pass');
      expect(f.roles(f.plan())).toEqual(BOTH);
    }, 120_000);
    for (const answered of [true, false]) test(`keeps a removed reader's critical open ${answered ? 'until the red team answers it' : 'when nobody answers it'}`, () => {
      const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
      f.review(1, { also: olderSet, answer: ['specialist-batched'], says: { 'specialist-batched': [{ line: 1, text: 'Loses every row' }] } });
      expect(f.ship().step).not.toBe('landed');
      f.commit('worker.ts', 'export const size = 2;\n');
      const p = f.review(2, { plan: ['--fixed-blocking'], ...(answered ? { closes: { 'red-team': 'worker.ts:1:data' } } : {}) });
      expect(p.planned).toEqual(BOTH);
      expect(p.brief('red-team')).toContain('`worker.ts:1:data`');
      const s = f.ship();
      if (answered) expect(s).toEqual({ step: 'landed', err: '' });
      else { expect(s.step).not.toBe('landed'); expect(s.err).toContain('worker.ts:1:data'); }
    }, 180_000);
  });
});
