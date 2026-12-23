/**
 * Two machines that both changed developer-profile.json or builder-journey.md
 * between syncs (#3763): two throwaway state folders and one local bare remote,
 * driven through the shipped init, restore, log and sync commands.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test as _test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const test = (name: string, fn: () => void | Promise<void>) => _test(name, fn, 120_000);
const BIN = path.join(path.resolve(import.meta.dir, '..'), 'bin');
const PROFILE = 'developer-profile.json';
const JOURNEY = 'builder-journey.md';
const LOG = 'projects/acme-app/decisions.jsonl';
const SNAP = 'projects/acme-app/decisions.active.json';

type Row = Record<string, unknown> & { assignment?: string };

let root = '';
let seeded = '';
let remote = '';
let project = '';

class Machine {
  readonly state: string;
  constructor(readonly name: string) {
    this.state = path.join(root, name, 'state');
    fs.mkdirSync(this.state, { recursive: true });
  }
  env(extra: Record<string, string> = {}) {
    // No git identity anywhere: brain-sync's own merge commit must not need one.
    const env: Record<string, string | undefined> = {
      ...process.env, HOME: path.join(root, this.name), GSTACK_HOME: this.state,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'no-gitconfig'), ...extra,
    };
    for (const key of ['GSTACK_STATE_ROOT', 'GSTACK_STATE_DIR', 'CLAUDE_PLUGIN_DATA', 'XDG_CONFIG_HOME']) delete env[key];
    return env as Record<string, string>;
  }
  run(bin: string, args: string[], extra: Record<string, string> = {}) {
    const r = spawnSync(path.join(BIN, bin), args, { cwd: project, env: this.env(extra), encoding: 'utf-8', timeout: 60_000 });
    return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  }
  ok(bin: string, args: string[], extra: Record<string, string> = {}) {
    const r = this.run(bin, args, extra);
    if (r.status !== 0) throw new Error(`${this.name}: ${bin} ${args.join(' ')} exited ${r.status}\n${r.out}`);
    return r.out;
  }
  git(...args: string[]) {
    const r = spawnSync('git', ['-C', this.state, ...args], { env: this.env(), encoding: 'utf-8', timeout: 60_000 });
    return { status: r.status, out: r.stdout ?? '' };
  }
  read(rel: string) { return fs.readFileSync(path.join(this.state, rel), 'utf-8'); }
  write(rel: string, body: string) { fs.writeFileSync(path.join(this.state, rel), body); }
  profile() { return JSON.parse(this.read(PROFILE)); }
  editProfile(edit: (p: any) => void) {
    const p = this.profile();
    edit(p);
    this.write(PROFILE, JSON.stringify(p, null, 2));
  }
  session(assignment: string, extra: Row = {}) {
    this.ok('gstack-developer-profile', ['--log-session', JSON.stringify({
      date: '2026-12-01T10:00:00Z', mode: 'builder', project_slug: 'acme-app', signals: ['named_users'], topics: [assignment], assignment, ...extra,
    })]);
  }
  decide(decision: string) {
    return this.ok('gstack-decision-log', [JSON.stringify({ decision, rationale: 'r', scope: 'repo', source: 'user' })]).trim();
  }
  sync(extra: Record<string, string> = {}) {
    this.ok('gstack-brain-sync', ['--discover-new'], extra);
    return this.once(extra);
  }
  once(extra: Record<string, string> = {}) {
    this.ok('gstack-brain-sync', ['--once'], extra);
    return JSON.parse(this.read('.brain-sync-status.json')) as { status: string; message: string };
  }
  pull() { this.ok('gstack-brain-sync', ['--pull']); }
  assignments() { return (this.profile().sessions as Row[]).map((s) => s.assignment); }
  expectCleanAndPublished() {
    expect(this.git('rev-list', '--left-right', '--count', 'HEAD...origin/main').out.trim()).toBe('0\t0');
    expect(this.git('ls-files', '--unmerged').out).toBe('');
    expect(this.git('rev-parse', '-q', '--verify', 'MERGE_HEAD').status).not.toBe(0);
  }
}

/** A PATH shim that makes git's merge fail as a version without this fix left it. */
function mergeFails(): Record<string, string> {
  const dir = path.join(root, 'shim');
  fs.mkdirSync(dir, { recursive: true });
  // git's own binary, not PATH's: a git wrapper earlier on PATH would find this shim and call it back forever.
  const real = path.join(spawnSync('git', ['--exec-path'], { encoding: 'utf-8', timeout: 30_000 }).stdout.trim(), 'git');
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\ncase " $* " in *" merge --no-edit "*) exit 1;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
  return { PATH: `${dir}${path.delimiter}${process.env.PATH}` };
}

const pair = () => ({ a: new Machine('a'), b: new Machine('b') });

describe.skipIf(process.platform === 'win32')('two machines that both changed the profile or the journey (#3763)', () => {
  beforeAll(() => {
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brain-two-')));
    root = path.join(scratch, 'run');
    seeded = path.join(scratch, 'seeded');
    remote = path.join(root, 'remote.git');
    project = path.join(root, 'project');
    fs.mkdirSync(project, { recursive: true });
    spawnSync('git', ['init', '--bare', '-q', '-b', 'main', remote], { timeout: 30_000 });
    spawnSync('git', ['init', '-q', '-b', 'main', project], { timeout: 30_000 });
    spawnSync('git', ['-C', project, 'remote', 'add', 'origin', 'https://example.invalid/acme/app.git'], { timeout: 30_000 });
    const { a, b } = pair();
    a.ok('gstack-artifacts-init', ['--remote', remote]);
    a.ok('gstack-config', ['set', 'artifacts_sync_mode', 'full']);
    a.decide('seed decision');
    a.session('seed');
    a.write(JOURNEY, '# Journey\n\nfirst draft\n');
    expect(a.sync().status).toBe('ok');
    b.ok('gstack-brain-restore', [remote]);
    b.ok('gstack-config', ['set', 'artifacts_sync_mode', 'full']);
    fs.cpSync(root, seeded, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  }, 120_000);
  beforeEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.cpSync(seeded, root, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  });
  afterAll(() => { fs.rmSync(path.dirname(root), { recursive: true, force: true }); });

  test('the second machine syncs, keeps every session, rebuilds the snapshot, and both originals stay in git', () => {
    const { a, b } = pair();
    a.decide('decision on A');
    a.session('from A', { date: '2026-12-02T10:00:00Z' });
    a.write(JOURNEY, '# Journey\n\nrewritten on A\n');
    expect(a.sync().status).toBe('ok');
    const aHead = a.git('rev-parse', 'HEAD').out.trim();
    b.decide('decision on B');
    b.session('from B', { date: '2026-12-03T10:00:00Z' });
    b.write(JOURNEY, '# Journey\n\nrewritten on B\n');
    const bProfile = b.read(PROFILE);
    const s = b.sync();
    expect(s.message).not.toContain('Merge conflict');
    expect(s.status).toBe('ok');
    b.expectCleanAndPublished();

    expect(b.assignments()).toEqual(['seed', 'from A', 'from B']);
    expect(b.profile().signals_accumulated).toEqual({ named_users: 3 });
    expect(b.profile().topics.sort()).toEqual(['from A', 'from B', 'seed']);
    const ids = b.read(LOG).split('\n').filter(Boolean).map((l) => JSON.parse(l).id).sort();
    expect(ids).toHaveLength(3);
    expect(JSON.parse(b.read(SNAP)).map((d: { id: string }) => d.id).sort()).toEqual(ids);
    expect(['rewritten on A', 'rewritten on B'].filter((t) => b.read(JOURNEY).includes(t))).toHaveLength(1);

    expect(b.git('show', `HEAD^1:${PROFILE}`).out).toBe(bProfile);
    expect(b.git('show', `HEAD^1:${JOURNEY}`).out).toContain('rewritten on B');
    expect(b.git('rev-parse', 'HEAD^2').out.trim()).toBe(aHead);
    expect(b.git('show', `HEAD^2:${JOURNEY}`).out).toContain('rewritten on A');
    const kept = /git -C \S+ show ([0-9a-f]+:builder-journey\.md)/.exec(s.message);
    expect(kept).not.toBeNull();
    expect(b.git('show', kept![1]!).out).not.toBe(b.read(JOURNEY));

    a.pull();
    expect(a.read(PROFILE)).toBe(b.read(PROFILE));
    a.session('A again', { date: '2026-12-04T10:00:00Z' });
    expect(a.sync().status).toBe('ok');
    b.pull();
    expect(b.assignments()).toEqual(['seed', 'from A', 'from B', 'A again']);
  });

  test('a derive on each machine with no new answers no longer conflicts', () => {
    const { a, b } = pair();
    a.ok('gstack-developer-profile', ['--derive']);
    expect(a.sync().status).toBe('ok');
    b.ok('gstack-developer-profile', ['--derive']);
    const derivedOnB = b.profile().derived_at;
    expect(b.sync().status).toBe('ok');
    b.expectCleanAndPublished();
    expect(b.profile().derived_at).toBe(derivedOnB);
    expect(b.assignments()).toEqual(['seed']);
  });

  test('an install already stuck on the conflict recovers on its next sync with nothing new to commit', () => {
    const { a, b } = pair();
    a.session('from A');
    a.write(JOURNEY, '# Journey\n\nrewritten on A\n');
    expect(a.sync().status).toBe('ok');
    b.session('from B');
    b.write(JOURNEY, '# Journey\n\nrewritten on B\n');
    expect(b.sync(mergeFails()).status).toBe('push_failed');
    expect(b.git('rev-list', '--left-right', '--count', 'HEAD...origin/main').out.trim()).toBe('1\t1');
    expect(b.run('gstack-brain-sync', ['--pull']).status).not.toBe(0);

    expect(b.once().status).toBe('idle');
    b.expectCleanAndPublished();
    expect(b.assignments().sort()).toEqual(['from A', 'from B', 'seed']);
    expect(fs.existsSync(path.join(b.state, '.brain-pull-status.json'))).toBe(false);
    b.pull();
  });

  test('a merge that cannot be resolved names every conflicted file now and on later runs, until it is merged by hand', () => {
    const { a, b } = pair();
    a.decide('decision on A');
    a.editProfile((p) => { p.custom_note = 'A'; });
    a.write(JOURNEY, '# Journey\n\nrewritten on A\n');
    expect(a.sync().status).toBe('ok');
    b.decide('decision on B');
    b.editProfile((p) => { p.custom_note = 'B'; });
    b.write(JOURNEY, '# Journey\n\nrewritten on B\n');
    const before = [PROFILE, JOURNEY, SNAP].map((f) => b.read(f));
    const names = [PROFILE, JOURNEY, SNAP];
    for (const s of [b.sync(), b.once(), b.once()]) {
      expect(s.status).toBe('push_failed');
      for (const name of names) expect(s.message).toContain(name);
      expect(s.message).toContain('custom_note');
      expect(b.git('ls-files', '--unmerged').out).toBe('');
      expect(names.map((f) => b.read(f))).toEqual(before);
    }

    // The steps docs/gbrain-sync-errors.md gives for this state.
    const me = ['-c', 'user.name=me', '-c', 'user.email=me@example.com'];
    expect(b.git(...me, 'merge', 'origin/main').status).not.toBe(0);
    expect(b.git('checkout', '--ours', '--', PROFILE, JOURNEY).status).toBe(0);
    b.ok('gstack-decision-log', ['--rebuild-snapshot', 'acme-app']);
    expect(b.git('add', '-f', '--', PROFILE, JOURNEY, SNAP).status).toBe(0);
    // A sync whose push retry is due leaves the merge under way alone.
    const [resolved, incoming] = [b.git('ls-files', '-s').out, b.git('rev-parse', 'MERGE_HEAD').out];
    fs.rmSync(path.join(b.state, '.brain-last-push-attempt'));
    expect(b.once().message).toContain(JOURNEY);
    expect([b.git('ls-files', '-s').out, b.git('rev-parse', 'MERGE_HEAD').out, b.git('stash', 'list').out]).toEqual([resolved, incoming, '']);
    expect(b.git(...me, 'commit', '-q', '--no-edit').status).toBe(0);
    expect(b.git('push', '-q', 'origin', 'HEAD').status).toBe(0);
    const s = b.once();
    expect(s.status).toBe('idle');
    expect(s.message).not.toContain('Merge conflict');
  });

  test('a profile conflict never brings back a decision the other machine redacted and compacted away', () => {
    const { a, b } = pair();
    const x = a.decide('decision to expunge');
    a.ok('gstack-decision-log', ['--supersede', x, JSON.stringify({ decision: 'replacement', rationale: 'r', scope: 'repo', source: 'user' })]);
    expect(a.sync().status).toBe('ok');
    b.pull();
    expect(b.read(LOG)).toContain('decision to expunge');
    const snapshot = a.read(SNAP);
    a.ok('gstack-decision-log', ['--redact', x]);
    a.ok('gstack-decision-log', ['--compact']);
    expect(a.read(LOG)).not.toContain('decision to expunge');
    expect(JSON.parse(a.read(SNAP))).toEqual(JSON.parse(snapshot));
    a.write(SNAP, snapshot);
    a.session('from A');
    expect(a.sync().status).toBe('ok');
    b.decide('decision on B');
    b.session('from B');
    const before = b.read(PROFILE);
    const s = b.sync();
    expect(s.status).toBe('push_failed');
    expect(s.message).toContain(`${LOG}: one machine removed`);
    expect(b.read(PROFILE)).toBe(before);
    expect(b.git('show', `origin/main:${LOG}`).out).not.toContain('decision to expunge');
    expect(a.git('ls-remote', 'origin', 'refs/heads/main').out.split('\t')[0]).toBe(a.git('rev-parse', 'HEAD').out.trim());
  });

  test('journeys rewritten in different paragraphs are never spliced, with or without a profile conflict', () => {
    const { a, b } = pair();
    const story = (first: string, last: string) => `# Journey\n\n${first}\n\n${'middle\n\n'.repeat(6)}${last}\n`;
    a.write(JOURNEY, story('start', 'end'));
    expect(a.sync().status).toBe('ok');
    b.pull();
    for (const [round, withSession] of [[1, false], [2, true]] as const) {
      const [onA, onB] = [story(`A${round}`, 'end'), story('start', `B${round}`)];
      a.write(JOURNEY, onA);
      if (withSession) a.session('from A');
      expect(a.sync().status).toBe('ok');
      b.write(JOURNEY, onB);
      if (withSession) b.session('from B');
      const s = b.sync();
      expect(s.status).toBe('ok');
      b.expectCleanAndPublished();
      const other = /show ([0-9a-f]+:builder-journey\.md)/.exec(s.message)?.[1];
      expect([b.read(JOURNEY), b.git('show', other!).out].sort()).toEqual([onA, onB].sort());
      if (withSession) expect(b.assignments().sort()).toEqual(['from A', 'from B', 'seed']);
      b.write(JOURNEY, story('start', 'end'));
      expect(b.sync().status).toBe('ok');
      a.pull();
    }
  });

  test('a session logged on this machine but not committed yet survives the merge in the working tree', () => {
    const { a, b } = pair();
    a.session('from A', { date: '2026-12-02T10:00:00Z' });
    expect(a.sync().status).toBe('ok');
    b.session('from B', { date: '2026-12-03T10:00:00Z' });
    fs.rmSync(path.join(b.state, '.brain-queue.d'), { recursive: true, force: true });
    b.decide('decision on B');
    const s = b.once();
    expect(s.status).toBe('ok');
    expect(b.assignments()).toEqual(['seed', 'from A', 'from B']);
    const stash = /saved in stash ([0-9a-f]{40})/.exec(s.message)?.[1];
    expect(JSON.parse(b.git('show', `${stash}:${PROFILE}`).out).sessions).toHaveLength(2);
    expect(b.sync().status).toBe('ok');
    a.pull();
    expect(a.assignments()).toEqual(['seed', 'from A', 'from B']);
  });

  test('the merge waits for a profile writer and changes nothing while one holds the lock', () => {
    const { a, b } = pair();
    a.session('from A');
    expect(a.sync().status).toBe('ok');
    b.session('from B');
    const before = b.read(PROFILE);
    const lock = path.join(b.state, `${PROFILE}.lock`);
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'owner'), `${process.pid}-1\n`);
    const s = b.sync({ GSTACK_PROFILE_LOCK_TIMEOUT_MS: '100' });
    expect(s.status).toBe('push_failed');
    expect(s.message).toContain(lock);
    expect(b.read(PROFILE)).toBe(before);
    fs.rmSync(lock, { recursive: true });
    expect(b.once().status).toBe('idle');
    b.expectCleanAndPublished();
    expect(b.assignments().sort()).toEqual(['from A', 'from B', 'seed']);
    expect(fs.existsSync(lock)).toBe(false);
  });
});
