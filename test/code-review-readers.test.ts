import { branchAnswer } from './helpers/ship-queue-fixture';
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isRetiredReader } from '../lib/code-reviewers';
import { verifyUnfetchedReceiptDepth } from '../lib/merge-queue/provider-helpers';
import { evaluateDispatchGate, unresolvedCapStopAt } from '../lib/branch-review-rounds';
import { evaluateReviewStages } from '../lib/review-stages';
import { CHECK_IDS } from '../lib/pregate';
import { promptHash } from '../lib/review-brief-check';
import { planReview, scanNumbers, type PlanInput } from '../lib/review-depth';
import { DEFAULT_POLICY, MERGE_KEY_VERSION } from '../lib/ship-policy';
import { releaseReviewProblem } from '../lib/review-eligibility';
import { sliceSelection, TEST_SPECS } from '../lib/review-slices';
import { ready, type QueueContext } from '../lib/ship-queue';
import { landDirect, verifyPin } from '../lib/ship-queue-land-direct';
import { bin as dispatchBin, host, repo as passRepo, runPass, treeLine } from './helpers/review-pass-harness';
import { shippedBody } from './helpers/ship-queue-train-fixture';
import { cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const lines = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(s => JSON.parse(s)) : [];
const RETIRED = ['specialist', 'specialist-batched', 'adversarial-native', 'targeted', 'fix-check'];
const NAME = 'two-readers';
const LOGGED = { skill: 'review', via: 'ship', review_scope: 'frozen', completed: true };
type Said = { id?: string; line: number; text: string };

function fixture(files: Record<string, string>, policy: Record<string, unknown> = {}) {
  const repo = makeFixtureRepo({ policy: {
    ...DEFAULT_POLICY, merge: 'direct', release_tool: null, release_outputs: [], min_gstack_version: MERGE_KEY_VERSION,
    changelog_fragments: { dir: 'changelog.d', required_checks: ['unit-tests'] }, ...policy,
  } });
  repos.push(repo);
  Object.assign(repo, { reviewed: false });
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
  /** One pass through the public commands: every planned reader answers, and `says` holds what a reader reports. */
  let outsideRan = false;
  const review = (n: number, o: { says?: Record<string, Said[]>; skip?: string[]; answer?: string[]; unlogged?: boolean; plan?: string[]; also?: (manifest: string, ledger: string, tree: string) => void; from?: string; /** A role's whole reply. */ raw?: Record<string, string>; /** Roles whose reply is saved and never collected. */ uncollected?: string[]; /** What an added reader replies. */ added?: string; /** How the author logs each finding. */ loggedAs?: Record<string, unknown> } = {}) => {
    const dir = path.join(run, `p${n}`), manifest = path.join(dir, 'pass-manifest.json'), ledger = path.join(dir, 'review-ledger.jsonl');
    const merged = path.join(dir, 'merged.jsonl'), judged = path.join(dir, 'judged.jsonl'), tree = `${git('rev-parse', 'HEAD^{tree}')} ${work}`;
    const extras = path.join(root, 'extras.json');
    if (o.added) {
      const prompt_file = path.join(root, 'added.prompt.md');
      fs.writeFileSync(prompt_file, 'Check the earlier findings.\n');
      fs.writeFileSync(extras, JSON.stringify([{ name: 'old-findings', prompt_file }]));
    }
    (o.from ? older(o.from) : ok)('review-dispatch', 'pass', '--base', 'main', '--out', dir, '--pass', `p${n}`, ...(o.added ? ['--extras', extras] : []), '--', '--gate-tagged', '0', ...(n > 1 ? ['--pass', String(n - 1), '--last', 'full', ...(outsideRan ? ['--adversarial-ran'] : [])] : []), ...(o.plan ?? []));
    const planned = json(manifest).readers.map((r: { role: string }) => r.role).sort();
    o.also?.(manifest, ledger, tree);
    if (o.added) {
      const { reader } = json(manifest).readers.find((r: { prompt_file?: string }) => r.prompt_file), reply = path.join(dir, 'added.md');
      fs.writeFileSync(reply, `REVIEWED_TREE: ${tree}\n${o.added}`);
      for (const args of [['intent'], ['created', '--path', '9'], ['collected', '--output', reply]]) ok('review-dispatch', 'mark', '--manifest', manifest, '--reader', reader, '--state', ...args);
    }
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
      log(skill, found.map(m => ({ id: m.id, ledger_id: `p${n}/${m.id}`, severity: 'CRITICAL', action: 'open', blocking: true, summary: 'loses rows', path: 'worker.ts', line: 1, category: 'data', fingerprint: 'worker.ts:1:data', ...o.loggedAs })));
    };
    for (const stage of [...(o.answer ? ['specialists'] : []), 'red-team', 'voices']) {
      const readers = json(manifest).readers.filter((r: { stage: string; role: string }) => r.stage === stage && !o.skip?.includes(r.role) && (!RETIRED.includes(r.role) || o.answer?.includes(r.role)));
      if (stage === 'voices' && o.unlogged) break;
      if (stage === 'voices' && !logged) { settle('review'); logged = true; if (lines(merged).length && !o.loggedAs) break; }
      if (!readers.length) continue;
      if (stage !== 'specialists') ok('review-dispatch', 'stage', '--manifest', manifest, '--stage', stage);
      for (const { reader } of readers) {
        const r = json(manifest).readers.find((x: { reader: string }) => x.reader === reader);
        const mark = (state: string, ...a: string[]) => ok('review-dispatch', 'mark', '--manifest', manifest, '--reader', reader, '--state', state, ...a);
        mark('intent'); mark('created', '--path', String(readers.indexOf(r) + (stage === 'voices' ? 5 : 1)));
        ok('review-dispatch', 'sent', '--ledger', ledger, '--role', r.role, '--sent', r.file);
        const says = o.says?.[r.role] ?? [], output = path.join(dir, `${r.role}.md`);
        fs.writeFileSync(output, o.raw?.[r.role] !== undefined ? `REVIEWED_TREE: ${tree}\n${o.raw[r.role]}` : `REVIEWED_TREE: ${tree}\nREVIEW_VERDICT: blocking=${says.length}\n\n${says.map((s, i) => `[CRITICAL] [F-${i + 1}] worker.ts:${s.line} — ${s.text}\nBlocks: yes\n`).join('\n') || 'NO FINDINGS'}\nRecommendation: ship because the checks pass\n`);
        if (o.uncollected?.includes(r.role)) continue;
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

  /** One pass with both reviewers open at once, as /gstack-ship runs it: no reply is read before both were sent. `fails` names one that never answers. */
  const together = (n: number, o: { says?: Record<string, Said[]>; fails?: string; since?: string } = {}) => {
    const dir = path.join(run, `p${n}`), manifest = path.join(dir, 'pass-manifest.json'), ledger = path.join(dir, 'review-ledger.jsonl');
    const merged = path.join(dir, 'merged.jsonl'), judged = path.join(dir, 'judged.jsonl'), tree = `${git('rev-parse', 'HEAD^{tree}')} ${work}`;
    const D = (...a: string[]) => ok('review-dispatch', ...a);
    D('pass', '--base', 'main', '--out', dir, '--pass', `p${n}`, ...(o.since ? ['--diff-base', o.since] : []), '--', '--gate-tagged', '0', ...(o.since ? ['--pass', String(n - 1), '--last', 'full', '--fixed-blocking', '--range-base', o.since, '--adversarial-ran'] : []));
    const start = (skill: string, key: string) => { const token = ok('review-log', '--start', skill).split('\n')[0]!; D('mark', '--manifest', manifest, '--log-start', key, '--token', token); return token; };
    const tokens = { review: start('review', 'pass:review'), 'adversarial-review': start('adversarial-review', 'voices:adversarial-review') };
    for (const stage of ['red-team', 'voices']) D('stage', '--manifest', manifest, '--stage', stage);
    const readers = json(manifest).readers as Array<{ reader: string; role: string; file: string; diff_base?: string }>;
    for (const [i, r] of readers.entries()) {
      for (const args of [['intent'], ['created', '--path', String(i + 1)]]) D('mark', '--manifest', manifest, '--reader', r.reader, '--state', ...args);
      D('sent', '--ledger', ledger, '--role', r.role, '--sent', r.file);
    }
    const open = json(manifest).readers.map((r: { role: string; state: string }) => [r.role, r.state]);
    for (const r of [...readers].reverse()) {
      const says = o.says?.[r.role] ?? [], output = path.join(dir, `${r.role}.md`), failed = o.fails === r.role;
      if (failed && r.role === 'red-team') { D('mark', '--manifest', manifest, '--reader', r.reader, '--state', 'failed', '--error', 'stopped'); continue; }
      fs.writeFileSync(output, failed ? 'timed out\n' : `REVIEWED_TREE: ${tree}\nREVIEW_VERDICT: blocking=${says.length}\n\n${says.map((s, j) => `[CRITICAL] [F-${j + 1}] worker.ts:${s.line} — ${s.text}\nBlocks: yes\n`).join('\n') || 'NO FINDINGS'}\nRecommendation: ship because the checks pass\n`);
      D('collect', '--ledger', ledger, '--role', r.role, '--output', output, '--merged', merged, '--manifest', manifest, ...(failed ? ['--unavailable', 'timed out'] : []),
        ...(r.role === 'outside-voice' ? ['--outside-model', 'openai/gpt-6.3-astra', '--outside-provider', 'openai', '--native-model', 'google/gemini-4-neon'] : []));
      D('mark', '--manifest', manifest, '--reader', r.reader, '--state', 'collected');
    }
    const found = lines(merged);
    if (!fs.existsSync(merged)) fs.writeFileSync(merged, '');
    fs.writeFileSync(judged, found.map(m => JSON.stringify({ id: m.id, severity: 'CRITICAL', reason: 'loses rows' }) + '\n').join(''));
    D('judge', '--ledger', ledger, '--merged', merged, '--judged', judged);
    for (const [skill, role] of [['adversarial-review', 'outside-voice'], ['review', 'red-team']] as const) {
      const failed = o.fails === role, mine = skill === 'review' ? found : found.filter(m => m.reader === role);
      ok('review-log', '--finish', tokens[skill], JSON.stringify({ ...LOGGED, skill, pass: n, completed: !failed, converged: !failed && !mine.length, critical: mine.length, issues_found: mine.length, status: failed ? 'unavailable' : mine.length ? 'issues_found' : 'clean',
        ...(skill === 'adversarial-review' ? { source: 'codex', outside_provider: 'codex', outside_status: failed ? 'unavailable' : 'completed' } : {}),
        findings: mine.map(m => ({ id: m.id, ledger_id: `p${n}/${m.id}`, severity: 'CRITICAL', action: 'open', blocking: true, summary: 'loses rows', path: 'worker.ts', line: 1, category: 'data', fingerprint: 'worker.ts:1:data' })) }));
    }
    const verified = call('review-dispatch', 'verify', '--ledger', ledger, '--manifest', manifest, '--outside-voice-out', path.join(run, 'voice.json'));
    return { open, verified, found, bases: readers.map(r => r.diff_base ?? json(manifest).diff_base), states: json(manifest).readers.map((r: { role: string; state: string }) => [r.role, r.state]) };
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
      return branchAnswer(work, sub) ?? yes([]);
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
  return { repo, git, put, commit, call, ok, plan, roles, review, together, ship, run, work };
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
    const fixed = g.plan('--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', read, '--adversarial-ran');
    expect(g.roles(fixed)).toEqual(BOTH);
    expect(fixed.scope_decision.outside_voice_base).toBeNull();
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
    expect(brief).toMatch(/`worker\.ts:1:data` \(CRITICAL, worker\.ts:1\): \S+/);
    expect(brief.slice(brief.indexOf('Earlier reviews of'))).toContain('Sends the invoice twice');
    expect(brief).toContain('no file named');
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
  test('the red team reads every product file in full, before and after a fix, and only real test files in summary', () => {
    const product = ['api/test.py', 'attest/key.ts', 'bin/run_test.sh', 'config.test.json', 'lib/light_fixture.ts', 'openapi.spec.yaml', 'src/foo/test.ts', 'src/latest.ts', 'src/tests_runner.ts'];
    const tests = ['fixtures/a.json', 'src/__tests__/a.ts', 'src/fixtures/b.ts', 'src/page.spec.tsx', 'src/pay_test.go', 'src/worker.test.mjs', 'src/worker.test.ts', 'test/worker.ts', 'tests/b.py'];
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
    expect(fix.planned).toEqual(BOTH);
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
    const files = ['app/a.ts', 'app/a.test.ts', 'app/sub/test.ts', 'lib/tests/b.py', 'lib/test.sh', 'lib/fixtures.ts', 'pkg/c.ts', 'pkg/d_test.go', 'pkg/line\nbreak.test.ts', 'test/e.ts', 'tests', 'tests/a.ts'];
    const f = fixture({});
    f.git('checkout', '-q', 'main'); f.put('tests', '1\n'); f.git('add', '.'); f.git('commit', '-qm', 'a file named tests');
    f.git('checkout', '-q', NAME); f.git('merge', '-q', '-m', 'merge', 'main'); f.git('rm', '-q', 'tests');
    for (const p of files.filter(x => x !== 'tests')) f.put(p, '1\n');
    f.git('add', '.'); f.git('commit', '-qm', 'many files');
    const parts = [files.slice(0, 5), [...files.slice(5), `changelog.d/${NAME}.md`]];
    const cut = sliceSelection(f.work, f.git('rev-parse', 'main'), { reader: 'red-team' }, parts.map(paths => ({ paths })));
    if (!cut.ok) throw new Error(JSON.stringify(cut.note));
    const names = (specs: string) => spawnSync('bash', ['-c', `git diff --name-only --no-renames -z main -- ${specs}`], { cwd: f.work, encoding: 'utf8', timeout: 20_000 }).stdout.split('\0').filter(Boolean);
    const seen = cut.slices.map(s => ({ full: names(`${s.items} ${TEST_SPECS.map(w => `':(exclude)${w}'`).join(' ')}`).sort(), summary: names(s.tests).sort() }));
    expect(seen).toEqual([
      { full: ['app/a.ts', 'app/sub/test.ts', 'lib/test.sh'], summary: ['app/a.test.ts', 'lib/tests/b.py'] },
      { full: [`changelog.d/${NAME}.md`, 'lib/fixtures.ts', 'pkg/c.ts', 'tests'], summary: ['pkg/d_test.go', 'pkg/line\nbreak.test.ts', 'test/e.ts', 'tests/a.ts'] },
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

  // Value: protects=/gstack-ship starts both reviewers before it reads either answer; fails_when=a stage, start token or collect waits for the other reviewer,
  //   an answer is lost, or a fix is not read by both on the changed part alone; why_new=ship ran them one after the other; seam=canned replies through the real bins, fake gh; no_claim=time saved
  const OPEN = [['red-team', 'created'], ['outside-voice', 'created']];
  test('both reviewers are open at once, both answers are collected, and after a fix both read only the changed part before it lands', () => {
    const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
    const first = f.together(1, { says: { 'red-team': [{ line: 1, text: 'Loses every row' }] } });
    expect(first.open).toEqual(OPEN);
    expect(first.states).toEqual([['red-team', 'collected'], ['outside-voice', 'collected']]);
    expect([first.verified.status, first.found.length]).toEqual([0, 1]);
    expect(f.ship().step).not.toBe('landed');
    const read = f.git('rev-parse', 'HEAD');
    f.commit('worker.ts', 'export const size = 2;\n');
    const second = f.together(2, { since: read });
    expect([second.open, second.bases, second.verified.status]).toEqual([OPEN, [read, read], 0]);
    expect(f.ship()).toEqual({ step: 'landed', err: '' });
  }, 180_000);

  for (const fails of BOTH) test(`when the ${fails} fails beside the other, the other's finding is kept and nothing ships`, () => {
    const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
    const other = BOTH.find(r => r !== fails)!;
    const p = f.together(1, { fails, says: { [other]: [{ line: 1, text: 'Loses every row' }] } });
    expect(p.open).toEqual(OPEN);
    expect(p.found.map(m => m.reader)).toEqual([other]);
    expect(f.ship().step).not.toBe('landed');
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

  for (const answered of [true, false]) test(`the outside voice's critical is handed to the red team after the fix, and ${answered ? 'a clean read lets it ship' : 'one it reports again still blocks'}`, () => {
    const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
    f.review(1, { says: { 'outside-voice': [{ line: 1, text: 'Loses every row' }] } });
    expect(f.ship().step).not.toBe('landed');
    f.commit('worker.ts', 'export const size = 2;\n');
    const p = f.review(2, { plan: ['--fixed-blocking'], ...(answered ? {} : { says: { 'red-team': [{ line: 1, text: 'Still loses every row' }] } }) });
    expect(p.planned).toEqual(BOTH);
    expect(p.brief('red-team')).toContain('`worker.ts:1:data`');
    const s = f.ship();
    if (answered) expect(s).toEqual({ step: 'landed', err: '' });
    else expect(s.step).not.toBe('landed');
  }, 180_000);

  describe('a serious finding its author did not log', () => {
    const change = { 'worker.ts': 'export const size = 1;\n' };
    const three = `REVIEW_VERDICT: blocking=3\n\n${[1, 2, 3].map(n => `[CRITICAL] [F-${n}] worker.ts:${n} — Shows a private row\nBlocks: yes\n`).join('\n')}`;
    /** Refused when the receipt is written, and by the check ready, verify --pin and land share when a receipt was typed by hand. */
    const held = (f: ReturnType<typeof fixture>, ids: string[]) => {
      const s = f.ship(), head = f.git('rev-parse', 'HEAD'), open = unresolvedCapStopAt(f.work, { ...process.env, ...f.repo.env, GSTACK_HOME: f.repo.home, GSTACK_STATE_ROOT: f.repo.home }, { branch: NAME, base: 'main', head, body: shippedBody('42', head) });
      expect(s.step, s.err).toBe('write');
      expect(open.blocked && open.blockers).toEqual(ids);
      for (const id of ids) expect(s.err).toContain(id);
    };
    const rule = (f: ReturnType<typeof fixture>, id: string) =>
      f.ok('approvals', 'rule', '--finding', id, '--head', f.git('rev-parse', 'HEAD'), '--by', 'Sam Reviewer', '--owner-ref', 'TEAM-7:2026-12-23T03:40:00Z', '--words', 'accept it', '--reason', 'the row can be hidden again');

    test('blocks when a saved reply holds it and nothing was logged, until its owner rules on it', () => {
      const f = fixture(change);
      f.review(1, { also: olderSet, answer: ['specialist-batched'], uncollected: ['specialist-batched'], raw: { 'specialist-batched': three } });
      const ids = [1, 2, 3].map(n => `worker.ts:${n}:run/p1/specialist-batched#${n}`);
      held(f, ids);
      for (const id of ids) rule(f, id);
      expect(f.ship()).toEqual({ step: 'landed', err: '' });
    }, 180_000);

    test('blocks when an added reader reports it, and an outside voice that reports it only in sentences did not review', () => {
      const f = fixture(change);
      f.review(1, { added: three });
      held(f, [1, 2, 3].map(n => `worker.ts:${n}:run/p1/audit/old-findings#${n}`));
      f.commit('worker.ts', 'export const size = 2;\n');
      expect(f.review(2, { plan: ['--fixed-blocking'] }).brief('red-team')).toContain('Shows a private row');
      held(f, [1, 2, 3].map(n => `worker.ts:${n}:run/p1/audit/old-findings#${n}`));
      const prose = 'I read the whole change. There are three blocking findings. The first shows a private row, and the others repeat it.\n\nRecommendation: fix because private rows are shown\n';
      expect(() => fixture(change).review(1, { raw: { 'outside-voice': prose } })).toThrow('what it found may be only in its sentences');
    }, 240_000);

    test('blocks when its author logs it as a small note, until its owner rules on it', () => {
      const f = fixture(change);
      f.review(1, { says: { 'red-team': [{ line: 1, text: 'One account can read every row' }] }, loggedAs: { severity: 'LOW', action: 'noted', blocking: false, reason: 'needs two accounts' } });
      held(f, ['worker.ts:1:data']);
      rule(f, 'worker.ts:1:data');
      expect(f.ship()).toEqual({ step: 'landed', err: '' });
    }, 180_000);

    test('blocks when its author logs a HIGH security finding as informational', () => {
      const f = fixture(change);
      f.review(1, { raw: { 'red-team': 'REVIEW_VERDICT: blocking=1\n\n[HIGH] worker.ts:1 — security: anyone can read private rows\n' }, loggedAs: { severity: 'INFORMATIONAL', category: 'security', fingerprint: 'worker.ts:1:security', action: 'noted', blocking: false, reason: 'few users' } });
      held(f, ['run/p1/red-team#v1', 'worker.ts:1:run/p1/red-team#1']);
    }, 180_000);
  });

  /** No review may be limited by how many rounds have run (the maintainer's decision, December 23, 2026). Never relax this test. */
  describe('review rounds have no limit', () => {
    const FIXED = ['--fixed-blocking'];
    const found = (n: number) => ({ says: { 'red-team': Array.from({ length: n }, (_, i) => ({ line: i + 1, text: `Problem ${n}-${i + 1} loses rows` })) } });
    const file = (n: number) => Array.from({ length: 12 }, (_, i) => `export const size${i} = ${n * 100 + i};\n`).join('');
    const pass = (f: ReturnType<typeof fixture>, n: number, dir = `try${n}`) =>
      f.call('review-dispatch', 'pass', '--base', 'main', '--out', path.join(f.repo.root, dir), '--pass', dir, '--', '--gate-tagged', '0', '--pass', String(n - 1), '--last', 'full', ...FIXED);
    const saved = (f: ReturnType<typeof fixture>, kind: string) => {
      const root = path.join(f.repo.home, 'projects');
      const slug = fs.readdirSync(root).find(s => fs.existsSync(path.join(root, s, 'review-rounds')))!;
      const [name] = fs.readdirSync(path.join(root, slug, 'review-rounds')).filter(x => x.endsWith('.json'));
      fs.mkdirSync(path.join(root, slug, kind), { recursive: true });
      return path.join(root, slug, kind, name!);
    };
    const reviewed = (f: ReturnType<typeof fixture>, from: number, to: number) => {
      for (let n = from; n <= to; n++) {
        expect(f.review(n, { ...found(n), plan: n > 1 ? FIXED : [] }).planned, `round ${n}`).toContain('red-team');
        f.commit('worker.ts', file(n + 1));
      }
    };

    test('rounds 3 and 10 start after a fix, even when every round finds more than it closed', () => {
      const f = fixture({ 'worker.ts': file(1) });
      reviewed(f, 1, 10);
      expect(json(saved(f, 'review-rounds')).rounds).toHaveLength(10);
    }, 600_000);

    test('the old settings, the saved switch back to two rounds and an old saved stop hold nothing', () => {
      const f = fixture({ 'worker.ts': file(1) });
      reviewed(f, 1, 2);
      const limits = { review_cap_mode: 'fixed2', pilot_enabled: false, max_rounds: 2, rollback_state: { active: true, triggered_reasons: ['manual'] } };
      fs.writeFileSync(saved(f, 'review-convergence'), JSON.stringify({ schema_version: '2.0.0', pilot_config: limits }));
      Object.assign(f.repo.env, { GSTACK_REVIEW_CAP_MODE: 'fixed2', GSTACK_REVIEW_CONVERGENCE_ROLLBACK: '1', GSTACK_REVIEW_CONVERGENCE_PILOT: '0', GSTACK_CONVERGENCE_DISABLED: '1' });
      expect(f.call('config', 'set', 'review_cap_mode', 'fixed2').status).toBe(0);
      const head = f.git('rev-parse', 'HEAD'), tree = f.git('rev-parse', 'HEAD^{tree}');
      const stops = [
        ['cap-refusal', `PR_ROUND_CAP: branch=${NAME} rounds=2/2 head=${head} tree=${tree} wtree=${tree} dirty=false (convergence stopped (stop_captain_rescope: closures_not_greater_than_new))`],
        ['cap-refusal', `branch ${NAME} has reached the 2-round review cap (2/2) under review_cap_mode=fixed2 (config:fixed2)`],
        ['stop', 'convergence stopped (stop_captain_rescope: closures_not_greater_than_new)'],
        ['stop', 'PR_ROUND_CAP'],
        ['stop', 'persisted_rollback_active'],
      ].map(([source, reason]) => ({ at: new Date().toISOString(), run: 'old', head, tree, rounds: 2, cap: 2, reason, unresolved_blockers: source === 'cap-refusal' ? ['worker.ts:1:data'] : [], evidence_paths: [], source }));
      const ledger = saved(f, 'review-rounds');
      fs.writeFileSync(ledger, JSON.stringify({ ...json(ledger), stops }));
      reviewed(f, 3, 3);
      expect(json(ledger).stops).toEqual(stops);
      const since = new Date().toISOString(), body = path.join(f.run, 'stopped.md');
      f.review(4, { ...found(2), plan: FIXED });
      fs.writeFileSync(body, 'Check size.\n');
      f.ok('ship-receipt', 'stop', '--body', body, '--run', 'r4', '--since', since);
      expect(fs.readFileSync(body, 'utf8')).toContain('"mark":"stop"');
      f.commit('worker.ts', file(5));
      const next = (prBody: string) => evaluateDispatchGate(f.work, { ...process.env, ...f.repo.env }, { kind: 'pass', nextStep: 'full', pass: 4, last: 'full', base: 'main', prBody });
      expect(next(fs.readFileSync(body, 'utf8'))).toMatchObject({ allowed: true });
      expect(next(fs.readFileSync(body, 'utf8').replace('"mark":"stop"', '"mark":"stop","reason":"hold until Monday","explicit_human_stop":true'))).toMatchObject({ allowed: false });
    }, 300_000);

    test('a spending or time limit, an owner hold, a rejected review and unchanged code still refuse, and say so', () => {
      const f = fixture({ 'worker.ts': file(1) });
      const refused = (n: number, why: RegExp, dir: string) => {
        const r = pass(f, n, dir);
        expect(r.status, r.out + r.err).toBe(3);
        expect(r.out + r.err).toMatch(why);
        expect(r.out + r.err).not.toMatch(/PR_ROUND_CAP|round (?:review )?cap/);
      };
      const spend = { GSTACK_OBJECTIVE_MAX_COST_USD: '5', GSTACK_OBJECTIVE_COST_USD: '6' };
      Object.assign(f.repo.env, spend);
      refused(1, /spending limit reached: .*\$6\.00.*\$5\.00/, 'spend1');
      for (const k of Object.keys(spend)) delete (f.repo.env as Record<string, string>)[k];
      reviewed(f, 1, 3);
      Object.assign(f.repo.env, spend);
      refused(4, /spending limit reached: .*\$6\.00.*\$5\.00/, 'spend4');
      for (const k of Object.keys(spend)) delete (f.repo.env as Record<string, string>)[k];
      Object.assign(f.repo.env, { GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: '0.000001' });
      refused(4, /time limit reached: /, 'time4');
      delete (f.repo.env as Record<string, string>).GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS;
      f.review(4, { plan: FIXED });
      refused(5, /nothing (?:new )?to review|already (?:holds|reviewed)|has not changed/, 'same5');
      f.commit('worker.ts', file(6));
      expect(pass(f, 5, 'free5')).toMatchObject({ status: 0, out: expect.not.stringMatching(/limit/i) });
      Object.assign(f.repo.env, { GSTACK_OBJECTIVE_MAX_COST_USD: '5' });
      const unread = pass(f, 5, 'unread5');
      expect(unread.status, unread.out + unread.err).toBe(0);
      expect(unread.out.match(/^SPENDING_LIMIT_NOT_ENFORCED: .*cannot be read/gm)).toHaveLength(1);
      f.commit('worker.ts', file(7));
      for (const [scope, why, dir] of [[`read_only_review ${f.git('rev-parse', 'HEAD')}`, /rejected read_only_review/, 'rejected5'], ['ship_hold', /rejected shipping authorization hold/, 'held5']] as const) {
        f.ok('approvals', 'add', '--ask', `May this go on: ${scope}?`, '--words', 'No, hold it', '--by', 'owner', '--scope', scope, '--outcome', 'rejected');
        refused(5, why, dir);
      }
    }, 600_000);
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
    test('a finding it never logged still ships after two rounds: a third is refused, and logging the answer is enough', () => {
      const f = fixture({ 'worker.ts': 'export const size = 1;\n' }), said = [{ line: 1, text: 'Deletes every row on startup' }];
      const p1 = f.review(1, { unlogged: true, also: olderSet, answer: ['specialist-batched'], says: { 'specialist-batched': said, 'red-team': said } });
      const merged = path.join(p1.dir, 'merged.jsonl'), judged = path.join(p1.dir, 'judged.jsonl'), found = lines(merged);
      fs.writeFileSync(judged, found.map(m => JSON.stringify({ id: m.id, severity: 'CRITICAL', reason: 'loses rows' }) + '\n').join(''));
      f.ok('review-dispatch', 'judge', '--ledger', p1.ledger, '--merged', merged, '--judged', judged);
      const fixed = (role: string, pass: number) => {
        const { id } = found.find(m => m.id.startsWith(role));
        f.ok('review-log', '--finish', f.ok('review-log', '--start', 'review').split('\n')[0]!, JSON.stringify({ ...LOGGED, pass, converged: pass > 1, status: 'clean', issues_found: 0, critical: 0, informational: 0,
          findings: [{ id, ledger_id: `p1/${id}`, severity: 'CRITICAL', action: 'fixed', blocking: true, summary: 'loses rows', path: 'worker.ts', line: 1, category: 'data', fingerprint: `worker.ts:1:${role}` }] }));
      };
      fixed('red-team', 1);
      f.commit('worker.ts', 'export const size = 2;\n');
      f.review(2, { plan: ['--fixed-blocking'] });
      const stopped = f.ship();
      expect([stopped.step, stopped.err.includes('REVIEW_UNRECORDED_BLOCKERS: unrecorded=1')]).toEqual(['summary', true]);
      const third = f.call('review-dispatch', 'pass', '--base', 'main', '--out', path.join(f.repo.root, 'p3'), '--pass', 'p3', '--', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--adversarial-ran', '--fixed-blocking');
      expect([third.status, `${third.out}${third.err}`.includes('REVIEW_STOPPED')]).toEqual([3, true]);
      fixed('specialist-batched', 2);
      expect(f.ship()).toEqual({ step: 'landed', err: '' });
    }, 120_000);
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
      expect(h.stops).toEqual(['2']);
      expect(fs.readFileSync(m.merged, 'utf8')).toContain('the export loses every row');
      expect(await runPass(h, { base: 'main', out, pass: 'p1', stage: 'voices' })).toContain('NEXT: judge the voices');
      expect(h.creates.map(c => c.title)).toEqual(['ship p1 red-team', 'ship p1 outside-voice']);
    }, 180_000);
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
    for (const answered of [true, false]) test(`keeps a removed reader's critical open ${answered ? 'until the red team reads the fix' : 'when the red team reports it again'}`, () => {
      const f = fixture({ 'worker.ts': 'export const size = 1;\n' });
      f.review(1, { also: olderSet, answer: ['specialist-batched'], says: { 'specialist-batched': [{ line: 1, text: 'Loses every row' }] } });
      expect(f.ship().step).not.toBe('landed');
      f.commit('worker.ts', 'export const size = 2;\n');
      const p = f.review(2, { plan: ['--fixed-blocking'], ...(answered ? {} : { says: { 'red-team': [{ line: 1, text: 'Still loses every row' }] } }) });
      expect(p.planned).toEqual(BOTH);
      expect(p.brief('red-team')).toContain('`worker.ts:1:data`');
      const s = f.ship();
      if (answered) expect(s).toEqual({ step: 'landed', err: '' });
      else expect(s.step).not.toBe('landed');
    }, 180_000);
  });
});
