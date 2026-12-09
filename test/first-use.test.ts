/**
 * The first-use check (lib/first-use.ts, lib/first-use-message.ts, bin/gstack-first-use;
 * docs/first-use-check.md). Every owner, app, plan and build here is made up. Pins the
 * day-one table format both plan sources share (autoplan's ### Day one table and the
 * one-page day-one list), and the owner's quoted words each frozen row must cite, so a
 * change to lib/autoplan-owner-text.ts fails here rather than silently changing what the
 * check freezes. Runs under a temporary HOME, drive and record root, serves its links from
 * a local server, and proves the real drive is untouched.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as zlib from 'node:zlib';
import * as os from 'node:os';
import * as path from 'node:path';
import { DAY_ONE_COLUMNS, DAY_ONE_TITLES } from '../lib/autoplan-owner-text';
import { buildFingerprint, checkLinks, decide, freezeActions, modelFamily, ownerScore, plainLine, predict, probePrivateGitHubLink, readManifest, recordResult, recordRoot, recordVisualGate, startRun, type Fetcher, type GitHubLinkProbe, type ProbeCommandRunner } from '../lib/first-use';
import { checkPlaySpec, PLAY_PARTS, renderBrief, renderPlayMessage } from '../lib/first-use-message';
import { runLayout } from '../lib/first-use-layout';

const ROOT = path.resolve(import.meta.dir, '..');
const FIX = path.join(ROOT, 'test', 'fixtures', 'first-use');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'first-use-'));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const AUTOPLAN = fs.readFileSync(path.join(FIX, 'autoplan-plan.md'), 'utf8');
const ONE_PAGE = fs.readFileSync(path.join(FIX, 'one-page-plan.md'), 'utf8');
const PLAY = JSON.parse(fs.readFileSync(path.join(FIX, 'play.json'), 'utf8'));
const COMMIT = 'c0ffee'.padEnd(40, '0');
const BUILD = { platform: 'ios' as const, commit: COMMIT, testflight: '17' };
const PHONE_BUILD = '01KPHQ7Z3M8V2X5C9B4N6R1T0W';
const HOLDING = { build: 'TestFlight build 16', defects: 'the care card shows yesterday as the last watered date' };
const T0 = new Date('2026-11-18T10:00:00Z');
const ACTIONS = [
  'adds her first three plants by photo', 'sees which plant needs water today', 'marks a plant as watered', 'gets a reminder at 8am', "opens a plant's care card",
];
const STEPS = 8;
const CHECKER = 'openai/gpt-6.2-sol';
const TARGET = PLAY.target.name;
let n = 0;
const fresh = (name: string) => { const d = path.join(TMP, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const pngCrc32 = (buf: Buffer): number => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
};
const makePng = (width = 393, height = 852, tag = 'screen'): Buffer => {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(pngCrc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const raw = Buffer.alloc(height * (1 + width));
  raw[1] = tag.split('').reduce((a, ch) => (a + ch.charCodeAt(0)) & 0xff, 1);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
};
const sha256File = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const shot = (dir: string, name = 'shot.png', body = 'png bytes') => { const f = path.join(dir, name); fs.writeFileSync(f, body); return f; };
const realPng = (dir: string, name = 'screen.png', tag = 'screen') => { const f = path.join(dir, name); fs.writeFileSync(f, makePng(393, 852, tag)); return f; };
const passVisualGate = (r: { dir: string; work: string }, at: Date = T0) => {
  const read = readManifest(r.dir);
  if ('error' in read) throw new Error(read.error.detail);
  const imgFile = realPng(r.work, `vg-${++n}.png`, `vg-${n}`);
  const digest = sha256File(imgFile);
  const vg = recordVisualGate({
    dir: r.dir,
    baseDir: r.work,
    now: at,
    input: {
      build_fingerprint: read.manifest.build.fingerprint,
      screenshots: [{ path: path.basename(imgFile), form_factor: 'iPhone 17 Pro (393x852)', screen: 'Today list' }],
      benchmarks: [{ source: 'appllama', app: 'Things 3', reference: 'appllama:things-3/today', notes: 'Matched typographic hierarchy and 44pt targets' }],
      judges: [
        { model: 'google/gemini-4-carbon', verdict: 'pass', summary: 'Clean visual hierarchy and native spacing', screenshot_sha256s: [digest] },
        { model: 'openai/gpt-6.2-astra', verdict: 'pass', summary: 'Zero layout, truncation, or taste defects', screenshot_sha256s: [digest] },
      ],
      findings: [],
    },
  });
  if ('error' in vg) throw new Error(vg.error.detail);
  return vg;
};
const playWith = (o: Record<string, unknown> = {}) => ({ ...PLAY, ...o });
/** The play spec with plain-http links, for the CLI tests, whose link checks go through a local proxy (HTTP_PROXY) instead of the internet. */
const viaProxy = (o: Record<string, unknown> = {}) => ({ ...PLAY, ...o, links: PLAY.links.map((l: { url: string }) => ({ ...l, url: l.url.replace(/^https:/, 'http:') })) });
const AS = { account: PLAY.account, device_class: 'ios' as const };
/** The fixture's task as a read, for the owner's real setup, where a write needs his approval. */
const READ_TASK = { ...PLAY.task, writes: 'none' };
const okFetch: Fetcher = async url => ({ status: url.endsWith('/account') ? 401 : 200 });
const start = (o: { plan?: string; play?: unknown; root?: string; checker?: string } = {}) => {
  const root = o.root ?? fresh('root'), work = fresh('work');
  const planPath = path.join(work, 'plan.md');
  fs.writeFileSync(planPath, o.plan ?? AUTOPLAN);
  const r = startRun({ root, app: 'plantpal', planPath, build: BUILD, phoneBuild: PHONE_BUILD, play: o.play ?? playWith(), holding: HOLDING, builder: 'anthropic/claude-opus-5-5', checker: o.checker ?? CHECKER, now: T0 });
  if ('error' in r) throw new Error(r.error.detail);
  return { ...r, planPath, work, root };
};
type Rec = { verdict?: string; line?: string; at?: Date; by?: string; account?: string; target?: string; evidence?: string; needsLookup?: string; notice?: string };
const rec = (r: { dir: string; work: string }, step: number, o: Rec = {}) => recordResult({ dir: r.dir, step, verdict: o.verdict ?? 'useful', line: o.line ?? `step ${step} does what she asked`,
  evidence: o.evidence ?? shot(r.work, `s${step}-${o.verdict ?? 'useful'}-${++n}.png`, `screen ${step}-${n}`), device: 'iPhone 17 Pro (cloud)', account: o.account ?? PLAY.account, target: o.target ?? TARGET,
  by: o.by ?? CHECKER, needsLookup: o.needsLookup, notice: o.notice, now: o.at ?? T0 });

/** A run on its own plan copy and record root, with every step useful and a prediction. */
function passedRun(o: { plan?: string } = {}) {
  const r = start(o);
  for (let s = 1; s <= STEPS; s++) { const x = rec(r, s); if ('error' in x) throw new Error(x.error.detail); }
  const p = predict({ dir: r.dir, score: '6', why: 'the reminder works but adding plants is slow', by: CHECKER, now: T0 });
  if ('error' in p) throw new Error(p.error.detail);
  passVisualGate(r, T0);
  return r;
}

describe('the day-one table and the owner quotes it cites (pinned)', () => {
  test('the parser this check reads keeps its titles and columns', () => {
    expect(DAY_ONE_TITLES).toEqual(['Day one', 'Day-one page', 'Day one page']);
    expect([...DAY_ONE_COLUMNS]).toEqual(['action', 'frequency', 'source', 'feature', 'route', 'first build', 'check']);
  });

  test('an autoplan plan and a one-page day-one list freeze the same five actions and quotes', () => {
    const a = freezeActions(AUTOPLAN), b = freezeActions(ONE_PAGE);
    if ('error' in a) throw new Error(a.error.detail);
    if ('error' in b) throw new Error(b.error.detail);
    expect(a.actions.map(x => x.action)).toEqual(ACTIONS);
    expect(b.actions).toEqual(a.actions);
    expect(b.quotes).toEqual(a.quotes);
    expect(b.rows_sha256).toBe(a.rows_sha256);
    expect(a.actions[3]).toEqual({ n: 4, action: 'gets a reminder at 8am', frequency: 'daily', feature: 'Morning reminder', route: 'notification', first_build: 'build 1', check: 'a notification arrives at 8:00 on the device', source: 'owner words 2', quote: 2 });
    expect(a.quotes[1]).toEqual({ n: 2, who: 'Ada Example, day 0', when: 'day 0', text: 'remind me every morning before work', line: 'does it' });
  });

  test('a sixth row marked assumed is not frozen; an assumed row in the first five refuses', () => {
    const assumed = AUTOPLAN.replace('| gets a reminder at 8am | daily | owner words 2 |', '| gets a reminder at 8am | daily | assumed |');
    expect(freezeActions(assumed)).toMatchObject({ error: { code: 'FIRST_USE_PLAN_UNREADY', detail: 'day-one row 4 is still marked assumed' } });
  });

  test('a row that cites no real quote refuses, so the five actions come from the owner\'s words', () => {
    const habit = AUTOPLAN.replace('| owner words 2 |', '| calendar habit |');
    expect(freezeActions(habit)).toMatchObject({ error: { code: 'FIRST_USE_PLAN_UNREADY', detail: expect.stringMatching(/^day-one row 4 cites none of the owner's quotes/) } });
    const ghost = AUTOPLAN.replace('| owner words 2 |', '| owner words 9 |');
    expect(freezeActions(ghost)).toMatchObject({ error: { detail: expect.stringMatching(/^day-one row 4 cites none/) } });
  });

  test('no Owner\'s words, a quote with no time or no line, or a bad line refuses', () => {
    const none = AUTOPLAN.replace(/### Owner's words[\s\S]*?### Day one/, '### Day one');
    expect(freezeActions(none)).toMatchObject({ error: { detail: expect.stringMatching(/^the plan has no ### Owner's words section/) } });
    const noLine = AUTOPLAN.replace('before work" → does it', 'before work"');
    expect(freezeActions(noLine)).toEqual({ error: { code: 'FIRST_USE_PLAN_UNREADY', detail: 'owner quote 2 needs a line (does it, choice or ruled out)' } });
    const noTime = AUTOPLAN.replace('- Ada Example, day 0: "remind', '- Ada Example: "remind');
    expect(freezeActions(noTime)).toEqual({ error: { code: 'FIRST_USE_PLAN_UNREADY', detail: 'owner quote 2 needs when it was said' } });
    const bad = AUTOPLAN.replace('before work" → does it', 'before work" → maybe later');
    expect(freezeActions(bad)).toMatchObject({ error: { detail: expect.stringContaining('bullet 2 has a line that is not does it, choice or ruled out') } });
  });

  test('editing or inserting a quote changes the frozen hash, even when the rows stay the same', () => {
    const a = freezeActions(AUTOPLAN), edited = freezeActions(AUTOPLAN.replace('before work', 'after breakfast'));
    const inserted = freezeActions(AUTOPLAN.replace('- Ada Example, day 0: "I keep', '- Ada Example, day 0: "I travel a lot" → does it\n- Ada Example, day 0: "I keep'));
    if ('error' in a || 'error' in edited) throw new Error('fixture did not freeze');
    expect(edited.rows_sha256).not.toBe(a.rows_sha256);
    expect('error' in inserted || inserted.rows_sha256 !== a.rows_sha256).toBe(true);
  });

  test('fewer than five rows, or an empty cell in the first five, refuses', () => {
    const four = ONE_PAGE.replace(/^\| opens a plant's care card .*\n/m, '');
    expect(freezeActions(four)).toEqual({ error: { code: 'FIRST_USE_PLAN_UNREADY', detail: 'the day-one table has 4 rows; the check needs 5' } });
    const blank = ONE_PAGE.replace('| Morning reminder | notification |', '| Morning reminder |  |');
    expect(freezeActions(blank)).toEqual({ error: { code: 'FIRST_USE_PLAN_UNREADY', detail: 'day-one row 4 has an empty cell; every column of the first 5 rows needs a value' } });
  });

  test('no table, a missing column or an empty table refuses', () => {
    expect(freezeActions('# A plan\n\nNo day one here.\n')).toEqual({ error: { code: 'FIRST_USE_PLAN_UNREADY', detail: 'the plan has no ### Day one table' } });
    const noCheck = ONE_PAGE.replace('| Check |', '| Notes |');
    expect(freezeActions(noCheck)).toMatchObject({ error: { detail: 'the table has no check column' } });
    const empty = '## Day one\n\n| action | frequency | source | feature | route | first build | check |\n|---|---|---|---|---|---|---|\n';
    expect(freezeActions(empty)).toMatchObject({ error: { code: 'FIRST_USE_PLAN_UNREADY' } });
  });
});

describe('model families and build fingerprints', () => {
  test('families come from the provider prefix, a family name or a known model word', () => {
    expect(modelFamily('openai/gpt-6.2-sol')).toBe('openai');
    expect(modelFamily('anthropic/claude-opus-5-5')).toBe('anthropic');
    expect(modelFamily('claude-fable-5-2')).toBe('anthropic');
    expect(modelFamily('gpt-6-astra')).toBe('openai');
    expect(modelFamily('google')).toBe('google');
    expect(modelFamily('gemini-4-carbon')).toBe('google');
    for (const alias of ['astra', 'sol', 'luna', 'terra']) expect(modelFamily(alias)).toBe('openai');
    for (const alias of ['carbon', 'neon', 'argon', 'hydrogen']) expect(modelFamily(alias)).toBe('google');
    for (const alias of ['fable', 'opus', 'sonnet', 'haiku']) expect(modelFamily(alias)).toBe('anthropic');
    expect(modelFamily('carbon')).toBe(modelFamily('neon'));
    expect(modelFamily('mystery-model')).toBeUndefined();
    expect(modelFamily('openrouter/anthropic/claude-opus-5-5')).toBe('anthropic');
    expect(modelFamily('bedrock/anthropic.claude-sonnet-5-5')).toBe('anthropic');
    expect(modelFamily('particle')).toBe('deepseek');
    expect(modelFamily('particle-1')).toBe('deepseek');
    expect(modelFamily('particle/particle-1')).toBe('deepseek');
    expect(modelFamily('particle-ai/particle-1')).toBe('deepseek');
    expect(modelFamily('particle-ai/particle-1[1m]')).toBe('deepseek');
    expect(modelFamily('zai/glm-5.3')).toBe('zai');
  });

  test('a same-family or unknown checker refuses at start', () => {
    const work = fresh('fam'), planPath = path.join(work, 'plan.md');
    fs.writeFileSync(planPath, AUTOPLAN);
    const base = { root: fresh('root'), app: 'plantpal', planPath, build: BUILD, phoneBuild: PHONE_BUILD, play: PLAY, holding: HOLDING };
    expect(startRun({ ...base, builder: 'anthropic/claude-opus-5-5', checker: 'claude-fable-5-2' })).toMatchObject({ error: { code: 'FIRST_USE_SAME_FAMILY', detail: 'builder and checker are both anthropic' } });
    expect(startRun({ ...base, builder: 'anthropic/claude-opus-5-5', checker: 'mystery-model' })).toMatchObject({ error: { code: 'FIRST_USE_SAME_FAMILY' } });
  });

  test('the build the owner holds now is named at start: a label and its known defects, or none', () => {
    const work = fresh('hold'), planPath = path.join(work, 'plan.md');
    fs.writeFileSync(planPath, AUTOPLAN);
    const base = { root: fresh('root'), app: 'plantpal', planPath, build: BUILD, phoneBuild: PHONE_BUILD, play: PLAY, builder: 'anthropic/claude-opus-5-5', checker: CHECKER };
    expect(startRun({ ...base, holding: { build: 'TestFlight build 16' } })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('--holding-defects') } });
    expect('dir' in startRun({ ...base, holding: { build: 'none', defects: 'none' } })).toBe(true);
  });

test('a --deploy that names this machine is not a delivered build (R140)', () => {
    expect(buildFingerprint({ platform: 'web', commit: COMMIT, deploy: 'localhost:3000' })).toEqual({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: '--deploy localhost:3000 names a build on the machine running the check; give the version of the delivered build the owner will use' } });
    expect('fingerprint' in buildFingerprint({ platform: 'web', commit: COMMIT, deploy: 'web-12' })).toBe(true);
  });

  test('a build needs a full commit and exactly one of TestFlight build or deploy version; Mac and server builds count', () => {
    expect(buildFingerprint({ ...BUILD, commit: 'abc123' })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID' } });
    expect('fingerprint' in buildFingerprint({ ...BUILD, commit: 'c'.repeat(64) })).toBe(true);
    expect(buildFingerprint({ ...BUILD, commit: 'c'.repeat(50) })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID' } });
    expect(buildFingerprint({ ...BUILD, deploy: 'v1' })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID' } });
    expect(buildFingerprint({ platform: 'web', commit: COMMIT })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID' } });
    expect(buildFingerprint({ platform: 'watch' as any, commit: COMMIT, deploy: 'v1' })).toMatchObject({ error: { detail: '--platform must be ios, android, web, macos, server' } });
    expect('fingerprint' in buildFingerprint({ platform: 'macos', commit: COMMIT, deploy: '0.3.1' })).toBe(true);
    expect('fingerprint' in buildFingerprint({ platform: 'server', commit: COMMIT, deploy: 'gateway 2026.11.23' })).toBe(true);
    const a = buildFingerprint(BUILD), b = buildFingerprint({ ...BUILD, testflight: '18' });
    if ('error' in a || 'error' in b) throw new Error('valid builds refused');
    expect(a.fingerprint).not.toBe(b.fingerprint);
    expect(a.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('the play spec carries the ten parts, the target and the numbered try-it steps', () => {
  test('the fixture is complete and the parts are in order', () => {
    expect(checkPlaySpec(PLAY)).toMatchObject({ spec: { target: { kind: 'realistic-copy', name: TARGET }, steps: [{ writes: 'none' }, { writes: 'a Plantpal account' }] } });
    expect(PLAY_PARTS.map(p => p.part)).toEqual([
      'The links, each checked live minutes before sending', 'Device and setup', 'What it is, in a sentence', 'How to start', 'Controls',
      'How long to play', 'What we want to learn', 'How to report back', 'Known quirks', 'Reply word',
    ]);
  });

  test('missing parts are named', () => {
    const { controls: _c, quirks: _q, ...rest } = PLAY;
    const r = checkPlaySpec({ ...rest, links: [{ label: 'x', url: 'ftp://nope' }], minutes: 0 });
    expect(r).toEqual({ error: { code: 'FIRST_USE_PLAY_SPEC_INCOMPLETE', detail: 'missing or invalid: The links, each checked live minutes before sending (links); Controls (controls); How long to play (minutes); Known quirks (quirks)' } });
    expect(checkPlaySpec({ ...PLAY, reply_word: 'two words' })).toMatchObject({ error: { detail: 'missing or invalid: Reply word (reply_word)' } });
    expect(checkPlaySpec({ ...PLAY, steps: [{ text: 'Open it' }] })).toMatchObject({ error: { detail: 'missing or invalid: How to start (steps)' } });
    expect(checkPlaySpec({ ...PLAY, target: { name: 'a copy' } })).toMatchObject({ error: { detail: 'missing or invalid: Device and setup (target)' } });
  });

  test('a copy is the default target; a step that writes on the owner\'s real setup needs his approval named', () => {
    const { target: _t, ...noTarget } = PLAY;
    expect(checkPlaySpec({ ...noTarget, target: { name: 'a copy', data: 'sample rows' } })).toMatchObject({ spec: { target: { kind: 'realistic-copy' } } });
    const reads = Array.from({ length: 5 }, () => ({ writes: 'none' }));
    expect(checkPlaySpec({ ...PLAY, target: { kind: 'real', name: "Ada's own phone" }, action_writes: reads, steps: [PLAY.steps[0]] })).toMatchObject({ error: { detail: expect.stringMatching(/^the task writes on the owner's real setup with no approved_write/) } });
    const real = { ...PLAY, target: { kind: 'real', name: "Ada's own phone" }, action_writes: reads, task: READ_TASK };
    expect(checkPlaySpec(real)).toEqual({ error: { code: 'FIRST_USE_PLAY_SPEC_INCOMPLETE', detail: "step 2 writes on the owner's real setup with no approved_write naming his lettered approval; run it on a realistic copy, or get his approval for that write first" } });
    const approved = { ...real, steps: [PLAY.steps[0], { ...PLAY.steps[1], approved_write: 'Ada, 2026-11-18: "B1"' }] };
    expect(checkPlaySpec(approved)).toMatchObject({ spec: { target: { kind: 'real' }, steps: [{}, { approved_write: 'Ada, 2026-11-18: "B1"' }], action_writes: reads } });
  });

test('one link is the install or invite route the owner uses, and one task is finished start to finish (R140)', () => {
    expect(checkPlaySpec(PLAY)).toMatchObject({ spec: { links: [{ install: true }, { login_gated: true }], task: { text: 'Add a fourth plant by photo, then mark it watered', writes: 'a plant and a watering in the test account' } } });
    const { task: _t, ...noTask } = PLAY;
    expect(checkPlaySpec(noTask)).toMatchObject({ error: { detail: 'missing or invalid: How to start (task)' } });
    const install = (links: unknown[]) => checkPlaySpec({ ...PLAY, links });
    const none = PLAY.links.map(({ install: _i, ...l }: Record<string, unknown>) => l);
    const hint = 'the route the owner gets this exact build from: the TestFlight or store invite, the invite link or the deployed URL';
    expect(install(none)).toEqual({ error: { code: 'FIRST_USE_PLAY_SPEC_INCOMPLETE', detail: `mark exactly one link "install": true, ${hint}; found 0` } });
    expect(install(PLAY.links.map((l: Record<string, unknown>) => ({ ...l, install: true })))).toMatchObject({ error: { detail: `mark exactly one link "install": true, ${hint}; found 2` } });
    expect(install([...PLAY.links, { label: 'x', url: 'https://plantpal.example/', install: 'yes' }])).toMatchObject({ error: { detail: 'missing or invalid: The links, each checked live minutes before sending (links)' } });
  });

  test('no link, step, task, target or setup may stand a local copy in for the delivered build (R140)', () => {
    const local = 'a local substitute for what the owner gets; use the delivered build\'s own route: the deployed URL, the TestFlight or store invite, or the invite link';
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ links: [{ label: 'Local preview', url: 'http://localhost:3000/', install: true }] }, 'link "Local preview" points at the machine running the check (localhost)'],
      [{ links: [{ label: 'Dev', url: 'http://127.0.0.1:5173/', install: true }] }, 'link "Dev" points at the machine running the check (127.0.0.1)'],
      [{ links: [{ label: 'Dev', url: 'http://plantpal.localhost/', install: true }] }, 'link "Dev" points at the machine running the check (.localhost)'],
      [{ links: [{ label: 'Dev', url: 'http://[::1]:8080/', install: true }] }, 'link "Dev" points at the machine running the check ([::1])'],
      [{ links: [{ label: 'Dev', url: 'http://[0:0:0:0:0:0:0:1]/', install: true }] }, 'link "Dev" points at the machine running the check ([0:0:0:0:0:0:0:1])'],
      [{ links: [{ label: 'Dev', url: 'http://127.1:3000/', install: true }] }, 'link "Dev" points at the machine running the check (127.1)'],
      [{ links: [{ label: 'Dev', url: 'http://host.docker.internal:3000/', install: true }] }, 'link "Dev" points at the machine running the check (host.docker.internal)'],
      [{ steps: [PLAY.steps[0], { text: 'Run bun dev and open http://0.0.0.0:3000', writes: 'none' }] }, 'step 2 points at the machine running the check (0.0.0.0)'],
      [{ task: { text: 'Add a plant at localhost:3000/new', writes: 'none' } }, 'the task points at the machine running the check (localhost)'],
      [{ target: { kind: 'realistic-copy', name: 'the dev server on localhost', data: 'sample plants' } }, 'the target points at the machine running the check (localhost)'],
      [{ setup: 'Start the app on 127.0.0.1 first.' }, 'the setup points at the machine running the check (127.0.0.1)'],
    ];
    for (const [o, where] of cases) expect(checkPlaySpec({ ...PLAY, ...o })).toEqual({ error: { code: 'FIRST_USE_PLAY_SPEC_INCOMPLETE', detail: `${where}, ${local}` } });
    expect(checkPlaySpec({ ...PLAY, links: [{ label: 'Box', url: 'http://gateway.tail1234.ts.net:8080/', install: true }] })).toMatchObject({ spec: {} });
    expect(checkPlaySpec({ ...PLAY, what: 'Plantpal never asks for localhost-style setup.' })).toMatchObject({ spec: {} });
    expect(checkPlaySpec({ ...PLAY, setup: 'Needs Chrome 127.0 or later.' })).toMatchObject({ spec: {} });
  });

  test('on the owner\'s real setup each day-one action says what it writes, and a write needs his approval', () => {
    const steps = [PLAY.steps[0]];
    const real = { ...PLAY, steps, task: READ_TASK, target: { kind: 'real', name: "Ada's own phone" } };
    expect(checkPlaySpec(real)).toMatchObject({ error: { detail: 'missing or invalid: Device and setup (action_writes)' } });
    expect(checkPlaySpec({ ...real, action_writes: [{ writes: 'none' }] })).toMatchObject({ error: { detail: 'missing or invalid: Device and setup (action_writes)' } });
    const acts = [{ writes: 'none' }, { writes: 'none' }, { writes: 'archives a plant' }, { writes: 'none' }, { writes: 'none' }];
    expect(checkPlaySpec({ ...real, action_writes: acts })).toEqual({ error: { code: 'FIRST_USE_PLAY_SPEC_INCOMPLETE', detail: "day-one action 3 writes on the owner's real setup with no approved_write naming his lettered approval; run it on a realistic copy, or get his approval for that write first" } });
    acts[2] = { writes: 'archives a plant', approved_write: 'Ada, 2026-11-18: "C1"' } as typeof acts[number];
    expect(checkPlaySpec({ ...real, action_writes: acts })).toMatchObject({ spec: { action_writes: [{}, {}, { approved_write: 'Ada, 2026-11-18: "C1"' }, {}, {}] } });
  });
});

describe('where records live', () => {
  test('override, then the one user drive on Capy, else the state root', () => {
    const home = fresh('home');
    expect(recordRoot({ GSTACK_FIRST_USE_DIR: path.join(home, 'x') })).toEqual({ root: path.join(home, 'x') });
    expect(recordRoot({ HOME: home, GSTACK_CAPY: '1' })).toMatchObject({ error: { code: 'FIRST_USE_NO_PRIVATE_DRIVE' } });
    fs.mkdirSync(path.join(home, '.capy', 'drive', 'user-ada-example'), { recursive: true });
    fs.mkdirSync(path.join(home, '.capy', 'drive', 'project-plantpal'), { recursive: true });
    expect(recordRoot({ HOME: home, GSTACK_CAPY: '1' })).toEqual({ root: path.join(home, '.capy', 'drive', 'user-ada-example', 'first-use') });
    fs.mkdirSync(path.join(home, '.capy', 'drive', 'user-bo-example'), { recursive: true });
    expect(recordRoot({ HOME: home, GSTACK_CAPY: '1' })).toMatchObject({ error: { code: 'FIRST_USE_NO_PRIVATE_DRIVE', detail: '2 user-level drive folders (user-ada-example, user-bo-example)' } });
    expect(recordRoot({ HOME: home, GSTACK_STATE_ROOT: path.join(home, 'state') })).toEqual({ root: path.join(home, 'state', 'first-use') });
  });

  test('several user drives are named in sorted order whatever order the filesystem lists them', () => {
    const home = fresh('home');
    for (const d of ['user-ada-example', 'user-bo-example']) fs.mkdirSync(path.join(home, '.capy', 'drive', d), { recursive: true });
    const readdir = fs.readdirSync;
    const spy = spyOn(fs, 'readdirSync').mockImplementation(((p: fs.PathLike, o?: unknown) => (readdir(p, o as undefined) as string[]).slice().sort().reverse()) as typeof fs.readdirSync);
    try {
      expect(recordRoot({ HOME: home, GSTACK_CAPY: '1' })).toMatchObject({ error: { code: 'FIRST_USE_NO_PRIVATE_DRIVE', detail: '2 user-level drive folders (user-ada-example, user-bo-example)' } });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the gate', () => {
  test('every step played, live links and a prediction clear the exact build; the message opens with her words and names the build she holds', async () => {
    const r = passedRun();
    expect(decide(r.dir, BUILD, T0).reasons).toEqual(['link_unchecked: https://testflight.apple.com/join/PLNTPAL1 (as a fresh Apple ID with notifications allowed on ios)', 'link_unchecked: https://plantpal.example/account (as a fresh Apple ID with notifications allowed on ios)']);
    const links = await checkLinks(r.dir, AS, okFetch, () => T0);
    expect('receipts' in links && links.receipts.map(x => x.verdict)).toEqual(['live', 'live']);
    const d = decide(r.dir, BUILD, new Date(T0.getTime() + 5 * 60_000));
    expect(d).toMatchObject({ ok: true, reasons: [], passed: STEPS });
    const msg = renderPlayMessage(d, new Date(T0.getTime() + 5 * 60_000));
    expect(msg.startsWith('**Try plantpal: c0ffee000000, TestFlight build 17**\n\n**What you asked for, and what this version does with it:**\n- Ada Example, day 0: “I keep forgetting which plant needs water” → does it\n')).toBe(true);
    for (const [i, label] of ['Links', 'Device and setup', 'What it is', 'How to start', 'Controls', 'How long', 'What we want to learn', 'How to report back', 'Known quirks', 'Reply word'].entries()) {
      expect(msg).toContain(`${i + 1}. **${label}`);
    }
    expect(msg).toContain('It runs on the Plantpal test account (a copy loaded with three sample plants with a watering history).');
    expect(msg).toContain('   1. Open the TestFlight invite and install Plantpal');
    expect(msg).toContain('   4. Try: sees which plant needs water today');
    expect(msg).toContain('checked live at 10:00 UTC, 5 min before this message');
    expect(msg).toContain('[TestFlight invite](https://testflight.apple.com/join/PLNTPAL1)');
    expect(msg).toContain('(asks you to sign in)');
    expect(msg).toContain("**What you'll notice:**\n- nothing beyond the known quirks above");
    expect(msg).toContain('**The build on your device now:** TestFlight build 16. Known defects in it: the care card shows yesterday as the last watered date.');
    expect(msg).toContain('- 7 (useful): step 7 does what she asked');
    expect(msg).not.toContain('predict');
    expect(msg.startsWith(d.manifest!.try_text)).toBe(true);
  });

  test('another build, a stale link, a changed day-one row or quote and tampered evidence each refuse', async () => {
    const r = passedRun();
    await checkLinks(r.dir, AS, okFetch, () => T0);
    expect(decide(r.dir, { ...BUILD, testflight: '18' }, T0).reasons).toEqual(['build_mismatch: this run checked c0ffee000000, TestFlight build 17, not c0ffee000000, TestFlight build 18']);
    expect(decide(r.dir, BUILD, new Date(T0.getTime() + 16 * 60_000)).reasons).toEqual([
      'link_stale: https://testflight.apple.com/join/PLNTPAL1 was checked at 2026-11-18T10:00:00.000Z, over 15 minutes ago',
      'link_stale: https://plantpal.example/account was checked at 2026-11-18T10:00:00.000Z, over 15 minutes ago',
    ]);
    const changed = "source_changed: the day-one rows or the owner's quotes changed since the check started; start a new run";
    fs.writeFileSync(r.planPath, AUTOPLAN.replace('gets a reminder at 8am', 'gets a reminder at 9am'));
    expect(decide(r.dir, BUILD, T0).reasons).toEqual([changed]);
    fs.writeFileSync(r.planPath, AUTOPLAN.replace('before work', 'after breakfast'));
    expect(decide(r.dir, BUILD, T0).reasons).toEqual([changed]);
    fs.writeFileSync(r.planPath, AUTOPLAN + '\nAn edit outside the table does not count.\n');
    expect(decide(r.dir, BUILD, T0).ok).toBe(true);
    const ev = fs.readdirSync(path.join(r.dir, 'evidence')).find(f => f.startsWith('2-'))!;
    fs.writeFileSync(path.join(r.dir, 'evidence', ev), 'edited');
    expect(decide(r.dir, BUILD, T0).reasons).toEqual(['step_2_evidence_stale']);
  });

  test('a stored result whose verdict is not useful or thin refuses, whatever it says (fail closed, as the merge base required pass)', async () => {
    for (const verdict of ['pass', 'great', undefined]) {
      const r = passedRun();
      await checkLinks(r.dir, AS, okFetch, () => T0);
      expect(decide(r.dir, BUILD, T0).ok).toBe(true);
      const file = path.join(r.dir, 'results', fs.readdirSync(path.join(r.dir, 'results')).find(f => JSON.parse(fs.readFileSync(path.join(r.dir, 'results', f), 'utf8')).step === 3)!);
      const row = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.chmodSync(file, 0o600);
      fs.writeFileSync(file, JSON.stringify({ ...row, verdict }));
      expect(decide(r.dir, BUILD, T0).reasons).toEqual([`step_3_verdict_unknown: ${String(verdict)}`]);
    }
  });

  test('a try-it text edited after the check refuses', async () => {
    const r = passedRun();
    await checkLinks(r.dir, AS, okFetch, () => T0);
    const file = path.join(r.dir, 'manifest.json'), m = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.chmodSync(file, 0o600);
    fs.writeFileSync(file, JSON.stringify({ ...m, try_text: m.try_text + '\nOne more line.\n' }));
    expect(decide(r.dir, BUILD, T0).reasons.some(x => x.startsWith('try_text_changed'))).toBe(true);
  });

  test('broken, wrong, a lookup the owner would be asked for and a thin day-one action refuse; the newest result counts', async () => {
    const r = start({ checker: 'gemini-4-carbon' });
    const by = 'google/gemini-4-carbon';
    passVisualGate(r, T0);
    for (let s = 1; s <= STEPS; s++) rec(r, s, { by });
    rec(r, 2, { by, verdict: 'useful', line: 'asks for her iCloud address', needsLookup: 'her iCloud address, which the Mac already knows', at: new Date(T0.getTime() + 1000) });
    rec(r, 4, { by, verdict: 'thin', line: 'shows one plant, not which needs water', at: new Date(T0.getTime() + 1000) });
    rec(r, 5, { by, verdict: 'broken', line: 'the Watered button does nothing', at: new Date(T0.getTime() + 1000) });
    rec(r, 6, { by, verdict: 'wrong', line: 'the reminder arrives at 8pm', at: new Date(T0.getTime() + 1000) });
    await checkLinks(r.dir, AS, async () => ({ status: 401 }), () => T0);
    expect(decide(r.dir, BUILD, T0).reasons).toEqual([
      'step_2_needs_lookup: her iCloud address, which the Mac already knows (an agent looks it up or does it; the owner is never asked)',
      "step_4_thin: shows one plant, not which needs water (a day-one action comes from the owner's own words)",
      'step_5_broken: the Watered button does nothing', 'step_6_wrong: the reminder arrives at 8pm',
      'link_down: https://testflight.apple.com/join/PLNTPAL1 (status 401)', 'no_predicted_score',
    ]);
    const later = new Date(T0.getTime() + 60_000);
    for (const s of [2, 4, 5, 6]) rec(r, s, { by, at: later });
    await checkLinks(r.dir, AS, okFetch, () => later);
    expect(predict({ dir: r.dir, score: '7', why: 'clean', by: 'gemini-4-carbon' })).toMatchObject({ prediction: { score: 7 } });
    expect(predict({ dir: r.dir, score: '8', why: 'again', by: 'gemini-4-carbon' })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID' } });
    expect(decide(r.dir, BUILD, later)).toMatchObject({ ok: true, passed: STEPS });
  });

test('the one user task is its own last step, and it must be finished well: thin refuses (R140)', async () => {
    const r = start();
    const m = readManifest(r.dir);
    if ('error' in m) throw new Error(m.error.detail);
    expect(m.manifest.steps.at(-1)).toEqual({ n: STEPS, kind: 'task', text: 'Add a fourth plant by photo, then mark it watered', writes: 'a plant and a watering in the test account' });
    expect(m.manifest.try_text).toContain(`   ${STEPS}. Finish one thing start to finish: Add a fourth plant by photo, then mark it watered`);
    expect(m.manifest.try_text).toContain('   - [TestFlight invite](https://testflight.apple.com/join/PLNTPAL1) (start here: this is how you get the build)');
    passVisualGate(r, T0);
    for (let s = 1; s < STEPS; s++) rec(r, s);
    rec(r, STEPS, { verdict: 'thin', line: 'the plant saves but the watering is lost' });
    predict({ dir: r.dir, score: '5', why: 'the task does not finish', by: CHECKER, now: T0 });
    await checkLinks(r.dir, AS, okFetch, () => T0);
    expect(decide(r.dir, BUILD, T0).reasons).toEqual([`step_${STEPS}_thin: the plant saves but the watering is lost (the one user task is finished start to finish on the delivered build)`]);
    rec(r, STEPS, { at: new Date(T0.getTime() + 1000) });
    expect(decide(r.dir, BUILD, T0).ok).toBe(true);
  });

  test('a thin play step and a notice pass, and the message names both', async () => {
    const r = passedRun();
    const later = new Date(T0.getTime() + 1000);
    rec(r, 2, { verdict: 'thin', line: 'sign-in works but asks for a password twice', notice: 'iOS asks to allow notifications', at: later });
    await checkLinks(r.dir, AS, okFetch, () => later);
    const d = decide(r.dir, BUILD, later);
    expect(d).toMatchObject({ ok: true, passed: STEPS });
    const msg = renderPlayMessage(d, later);
    expect(msg).toContain("**What you'll notice:**\n- Step 2 is thin: sign-in works but asks for a password twice\n- At step 2 you'll see: iOS asks to allow notifications\n");
    expect(msg).toContain('- 2 (thin): sign-in works but asks for a password twice');
  });

  test('a first build says so; checker text is one plain line', () => {
    const r = start();
    const read = readManifest(r.dir);
    if ('error' in read) throw new Error(read.error.detail);
    const first = { ...read.manifest, holding: { build: 'none', defects: 'none' } };
    expect(renderPlayMessage({ ok: true, reasons: [], manifest: first, passed: 0, verdicts: [], links: [{ checked_at: T0.toISOString() } as any] }, T0)).toContain('**The build on your device now:** none yet: this is your first build of it.');
    expect(plainLine('see [the docs](https://evil.example) <b>now</b>\nplease')).toBe('see the docs now please');
    expect(plainLine('x'.repeat(500))).toHaveLength(240);
    expect(rec(r, 1, { line: '  \n ' })).toMatchObject({ error: { detail: '--line needs one line on what the owner would see at this step' } });
  });

  test('link receipts and results bind the owner-equivalent account, device class and target', async () => {
    const r = passedRun();
    expect(await checkLinks(r.dir, { account: 'any session', device_class: 'ios' }, okFetch, () => T0)).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID' } });
    expect(await checkLinks(r.dir, { account: PLAY.account, device_class: 'web' }, okFetch, () => T0)).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID' } });
    expect(fs.existsSync(path.join(r.dir, 'links'))).toBe(false);
    const other = { schema_version: 1, kind: 'first-use-link', url: 'https://testflight.apple.com/join/PLNTPAL1', build_fingerprint: JSON.parse(fs.readFileSync(path.join(r.dir, 'manifest.json'), 'utf8')).build.fingerprint, audience: { account: 'a developer account', device_class: 'ios' }, checked_at: T0.toISOString(), status: 200, login_gated: false, verdict: 'live' };
    fs.mkdirSync(path.join(r.dir, 'links'));
    fs.writeFileSync(path.join(r.dir, 'links', 'other.json'), JSON.stringify(other));
    expect(decide(r.dir, BUILD, T0).reasons[0]).toBe('link_unchecked: https://testflight.apple.com/join/PLNTPAL1 (as a fresh Apple ID with notifications allowed on ios)');
    expect(rec(r, 1, { account: 'a developer account' })).toMatchObject({ error: { detail: 'play on the owner-equivalent account and pass it exactly: --account "a fresh Apple ID with notifications allowed"' } });
    expect(rec(r, 1, { target: 'a scratch config' })).toMatchObject({ error: { detail: 'play on the play spec\'s target and pass it exactly: --target "the Plantpal test account"' } });
  });

  test('the builder cannot record a result or a prediction, and evidence must be a screenshot, video or terminal capture', () => {
    const r = passedRun();
    expect(rec(r, 1, { by: 'anthropic/claude-opus-5-5' })).toMatchObject({ error: { code: 'FIRST_USE_SAME_FAMILY' } });
    expect(rec(r, 1, { evidence: shot(r.work, 'notes.pdf') })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID' } });
    expect(rec(r, 1, { evidence: shot(r.work, 'terminal.log', 'gateway: ok') })).toMatchObject({ result: { evidence: { kind: 'text' } } });
    expect(rec(r, 1, { verdict: 'pass' })).toMatchObject({ error: { detail: '--verdict must be useful, thin, wrong, broken' } });
    expect(rec(r, 9)).toMatchObject({ error: { detail: '--step must be 1 to 8' } });
    const link = path.join(r.work, 'link.png');
    fs.symlinkSync(shot(r.work, 'real.png'), link);
    expect(rec(r, 1, { evidence: link })).toMatchObject({ error: { detail: 'the evidence must be a regular file, not a link or directory' } });
  });

  test('a schema-1 run from before this change refuses with a clear line', () => {
    const r = passedRun();
    const m = JSON.parse(fs.readFileSync(path.join(r.dir, 'manifest.json'), 'utf8'));
    const old = fresh('old');
    fs.writeFileSync(path.join(old, 'manifest.json'), JSON.stringify({ ...m, schema_version: 1 }));
    expect(readManifest(old)).toMatchObject({ error: { detail: `${old} is a schema-1 run from before the try-it steps and the owner's quotes were checked; start a new run` } });
  });

test('a schema-2 run from before the install route and the one finished task were checked refuses', () => {
    const r = passedRun();
    const m = JSON.parse(fs.readFileSync(path.join(r.dir, 'manifest.json'), 'utf8'));
    const old = fresh('old2');
    fs.writeFileSync(path.join(old, 'manifest.json'), JSON.stringify({ ...m, schema_version: 2 }));
    expect(readManifest(old)).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: `${old} is a schema-2 run from before the install route and one finished user task were checked; start a new run` } });
  });

  test('the owner score and words sit beside the prediction; the manifest is written once', () => {
    const r = passedRun();
    expect(ownerScore({ dir: r.dir, score: '4', words: '', by: 'GStack Minder' })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID' } });
    ownerScore({ dir: r.dir, score: '4', words: '4, Talk is slow', by: 'GStack Minder', now: T0 });
    ownerScore({ dir: r.dir, score: '5', words: '5, better after the fix', by: 'GStack Minder', now: new Date(T0.getTime() + 60_000) });
    const d = decide(r.dir, BUILD, T0);
    expect(d.prediction?.score).toBe(6);
    expect(d.owner).toMatchObject({ score: 5, words: '5, better after the fix' });
    expect(fs.readdirSync(path.join(r.dir, 'owner'))).toHaveLength(2);
    const again = startRun({ root: r.root, app: 'plantpal', planPath: r.planPath, build: BUILD, phoneBuild: PHONE_BUILD, play: PLAY, holding: HOLDING, builder: 'anthropic/claude-opus-5-5', checker: CHECKER, now: T0 });
    expect(again).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID' } });
  });

  test('a record write that fails refuses with FIRST_USE_RECORD_INVALID instead of throwing', async () => {
    const r = passedRun();
    for (const d of ['results', 'links', 'owner']) {
      fs.rmSync(path.join(r.dir, d), { recursive: true, force: true });
      fs.writeFileSync(path.join(r.dir, d), 'not a directory');
    }
    expect(rec(r, 1)).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID' } });
    expect(await checkLinks(r.dir, AS, okFetch)).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID' } });
    expect(ownerScore({ dir: r.dir, score: '4', words: '4, fine', by: 'GStack Minder' })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID' } });
  });

  test('the brief shell-quotes every value it puts into the record and predict lines', () => {
    const marker = path.join(fresh('quote'), 'ran');
    const account = `Ada's "test" $HOME \`touch ${marker}\` $(touch ${marker}) account`;
    const target = `it's $(touch ${marker}) copy`;
    const r = start({ root: path.join(fresh('root'), 'it\'s "$x"'), play: { ...PLAY, account, target: { ...PLAY.target, name: target } } });
    const lines = renderBrief(r.manifest, r.dir).split('\n').filter(l => l.startsWith('gstack-first-use '));
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      const argv = spawnSync('bash', ['-c', line.replace(/^gstack-first-use /, "printf '%s\\n' ")], { encoding: 'utf8', timeout: 10_000 }).stdout.split('\n');
      expect(argv[argv.indexOf('--run') + 1]).toBe(r.dir);
      expect(argv[argv.indexOf('--by') + 1]).toBe(CHECKER);
      if (line.includes(' record ')) { expect(argv[argv.indexOf('--account') + 1]).toBe(account); expect(argv[argv.indexOf('--target') + 1]).toBe(target); }
    }
    expect(fs.existsSync(marker)).toBe(false);
  });

  test('the brief gives the checker the exact try-it message, the target and its rules, and nothing about the build', () => {
    const r = passedRun();
    const read = readManifest(r.dir);
    if ('error' in read) throw new Error('no manifest');
    const brief = renderBrief(read.manifest, r.dir);
    expect(brief).toContain('You run on openai/gpt-6.2-sol; the team that built it runs on anthropic models');
    expect(brief).toContain('tools.capy.phone');
    expect(brief).toContain('TestFlight build 17');
    expect(brief).toContain(read.manifest.try_text.trimEnd());
    expect(brief).toContain('Never send anything as the owner');
    expect(brief).toContain('- Get the build the way the owner does, from TestFlight invite (https://testflight.apple.com/join/PLNTPAL1); on a cloud phone, install the build named above, the same commit, and open the invite link to confirm it offers this build. Never stand a local build, a dev server, a simulator or a localhost copy in for it: a step you can only play that way is broken.');
    expect(brief).toContain(`${STEPS}. The one task the owner finishes start to finish on the delivered build: Add a fourth plant by photo, then mark it watered. It works when it is done and kept. Writes: a plant and a watering in the test account`);
    expect(brief).toContain('Run every step on the Plantpal test account (a copy loaded with three sample plants with a watering history)');
    expect(brief).toContain('2. Sign in with the account above. Writes: a Plantpal account');
    expect(brief).toContain("3. Day-one action, from the owner's words (quote 1): adds her first three plants by photo. It works when: three plants show on the home screen with names. Writes: unknown, so treat it as a write");
    expect(brief).toContain(`gstack-first-use record --run '${r.dir}' --step N --verdict useful --line 'WHAT THE OWNER SEES' --evidence FILE --device 'DEVICE YOU USED' --account 'a fresh Apple ID with notifications allowed' --target 'the Plantpal test account' --by 'openai/gpt-6.2-sol'`);
    expect(brief).not.toContain(r.planPath);
    expect(brief).not.toContain('TestFlight build 16');
  });

  test('a phone build installs the build-service build start names, and start refuses a phone build without one (GST-3646)', () => {
    const work = fresh('phone'), planPath = path.join(work, 'plan.md');
    fs.writeFileSync(planPath, AUTOPLAN);
    const base = { app: 'plantpal', planPath, play: playWith(), holding: HOLDING, builder: 'anthropic/claude-opus-5-5', checker: CHECKER, now: T0 };
    for (const build of [BUILD, { platform: 'android' as const, commit: COMMIT, deploy: '1.0.3' }]) {
      expect(startRun({ ...base, root: fresh('root'), build })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('--phone-build') } });
      expect(startRun({ ...base, root: fresh('root'), build, phoneBuild: '17' })).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('--phone-build') } });
    }
    const r = startRun({ ...base, root: fresh('root'), build: BUILD, phoneBuild: PHONE_BUILD });
    if ('error' in r) throw new Error(r.error.detail);
    expect(r.manifest.phone_build).toBe(PHONE_BUILD);
    const brief = renderBrief(r.manifest, r.dir);
    expect(brief).toContain(`(action "install" with build_id "${PHONE_BUILD}"`);
    expect(brief).not.toContain('action "install"; TestFlight build');
    const old = { ...r.manifest } as Partial<typeof r.manifest>;
    delete old.phone_build;
    fs.writeFileSync(path.join(r.dir, 'manifest.json'), JSON.stringify(old));
    expect(readManifest(r.dir)).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('start a new run with --phone-build') } });
    const android = startRun({ ...base, root: fresh('root'), build: { platform: 'android', commit: COMMIT, deploy: '1.0.3' }, phoneBuild: PHONE_BUILD });
    if ('error' in android) throw new Error(android.error.detail);
    expect(renderBrief(android.manifest, android.dir)).toContain(`build_id "${PHONE_BUILD}", the mobile build service's build of commit ${COMMIT.slice(0, 12)}, which version 1.0.3 ships`);
    const web = startRun({ ...base, root: fresh('root'), build: { platform: 'web', commit: COMMIT, deploy: 'web-12' }, play: playWith({ full_house: 'none: a single static page' }) });
    expect('error' in web ? web.error.detail : web.manifest.phone_build).toBeUndefined();
  });

  test('the brief drives a Mac through Aside and a server over its shell', () => {
    const work = fresh('mac'), planPath = path.join(work, 'plan.md');
    fs.writeFileSync(planPath, AUTOPLAN);
    const base = { root: fresh('root'), app: 'helper', planPath, holding: HOLDING, builder: 'anthropic/claude-opus-5-5', checker: CHECKER, now: T0 };
    const mac = startRun({ ...base, build: { platform: 'macos', commit: COMMIT, deploy: '0.3.1' }, play: { ...PLAY, target: { kind: 'real', name: "Ada's Mac" }, steps: [{ text: 'Run helper setup', writes: 'none' }], task: READ_TASK, action_writes: Array.from({ length: 5 }, () => ({ writes: 'none' })) } });
    if (!('error' in mac)) expect(mac.manifest.steps.filter(s => s.kind === 'action').map(s => s.writes)).toEqual(['none', 'none', 'none', 'none', 'none']);
    if ('error' in mac) throw new Error(mac.error.detail);
    expect(renderBrief(mac.manifest, mac.dir)).toContain('through the Aside CLI, preferably over Tailscale');
    const srv = startRun({ ...base, root: fresh('root'), build: { platform: 'server', commit: COMMIT, deploy: 'gw-7' }, play: PLAY });
    if ('error' in srv) throw new Error(srv.error.detail);
    expect(renderBrief(srv.manifest, srv.dir)).toContain('over its shell or CLI');
  });
});

describe('private GitHub links (authenticated probe on login_gated 404)', () => {
  const mkLinksRun = (links: Array<{ label: string; url: string; login_gated?: boolean; install?: boolean }>) =>
    start({ play: playWith({ links }) });

  test('login_gated 404 on valid private GitHub repo, releases, asset, commit, issue, PR, blob (incl. deep slash refs & encoded #/?) and tree resolves live', async () => {
    const calls: Array<{ cmd: 'gh' | 'git'; args: string[]; timeoutMs: number }> = [];
    const jqExpr = (args: string[]) => { const idx = args.indexOf('--jq'); return idx >= 0 ? args[idx + 1] ?? '' : ''; };
    const runner: ProbeCommandRunner = (cmd, args, timeoutMs) => {
      calls.push({ cmd, args, timeoutMs });
      expect(cmd).toBe('gh');
      expect(timeoutMs).toBeGreaterThan(0);
      expect(args[0]).toBe('api');
      expect(args).toContain('--method');
      expect(args).toContain('GET');
      const endpoint = args.find(a => a.startsWith('repos/')) ?? '';
      const jq = jqExpr(args);
      if (endpoint === 'repos/acme/private-skills') return { status: 0, stdout: 'https://github.com/acme/private-skills\n', stderr: '' };
      if (endpoint === 'repos/acme/.github') return { status: 0, stdout: 'https://github.com/acme/.github\n', stderr: '' };
      if (endpoint === 'repos/acme/private-skills/releases/latest') {
        const isAsset = jq.includes('assets');
        return {
          status: 0,
          stdout: isAsset
            ? JSON.stringify({ html_url: 'https://github.com/acme/private-skills/releases/tag/v2.0.0', assets: [{ name: 'tool-macos.dmg', state: 'uploaded', url: 'https://github.com/acme/private-skills/releases/download/v2.0.0/tool-macos.dmg' }] })
            : 'https://github.com/acme/private-skills/releases/tag/v2.0.0\n',
          stderr: '',
        };
      }
      if (endpoint === 'repos/acme/private-skills/releases/tags/v1.2.3') {
        const isAsset = jq.includes('assets');
        return {
          status: 0,
          stdout: isAsset
            ? JSON.stringify({ html_url: 'https://github.com/acme/private-skills/releases/tag/v1.2.3', assets: [{ name: 'app-macos.dmg', state: 'uploaded', url: 'https://github.com/acme/private-skills/releases/download/v1.2.3/app-macos.dmg' }] })
            : 'https://github.com/acme/private-skills/releases/tag/v1.2.3\n',
          stderr: '',
        };
      }
      if (endpoint === 'repos/acme/private-skills/releases/tags/pkg/v1.2.3') return { status: 0, stdout: 'https://github.com/acme/private-skills/releases/tag/pkg/v1.2.3\n', stderr: '' };
      if (endpoint === 'repos/acme/private-skills/commits/322312e5630d') return { status: 0, stdout: 'https://github.com/acme/private-skills/commit/322312e5630d\n', stderr: '' };
      if (endpoint === 'repos/acme/private-skills/issues/42') return { status: 0, stdout: 'https://github.com/acme/private-skills/issues/42\n', stderr: '' };
      if (endpoint === 'repos/acme/private-skills/pulls/99') return { status: 0, stdout: 'https://github.com/acme/private-skills/pull/99\n', stderr: '' };
      if (endpoint === 'repos/acme/private-skills/git/matching-refs/heads/feat/private') return { status: 0, stdout: JSON.stringify(['feat/private']), stderr: '' };
      if (endpoint === 'repos/acme/private-skills/git/matching-refs/heads/team/mobile') return { status: 0, stdout: JSON.stringify(['team/mobile/fix/ios/install']), stderr: '' };
      if (endpoint === 'repos/acme/private-skills/git/matching-refs/heads/rel/v1') return { status: 0, stdout: '[]', stderr: '' };
      if (endpoint === 'repos/acme/private-skills/git/matching-refs/tags/rel/v1') return { status: 0, stdout: JSON.stringify(['rel/v1/rc/2']), stderr: '' };
      if (endpoint === 'repos/acme/private-skills/contents/docs/README.md?ref=main') return { status: 0, stdout: JSON.stringify({ type: 'file', html_url: 'https://github.com/acme/private-skills/blob/main/docs/README.md' }), stderr: '' };
      if (endpoint === 'repos/acme/private-skills/contents/docs/C%23.md?ref=main') return { status: 0, stdout: JSON.stringify({ type: 'file', html_url: 'https://github.com/acme/private-skills/blob/main/docs/C%23.md' }), stderr: '' };
      if (endpoint === 'repos/acme/private-skills/contents/docs/what%3F.txt?ref=main') return { status: 0, stdout: JSON.stringify({ type: 'file', html_url: 'https://github.com/acme/private-skills/blob/main/docs/what%3F.txt' }), stderr: '' };
      if (endpoint === 'repos/acme/private-skills/contents/docs/guide.md?ref=feat%2Fprivate') return { status: 0, stdout: JSON.stringify({ type: 'file', html_url: 'https://github.com/acme/private-skills/blob/feat/private/docs/guide.md' }), stderr: '' };
      if (endpoint === 'repos/acme/private-skills/contents/docs/runbook.md?ref=team%2Fmobile%2Ffix%2Fios%2Finstall') return { status: 0, stdout: JSON.stringify({ type: 'file', html_url: 'https://github.com/acme/private-skills/blob/team/mobile/fix/ios/install/docs/runbook.md' }), stderr: '' };
      if (endpoint === 'repos/acme/private-skills/contents/NOTES.md?ref=rel%2Fv1%2Frc%2F2') return { status: 0, stdout: JSON.stringify({ type: 'file', html_url: 'https://github.com/acme/private-skills/blob/rel/v1/rc/2/NOTES.md' }), stderr: '' };
      if (endpoint === 'repos/acme/private-skills/contents?ref=main') return { status: 0, stdout: JSON.stringify({ type: 'dir', html_url: 'https://github.com/acme/private-skills/tree/main' }), stderr: '' };
      if (endpoint === 'repos/acme/private-skills/contents/docs?ref=main') return { status: 0, stdout: JSON.stringify({ type: 'dir', html_url: 'https://github.com/acme/private-skills/tree/main/docs' }), stderr: '' };
      if (endpoint === 'repos/acme/private-skills/contents/docs?ref=feat%2Fprivate') return { status: 0, stdout: JSON.stringify({ type: 'dir', html_url: 'https://github.com/acme/private-skills/tree/feat/private/docs' }), stderr: '' };
      if (endpoint === 'repos/acme/private-skills/contents?ref=team%2Fmobile%2Ffix%2Fios%2Finstall') return { status: 0, stdout: JSON.stringify({ type: 'dir', html_url: 'https://github.com/acme/private-skills/tree/team/mobile/fix/ios/install' }), stderr: '' };
      return { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
    };

    const urls = [
      'https://github.com/acme/private-skills.git',
      'https://github.com/acme/private-skills',
      'https://github.com/acme/private-skills/?tab=readme-ov-file#top',
      'https://github.com/acme/.github',
      'https://github.com/acme/private-skills/releases',
      'https://github.com/acme/private-skills/releases/latest',
      'https://github.com/acme/private-skills/releases/tag/v1.2.3',
      'https://github.com/acme/private-skills/releases/tag/pkg/v1.2.3',
      'https://github.com/acme/private-skills/releases/download/v1.2.3/app-macos.dmg',
      'https://github.com/acme/private-skills/releases/latest/download/tool-macos.dmg',
      'https://github.com/acme/private-skills/commit/322312e5630d',
      'https://github.com/acme/private-skills/issues/42',
      'https://github.com/acme/private-skills/pull/99',
      'https://github.com/acme/private-skills/blob/main/docs/README.md',
      'https://github.com/acme/private-skills/blob/main/docs/C%23.md',
      'https://github.com/acme/private-skills/blob/main/docs/what%3F.txt',
      'https://github.com/acme/private-skills/blob/feat/private/docs/guide.md',
      'https://github.com/acme/private-skills/blob/team/mobile/fix/ios/install/docs/runbook.md',
      'https://github.com/acme/private-skills/blob/rel/v1/rc/2/NOTES.md',
      'https://github.com/acme/private-skills/tree/main',
      'https://github.com/acme/private-skills/tree/main/docs',
      'https://github.com/acme/private-skills/tree/feat/private/docs/',
      'https://github.com/acme/private-skills/tree/team/mobile/fix/ios/install',
    ];
    const r = mkLinksRun(urls.map((url, idx) => ({ label: `Link ${idx + 1}`, url, login_gated: true, ...(idx === 0 ? { install: true } : {}) })));
    passVisualGate(r, T0);
    for (let s = 1; s <= STEPS; s++) rec(r, s);
    predict({ dir: r.dir, score: '8', why: 'private repo install works', by: CHECKER, now: T0 });

    const out = await checkLinks(r.dir, AS, async () => ({ status: 404 }), () => T0, url => probePrivateGitHubLink(url, runner));
    if ('error' in out) throw new Error(out.error.detail);
    expect(out.receipts).toHaveLength(urls.length);
    for (const receipt of out.receipts) {
      expect(receipt).toMatchObject({ login_gated: true, verdict: 'live', status: 200, probe: 'gh-api' });
      expect(receipt.error).toBeUndefined();
    }
    expect(decide(r.dir, BUILD, T0)).toMatchObject({ ok: true, passed: STEPS });
    expect(calls.every(c => c.args.includes('--method') && c.args.includes('GET'))).toBe(true);
    // Every endpoint is tried with --hostname github.com first.
    const firstByEndpoint = new Map<string, string[]>();
    for (const c of calls) {
      const ep = c.args.find(a => a.startsWith('repos/')) ?? '';
      if (!firstByEndpoint.has(ep)) firstByEndpoint.set(ep, c.args);
    }
    for (const args of firstByEndpoint.values()) {
      expect(args.slice(0, 5)).toEqual(['api', '--hostname', 'github.com', '--method', 'GET']);
    }
  });

  test('host pinning rejects GHE html_url mismatch and falls back to default gh host on 401, 404, or 403 while failing closed when both fail', async () => {
    const gheCalls: string[][] = [];
    const gheRes = probePrivateGitHubLink('https://github.com/acme/private-skills', (_cmd, args) => {
      gheCalls.push(args);
      if (args.includes('--hostname')) return { status: 1, stdout: '', stderr: 'gh: Bad credentials (HTTP 401)' };
      return { status: 0, stdout: 'https://ghe.corp.example/acme/private-skills\n', stderr: '' };
    });
    expect(gheRes).toEqual({ live: false, status: 404, error: 'authenticated GitHub probe host mismatch' });
    expect(gheCalls).toHaveLength(2);
    expect(gheCalls[0]!.slice(0, 3)).toEqual(['api', '--hostname', 'github.com']);
    expect(gheCalls[1]!.includes('--hostname')).toBe(false);

    // GHE html_url mismatch is also rejected when --hostname github.com returns 404.
    const ghe404Res = probePrivateGitHubLink('https://github.com/acme/private-skills/tree/322312e5630d', (_cmd, args) => {
      if (args.includes('--hostname')) return { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
      return { status: 0, stdout: JSON.stringify({ type: 'dir', html_url: 'https://ghe.corp.example/acme/private-skills/tree/322312e5630d' }), stderr: '' };
    });
    expect(ghe404Res).toEqual({ live: false, status: 404, error: 'authenticated GitHub probe host mismatch' });

    // Local github.com proxy succeeds when --hostname github.com returns 401, 404, or 403 and default gh api returns github.com html_url.
    for (const pinnedErr of [
      'gh: HTTP 401',
      'gh: Not Found (HTTP 404)',
      'gh: API rate limit exceeded (HTTP 403)',
    ]) {
      const proxyCalls: string[][] = [];
      const proxyRes = probePrivateGitHubLink('https://github.com/acme/private-skills', (_cmd, args) => {
        proxyCalls.push(args);
        if (args.includes('--hostname')) return { status: 1, stdout: '', stderr: pinnedErr };
        return { status: 0, stdout: 'https://github.com/acme/private-skills\n', stderr: '' };
      });
      expect(proxyRes, pinnedErr).toEqual({ live: true, status: 200, via: 'gh-api' });
      expect(proxyCalls).toHaveLength(2);
      expect(proxyCalls[0]!.slice(0, 3)).toEqual(['api', '--hostname', 'github.com']);
      expect(proxyCalls[1]!.includes('--hostname')).toBe(false);
    }

    // Tree, blob, slash-ref, and repo URLs succeed end-to-end when --hostname github.com returns 404 (unauthenticated) and default gh host returns 200.
    const proxyRunnerCalls: string[][] = [];
    const proxyRunner: ProbeCommandRunner = (_cmd, args) => {
      proxyRunnerCalls.push(args);
      if (args.includes('--hostname')) return { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
      const endpoint = args.find(a => a.startsWith('repos/')) ?? '';
      if (endpoint === 'repos/acme/private-skills') return { status: 0, stdout: 'https://github.com/acme/private-skills\n', stderr: '' };
      if (endpoint === 'repos/acme/private-skills/contents?ref=322312e5630d') {
        return { status: 0, stdout: JSON.stringify({ type: 'dir', html_url: 'https://github.com/acme/private-skills/tree/322312e5630d/' }), stderr: '' };
      }
      if (endpoint === 'repos/acme/private-skills/contents/README.md?ref=322312e5630d') {
        return { status: 0, stdout: JSON.stringify({ type: 'file', html_url: 'https://github.com/acme/private-skills/blob/322312e5630d/README.md' }), stderr: '' };
      }
      if (endpoint === 'repos/acme/private-skills/git/matching-refs/heads/feat/private') {
        return { status: 0, stdout: JSON.stringify(['feat/private']), stderr: '' };
      }
      if (endpoint === 'repos/acme/private-skills/contents/docs/guide.md?ref=feat%2Fprivate') {
        return { status: 0, stdout: JSON.stringify({ type: 'file', html_url: 'https://github.com/acme/private-skills/blob/feat/private/docs/guide.md' }), stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
    };
    const proxyRun = mkLinksRun([
      { label: 'Private tree', url: 'https://github.com/acme/private-skills/tree/322312e5630d', login_gated: true, install: true },
      { label: 'Private blob', url: 'https://github.com/acme/private-skills/blob/322312e5630d/README.md', login_gated: true },
      { label: 'Private slash ref', url: 'https://github.com/acme/private-skills/blob/feat/private/docs/guide.md', login_gated: true },
      { label: 'Private repo root', url: 'https://github.com/acme/private-skills', login_gated: true },
    ]);
    passVisualGate(proxyRun, T0);
    for (let s = 1; s <= STEPS; s++) rec(proxyRun, s);
    predict({ dir: proxyRun.dir, score: '8', why: 'private proxy check works', by: CHECKER, now: T0 });
    const proxyOut = await checkLinks(proxyRun.dir, AS, async () => ({ status: 404 }), () => T0, url => probePrivateGitHubLink(url, proxyRunner));
    if ('error' in proxyOut) throw new Error(proxyOut.error.detail);
    expect(proxyOut.receipts.every(r => r.verdict === 'live' && r.status === 200 && r.probe === 'gh-api')).toBe(true);
    expect(decide(proxyRun.dir, BUILD, T0)).toMatchObject({ ok: true, passed: STEPS });

    // Real 404 when both --hostname github.com and default gh api return 404 stays strictly fail-closed.
    const notFoundCalls: Array<{ cmd: string; args: string[] }> = [];
    const notFoundRes = probePrivateGitHubLink('https://github.com/acme/missing', (cmd, args) => {
      notFoundCalls.push({ cmd, args });
      return { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
    });
    expect(notFoundRes).toEqual({ live: false, status: 404, error: 'private GitHub target not found' });
    expect(notFoundCalls).toHaveLength(2);
    expect(notFoundCalls[0]!.args.slice(0, 3)).toEqual(['api', '--hostname', 'github.com']);
    expect(notFoundCalls[1]!.args.includes('--hostname')).toBe(false);
    expect(notFoundCalls.some(c => c.cmd === 'git')).toBe(false);

    // When --hostname github.com returns 404 on the first segment of a slash-ref branch and default gh host returns 401,
    // slash-ref resolution still proceeds on --hostname github.com instead of aborting as unauthenticated.
    const slashRefRes = probePrivateGitHubLink('https://github.com/acme/private-skills/blob/feat/private/docs/guide.md', (_cmd, args) => {
      if (!args.includes('--hostname')) return { status: 1, stdout: '', stderr: 'gh: Bad credentials (HTTP 401)' };
      const endpoint = args.find(a => a.startsWith('repos/')) ?? '';
      if (endpoint === 'repos/acme/private-skills/git/matching-refs/heads/feat/private') {
        return { status: 0, stdout: JSON.stringify(['feat/private']), stderr: '' };
      }
      if (endpoint === 'repos/acme/private-skills/contents/docs/guide.md?ref=feat%2Fprivate') {
        return { status: 0, stdout: JSON.stringify({ type: 'file', html_url: 'https://github.com/acme/private-skills/blob/feat/private/docs/guide.md' }), stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
    });
    expect(slashRefRes).toEqual({ live: true, status: 200, via: 'gh-api' });

    // Pinned 403 (e.g., unauthenticated rate limit) followed by default-host 404 maps to not-found after 2 calls.
    const forbiddenNotFoundCalls: string[][] = [];
    const forbiddenNotFoundRes = probePrivateGitHubLink('https://github.com/acme/missing', (_cmd, args) => {
      forbiddenNotFoundCalls.push(args);
      return args.includes('--hostname')
        ? { status: 1, stdout: '', stderr: 'gh: API rate limit exceeded (HTTP 403)' }
        : { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
    });
    expect(forbiddenNotFoundRes).toEqual({ live: false, status: 404, error: 'private GitHub target not found' });
    expect(forbiddenNotFoundCalls).toHaveLength(2);
  });

  test('repo root and .git fall back to git ls-remote when gh is unavailable or unauthenticated', async () => {
    for (const ghRes of [
      { status: null, stdout: '', stderr: '', errorCode: 'ENOENT' },
      { status: 1, stdout: '', stderr: 'To get started with GitHub CLI, please run: gh auth login' },
    ]) {
      const seen: Array<{ cmd: string; args: string[] }> = [];
      const runner: ProbeCommandRunner = (cmd, args) => {
        seen.push({ cmd, args });
        if (cmd === 'gh') return ghRes;
        return { status: 0, stdout: '322312e5630d20cacd126a6c53b7297b943e08c9\tHEAD\n', stderr: '' };
      };
      const r = mkLinksRun([
        { label: 'Private git clone', url: 'https://github.com/acme/private-skills.git', login_gated: true, install: true },
        { label: 'Private repo home', url: 'https://github.com/acme/private-skills', login_gated: true },
      ]);
      const out = await checkLinks(r.dir, AS, async () => ({ status: 404 }), () => T0, url => probePrivateGitHubLink(url, runner));
      if ('error' in out) throw new Error(out.error.detail);
      expect(out.receipts.map(x => ({ verdict: x.verdict, status: x.status, probe: x.probe }))).toEqual([
        { verdict: 'live', status: 200, probe: 'git-ls-remote' },
        { verdict: 'live', status: 200, probe: 'git-ls-remote' },
      ]);
      expect(seen.filter(s => s.cmd === 'git')).toEqual([
        { cmd: 'git', args: ['ls-remote', '--', 'https://github.com/acme/private-skills.git', 'HEAD'] },
        { cmd: 'git', args: ['ls-remote', '--', 'https://github.com/acme/private-skills.git', 'HEAD'] },
      ]);
    }
  });

  test('login_gated 404 on nonexistent private GitHub repo, tag, asset, unfinished starter asset, commit, PR, issue, blob, tree or wrong type stays down', async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const runner: ProbeCommandRunner = (cmd, args) => {
      calls.push({ cmd, args });
      const endpoint = args.find(a => a.startsWith('repos/')) ?? '';
      if (endpoint === 'repos/acme/private-skills/releases/tags/v1.2.3') {
        return {
          status: 0,
          stdout: JSON.stringify({
            html_url: 'https://github.com/acme/private-skills/releases/tag/v1.2.3',
            assets: [
              { name: 'real-asset.dmg', state: 'uploaded', url: 'https://github.com/acme/private-skills/releases/download/v1.2.3/real-asset.dmg' },
              { name: 'unfinished-asset.dmg', state: 'starter', url: 'https://github.com/acme/private-skills/releases/download/v1.2.3/unfinished-asset.dmg' },
            ],
          }),
          stderr: '',
        };
      }
      if (endpoint === 'repos/acme/private-skills/commits/deadbeefdead') {
        return { status: 1, stdout: '', stderr: 'gh: No commit found for SHA: deadbeefdead (HTTP 422)' };
      }
      if (endpoint.startsWith('repos/acme/private-skills/git/matching-refs/')) {
        return { status: 0, stdout: '[]', stderr: '' };
      }
      if (endpoint === 'repos/acme/private-skills/contents/docs?ref=main') {
        return { status: 0, stdout: JSON.stringify({ type: 'dir', html_url: 'https://github.com/acme/private-skills/tree/main/docs' }), stderr: '' };
      }
      if (endpoint === 'repos/acme/private-skills/contents/README.md?ref=main') {
        return { status: 0, stdout: JSON.stringify({ type: 'file', html_url: 'https://github.com/acme/private-skills/blob/main/README.md' }), stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
    };

    const badUrls = [
      'https://github.com/acme/does-not-exist.git',
      'https://github.com/acme/private-skills/releases/tag/v9.9.9',
      'https://github.com/acme/private-skills/releases/download/v1.2.3/typo-asset.dmg',
      'https://github.com/acme/private-skills/releases/download/v1.2.3/unfinished-asset.dmg',
      'https://github.com/acme/private-skills/commit/deadbeefdead',
      'https://github.com/acme/private-skills/pull/999999',
      'https://github.com/acme/private-skills/issues/999999',
      'https://github.com/acme/private-skills/blob/main/missing.md',
      'https://github.com/acme/private-skills/tree/main/missing-dir',
      'https://github.com/acme/private-skills/blob/main/docs',
      'https://github.com/acme/private-skills/tree/main/README.md',
    ];
    const r = mkLinksRun(badUrls.map((url, idx) => ({ label: `Bad ${idx + 1}`, url, login_gated: true, ...(idx === 0 ? { install: true } : {}) })));
    const out = await checkLinks(r.dir, AS, async () => ({ status: 404 }), () => T0, url => probePrivateGitHubLink(url, runner));
    if ('error' in out) throw new Error(out.error.detail);
    for (const receipt of out.receipts) {
      expect(receipt.verdict).toBe('down');
      expect(receipt.status).toBe(404);
      expect(receipt.probe).toBeUndefined();
      expect(receipt.error).toBeTruthy();
    }
    expect(out.receipts[2]!.error).toBe('GitHub release asset not found');
    expect(out.receipts[3]!.error).toBe('GitHub release asset not found');
    expect(out.receipts[9]!.error).toBe('private GitHub blob path is not a file');
    expect(out.receipts[10]!.error).toBe('private GitHub tree path is not a directory');
    // Authenticated gh returning 404 for a nonexistent repo must not fall back to git ls-remote.
    expect(calls.some(c => c.cmd === 'git')).toBe(false);
  });

  test('login_gated: false (public) GitHub 404, non-GitHub 404, spoofed hosts, non-HTTPS, unknown subpaths and traversal fail closed without running gh/git', async () => {
    const probeCalls: string[] = [];
    const spyProbe: GitHubLinkProbe = url => {
      probeCalls.push(url);
      return { live: true, status: 200, via: 'gh-api' };
    };

    // 1. Public GitHub link (login_gated omitted/false) must NEVER invoke auth probe.
    const pub = mkLinksRun([
      { label: 'Accidentally private repo', url: 'https://github.com/acme/private-skills.git', install: true },
      { label: 'Public explicit false', url: 'https://github.com/acme/private-skills', login_gated: false },
    ]);
    const pubOut = await checkLinks(pub.dir, AS, async () => ({ status: 404 }), () => T0, spyProbe);
    if ('error' in pubOut) throw new Error(pubOut.error.detail);
    expect(pubOut.receipts.map(x => [x.verdict, x.status, x.login_gated])).toEqual([
      ['down', 404, false],
      ['down', 404, false],
    ]);
    expect(probeCalls).toEqual([]);

    // 2. Non-GitHub hosts, spoofed GitHub domains, non-HTTPS, custom port, embedded credentials must NEVER invoke auth probe.
    const nonGitHub = [
      'https://example.com/private',
      'https://github.com.evil.test/acme/private-skills',
      'https://evilgithub.com/acme/private-skills',
      'https://api.github.com/repos/acme/private-skills',
      'https://github.com@evil.test/acme/private-skills',
      `https://user:${['test', 'cred'].join('-')}@github.com/acme/private-skills`,
      'http://github.com/acme/private-skills',
      'https://github.com:8443/acme/private-skills',
    ];
    const nonGhRun = mkLinksRun(nonGitHub.map((url, idx) => ({ label: `Host ${idx + 1}`, url, login_gated: true, ...(idx === 0 ? { install: true } : {}) })));
    const nonGhOut = await checkLinks(nonGhRun.dir, AS, async () => ({ status: 404 }), () => T0, spyProbe);
    if ('error' in nonGhOut) throw new Error(nonGhOut.error.detail);
    expect(nonGhOut.receipts.every(x => x.verdict === 'down' && x.status === 404)).toBe(true);
    expect(probeCalls).toEqual([]);

    // 3. Unknown GitHub subpaths and traversal/control-char attacks fail closed without invoking gh or git.
    const cmdCalls: Array<{ cmd: string; args: string[] }> = [];
    const forbidRunner: ProbeCommandRunner = (cmd, args) => {
      cmdCalls.push({ cmd, args });
      return { status: 0, stdout: '', stderr: '' };
    };
    const rejectedGitHubUrls = [
      'https://github.com/acme',
      'https://github.com/acme/private-skills/settings',
      'https://github.com/acme/private-skills/wiki/Home',
      'https://github.com/acme/private-skills/blob/main',
      'https://github.com/acme/private-skills/blob/main/README.md/',
      'https://github.com/acme/private-skills/tree',
      'https://github.com/acme/private-skills/issues',
      'https://github.com/acme/private-skills/issues/0',
      'https://github.com/acme/private-skills/pull/abc',
      'https://github.com/acme/private-skills/commit/not-a-sha',
      'https://github.com/acme/private-skills/releases/tag/',
      'https://github.com/acme/private-skills/releases/download/v1.0.0',
      'https://github.com/acme/.git',
      'https://github.com/acme/..git',
      'https://github.com/acme/...git',
      'https://github.com/acme/private-skills.git/',
      'https://github.com/acme/private-skills/blob/main/../../etc/passwd',
      'https://github.com/acme/private-skills/blob/main/%2e%2e/secret',
      'https://github.com/acme/private-skills/blob/main/a%2fb',
      'https://github.com/acme/private-skills/blob/main/a%5cb',
      'https://github.com/acme/private-skills/releases/tag/v1%00',
    ];
    for (const bad of rejectedGitHubUrls) {
      const res = probePrivateGitHubLink(bad, forbidRunner);
      expect(res.live).toBe(false);
      expect(res.status).toBe(404);
    }
    expect(cmdCalls).toEqual([]);
  });

  test('unauthenticated gh fallback, forbidden and timeout fail closed with clean errors and zero leaked secrets', async () => {
    const ghSecret = ['ghp', 'TESTFAKE01234567890123456789'].join('_');
    const gitSecret = ['ghs', 'TESTFAKE98765432109876543210'].join('_');
    const seen: Array<{ cmd: string; args: string[] }> = [];
    const runner: ProbeCommandRunner = (cmd, args) => {
      seen.push({ cmd, args });
      if (cmd === 'gh') {
        return {
          status: 1,
          stdout: JSON.stringify({ message: 'Bad credentials', detail: ghSecret }),
          stderr: `gh: Bad credentials (HTTP 401) ${'Authorization'}: ${'Bearer'} ${ghSecret}`,
        };
      }
      return {
        status: 128,
        stdout: '',
        stderr: `fatal: Authentication failed for 'https://${'x-access-token'}:${gitSecret}@github.com/acme/private-skills.git/'`,
      };
    };

    const r = mkLinksRun([
      { label: 'Private git repo', url: 'https://github.com/acme/private-skills.git', login_gated: true, install: true },
      { label: 'Private release tag', url: 'https://github.com/acme/private-skills/releases/tag/v1.0.0', login_gated: true },
    ]);
    const out = await checkLinks(r.dir, AS, async () => ({ status: 404 }), () => T0, url => probePrivateGitHubLink(url, runner));
    if ('error' in out) throw new Error(out.error.detail);
    expect(out.receipts[0]).toMatchObject({
      verdict: 'down',
      status: 404,
      error: 'authenticated GitHub probe unavailable (gh not authenticated; git ls-remote failed)',
    });
    expect(out.receipts[1]).toMatchObject({
      verdict: 'down',
      status: 404,
      error: 'authenticated GitHub probe unavailable (gh not authenticated)',
    });
    // git ls-remote runs only for the repo root/.git URL, not for /releases/tag/<tag>.
    expect(seen.filter(c => c.cmd === 'git')).toHaveLength(1);

    const serialized = JSON.stringify(out.receipts) + JSON.stringify(decide(r.dir, BUILD, T0).reasons);
    expect(serialized).not.toContain(ghSecret);
    expect(serialized).not.toContain(gitSecret);
    expect(serialized).not.toContain('Authorization');
    expect(serialized).not.toContain('Bearer');
    expect(serialized).not.toContain('x-access-token');

    const forbidden = probePrivateGitHubLink('https://github.com/acme/private-skills', () => ({
      status: 1,
      stdout: '',
      stderr: `gh: Resource not accessible (HTTP 403) token=${ghSecret}`,
    }));
    expect(forbidden).toEqual({ live: false, status: 404, error: 'authenticated GitHub probe forbidden (HTTP 403)' });
    expect(JSON.stringify(forbidden)).not.toContain(ghSecret);

    const timedOut = probePrivateGitHubLink('https://github.com/acme/private-skills', () => ({
      status: null,
      stdout: '',
      stderr: `timed out with ${ghSecret}`,
      errorCode: 'ETIMEDOUT',
    }));
    expect(timedOut).toEqual({ live: false, status: 404, error: 'authenticated GitHub probe timed out' });
    expect(JSON.stringify(timedOut)).not.toContain(ghSecret);
  });
});

describe('the full-house layout gate (GSTA-908)', () => {
  const WEB = { platform: 'web' as const, commit: COMMIT, deploy: 'web-12' };
  const STATES = JSON.stringify({ version: 1, states: [{ name: 'eight players', url: 'http://127.0.0.1:1/?fixture=full-house' }] });
  const WAIVERS = JSON.stringify({ version: 1, waivers: [{ rule: 'text-clipped', locator: 'span.pad-name', reason: 'names show in full on each phone' }] });
  const FH = { states: 'states.json', within: '.pads', wait_for: '.pads .pad:nth-child(8)', limits: '8 players, 12-character names, scores to -$99,999' };
  const webRun = (fh: unknown = FH, files: Record<string, string> = { 'states.json': STATES }) => {
    const work = fresh('fh'), planPath = path.join(work, 'plan.md');
    fs.writeFileSync(planPath, AUTOPLAN);
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(work, name), body);
    const r = startRun({ root: fresh('root'), app: 'partygame', planPath, build: WEB, play: playWith({ full_house: fh }), playDir: work, holding: HOLDING, builder: 'anthropic/claude-fable-5-2', checker: CHECKER, now: T0 });
    return { r, work };
  };
  const receipt = (dir: string, m: { build: { fingerprint: string }; full_house?: { states_sha256: string; waivers_sha256: string | null } }, o: Record<string, unknown> = {}) => {
    fs.mkdirSync(path.join(dir, 'layout'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'layout', `${++n}.json`), JSON.stringify({ schema_version: 1, kind: 'first-use-layout', at: T0.toISOString(), build_fingerprint: m.build.fingerprint,
      states_sha256: m.full_house!.states_sha256, waivers_sha256: m.full_house!.waivers_sha256, viewports: ['1920x1080'], within: '.pads', origins: ['http://127.0.0.1:1'], gstack_version: 'test',
      verdict: 'clean', code: 'OK', open: 0, waived: 0, findings: [], incomplete: [], ...o }));
  };
  const fhReasons = (dir: string) => decide(dir, WEB, T0).reasons.filter(x => x.startsWith('full_house'));

  test('a web play spec names its crowded screens or says none; other platforms may leave it out', () => {
    expect(checkPlaySpec(PLAY, 'web')).toMatchObject({ error: { code: 'FIRST_USE_PLAY_SPEC_INCOMPLETE', detail: expect.stringContaining('Full-house layout (full_house: a web build names its crowded screens') } });
    const none = checkPlaySpec({ ...PLAY, full_house: 'none: one static page with no lists' }, 'web');
    expect('spec' in none && none.spec.full_house).toBe('none: one static page with no lists');
    expect(checkPlaySpec({ ...PLAY, full_house: 'skip it' }, 'web')).toMatchObject({ error: { detail: expect.stringContaining('must read "none: <reason>"') } });
    expect(checkPlaySpec({ ...PLAY, full_house: { states: 's.json', within: 'main' } }, 'web')).toMatchObject({ error: { detail: expect.stringContaining('needs wait_for, limits') } });
    expect(checkPlaySpec({ ...PLAY, full_house: { ...FH, viewports: ['wide'] } }, 'web')).toMatchObject({ error: { detail: expect.stringContaining('viewports must be a list') } });
    const ios = checkPlaySpec(PLAY, 'ios');
    expect('spec' in ios && 'full_house' in ios.spec).toBe(false);
  });

  test('start freezes the state file and waivers by hash, relative to the play spec, and refuses an unreadable or malformed one', () => {
    const { r } = webRun({ ...FH, waivers: 'waivers.json' }, { 'states.json': STATES, 'waivers.json': WAIVERS });
    if ('error' in r) throw new Error(r.error.detail);
    expect(r.manifest.full_house).toMatchObject({ limits: FH.limits, states_parsed: [{ name: 'eight players' }], waivers_parsed: [{ rule: 'text-clipped' }], states_sha256: expect.stringMatching(/^[0-9a-f]{64}$/), waivers_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(webRun(FH, {}).r).toMatchObject({ error: { code: 'FIRST_USE_PLAY_SPEC_INCOMPLETE', detail: expect.stringContaining("full_house.states states.json can't be read") } });
    expect(webRun(FH, { 'states.json': '{"version":1,"states":[]}' }).r).toMatchObject({ error: { code: 'FIRST_USE_PLAY_SPEC_INCOMPLETE', detail: expect.stringContaining('BAD_STATE_FILE') } });
    const brief = renderBrief(r.manifest, r.dir);
    expect(brief).toContain('## The crowded screens');
    expect(brief).toContain('- text-clipped at "span.pad-name": names show in full on each phone');
  });

  test('check refuses until a clean layout receipt for this build and these frozen files exists', () => {
    const { r } = webRun();
    if ('error' in r) throw new Error(r.error.detail);
    expect(fhReasons(r.dir)).toEqual([`full_house_unchecked: measure the crowded screens (${FH.limits}) with gstack-first-use layout --run <dir>`]);
    receipt(r.dir, r.manifest, { states_sha256: 'f'.repeat(64) });
    expect(fhReasons(r.dir)[0]).toStartWith('full_house_unchecked');
    receipt(r.dir, r.manifest, { verdict: 'open', code: 'OPEN', open: 2, findings: [{ rule: 'text-overlap', evidence: '[eight players 1920px] "$1,200" and "SCREW" are painted on top of each other' }] });
    expect(fhReasons(r.dir)).toEqual(['full_house_open: 2 cut-off or overlapping text at the declared limits; first: [eight players 1920px] "$1,200" and "SCREW" are painted on top of each other']);
    receipt(r.dir, r.manifest);
    expect(fhReasons(r.dir)).toEqual([]);
    receipt(r.dir, r.manifest, { verdict: 'maybe' });
    expect(fhReasons(r.dir)).toEqual(['full_house_unchecked: the newest layout record has no clean, open or incomplete verdict (maybe); rerun gstack-first-use layout --run <dir>']);
    receipt(r.dir, r.manifest);
    fs.writeFileSync(path.join(r.dir, 'layout', 'zz-half-written.json'), '{"schema_version": 1, "verdict": "op');
    expect(decide(r.dir, WEB, T0).reasons).toContain('record_unreadable: layout/zz-half-written.json');
  });

  test('the try-it message names the checked limits and every waived cut', () => {
    const { r } = webRun();
    if ('error' in r) throw new Error(r.error.detail);
    receipt(r.dir, r.manifest, { waived: 2, findings: [
      { rule: 'text-clipped', evidence: '[eight players 1920px] span cuts off its text: 40% of "Meet at noon" shows at footer > span', locator: 'footer > span', waiver: 'names show in full on each phone' },
      { rule: 'text-overlap', evidence: '[eight players 1920px] "HOST" and "-$800" are painted on top of each other (20x10px, over 2px) at span.badge', locator: 'span.badge', waiver: 'the host badge is a sticker by design' }] });
    const d = decide(r.dir, WEB, T0);
    const msg = renderPlayMessage({ ...d, links: [{ checked_at: T0.toISOString() } as never] }, T0);
    expect(msg).toContain(`**Checked at the limits:** the builder declared them as ${FH.limits}; gstack measured those screens at 1920x1080 and found no cut-off or overlapping text beyond the 2 left on purpose above.`);
    expect(msg).toContain("- On a crowded screen, cut short on purpose: [eight players 1920px] span cuts off its text: 40% of \"Meet at noon\" shows (the builder's reason: names show in full on each phone)");
    expect(msg).toContain("- On a crowded screen, overlapping on purpose: [eight players 1920px] \"HOST\" and \"-$800\" are painted on top of each other (20x10px, over 2px) (the builder's reason: the host badge is a sticker by design)");
  });

  test('layout with no browser writes an incomplete receipt that check refuses, and a run with none has nothing to measure', async () => {
    const { r } = webRun();
    if ('error' in r) throw new Error(r.error.detail);
    const out = await runLayout(r.dir, { engine: () => ({ engine: null, probe: { ok: false, reason: 'NEEDS_ASIDE', detail: 'test' }, error: 'no browser available (test)' }) as never }, () => T0);
    if ('error' in out) throw new Error(out.error.detail);
    expect([out.receipt.verdict, out.receipt.code, out.receipt.incomplete[0]?.code]).toEqual(['incomplete', 'NO_BROWSER', 'NO_BROWSER']);
    expect(fhReasons(r.dir)[0]).toStartWith('full_house_incomplete: NO_BROWSER: eight players at ');
    const none = webRun('none: one static page');
    if ('error' in none.r) throw new Error(none.r.error.detail);
    expect(fhReasons(none.r.dir)).toEqual([]);
    expect(await runLayout(none.r.dir)).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('none: one static page') } });
  });
  test('an interrupted layout write leaves no half-written record behind', async () => {
    const { r } = webRun();
    if ('error' in r) throw new Error(r.error.detail);
    const real = fs.writeFileSync;
    const spy = spyOn(fs, 'writeFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, data: string, ...rest: unknown[]) => {
      if (!String(file).includes(`${path.sep}layout${path.sep}`)) return real(file, data, ...(rest as [fs.WriteFileOptions]));
      real(file, data.slice(0, 20), ...(rest as [fs.WriteFileOptions]));
      throw new Error('ENOSPC: no space left on device');
    }) as typeof fs.writeFileSync);
    let out: Awaited<ReturnType<typeof runLayout>>;
    try { out = await runLayout(r.dir, { engine: () => ({ engine: null, probe: { ok: false, reason: 'NEEDS_ASIDE', detail: 'test' }, error: 'no browser available (test)' }) as never }, () => T0); } finally { spy.mockRestore(); }
    expect(out).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('ENOSPC') } });
    expect(fs.readdirSync(path.join(r.dir, 'layout'))).toEqual([]);
    expect(decide(r.dir, WEB, T0).reasons.filter(x => x.startsWith('record_unreadable'))).toEqual([]);
    expect(fhReasons(r.dir)[0]).toStartWith('full_house_unchecked');
    fs.rmSync(path.join(r.dir, 'layout'), { recursive: true });
    fs.writeFileSync(path.join(r.dir, 'layout'), 'not a directory');
    expect(await runLayout(r.dir, { engine: () => ({ engine: null, probe: { ok: false, reason: 'NEEDS_ASIDE', detail: 'test' }, error: 'no browser available (test)' }) as never }, () => T0)).toMatchObject({ error: { code: 'FIRST_USE_RECORD_INVALID', detail: expect.stringContaining('cannot write') } });
  });
});

describe('gstack-first-use (CLI, temporary HOME and drive)', () => {
  const BIN = path.join(ROOT, 'bin', 'gstack-first-use');
  const realDrive = path.join(os.homedir(), '.capy', 'drive');
  const realRecords = () => { try { return fs.readdirSync(realDrive).filter(d => fs.existsSync(path.join(realDrive, d, 'first-use'))).map(d => `${d}:${fs.readdirSync(path.join(realDrive, d, 'first-use')).join(',')}`); } catch { return []; } };
  let server: ReturnType<typeof Bun.serve>;
  let home: string, env: Record<string, string>;
  const before = realRecords();
  beforeAll(() => {
    server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: req => new Response('ok', { status: new URL(req.url).pathname === '/account' ? 403 : 200 }) });
    home = fresh('home');
    fs.mkdirSync(path.join(home, '.capy', 'drive', 'user-ada-example'), { recursive: true });
    env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GSTACK_')).map(([k, v]) => [k, v ?? '']));
    Object.assign(env, { HOME: home, GSTACK_CAPY: '1', GSTACK_STATE_ROOT: path.join(home, 'state') });
  });
  afterAll(() => server?.stop(true));
  /** Only the links check goes through the local proxy, so the layout check's browser never does. */
  const proxied = () => ({ ...env, HTTP_PROXY: `http://127.0.0.1:${server.port}`, http_proxy: `http://127.0.0.1:${server.port}`, NO_PROXY: '', no_proxy: '' });
  const cli = async (...args: string[]) => {
    const p = Bun.spawn([process.execPath, BIN, ...args], { env: args[0] === 'links' ? proxied() : env, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { stdout, stderr, code };
  };

  test('layout prints its verdict lines and exits 4 when a crowded screen was not measured, 3 when there is nothing to measure', async () => {
    const work = fresh('cli-layout');
    const plan = path.join(work, 'plan.md');
    fs.writeFileSync(plan, AUTOPLAN);
    fs.writeFileSync(path.join(work, 'states.json'), JSON.stringify({ version: 1, states: [{ name: 'eight players', url: 'http://127.0.0.1:1/?fixture=full-house' }] }));
    const begin = async (fullHouse: unknown) => {
      const play = path.join(work, `play-${++n}.json`);
      fs.writeFileSync(play, JSON.stringify(viaProxy({ full_house: fullHouse })));
      const r = await cli('start', '--app', 'partygame', '--plan', plan, '--play', play, '--platform', 'web', '--commit', COMMIT, '--deploy', 'web-12', '--holding', 'none', '--holding-defects', 'none', '--builder', 'anthropic/claude-opus-5-5', '--checker', CHECKER);
      expect(r.code).toBe(0);
      return /^FIRST_USE_RUN: (.+)$/m.exec(r.stdout)![1]!;
    };
    const dir = await begin({ states: 'states.json', within: '.pads', wait_for: '.pads .pad:nth-child(8)', limits: '8 players', viewports: ['1280x720'] });
    const out = await cli('layout', '--run', dir);
    expect(out.code).toBe(4);
    expect(out.stdout).toMatch(/^FIRST_USE_LAYOUT: incomplete code=[A-Z_]+ open=0 waived=0 viewports=1280x720 within=\.pads receipt=/m);
    expect(out.stdout).toMatch(/^LAYOUT_INCOMPLETE: state=eight players viewport=1280x720 code=[A-Z_]+ .* \| fix: .*\(docs\/design-lint\.md#app-code-/m);
    const check = await cli('check', '--run', dir, '--platform', 'web', '--commit', COMMIT, '--deploy', 'web-12');
    expect([check.code, check.stdout + check.stderr]).toEqual([3, expect.stringContaining('full_house_incomplete')]);
    const none = await cli('layout', '--run', await begin('none: one static page'));
    expect([none.code, none.stderr]).toEqual([3, expect.stringContaining('no crowded screens to measure')]);
  }, 60_000);

  test('start, brief, record, predict, links, message, score and show in the owner\'s private drive', async () => {
    const work = fresh('cli');
    const plan = path.join(work, 'plan.md'), play = path.join(work, 'play.json');
    fs.writeFileSync(plan, AUTOPLAN);
    fs.writeFileSync(play, JSON.stringify(viaProxy()));
    const build = ['--platform', 'ios', '--commit', COMMIT, '--testflight', '17'];
    const holding = ['--holding', 'TestFlight build 16', '--holding-defects', 'none'];
    expect((await cli('start', '--app', 'plantpal', '--plan', plan, '--play', play, ...build, '--builder', 'anthropic/claude-opus-5-5', '--checker', CHECKER)).stderr).toContain('--holding, --holding-defects');
    const begun = await cli('start', '--app', 'plantpal', '--plan', plan, '--play', play, ...build, '--phone-build', PHONE_BUILD, ...holding, '--builder', 'anthropic/claude-opus-5-5', '--checker', CHECKER);
    expect(begun.code).toBe(0);
    const dir = /^FIRST_USE_RUN: (.+)$/m.exec(begun.stdout)![1]!;
    expect(dir.startsWith(path.join(home, '.capy', 'drive', 'user-ada-example', 'first-use', 'plantpal') + path.sep)).toBe(true);
    expect(begun.stdout).toContain('FIRST_USE_FROZEN: 8 steps (5 day-one actions) quotes=2');
    expect(begun.stdout).toContain('  2. Sign in with the account above (writes: a Plantpal account)');

    const early = await cli('message', '--run', dir, ...build);
    expect(early.code).toBe(3);
    expect(early.stdout).toBe('');
    expect(early.stderr).toContain('(FIRST_USE_REFUSED)');
    expect(early.stderr).toContain('step_1_not_played');

    const brief = await cli('brief', '--run', dir);
    expect(brief.stdout).toContain('# Cold first-use check: plantpal');
    expect(brief.stderr).toContain('DISPATCH: give this brief');

    for (let s = 1; s <= STEPS; s++) {
      const one = await cli('record', '--run', dir, '--step', String(s), '--verdict', 'useful', '--line', 'works', '--evidence', shot(work, `s${s}.png`, `s${s}`), '--device', 'iPhone 17 Pro (cloud)', '--account', PLAY.account, '--target', TARGET, '--by', CHECKER);
      expect(one.code).toBe(0);
    }
    expect((await cli('predict', '--run', dir, '--score', '6', '--why', 'reminder works, adding is slow', '--by', CHECKER)).stdout).toContain('FIRST_USE_PREDICTED: 6');
    expect((await cli('links', '--run', dir)).code).toBe(1);
    const links = await cli('links', '--run', dir, '--account', PLAY.account, '--device-class', 'ios');
    expect(links.code).toBe(0);
    expect(links.stdout).toContain('LINK: live status=403 as=ios');

    expect((await cli('check', '--run', dir, ...build)).code).toBe(3);
    const vgPng = realPng(work, 'cli-vg.png', 'cli-screen');
    const vgSha = sha256File(vgPng);
    const vgFp = /build_fingerprint=([^;]+)/.exec(begun.stdout)![1]!;
    const vg = await cli(
      'visual-gate', '--run', dir,
      '--build-fingerprint', vgFp,
      '--form-factor', 'iPhone 17 Pro (393x852)',
      '--screenshot', vgPng,
      '--benchmark', 'appllama|Things 3|appllama:things-3/today|Matched typographic hierarchy and tap targets',
      '--judge', `google/gemini-4-carbon|pass|Strong hierarchy and native spacing|${vgSha}`,
      '--judge', `openai/gpt-6.2-astra|pass|Zero layout, truncation, or taste defects|${vgSha}`,
    );
    expect(vg.code).toBe(0);
    expect(vg.stdout).toMatch(/^FIRST_USE_VISUAL_GATE: pass screenshots=1 benchmarks=1 judges=google\/gemini-4-carbon,openai\/gpt-6\.2-astra open_p0=0 open_p1=0 receipt=/m);

    const check = await cli('check', '--run', dir, ...build);
    expect(check.stdout).toMatch(/^FIRST_USE: pass app=plantpal build=c0ffee000000, TestFlight build 17 steps=8\/8 thin=0 notices=0 links=2\/2 checker=openai\/gpt-6.2-sol predicted=6$/m);
    const msg = await cli('message', '--run', dir, ...build);
    expect(msg.code).toBe(0);
    expect(msg.stdout).toContain('10. **Reply word:** played');
    expect(msg.stdout).toContain('**The build on your device now:** TestFlight build 16. Known defects in it: none.');
    expect((await cli('check', '--run', dir, '--platform', 'ios', '--commit', COMMIT, '--testflight', '18')).code).toBe(3);

    expect((await cli('score', '--run', dir, '--score', '4', '--words', '4, Talk is slow', '--by', 'Example Captain')).code).toBe(0);
    const show = await cli('show', '--run', dir, '--json');
    expect(JSON.parse(show.stdout)).toMatchObject({ passed: 8, steps: 8, predicted: 6, owner: { score: 4, words: '4, Talk is slow' }, gap: -2 });
    expect(realRecords()).toEqual(before);
  });

  test('a run outside the record root and a second user drive refuse', async () => {
    const outside = fresh('outside');
    const r = await cli('show', '--run', outside);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('is outside the record root');
    fs.mkdirSync(path.join(home, '.capy', 'drive', 'user-bo-example'), { recursive: true });
    const two = await cli('root');
    expect(two.code).toBe(3);
    expect(two.stderr).toContain('(FIRST_USE_NO_PRIVATE_DRIVE)');
    fs.rmSync(path.join(home, '.capy', 'drive', 'user-bo-example'), { recursive: true });
  });
});
