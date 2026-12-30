/**
 * bin/gstack-land-check (docs/ship-policy.md#land-check): the three questions asked before a merge, over a real
 * repository (bare origin, lane clone) and a gh shim that keeps the pull request, its comments and its checks. Every
 * case runs the command itself. The two that guard stored data run from a full checkout and from one that holds only
 * the newest commit.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseReply } from '../lib/pr-findings';
import { undoStatement } from '../lib/land-check';
import { branchKey } from '../lib/approval-record';
import { resolveSlug } from '../lib/rejected-approvals';
import { resolveStateRoot } from '../lib/state-root';
import { BASE_POLICY, cleanup, makeFixtureRepo, type FixtureRepo } from './helpers/restamp-fixture';
import { runScriptSync } from '../lib/script-invocation';

const POLICY = { ...BASE_POLICY, min_gstack_version: '1.91.336.0', release_tool: null, release_outputs: [], changelog_fragments: { dir: 'changelog.d', required_checks: ['free-tests'] } };
const BIN = path.join(import.meta.dir, '..', 'bin', 'gstack-land-check');
const DELETE = "export const purge = (db) => db.run('DELETE FROM messages WHERE old = 1');\n";
const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

const SHIM = `#!${process.execPath}
const fs=require('fs');const {execFileSync}=require('child_process');
const D=process.env.CHECK_SHIM_DATA,O=process.env.CHECK_SHIM_ORIGIN,d=JSON.parse(fs.readFileSync(D,'utf8')),a=process.argv.slice(2);
const g=(...x)=>execFileSync('git',['--git-dir',O,...x],{encoding:'utf8',timeout:30000}).trim();
const out=v=>{console.log(typeof v==='string'?v:JSON.stringify(v));process.exit(0)};
const no=m=>{console.error(m);process.exit(1)};
if(d.offline)no('error connecting to api.github.com');
if(a[0]==='repo'&&a[1]==='view')out((d.visibilityOf??{})[a[2]]??d.visibility);
if(a[1]==='repos/{owner}/{repo}/contents/.gstack/land-check.json?ref=main'){if(d.trust===undefined)no('HTTP 404: Not Found');out({content:Buffer.from(d.trust).toString('base64')})}
if(a[0]==='pr'&&a[1]==='view')out({state:'OPEN',headRefName:d.branch,headRefOid:g('rev-parse','refs/heads/'+d.branch),baseRefName:d.base??'main',isCrossRepository:!!d.fork,url:'https://github.com/o/r/pull/1',body:d.body,author:{login:'writer'},latestReviews:d.reviews});
if(a[0]!=='api')no('gh shim: unsupported '+a.join(' '));
if(a[1]==='graphql'){
  if(d.commentsFail)no('HTTP 502');
  if(d.late>0){d.late--;fs.writeFileSync(D,JSON.stringify(d));d.comments.pop()}
  const at=+(a.find(x=>x.startsWith('after='))?.slice(6)??0),rows=d.comments.slice(at,at+100);
  out({data:{repository:{pullRequest:{comments:{totalCount:d.comments.length+(d.uncounted??0),pageInfo:{hasNextPage:at+100<d.comments.length,endCursor:d.cursor??String(at+100)},nodes:rows.map((c,i)=>i===d.empty?null:({fullDatabaseId:String(c.id),body:c.body,author:c.user.login===''?null:{__typename:/\\[bot\\]$/.test(c.user.login)?'Bot':'User',login:c.user.login.replace('[bot]','')}}))}}}}})}
const p=a.find(x=>x.startsWith('repos/'));let m;
if(/\\/issues\\/1\\/comments/.test(p)){
  if(a.includes('POST')){d.comments.push({id:d.comments.length+1,body:JSON.parse(fs.readFileSync(a[a.indexOf('--input')+1],'utf8')).body,user:{login:d.login}});fs.writeFileSync(D,JSON.stringify(d));out(d.comments.at(-1))}
  out(d.comments.slice(0,-1))}
if((m=/collaborators\\/([^/]+)\\/permission/.exec(p)))out({permission:d.canPush.includes(m[1])?'write':'read'});
if((m=/compare\\/([^.]+)\\.\\.\\.([0-9a-f]+)/.exec(p)))out({merge_base_commit:{sha:g('merge-base',m[1],m[2])}});
if(/actions\\/runs/.test(p))out({total_count:0,workflow_runs:[]});
if((m=/commits\\/([0-9a-f]+)\\/(check-runs|status)/.exec(p))){
  if(m[2]==='status')out({total_count:0,statuses:[]});
  const c=d.checks[m[1]]??d.check;const runs=c?[{id:1,name:'free-tests',status:c==='pending'?'in_progress':'completed',conclusion:c==='pending'?null:c}]:[];out({total_count:runs.length,check_runs:runs})}
if((m=/git\\/ref\\/heads\\/(.+)$/.exec(p)))out({object:{sha:g('rev-parse','refs/heads/'+m[1])}});
if(/issues\\/1\\/events/.test(p))out(d.moved?'base_ref_changed':'');
if((m=/commits\\/([0-9a-f]+)$/.exec(p)))out({sha:g('rev-parse',m[1])});
no('gh shim: unsupported '+a.join(' '));
`;

interface Fx {
  repo: FixtureRepo;
  /** Change the pull request, its comments or its checks. */
  set(patch: Record<string, unknown>): void;
  read(): any;
  /** Commit these files to the pull request's branch and push; null deletes one. */
  push(files: Record<string, string | null>, base?: boolean): string;
  run(args: string[], o?: { cwd?: string; state?: string; capy?: boolean }): { status: number | null; out: string; err: string };
  check(sha: string, o?: { cwd?: string; state?: string }): { yes: boolean; out: string };
  /** A reader's reply, recorded on the pull request; answers the IDs of its findings. */
  reply(sha: string, text: string, by?: string, extra?: string[]): string[];
  /** A checkout that holds only the newest commit of the branch. */
  shallow(): string;
}

function setup(o: { body?: string; visibility?: string; files?: Record<string, string>; base?: Record<string, string> } = {}): Fx & { head: string } {
  const repo = makeFixtureRepo({ policy: POLICY, prefix: 'gstack-land-check-fx-' });
  repos.push(repo);
  const dir = path.join(repo.root, 'gh-shim'), data = path.join(dir, 'data.json');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'gh'), SHIM, { mode: 0o755 });
  fs.writeFileSync(data, JSON.stringify({ branch: 'work', body: o.body ?? '', comments: [], checks: {}, check: 'success', reviews: [], login: 'writer', canPush: ['writer', 'other'], visibility: o.visibility ?? 'PRIVATE' }));
  const read = () => JSON.parse(fs.readFileSync(data, 'utf8'));
  const run: Fx['run'] = (args, x = {}) => {
    const r = runScriptSync(BIN, args, { cwd: x.cwd ?? repo.work, encoding: 'utf8', timeout: 120_000, env: { ...process.env, GSTACK_CAPY: '', ...repo.env, ...(x.capy ? { GSTACK_CAPY: '1' } : {}), ...(x.state ? { GSTACK_STATE_ROOT: x.state, GSTACK_HOME: x.state, GSTACK_STATE_DIR: x.state } : {}), PATH: `${dir}:${process.env.PATH ?? ''}`, CHECK_SHIM_DATA: data, CHECK_SHIM_ORIGIN: repo.origin } });
    return { status: r.status, out: String(r.stdout ?? ''), err: String(r.stderr ?? '') };
  };
  const push: Fx['push'] = (files, base = false) => {
    if (base) repo.git('checkout', '-q', '--detach', 'origin/main');
    for (const [f, text] of Object.entries(files)) {
      const at = path.join(repo.work, f);
      if (text === null) fs.rmSync(at); else { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, text); }
    }
    repo.git('add', '-A');
    repo.git('commit', '-q', '-m', Object.keys(files).join(' '));
    repo.git('push', '-q', '-f', 'origin', `HEAD:refs/heads/${base ? 'main' : read().branch}`);
    repo.git('fetch', '-q', 'origin');
    const sha = repo.git('rev-parse', 'HEAD');
    if (base) repo.git('checkout', '-q', 'work');
    return sha;
  };
  const fx: Fx = {
    repo, read, run, push,
    set: patch => fs.writeFileSync(data, JSON.stringify({ ...read(), ...patch })),
    check: (sha, x) => {
      const r = run(['--pr', '1', '--sha', sha], x), first = r.out.split('\n')[0]!;
      expect(first).toMatch(new RegExp(`^LAND_CHECK: (?:yes|no) pr=1 commit=${sha}$`));
      expect(r.status).toBe(first.startsWith('LAND_CHECK: yes') ? 0 : 1);
      if (r.status !== 0) expect(r.out).toContain('\nreason: ');
      return { yes: r.status === 0, out: r.out };
    },
    reply: (sha, text, by = 'openai/gpt-6.3-astra', extra = []) => {
      const file = path.join(repo.root, 'reply.md');
      fs.writeFileSync(file, text);
      const r = run(['record', '--pr', '1', '--sha', sha, '--by', by, '--from', file, ...extra]);
      if (r.status === 2 || !r.out.includes('LOOK: ')) throw new Error(`record: ${r.out}${r.err}`);
      return [...r.out.matchAll(/^FOUND: (F-[0-9a-f]{10})/gm)].map(m => m[1]!);
    },
    shallow: () => {
      const to = fs.mkdtempSync(path.join(repo.root, 'shallow-'));
      const r = spawnSync('git', ['clone', '-q', '--depth', '1', '--branch', read().branch, `file://${repo.origin}`, to], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...repo.env } });
      if (r.status !== 0) throw new Error(r.stderr);
      expect(spawnSync('git', ['-C', to, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8', timeout: 30_000 }).stdout.trim()).toBe('1');
      return to;
    },
  };
  if (o.base) push(o.base, false), repo.git('push', '-q', 'origin', 'HEAD:refs/heads/main'), repo.git('fetch', '-q', 'origin');
  repo.git('checkout', '-q', '-B', 'work');
  return Object.assign(fx, { head: push(o.files ?? { 'src/a.ts': 'one\ntwo\nthree\nfour\nfive\nsix\n' }) });
}

const CLEAN = 'I read it all.\n\nEND | serious: 0\n';
const HARM = 'Can\'t be undone: removes old messages for good\n';
const serious = (kind: 'permanent' | 'undoable', at = 'src/a.ts:3', text = 'loses rows') => `SERIOUS | ${kind} | ${at} | ${text}\n\nEND | serious: 1\n`;
const close = (fx: Fx, id: string, ...rest: string[]) => fx.run(['close', '--pr', '1', '--id', id, '--by', 'writer', ...rest]);
const FIXED = 'one\ntwo\nthree, fixed\nfour\nfive\nsix\n';

describe('did the tests pass on this commit', () => {
  test('green is a yes; red, pending, none and unreadable are a no', () => {
    const fx = setup();
    expect(fx.check(fx.head).yes).toBe(true);
    for (const check of ['failure', 'pending', null]) { fx.set({ check }); expect(fx.check(fx.head).yes).toBe(false); }
    fx.set({ check: 'success', offline: true });
    expect(fx.check(fx.head).out).toContain('couldn\'t check');
  });

  test('checks that were all skipped are no pass, and a base whose rules can\'t be read is a no', () => {
    const fx = setup({ base: { '.gstack/ship-policy.json': JSON.stringify({ ...POLICY, changelog_fragments: null }) } });
    expect(fx.check(fx.head).yes).toBe(true);
    fx.set({ check: 'skipped' });
    expect(fx.check(fx.head).out).toContain('every one was skipped');
    fx.set({ check: 'success' });
    fx.push({ '.gstack/ship-policy.json': '{' }, true);
    expect(fx.check(fx.head).out).toContain('couldn\'t check: cannot read which checks main requires');
  });

  test('a checkout of one branch still learns which checks the base requires', () => {
    const fx = setup({ base: { '.gstack/ship-policy.json': JSON.stringify({ ...POLICY, changelog_fragments: { dir: 'changelog.d', required_checks: ['another-check'] } }) } });
    expect(fx.check(fx.head, { cwd: fx.shallow() }).out).toContain('required check(s) another-check did not pass');
  });

  test('a caller that asks CI itself still gets the other two answers', () => {
    const fx = setup();
    fx.set({ check: 'failure' });
    const ask = () => fx.run(['--pr', '1', '--sha', fx.head, '--tests-checked']);
    expect(ask().status).toBe(0);
    fx.reply(fx.head, serious('undoable'));
    expect(ask().status).toBe(1);
  });

  test('a yes speaks for one commit: a push makes the old one a no', () => {
    const fx = setup();
    const next = fx.push({ 'src/a.ts': FIXED });
    expect(fx.check(fx.head).yes).toBe(false);
    fx.set({ checks: { [next]: 'pending' } });
    expect(fx.check(next).yes).toBe(false);
  });
});

describe('a change that can\'t be undone got its second look', () => {
  for (const kind of ['full', 'newest-commit-only'] as const) {
    test(`deleting stored data with no named look is a no, and a look that names who and the commit is a yes (${kind} checkout)`, () => {
      const fx = setup({ files: { 'src/purge.ts': DELETE } });
      const cwd = kind === 'full' ? fx.repo.work : fx.shallow();
      expect(fx.check(fx.head, { cwd }).out).toContain('second look: no');
      for (const line of ['Second look:', 'Second look: <who> at <commit>', `Second look: outside voice at ${fx.head}`, `Second look: red team at ${fx.head}`, `Second look: focused review at ${fx.head}`, 'Reviewed by two models', 'Second look: openai/gpt-6.3-astra', 'NOT REVIEWED: can be undone', 'can be undone by <how>', 'Can be undone:', `Can't be undone: <harm>`].slice(0, kind === 'full' ? undefined : 3)) {
        fx.set({ body: `${line}\n` });
        expect({ line, yes: fx.check(fx.head, { cwd }).yes }).toEqual({ line, yes: false });
      }
      fx.set({ body: `Second look: openai/gpt-6.3-astra at ${fx.head.slice(0, 12)}\n` });
      const r = fx.check(fx.head, { cwd });
      expect(r.yes).toBe(true);
      expect(r.out).toContain(`openai/gpt-6.3-astra read ${fx.head.slice(0, 12)}`);
    });
  }

  test('a look at an earlier commit counts until the code changes; tests, documents and the base moving don\'t', () => {
    const fx = setup({ body: HARM, base: { 'src/b.ts': 'b\n' }, files: { 'src/purge.ts': DELETE } });
    fx.reply(fx.head, CLEAN);
    expect(fx.check(fx.head).yes).toBe(true);
    let sha = fx.push({ 'test/purge.test.ts': 'x\n', 'docs/purge.md': 'x\n' });
    expect(fx.check(sha).yes).toBe(true);
    fx.push({ 'src/b.ts': 'b2\n' }, true);
    fx.repo.git('merge', '-q', '--no-edit', 'origin/main');
    sha = fx.push({ 'docs/more.md': 'x\n' });
    expect(fx.check(sha).yes).toBe(true);
    sha = fx.push({ 'src/purge.ts': DELETE.replace('old = 1', '1') });
    const r = fx.check(sha);
    expect(r.yes).toBe(false);
    expect(r.out).toContain('this isn\'t the change they read (src/purge.ts)');
  });

  test('a look at a pull request on top of another one doesn\'t cover the other one\'s code once both go to main', () => {
    const fx = setup({ body: HARM, files: { 'src/purge.ts': DELETE } });
    fx.repo.git('push', '-q', 'origin', 'HEAD:refs/heads/parent');
    const child = fx.push({ 'src/child.ts': 'x\n' });
    fx.set({ base: 'parent' });
    fx.reply(child, CLEAN);
    expect(fx.check(child).yes).toBe(true);
    fx.set({ base: 'main' });
    const r = fx.check(child);
    expect(r.yes).toBe(false);
    expect(r.out).toContain('this isn\'t the change they read (src/purge.ts)');
    fx.repo.git('push', '-q', '-f', 'origin', `${fx.head}:refs/heads/main`);
    expect(fx.check(child).yes).toBe(true);
  });

  test('after a fix, a look at just the change since the first one is enough, and only on top of a look at the rest', () => {
    const fx = setup({ body: HARM, files: { 'src/purge.ts': DELETE } });
    const next = fx.push({ 'src/purge.ts': DELETE.replace('old = 1', 'old = 2') });
    fx.reply(next, CLEAN, 'google/gemini-4-neon', ['--since', fx.head]);
    expect(fx.check(next).yes).toBe(false);
    fx.reply(fx.head, CLEAN);
    expect(fx.check(next).yes).toBe(true);
  });

  test('ten rounds with two readers are answered like one, and a round nobody finished before them still is a no', () => {
    const fx = setup({ body: HARM, files: { 'src/purge.ts': DELETE } });
    let at = fx.head;
    for (let round = 1; round <= 10; round++) {
      const next = fx.push({ 'src/purge.ts': DELETE.replace('old = 1', `old = ${round + 1}`) });
      for (const by of ['openai/gpt-6.3-astra', 'google/gemini-4-neon']) fx.reply(next, CLEAN, by, ['--since', at]);
      at = next;
    }
    expect(fx.check(at).yes).toBe(false);
    fx.reply(fx.head, CLEAN);
    expect(fx.check(at).yes).toBe(true);
  }, 240_000);

  test('merging the base over a line this change wrote needs a new look', () => {
    const line = (s: string) => `one\ntwo\nthree\nexport const may = ${s};\nfive\nsix\nseven\n`;
    const fx = setup({ body: HARM, base: { 'src/may.ts': line('subscribed') }, files: { 'src/may.ts': line('subscribed || trial') } });
    fx.reply(fx.head, CLEAN);
    fx.push({ 'src/other.ts': 'x\n' }, true);
    fx.repo.git('merge', '-q', '--no-commit', '--no-ff', 'origin/main');
    expect(fx.check(fx.push({ 'src/may.ts': line('subscribed || trial && consent') })).yes).toBe(false);
  });

  test('a reply that was cut off, or says it in sentences, is no look', () => {
    const fx = setup({ body: HARM, files: { 'src/purge.ts': DELETE } });
    for (const text of ['Nothing serious so far', 'This loses every message.\n', 'END | serious: 1\n']) {
      fx.set({ comments: [] });
      fx.reply(fx.head, text);
      expect({ text, yes: fx.check(fx.head).yes }).toEqual({ text, yes: false });
    }
  });

  test('who read it can\'t be nobody, and the author isn\'t a second reader', () => {
    const fx = setup({ body: HARM });
    fs.writeFileSync(path.join(fx.repo.root, 'r.md'), CLEAN);
    for (const by of ['<who>', 'red team', 'reviewer', 'someone']) expect(fx.run(['record', '--pr', '1', '--sha', fx.head, '--by', by, '--from', path.join(fx.repo.root, 'r.md')]).status).toBe(2);
    fx.reply(fx.head, CLEAN, 'writer');
    expect(fx.check(fx.head).yes).toBe(false);
  });

  test('moving a line somewhere else in the file needs a new look', () => {
    const src = (inside: boolean) => `export function purge(db, ok) {\n  audit('one');\n  audit('two');\n  audit('three');\n  if (ok) {\n    check(ok);\n${inside ? '    db.wipe();\n' : ''}  }\n  audit('four');\n  audit('five');\n  audit('six');\n${inside ? '' : '    db.wipe();\n'}}\n`;
    const fx = setup({ body: HARM, files: { 'src/purge.ts': src(true) }, base: { 'src/purge.ts': src(true).replace('    db.wipe();\n', '') } });
    fx.reply(fx.head, CLEAN);
    expect(fx.check(fx.head).yes).toBe(true);
    expect(fx.check(fx.push({ 'src/purge.ts': src(false) })).yes).toBe(false);
  });

  test('moving it between two places that look alike needs a new look, also when the base moved', () => {
    const block = (wipe: boolean) => `  audit('one');\n  audit('two');\n  audit('three');\n${wipe ? '  db.wipe();\n' : ''}  audit('four');\n  audit('five');\n  audit('six');\n`;
    const src = (at: 0 | 1 | null, top = '') => `${top}export function purge(db) {\n${block(at === 0)}  if (!db.ok) return;\n${block(at === 1)}}\n// end\n`;
    const fx = setup({ body: HARM, files: { 'src/purge.ts': src(0) }, base: { 'src/purge.ts': src(null) } });
    fx.reply(fx.head, CLEAN);
    expect(fx.check(fx.push({ 'src/purge.ts': src(1) })).yes).toBe(false);
    fx.push({ 'src/purge.ts': src(0) });
    fx.push({ 'src/purge.ts': src(null, '// top\n') }, true);
    fx.repo.git('merge', '-q', '--no-edit', 'origin/main');
    fx.repo.git('push', '-q', 'origin', 'HEAD:refs/heads/work');
    expect(fx.check(fx.repo.git('rev-parse', 'HEAD')).yes).toBe(true);
    expect(fx.check(fx.push({ 'src/purge.ts': src(1, '// top\n') })).yes).toBe(false);
  });

  test('a look named only in the description doesn\'t count once the pull request moved to another base', () => {
    const fx = setup({ body: HARM });
    fx.set({ body: `${HARM}Second look: Sam Reader at ${fx.head}\n` });
    expect(fx.check(fx.head).yes).toBe(true);
    fx.set({ moved: true });
    expect(fx.check(fx.head).out).toContain('moved to another base');
    fx.reply(fx.head, CLEAN);
    expect(fx.check(fx.head).yes).toBe(true);
  });

  test('a checkout whose origin is behind, or a fork that already has the change, hides nothing', () => {
    const fx = setup({ body: '', files: { 'src/purge.ts': DELETE } });
    const fork = path.join(fx.repo.root, 'fork.git'), at = path.join(fx.repo.root, 'at-fork');
    const git = (...a: string[]) => { const r = spawnSync('git', a, { encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...fx.repo.env } }); if (r.status !== 0) throw new Error(r.stderr); };
    git('clone', '-q', '--bare', fx.repo.origin, fork);
    git('--git-dir', fork, 'update-ref', 'refs/heads/main', fx.head);
    git('clone', '-q', fork, at);
    const r = fx.check(fx.head, { cwd: at });
    expect(r.yes).toBe(false);
    expect(r.out).toContain('it deletes stored data (src/purge.ts)');
  });

  test('a file whose name git would quote is seen like any other', () => {
    const odd = 'db/001_"drop".sql';
    const fx = setup({ files: { [odd]: 'DROP TABLE messages;\n' } });
    expect(fx.check(fx.head).yes).toBe(false);
    fx.reply(fx.head, CLEAN);
    expect(fx.check(fx.head).yes).toBe(true);
    expect(fx.check(fx.push({ [odd]: 'DROP TABLE messages, people;\n' })).yes).toBe(false);
  });

  test('an author who can\'t push any more can\'t vouch for the change in the description', () => {
    const fx = setup({ body: 'This can be undone by a restore.\n', files: { 'src/purge.ts': DELETE } });
    expect(fx.check(fx.head).yes).toBe(true);
    fx.set({ canPush: ['other'] });
    expect(fx.check(fx.head).out).toContain('its author can\'t push here');
    fx.set({ body: `${HARM}Second look: Sam Reader at ${fx.head}\n` });
    expect(fx.check(fx.head).yes).toBe(false);
  });

  test('a release or a wave branch, a fork and a description that names the author get no pass', () => {
    for (const branch of ['release/1.2.3', 'wave/ab12']) {
      const fx = setup({ body: HARM });
      fx.set({ branch });
      fx.push({ 'src/b.ts': 'x\n' });
      expect(fx.check(fx.repo.git('rev-parse', 'HEAD')).yes).toBe(false);
    }
    const named = (who: string) => { const fx = setup({ body: HARM }); fx.set({ body: `${HARM}Second look: ${who} at ${fx.head}\n` }); return fx; };
    for (const who of ['@writer', '`writer`', '**Writer**']) { const own = named(who); expect(own.check(own.head).yes).toBe(false); }
    const other = named('Sam Reader');
    expect(other.check(other.head).yes).toBe(true);
    other.set({ fork: true });
    expect(other.check(other.head).yes).toBe(false);
    const fork = setup({ body: 'This can be undone by a revert.\n', files: { 'src/purge.ts': DELETE } });
    fork.set({ fork: true });
    expect(fork.check(fork.head).yes).toBe(false);
  });

  test('a deletion written over two lines, or in code whose name only sounds like a document, is seen', () => {
    for (const files of [{ 'db/1.sql': 'DELETE\nFROM messages;\n' }, { 'lib/changelog-store.ts': DELETE }, { 'docs/clean.sh': 'psql -c "DROP TABLE messages"\n' }, { 'migrations/drop_ab_test.sql': 'DROP TABLE messages;\n' }] as Record<string, string>[]) {
      const fx = setup({ files });
      expect(fx.check(fx.head).yes, Object.keys(files)[0]).toBe(false);
    }
  });

  test('no look is needed when the change says how it can be undone, or deletes only in tests or documents', () => {
    const fx = setup({ body: 'NOT REVIEWED: can be undone by a revert\n', files: { 'src/purge.ts': DELETE } });
    expect(fx.check(fx.head).yes).toBe(true);
    const only = setup({ files: { 'test/purge.test.ts': DELETE, 'docs/purge.md': 'DELETE FROM messages\n' } });
    expect(only.check(only.head).yes).toBe(true);
  });

  test('the sentences gstack\'s own pages tell the author to write are read', () => {
    const root = path.join(import.meta.dir, '..');
    for (const page of ['review/second-look.md', 'ship/SKILL.md', 'docs/ship-policy.md']) {
      const text = fs.readFileSync(path.join(root, page), 'utf8').replace(/\s+/g, ' ');
      const undo = /This can be undone by <how>\./.exec(text)?.[0], harm = /Can't be undone: <(?:the )?harm[^>]*>/.exec(text)?.[0];
      expect(undoStatement(undo!.replace('<how>', 'a revert')).undo, page).toBe('a revert.');
      expect(undoStatement(harm!.replace(/<.*>/, 'mail goes out')).harm, page).toBe('mail goes out');
    }
    expect(undoStatement('This change can\'t be undone: mail goes out').harm).toBe('mail goes out');
    expect(undoStatement('This can’t be undone by a revert').undo).toBeUndefined();
    const fx = setup({ body: 'This can be undone by a revert.\n', files: { 'src/purge.ts': DELETE } });
    expect(fx.check(fx.head).yes).toBe(true);
  });

  test('a review that was started, stopped or cut off doesn\'t hold up a change that can be undone', () => {
    const fx = setup({ body: 'Can be undone: revert it\n' });
    fx.reply(fx.head, 'I was reading and then');
    expect(fx.check(fx.head).yes).toBe(true);
  });
});

describe('nothing serious is open', () => {
  test('a serious finding refuses until it\'s closed, whatever the change says about undoing it', () => {
    const fx = setup({ body: 'Can be undone: revert it\n' });
    const [id] = fx.reply(fx.head, serious('undoable'));
    expect(fx.check(fx.head).out).toContain(`open: ${id} src/a.ts:3`);
    fx.reply(fx.head, CLEAN);
    fx.reply(fx.head, CLEAN, 'google/gemini-4-neon');
    expect(fx.check(fx.head).yes).toBe(false);
    const fixed = fx.push({ 'src/a.ts': FIXED });
    expect(fx.check(fixed).yes).toBe(false);
    expect(close(fx, id!, '--fixed', fixed).status).toBe(0);
    expect(fx.check(fixed).yes).toBe(true);
  });

  test('the author closes a finding that can be undone with a reason', () => {
    const fx = setup();
    const [id] = fx.reply(fx.head, serious('undoable'));
    expect(close(fx, id!, '--answer', 'line 3 is never reached with an empty list').status).toBe(0);
    expect(fx.check(fx.head).yes).toBe(true);
  });

  test('marked fixed with the code unchanged stays open', () => {
    const fx = setup();
    const [id] = fx.reply(fx.head, serious('undoable'));
    const r = close(fx, id!, '--fixed', fx.head);
    expect(r.status).toBe(1);
    expect(r.err).toContain('the code is the same');
    const other = fx.push({ 'docs/x.md': 'x\n' });
    expect(close(fx, id!, '--fixed', other).status).toBe(1);
    expect(fx.check(other).yes).toBe(false);
  });

  test('taking the fix back opens it again; changing other lines doesn\'t', () => {
    const fx = setup({ body: 'Can be undone: revert it\n' });
    const [id] = fx.reply(fx.head, serious('undoable'));
    const fixed = fx.push({ 'src/a.ts': FIXED });
    close(fx, id!, '--fixed', fixed);
    expect(fx.check(fx.push({ 'src/a.ts': `zero\n${FIXED}seven\n` })).yes).toBe(true);
    const back = fx.push({ 'src/a.ts': 'one\ntwo\nthree\nfour\nfive\nsix\n' });
    expect(fx.check(back).out).toContain('changed again where it was closed');
  });

  test('two findings at one place are two; closing one leaves the other', () => {
    const fx = setup();
    const ids = fx.reply(fx.head, 'SERIOUS | undoable | src/a.ts:3 | crashes\nSERIOUS | undoable | src/a.ts:3 | crashes\nEND | serious: 2\n');
    expect(new Set(ids).size).toBe(2);
    const fixed = fx.push({ 'src/a.ts': FIXED });
    close(fx, ids[0]!, '--fixed', fixed);
    expect(fx.check(fixed).out).toContain(`open: ${ids[1]}`);
  });

  test('an answer hides neither the same problem raised again nor another reader\'s', () => {
    const fx = setup();
    const [first] = fx.reply(fx.head, serious('undoable'));
    close(fx, first!, '--answer', 'not reachable');
    const [other] = fx.reply(fx.head, serious('undoable'), 'google/gemini-4-neon');
    expect(other).not.toBe(first);
    expect(fx.check(fx.head).yes).toBe(false);
    close(fx, other!, '--answer', 'not reachable');
    const next = fx.push({ 'docs/x.md': 'x\n' });
    expect(fx.check(next).yes).toBe(true);
    fx.reply(next, serious('undoable'));
    expect(fx.check(next).yes).toBe(false);
  });

  test('a count without a list stays a no until that reader answers in full', () => {
    const fx = setup();
    fx.reply(fx.head, 'Three things lose data.\nEND | serious: 3\n');
    expect(fx.check(fx.head).yes).toBe(false);
    fx.reply(fx.head, CLEAN, 'google/gemini-4-neon');
    expect(fx.check(fx.head).yes).toBe(false);
    fx.reply(fx.head, CLEAN);
    expect(fx.check(fx.head).yes).toBe(true);
  });

  test('a finding counts from an unfinished reply, from another machine and from a renamed branch', () => {
    const fx = setup();
    fx.reply(fx.head, 'SERIOUS | permanent | src/a.ts:3 | loses rows\n');
    expect(fx.check(fx.head, { cwd: fx.shallow(), state: path.join(fx.repo.root, 'other-home') }).yes).toBe(false);
    fx.repo.git('push', '-q', 'origin', 'HEAD:refs/heads/renamed');
    fx.set({ branch: 'renamed', body: 'A new description.\n' });
    expect(fx.check(fx.head).yes).toBe(false);
  });

  test('a finding from before the base was merged is still open, and the merge doesn\'t count as its fix', () => {
    const fx = setup();
    const [id] = fx.reply(fx.head, serious('undoable'));
    fx.push({ 'src/b.ts': 'b\n' }, true);
    fx.repo.git('merge', '-q', '--no-edit', 'origin/main');
    fx.repo.git('push', '-q', 'origin', 'HEAD:refs/heads/work');
    const merged = fx.repo.git('rev-parse', 'HEAD');
    expect(fx.check(merged).yes).toBe(false);
    expect(close(fx, id!, '--fixed', merged).status).toBe(1);
  });

  test('a finding or a hold after a yes makes it a no; a hold is lifted by its ID', () => {
    const fx = setup();
    expect(fx.check(fx.head).yes).toBe(true);
    const add = fx.run(['add', '--pr', '1', '--sha', fx.head, '--by', 'google/gemini-4-neon', '--at', 'src/a.ts:2', '--text', 'crashes', '--undoable']);
    expect(fx.check(fx.head).yes).toBe(false);
    close(fx, /F-[0-9a-f]{10}/.exec(add.out)![0], '--answer', 'it can\'t crash');
    expect(fx.check(fx.head).yes).toBe(true);
    const hold = /hold-[0-9a-f]+/.exec(fx.run(['hold', '--pr', '1', '--by', 'Garry', '--reason', 'wait for Monday']).out)![0];
    expect(fx.check(fx.head, { state: path.join(fx.repo.root, 'other-home') }).out).toContain(`held: hold ${hold}`);
    fx.run(['lift', '--pr', '1', '--id', hold, '--by', 'Garry']);
    expect(fx.check(fx.head).yes).toBe(true);
    fx.set({ reviews: [{ state: 'CHANGES_REQUESTED', authorAssociation: 'MEMBER', author: { login: 'other' } }] });
    expect(fx.check(fx.head).out).toContain('other requested changes');
  });

  test('a hold an older gstack recorded still counts, here or in the description; the stops it wrote for itself don\'t', () => {
    const fx = setup(), env = { ...process.env, ...fx.repo.env };
    const file = path.join(resolveStateRoot(env), 'projects', resolveSlug(fx.repo.work, env), 'review-rounds', `${branchKey('work')}.json`);
    const stop = (reason: string) => ({ source: 'stop', run: 'r1', head: fx.head, at: '2026-12-01T00:00:00Z', reason });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ v: 1, stops: [stop('stop_hard_two_round_cap')], rounds: [{ n: 1 }] }));
    expect(fx.check(fx.head).yes).toBe(true);
    fs.writeFileSync(file, JSON.stringify({ v: 1, stops: [stop('Garry: wait until the invoices are out')] }));
    expect(fx.check(fx.head).out).toMatch(/held: .*hold-[0-9a-f]{12}/);
    fs.writeFileSync(file, '{"v":1,"stops":');
    expect(fx.check(fx.head).out).toContain('is damaged');
    fs.rmSync(file);
    fx.set({ body: 'Adds a file.\n\n```gstack-receipt-runs\n' + JSON.stringify({ mark: 'stop', ...stop('Garry: wait until the invoices are out') }) + '\n```\n' });
    const held = fx.check(fx.head, { state: path.join(fx.repo.root, 'other-home') });
    fx.run(['lift', '--pr', '1', '--id', /hold-[0-9a-f]{12}/.exec(held.out)![0], '--by', 'Garry']);
    expect(fx.check(fx.head).yes).toBe(true);
  });

  test('an approval the owner rejected is a no until a later answer approves it', () => {
    const fx = setup();
    const answer = (outcome: string, words: string) => runScriptSync(path.join(path.dirname(BIN), 'gstack-approvals'), ['add', '--ask', 'land it', '--words', words, '--by', 'Garry', '--scope', 'merge PR #1', '--outcome', outcome],
      { cwd: fx.repo.work, encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...fx.repo.env } });
    expect(answer('rejected', 'not yet').status).toBe(0);
    expect(fx.check(fx.head).out).toContain('outcome=rejected');
    expect(answer('approved', 'go').status).toBe(0);
    expect(fx.check(fx.head).yes).toBe(true);
  });

  test('old receipts, runs and round records in the description change no answer', () => {
    const fx = setup({ body: 'Adds a file.\n\n```gstack-ship-receipt\n{"schema_version":1,"head":"' + 'a'.repeat(40) + '","review_loop":{"rounds":9}}\n```\n```gstack-receipt-runs\n{"head":"' + 'b'.repeat(40) + '","run":"r0"}\n```\n' });
    expect(fx.check(fx.head).yes).toBe(true);
  });

  test('a list that can\'t be read is a no, and a stranger\'s comment is not on it', () => {
    const fx = setup();
    const [id] = fx.reply(fx.head, serious('undoable'));
    const stranger = { id: 90, user: { login: 'stranger' }, body: `<!-- gstack-land-check:1 {"k":"close","id":"${id}","by":"writer","how":"answered","commit":"${fx.head}","reason":"fine"} -->` };
    fx.set({ comments: [...fx.read().comments, stranger] });
    expect(fx.check(fx.head).yes).toBe(false);
    for (const body of ['<!-- gstack-land-check:1 {"k":"look" -->', '<!-- gstack-land-check:2 {} -->']) {
      fx.set({ comments: [{ id: 1, user: { login: 'writer' }, body }] });
      expect(fx.check(fx.head).out).toContain('couldn\'t check: cannot read comment 1');
    }
    fx.set({ comments: [], commentsFail: true });
    expect(fx.check(fx.head).out).toContain('couldn\'t check: cannot read the comments');
    fx.set({ commentsFail: false, uncounted: 1 });
    expect(fx.check(fx.head).out).toContain('couldn\'t check: read 0 of the 1 comments');
  });

  test('an account that can\'t push counts when the base branch trusts it; until then it\'s a warning, never silence', () => {
    const fx = setup({ body: 'This can be undone by a revert.\n' });
    fx.reply(fx.head, serious('undoable'));
    fx.set({ comments: fx.read().comments.map((c: object) => ({ ...c, user: { login: 'capy-ai[bot]' } })) });
    const ignored = fx.check(fx.head);
    expect(ignored.yes).toBe(true);
    expect(ignored.out).toMatch(/^warning: capy-ai\[bot\] wrote on this list \(finding\), and it doesn't count/m);
    fx.set({ trust: '{"trusted_accounts": ["capy-ai[bot]"]}' });
    expect(fx.check(fx.head).yes).toBe(false);
    expect(fx.check(fx.head).out).not.toContain('warning:');
    for (const trust of ['{', '{"trusted_accounts": "capy-ai[bot]"}']) {
      fx.set({ trust });
      expect(fx.check(fx.head).out).toContain('couldn\'t check: cannot read trusted_accounts');
    }
  });

  test('on Capy nothing is posted in the owner\'s name: the comment is a file, and it counts once the trusted account posted it', () => {
    const fx = setup({ body: HARM });
    fx.set({ trust: '{"trusted_accounts": ["capy-ai[bot]"]}' });
    const file = path.join(fx.repo.root, 'reply.md');
    fs.writeFileSync(file, CLEAN);
    const r = fx.run(['record', '--pr', '1', '--sha', fx.head, '--by', 'google/gemini-4-neon', '--from', file], { capy: true });
    expect(r.status, r.err).toBe(0);
    expect(fx.read().comments).toEqual([]);
    const body = /^HOST_PUBLISH: pr-comment 1 repo=o\/r body-file=(\S+)/m.exec(r.out)![1]!;
    expect(fx.check(fx.head).yes).toBe(false);
    fx.set({ comments: [{ id: 1, user: { login: 'capy-ai[bot]' }, body: fs.readFileSync(body, 'utf8') }] });
    expect(fx.check(fx.head).out).toContain('google/gemini-4-neon read');
  });

  test('a reader who was asked for attacks and says it left them out has not finished; what it found stands', () => {
    const fx = setup({ body: HARM });
    fx.reply(fx.head, CLEAN, 'openai/gpt-6.3-astra', ['--attack']);
    fx.reply(fx.head, `SECURITY_QUESTION: not answered\n${CLEAN}`, 'openai/gpt-6.3-astra', ['--attack']);
    expect(fx.check(fx.head).out).toContain("openai/gpt-6.3-astra didn't finish reading");
    expect(fx.reply(fx.head, `SECURITY_QUESTION: not answered\n${serious('permanent')}`, 'openai/gpt-6.3-astra', ['--attack'])).toHaveLength(1);
    const other = setup({ body: HARM });
    other.reply(other.head, `SECURITY_QUESTION: answered\n${CLEAN}`, 'google/gemini-4-neon', ['--attack']);
    expect(other.check(other.head).out).toContain('google/gemini-4-neon (looking for attacks) read');
  });

  // GitHub's REST list showed new comments up to six seconds late on #5864, so the check said yes right after a finding. The shim's REST list leaves out the newest.
  test('a finding posted a moment ago counts, although GitHub\'s REST list doesn\'t show it yet', () => {
    const fx = setup({ body: 'This can be undone by a revert.\n' });
    expect(fx.check(fx.head).yes).toBe(true);
    fx.reply(fx.head, serious('permanent'));
    expect(fx.check(fx.head).yes).toBe(false);
  });

  test('it says a finding is on the list only once it can read it there', () => {
    const fx = setup({ body: 'This can be undone by a revert.\n' });
    const add = () => fx.run(['add', '--pr', '1', '--sha', fx.head, '--by', 'writer', '--at', 'app.ts:1', '--text', 'It breaks.']);
    fx.set({ late: 1 });
    const missing = add();
    expect(missing.status).toBe(1);
    expect(missing.err).toContain('GitHub doesn\'t show it on #1 yet');
    expect(missing.out).not.toContain('FOUND:');
    const there = add();
    expect(there.status).toBe(0);
    expect(there.out).toContain('FOUND: F-');
  });

  test('a list longer than one page is read to its end', () => {
    const fx = setup();
    fx.set({ comments: Array.from({ length: 130 }, (_, i) => ({ id: i + 1, user: { login: 'other' }, body: 'hello' })) });
    fx.reply(fx.head, serious('undoable'));
    expect(fx.check(fx.head).yes).toBe(false);
  });

  test('a comment GitHub counts but doesn\'t send is a no, and so is a list that doesn\'t say where it goes on', () => {
    const fx = setup({ body: 'This can be undone by a revert.\n' });
    fx.set({ comments: [{ id: 1, user: { login: 'other' }, body: 'hello' }] });
    expect(fx.check(fx.head).yes).toBe(true);
    fx.set({ empty: 0 });
    const left = fx.check(fx.head);
    expect(left.yes).toBe(false);
    expect(left.out).toContain('couldn\'t check: GitHub left out a comment');
    fx.set({ empty: undefined, cursor: '', comments: Array.from({ length: 130 }, (_, i) => ({ id: i + 1, user: { login: 'other' }, body: 'hello' })) });
    expect(fx.check(fx.head).out).toContain('couldn\'t check: GitHub doesn\'t say where the comments of #1 go on');
  });

  test('an entry by an account that no longer exists doesn\'t count', () => {
    const fx = setup({ body: 'This can be undone by a revert.\n' });
    fx.reply(fx.head, serious('undoable'));
    fx.set({ comments: fx.read().comments.map((c: object) => ({ ...c, user: { login: '' } })) });
    const r = fx.check(fx.head);
    expect(r.yes).toBe(true);
    expect(r.out).toMatch(/^warning: a deleted account wrote on this list \(finding\), and it doesn't count/m);
  });

  test('a key in the description is a no', () => {
    const fx = setup({ body: `token: ghp_${'aB3'.repeat(12)}\n` });
    expect(fx.check(fx.head).out).toContain('looks like a key');
  });
});

describe('closing a finding whose harm can\'t be undone', () => {
  for (const kind of ['full', 'newest-commit-only'] as const) {
    test(`its author alone can't: not with a commit, a reason or a bare word (${kind} checkout)`, () => {
      const fx = setup({ body: HARM });
      const [id] = fx.reply(fx.head, serious('permanent'));
      const fixed = fx.push({ 'src/a.ts': FIXED });
      fx.reply(fixed, CLEAN);
      const cwd = kind === 'full' ? fx.repo.work : fx.shallow();
      expect(close(fx, id!, '--fixed', fixed).status).toBe(1);
      expect(close(fx, id!, '--answer', 'this is fine').status).toBe(1);
      expect(close(fx, id!, '--answer', 'fixed').status).toBe(1);
      expect(close(fx, id!, '--fixed', fixed, '--confirmed-by', 'writer').status).toBe(1);
      for (const how of ['fixed', 'answered']) {
        const entry = { k: 'close', id, by: 'writer', how, commit: fixed, reason: 'fixed' };
        fx.set({ comments: [...fx.read().comments, { id: 50, user: { login: 'writer' }, body: `<!-- gstack-land-check:1 ${JSON.stringify(entry)} -->` }] });
        const r = fx.check(fixed, { cwd });
        expect(r.yes).toBe(false);
        expect(r.out).toContain(`${id} src/a.ts:3, can't be undone`);
        expect(r.out).toContain('closed it alone');
      }
    });
  }

  test('a new test that covers it, a second person, a later reader or the owner can', () => {
    const fx = setup({ body: HARM });
    const [id] = fx.reply(fx.head, serious('permanent'));
    const fixed = fx.push({ 'src/a.ts': FIXED, 'test/a.test.ts': "test('keeps every row', () => {});\n" });
    fx.reply(fixed, CLEAN, undefined, ['--since', fx.head]);
    const open = fx.read().comments;
    const yes = () => { const r = fx.check(fixed); fx.set({ comments: open }); return r.yes; };
    const proof = ['--test', 'test/a.test.ts', '--failed-at', fx.head];
    expect(close(fx, id!, '--fixed', fixed, ...proof, '--test-name', 'some other test').status).toBe(1);
    expect(yes()).toBe(false);
    expect(close(fx, id!, '--fixed', fixed, ...proof, '--test-name', 'keeps every row').out).toContain('NOTE: find "keeps every row" in CI\'s log');
    expect(yes()).toBe(true);
    close(fx, id!, '--fixed', fixed, '--confirmed-by', 'google/gemini-4-neon');
    expect(yes()).toBe(true);
    close(fx, id!, '--answer', 'known', '--accepted-by', 'Garry', '--words', 'fine, ship it');
    expect(yes()).toBe(true);
    fx.reply(fixed, `STILL OPEN | ${id} | no\nEND | serious: 0\n`, 'google/gemini-4-neon');
    expect(yes()).toBe(false);
    fx.reply(fixed, `CLOSED | ${id} | the row is kept now\nEND | serious: 0\n`, 'google/gemini-4-neon');
    expect(yes()).toBe(true);
  });

  test('the author can\'t stand in for the second person: not as a reader, and not with a test that proves nothing', () => {
    const fx = setup({ body: HARM });
    const [id] = fx.reply(fx.head, serious('permanent'));
    fx.reply(fx.head, `CLOSED | ${id} | fine\n\nEND | serious: 0\n`, '@writer');
    expect(fx.check(fx.head).out).toContain('the code is the same as when it was reported');
    const fixed = fx.push({ 'src/a.ts': FIXED, 'README.md': 'keeps every row\n', 'test/a.test.ts': "test('keeps every row', () => {});\n" });
    const proof = (file: string) => ['--test', file, '--test-name', 'keeps every row', '--failed-at', fx.head];
    expect(close(fx, id!, '--answer', 'ok', ...proof('test/a.test.ts')).status).toBe(1);
    expect(close(fx, id!, '--fixed', fixed, ...proof('README.md')).status).toBe(1);
    expect(close(fx, id!, '--fixed', fixed, ...proof('test/a.test.ts')).status).toBe(0);
    const old = fx.push({ 'src/a.ts': FIXED, 'test/a.test.ts': "test('drops a row', () => {});\ntest.skip('keeps every row', () => {});\n" });
    expect(close(fx, id!, '--fixed', old, ...proof('test/a.test.ts')).err).toContain('is skipped');
    fx.set({ comments: [] });
    const [later] = fx.reply(old, serious('permanent', 'src/a.ts:1', 'still loses one'));
    const again = fx.push({ 'src/a.ts': `zero\n${FIXED}`, 'test/a.test.ts': "test('drops a row', () => { expect(1).toBe(1); });\n" });
    expect(close(fx, later!, '--fixed', again, '--test', 'test/a.test.ts', '--test-name', 'drops a row', '--failed-at', old).err).toContain('was already there');
  });

  test('a test can\'t have failed on the code of the fix itself', () => {
    const fx = setup({ body: HARM });
    const [id] = fx.reply(fx.head, serious('permanent'));
    const fixed = fx.push({ 'src/a.ts': FIXED, 'test/a.test.ts': "test('keeps every row', () => {});\n" });
    const r = close(fx, id!, '--fixed', fixed, '--test', 'test/a.test.ts', '--test-name', 'keeps every row', '--failed-at', fixed);
    expect(r.status).toBe(1);
    expect(r.err).toContain('the code is the same as at the fix');
  });

  test('taking back the part of a fix that is in another file opens it again', () => {
    const fx = setup({ body: HARM, files: { 'src/a.ts': 'one\ntwo\nthree\nfour\nfive\nsix\n', 'src/helper.ts': 'export const keep = false;\n' } });
    const [id] = fx.reply(fx.head, serious('permanent'));
    const fixed = fx.push({ 'src/a.ts': FIXED, 'src/helper.ts': 'export const keep = true;\n' });
    fx.reply(fixed, `CLOSED | ${id} | the helper keeps them\n\nEND | serious: 0\n`);
    expect(fx.check(fixed).yes).toBe(true);
    const back = fx.push({ 'src/helper.ts': 'export const keep = false;\n' });
    fx.reply(back, CLEAN);
    expect(fx.check(back).out).toContain('src/helper.ts changed again');
  });

  test('a later clean review alone closes nothing, and a reader who says it\'s still open undoes a closing', () => {
    const fx = setup({ body: HARM });
    const [id] = fx.reply(fx.head, serious('permanent'));
    const fixed = fx.push({ 'src/a.ts': FIXED });
    fx.reply(fixed, CLEAN);
    expect(fx.check(fixed).yes).toBe(false);
    close(fx, id!, '--fixed', fixed, '--confirmed-by', 'google/gemini-4-neon');
    expect(fx.check(fixed).yes).toBe(true);
    fx.reply(fixed, `STILL OPEN | ${id} | two runs at once still lose it\nEND | serious: 0\n`);
    expect(fx.check(fixed).yes).toBe(false);
  });

  test('proof for one commit is no proof once that code changed', () => {
    const fx = setup({ body: HARM });
    const [id] = fx.reply(fx.head, serious('permanent'));
    const fixed = fx.push({ 'src/a.ts': FIXED });
    fx.reply(fixed, `CLOSED | ${id} | kept\nEND | serious: 0\n`);
    expect(fx.check(fixed).yes).toBe(true);
    const later = fx.push({ 'src/a.ts': FIXED.replace('three, fixed', 'three, once more') });
    fx.reply(later, CLEAN, undefined, ['--since', fixed]);
    expect(fx.check(later).yes).toBe(false);
  });
});

describe('what is written on the pull request', () => {
  test('on a public repository a finding\'s words stay on the machine that has them', () => {
    const fx = setup({ visibility: 'PUBLIC' });
    const [id] = fx.reply(fx.head, serious('permanent', 'src/a.ts:3', 'anyone can read the inbox'));
    const text = JSON.stringify(fx.read().comments);
    expect(text).toContain(id!);
    expect(text).not.toContain('inbox');
    const out = path.join(fx.repo.root, 'brief.md');
    fx.run(['brief', '--pr', '1', '--sha', fx.head, '--out', out]);
    expect(fs.readFileSync(out, 'utf8')).toContain('anyone can read the inbox');
    fx.set({ visibility: 'PRIVATE', visibilityOf: { 'github.com/o/r': 'PUBLIC' }, comments: [] });
    fx.reply(fx.head, serious('permanent', 'src/a.ts:3', 'anyone can read the inbox'));
    expect(JSON.stringify(fx.read().comments)).not.toContain('inbox');
    fx.set({ visibilityOf: {}, comments: [] });
    fx.reply(fx.head, serious('permanent', 'src/a.ts:3', 'anyone can read the inbox'));
    expect(JSON.stringify(fx.read().comments)).toContain('inbox');
  });

  test('an answer stays off a public pull request, and a path on this machine doesn\'t lose the look', () => {
    const fx = setup({ visibility: 'PUBLIC' });
    const [id] = fx.reply(fx.head, serious('undoable'));
    expect(close(fx, id!, '--answer', 'Acme asked for it').status).toBe(0);
    expect(JSON.stringify(fx.read().comments)).not.toContain('Acme');
    const priv = setup();
    expect(priv.reply(priv.head, serious('undoable', 'src/a.ts:3', 'reads /home/someone/notes.txt'))).toHaveLength(1);
  });

  test('an account that can\'t push is told its entry doesn\'t count', () => {
    const fx = setup();
    fx.set({ login: 'stranger' });
    const r = fx.run(['hold', '--pr', '1', '--by', 'stranger', '--reason', 'no']);
    expect(r.status).toBe(1);
    expect(r.err).toContain('can\'t push here');
  });

  test('a brief holds the change, the open findings and how to answer; after a fix only the patch', () => {
    const fx = setup({ body: HARM, files: { 'src/a.ts': 'one\n', 'src/big.ts': 'secret-sauce\n' } });
    const out = path.join(fx.repo.root, 'brief.md');
    const [id] = fx.reply(fx.head, serious('permanent', 'src/a.ts:1'));
    fx.run(['brief', '--pr', '1', '--sha', fx.head, '--out', out, '--attack', '--skip', 'src/big*']);
    const first = fs.readFileSync(out, 'utf8');
    for (const s of ['+one', id!, 'loses rows', 'END | serious: <number>', 'Look for attacks', '- src/big.ts', 'removes old messages']) expect(first).toContain(s);
    expect(first).not.toContain('secret-sauce');
    const next = fx.push({ 'src/c.ts': 'three\n' });
    fx.run(['brief', '--pr', '1', '--sha', next, '--since', fx.head, '--out', out]);
    const second = fs.readFileSync(out, 'utf8');
    expect(second).toContain('+three');
    expect(second).not.toContain('+one');
  });

  test('a brief leaves out what the base policy forbids, a folder named without a star included', () => {
    const policy = { ...POLICY, readers: { forbid_paths: ['sealed'], forbid_fetch: ['huggingface.co'], brief_note: 'custody data' }, review_exclude_paths: ['data/**'], min_gstack_version: '1.96.0.0' };
    const fx = setup({ body: HARM, base: { '.gstack/ship-policy.json': JSON.stringify(policy) }, files: { 'src/a.ts': 'one\n', 'sealed/deep/x.txt': 'plaintext\n', 'data/r.csv': 'row\n', '.gstack/ship-policy.json': JSON.stringify(POLICY) } });
    const out = path.join(fx.repo.root, 'brief.md');
    fx.run(['brief', '--pr', '1', '--sha', fx.head, '--out', out]);
    const text = fs.readFileSync(out, 'utf8');
    for (const s of ['+one', '- sealed/deep/x.txt', '- data/r.csv', 'Never open files that match: sealed', 'Never fetch from: huggingface.co', 'custody data']) expect(text).toContain(s);
    for (const s of ['plaintext', '+row']) expect(text).not.toContain(s);
    fx.push({ '.gstack/ship-policy.json': '{ broken' }, true);
    fs.rmSync(out);
    expect(fx.run(['brief', '--pr', '1', '--sha', fx.head, '--out', out]).status).not.toBe(0);
    expect(fs.existsSync(out)).toBe(false);
  });
});

test('the reply is read the way readers write it', () => {
  const sha = 'a'.repeat(40);
  const r = parseReply('- **SERIOUS** | permanent | `src/a.ts:4-9` | a | b\n`END | serious: 1`', 'm', sha);
  expect(r.finished).toBe(true);
  expect(r.findings[0]).toMatchObject({ undo: false, file: 'src/a.ts', line: 4, text: 'a | b' });
  expect(parseReply('SERIOUS: it loses data\nEND | serious: 0', 'm', sha).finished).toBe(false);
  expect(parseReply('END | serious: 0\nEND | serious: 0', 'm', sha).finished).toBe(false);
  expect(undoStatement('**Can\'t be undone:** sends mail\n').harm).toBe('sends mail');
  expect(undoStatement('Can\'t be undone: nothing\n').harm).toBeUndefined();
  expect(undoStatement('<!-- Can be undone: x -->\n```\nCan be undone: x\n```\n').undo).toBeUndefined();
});
