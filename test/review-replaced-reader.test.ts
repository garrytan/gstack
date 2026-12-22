/**
 * An outside reader refused in one folder of a run and answered by its replacement there, while an earlier folder of the
 * same run still plans the refused reader.
 *
 * Value: protects=gstack-ship-release finish completes once the replacement answered, and stays incomplete when no replacement did;
 * fails_when=the earlier folder's plan keeps the replaced reader required, or a superseded_by link alone excuses a reader nobody read for;
 * why_new=the same-folder retry is covered in test/review-decoupled-light-reliability.test.ts, never two folders;
 * seam=lib/review-stages.ts evaluateRunStages, gstack-review-dispatch, gstack-ship-release; no_claim=live provider refusals.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promptHash } from '../lib/review-brief';
import { appendEvent, collect, recordJudgment, recordSent } from '../lib/review-ledger';
import { writeManifest, type Manifest, type PassReader } from '../lib/review-pass';
import { evaluateRunStages } from '../lib/review-stages';
import { RELEASE, shipFixture, type ShipFx } from './helpers/ship-bin-fixture';

setDefaultTimeout(120_000);
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const OV = 'outside-voice';
const NEW = 'outside-voice/gemini-4-carbon';
const TREE = `${'a'.repeat(40)} /workspace/sample-repo`;
const OLD_TREE = `${'b'.repeat(40)} /workspace/sample-repo`;

type Did = 'planned' | 'sent' | 'refused' | 'answered';
interface Reader { reader: string; did: Did; by?: string; tree?: string }
type Folders = Record<string, Reader[]>;

/** A run directory whose folders are written in order, a second apart, each with its own manifest and ledger. */
function makeRun(folders: Folders): string[] {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-replaced-reader-'));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return Object.entries(folders).map(([pass, readers], n) => {
    const dir = path.join(root, pass);
    fs.mkdirSync(dir);
    const ledger = path.join(dir, 'review-ledger.jsonl');
    const merged = path.join(dir, 'merged.jsonl');
    for (const { reader, did, tree = TREE } of readers) {
      if (did === 'planned') continue;
      const brief = path.join(dir, `${reader.replace(/\W/g, '-')}.prompt.md`);
      const body = `Brief for ${reader} in ${pass}\n`;
      fs.writeFileSync(brief, body);
      appendEvent(ledger, { event: 'rendered', reader, role: OV, name: reader.split('/')[1] ?? null, file: brief, sha256: promptHash(body), bytes: body.length, pass, stage: 'voices', workdir: '/workspace/sample-repo', tree, verdict: 1 });
      expect(recordSent(ledger, reader, body).ok).toBe(true);
      if (did === 'sent') continue;
      const reply = did === 'refused' ? 'cyber_policy: request blocked\n' : `REVIEWED_TREE: ${tree}\nREVIEW_VERDICT: blocking=0\n\nNo defects found.\n\nRecommendation: Ship as-is.\n`;
      const out = path.join(dir, `${reader.replace(/\W/g, '-')}.out.txt`);
      fs.writeFileSync(out, reply);
      collect(ledger, reader, reply, merged, out, did === 'refused' ? 'cyber_policy_refused' : undefined);
    }
    if (readers.some(r => r.did === 'refused' || r.did === 'answered')) {
      const judged = path.join(dir, 'judged.jsonl');
      fs.writeFileSync(judged, '');
      if (!fs.existsSync(merged)) fs.writeFileSync(merged, '');
      expect(recordJudgment(ledger, [], [], judged, merged).ok).toBe(true);
    }
    if (fs.existsSync(ledger)) {
      const at = (i: number) => new Date(Date.parse('2026-12-01T00:00:00Z') + n * 60_000 + i * 1000).toISOString();
      fs.writeFileSync(ledger, fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map((l, i) => JSON.stringify({ ...JSON.parse(l), at: at(i) }) + '\n').join(''));
    }
    const planned = readers.map(({ reader, did, by }): PassReader => ({
      reader, stage: 'voices', title: `ship ${pass} ${reader}`, role: OV, state: did === 'planned' ? 'planned' : did === 'sent' ? 'created' : 'collected', ...(by ? { superseded_by: by } : {}),
    }));
    writeManifest(path.join(dir, 'pass-manifest.json'), {
      version: 1, pass, out: dir, ledger, merged, base: 'main', diff_base: 'c'.repeat(40), stack: 'node', test_fw: 'bun', learnings: null, checklist_root: dir, next: 'full', plan_lines: [], readers: planned,
    } as Manifest);
    return ledger;
  });
}

/** The verdict, which must be the same whichever order the folders are read in. */
function judgeRun(folders: Folders): { complete: boolean; open: string[] } {
  const ledgers = makeRun(folders);
  const [one, two] = [ledgers, [...ledgers].reverse()].map(order => {
    const r = evaluateRunStages({ ledgers: order, currentTree: TREE, workdirClean: true })!;
    return { complete: r.review_complete, open: [...r.incomplete, ...r.stale].map(s => `${s.reader}: ${s.reason}`).sort() };
  });
  expect(two).toEqual(one!);
  return one!;
}

const other: Reader = { reader: 'outside-voice/earlier', did: 'answered' };
const planned: Reader[] = [other, { reader: OV, did: 'planned' }];
const refused: Reader = { reader: OV, did: 'refused', by: NEW };

describe('a reader replaced in another folder of the run', () => {
  test('is done once its replacement answered', () => {
    expect(judgeRun({ p1: planned, v1: [refused, { reader: NEW, did: 'answered' }] })).toEqual({ complete: true, open: [] });
  });

  test('is done once the last replacement in a chain answered', () => {
    const chain: Reader[] = [refused, { reader: NEW, did: 'refused', by: 'outside-voice/next' }, { reader: 'outside-voice/next', did: 'answered' }];
    expect(judgeRun({ p1: planned, v1: chain })).toEqual({ complete: true, open: [] });
  });

  test.each([
    ['refused too', [refused, { reader: NEW, did: 'refused' }], [`${NEW}: provider_refused`]],
    ['was planned but never started', [refused, { reader: NEW, did: 'planned' }], [`${NEW}: not_rendered`]],
    ['was started but never collected', [refused, { reader: NEW, did: 'sent' }], [`${NEW}: not_collected`]],
    ['answered for older code', [refused, { reader: NEW, did: 'answered', tree: OLD_TREE }], [`${NEW}: tree_changed`]],
    ['is named but not in any plan', [refused], [`${OV}: provider_refused`]],
    ['is named but not in any plan, and the reader never ran', [{ reader: 'outside-voice/later', did: 'answered' }, { reader: OV, did: 'planned', by: NEW }], [`${OV}: not_rendered`]],
    ['points back at the reader it replaced', [refused, { reader: NEW, did: 'refused', by: OV }], [`${NEW}: provider_refused`, `${OV}: provider_refused`]],
  ] as [string, Reader[], string[]][])('stays incomplete when the replacement %s', (_, v1, open) => {
    expect(judgeRun({ p1: planned, v1 })).toEqual({ complete: false, open });
  });

  test('stays incomplete when the named replacement exists nowhere and only the replacing folder knew the reader', () => {
    expect(judgeRun({ p1: [other], v1: [{ reader: 'outside-voice/later', did: 'answered' }, { reader: OV, did: 'planned', by: NEW }] })).toEqual({ complete: false, open: [`${OV}: not_rendered`] });
  });

  test('stays incomplete when nobody replaced it', () => {
    expect(judgeRun({ p1: planned, v1: [{ reader: OV, did: 'refused' }] })).toEqual({ complete: false, open: [`${OV}: provider_refused`] });
    expect(judgeRun({ p1: planned, v1: [{ reader: 'outside-voice/later', did: 'answered' }] })).toEqual({ complete: false, open: [`${OV}: not_rendered`] });
  });

  test('is required again when a later folder starts it again', () => {
    const v1: Reader[] = [refused, { reader: NEW, did: 'answered' }];
    expect(judgeRun({ p1: planned, v1, v2: [{ reader: OV, did: 'refused' }] })).toEqual({ complete: false, open: [`${OV}: provider_refused`] });
    expect(judgeRun({ p1: planned, v1, v2: [{ reader: OV, did: 'answered' }] })).toEqual({ complete: true, open: [] });
  });
});

describe('gstack-ship-release finish after a reader was replaced in the voices folder', () => {
  const LANE = 'tests=printf " 3 pass\\n 0 fail\\nRan 3 tests across 1 file. [5.00ms]\\n"';
  const PASS = { skill: 'review', via: 'ship', pass: 1, status: 'clean', review_scope: 'frozen', completed: true, converged: true, findings: [] };

  test('refuses while the replacement is missing or not started, and finishes once it answered', () => {
    const f: ShipFx = shipFixture({}, { 'src/b.ts': Array.from({ length: 60 }, (_, i) => `export const b${i} = ${i};\n`).join('') });
    cleanups.push(() => f.cleanup());
    f.reviewed = false;
    const bin = (name: string, ...args: string[]) => f.run(path.join(path.dirname(RELEASE), name), args, { GSTACK_MODEL_FAMILY: 'google', GSTACK_SESSION_KIND: 'spawned' });
    const ok = (name: string, ...args: string[]) => {
      const r = bin(name, ...args);
      expect(r.status, `${name} ${args.join(' ')}\n${r.stdout}${r.stderr}`).toBe(0);
      return r.stdout.trim();
    };
    const since = new Date().toISOString();
    const run = path.join(f.root, 'run');
    const tree = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();
    fs.mkdirSync(run);

    const folder = (name: string, ...flags: string[]) => {
      const out = path.join(run, name);
      const manifest = path.join(out, 'pass-manifest.json');
      const ledger = path.join(out, 'review-ledger.jsonl');
      const merged = path.join(out, 'merged.jsonl');
      const cli = (...args: string[]) => ok('gstack-review-dispatch', ...args);
      const read = (reader: string) => (JSON.parse(fs.readFileSync(manifest, 'utf8')) as Manifest).readers.find(r => r.reader === reader)!;
      const reply = (reader: string, refuse = false) => {
        const r = read(reader);
        const mark = (state: string, ...args: string[]) => cli('mark', '--manifest', manifest, '--reader', reader, '--state', state, ...args);
        const who = ['--ledger', ledger, '--role', r.role!, ...(r.name ? ['--name', r.name] : [])];
        const text = path.join(out, `${reader.replace(/\W/g, '-')}.txt`);
        mark('intent');
        mark('created', '--path', '1');
        cli('sent', ...who, '--sent', r.file!);
        fs.writeFileSync(text, refuse ? 'cyber_policy: request blocked\n' : `REVIEWED_TREE: ${tree} ${f.work}\nREVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n\nRecommendation: Ship as-is.\n`);
        cli('collect', ...who, '--output', text, '--merged', merged, ...(refuse ? ['--unavailable', 'cyber_policy_refused', '--host-error'] : []));
        mark('collected');
        return text;
      };
      cli('pass', '--base', 'main', '--out', out, '--pass', 'p1', ...flags, '--', '--depth-floor', 'full', '--gate-tagged', '0');
      return { cli, read, reply, manifest, judge: () => cli('judge', '--ledger', ledger, '--merged', merged, '--judged', path.join(out, 'judged.jsonl')) };
    };

    const p1 = folder('p1');
    p1.reply('specialist-batched');
    p1.cli('stage', '--manifest', p1.manifest, '--stage', 'red-team');
    p1.reply('red-team');
    p1.judge();
    expect(p1.read(OV).state).toBe('planned');
    const voices = folder('p1-voices', '--voices');
    voices.cli('stage', '--manifest', voices.manifest, '--stage', 'voices');
    voices.reply('adversarial-native');
    const error = voices.reply(OV, true);
    voices.judge();
    ok('gstack-review-log', '--finish', ok('gstack-review-log', '--start', 'review'), '--findings', path.join(run, 'p1/judged.jsonl'), JSON.stringify(PASS));
    ok('gstack-review-log', '--finish', ok('gstack-review-log', '--start', 'adversarial-review'), JSON.stringify({ ...PASS, skill: 'adversarial-review', review_scope: undefined }));
    const post = path.join(f.root, 'post.json');
    const finish = () => bin('gstack-ship-release', 'finish', '--base', 'main', '--reviewed-tree', tree, '--docs-post', post, '--lane', LANE, '--review-run', run, '--review-since', since);
    const refuses = (reader: string, reason: string) => {
      const r = finish();
      expect(r.status, r.stdout + r.stderr).toBe(3);
      expect(r.stdout).toContain('REVIEW_STAGES_INCOMPLETE');
      expect(r.stdout.match(/STAGE_INCOMPLETE: reader=\S+ lane=\S+ reason=\S+/g)).toEqual([`STAGE_INCOMPLETE: reader=${reader} lane=voices reason=${reason}`]);
    };

    refuses(OV, 'provider_refused');
    voices.cli('retry', '--manifest', voices.manifest, '--reader', OV, '--error-file', error);
    const next = voices.read(OV).superseded_by!;
    refuses(next, 'not_rendered');
    voices.cli('resume', '--manifest', voices.manifest, '--reader', next);
    voices.reply(next);
    voices.judge();
    ok('gstack-ship-release', 'version', '--base', 'main', '--bump', 'micro', '--answer', 'micro');
    ok('gstack-docs-candidate', 'snapshot', '--out', post, '--audit-id', 'a1', '--mode', 'edit', '--base', 'main', '--docs', 'README.md');
    const done = finish();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(done.stdout).toContain('NEXT: Step 16 stage 5');
  });
});
