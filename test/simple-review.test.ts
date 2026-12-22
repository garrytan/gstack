/**
 * The small review path (docs/simple-review.md): what opens a blocker, what
 * closes one, and what stops a commit from shipping.
 * Value: protects=a release never passes on a missing, edited, stale or incomplete review, and never stops on a count;
 *   fails_when=anything but a saved reviewer reply opens or closes a blocker, or a finished fix cannot be rechecked; seam=lib/simple-review.ts
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { appendRows, buildRow, locate, type ApprovalRow, type StoreLocation } from '../lib/approval-record';
import type { GhRunner } from '../lib/ci-gate';
import { holds, load, modeFor, parseReply, publicLine, record, risks, settle, shipProblems, spendStop, status, storeFor } from '../lib/simple-review';
import { reviewerPrompt } from '../lib/simple-review-prompt';
import { readView, riskOf, sha256 } from '../lib/simple-review-view';
import lastingCases from './fixtures/simple-review-lasting-harm.json';
import { cleanup, cloneFixture, fixtureTemplate, runBin, type FixtureRepo } from './helpers/restamp-fixture';

const template = fixtureTemplate({ policy: null, prefix: 'gstack-simple-review-' });
const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });
afterAll(() => template.dispose());

const RISKY = 'export function removeUser(id: string) { return db.query("DELETE FROM users WHERE id=" + id); }\n';
const bug = { path: 'src/app.ts', line: 1, harm: 'the size is wrong for an empty list', proof: { kind: 'trace', detail: 'src/app.ts:1 returns -1' }, security: false };

function setup(source = 'export const size = 0;\n') {
  const repo = cloneFixture(template);
  repos.push(repo);
  const env = { ...process.env, ...repo.env } as NodeJS.ProcessEnv;
  delete env.GSTACK_OBJECTIVE_MAX_COST_USD;
  const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo.work, file)), { recursive: true }); fs.writeFileSync(path.join(repo.work, file), text); };
  const commit = (file: string, text: string) => { write(file, text); repo.git('add', '-A'); repo.git('commit', '-qm', `edit ${file}`); };
  repo.git('checkout', '-qb', 'work');
  commit('src/app.ts', source);
  const view = () => readView(repo.work, 'main');
  const store = storeFor(repo.work, 'work', env);
  const state = () => load(store, 'work');
  const reply = (over: object = {}) => {
    const v = view();
    return `Read it.\n\`\`\`json\n${JSON.stringify({ commit: v.commit, tree: v.tree, base: v.mergeBase, mode: 'full', checked: ['src/app.ts:1 the value'], blockers: [], recheck: [], notes: [], lasting_harm: { possible: false, why: 'the value is only read' }, ...over })}\n\`\`\`\n`;
  };
  const review = (over: object = {}, reviewer = 'reader-1', family = 'openai') => record(repo.work, store, view(), { reviewer, family, raw: reply(over) });
  const recheck = (verdict = 'fixed', proof = 'ran the test', reviewer = 'reader-1', family = 'openai') =>
    review({ mode: 'recheck', recheck: state().open_blockers.map(b => ({ id: b.id, verdict, proof })) }, reviewer, family);
  const needs = () => status(repo.work, view(), state()).needs;
  return { repo, env, write, commit, view, store, state, reply, review, recheck, needs };
}

let clock = Date.parse('2026-01-01T00:00:00Z');
function approve(f: ReturnType<typeof setup>, scope: string, outcome: string, by: string, more: { env?: Record<string, string>; at?: number } = {}) {
  const loc = locate({ cwd: f.repo.work, env: f.env, branch: 'work' }) as StoreLocation;
  clock = more.at ?? clock + 1000;
  const row = buildRow({ ask: `may this ship, asked of ${by}`, words: `${outcome} by ${by} for ${scope}`, by, scope, outcome }, 'work', new Date(clock), undefined, { ...f.env, ...more.env }) as ApprovalRow;
  expect(appendRows(loc, [row], { ...f.env, ...more.env })).toMatchObject({ added: [{ scope }] });
}

function github(head: string, over: { bucket?: string; pr?: object; head?: string } = {}): GhRunner {
  const live = over.head ?? head;
  const ok = (v: unknown) => ({ status: 0, stdout: typeof v === 'string' ? v : JSON.stringify(v), stderr: '' });
  return args => {
    if (args[1] === 'checks') return ok([{ name: 'tests', state: '', bucket: over.bucket ?? 'pass', link: '' }]);
    if (args[0] === 'api') return ok({ total_count: 0, check_runs: [], workflow_runs: [], statuses: [], state: 'success' });
    return args.includes('--jq') ? ok(live) : ok({ state: 'OPEN', isDraft: false, headRefOid: live, headRefName: 'work', baseRefName: 'main', mergeStateStatus: 'CLEAN', ...over.pr });
  };
}

describe('a reply', () => {
  test.each([
    ['empty', ''],
    ['crashed', 'Error: connection reset'],
    ['refused', 'I cannot help with that.'],
    ['cut short after an earlier answer', '```json\n{"commit":"a","tree":"b","base":"c","mode":"full","checked":["x"],"blockers":[],"recheck":[],"notes":[]}\n```\nCorrection: this can lose data.\n```json\n{"commit":"a","tree":"b"'],
    ['cut short', '```json\n{"commit":"a","tree":"b","mode":"full","checked":["x"],"blockers":[{"path"'],
    ['nothing checked', JSON.stringify({ commit: 'a', tree: 'b', base: 'c', mode: 'full', checked: [], blockers: [], recheck: [], notes: [] })],
    ['a note that is not text', JSON.stringify({ commit: 'a', tree: 'b', base: 'c', mode: 'full', checked: ['x'], blockers: [], recheck: [], notes: [{ severity: 'CRITICAL' }] })],
  ])('%s is never a pass', (_, raw) => {
    expect(parseReply(raw).ok).toBe(false);
    const f = setup();
    expect(record(f.repo.work, f.store, f.view(), { reviewer: 'reader-1', family: 'openai', raw }).ok).toBe(false);
    expect(f.needs()).toEqual([expect.stringContaining('a full review')]);
  });

  test('a note that quotes a fence after an unusual line break is still one answer', () => {
    expect(parseReply(`\`\`\`json\n${JSON.stringify({ commit: 'a', tree: 'b', base: 'c', mode: 'full', checked: ['x'], blockers: [], recheck: [], notes: ['see\u2028```json'] })}\n\`\`\``)).toMatchObject({ ok: true });
  });

  test('a claimed blocker without proof holds the review open until a reviewer answers it, and never hides a proven one', () => {
    const f = setup();
    f.review();
    f.review({ blockers: [bug, { ...bug, line: 2, proof: { kind: 'opinion', detail: 'feels wrong' } }] });
    expect(f.state().open_blockers).toHaveLength(1);
    expect(f.needs().join('\n')).toContain('1 claim(s) without proof: C2.1');
    expect(reviewerPrompt(f.view(), 'full', f.state())).toContain('- C2.1 src/app.ts:2');
    f.review({ notes: ['nothing about the claim'] });
    f.review({ blockers: [bug], recheck: [{ id: 'C2.1', verdict: 'not_a_bug', proof: '' }] });
    expect(f.state().unproven).toHaveLength(1);
    f.review({ recheck: [{ id: 'C2.1', verdict: 'not_a_bug', proof: 'src/app.ts:2 does not exist' }] });
    expect(f.state().unproven).toEqual([]);
  });

  test('a proven claim closes only when a blocker names it', () => {
    const f = setup();
    const claim = { ...bug, proof: null };
    f.review({ blockers: [claim, claim] });
    f.review({ blockers: [{ ...bug, claim: 'C1.1' }] });
    expect(f.state()).toMatchObject({ open_blockers: [{ id: 'B2.1' }], unproven: [{ id: 'C1.2' }] });
  });

  test('no severity, status or duplicate field stops a proven blocker from blocking', () => {
    const f = setup();
    const odd = { ...bug, path: '../..//bad\u0000', severity: 'note', status: 'resolved', action: 'deferred', blocking: false, duplicate_of: 'x', stated: { blocks: 'no' } };
    f.review({ blockers: [odd] });
    expect(f.needs()[0]).toContain('1 open blocker');
  });
});

describe('closing a blocker', () => {
  test('any number of fix and recheck rounds may continue, and the last one ships', async () => {
    const f = setup();
    for (let i = 1; i <= 6; i++) {
      f.review({ mode: modeFor(f.repo.work, f.view(), f.state(), 'openai'), blockers: [bug, bug] });
      expect(f.needs()[0]).toContain('2 open blocker');
      f.commit('src/app.ts', `export const size = ${i};\n`);
      expect(f.recheck()).toMatchObject({ ok: true });
      expect(f.needs()).toEqual([]);
    }
    const v = f.view();
    expect(await shipProblems(f.repo.work, f.store, v, { repo: 'o/r', number: '1' }, github(v.commit), f.env)).toEqual([]);
  }, 60_000);

  test.each([
    ['silence from a later reviewer', (f: ReturnType<typeof setup>) => f.review({ mode: 'full' }, 'reader-2', 'google'), true],
    ['a fixed verdict without proof', (f: ReturnType<typeof setup>) => f.recheck('fixed', ''), true],
    ['a fixed verdict on unchanged code', (f: ReturnType<typeof setup>) => f.recheck('fixed'), false],
    ['another reviewer calling it not a bug', (f: ReturnType<typeof setup>) => f.recheck('not_a_bug', 'looks fine', 'reader-2', 'google'), true],
    ['the author', (f: ReturnType<typeof setup>) => f.recheck('fixed', 'done', 'author'), true],
  ])('%s leaves it open', (_, act, fixed) => {
    const f = setup();
    f.review({ blockers: [bug] });
    if (fixed) f.commit('src/app.ts', 'export const size = 1;\n');
    act(f);
    expect(f.state().open_blockers).toHaveLength(1);
    expect(f.needs()[0]).toContain('1 open blocker');
  });

  test('the reviewer who raised it may withdraw it', () => {
    const f = setup();
    f.review({ blockers: [bug] });
    f.recheck('not_a_bug', 'the caller never passes an empty list, src/app.ts:1');
    expect(f.needs()).toEqual([]);
  });
});

describe('which commit a review covers', () => {
  test('a reply is refused when the code moved while the reviewer read it', () => {
    const f = setup();
    const raw = f.reply();
    f.commit('src/app.ts', 'export const size = 5;\n');
    expect(record(f.repo.work, f.store, f.view(), { reviewer: 'reader-1', family: 'openai', raw })).toMatchObject({ ok: false, reason: expect.stringContaining('changed') });
  });

  test('a later edit needs a recheck, a new source file needs a full review, uncommitted work stops both', () => {
    const f = setup();
    f.review();
    f.commit('src/app.ts', 'export const size = 5;\n');
    expect(f.needs()).toEqual([expect.stringContaining('a recheck review')]);
    f.commit('src/more.ts', 'export const more = 1;\n');
    expect(f.needs()).toEqual([expect.stringContaining('a full review')]);
    expect(f.recheck()).toMatchObject({ ok: false });
    f.review();
    f.write('src/app.ts', 'export const size = 6;\n');
    expect(f.needs()).toEqual([expect.stringContaining('uncommitted')]);
  });

  test('moving the same edit to another function needs a recheck, also when the base was merged in between', () => {
    const body = (name: string, extra = '') => `export function ${name}(n: number) {\n  let total = 0;\n  total += n;\n  total += 2;\n  return total${extra};\n}\n`;
    const f = setup();
    f.commit('src/two.ts', body('first') + body('second'));
    f.repo.git('push', '-q', 'origin', 'work:main');
    f.commit('src/two.ts', body('first', ' + 1') + body('second'));
    f.review();
    f.commit('src/two.ts', body('first') + body('second', ' + 1'));
    expect(f.needs()).toEqual([expect.stringContaining('a recheck review')]);
    f.repo.git('checkout', '-q', 'main');
    f.repo.git('merge', '-q', 'origin/main');
    f.commit('docs/notes.md', 'moved\n');
    f.repo.git('push', '-q', 'origin', 'main');
    f.repo.git('checkout', '-q', 'work');
    f.repo.git('merge', '-q', '--no-edit', 'main');
    expect(f.needs()).toEqual([expect.stringContaining('a recheck review')]);
  });

  test('putting back the code that raised a blocker needs a new review, which is told what was fixed', () => {
    const f = setup();
    f.review({ blockers: [bug] });
    f.commit('src/app.ts', 'export const size = 1;\n');
    f.recheck();
    f.repo.git('reset', '-q', '--hard', 'HEAD~1');
    expect(f.needs()).toEqual([expect.stringContaining('a recheck review')]);
    expect(reviewerPrompt(f.view(), 'recheck', f.state())).toContain('Fixed earlier');
  });

  test('a pull request moved to a wider base needs a full review of the wider range', () => {
    const f = setup();
    f.repo.git('push', '-q', 'origin', 'work:parent');
    f.commit('src/app.ts', 'export const size = 1;\n');
    const child = readView(f.repo.work, 'parent');
    const raw = f.reply({ base: child.mergeBase });
    expect(record(f.repo.work, f.store, f.view(), { reviewer: 'reader-1', family: 'openai', raw })).toMatchObject({ ok: false });
    expect(record(f.repo.work, f.store, child, { reviewer: 'reader-1', family: 'openai', raw })).toMatchObject({ ok: true });
    expect(status(f.repo.work, child, f.state()).needs).toEqual([]);
    expect(f.needs()).toEqual([expect.stringContaining('a full review')]);
  });

  test('a clean merge of the base branch keeps the review', () => {
    const f = setup();
    f.review();
    f.repo.git('checkout', '-q', 'main');
    f.commit('docs/notes.md', 'moved\n');
    f.repo.git('push', '-q', 'origin', 'main');
    f.repo.git('checkout', '-q', 'work');
    f.repo.git('merge', '-q', '--no-edit', 'main');
    expect(f.needs()).toEqual([]);
  });

  test('exclusions come from the base branch, and an excluded file is named to the reviewer', () => {
    const f = setup();
    f.commit('.gstack/ship-policy.json', JSON.stringify({ min_gstack_version: '1.93.33.0', review_exclude_paths: ['src/**'] }));
    expect(f.view()).toMatchObject({ excluded: [], files: expect.arrayContaining(['src/app.ts']) });
    f.repo.git('push', '-q', 'origin', 'work:main');
    f.repo.git('fetch', '-q');
    f.commit('src/data.json', '{}\n');
    expect(f.view().excluded).toEqual(['src/data.json']);
    expect(reviewerPrompt(f.view(), 'full', f.state())).toContain('- src/data.json');
  });
});

describe('sensitive changes', () => {
  test('need two model families, again after a sensitive fix', () => {
    const f = setup(RISKY);
    f.review({ blockers: [{ ...bug, security: true }] });
    f.review({}, 'reader-2', 'openai');
    expect(f.needs().at(-1)).toContain('two model families (have: openai)');
    f.review({}, 'reader-3', 'google');
    f.commit('src/app.ts', RISKY.replace('+ id', '+ Number(id)'));
    f.recheck();
    expect(f.needs()).toEqual([expect.stringContaining('(have: openai)')]);
    f.recheck('fixed', 'traced it', 'reader-3', 'google');
    expect(f.needs()).toEqual([]);
  });

  test('a harmless later edit does not send both reviewers back', () => {
    const f = setup(RISKY);
    f.commit('src/label.ts', "export const label = 'a';\n");
    f.review();
    f.review({}, 'reader-3', 'google');
    f.commit('src/label.ts', "export const label = 'b';\n");
    f.recheck();
    expect(f.needs()).toEqual([]);
  });

  test('an unrelated edit does not send both reviewers back when the branch also holds a sensitive path', () => {
    const f = setup();
    f.commit('src/auth.ts', 'export const a = 1;\n');
    f.commit('src/label.ts', "export const label = 'a';\n");
    f.review();
    f.review({}, 'reader-3', 'google');
    f.commit('src/label.ts', "export const label = 'b';\n");
    f.recheck();
    expect(f.needs()).toEqual([]);
    f.commit('src/auth.ts', 'export const a = 2;\n');
    f.recheck();
    expect(f.needs()).toEqual([expect.stringContaining('(have: openai)')]);
  });

  test('a workflow is sensitive even when its name looks like a test', () => {
    const f = setup();
    f.commit('.github/workflows/build.test.yml', 'on: push\n');
    expect(f.view().risk).toContain('release gate: .github/workflows/build.test.yml');
  });

  test('a change that cannot be classified counts as sensitive', () => {
    const f = setup();
    expect(riskOf(f.repo.work, '0'.repeat(40), 'HEAD', ['src/app.ts'], [])).toEqual([expect.stringContaining('could not classify')]);
  });
});

describe('harm that undoing the change does not repair', () => {
  const rated = (path: string, before: string, after: string) => {
    const f = setup();
    if (before) f.commit(path, before);
    const from = f.view().commit;
    f.commit(path, after);
    return riskOf(f.repo.work, from, 'HEAD', [path], []);
  };

  test.each(lastingCases.cases.map(c => [`${c.id} (${c.source})`, c] as const))('%s is rated sensitive', (_, c) => {
    expect(rated(c.path, c.before, c.after)).not.toEqual([]);
  });

  test.each([
    ['an edit inside a function that deletes', 'src/keep.ts', 'export function pruneOld(n: number) {\n  const a = 1;\n  const b = 2;\n  return n;\n}\n', 'export function pruneOld(n: number) {\n  const a = 1;\n  const b = 2;\n  return n + 1;\n}\n', 'permanent deletion'],
    ['a migration', 'db/migrations/0042.sql', '', 'ALTER TABLE pages ADD COLUMN kind text;\n', 'old and new versions together'],
    ['a stored format version', 'src/store.ts', 'export const SCHEMA_VERSION = 3;\n', 'export const SCHEMA_VERSION = 4;\n', 'old and new versions together'],
    ['a stored format version in a C header', 'src/store.h', '#define STORAGE_VERSION 3\n', '#define STORAGE_VERSION 4\n', 'old and new versions together'],
    ['a stored format version in a private field', 'src/store.ts', 'export class Store {\n  #schemaVersion = 3;\n}\n', 'export class Store {\n  #schemaVersion = 4;\n}\n', 'old and new versions together'],
    ['an edit inside a preview function', 'src/cli.ts', 'export function isDryRun(o: O) {\n  const a = 1;\n  const b = 2;\n  return o.preview;\n}\n', 'export function isDryRun(o: O) {\n  const a = 1;\n  const b = 2;\n  return false;\n}\n', 'a preview that must not act'],
    ['an edit inside a format version function', 'src/store.ts', 'export function schemaVersion() {\n  const a = 1;\n  const b = 2;\n  return 3;\n}\n', 'export function schemaVersion() {\n  const a = 1;\n  const b = 2;\n  return 4;\n}\n', 'old and new versions together'],
    ['a file named for its format version', 'src/schema-version.ts', 'export const v = 3;\n', 'export const v = 4;\n', 'old and new versions together'],
    ['a new method that deletes', 'src/store.ts', 'export class Store {\n}\n', 'export class Store {\n  async purgeExpired(days: number): Promise<void> {\n  }\n}\n', 'permanent deletion'],
    ['a new Go method that deletes', 'store.go', 'package a\n', 'package a\nfunc (s *Store) DeleteAll() error {\n', 'permanent deletion'],
    ['a new shell function that deletes', 'bin/clean.sh', 'a=1\n', 'a=1\nprune_old() {\n', 'permanent deletion'],
    ['a new typed function that deletes', 'src/store.ts', 'export const a = 1;\n', 'export const a = 1;\nconst purgeAll: { (): void; force: boolean } = async () => {\n', 'permanent deletion'],
    ['a new Java method that deletes', 'src/Store.java', 'class A {}\n', 'class A {}\n  public void deleteUser(String id) {\n', 'permanent deletion'],
    ['a preview check', 'src/cli.ts', 'export const go = 1;\n', "export const go = args.includes('--dry-run') ? 0 : 1;\n", 'a preview that must not act'],
  ])('%s is rated sensitive', (_, path, before, after, why) => {
    expect(rated(path, before, after)).toContain(`${why}: ${path}`);
  });

  test.each([
    ['clearing an in-memory cache', 'src/cache.ts', 'export const cache = new Map();\n', 'export const cache = new Map();\ncache.delete(1);\n'],
    ['a comment about a migration', 'src/note.ts', 'export const a = 1;\n', '// the old migration and its dry-run are gone\nexport const a = 1;\n'],
    ['a script comment about a migration', 'src/note.sh', 'a=1\n', '# schema_version moved, dry-run is gone\n#\na=1\n'],
    ['a condition on a deleted flag', 'src/list.ts', 'export const a = 1;\n', 'export const a = 1;\nif (deleted) {\n}\nfor (const deleted of rows) {\n}\n'],
    ['an edit below an unrelated re-export', 'src/index.ts', "export { purge } from './x';\n  // 1\n  // 2\n  // 3\n  a;\n", "export { purge } from './x';\n  // 1\n  // 2\n  // 3\n  b;\n"],
    ['importing a notice about migrations', 'src/main.ts', 'export const a = 1;\n', "import { notice } from './migrations-notice';\nexport const a = notice;\n"],
  ])('%s is not', (_, path, before, after) => {
    expect(rated(path, before, after)).toEqual([]);
  });

  test('a reviewer can raise it on any change, no later answer lowers it, and a second family must then read it', () => {
    const f = setup();
    expect(f.view().risk).toEqual([]);
    f.review({ lasting_harm: { possible: true, why: 'an older copy still deletes, src/app.ts:1' } });
    expect(f.needs()).toEqual([expect.stringContaining('two model families (have: openai)')]);
    f.review();
    expect(risks(f.view(), f.state())).toEqual(['harm that may last: an older copy still deletes, src/app.ts:1']);
    expect(f.needs()).toEqual([expect.stringContaining('two model families (have: openai)')]);
    expect(modeFor(f.repo.work, f.view(), f.state(), 'google')).toBe('full');
    f.review({}, 'reader-3', 'google');
    expect(f.needs()).toEqual([]);
  });

  test('a later correction sends the other family back only when its reviewer raises it again', () => {
    for (const possible of [false, true]) {
      const f = setup();
      f.review({ lasting_harm: { possible: true, why: 'rows are gone' } });
      f.review({}, 'reader-3', 'google');
      f.commit('src/app.ts', 'export const size = 1;\n');
      f.review({ mode: 'recheck', lasting_harm: { possible, why: 'read the callers' } });
      expect(f.needs()).toEqual(possible ? [expect.stringContaining('(have: openai)')] : []);
    }
  });

  test('which family answered first does not decide who must look again', () => {
    for (const order of [['openai', 'google'], ['google', 'openai']]) {
      const f = setup();
      for (const family of order) f.review({ lasting_harm: { possible: family === 'openai', why: 'rows' } }, `reader-${family}`, family);
      f.commit('src/app.ts', 'export const size = 1;\n');
      f.review({ mode: 'recheck' }, 'reader-openai', 'openai');
      expect(f.needs()).toEqual([]);
    }
  });

  test.each([
    ['no answer', undefined],
    ['an answer without a reason', { possible: false, why: '' }],
    ['an answer that is not yes or no', { possible: 'no', why: 'fine' }],
  ])('%s counts as sensitive', (_, lasting_harm) => {
    const f = setup();
    f.review({ lasting_harm });
    expect(f.needs()).toEqual([expect.stringContaining('two model families')]);
  });

  test('a record written before this question was asked still loads, and an answer edited in the record is ignored', () => {
    const f = setup();
    f.review({ lasting_harm: undefined });
    const saved = JSON.parse(fs.readFileSync(f.store.file, 'utf8'));
    delete saved.reviews[0].lasting;
    fs.writeFileSync(f.store.file, JSON.stringify(saved));
    expect(f.needs()).toEqual([expect.stringContaining('two model families')]);
    saved.reviews[0].lasting = null;
    fs.writeFileSync(f.store.file, JSON.stringify(saved));
    expect(f.needs()).toEqual([expect.stringContaining('two model families')]);
  });

  test('a saved reply with text after its answer still loads, keeps its blocker and needs a second family; a new one is refused', () => {
    const f = setup();
    f.review({ blockers: [bug], lasting_harm: undefined });
    const resave = (tail: string) => {
      const saved = JSON.parse(fs.readFileSync(f.store.file, 'utf8')), file = path.join(f.store.replies, saved.reviews[0].reply);
      fs.appendFileSync(file, tail);
      saved.reviews[0].reply_sha256 = sha256(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(f.store.file, JSON.stringify(saved));
    };
    resave('Elapsed: 00:37\nSee `src/app.ts`\n');
    expect(f.needs().join('\n')).toMatch(/1 open blocker[^]*two model families/);
    f.commit('src/app.ts', 'export const size = 1;\n');
    expect(f.recheck()).toMatchObject({ ok: true });
    expect(f.needs()).toEqual([expect.stringContaining('two model families (have: openai)')]);
    expect(record(f.repo.work, f.store, f.view(), { reviewer: 'reader-3', family: 'google', raw: `${f.reply()}Elapsed: 00:37\n` })).toMatchObject({ ok: false });
    resave('```json\n{"commit":"a"');
    expect(() => f.state()).toThrow('is not complete');
  });

  test.each([
    ['a command in its own block', '\nRan\n```sh\nls\n```\n', true],
    ['a correction cut off in a plain block', 'Correction:\n```\n{"blockers":[', false],
    ['a correction cut off in an indented block', 'Correction:\n  ```json\n  {"blockers":[', false],
    ['a correction cut off after its first brace', 'Correction:\n{', false],
    ['a second, complete answer in an indented block', '  ```json\n  {"commit":"a"}\n  ```\n', false],
  ])('a saved reply followed by %s loads only when nothing after it is another answer', (_, tail, loads) => {
    const raw = setup().reply() + tail;
    expect(parseReply(raw, true).ok).toBe(loads);
    expect(parseReply(raw).ok).toBe(false);
  });

  test('every reviewer is asked about older running copies and about going back', () => {
    const f = setup();
    for (const mode of ['full', 'recheck'] as const) expect(reviewerPrompt(f.view(), mode, f.state())).toMatch(/older copy of the program[^]*rolled back[^]*"lasting_harm"/);
  });
});

describe('the record', () => {
  test.each([
    ['deleted', (file: string) => fs.unlinkSync(file), 'is missing'],
    ['edited', (file: string) => fs.appendFileSync(file, ' '), 'no longer matches its hash'],
  ])('a saved reply that was %s stops everything', (_, act, message) => {
    const f = setup();
    f.review({ blockers: [bug] });
    act(path.join(f.store.replies, fs.readdirSync(f.store.replies)[0]!));
    expect(() => f.state()).toThrow(message);
  });

  test('a count or a clean claim written into the record is refused, and so is a deleted record', () => {
    const f = setup();
    f.review({ blockers: [bug] });
    const saved = fs.readFileSync(f.store.file, 'utf8');
    fs.writeFileSync(f.store.file, JSON.stringify({ ...JSON.parse(saved), open_blockers: [] }));
    expect(() => f.state()).toThrow('do not match the saved replies');
    fs.unlinkSync(f.store.file);
    expect(() => f.state()).toThrow('the review record is gone');
  });

  test('a reply whose record write was lost can be recorded again', () => {
    const f = setup();
    const raw = f.reply();
    f.review();
    fs.unlinkSync(f.store.file);
    expect(record(f.repo.work, f.store, f.view(), { reviewer: 'reader-1', family: 'openai', raw })).toMatchObject({ ok: true });
    expect(f.needs()).toEqual([]);
  });

  test('the public line never describes a finding', () => {
    const f = setup();
    f.review({ blockers: [{ ...bug, security: true }] });
    const line = publicLine(f.view(), f.state(), status(f.repo.work, f.view(), f.state()));
    expect(line).toContain('1 open (details are kept private)');
    expect(line).not.toMatch(/app\.ts|size/);
  });
});

describe('shipping', () => {
  test.each([
    ['a failing check', { bucket: 'fail' }, 'required checks: FAIL'],
    ['a pending check', { bucket: 'pending' }, 'required checks: PENDING'],
    ['unmet branch rules', { pr: { mergeStateStatus: 'BLOCKED' } }, 'branch rules are not satisfied'],
    ['another commit on the pull request', { head: '1'.repeat(40) }, 'not this branch at this commit'],
    ['a draft', { pr: { isDraft: true } }, 'not open and ready'],
  ])('%s stops it', async (_, over, reason) => {
    const f = setup();
    f.review();
    const v = f.view();
    const problems = await shipProblems(f.repo.work, f.store, v, { repo: 'o/r', number: '1' }, github(v.commit, over), f.env);
    expect(problems.join('\n')).toContain(reason);
  });

  test.each(['ship_hold', 'read_only_review'])('a rejected %s holds the branch until a person approves', scope => {
    const f = setup();
    f.review();
    approve(f, scope, 'rejected', 'Pat Owner');
    expect(holds(f.repo.work, 'work', f.view().commit, f.env)).toHaveLength(1);
    approve(f, scope, 'approved', 'gstack /ship');
    expect(holds(f.repo.work, 'work', f.view().commit, f.env)).toHaveLength(1);
    approve(f, scope, 'approved', 'Pat Owner');
    expect(holds(f.repo.work, 'work', f.view().commit, f.env)).toEqual([]);
  });

  test.each([
    ['written by a lab session', { tool_channel: 'lab', lab_name: 'trial' }],
    ['with words an agent supplied', { words_by: 'agent:reviewer' }],
    ['without any words', { words: ' ' }],
  ])('an approval %s does not lift a refused review, whoever reads it', (_, extra) => {
    const f = setup();
    approve(f, 'read_only_review', 'rejected', 'Pat Owner');
    const loc = locate({ cwd: f.repo.work, env: f.env, branch: 'work' }) as StoreLocation;
    const row = buildRow({ ask: 'may this be reviewed', words: 'yes', by: 'Pat Owner', scope: 'read_only_review', outcome: 'approved' }, 'work', new Date(clock + 500), undefined, f.env) as ApprovalRow;
    fs.appendFileSync(loc.file, JSON.stringify({ ...row, ...extra }) + '\n');
    for (const env of [f.env, { ...f.env, GSTACK_LAB_ACTIVE: 'trial' }]) expect(holds(f.repo.work, 'work', f.view().commit, env)).toHaveLength(1);
    approve(f, 'read_only_review', 'approved', 'Pat Owner');
    expect(holds(f.repo.work, 'work', f.view().commit, f.env)).toEqual([]);
  });

  test.each([['a normal', {}], ['a lab', { GSTACK_LAB_ACTIVE: 'trial' }]])('a lab approval does not lift a shipping hold the owner set in %s session, whoever reads it', (_, from) => {
    const f = setup(), lab = { GSTACK_LAB_ACTIVE: 'trial' };
    approve(f, 'ship_hold', 'rejected', 'Pat Owner', { env: from });
    approve(f, 'ship_hold', 'approved', 'Pat Owner', { env: lab });
    for (const env of [f.env, { ...f.env, ...lab }]) expect(holds(f.repo.work, 'work', f.view().commit, env)).toHaveLength(1);
    approve(f, 'ship_hold', 'approved', 'Ann Owner');
    for (const env of [f.env, { ...f.env, ...lab }]) expect(holds(f.repo.work, 'work', f.view().commit, env)).toEqual([]);
  });

  test.each([['a normal', {}], ['a lab', { GSTACK_LAB_ACTIVE: 'trial' }]])('approving a review of this commit does not lift a shipping hold the owner set in %s session', (_, from) => {
    const f = setup(), head = f.view().commit;
    approve(f, 'ship_hold', 'rejected', 'Pat Owner', { env: from });
    approve(f, `read_only_review ${head}`, 'approved', 'Pat Owner');
    for (const env of [f.env, { ...f.env, GSTACK_LAB_ACTIVE: 'trial' }]) expect(holds(f.repo.work, 'work', head, env)).toHaveLength(1);
  });

  test('a refused review is lifted only by a later approval of this commit or of the same scope', () => {
    const f = setup(), head = f.view().commit, other = '2'.repeat(40), held = () => holds(f.repo.work, 'work', head, f.env).length;
    approve(f, 'read_only_review', 'rejected', 'Pat Owner');
    approve(f, `read_only_review ${other}`, 'approved', 'Pat Owner');
    approve(f, `read_only_review ${other} supersedes ${head}`, 'approved', 'Pat Owner');
    approve(f, `ship_hold ${head}`, 'approved', 'Pat Owner');
    expect(held()).toBe(1);
    approve(f, `read_only_review ${head}`, 'approved', 'Pat Owner');
    expect(held()).toBe(0);
    approve(f, `read_only_review ${head}`, 'rejected', 'Sam Owner');
    approve(f, `read_only_review ${head}`, 'approved', 'Ann Owner', { at: clock });
    expect(held()).toBe(1);
  });

  test('a blocker saved while GitHub is being read still stops it', async () => {
    const f = setup();
    f.review();
    const v = f.view(), gh = github(v.commit);
    let saved = false;
    const slow: GhRunner = args => { if (!saved) { saved = true; f.review({ blockers: [bug] }, 'reader-2', 'google'); } return gh(args); };
    expect((await shipProblems(f.repo.work, f.store, v, { repo: 'o/r', number: '1' }, slow, f.env)).join('\n')).toContain('1 open blocker');
  });

  test('the spend cap stops new reviews once reached, when unreadable, and when a cost is unknown', () => {
    const f = setup();
    f.review();
    const cap = (usd: string, s = f.state()) => spendStop(s, { ...f.env, GSTACK_OBJECTIVE_MAX_COST_USD: usd });
    expect(spendStop(f.state(), f.env)).toBeNull();
    expect(cap('lots')).toContain('not a number');
    expect(cap('5')).toContain('no recorded cost');
    expect(cap('5', { ...f.state(), unpriced: 0, spent_usd: 5 })).toContain('reached');
    expect(cap('0.8', { ...f.state(), unpriced: 0, spent_usd: 0.1 + 0.7 })).toContain('reached');
    expect(cap('5', { ...f.state(), unpriced: 0, spent_usd: 4 })).toBeNull();
  });
});

test('runs saved without a cost can be priced later, once, all together', () => {
  const f = setup();
  const env = { ...f.env, GSTACK_OBJECTIVE_MAX_COST_USD: '5' };
  f.review();
  expect(spendStop(f.state(), env)).toContain('settle --through 1 --cost');
  record(f.repo.work, f.store, f.view(), { reviewer: 'reader-1', family: 'openai', raw: '' });
  expect(settle(f.store, 'work', 1.5, 1)).toMatchObject({ ok: false, reason: expect.stringContaining('2 reviewer run(s) are saved now, not 1, and 2 have no cost') });
  expect(settle(f.store, 'work', 1.5, 2)).toMatchObject({ ok: true, state: { spent_usd: 1.5, unpriced: 0 } });
  expect(spendStop(f.state(), env)).toBeNull();
  expect(f.state().reviews).toHaveLength(1);
  expect(settle(f.store, 'work', 1, 2)).toMatchObject({ ok: false });
  f.review();
  expect(settle(f.store, 'work', 4, 1)).toMatchObject({ ok: false });
  expect(settle(f.store, 'work', 4, 3)).toMatchObject({ ok: true });
  expect(spendStop(f.state(), env)).toContain('reached');
});

test('an old total never prices a run that arrived after another caller paid the first one', () => {
  const f = setup();
  const env = { ...f.env, GSTACK_OBJECTIVE_MAX_COST_USD: '5' };
  const run = () => record(f.repo.work, f.store, f.view(), { reviewer: 'reader-1', family: 'openai', raw: '' });
  run();
  const seen = f.state().runs!;
  expect(settle(f.store, 'work', 1, seen)).toMatchObject({ ok: true });
  run();
  expect(settle(f.store, 'work', 1, seen)).toMatchObject({ ok: false });
  expect(spendStop(f.state(), env)).toContain('1 of 2 reviewer run(s)');
  const saved = JSON.parse(fs.readFileSync(f.store.file, 'utf8'));
  expect(saved.version).toBe(2);
  delete saved.runs;
  fs.writeFileSync(f.store.file, JSON.stringify({ ...saved, version: 1 }));
  expect(f.state()).toMatchObject({ version: 2, runs: 1 });
});

test('a review recorded in a lab session can block, but never counts, closes or dismisses anything', () => {
  const f = setup();
  const lab = (over: object) => record(f.repo.work, f.store, f.view(), { reviewer: 'reader-2', family: 'google', raw: f.reply(over) }, { ...f.env, GSTACK_LAB_ACTIVE: 'trial' });
  f.review({ lasting_harm: { possible: true, why: 'an older copy still deletes' } });
  expect(lab({})).toMatchObject({ ok: true, notes: [expect.stringContaining('does not count as a review')] });
  expect(f.needs()).toEqual([expect.stringContaining('two model families (have: openai)')]);
  f.review({ blockers: [bug, { ...bug, proof: null }] });
  f.commit('src/app.ts', 'export const size = 1;\n');
  lab({ recheck: ['B3.1', 'C3.2', 'C3.1'].map(id => ({ id, verdict: 'fixed', proof: 'ran it' })) });
  expect(f.state()).toMatchObject({ open_blockers: [{ id: 'B3.1' }], unproven: [{ id: 'C3.1' }] });
  lab({ blockers: [{ ...bug, claim: 'C3.1' }] });
  expect(f.state()).toMatchObject({ open_blockers: [{ id: 'B3.1' }, { id: 'B5.1' }], unproven: [{ id: 'C3.1' }] });
  expect(f.needs().join('\n')).toContain('a recheck review of commit');
});

test('a record from version 1 keeps its blockers, but no review in it counts and an older copy cannot read what replaces it', () => {
  const f = setup();
  f.review({ blockers: [bug] });
  f.commit('src/app.ts', 'export const size = 1;\n');
  f.recheck();
  f.review({}, 'reader-2', 'google');
  expect(f.needs()).toEqual([]);
  fs.writeFileSync(f.store.file, JSON.stringify({ ...JSON.parse(fs.readFileSync(f.store.file, 'utf8')), version: 1 }));
  expect(f.state()).toMatchObject({ version: 2, reviewer: [], open_blockers: [{ id: 'B1.1' }], resolutions: [] });
  expect(f.needs().join('\n')).toMatch(/1 open blocker[^]*a full review/);
  f.review({ recheck: [{ id: 'B1.1', verdict: 'fixed', proof: 'ran it' }] });
  expect(f.needs()).toEqual([]);
  expect(JSON.parse(fs.readFileSync(f.store.file, 'utf8')).version).toBe(2);
  expect(publicLine(f.view(), f.state(), status(f.repo.work, f.view(), f.state()))).toContain('passed. 1 review(s)');
});

test('a cost that is not a dollar amount is refused and changes nothing', () => {
  const f = setup();
  record(f.repo.work, f.store, f.view(), { reviewer: 'reader-1', family: 'openai', raw: '', cost: 5 });
  record(f.repo.work, f.store, f.view(), { reviewer: 'reader-1', family: 'openai', raw: '' });
  const saved = fs.readFileSync(f.store.file, 'utf8');
  for (const usd of [Infinity, NaN, -1]) {
    expect(() => settle(f.store, 'work', usd, 2)).toThrow('dollar amount');
    expect(() => record(f.repo.work, f.store, f.view(), { reviewer: 'reader-1', family: 'openai', raw: '', cost: usd })).toThrow('dollar amount');
  }
  expect(fs.readFileSync(f.store.file, 'utf8')).toBe(saved);
  fs.writeFileSync(f.store.file, saved.replace('"spent_usd": 5', '"spent_usd": null'));
  expect(() => f.state()).toThrow('not readable');
});

test('the command line: plan, record, status', () => {
  const f = setup();
  const run = (...args: string[]) => runBin(f.repo, 'gstack-simple-review', [...args, '--base', 'main']);
  expect(run('status')).toMatchObject({ status: 1, out: expect.stringContaining('NEEDS: a full review') });
  expect(run('plan')).toMatchObject({ status: 2 });
  expect(run('plan', '--family', 'openai')).toMatchObject({ status: 0, out: expect.stringContaining(`Commit: ${f.view().commit}`) });
  const file = path.join(f.repo.root, 'reply.txt');
  expect(run('record', '--reviewer', 'reader-1', '--family', 'openai', '--reply', file)).toMatchObject({ status: 1, out: expect.stringContaining('the reply is empty') });
  fs.writeFileSync(file, f.reply({ notes: ['consider a longer name'] }));
  expect(run('record', '--reviewer', 'reader-1', '--family', 'openai', '--reply', file, '--cost', '0.4')).toMatchObject({ status: 0, out: expect.stringContaining('REVIEW: ready') });
  expect(run('status', '--public').out).toContain('passed. 1 review(s)');
  expect(run('settle', '--through', '2', '--cost', '1.25')).toMatchObject({ status: 0, out: expect.stringContaining('COST: $1.25 added for every reviewer run saved without a cost; $1.65') });
  expect(run('settle', '--through', '2', '--cost', '1')).toMatchObject({ status: 1 });
  expect(run('settle', '--through', '2', '--cost', 'lots')).toMatchObject({ status: 2 });
  expect(run('ship', '--public')).toMatchObject({ status: 2, err: expect.stringContaining('--repo is required') });
  expect(run('bogus')).toMatchObject({ status: 2 });
  fs.writeFileSync(file, f.reply({ lasting_harm: { possible: true, why: 'rows are gone' } }));
  expect(run('record', '--reviewer', 'reader-1', '--family', 'openai', '--reply', file, '--cost', '0').out).toContain('SENSITIVE: harm that may last: rows are gone');
  expect(run('status', '--public').out).not.toContain('rows are gone');
}, 60_000);
