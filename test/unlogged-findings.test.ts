import { afterAll, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { promptHash } from '../lib/review-brief-check';
import { collect, readJsonl, recordJudgment, verify } from '../lib/review-ledger';
import type { Manifest } from '../lib/review-pass';
import { quarantineStage } from '../lib/review-sweep';
import { unloggedFindings } from '../lib/unlogged-findings';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unlogged-')));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
/** An empty repository cloned from `origin`, or from nowhere. */
const checkout = (name: string, origin?: string) => {
  const dir = path.join(root, name), git = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 20_000 }).stdout.trim();
  fs.mkdirSync(dir);
  git('init', '-q');
  if (origin) git('remote', 'add', 'origin', origin);
  return { dir, tree: git('write-tree') };
};
const { dir: REPO, tree: HELD } = checkout('mine', 'https://git.example.com/example/export.git');
const [T1, T2] = ['1'.repeat(40), '2'.repeat(40)];
const PRIVATE = 'sends private rows to everyone';
const critical = (at: string, what = PRIVATE) => `REVIEW_VERDICT: blocking=1\n\n[CRITICAL] ${at} — ${what}\nBlocks: yes\n`;
let n = 0, texts = '', logAs: string[] = [];

/** A run folder with one review per entry: `red-team` is collected, and `added` is a reader from --extras whose reply is only saved. */
function run(reviews: Array<{ pass: string; at?: string; tree?: string; wtree?: string; red?: string; added?: string; audit?: true; top?: string }>, rows: Array<Record<string, unknown>> = [], late?: (dir: string) => void, cwd = REPO) {
  const dir = path.join(root, `run${++n}`), log = path.join(dir, 'reviews.jsonl');
  const folders = reviews.flatMap(({ pass, at = '2026-01-01T00:00:00Z', tree = T1, wtree, red, added, audit, top = REPO }) => {
    const out = path.join(dir, pass), ledger = path.join(out, 'review-ledger.jsonl'), reply = (name: string, text: string) => {
      const file = path.join(out, `${name}.md`);
      fs.writeFileSync(file, `REVIEWED_TREE: ${tree} ${top}\n${text}`);
      return file;
    };
    fs.mkdirSync(out, { recursive: true });
    if (red !== undefined) {
      fs.writeFileSync(ledger, `${JSON.stringify({ event: 'rendered', reader: 'red-team', role: 'red-team', sha256: 'x', verdict: 1, tree: `${tree} ${root}` })}\n`);
      const file = reply('red-team', red);
      collect(ledger, 'red-team', fs.readFileSync(file, 'utf8'), path.join(out, 'merged.jsonl'), file);
    }
    const readers = added === undefined ? [] : [{ reader: 'audit/old', prompt_file: 'x', state: 'collected', tree: `${tree} ${top}`, output: reply('old', added) }];
    fs.writeFileSync(path.join(out, 'pass-manifest.json'), JSON.stringify({ next: audit ? 'audit' : 'full', readers }));
    return audit ? [] : [{ out, ledger, head: '', tree, wtree, started_at: at }];
  });
  late?.(dir);
  fs.writeFileSync(log, rows.map(r => `${JSON.stringify({ skill: 'review', via: 'ship', tree: T1, commit: 'abcdef1', timestamp: '2026-01-02T00:00:00Z', ...r })}\n`).join(''));
  const open = unloggedFindings(folders, [log], cwd, root, {}, 'mine');
  texts = open.map(f => f.reported).join('\n');
  logAs = open.map(f => f.log_as.replace(`run${n}`, 'RUN'));
  return open.map(f => f.id.replace(`run${n}/`, ''));
}
const logged = (ledger_id: string, more: Record<string, unknown> = {}) => ({ ledger_id, severity: 'CRITICAL', action: 'fixed', path: 'export.ts', line: 4, category: 'data', fingerprint: 'export.ts:4:data', ...more });
const low = { severity: 'LOW', action: 'noted', blocking: false };

test('a finding logged as serious is left to the log, by its own id or, with none, by its place', () => {
  const both = { pass: 'p1', red: critical('export.ts:4'), added: critical('export.ts:9') };
  expect(run([both])).toEqual(['export.ts:4:p1/red-team#1', 'export.ts:9:p1/audit/old#1']);
  expect(run([both], [{ findings: [logged('p1/red-team#1'), { severity: 'CRITICAL', action: 'open', path: 'export.ts', line: 9 }] }])).toEqual([]);
  expect(run([both], [{ findings: [logged('p1/red-team#1')] }, { tree: T2, findings: [logged('p1/audit/old#1', { line: 9, fingerprint: 'export.ts:9:data' })] }])).toEqual([]);
  expect(run([{ pass: 'p1', red: 'REVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n', added: 'REVIEW_VERDICT: blocking=0\n\n[CRITICAL] export.ts:4 — fixed now\n' }])).toEqual([]);
});

test('another reader\'s row for the same line does not stand in for it', () => {
  expect(run([{ pass: 'p1', red: critical('export.ts:4', 'deletes every row'), added: critical('export.ts:4') }], [{ findings: [logged('p1/red-team#1')] }])).toEqual(['export.ts:4:p1/audit/old#1']);
});

test('an earlier fix at the same place does not excuse a new finding logged lower', () => {
  const reviews = [{ pass: 'p1', red: critical('export.ts:4') }, { pass: 'p2', tree: T2, red: critical('export.ts:4') }];
  const fixed = { findings: [logged('p1/red-team#1')] }, lower = { tree: T2, findings: [logged('p2/red-team#1', low)] };
  expect(run(reviews, [fixed, lower])).toEqual(['export.ts:4:data']);
  expect(run(reviews, [fixed, lower, { tree: T2, findings: [logged('p2/red-team#1')] }])).toEqual([]);
  expect(run([{ pass: 'p1', tree: T2, red: critical('export.ts:4') }], [{ timestamp: '2025-12-31T00:00:00Z', findings: [logged('p1/red-team#1')] }])).toEqual(['export.ts:4:p1/red-team#1']);
});

test('a serious row for another finding never clears one logged lower under the same fingerprint', () => {
  const two = `REVIEW_VERDICT: blocking=2\n\n[CRITICAL] export.ts:4 — no sign-in check\nBlocks: yes\n\n[CRITICAL] export.ts:4 — ${PRIVATE}\nBlocks: yes\n`;
  for (const flip of [false, true]) {
    const findings = [logged('p1/red-team#1'), logged('p1/red-team#2', low)];
    expect(run([{ pass: 'p1', red: two }], [{ findings: flip ? findings.reverse() : findings }])).toEqual(['export.ts:4:data']);
  }
});

test('two reviews in folders of the same name: a row counts only for the review it was logged after', () => {
  const other = { ledger_id: 'p1/red-team#1', severity: 'CRITICAL', action: 'fixed', path: 'worker.ts', line: 1, category: 'crash', fingerprint: 'worker.ts:1:crash' };
  const second = '2026-01-03T00:00:00Z', after = '2026-01-04T00:00:00Z', names = (ids: string[]) => ids.map(id => id.replace(/[^:]*\/(?=[ab]\/p1)/, ''));
  for (const [tree, line, row] of [[T1, 'worker.ts:1', other], [T2, 'export.ts:4', logged('p1/red-team#1')]] as const) {
    const reviews = [{ pass: 'a/p1', red: critical('export.ts:4') }, { pass: 'b/p1', at: second, tree, red: critical(line, 'crashes on empty input') }];
    expect(names(run(reviews, [{ findings: [logged('p1/red-team#1', low)] }, { tree, timestamp: after, findings: [row] }]))).toEqual(['export.ts:4:data']);
    expect(run(reviews, [{ findings: [logged('p1/red-team#1')] }, { tree, timestamp: after, findings: [row] }])).toEqual([]);
  }
  const rerun = [{ pass: 'a/p1', red: critical('export.ts:4') }, { pass: 'b/p1', at: second, tree: T2, red: critical('worker.ts:1', 'crashes on empty input') }];
  expect(names(run(rerun, [{ timestamp: after, findings: [logged('p1/red-team#1')] }]))).toEqual(['worker.ts:1:b/p1/red-team#1']);
  for (const [wtree, review_binding] of [[undefined, { start_wtree: T1 }], ['3'.repeat(40), { start_wtree: '3'.repeat(40) }], [undefined, { state: 'fix-range', range_start_wtree: T1 }]] as const) {
    expect(names(run([{ ...rerun[0]!, wtree }, rerun[1]!], [{ tree: T2, timestamp: after, review_binding, findings: [logged('p1/red-team#1')] }]))).toEqual(['worker.ts:1:b/p1/red-team#1']);
  }
  expect(names(run([{ pass: 'a/p1' }, { ...rerun[1]!, red: critical('export.ts:4') }], [{ tree: T2, timestamp: after, review_binding: { start_wtree: T1 }, findings: [logged('', { ledger_id: undefined })] }]))).toEqual(['export.ts:4:b/p1/red-team#1']);
  const sameLine = [rerun[0]!, { ...rerun[1]!, red: critical('export.ts:4', 'crashes on empty input') }];
  expect(run(sameLine, [{ tree: T2, timestamp: after, review_binding: { start_wtree: T1 }, findings: [{ severity: 'CRITICAL', action: 'fixed', path: 'export.ts', line: 4 }] }])).toHaveLength(2);
  expect(names(run([{ pass: 'a/p1', red: critical('export.ts:4') }, { pass: 'b/p1', at: second }], [{ timestamp: after, findings: [other] }], dir => fs.rmSync(path.join(dir, 'b'), { recursive: true })))).toEqual(['export.ts:4:a/p1/red-team#1']);
  expect(run([{ pass: 'p1', at: second, red: critical('export.ts:4') }], [{ timestamp: '2026-01-02', review_binding: { started_at: after }, findings: [logged('p1/red-team#1')] }])).toEqual([]);
  const unplaced = 'REVIEW_VERDICT: blocking=1\n\n[CRITICAL] Sends customer records to every tenant.\nBlocks: yes\n';
  expect(run([{ pass: 'a/p1', red: unplaced }, { pass: 'b/p1', at: second, tree: T2, red: 'REVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n' }], [{ findings: [logged('p1/red-team#1')] }])).toEqual([]);
});

test('a row with no reader id names a finding only when it is the only one at its line', () => {
  const both = ['export.ts:4:p1/audit/old#1', 'export.ts:4:p1/audit/old#2'], row = { severity: 'CRITICAL', action: 'fixed', path: 'export.ts', line: 4 };
  const two = `REVIEW_VERDICT: blocking=2\n\n[CRITICAL] export.ts:4 — deletes files\nBlocks: yes\n\n[CRITICAL] export.ts:4 — ${PRIVATE}\nBlocks: yes\n`;
  expect(run([{ pass: 'p1', added: critical('export.ts:4') }], [{ findings: [row] }])).toEqual([]);
  expect(run([{ pass: 'p1', added: two }], [{ findings: [row] }, { findings: [row, row] }])).toEqual(both);
  const id = (n: number, more: Record<string, unknown> = {}) => logged(`p1/audit/old#${n}`, more), unnamed = logged('', { ledger_id: undefined });
  expect(run([{ pass: 'p1', added: two }], [{ findings: [id(1)] }, { findings: [unnamed] }])).toEqual([both[1]!]);
  expect(run([{ pass: 'p1', added: two }], [{ findings: [id(1, low), id(2, low)] }, { findings: [unnamed] }])).toEqual(both);
  expect(run([{ pass: 'p1', added: two }], [{ findings: [id(1), id(2)] }])).toEqual([]);
  expect(run([{ pass: 'p1', added: 'REVIEW_VERDICT: blocking=two\n\n[CRITICAL] export.ts:4 — deletes files\nBlocks: yes\n' }], [{ findings: [logged('p1/audit/old/unread')] }])).toEqual(['export.ts:4:p1/audit/old#1']);
  expect(run([{ pass: 'p1', added: two.replace('export.ts:4 — deletes', 'export.ts:8 — deletes') }], [{ findings: [{ ...row, fingerprint: 'export.ts:8:logic' }] }])).toEqual(['export.ts:8:p1/audit/old#1']);
});

test('a reply collected at any moment while the landing check reads the folder is still counted', () => {
  let ledger = '', saved = '', reads = 0;
  const read = fs.readFileSync, spy = spyOn(fs, 'readFileSync').mockImplementation(((file: string, ...rest: []) => {
    const text = read(file, ...rest);
    if (file === ledger && --reads === 0) collect(ledger, 'red-team', critical('export.ts:4'), path.join(path.dirname(ledger), 'merged.jsonl'), saved);
    return text;
  }) as typeof fs.readFileSync);
  try {
    for (let after = 1; after <= 8; after++) {
      expect([...new Set(run([{ pass: 'p1' }], [], dir => {
        saved = path.join(dir, 'p1', 'out', 'red-team.md');
        fs.mkdirSync(path.dirname(saved));
        fs.writeFileSync(saved, critical('export.ts:4'));
        ledger = path.join(dir, 'p1', 'review-ledger.jsonl');
        fs.writeFileSync(ledger, `${JSON.stringify({ event: 'rendered', reader: 'red-team', role: 'red-team', sha256: 'x', verdict: 1, tree: `${T1} ${root}` })}\n`);
        reads = after;
      }))], `collected after read ${after}`).toEqual(['export.ts:4:p1/red-team#1']);
    }
  } finally { spy.mockRestore(); }
});

test("a review folder that can't be opened holds an unreadable review, and a retry saved under another name answers for its reader", () => {
  const out = (dir: string) => path.join(dir, 'p1', 'out');
  expect(run([{ pass: 'p1' }], [], dir => fs.symlinkSync(out(dir), out(dir), 'junction'))).toEqual(['p1/unreadable']);
  expect(run([{ pass: 'p1' }], [], dir => fs.symlinkSync(path.join(dir, 'aud'), path.join(dir, 'aud'), 'junction'))).toEqual(['aud/unreadable']);
  if (process.getuid) {
    const other = spyOn(process, 'getuid').mockReturnValue(process.getuid() + 1);
    try { expect(run([{ pass: 'p1' }], [], dir => fs.symlinkSync(path.join(dir, 'aud'), path.join(dir, 'aud'), 'junction'))).toEqual([]); } finally { other.mockRestore(); }
  }
  const retried = (answer: string) => run([{ pass: 'p1' }], [], dir => {
    const ledger = path.join(dir, 'p1', 'review-ledger.jsonl');
    fs.mkdirSync(out(dir));
    fs.writeFileSync(ledger, `${JSON.stringify({ event: 'rendered', reader: 'red-team', role: 'red-team', sha256: 'x', verdict: 1, tree: `${T1} ${root}` })}\n`);
    for (const [name, text] of [['voice', 'REVIEW_VERDICT: blocking=2 at=export.ts:4, worker.ts:1\n\nNO FINDINGS here, but it deletes the originals.\n'], ['again', answer]] as const) {
      const file = path.join(out(dir), `${name}.md`);
      fs.writeFileSync(file, text);
      collect(ledger, 'red-team', text, path.join(dir, 'p1', 'merged.jsonl'), file);
    }
  });
  expect(retried('REVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n')).toEqual([]);
  const list = fs.readdirSync;
  for (const way of [1, -1]) {
    const spy = spyOn(fs, 'readdirSync').mockImplementation(((dir: string) => (list(dir) as string[]).sort((a, b) => (a < b ? -way : way))) as unknown as typeof fs.readdirSync);
    try { expect(retried('The change deletes the originals.\n')).toEqual(['p1/red-team/unread']); } finally { spy.mockRestore(); }
  }
});

test('a clean section hides no labelled finding in another, and an earlier clean answer covers no later reply', () => {
  for (const says of [`[F-1] [CRITICAL] The export ${PRIVATE}.`, `There is a CRITICAL problem: the export ${PRIVATE}.`]) {
    expect(run([{ pass: 'p1', added: `## Privacy\n\n${says}\n\n## Speed\n\nNO FINDINGS\n` }])).toEqual(['p1/audit/old#1']);
  }
  const later = (minutes: number) => run([{ pass: 'p1', red: 'REVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n' }], [], dir => {
    const file = path.join(dir, 'p1', 'out', 'red-team.md'), answer = path.join(dir, 'p1', 'red-team.md'), hourAgo = Date.now() - 3_600_000, at = new Date(hourAgo + minutes * 60_000);
    fs.utimesSync(answer, new Date(hourAgo), new Date(hourAgo));
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, 'REVIEW_VERDICT: blocking=2 at=export.ts:4, worker.ts:1\n\nIt deletes the originals, and it answers strangers.\n');
    fs.utimesSync(file, at, at);
  });
  expect(later(1)).toEqual([expect.stringMatching(/^p1\/red-team~\w+\/unread$/)]);
  expect(later(-1)).toEqual([]);
});

test("a collected reply that read other code in another project's checkout counts without its text or place", () => {
  const sent = (tree: string, top: string) => run([{ pass: 'p1', red: critical('export.ts:4') }], [], dir => {
    const ledger = path.join(dir, 'p1', 'review-ledger.jsonl');
    fs.writeFileSync(ledger, fs.readFileSync(ledger, 'utf8').split('\n').map(l => (l.includes('"output"') ? JSON.stringify({ ...JSON.parse(l), tree: `${tree} ${top}` }) : l)).join('\n'));
  });
  expect(sent(T1, path.join(root, 'gone'))).toEqual(['export.ts:4:p1/red-team#1']);
  expect(sent(T2, REPO)).toEqual(['export.ts:4:p1/red-team#1']);
  expect(sent(T2, path.join(root, 'gone'))).toEqual(['p1/red-team#1']);
  expect(texts).not.toContain(PRIVATE);
});

test('a red team reply that was saved and never collected counts the way collect would count it', () => {
  const saved = (text: string) => run([{ pass: 'p1' }], [], dir => { fs.mkdirSync(path.join(dir, 'p1', 'out')); fs.writeFileSync(path.join(dir, 'p1', 'out', 'red-team.md'), text); });
  expect(saved('REVIEW_VERDICT: blocking=0\n\n[CRITICAL] worker.ts:1 — deletes every row\n')).toEqual(['worker.ts:1:p1/red-team#1']);
  expect(saved('REVIEW_VERDICT: blocking=0\n\nThe worker at worker.ts:1 has a CRITICAL defect: it deletes every row.\n')).toEqual(['worker.ts:1:p1/red-team#1']);
  for (const line of ['- The P0 finding is that the gate drops rows.', '- Two P0 findings remain unfixed.']) expect(saved(`REVIEW_VERDICT: blocking=0\n\n${line}\n`)).toEqual(['p1/red-team#1']);
  expect(saved('REVIEW_VERDICT: blocking=0\n\nCRITICAL findings: none open\n\nNO FINDINGS\n')).toEqual([]);
  expect(saved('REVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n')).toEqual([]);
  expect(saved('REVIEW_VERDICT: blocking=0 at=none\nNO FINDINGS\n')).toEqual([]);
});

test('a saved reply from another checkout counts without its text or place, and one is compared with the code its own reader was sent', () => {
  const saved = (top: string, tree: string) => run([{ pass: 'p1' }], [], dir => {
    const out = path.join(dir, 'p1', 'out', 'red-team.md');
    fs.mkdirSync(path.dirname(out));
    fs.writeFileSync(out, `REVIEWED_TREE: ${tree} ${top}\n${critical('export.ts:4')}`);
    fs.writeFileSync(path.join(dir, 'p1', 'pass-manifest.json'), JSON.stringify({ readers: [{ reader: 'red-team', output: out, tree: `${T2} ${REPO}` }] }));
  });
  expect(saved(REPO, T2)).toEqual(['export.ts:4:p1/red-team#1']);
  expect(texts).toContain(PRIVATE);
  expect(saved(path.join(root, 'gone'), T2)).toEqual(['p1/red-team#1']);
  expect(texts).not.toContain(PRIVATE);
  expect(saved(REPO, T1)).toEqual([]);
});

test('a second reply saved by the same reader is a finding of its own', () => {
  const both = (rows: Array<Record<string, unknown>> = []) => run([{ pass: 'p1', red: critical('export.ts:4') }], rows, dir => {
    fs.mkdirSync(path.join(dir, 'p1', 'out'));
    fs.writeFileSync(path.join(dir, 'p1', 'out', 'red-team.md'), critical('other.ts:80'));
  });
  expect(both()).toEqual(['export.ts:4:p1/red-team#1', expect.stringMatching(/^other\.ts:80:p1\/red-team~\w+#1$/)]);
  expect(both([{ findings: [logged('p1/red-team#1')] }])).toEqual([expect.stringMatching(/^other\.ts:80:/)]);
});

test('two findings logged as notes under one fingerprint stay two, and a later row that marks one down counts over the row it replaces', () => {
  const two = [{ pass: 'p1', red: `REVIEW_VERDICT: blocking=2\n\n[CRITICAL] export.ts:4 — ${PRIVATE}\nBlocks: yes\n\n[CRITICAL] export.ts:4 — deletes the originals\nBlocks: yes\n` }];
  const row = (first: Record<string, unknown>, second: Record<string, unknown>) => ({ findings: [logged('p1/red-team#1', first), logged('p1/red-team#2', second)] });
  expect(run(two, [row(low, low)])).toEqual(['export.ts:4:p1/red-team#1', 'export.ts:4:p1/red-team#2']);
  expect(run(two, [row({}, {})])).toEqual([]);
  expect(run(two, [row({}, {}), row(low, {})])).toEqual(['export.ts:4:data']);
  expect(run([{ pass: 'p1', red: critical('export.ts:4') }], [{ findings: [logged('p1/red-team#1')] }, { findings: [logged('', { ...low, ledger_id: undefined })] }])).toEqual(['export.ts:4:data']);
});

test('an added reply collected by a relative path is read from any folder, and one that is gone or changed leaves its review unread', () => {
  expect(run([{ pass: 'p1', added: critical('export.ts:4') }], [], dir => fs.rmSync(path.join(dir, 'p1', 'old.md')))).toEqual(['p1/audit/old/unread']);
  const read = `REVIEWED_TREE: ${T1} ${REPO}\n`;
  for (const [top, status, swap] of [[read, 0], ['', 1], [read, 0, `${read}REVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n`], [read, 0, '']] as Array<[string, number, string?]>) {
    expect(run([{ pass: 'p1', added: 'REVIEW_VERDICT: blocking=0\n' }], [], dir => {
      const manifest = path.join(dir, 'p1', 'pass-manifest.json');
      fs.rmSync(path.join(dir, 'p1', 'old.md'));
      fs.writeFileSync(manifest, JSON.stringify({ version: 1, pass: 'p1', next: 'full', readers: [{ reader: 'audit/old', stage: 'first', title: 'old', prompt_file: 'x', state: 'created', tree: `${T1} ${REPO}` }] }));
      fs.writeFileSync(path.join(dir, 'result.md'), top + critical('export.ts:4'));
      const r = spawnSync(process.execPath, [path.resolve(import.meta.dir, '../bin/gstack-review-dispatch'), 'mark', '--manifest', manifest, '--reader', 'audit/old', '--state', 'collected', '--output', 'result.md'], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
      expect(r.status, r.stderr).toBe(status);
      if (swap !== undefined) fs.writeFileSync(path.join(dir, 'result.md'), swap);
    })).toEqual([swap === undefined ? 'export.ts:4:p1/audit/old#1' : 'p1/audit/old/unread']);
  }
}, 60_000);

test('two runs whose folders end in the same names keep their findings apart', () => {
  const at = ['one', 'two'].map(name => path.join(root, name, 'run', 'p1')), log = path.join(root, 'same-names.jsonl');
  const folders = at.map(out => ({ out, head: '', tree: T1 }));
  for (const out of at) {
    fs.mkdirSync(path.join(out, 'out'), { recursive: true });
    fs.writeFileSync(path.join(out, 'out', 'red-team.md'), critical('export.ts:4', out));
  }
  const open = () => unloggedFindings(folders, [log], REPO, root, {}, 'mine').map(f => f.id);
  expect(open()).toEqual(['export.ts:4:one/run/p1/red-team#1', 'export.ts:4:two/run/p1/red-team#1']);
  fs.writeFileSync(log, `${JSON.stringify({ skill: 'review', via: 'ship', tree: T1, commit: 'abcdef1', timestamp: '2026-01-02T00:00:00Z', findings: [{ severity: 'CRITICAL', action: 'open', fingerprint: open()[0] }] })}\n`);
  expect(open()).toEqual(['export.ts:4:two/run/p1/red-team#1']);
});

test('a reply replaced while the landing check reads it is still counted', () => {
  const read = fs.readFileSync, clean = 'REVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n';
  let file = '', reads = 0;
  const spy = spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
    const text = read(...args);
    if (args[0] === file && ++reads === 1) fs.writeFileSync(file, `REVIEWED_TREE: ${T1} ${REPO}\n${clean}`);
    return text;
  }) as typeof fs.readFileSync);
  try {
    expect(run([{ pass: 'p1', added: critical('export.ts:4') }], [], dir => {
      const manifest = path.join(dir, 'p1', 'pass-manifest.json'), m = JSON.parse(read(manifest, 'utf8'));
      m.readers[0].output_sha256 = promptHash(read(m.readers[0].output, 'utf8'));
      fs.writeFileSync(manifest, JSON.stringify(m));
      file = m.readers[0].output;
    })).toEqual(['export.ts:4:p1/audit/old#1']);
  } finally { spy.mockRestore(); }
  expect(reads).toBe(1);
});

test('a row logged lower with an empty id still leaves the finding open', () => {
  expect(run([{ pass: 'p1', red: critical('export.ts:4') }], [{ findings: [logged('p1/red-team#1', { ...low, fingerprint: '' })] }])).toEqual(['p1/red-team#1']);
});

test('an added reader needs no count or line for a finding it calls critical, and one that ran on its own is read too', () => {
  for (const said of [`[CRITICAL] The export ${PRIVATE}`, `Severity: Critical\nThe export ${PRIVATE}`, `**P0** The export ${PRIVATE}`, `## Critical\n\n- The export ${PRIVATE}`])
    expect([said, run([{ pass: 'p1', added: `${said}\n` }])]).toEqual([said, ['p1/audit/old#1']]);
  expect(run([{ pass: 'p1', added: `REVIEW_VERDICT: blocking=2 at=export.ts:1, export.ts:2\n\n1. ${PRIVATE}\n2. deletes the backups\n` }])).toEqual(['p1/audit/old/unread']);
  expect(run([{ pass: 'p1', added: '**CRITICAL issue:** No sign-in check on the export route\n' }])).toEqual(['p1/audit/old#1']);
  expect(run([{ pass: 'p1', added: `## Privacy\n\n[CRITICAL] export.ts:4 — ${PRIVATE}\n\n## Speed\n\nNO FINDINGS\n` }])).toEqual(['export.ts:4:p1/audit/old#1']);
  expect(run([{ pass: 'p1', added: 'REVIEW_VERDICT: blocking=1\n\nCRITICAL issue: no access check at export.ts:4\n' }])).toEqual(['export.ts:4:p1/audit/old#1']);
  expect(run([{ pass: 'p1', added: 'CRITICAL findings: none open\n' }])).toEqual([]);
  for (const said of ['- (CRITICAL) export.ts:4', '1. export.ts:4 CRITICAL:', '**Finding 1 (CRITICAL):** export.ts:4', '[F-1] [CRITICAL] export.ts:4 —'])
    expect([said, run([{ pass: 'p1', added: `## Privacy\n\n${said} ${PRIVATE}\n\n## Speed\n\nNO FINDINGS\n` }])]).toEqual([said, ['export.ts:4:p1/audit/old#1']]);
  for (const count of ['blocking=2 at=export.ts:1, export.ts:2', 'blocking: 2', 'blocking=0\nREVIEW_VERDICT: blocking=2'])
    expect([count, run([{ pass: 'p1', added: `REVIEW_VERDICT: ${count}\n\n1. ${PRIVATE}\n\n## Speed\n\nNO FINDINGS\n` }])]).toEqual([count, ['p1/audit/old/unread']]);
  for (const count of ['**REVIEW_VERDICT**: blocking=2', '```\nREVIEW_VERDICT: blocking=2\n```', 'REVIEW_VERDICT: blocking=1 at=export.ts:4\n\nThe CRITICAL issue at export.ts:4 loses data.\nThe earlier CRITICAL problem at export.ts:8 was fixed.'])
    expect([count, run([{ pass: 'p1', added: `${count}\n\n1. ${PRIVATE}\n` }])]).toEqual([count, ['p1/audit/old/unread']]);
  expect(run([{ pass: 'p1', added: `[CRITICAL] export.ts:4 — ${PRIVATE}; tests for P0: 0\n` }])).toEqual(['export.ts:4:p1/audit/old#1']);
  expect(run([{ pass: 'p1', added: 'REVIEW_VERDICT: blocking: 0\n\nNO FINDINGS\n' }])).toEqual([]);
});

test('a review that ran only added readers counts as unreadable when its record is broken', () => {
  expect(run([{ pass: 'p1' }, { pass: 'docs', tree: HELD, audit: true, added: critical('guide.md:8') }], [], dir => fs.writeFileSync(path.join(dir, 'docs', 'pass-manifest.json'), '{'))).toEqual(['docs/unreadable']);
});

test('a review that ran only added readers counts when it read this project, and passes on no text when nobody can tell', () => {
  const docs = (tree: string, top: string, cwd = REPO) => run([{ pass: 'p1', red: 'REVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n' }, { pass: 'docs', tree, top, audit: true, added: critical('guide.md:8') }], [], undefined, cwd);
  for (const top of [REPO, checkout('ssh', 'git@git.example.com:example/export.git').dir]) {
    expect(docs(HELD, top)).toEqual(['guide.md:8:docs/audit/old#1']);
    expect(texts).toContain(PRIVATE);
  }
  expect(docs(T2, REPO)).toEqual([]);
  const relative = (name: string) => { fs.mkdirSync(path.join(root, name)); return checkout(`${name}/work`, '../origin.git'); };
  const [a, b] = [relative('a'), relative('b')];
  for (const [top, shown] of [[a.dir, true], [b.dir, false]] as const) {
    docs(HELD, top, a.dir);
    expect([shown, texts.includes(PRIVATE)]).toEqual([shown, shown]);
  }
  for (const top of [path.join(root, 'gone'), ...['https://git.example.com:8443/example/export.git', 'https://git.example.com/someone/export.git', REPO, undefined].map((origin, i) => checkout(`other${i}`, origin).dir)]) {
    expect(docs(HELD, top)).toEqual(['docs/audit/old#1']);
    expect(texts).not.toContain(PRIVATE);
  }
});

test('the fingerprint the refusal asks for hands a finding to the log, even one logged as a note, and answers for that finding alone', () => {
  const note = { findings: [logged('p1/red-team#1', low)] }, as = () => ({ findings: [{ severity: 'CRITICAL', action: 'open', path: 'export.ts', line: 4, fingerprint: logAs.at(-1)!.replace('RUN', `run${n + 1}`) }] });
  expect(run([{ pass: 'p1', red: critical('export.ts:4') }], [note])).toEqual(['export.ts:4:data']);
  expect(run([{ pass: 'p1', red: critical('export.ts:4') }], [note, as()])).toEqual([]);
  const both = [{ pass: 'p1', red: critical('export.ts:4'), added: critical('export.ts:4', 'deletes the originals') }];
  expect(run(both)).toEqual(['export.ts:4:p1/red-team#1', 'export.ts:4:p1/audit/old#1']);
  expect(run(both, [as()])).toEqual(['export.ts:4:p1/red-team#1']);
  run(both);
  const named = as();
  Object.assign(named.findings[0]!, { ledger_id: 'p1/red-team#1' });
  expect(run(both, [named])).toEqual(['export.ts:4:p1/red-team#1']);
});

test('only a review row of this branch, logged after the review began, answers a finding by its place', () => {
  const at = [{ severity: 'CRITICAL', action: 'fixed', path: 'export.ts', line: 4 }], added = [{ pass: 'p1', added: critical('export.ts:4') }];
  expect(run(added, [{ findings: at }])).toEqual([]);
  expect(run(added, [{ findings: at, timestamp: '2025-12-31T00:00:00Z' }])).toEqual(['export.ts:4:p1/audit/old#1']);
  expect(run(added, [{ findings: at, skill: 'plan-eng-review' }])).toEqual(['export.ts:4:p1/audit/old#1']);
  expect(run(added, [{ findings: at, commit: undefined }])).toEqual(['export.ts:4:p1/audit/old#1']);
  expect(run(added, [{ findings: at, skill: 'adversarial-review' }])).toEqual(['export.ts:4:p1/audit/old#1']);
  const row = (branch: string) => [{ logged_branch_id: branch, findings: [logged('p1/red-team#1')] }];
  expect(run([{ pass: 'p1', red: critical('export.ts:4') }], row('mine'))).toEqual([]);
  expect(run([{ pass: 'p1', red: critical('export.ts:4') }], row('other'))).toEqual(['export.ts:4:p1/red-team#1']);
});

test('files gstack cannot read leave the review open', () => {
  expect(run([{ pass: 'p1', red: 'REVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n' }], [], dir => fs.mkdirSync(path.join(dir, 'other', 'pass-manifest.json'), { recursive: true }))).toEqual(['other/unreadable']);
  expect(run([{ pass: 'p1', red: critical('export.ts:4') }], [], dir => fs.writeFileSync(path.join(dir, 'p1', 'merged.jsonl'), 'not json\n'))).toEqual(['p1/unreadable']);
  expect(run([{ pass: 'p1', added: critical('export.ts:4') }], [], dir => fs.writeFileSync(path.join(dir, 'p1', 'pass-manifest.json'), '{'))).toEqual(['p1/unreadable']);
});

test('a reply that gives its problems only in sentences is no review, now or when an older gstack took it as one', () => {
  for (const [name, aside] of [['alone', ''], ['confident', 'High confidence.\n\n'], ['minor', 'Low: the name in worker.ts:1 is unclear.\n\n'], ['part', 'REVIEW_VERDICT: blocking=2 at=export.ts:1, export.ts:2\n\n## Speed\n\nNO FINDINGS\n\n'], ['verdict', '## Speed\n\nNO FINDINGS\n\nVERDICT: FINDINGS\n\n'], ['section', '## Speed\n\nNO FINDINGS\n\n']] as const) {
    const dir = path.join(root, name), ledger = path.join(dir, 'review-ledger.jsonl'), merged = path.join(dir, 'merged.jsonl'), file = path.join(dir, 'voice.md');
    const render = { event: 'rendered', reader: 'outside-voice', role: 'outside-voice', sha256: 'x', verdict: 1, tree: `${T1} ${root}` };
    const text = `REVIEWED_TREE: ${T1} ${root}\nThere are two blocking problems: it ${PRIVATE} and deletes the originals.\n\n${aside}Recommendation: fix it first\n`;
    fs.mkdirSync(dir);
    const sent = { event: 'sent', reader: 'outside-voice', sha256: 'x', rendered: 'x', match: true }, clean = `REVIEWED_TREE: ${T1} ${root}\nREVIEW_VERDICT: blocking=0\n\nNO FINDINGS\nRecommendation: ship because it holds\n`;
    for (const again of [path.join(dir, 'again.md'), file]) {
      fs.writeFileSync(file, text);
      fs.writeFileSync(ledger, `${JSON.stringify(render)}\n${JSON.stringify(sent)}\n`);
      const r = collect(ledger, 'outside-voice', text, merged, file);
      expect([name, r.review, r.unread, r.lines]).toEqual([name, false, true, []]);
      fs.writeFileSync(again, clean);
      fs.appendFileSync(ledger, `${JSON.stringify(sent)}\n`);
      collect(ledger, 'outside-voice', clean, merged, again);
      expect([name, verify(ledger).rows.filter(x => x.kind === 'OUTPUT').map(x => `${x.status} ${x.detail}`)]).toEqual([name, [expect.stringMatching(/^VOIDED /), expect.stringMatching(/^MATCH /)]]);
    }
    fs.writeFileSync(file, text);
    fs.writeFileSync(ledger, `${[render, { event: 'output', reader: 'outside-voice', sha256: promptHash(text), file, merged, ids: [], review: true }].map(e => JSON.stringify(e)).join('\n')}\n`);
    expect(unloggedFindings([{ out: dir, ledger, head: '', tree: T1 }], [], root, root, {}, 'mine').map(f => f.id)).toEqual([`${path.basename(root)}/${name}/outside-voice/unread`]);
  }
});

test('a serious reply that was refused cannot be saved over by a clean one', () => {
  const dir = path.join(root, 'saved-over'), ledger = path.join(dir, 'review-ledger.jsonl'), merged = path.join(dir, 'merged.jsonl'), file = path.join(dir, 'red-team.md');
  const seen = `REVIEWED_TREE: ${T1} ${root}\n`, sent = `${JSON.stringify({ event: 'sent', reader: 'red-team', sha256: 'x', rendered: 'x', match: true })}\n`;
  fs.mkdirSync(dir);
  for (const [text, ok] of [[critical('export.ts:4'), false], [`${seen}VERDICT: NOT_REVIEWED\n${critical('export.ts:4')}`, true]] as const) {
    const clean = `${seen}REVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n`, take = (reply: string, readOurs: boolean) => {
      fs.appendFileSync(ledger, sent);
      fs.writeFileSync(file, reply);
      return collect(ledger, 'red-team', reply, merged, file, undefined, { ok: readOurs, moved: false, expected: `${T1} ${root}`, reported: readOurs ? `${T1} ${root}` : 'none' }).review;
    };
    fs.writeFileSync(ledger, `${JSON.stringify({ event: 'rendered', reader: 'red-team', role: 'red-team', sha256: 'x', verdict: 1, tree: `${T1} ${root}` })}\n`);
    expect([take(text, ok), take(clean, true)]).toEqual([false, true]);
    expect(verify(ledger).rows.find(x => x.kind === 'OUTPUT')).toMatchObject({ status: 'MISMATCH', detail: expect.stringContaining('output_file_changed') });
  }
  const sections = `## Data\n\nThere is a CRITICAL problem: the export ${PRIVATE}.\n\n## Speed\n\nNO FINDINGS\n`, json = `{"severity":"HIGH","blocking":true,"path":"export.ts","line":4,"summary":"${PRIVATE}"}\n`;
  for (const [text, name] of [[sections, 'out/red-team.md'], [json, 'out/red-team.md'], [sections, 'reply.out'], [json, 'reply.out']] as const) {
    const reply = path.join(dir, name), take = (says: string) => {
      fs.appendFileSync(ledger, sent);
      fs.writeFileSync(reply, says);
      return collect(ledger, 'red-team', says, merged, reply).review;
    };
    fs.rmSync(dir, { recursive: true });
    fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
    fs.writeFileSync(ledger, `${JSON.stringify({ event: 'rendered', reader: 'red-team', role: 'red-team', sha256: 'x', verdict: 1, tree: `${T1} ${root}` })}\n`);
    expect([take(`${seen}${text}`), take(`${seen}REVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n`)]).toEqual([false, true]);
    expect(unloggedFindings([{ out: dir, ledger, head: '', tree: T1 }], [], root, root, {}, 'mine').map(f => f.reported)).toEqual([expect.stringContaining(PRIVATE)]);
  }
});

test('a finding its reviewer marks as blocking or as one that can\'t be undone counts beside a critical one, whatever its severity', () => {
  const high = (more: object, line = 4) => JSON.stringify({ severity: 'HIGH', path: 'export.ts', line, summary: PRIVATE, ...more }), worker = '[CRITICAL] worker.ts:1 — deletes every row';
  for (const says of [{ blocking: true }, { one_way: true }]) expect(run([{ pass: 'p1', red: `${high(says)}\n${worker}\n` }]).sort()).toEqual(['export.ts:4:p1/red-team#1', 'worker.ts:1:p1/red-team#2']);
  const fold = (into: string) => (dir: string) => {
    const at = (name: string) => path.join(dir, 'p1', name), judged = at('judged.jsonl'), fine = { severity: 'INFORMATIONAL' };
    fs.writeFileSync(judged, [{ id: 'red-team#1', severity: 'HIGH', duplicate_of: `red-team#${into}`, reason: 'the same' }, { id: 'red-team#2', severity: 'CRITICAL' }, { id: 'red-team#3', severity: 'HIGH' }].map(j => `${JSON.stringify({ ...fine, ...j })}\n`).join(''));
    expect(recordJudgment(at('review-ledger.jsonl'), readJsonl(at('merged.jsonl')), readJsonl(judged), judged, at('merged.jsonl')).ok).toBe(true);
  };
  const three = { pass: 'p1', red: `${high({ blocking: true })}\n${worker}\n${high({ blocking: false }, 7)}\n` };
  expect(run([three], [], fold('2'))).toEqual(['worker.ts:1:p1/red-team#2']);
  expect(run([three], [], fold('3')).sort()).toEqual(['export.ts:4:p1/red-team#1', 'worker.ts:1:p1/red-team#2']);
});

test('a refused reply leaves with the rest of its review stage when that stage is quarantined, and the rerun still counts', () => {
  const dir = path.join(root, 'fetched'), ledger = path.join(dir, 'review-ledger.jsonl'), merged = path.join(dir, 'merged.jsonl');
  const send = () => fs.appendFileSync(ledger, `${JSON.stringify({ event: 'rendered', reader: 'red-team', role: 'red-team', sha256: 'x', verdict: 1, tree: `${T1} ${root}` })}\n`);
  const take = (name: string, says: string) => {
    const file = path.join(dir, 'out', name), text = `REVIEWED_TREE: ${T1} ${root}\n${says}\n`;
    fs.writeFileSync(file, text);
    collect(ledger, 'red-team', text, merged, file);
    return file;
  };
  const open = () => unloggedFindings([{ out: dir, ledger, head: '', tree: T1 }], [], root, root, {}, 'mine').map(f => f.reported), counted = [expect.stringContaining(PRIVATE)];
  const refused = `## Data\n\nThere is a CRITICAL problem: the export ${PRIVATE}.\n\n## Speed\n\nNO FINDINGS`;
  fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
  send();
  take('first.txt', refused);
  const output = take('red-team.txt', 'REVIEW_VERDICT: blocking=0\n\nNO FINDINGS');
  expect(open()).toEqual(counted);
  quarantineStage({ pass: 'p1', out: dir, ledger, merged, readers: [{ reader: 'red-team', role: 'red-team', title: 'red-team', stage: 'red-team', state: 'collected', output }] } as unknown as Manifest, 'red-team', 1);
  expect(open()).toEqual([]);
  expect(fs.readdirSync(path.join(dir, 'out'))).toEqual(['first.txt']);
  send();
  take('red-team-2.txt', refused);
  expect(open()).toEqual(counted);
});

test('a finding its lead raised to critical counts when the pass keeps its ledger under another name', () => {
  const dir = path.join(root, 'voice-ledger'), ledger = path.join(dir, 'voice.jsonl'), merged = path.join(dir, 'merged.jsonl'), judged = path.join(dir, 'judged.jsonl'), file = path.join(dir, 'outside-voice.md');
  const text = `REVIEWED_TREE: ${T1} ${root}\nREVIEW_VERDICT: blocking=0\n\n1. High: export.ts:4 ${PRIVATE}\n\nRecommendation: ship because it is rare\n`;
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'pass-manifest.json'), JSON.stringify({ next: 'voices', ledger, readers: [] }));
  fs.writeFileSync(file, text);
  fs.writeFileSync(ledger, `${JSON.stringify({ event: 'rendered', reader: 'outside-voice', role: 'outside-voice', sha256: 'x', verdict: 1, tree: `${T1} ${root}` })}\n`);
  const { lines } = collect(ledger, 'outside-voice', text, merged, file);
  fs.writeFileSync(judged, lines.map(l => `${JSON.stringify({ id: l.id, severity: 'CRITICAL', reason: 'every row is private' })}\n`).join(''));
  expect(recordJudgment(ledger, lines, lines.map(l => ({ id: l.id, severity: 'CRITICAL', reason: 'every row is private' })), judged, merged).ok).toBe(true);
  expect(unloggedFindings([{ out: dir, head: '', tree: T1 }], [], root, root, {}, 'mine').map(f => f.id)).toEqual([`export.ts:4:${path.basename(root)}/voice-ledger/outside-voice#1`]);
});
