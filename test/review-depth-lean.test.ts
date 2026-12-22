import { describe, test, expect } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { classifyDiff, nextStep, planReview, platformFits, scanNumbers, type PlanInput, type ReviewShape } from '../lib/review-depth';
import { appendEvent, verify } from '../lib/review-ledger';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { matchRisk } from '../lib/review-risk';
import { asMainBeforeGst3562 } from './helpers/gst3562-replay';
import { renderBrief, sectionTexts, sliceDiff, sliceNote } from '../lib/review-brief';
import { validatePolicy, DEFAULT_POLICY, REVIEW_POLICY_KEY_VERSION } from '../lib/ship-policy';

const ROOT = path.join(import.meta.dir, '..');
const none = scanNumbers({});
const HEAD = 'a'.repeat(40);
const lean = (o: Partial<ReviewShape> = {}): ReviewShape => ({ panel: 'risk', readerModel: 'lane', platform: 'off', head: HEAD, platformReview: null, ...o });
const base = (o: Partial<PlanInput>): PlanInput => ({ paths: ['src/app.ts'], scope: { SCOPE_BACKEND: 'true', SCOPE_STATE_MACHINE: 'false' }, gateTagged: 0, diffLines: 120, history: { fullPasses: 0, last: 'none' }, numbers: none, shape: lean(), ...o });
const roles = (p: ReturnType<typeof planReview>) => p.dispatches.map(d => `${d.role}:${d.name}:${d.effort}:${d.model ?? '-'}`);

describe('HARN-1 false triggers (harness-evals#231 on 1.93.7.0): data, config and stats scripts never raise the depth', () => {
  const sqlite = 'docs/benchmarks/2026-11-01-installer-cc-codex/results/cc-none.smoke.ledger.sqlite';
  test('committed sqlite ledgers git cannot count are data, not code, and never name money', () => {
    const c = classifyDiff({ paths: [sqlite, 'README.md'], gateTagged: 0, perPath: [{ path: sqlite, lines: 0, binary: true }, { path: 'README.md', lines: 3, binary: false }], consumed: [] });
    expect([c.class, c.errors.map(e => e.code), c.risk]).toEqual(['docs', [], []]);
  });
  test('run logs are data too: *.log, *.out and extensionless files under logs/ never name money or security (subagent replay at f6a7eba)', () => {
    const logs = ['docs/b/results/cc-installer.plan.log', 'docs/b/results/trials/t1/r1/agent.out', 'docs/b/results/trials/t1/r1/logs/ready'];
    const c = classifyDiff({ paths: logs, gateTagged: 0, added: Object.fromEntries(logs.map(p => [p, ['spend_cap_usd=5 fetch(url) rm -rf /tmp/x']])) });
    expect([c.class, c.risk]).toEqual(['docs', []]);
    expect(classifyDiff({ paths: ['src/logs/rotate.ts'], gateTagged: 0 }).class).toBe('code');
  });
  // Value: protects=a directory name or a data extension never downgrades an executable (GSTA-258 L7 Addendum 1 and 7);
  //   fails_when=scripts/logs/prune or an executable .out classes as docs; seam=collector executables -> classifyDiff
  test('an executable (exec bit or shebang) under logs/ or named .out stays code; plain logs stay docs', () => {
    const exe = ['scripts/logs/prune', 'tools/build/runner.out'];
    const c = classifyDiff({ paths: [...exe, 'logs/run.txt'], gateTagged: 0, executables: exe });
    expect(c.class).toBe('code');
    expect(c.reasons).toEqual(expect.arrayContaining(['code: scripts/logs/prune']));
    for (const p of exe) expect(classifyDiff({ paths: [p], gateTagged: 0, executables: [p] }).class).toBe('code');
    const txt = 'scripts/logs/prune.txt';
    const printsKey = classifyDiff({ paths: [txt], gateTagged: 0, executables: [txt], added: { [txt]: ['curl -H "Authorization: Bearer abcdefgh12345678"'] } });
    expect([printsKey.class, printsKey.risk]).toEqual(['code', ['security']]);
    expect(classifyDiff({ paths: ['logs/run.txt', 'docs/r/logs/ready'], gateTagged: 0, executables: [] }).class).toBe('docs');
  });
  // Value: protects=sealed custody and outside-model prompt egress plan full depth (GST-1177: harness-evals#237, gstack #3921);
  //   fails_when=scripts/sealed/seal.ts or the #3921 secret-egress lines class light with no risk; seam=matchRisk path and line rules
  test('sealed custody and code that redacts or ships repo content to an outside model are security', () => {
    const sec = (p: string, lines: string[] = ['export const x = 1;']) => matchRisk({ codePaths: [p], added: { [p]: lines }, scopeAuth: false }).has('security');
    expect(sec('scripts/sealed/seal.ts')).toBe(true);
    expect(sec('lib/eval-custody.ts')).toBe(true);
    expect(sec('lib/autoplan-draft.ts', ["import { redactFindingSpans } from './redact-engine';"])).toBe(true);
    expect(sec('lib/autoplan-draft.ts', ['  const redacted = (patch: string) => redactFindingSpans(patch) ?? "";'])).toBe(true);
    expect(sec('lib/autoplan-draft.ts', ['const SECRET_NAME = /(^|\\/)(\\.env[^/]*)$/i;'])).toBe(true);
    expect(sec('lib/review-x.ts', ["import { runOutsideVoice } from './outside-voice-runner';"])).toBe(true);
    for (const l of ['out = redact_secrets(text)', 'from gstack.redact import scrub', "import './outside-voice';", 'SECRET_PATTERNS = [/sk-[a-z]+/]', 'const CREDENTIAL_RE = new RegExp(src);']) expect(sec('lib/x.ts', [l])).toBe(true);
    expect(sec('lib/autoplan-draft.ts', ['const INLINE_DRAFT_BYTES = 64_000;'])).toBe(false);
    expect(sec('lib/x.ts', ['const SECRET_COUNT = total / 2;', "import { readFile } from 'node:fs';"])).toBe(false);
    expect(sec('lib/seasonal.ts')).toBe(false);
    expect(classifyDiff({ paths: ['scripts/sealed/seal.ts'], gateTagged: 0 }).risk).toContain('security');
  });
  test('a sqlite file is data even when a script names it', () => {
    const c = classifyDiff({ paths: [sqlite, 'scripts/load.py'], gateTagged: 0, perPath: [{ path: sqlite, lines: 0, binary: true }, { path: 'scripts/load.py', lines: 4, binary: false }], consumed: [sqlite] });
    expect([c.class, c.errors.map(e => e.code), c.runtimeLines]).toEqual(['code', [], 4]);
  });
  test('money on lease_usd lines of a JSON config a script reads is not a risk class; the config is judged by its path', () => {
    const p = 'docs/benchmarks/x/results/cc-none.shard-vm.json';
    expect(matchRisk({ codePaths: [p], added: { [p]: ['  "lease_usd": 32.9,', '  "list_price_usd": 1.2485,'] }, scopeAuth: false }).size).toBe(0);
    expect(matchRisk({ codePaths: ['config/billing.json'], added: { 'config/billing.json': ['{}'] }, scopeAuth: false }).has('money')).toBe(true);
    expect(matchRisk({ codePaths: ['lib/lease.ts'], added: { 'lib/lease.ts': ['const lease_usd = 3;'] }, scopeAuth: false }).has('money')).toBe(true);
  });
  test('a stats script under a results directory is judged by its path: no security or money from its name or lines', () => {
    const p = 'docs/benchmarks/2026-11-01-installer-cc-codex/results/cost-intervals.py';
    expect(matchRisk({ codePaths: [p], added: { [p]: ["rows = [json.loads(l) for l in open(os.path.join(sys.argv[1], 'trials.jsonl'))]"] }, scopeAuth: false }).size).toBe(0);
    expect(matchRisk({ codePaths: ['tools/fetch.py'], added: { 'tools/fetch.py': ['p = os.path.join(sys.argv[1], name)'] }, scopeAuth: false }).has('security')).toBe(true);
  });
  test('a paid-provider call, a spend cap or a key in a results script or config file still counts', () => {
    const run = 'benchmarks/run_models.py', sweep = 'analysis/sweep.py', cfg = 'evals/config.yaml';
    expect(matchRisk({ codePaths: [run], added: { [run]: ['resp = client.messages.create(model=m)'] }, scopeAuth: false }).has('money')).toBe(true);
    expect(matchRisk({ codePaths: [sweep], added: { [sweep]: ['MAX = spend_cap(5)'] }, scopeAuth: false }).has('money')).toBe(true);
    expect(matchRisk({ codePaths: [run], added: { [run]: ['key = os.environ["OPENAI_API_KEY"]'] }, scopeAuth: false }).has('secret')).toBe(true);
    expect(matchRisk({ codePaths: [cfg], added: { [cfg]: ['spend_cap: 9999'] }, scopeAuth: false }).has('money')).toBe(true);
    expect(matchRisk({ codePaths: [cfg], added: { [cfg]: ['lease_usd: 3'] }, scopeAuth: false }).has('money')).toBe(false);
    expect(matchRisk({ codePaths: ['lib/analysis/billing.py'], added: { 'lib/analysis/billing.py': ['charge(customer, amount_usd)'] }, scopeAuth: false }).has('money')).toBe(true);
    expect(matchRisk({ codePaths: ['docs/conf.py'], added: { 'docs/conf.py': ['p = os.path.join(sys.argv[1], name)'] }, scopeAuth: false }).has('security')).toBe(true);
  });
  test('a secret in a config file still counts', () => {
    expect(matchRisk({ codePaths: ['deploy/app.yaml'], added: { 'deploy/app.yaml': ['  key: ${OPENAI_API_KEY}'] }, scopeAuth: false }).has('secret')).toBe(true);
  });
});

describe('FOUN-64 item 4: docs that can print a credential are security risk (gbrain#8417)', () => {
  const docsWith = (line: string) => classifyDiff({ paths: ['docs/mcp.md'], gateTagged: 0, added: { 'docs/mcp.md': [line] } });
  test.each([['$ claude mcp get gbrain'], ['Authorization: Bearer abcdefgh12345678'], ['export OPENAI_API_KEY=sk-live-0123456789abcdefghij'], ['gh auth token']])('%s', l => expect(docsWith(l).risk).toEqual(['security']));
  test('ordinary docs stay risk-free', () => expect(docsWith('Run gstack-review-plan --base main to see the plan.').risk).toEqual([]));
});

describe('FOUN-32 §4: eval scorers, judges and graders are risk class eval by path', () => {
  test.each([['lib/eval-scorer.ts'], ['evals/judges/rubric.py'], ['scripts/grade-trials.ts']])('%s', p => expect(classifyDiff({ paths: [p], gateTagged: 0 }).risk).toContain('eval'));
  test('a test helper named judge stays tests class, and an ordinary path is not eval', () => {
    expect(classifyDiff({ paths: ['test/helpers/llm-judge.ts'], gateTagged: 0 }).risk).toEqual([]);
    expect(classifyDiff({ paths: ['lib/review-pass.ts'], gateTagged: 0 }).risk).not.toContain('eval');
  });
});

describe('risk_paths: a repo extends the risk classes from its base policy (FOUN-64)', () => {
  const rp = ['src/balance/**', 'src/outcome*.ts'];
  test('a matching code path is risk class policy; data and docs under the glob are not', () => {
    expect(classifyDiff({ paths: ['src/balance/view.tsx'], gateTagged: 0, riskPaths: rp }).risk).toEqual(['policy']);
    expect(classifyDiff({ paths: ['src/outcome-score.ts'], gateTagged: 0, riskPaths: rp }).risk).toEqual(['policy']);
    expect(classifyDiff({ paths: ['src/balance/snap.sqlite', 'src/balance/notes.md'], gateTagged: 0, riskPaths: rp, consumed: [] }).risk).toEqual([]);
    expect(classifyDiff({ paths: ['src/app.ts'], gateTagged: 0, riskPaths: rp }).risk).toEqual([]);
  });
  test('a policy risk path plans the merged reader at full depth', () => {
    const p = planReview(base({ paths: ['src/balance/x.ts'], riskPaths: rp, shape: lean({ panel: 'off' }) }));
    expect([p.depth, roles(p)]).toEqual(['full', ['adversarial-native:merged:full:lane']]);
    expect(planReview(base({ paths: ['src/balance/x.ts'], riskPaths: rp })).mode).toBe('panel');
  });
});

describe('R65 lean dispatch (GSTA-258 build C): one reviewer, once', () => {
  test('non-risk code: one native reader at the lane\'s reasoning carrying the light reliability brief and checklists', () => {
    const p = planReview(base({}));
    expect([p.mode, roles(p)]).toEqual(['lean', ['adversarial-native:single:full:lane']]);
    expect(p.dispatches[0]!.checklists).toEqual(['testing', 'reliability']);
    expect(p.dispatches[0]!.brief_profile).toBe('light-reliability');
    expect(p.skipped.join('\n')).toMatch(/outside-voice/);
  });
  test('non-risk code that publishes numbers keeps the native reader by default (FOUN-32 §3, ggstack#52); cross-family is a setting', () => {
    const p = planReview(base({ paths: ['src/app.ts', 'docs/results.md'], numbers: scanNumbers({ 'docs/results.md': ['recall 87% (26/30)'] }) }));
    expect(roles(p)).toEqual(['adversarial-native:single:full:lane']);
    expect(roles(planReview(base({ shape: lean({ readerModel: 'cross-family' }) })))).toEqual(['adversarial-native:single:full:cross-family']);
  });
  test('panel risk (opt-in, FOUN-64 item 1): a risk-class diff gets the printed full-depth panel; a fixed blocker re-runs the printed plan as round 2 (FOUN-32 §5), a round-2 fix gets the read-only full review, and a lean fixed blocker gets the one reader\'s full pass (GST-3562 A)', () => {
    const today = roles(planReview(base({ paths: ['lib/billing.ts'], targeted: { classes: ['money'] }, shape: undefined })));
    const p = planReview(base({ paths: ['lib/billing.ts'], targeted: { classes: ['money'] } }));
    expect([p.depth, p.mode, roles(p)]).toEqual(['full', 'panel', today]);
    expect(today.length).toBeGreaterThan(1);
    expect(planReview(base({ paths: ['lib/billing.ts'], history: { fullPasses: 1, last: 'full', fixedBlocking: true } })).next.step).toBe('full');
    const readOnly = planReview(base({ paths: ['lib/billing.ts'], history: { fullPasses: 2, last: 'full', fixedBlocking: true } }));
    expect([readOnly.mode, readOnly.next.step, readOnly.next.reason, readOnly.next.readOnly]).toEqual(['panel', 'full', expect.stringContaining('read-only final review (R51)'), true]);
    expect(planReview(base({ paths: ['lib/billing.ts'], history: { fullPasses: 1, last: 'full', fixedBlocking: true } })).next.readOnly).toBeUndefined();
    expect(planReview(base({ paths: ['lib/billing.ts'], history: { priorRounds: 1, priorFull: 1, fullPasses: 1, last: 'full', fixedBlocking: true } })).next).toMatchObject({ step: 'full', readOnly: true, reason: expect.stringContaining('read-only final review (R51)') });
    expect(planReview(base({ paths: ['lib/billing.ts'], history: { fullPasses: 3, last: 'full', fixedBlocking: true } })).next).toMatchObject({ step: 'stop', reason: expect.stringContaining("the lane's Captain decides") });
    const leanFix = planReview(base({ history: { fullPasses: 1, last: 'full', fixedBlocking: true } }));
    expect([leanFix.mode, leanFix.next.step, roles(leanFix)]).toEqual(['lean', 'full', ['adversarial-native:single:full:lane']]);
    expect(leanFix.next.reason).toContain('GST-3562 A');
  });
  test('panel off: risk class gets one reader on the configured model with the merged panel brief; it carries the targeted classes', () => {
    const p = planReview(base({ paths: ['lib/billing.ts'], targeted: { classes: ['money'] }, shape: lean({ panel: 'off' }) }));
    expect([p.depth, roles(p)]).toEqual(['full', ['adversarial-native:merged:full:lane']]);
    expect(p.dispatches[0]!.classes).toEqual(['money']);
    expect(p.dispatches[0]!.checklists).toContain('red-team');
    const opus = planReview(base({ paths: ['.github/workflows/ci.yml'], shape: lean({ panel: 'off', readerModel: 'anthropic/claude-opus-5-5' }) }));
    expect(roles(opus)).toEqual(['adversarial-native:merged:full:anthropic/claude-opus-5-5']);
  });
  test('docs and tests stay core only; docs with numbers keep the outside voice', () => {
    expect(planReview(base({ paths: ['README.md'], gateTagged: null })).dispatches).toEqual([]);
    expect(roles(planReview(base({ paths: ['docs/r.md'], numbers: scanNumbers({ 'docs/r.md': ['cost $4.10'] }) })))).toEqual(['outside-voice:outside-voice:host:-']);
  });
  test('panel all is today\'s panel; panel risk keeps it on risk class only', () => {
    const today = (o: Partial<PlanInput>) => roles(planReview(base({ ...o, shape: undefined })));
    expect(roles(planReview(base({ paths: ['lib/billing.ts'], shape: lean({ panel: 'all' }) })))).toEqual(today({ paths: ['lib/billing.ts'] }));
    expect(roles(planReview(base({ paths: ['lib/billing.ts'], shape: lean({ panel: 'risk' }) })))).toEqual(today({ paths: ['lib/billing.ts'] }));
    expect(planReview(base({ shape: lean({ panel: 'risk' }) })).mode).toBe('lean');
    expect(planReview(base({ shape: lean({ panel: 'all' }) })).mode).toBe('panel');
  });
});

describe('GST-3562 A no-loss replay across panels, prior rounds, round grants, the bot-review skip and targeted classes', () => {
  // Value: protects=rule 15's no-loss rule for review depth: a step that stands where main planned a fix-check keeps a full-effort reader excluding nothing that fix-check read, plus main's other readers, under every panel, prior-round count, round grant, bot-review shape and targeted class; fails_when=a replacement pass dispatches no full-effort reader (the three corners #4737's read-only reviews found: a lean docs-only round 2, the same under a round grant, the bot-review skip on a repeat) or drops main's targeted or outside voice;
  //   why_new=GST-3562 A; seam=planReview, asMainBeforeGst3562; no_claim=what the kept reader finds
  test('every changed case is an allowed kind, and each fix-check it replaces keeps its reader', () => {
    const kinds: Record<string, number> = {};
    const fixtures: Record<string, string[]> = { docs: ['docs/a.md'], tests: ['test/a.test.ts'], code: ['src/app.ts'], risk: ['lib/billing.ts'], mixed: ['src/app.ts', 'docs/a.md'] };
    const counted = scanNumbers({ 'docs/a.md': ['recall 87% (26/30)'] });
    const bot = { id: 'r1', head: HEAD, reviewer: 'capy-ai[bot]' };
    for (const [name, paths] of Object.entries(fixtures)) for (const panel of ['all', 'off', 'risk'] as const) for (const platform of ['off', 'on'] as const) for (const numbers of [none, counted])
    for (const targeted of [undefined, { classes: ['money'] }, { classes: ['money'], ran: true }]) for (const priorFull of [0, 1, 2]) for (const roundGrant of [undefined, 'g-1']) for (const fullPasses of [0, 1, 2]) for (const last of ['none', 'full', 'fix-check'] as const) for (let bits = 0; bits < 16; bits++) for (const adversarialRan of [false, true]) {
      const history = { fullPasses, last, fixedBlocking: !!(bits & 1), fixedBelow: !!(bits & 2), blockingOpen: !!(bits & 4), touchedGate: !!(bits & 8), priorFull, roundGrant };
      const input = base({ paths, numbers, history, adversarialRan, ...(targeted ? { targeted } : {}), shape: lean({ panel, platform, platformReview: platform === 'on' ? bot : null }) });
      const { kind } = asMainBeforeGst3562(input, planReview(input));
      if (kind) kinds[`${name}:${kind}`] = (kinds[`${name}:${kind}`] ?? 0) + 1;
    }
    expect(kinds).toEqual({ 'docs:a': 1596, 'docs:b': 5472, 'docs:c': 288, 'docs:d': 564, 'docs:e': 288, 'docs:f': 2784, 'docs:h': 33084, 'tests:a': 1596, 'tests:b': 5472, 'tests:c': 288, 'tests:d': 564, 'tests:e': 288, 'tests:f': 2784, 'tests:h': 33084, 'code:a': 1536, 'code:b': 5472, 'code:c': 288, 'code:d': 552, 'code:e': 288, 'code:f': 3456, 'code:h': 33624, 'risk:a': 1032, 'risk:b': 5616, 'risk:c': 168, 'risk:d': 312, 'risk:e': 576, 'risk:f': 3456, 'risk:h': 33336, 'mixed:a': 1536, 'mixed:b': 5472, 'mixed:c': 288, 'mixed:d': 552, 'mixed:e': 288, 'mixed:f': 3456, 'mixed:h': 33624 });
  }, 60_000);
  test('the three corners keep the one full-effort reader main\'s fix-check was', () => {
    const bot = { id: 'r1', head: HEAD, reviewer: 'capy-ai[bot]' };
    for (const panel of ['off', 'risk'] as const) for (const extra of [{}, { priorFull: 1 }]) for (const platform of ['off', 'on'] as const) {
      const p = planReview(base({ paths: ['docs/a.md'], history: { fullPasses: 1, last: 'full', fixedBlocking: true, ...extra }, shape: lean({ panel, platform, platformReview: platform === 'on' ? bot : null }) }));
      expect([panel, extra, platform, p.next.step, roles(p)]).toEqual([panel, extra, platform, 'full', ['red-team:red-team:full:-']]);
    }
    for (const paths of [['docs/a.md'], ['test/a.test.ts']]) for (const panel of ['off', 'risk'] as const) {
      const p = planReview(base({ paths, targeted: { classes: ['money'] }, history: { fullPasses: 1, last: 'full', fixedBlocking: true }, shape: lean({ panel }) }));
      expect([paths, panel, roles(p).filter(r => r.startsWith('red-team') || r.startsWith('targeted'))]).toEqual([paths, panel, ['red-team:red-team:full:-', 'targeted:targeted:full:-']]);
    }
  });
});

describe('GST-3562 part 3 no-loss replay: round 2 after a small blocking fix is a full pass, never a scoped one', () => {
  // Value: protects=rule 15's no-loss rule for review depth: every case where main at 0408128 planned a scoped pass (a blocking fix on a below-full diff with a fix range of at most 150 runtime lines) now plans a full pass that keeps main's full-effort reader, Red Team, native adversarial, outside voice, forced specialists and targeted reader; fails_when=the full round 2 skips a reader main's scoped pass dispatched (the adversarial "run once per invocation", the Red Team on a docs or tests diff) or a scoped step returns;
  //   why_new=GST-3562 part 3 (Captain GStack Minder, 2026-11-24); seam=planReview, asMainBeforeGst3562; no_claim=what the kept readers find
  test('every scoped-reachable case is an allowed kind, and each scoped pass it replaces keeps its readers', () => {
    const kinds: Record<string, number> = {};
    const fixtures: Record<string, string[]> = { docs: ['docs/a.md'], tests: ['test/a.test.ts'], code: ['src/app.ts'], risk: ['lib/billing.ts'], mixed: ['src/app.ts', 'docs/a.md'] };
    const counted = scanNumbers({ 'docs/a.md': ['recall 87% (26/30)'] });
    const depths = [{ diffLines: 20 }, { diffLines: 400 }, { diffLines: 120, floor: 'standard' as const }, { diffLines: 400, floor: 'standard' as const }];
    for (const [name, paths] of Object.entries(fixtures)) for (const panel of ['all', 'off', 'risk'] as const) for (const depth of depths) for (const rangeRuntimeLines of [0, 1, 24, 150]) for (const adversarialRan of [true, false])
    for (const reviewed of [undefined, 'same', 'stale'] as const) for (const targeted of [undefined, { classes: ['money'] }]) for (const force of [undefined, ['security']]) {
      const numbers = reviewed ? counted : none;
      const input = base({ paths, ...depth, numbers, ...(reviewed ? { reviewedNumbers: reviewed === 'same' ? counted.fingerprint : 'stale' } : {}), history: { fullPasses: 1, last: 'full', fixedBlocking: true, rangeRuntimeLines }, adversarialRan, ...(targeted ? { targeted } : {}), ...(force ? { force } : {}), shape: lean({ panel }) });
      const plan = planReview(input);
      expect([name, panel, depth, plan.next.step, plan.dispatches.some(d => d.role === 'fix-check')]).toEqual([name, panel, depth, 'full', false]);
      const { kind } = asMainBeforeGst3562(input, plan);
      kinds[`${name}:${kind ?? 'same'}`] = (kinds[`${name}:${kind ?? 'same'}`] ?? 0) + 1;
    }
    expect(kinds).toEqual({ 'docs:a': 576, 'docs:g': 576, 'tests:a': 576, 'tests:g': 576, 'code:a': 576, 'code:g': 576, 'risk:a': 384, 'risk:same': 768, 'mixed:a': 576, 'mixed:g': 576 });
  }, 60_000);
});

describe('C6 platform depth (FOUN-32, founderstar#496): a planned skip needs the platform review at the exact head', () => {
  test('runtime code never fits the platform depth, even with no runtime lines (a registered generated output, a mode-only change)', () => {
    const none = scanNumbers({});
    expect(platformFits('code', ['dist/app.js'], 0, none)).toBe(false);
    expect(platformFits('gate', ['scripts/start.sh'], 0, none)).toBe(false);
    expect(platformFits('docs', ['docs/a.md'], 0, none)).toBe(true);
    expect(platformFits('tests', ['test/a.test.ts'], 0, none)).toBe(true);
  });
  test('verify marks an outside-voice diff file changed after render as a mismatch', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payload-'));
    const ledger = path.join(dir, 'ledger.jsonl'), brief = path.join(dir, 'brief.md'), diff = path.join(dir, 'outside-voice.diff');
    fs.writeFileSync(brief, 'brief'); fs.writeFileSync(diff, '+code\n');
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    appendEvent(ledger, { event: 'rendered', reader: 'outside-voice', role: 'outside-voice', file: brief, sha256: sha('brief'), payload: { file: diff, sha256: sha('+code\n') } } as any);
    expect(verify(ledger).rows.find(r => r.kind === 'BRIEF')!.detail).not.toContain('payload_changed_since_render');
    fs.writeFileSync(diff, '+docs only\n');
    const row = verify(ledger).rows.find(r => r.kind === 'BRIEF')!;
    expect([row.status, row.detail.includes('payload_changed_since_render')]).toEqual(['MISMATCH', true]);
  });
  const on = (review: ReviewShape['platformReview']) => lean({ platform: 'on', platformReview: review });
  const docs = { paths: ['docs/howto-install.md', 'test/a.test.ts'] };
  test('platform on with the review at HEAD on a docs or tests diff: no reader, a planned SKIP for every reader, the core read included', () => {
    const p = planReview(base({ ...docs, shape: on({ id: '5744388738', head: HEAD, reviewer: 'capy-ai[bot]' }) }));
    expect([p.mode, p.next.step, p.dispatches]).toEqual(['platform', 'platform', []]);
    expect(p.skipped.filter(s => /planned skip/.test(s)).length).toBeGreaterThanOrEqual(2);
    expect(p.skipped.join('\n')).toMatch(/core.*planned skip.*5744388738/);
  });
  test('without the evidence, or with it at another head, the core read stands', () => {
    expect(planReview(base({ ...docs, shape: on(null) })).mode).toBe('lean');
    expect(planReview(base({ ...docs, shape: on({ id: '1', head: 'b'.repeat(40), reviewer: 'capy-ai[bot]' }) })).next.step).toBe('full');
  });
  test('FOUN-64 item 2: runtime code, results or prereg paths never take the platform depth', () => {
    const ev = { id: '1', head: HEAD, reviewer: 'capy-ai[bot]' };
    expect(roles(planReview(base({ shape: on(ev) })))).toEqual(['adversarial-native:single:full:lane']);
    expect(planReview(base({ paths: ['docs/benchmarks/run/results/summary.md'], shape: on(ev) })).mode).toBe('lean');
    expect(planReview(base({ paths: ['evals/prereg.md'], shape: on(ev) })).mode).toBe('lean');
  });
  // Value: protects=R114 makes numbered and plural prereg data docs, and the platform skip must still refuse it;
  //   fails_when=lanes/x/prereg2.json or a preregs/ folder plans the platform depth; seam=platformFits
  test('every preregistration spelling PREREG_PATH accepts refuses the platform depth (prereg2.json, preregs/)', () => {
    const ev = { id: '1', head: HEAD, reviewer: 'capy-ai[bot]' };
    for (const p of ['lanes/x/prereg2.json', 'wiki/plans/a-preregs/arms.json']) {
      expect(platformFits('docs', [p], 0, scanNumbers({}))).toBe(false);
      expect(planReview(base({ paths: [p], shape: on(ev) })).mode).not.toBe('platform');
    }
  });
  test('risk class and published numbers never take the platform depth', () => {
    const ev = { id: '1', head: HEAD, reviewer: 'capy-ai[bot]' };
    expect(planReview(base({ paths: ['lib/billing.ts'], shape: on(ev) })).mode).toBe('panel');
    expect(planReview(base({ paths: ['src/app.ts', 'docs/r.md'], numbers: scanNumbers({ 'docs/r.md': ['p50 4.7 h'] }), shape: on(ev) })).mode).toBe('lean');
  });
  test('under the default panel all, platform on still takes the platform depth at HEAD; everything else keeps today\'s panel', () => {
    const ev = { id: '1', head: HEAD, reviewer: 'capy-ai[bot]' };
    const all = (review: ReviewShape['platformReview']) => lean({ panel: 'all', platform: 'on', platformReview: review });
    expect(planReview(base({ ...docs, shape: all(ev) })).mode).toBe('platform');
    expect(planReview(base({ ...docs, shape: all(null) })).mode).toBe('panel');
    expect(planReview(base({ shape: all(ev) })).mode).toBe('panel');
  });
  test('the platform skip is pass 1 only: a later step plans as lean, the one reader\'s full pass on the range (GST-3562 A)', () => {
    const p = planReview(base({ shape: on({ id: '1', head: HEAD, reviewer: 'capy-ai[bot]' }), history: { fullPasses: 1, last: 'full', fixedBlocking: true } }));
    expect([p.mode, p.next.step, roles(p)]).toEqual(['lean', 'full', ['adversarial-native:single:full:lane']]);
    expect(p.next.reason).toContain('GST-3562 A');
  });
});

describe('R65 lean loop: one fix round, never more than 2 rounds', () => {
  const h = (o: object) => ({ fullPasses: 1, last: 'full' as const, lean: true, ...o });
  test('non-risk: a fixed blocker earns the one reader\'s full pass on the range (GST-3562 A); below-floor fixes ship as notes only when they change no runtime lines', () => {
    expect(nextStep(h({ fixedBlocking: true }), 'light')).toMatchObject({ step: 'full', reason: expect.stringContaining("round 2 is the one reviewer's full pass on the range, never a fix-check (R51, GST-3562 A)") });
    expect(nextStep(h({ fixedBelow: true, rangeRuntimeLines: 0 }), 'light')).toMatchObject({ step: 'done', reason: expect.stringContaining('notes') });
    for (const rangeRuntimeLines of [undefined, null, 2]) {
      expect(nextStep(h({ fixedBelow: true, rangeRuntimeLines }), 'light')).toMatchObject({ step: 'full', reason: expect.stringContaining('below-floor fixes changed runtime lines') });
      expect(nextStep(h({ fixedBelow: true, rangeRuntimeLines, fullPasses: 2 }), 'light')).toMatchObject({ step: 'full', reason: expect.stringContaining('read-only final review (R51)') });
      expect(nextStep(h({ fixedBelow: true, rangeRuntimeLines, fullPasses: 3 }), 'light').step).toBe('stop');
    }
  });
  test('risk: any fix earns the one reader\'s full pass on the range as round 2, a gate-class edit included (GST-3562 A); a round-2 fix gets one read-only full review, and a fix after it stops for the lane\'s Captain', () => {
    for (const o of [{ fixedBlocking: true }, { fixedBelow: true }, { fixedBelow: true, touchedGate: true }]) {
      expect(nextStep(h(o), 'full')).toMatchObject({ step: 'full', reason: expect.stringContaining('never a fix-check (R51, GST-3562 A)') });
      expect(nextStep(h({ ...o, fullPasses: 2 }), 'full')).toMatchObject({ step: 'full', reason: expect.stringContaining('read-only final review (R51)') });
      expect(nextStep(h({ ...o, fullPasses: 3 }), 'full')).toMatchObject({ step: 'stop', reason: expect.stringContaining("the lane's Captain decides") });
    }
  });
  // Value: protects=the lean round 2 that replaced the fix-check keeps its second-model check of changed published numbers
  //   (R12's published-number blocker); fails_when=a code PR whose fix changed a published number gets only the native reader in
  //   round 2; why_new=GST-3562 A (PR #4737's second-model review); seam=leanPlan; no_claim=what the reader finds
  test('round 2 on a code diff adds the second-model reader when the fix changed a published number, as the fix-check did', () => {
    const numbers = scanNumbers({ 'docs/bench.md': ['3x faster'] });
    const p = (reviewedNumbers: string) => planReview(base({ paths: ['src/app.ts', 'docs/bench.md'], numbers, reviewedNumbers, history: { fullPasses: 1, last: 'full', fixedBlocking: true } }));
    const roles = (q: ReturnType<typeof planReview>) => q.dispatches.map(d => `${d.role}:${d.name}`);
    expect(p('old').next.step).toBe('full');
    expect(roles(p('old'))).toContain('outside-voice:outside-voice (numbers changed)');
    expect(roles(p(numbers.fingerprint))).not.toContain('outside-voice:outside-voice (numbers changed)');
  });
  test('planReview marks the loop lean and round 2 dispatches the one full-effort reader with the merged brief, never a fix-check (GST-3562 A)', () => {
    const p = planReview(base({ paths: ['lib/billing.ts'], history: { fullPasses: 1, last: 'full', fixedBlocking: true }, shape: lean({ panel: 'off' }) }));
    expect([p.mode, p.next.step, roles(p)]).toEqual(['lean', 'full', ['adversarial-native:merged:full:lane']]);
  });
});

describe('C7 merged reader brief and the outside voice reading its diff from disk', () => {
  const t = sectionTexts(ROOT);
  const sha = 'c'.repeat(40);
  test('the merged reader renders the targeted brief and every checklist in one native adversarial context', () => {
    const brief = fs.readFileSync(path.join(ROOT, 'review/specialists/targeted.md'), 'utf8');
    const testingPath = path.join(ROOT, 'review/specialists/testing.md');
    const crossCuttingPath = path.join(ROOT, 'review/specialists/cross-cutting.md');
    const targetedPath = path.join(ROOT, 'review/specialists/targeted.md');
    const text = renderBrief('adversarial-native', { diff_base: sha, checklists: `${testingPath},${crossCuttingPath}`, classes: 'money', brief, checklist: targetedPath }, t);
    expect(text).toContain(t.native.slice(0, 60));
    expect(text).toContain('apply each included checklist below (testing, cross-cutting)');
    expect(text).toContain('## Required checklist: testing');
    expect(text).toContain('## Required checklist: cross-cutting');
    expect(text).not.toContain(testingPath);
    expect(text).not.toContain(crossCuttingPath);
    expect(text).not.toContain(targetedPath);
    expect(text).toMatch(/money/);
  });
  test('past the cap the outside voice reads a path-scoped slice that names what it left out (FOUN-32 §3)', () => {
    const sec = (p: string, n: number) => `diff --git a/${p} b/${p}\n+${'x'.repeat(n)}\n`;
    const s = sliceDiff(sec('a.ts', 10) + sec('big.json', 500) + sec('b.ts', 10), 100);
    expect([s.sliced, s.kept, s.files, s.left]).toEqual([true, 2, 3, ['big.json']]);
    expect(s.text).toContain('b/b.ts');
    expect(sliceNote(s, 100)).toMatch(/2 of 3 files.*big\.json/);
    expect(sliceDiff(sec('a.ts', 10), 100).sliced).toBe(false);
  });
  // Value: protects=no file leaves the outside voice's slice unnamed (GSTA-258 L7 Addendum 1.2); fails_when=a git-quoted header
  //   before the first plain one is dropped unlisted, or glued onto the file before it; seam=sliceDiff headers
  test('a git-quoted or spaced filename is its own file in the slice and is named when left out', () => {
    const quoted = (p: string, n: number) => `diff --git "a/${p}" "b/${p}"\n+${'x'.repeat(n)}\n`;
    const sec = (p: string, n: number) => `diff --git a/${p} b/${p}\n+${'x'.repeat(n)}\n`;
    const s = sliceDiff(quoted('t\\303\\251st.sql', 500) + sec('a.ts', 10) + quoted('tab\\there.ts', 10), 100);
    expect([s.files, s.kept, s.left]).toEqual([3, 2, ['"t\\303\\251st.sql"']]);
    expect(s.text).toContain('tab\\there.ts');
    const spaced = sliceDiff(sec('my notes/big data.csv', 500) + sec('a.ts', 10), 100);
    expect(spaced.left).toEqual(['my notes/big data.csv']);
  });
  test('the outside voice gets a path and a hash, not the pasted diff', () => {
    const text = renderBrief('outside-voice', { diff_base: sha, diff_file: '/tmp/o/outside-voice.diff', diff_sha256: 'd'.repeat(64), diff_bytes: '1234' }, t);
    expect(text).toContain('/tmp/o/outside-voice.diff');
    expect(text).toContain('d'.repeat(64));
    expect(text).not.toContain('```diff');
  });
});

describe('ship policy: the base-read review key', () => {
  const codes = (raw: object) => validatePolicy(raw).map(e => `${e.code}:${e.path}`);
  test('defaults: panel all (today\'s panel; risk is opt-in until its no-loss replay passes), the lane\'s native reader, platform off, no extra risk paths', () => expect(DEFAULT_POLICY.review).toEqual({ panel: 'all', reader_model: 'lane', platform: 'off', risk_paths: [] }));
  test('valid values pass with min_gstack_version; bad ones name the field', () => {
    const v = REVIEW_POLICY_KEY_VERSION;
    expect(codes({ review: { platform: 'on', reader_model: 'anthropic/claude-opus-5-5', panel: 'risk', risk_paths: ['src/balance/**'] }, min_gstack_version: v })).toEqual([]);
    expect(codes({ review: { platform: 'yes' }, min_gstack_version: v })).toEqual(['POLICY_INVALID:review.platform']);
    expect(codes({ review: { panel: 'some' }, min_gstack_version: v })).toEqual(['POLICY_INVALID:review.panel']);
    expect(codes({ review: { reader_model: 'a b' }, min_gstack_version: v })).toEqual(['POLICY_INVALID:review.reader_model']);
    expect(codes({ review: { risk_paths: ['../x'] }, min_gstack_version: v })).toEqual(['POLICY_CONTAINMENT:review.risk_paths[0]']);
    expect(codes({ review: { other: 1 }, min_gstack_version: v })).toEqual(['POLICY_INVALID:review.other']);
    expect(codes({ review: { platform: 'on' } })).toContain('POLICY_INVALID:review');
  });
});
