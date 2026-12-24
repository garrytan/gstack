/** gstack-approvals fixed (docs/ship-policy.md#fixed-findings): a finding closes by a test that failed with the bug and passes now, and by nothing less. */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { proveFix } from '../lib/fix-proof';
import { branchKey } from '../lib/approval-record';
import { readRuledNotes, rulingHolds } from '../lib/ruled-notes';
import { cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

setDefaultTimeout(120_000);
const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

const LOSS = 'rows.ts:1:data-loss';
const spec = (name: string, body: string, imports = "import { keep } from '../rows';") => `import { expect, test } from 'bun:test';\n${imports}\ntest('${name}', () => { ${body} });\n`;
const RUN = ['bun', 'test', 'test/rows.test.ts'];

/** A branch whose first commit loses rows and whose second fixes it, with a test. */
function lossy(testFile = spec('keeps every row', 'expect(keep([1, 2])).toEqual([1, 2]);')) {
  const repo = makeFixtureRepo({ prefix: 'fixproof-' });
  repos.push(repo);
  const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo.work, file)), { recursive: true }); fs.writeFileSync(path.join(repo.work, file), text); };
  const commit = (message: string) => { repo.git('add', '.'); repo.git('commit', '-qm', message); return repo.git('rev-parse', 'HEAD'); };
  repo.git('checkout', '-qb', 'feat');
  put('rows.ts', 'export const keep = (rows: number[]) => rows.slice(1);\n');
  const before = commit('lose a row');
  put('rows.ts', 'export const keep = (rows: number[]) => rows.slice();\n');
  put('test/rows.test.ts', testFile);
  const head = commit('keep every row');
  const fixed = (...args: string[]) => runBin(repo, 'gstack-approvals', ['fixed', '--finding', LOSS, ...args]);
  const prove = (over: Partial<Parameters<typeof proveFix>[1]> = {}) => proveFix(repo.work, { before, test: 'test/rows.test.ts::keeps every row', command: RUN, ...over });
  const notes = () => readRuledNotes(repo.work, { ...process.env, ...repo.env });
  return { repo, put, commit, before, head, fixed, prove, notes };
}
const why = (r: ReturnType<typeof proveFix>) => (r.ok ? 'proven' : r.why);

describe('a finding closed by its test', () => {
  // Value: protects=a fixed serious finding closes with nobody's ruling, and the pull request says which test and commits closed it;
  //   fails_when=a tested fix still needs a ruling, or the checkout is changed by the check; seam=none (real CLI, Git and test runner); no_claim=whether the test is about the finding
  test('the test fails with the bug and passes now, so the finding is closed and the checkout is untouched', () => {
    const f = lossy();
    fs.writeFileSync(path.join(f.repo.work, 'rows.ts'), 'export const keep = () => { throw new Error("not committed"); };\n');
    fs.mkdirSync(path.join(f.repo.work, 'node_modules'));
    fs.writeFileSync(path.join(f.repo.work, 'node_modules', 'kept'), '');
    const away = path.join(f.repo.root, 'away');
    f.repo.git('worktree', 'add', '-q', '--detach', away);
    fs.renameSync(away, `${away}-unmounted`);
    fs.appendFileSync(path.join(f.repo.work, 'test/rows.test.ts'), '// not committed\n');
    const r = runBin(f.repo, 'gstack-approvals', ['fixed', '--finding', LOSS, '--before', f.before, '--test', 'test/rows.test.ts::keeps every row', '--', ...RUN], { GIT_DIR: path.join(f.repo.work, '.git'), GIT_WORK_TREE: f.repo.work });
    expect([r.status, r.err]).toEqual([0, '']);
    expect(fs.readFileSync(path.join(f.repo.work, 'test/rows.test.ts'), 'utf8')).toContain('// not committed');
    expect(f.notes()).toMatchObject([{ finding: LOSS, head: f.head, by: 'a test', proof: { file: 'test/rows.test.ts', logged: 0, run: expect.any(String) } }]);
    expect(runBin(f.repo, 'gstack-approvals', ['rulings']).out).toContain(`"keeps every row" in test/rows.test.ts fails at ${f.before.slice(0, 12)} and passes here`);
    expect(f.repo.git('worktree', 'list').split('\n')).toHaveLength(2);
    expect(fs.readFileSync(path.join(f.repo.work, 'rows.ts'), 'utf8')).toContain('not committed');
    expect(fs.existsSync(path.join(f.repo.work, 'node_modules', 'kept'))).toBe(true);
  });

  // Value: protects=an open finding when nothing shows its fix; fails_when=a test that never ran on the old code, passes there, or fails or is
  //   skipped now counts as proof; seam=none (real Git and test runner); no_claim=every runner's wording
  test('a test that shows nothing leaves the finding open and says what is missing', () => {
    const f = lossy();
    expect(why(f.prove())).toBe('proven');
    for (const name of ['keeps', 'another test']) expect(why(f.prove({ test: `test/rows.test.ts::${name}` }))).toContain('has no test');
    expect(why(f.prove({ before: 'HEAD' }))).toContain('not an earlier commit');
    expect(why(f.prove({ before: 'f'.repeat(40) }))).toContain('is no commit');
    expect(why(f.prove({ test: 'test/gone.test.ts::x' }))).toContain('not in the current commit');
    expect(why(f.prove({ command: [] }))).toContain('the command that runs it');
    expect(why(f.prove({ command: ['no-such-runner'] }))).toContain('did not run');
    const missing = f.fixed('--before', f.before, '--test', 'test/rows.test.ts::other', '--', ...RUN);
    expect([missing.status, missing.err.includes('FIX_NOT_PROVEN'), f.notes()]).toEqual([3, true, []]);
    expect(f.fixed('--before', f.before, '--', ...RUN).status).toBe(2);

    f.put('test/rows.test.ts', spec('holds nothing', 'expect(1).toBe(1);'));
    f.commit('a test that shows nothing');
    expect(why(f.prove({ test: 'test/rows.test.ts::holds nothing' }))).toContain('does not show the bug');
    f.put('count.ts', 'export const count = 2;\n');
    f.put('test/rows.test.ts', spec('failed rows are kept', 'expect(count).toBe(2);', "import { count } from '../count';"));
    f.commit('a test of code the old commit does not have');
    expect(why(f.prove({ test: 'test/rows.test.ts::failed rows are kept' }))).toContain('is no failing test');
    f.put('test/rows.test.ts', spec('keeps every row', 'expect(keep([1, 2])).toEqual([1, 2]);').replace("test('keeps", "test.skipIf(!process.cwd().endsWith('before'))('keeps"));
    f.commit('a test that skips itself');
    expect(why(f.prove())).toContain('is skipped');
    f.put('test/rows.test.ts', spec('keeps every row', 'expect(keep([1, 2])).toEqual([1, 2]);').replace("test('keeps", "if (process.cwd().endsWith('before'))\n  test('keeps") + "test('another', () => {});\n");
    f.commit('a test that only the old commit has');
    expect(why(f.prove())).toContain('printed no pass with that name');
    f.put('test/more.test.ts', spec('keeps every row', 'expect(1).toBe(1);'));
    f.put('test/rows.test.ts', spec('keeps every row', 'expect(keep([1, 2])).toEqual([1, 2]);'));
    f.commit('two tests of one name');
    expect(why(f.prove({ command: ['bun', 'test', 'test/rows.test.ts', 'test/more.test.ts'] }))).toContain('another file has a test');
    expect(why(f.prove())).toBe('proven');
    fs.rmSync(path.join(f.repo.work, 'test/more.test.ts'));
    f.commit('one test of that name');
    f.put('test/rows.test.ts', "export const NAME = 'keeps every row';\n");
    f.put('test/more.test.ts', spec('x', 'expect(keep([1, 2])).toEqual([1, 2]);', "import { NAME } from './rows.test';\nimport { keep } from '../rows';").replace("'x'", 'NAME'));
    f.commit('a name another file tests');
    expect(why(f.prove({ command: ['bun', 'test'] }))).toContain('has no test');
    fs.rmSync(path.join(f.repo.work, 'test/more.test.ts'));
    f.put('test/rows.test.ts', spec('keeps every row', 'expect(keep([1, 2])).toEqual([1, 2]);'));
    const checks = (to: number) => f.put('check.js', `const { test } = require('node:test');\nconst { equal } = require('node:assert');\ntest('keeps every row', () => { equal(1, ${to}); });\n`);
    checks(2);
    const earlier = f.commit('the same test in a file that does not look like one');
    checks(1);
    f.commit('only that one is changed');
    expect(why(f.prove({ before: earlier, command: ['node', '--test', '--test-reporter=tap', 'check.js'] }))).toContain('another file has a test');
    fs.rmSync(path.join(f.repo.work, 'check.js'));
    const prints = (...lines: string[]) => ['sh', '-c', `printf '${lines.map(l => `${l}\\n`).join('')}'; exit 1`];
    expect(why(f.prove({ command: prints('not ok 1 - keeps every row', '  failureType: hookFailed', '  code: ERR_ASSERTION') }))).toContain('in its setup');
    for (const hook of ['at TestHook.run (node:internal/test_runner/test:1402:25)', 'at async TestHook.run (node:internal/test_runner/test:1409:7)', 'at async Suite.runHook (node:internal/test_runner/test:1289:9)', 'test did not finish before its parent and was cancelled', 'ℹ cancelled 1'])
      expect([hook, why(f.prove({ command: prints('✖ keeps every row (1.2ms)', 'AssertionError [ERR_ASSERTION]: 0 == 1', hook) }))]).toEqual([hook, expect.stringContaining('in its setup')]);
    expect(why(f.prove({ command: prints('✖ keeps every row (1.2ms)', 'AssertionError [ERR_ASSERTION]: 0 == 1', 'at async Test.run (node:internal/test_runner/test:1409:7)', 'ℹ cancelled 0') }))).toContain('still open');
    const FAILS = 'not ok 1 - keeps every row';
    for (const check of ["  code: 'ERR_ASSERTION'", '  AssertionError [ERR_ASSERTION]: 0 == 1', 'error: expect(received).toEqual(expected)', 'E       assert 0 == 1', 'k_test.go:3: got 0, want 1', 'assertion `left == right` failed', 'Expected: 1'])
      expect([check, why(f.prove({ command: prints(FAILS, check) }))]).toEqual([check, expect.stringContaining('still open')]);
    for (const crash of [['  Error: no rows', '  at test/assert/rows.js:3'], ["  error: 'rows.assertRows is not a function'", "  name: 'TypeError'"], ['>       assert rows.tally() == 1', "E       AttributeError: no attribute 'tally'"],
      ['Failure/Error: expect(rows.tally).to eq(1)', 'NoMethodError: undefined method'], ['panic: assignment to entry in nil map', 'rows_test.go:5 +0x232'], ['index out of bounds: the len is 0'], ['AssertionError: 0 == 1', 'TypeError: rows.close is not a function']])
      expect([crash, why(f.prove({ command: prints(FAILS, ...crash) }))]).toEqual([crash, expect.stringContaining('no check in it did')]);
    f.put('test/rows.test.ts', spec('test', 'expect(keep([1, 2])).toEqual([1, 2]);'));
    f.commit('a test whose name is a subcommand');
    expect(why(f.prove({ test: 'test/rows.test.ts::test', command: [...RUN, '-t', 'test'] }))).toBe('proven');
    expect(why(f.prove({ test: 'test/rows.test.ts::test' }))).toBe('proven');
    f.put('test/fixtures/rows.json', '[1]');
    f.put('test/rows.test.ts', spec('keeps every row', 'expect(existsSync(new URL("./fixtures/rows.json", import.meta.url))).toBe(true);', "import { existsSync } from 'node:fs';"));
    f.commit('a test that only needs its new fixture');
    expect(why(f.prove())).toContain('does not show the bug');
    f.put('rows.ts', 'export const keep = (rows: number[]) => rows.slice();\nexport const tally = (rows: number[]) => rows.length;\n');
    f.put('test/rows.test.ts', spec('keeps every row', 'expect(rows.tally([1, 2])).toBe(2);', "import * as rows from '../rows';"));
    f.commit('a test that calls what the old code does not have');
    expect(why(f.prove())).toContain('no check in it did');
    f.put('test/rows.test.ts', spec('keeps every row', 'expect(rows.tally([1, 2])).toBe(2);', "import * as rows from '../rows';") + "test('keeps the order', () => { expect(rows.keep([1, 2])).toEqual([1, 2]); });\n");
    f.commit('another test has the check that fails');
    expect(why(f.prove())).toContain('other tests fail');
    expect(why(f.prove({ command: [...RUN, '-t', 'keeps every row'] }))).toContain('no check in it did');
    expect(why(f.prove({ test: 'test/rows.test.ts::keeps the order', command: [...RUN, '-t', 'keeps the order'] }))).toBe('proven');
    expect(why(f.prove({ command: prints('not ok 1 - keeps every row', 'not ok 2 - keeps the order', 'ERR_ASSERTION') }))).toContain('other tests fail');
    f.put('test/rows.test.ts', spec('keeps every row', 'expect(keep([1, 2])).toEqual([1, 2]);'));
    f.put('test/rows.test.ts', spec('keeps every row', 'expect(1).toBe(1);') + "test('keeps every row: in order', () => { expect(keep([1, 2])).toEqual([1, 2]); });\n");
    f.commit('another test fails on the bug');
    expect(why(f.prove())).toContain('is no failing test');
    f.put('test/rows.test.ts', spec('keeps every row', 'expect(keep([1, 2])).toEqual([1, 2]);') + "test('keeps every row', () => {});\n");
    f.commit('one name, two results');
    expect(why(f.prove())).toContain('more than once');
    expect(why(f.prove({ test: 'test/rows.test.ts::keeps', command: RUN }))).toContain('has no test');
    f.put('test/rows.test.ts', spec('empty', "expect(['empty'].map(name => name.length)).toEqual([5]);"));
    f.commit('a test whose input is its name');
    expect(why(f.prove({ test: 'test/rows.test.ts::empty' }))).toContain('more than once');
    f.put('test/rows.test.ts', "import { expect, test } from 'bun:test';\ntest.each([\n  'empty',\n])('%s', name => { expect(name.length).toBe(5); });\n");
    f.commit('a test named by its input');
    expect(why(f.prove({ test: 'test/rows.test.ts::empty' }))).toContain('has no test');
    f.put('test/rows.test.ts', spec('keeps every row', 'expect(keep([1, 2])).toEqual([2, 1]);'));
    f.commit('a test that still fails');
    expect(why(f.prove())).toContain('still open');
  });

  // Value: protects=a finding that comes back after its test closed it; fails_when=the closing outlives its test, ends with an edit of other files, or
  //   survives a later review that raises the finding again; seam=none (real approval record and review log); no_claim=a review logged under another fingerprint
  test('it lasts while the code holds the test and no review raises the finding again', () => {
    const f = lossy();
    const log = path.join(f.repo.home, 'projects', runBin(f.repo, 'gstack-slug', ['--get', 'SLUG']).out.trim(), 'feat-reviews.jsonl');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const row = (minutes: number, action: string, more = {}) => fs.appendFileSync(log, JSON.stringify({ skill: 'review', timestamp: new Date(Date.now() + minutes * 60_000).toISOString(), findings: [{ fingerprint: LOSS, severity: 'CRITICAL', blocking: true, action, ...more }] }) + '\n');
    row(-60, 'open');
    expect(f.fixed('--before', f.before, '--test', 'test/rows.test.ts::keeps every row', '--', ...RUN).status).toBe(0);
    const [note] = f.notes();
    f.put('rows.ts', 'export const keep = (rows: number[]) => [...rows];\n');
    expect(rulingHolds(f.repo.work, note!, f.commit('another way'))).toBe(true);
    for (const gone of [() => f.put('test/rows.test.ts', spec('something else', '')), () => f.put('test/rows.test.ts', spec('keeps every row', '').replace('\ntest(', '\nfalse && test(')),
      () => fs.rmSync(path.join(f.repo.work, 'test/rows.test.ts'))]) {
      f.repo.git('reset', '-q', '--hard', f.head);
      gone();
      expect(rulingHolds(f.repo.work, note!, f.commit('drop the test'))).toBe(false);
      expect(runBin(f.repo, 'gstack-approvals', ['rulings']).out).toBe('RULED_NOTES: none\n');
    }
    f.repo.git('reset', '-q', '--hard', f.head);
    row(60, 'fixed');
    expect(f.notes()).toHaveLength(1);
    row(90, 'open');
    expect(f.notes()).toEqual([]);
    for (const more of [{ status: 'reopened' }, {}, { severity: 'INFORMATIONAL', blocking: false, is_regression: true }, { severity: 'INFORMATIONAL', blocking: false }]) {
      fs.writeFileSync(log, '');
      row(90, 'open', { severity: undefined, blocking: undefined, ...more });
      expect([more, f.notes()]).toEqual([more, 'severity' in more && !('is_regression' in more) ? [note!] : []]);
    }
    fs.writeFileSync(log, '\n');
    const dated = (id: object) => fs.writeFileSync(log, `{"skill":"review"}\n${JSON.stringify({ skill: 'review', timestamp: '2026-01-01', findings: [{ fingerprint: LOSS, severity: 'CRITICAL', action: 'open' }], ...id })}\n`);
    dated({ logged_branch_id: '0'.repeat(64) });
    expect(f.notes()).toHaveLength(1);
    dated({});
    expect(f.notes()).toEqual([]);
    const record = path.join(path.dirname(log), 'approvals', `${branchKey('feat')}.jsonl`), approvals = fs.readFileSync(record, 'utf8');
    const listed = (...findings: object[]) => fs.writeFileSync(log, JSON.stringify({ skill: 'review', findings }) + '\n');
    const close = (id: string) => runBin(f.repo, 'gstack-approvals', ['fixed', '--finding', id, '--before', f.before, '--test', 'test/rows.test.ts::keeps every row', '--', ...RUN]), closed = () => f.notes().map(n => n.finding).sort();
    const [one, two] = [1, 2].map(n => ({ ledger_id: `p1/red-team#${n}`, fingerprint: 'rows.ts:9:logic', severity: 'CRITICAL', action: 'open' }));
    listed(one!);
    expect([close('p1/red-team#1').err, closed()]).toEqual(['', [LOSS, 'rows.ts:9:logic']]);
    fs.writeFileSync(record, approvals);
    listed(one!, two!);
    fs.appendFileSync(log, JSON.stringify({ skill: 'adversarial-review', findings: [{ ledger_id: 'p1/outside-voice#1', path: 'rows.ts', line: 9, category: 'logic', severity: 'CRITICAL', action: 'open' }] }) + '\n');
    const every = 'p1/red-team#1,p1/red-team#2,p1/outside-voice#1';
    for (const mixed of [`p1/red-team#1,${LOSS}`, `${LOSS},edit:rows.ts`, ',edit:rows.ts', 'edit:rows.ts', ',']) expect([mixed, runBin(f.repo, 'gstack-approvals', ['fixed', '--finding', mixed, '--before', f.before, '--test', 'x::y', '--', 'true']).err]).toEqual([mixed, expect.stringMatching(/doesn't name one finding|cannot rule|fixed needs/)]);
    for (const some of ['rows.ts:9:logic', 'p1/red-team#1', 'p1/red-team#1,p1/red-team#2']) expect(close(some).err).toContain(`--finding ${every}`);
    expect(closed()).toEqual([LOSS]);
    expect([close(every).err, closed()]).toEqual(['', ['p1/outside-voice#1', LOSS, 'rows.ts:9:logic']]);
    expect(runBin(f.repo, 'gstack-approvals', ['rulings']).out).toContain(every.split(',').join(', '));
    fs.writeFileSync(record, approvals);
    listed({ id: 'R1', path: 'rows.ts', line: 9, category: 'logic', severity: 'CRITICAL', action: 'open' });
    expect([close('R1').err, closed()]).toEqual(['', ['R1', LOSS, 'rows.ts:9:logic']]);
    fs.writeFileSync(record, approvals);
    const bare = (file: string, category: string) => ({ ledger_id: 'p1/outside-voice#1', path: file, line: 1, category, severity: 'CRITICAL', action: 'open' });
    listed(bare('a.ts', 'logic'), bare('b.ts', 'logic'));
    expect(close('p1/outside-voice#1').err).toContain('--finding a.ts:1:logic or b.ts:1:logic');
    expect([close('a.ts:1:logic').err.includes('shares its ID with another finding'), closed()]).toEqual([true, [LOSS]]);
    for (const secret of [bare('a.ts', 'security'), { ...bare('a.ts', 'xss'), specialist: 'security' }, { ...bare('a.ts', 'security'), fingerprint: 'a.ts:1:bypass' }]) {
      fs.writeFileSync(record, approvals);
      listed(secret);
      expect([close('p1/outside-voice#1').err, closed().length > 1]).toEqual(['', true]);
      const told = ['rulings', 'render'].map(cmd => runBin(f.repo, 'gstack-approvals', [cmd, ...(cmd === 'render' ? ['--full'] : [])]).out).join('\n').split('\n').filter(l => !l.includes(LOSS));
      expect(told.join('\n')).toContain('details recorded privately');
      expect(told.filter(l => /a\.ts|p1\/outside-voice|keeps every row|rows\.test/.test(l))).toEqual([]);
    }
    fs.writeFileSync(record, approvals);
    const long = 'x'.repeat(600);
    expect([close(long).status !== 0, close(long).err.includes('cap')]).toEqual([true, true]);
    listed(bare('c.ts', 'logic'));
    expect([close('p1/outside-voice#1').err, closed()]).toEqual(['', ['c.ts:1:logic', 'p1/outside-voice#1', LOSS]]);
    fs.appendFileSync(log, JSON.stringify({ skill: 'review', findings: [{ ...bare('c.ts', 'logic'), line: 5, ledger_id: 'p2/outside-voice#1' }] }) + '\n');
    expect(closed()).toEqual([LOSS]);
    fs.writeFileSync(record, approvals);
    listed(one!);
    for (const next of [{ ...one, action: 'fixed' }, two]) fs.appendFileSync(log, JSON.stringify({ skill: 'review', findings: [next] }) + '\n');
    expect([close('p1/red-team#2').err, closed()]).toEqual(['', [LOSS, 'rows.ts:9:logic']]);
    const later = (more: object) => fs.appendFileSync(log, JSON.stringify({ skill: 'review', findings: [more] }) + '\n');
    for (const more of [{ status: 'reopened', action: 'open' }, { action: 'open' }, { severity: 'CRITICAL', action: 'open', fingerprint: 'moved.ts:3:logic' }, { is_regression: true }]) {
      fs.writeFileSync(record, approvals);
      listed(one!);
      expect([close('rows.ts:9:logic').err, closed()]).toEqual(['', [LOSS, 'rows.ts:9:logic']]);
      later({ ledger_id: 'p1/red-team#1', ...more });
      expect([more, closed()]).toEqual([more, [LOSS]]);
    }
    for (const more of [{ status: 'reopened', action: 'open' }, { status: 'reopened', action: 'open', fingerprint: 'rows.ts:9:logic' }, { action: 'open', fingerprint: 'rows.ts:9:logic' }, { is_regression: true }]) {
      listed(one!, two!);
      later({ ...two, action: 'fixed' });
      later({ ledger_id: 'p1/red-team#2', ...more });
      expect([more, close('p1/red-team#1').err]).toEqual([more, expect.stringContaining('--finding p1/red-team#1,p1/red-team#2')]);
    }
    fs.writeFileSync(record, approvals);
    listed(one!, { ...one, fingerprint: 'other.ts:2:security' });
    expect(close('p1/red-team#1').err).toContain('--finding rows.ts:9:logic or other.ts:2:security');
    expect([close('other.ts:2:security').err, closed()]).toEqual(['', ['other.ts:2:security', LOSS]]);
    fs.writeFileSync(record, approvals);
    const kept = path.join(f.repo.home, 'kept.jsonl');
    fs.writeFileSync(kept, JSON.stringify({ ...one, path: 'rows.ts', line: 9 }) + '\n');
    fs.writeFileSync(log, '');
    expect(runBin(f.repo, 'gstack-review-log', ['--findings', kept, JSON.stringify({ skill: 'review', completed: true })]).status).toBe(0);
    expect(fs.readFileSync(log, 'utf8')).not.toContain('rows.ts:9:logic');
    expect([close('p1/red-team#1').err, closed()]).toEqual(['', [LOSS, 'rows.ts:9:logic']]);
    fs.writeFileSync(record, approvals);

    fs.writeFileSync(log, '');
    row(60, 'open', { fingerprint: 'rows.ts:7:security' });
    expect(f.notes()).toHaveLength(1);
    row(90, 'open', { fingerprint: 'rows.ts:4:data-loss' });
    expect(f.notes()).toEqual([]);

    fs.writeFileSync(log, '');
    row(60, 'open', { fingerprint: undefined, path: 'rows.ts', line: 1, category: 'data-loss' });
    expect(f.notes()).toEqual([]);
    fs.writeFileSync(log, JSON.stringify({ ...JSON.parse(fs.readFileSync(log, 'utf8')), timestamp: '2026-01-01', review_binding: { started_at: new Date(Date.now() + 60_000).toISOString() } }) + '\n');
    expect(f.notes()).toEqual([]);

    fs.writeFileSync(log, '');
    row(60, 'open');
    fs.writeFileSync(log, JSON.stringify({ ...JSON.parse(fs.readFileSync(log, 'utf8')), tool_channel: 'lab', lab_name: 'try' }) + '\n');
    expect(f.notes()).toHaveLength(1);

    fs.writeFileSync(log, '');
    const saved = path.join(f.repo.home, 'again.jsonl');
    fs.writeFileSync(saved, JSON.stringify({ fingerprint: LOSS, severity: 'CRITICAL', blocking: true, status: 'open', summary: 'Still loses a row' }) + '\n');
    const logged = runBin(f.repo, 'gstack-review-log', ['--findings', saved, JSON.stringify({ skill: 'review', timestamp: new Date(Date.now() + 60_000).toISOString(), completed: true })]);
    expect([logged.status, JSON.parse(fs.readFileSync(log, 'utf8')).findings], logged.err).toEqual([0, undefined]);
    expect(f.notes()).toEqual([]);
    fs.rmSync(saved);
    expect(f.notes()).toEqual([]);
  });
});
