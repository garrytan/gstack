/**
 * Two computers that both changed a synced file between syncs (#3763): two
 * throwaway state folders and one local bare remote, driven through the shipped
 * init, restore, log and sync commands. Printed commands are run as printed.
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
const ARCHIVE = 'projects/acme-app/decisions.archive.jsonl';
const MARKS = /^(<{7}|>{7}) /m;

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
  env() {
    // No git identity anywhere: the merge must not need one.
    const env: Record<string, string | undefined> = {
      ...process.env, HOME: path.join(root, this.name), GSTACK_HOME: this.state,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'no-gitconfig'),
    };
    for (const key of ['GSTACK_STATE_ROOT', 'GSTACK_STATE_DIR', 'CLAUDE_PLUGIN_DATA', 'XDG_CONFIG_HOME', 'GSTACK_SESSION_KIND']) delete env[key];
    return env as Record<string, string>;
  }
  spawn(cmd: string, args: string[]) {
    const r = spawnSync(cmd, args, { cwd: project, env: this.env(), encoding: 'utf-8', timeout: 60_000 });
    return { status: r.status, stdout: r.stdout ?? '', out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  }
  run(bin: string, args: string[]) { return this.spawn(path.join(BIN, bin), args); }
  ok(bin: string, args: string[]) {
    const r = this.run(bin, args);
    if (r.status !== 0) throw new Error(`${this.name}: ${bin} ${args.join(' ')} exited ${r.status}\n${r.out}`);
    return r.out;
  }
  /** Run a printed command exactly as printed. */
  shell(command: string) {
    const r = this.spawn('bash', ['-c', command]);
    if (r.status !== 0) throw new Error(`${this.name}: ${command} exited ${r.status}\n${r.out}`);
    return r.stdout;
  }
  git(...args: string[]) { return this.spawn('git', ['-C', this.state, '-c', 'user.name=me', '-c', 'user.email=me@example.com', ...args]); }
  read(rel: string) { return fs.readFileSync(path.join(this.state, rel), 'utf-8'); }
  write(rel: string, body: string) { fs.writeFileSync(path.join(this.state, rel), body); }
  session(assignment: string, date = '2026-12-01T10:00:00Z') {
    this.ok('gstack-developer-profile', ['--log-session', JSON.stringify({ date, mode: 'builder', project_slug: 'acme-app', assignment })]);
  }
  decide(decision: string) {
    return this.ok('gstack-decision-log', [JSON.stringify({ decision, rationale: 'r', scope: 'repo', source: 'user' })]).trim();
  }
  sync() {
    this.ok('gstack-brain-sync', ['--discover-new']);
    return this.once();
  }
  once() {
    const printed = this.ok('gstack-brain-sync', ['--once']);
    const s = JSON.parse(this.read('.brain-sync-status.json')) as { status: string; message: string; held: { path: string; fixes: string[] }[] };
    return { ...s, printed };
  }
  assignments() { return (JSON.parse(this.read(PROFILE)).sessions as { assignment: string }[]).map((s) => s.assignment); }
  doctor() { return this.run('gstack-doctor', []).out.split('\n').find((l) => l.includes('artifacts sync')) ?? ''; }
}

const pair = () => ({ a: new Machine('a'), b: new Machine('b') });
const onRemote = (rel: string) => spawnSync('git', ['--git-dir', remote, 'show', `main:${rel}`], { encoding: 'utf-8', timeout: 30_000 }).stdout;
const keepCommand = (message: string, side: string) => new RegExp(`(?:\\\\.|\\S)+ --keep ${side} \\w+`).exec(message)![0];
const showCommand = (message: string) => /git -C (?:\\.|\S)+ show (?:\\.|[^\s;])+/.exec(message)![0];
/** The numbered steps of a printed repair. */
const steps = (fix: string) => [...fix.matchAll(/\d\. (.+?)(?= \d\. |\. Or |$)/g)].map((m) => m[1]!);

describe.skipIf(process.platform === 'win32')('two computers that both changed a synced file (#3763)', () => {
  beforeAll(() => {
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "brain two's-")));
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

  for (const side of ['this-computer', 'other-computer'] as const) {
    test(`sync stops, says so until it is fixed, and the printed command keeps the version from ${side}`, () => {
      const { a, b } = pair();
      a.session('from A', '2026-12-02T10:00:00Z');
      expect(a.sync().status).toBe('ok');
      const published = onRemote(PROFILE);
      b.session('from B', '2026-12-03T10:00:00Z');
      const mine = b.read(PROFILE);

      for (const s of [b.sync(), b.once(), b.once()]) {
        expect(s.status).toBe('push_failed');
        for (const text of [s.message, s.printed]) {
          expect(text).toContain(`different versions of ${PROFILE}`);
          expect(text).toContain('--keep this-computer');
        }
        expect(b.read(PROFILE)).toBe(mine);
        expect(onRemote(PROFILE)).toBe(published);
      }
      expect(b.ok('gstack-brain-sync', ['--attention'])).toContain('another one changed the same synced file');
      expect(b.doctor()).toMatch(/^warn.*two computers changed developer-profile\.json/);

      const message = b.once().message;
      expect(b.shell(showCommand(message))).toBe(published);
      const done = b.shell(keepCommand(message, side));
      const [kept, other] = side === 'this-computer' ? [mine, published] : [published, mine];
      expect(b.read(PROFILE)).toBe(kept);
      expect(onRemote(PROFILE)).toBe(kept);
      expect(b.shell(showCommand(done))).toBe(other);

      expect(b.once().status).toBe('idle');
      expect(b.doctor()).toMatch(/^ok/);
      a.ok('gstack-brain-sync', ['--pull']);
      expect(a.read(PROFILE)).toBe(kept);
      a.session('A again', '2026-12-04T10:00:00Z');
      expect(a.sync().status).toBe('ok');
    });
  }

  test('several files at once: one choice settles them, and every decision from both computers is kept', () => {
    const { a, b } = pair();
    for (const m of [a, b]) {
      m.decide(`decision on ${m.name}`);
      m.session(`from ${m.name}`);
      m.write(JOURNEY, `# Journey\n\nrewritten on ${m.name}\n`);
    }
    expect(a.sync().status).toBe('ok');
    const s = b.sync();
    expect(s.message).toContain(`${JOURNEY}, ${PROFILE}`);
    b.shell(keepCommand(s.message, 'this-computer'));
    expect(onRemote(JOURNEY)).toContain('rewritten on b');
    expect(b.assignments()).toEqual(['seed', 'from b']);
    const ids = onRemote(LOG).split('\n').filter(Boolean).map((l) => JSON.parse(l).id).sort();
    expect(ids).toHaveLength(3);
    expect(JSON.parse(onRemote(SNAP)).map((d: { id: string }) => d.id).sort()).toEqual(ids);
  });

  test('a choice covers only the files the person was shown', () => {
    const { a, b } = pair();
    a.write(JOURNEY, '# Journey\n\nrewritten on A\n');
    expect(a.sync().status).toBe('ok');
    b.write(JOURNEY, '# Journey\n\nrewritten on B\n');
    const asked = b.sync().message;
    expect(asked).not.toContain(PROFILE);
    a.session('from A');
    expect(a.sync().status).toBe('ok');
    b.session('from B');
    const r = b.spawn('bash', ['-c', keepCommand(asked, 'other-computer')]);
    expect(r.status).toBe(1);
    expect(r.out).toContain(`${JOURNEY}, ${PROFILE}`);
    expect(b.assignments()).toEqual(['seed', 'from B']);
    b.shell(keepCommand(r.out, 'this-computer'));
    expect(b.once().status).toBe('idle');
  });

  test('a choice does not cover a newer version from the other computer', () => {
    const { a, b } = pair();
    a.session('from A');
    a.sync();
    b.session('from B');
    const asked = b.sync().message;
    a.session('A again', '2026-12-05T10:00:00Z');
    expect(a.sync().status).toBe('ok');
    const newest = onRemote(PROFILE);
    const r = b.spawn('bash', ['-c', keepCommand(asked, 'this-computer')]);
    expect(r.status).toBe(1);
    expect(onRemote(PROFILE)).toBe(newest);
    expect(b.shell(showCommand(r.out))).toBe(newest);
    b.shell(keepCommand(r.out, 'other-computer'));
    expect(b.read(PROFILE)).toBe(newest);
  });

  test('nothing is chosen while an edit the choice would touch is not saved in git', () => {
    const { a, b } = pair();
    for (const m of [a, b]) m.write(JOURNEY, `# Journey\n\nrewritten on ${m.name}\n`);
    a.session('from A');
    expect(a.sync().status).toBe('ok');
    const published = onRemote(JOURNEY);
    const asked = b.sync().message;
    const edit = `<<<<<<< HEAD\n${b.read(PROFILE)}`;
    b.write(PROFILE, edit);
    const r = b.spawn('bash', ['-c', keepCommand(asked, 'this-computer')]);
    expect(r.status).toBe(1);
    expect(r.out).toContain(`your latest edit to ${PROFILE} is not saved in git yet`);
    expect(b.read(PROFILE)).toBe(edit);
    expect(onRemote(JOURNEY)).toBe(published);
  });

  for (const side of ['this-computer', 'other-computer'] as const) {
    test(`a file the other computer deleted: keeping the version from ${side}`, () => {
      const { a, b } = pair();
      a.git('rm', '-q', JOURNEY);
      a.git('commit', '-qm', 'delete');
      expect(a.git('push', 'origin', 'HEAD').status).toBe(0);
      b.write(JOURNEY, '# Journey\n\nrewritten on B\n');
      const message = b.sync().message;
      expect(message).toContain(`it deleted ${JOURNEY}`);
      const done = b.shell(keepCommand(message, side));
      if (side === 'this-computer') {
        expect(onRemote(JOURNEY)).toContain('rewritten on B');
      } else {
        expect(onRemote(JOURNEY)).toBe('');
        expect(fs.existsSync(path.join(b.state, JOURNEY))).toBe(false);
        expect(b.shell(showCommand(done))).toContain('rewritten on B');
      }
    });
  }

  test('a choice killed before its merge was committed does not undo the other computer\'s changes', () => {
    const { a, b } = pair();
    for (const m of [a, b]) m.write(JOURNEY, `# Journey\n\nrewritten on ${m.name}\n`);
    a.session('from A');
    expect(a.sync().status).toBe('ok');
    const published = onRemote(PROFILE);
    const keep = keepCommand(b.sync().message, 'this-computer');
    b.ok('gstack-brain-sync', ['--skip-file', PROFILE]);
    b.git('merge', '--no-commit', 'origin/main');
    b.git('checkout', 'HEAD', '--', JOURNEY);
    for (let i = 0; i < 3 && b.spawn('bash', ['-c', keep]).status !== 0; i++) expect(onRemote(PROFILE)).toBe(published);
    expect(onRemote(PROFILE)).toBe(published);
    expect(b.read(PROFILE)).toBe(published);
    expect(onRemote(JOURNEY)).toContain('rewritten on b');
    expect(b.once().status).toBe('idle');
  });

  test('a decision log is never settled by choosing a side', () => {
    const { a, b } = pair();
    b.git('config', 'merge.jsonl-append.driver', 'false');
    a.decide('decision on A');
    expect(a.sync().status).toBe('ok');
    b.decide('decision on B');
    const mine = b.read(LOG);
    const s = b.sync();
    expect(s.message).toContain(LOG);
    expect(s.message).not.toContain('--keep');
    expect(b.run('gstack-brain-sync', ['--keep', 'other-computer', 'abcd1234']).status).toBe(1);
    expect(b.read(LOG)).toBe(mine);
  });

  for (const replaced of [true, false]) {
    test(`a ${replaced ? 'replaced' : 'current'} decision one computer redacted is removed from the other one and stays off the remote`, () => {
      const { a, b } = pair();
      const id = a.decide('private words');
      const next = replaced ? [JSON.stringify({ decision: 'the replacement', rationale: 'r', scope: 'repo', source: 'user' })] : [];
      if (replaced) a.ok('gstack-decision-log', ['--supersede', id, ...next]);
      expect(a.sync().status).toBe('ok');
      b.ok('gstack-brain-sync', ['--pull']);
      const torn = '{"id":"torn","decision":"half a li';
      b.write(LOG, `${b.read(LOG)}${torn}\n`);
      const before = b.read(LOG).split('\n');

      a.ok('gstack-decision-log', ['--redact', id]);
      a.ok('gstack-decision-log', ['--compact']);
      expect(a.sync().status).toBe('ok');
      expect(onRemote(LOG)).not.toContain('private words');
      b.decide('decision on B');
      const s = b.sync();
      expect(s.status).toBe('ok');
      for (const text of [s.message, s.printed]) expect(text).toContain(`removed the text of 1 redacted decision(s) from this computer: ${id}`);
      for (const rel of [LOG, SNAP]) for (const text of [b.read(rel), onRemote(rel)]) expect(text).not.toContain('private words');
      expect(b.read(LOG)).toBe(onRemote(LOG));
      const after = b.read(LOG).split('\n');
      expect(before.filter((l) => !l.includes('private words') && !after.includes(l))).toEqual([]);
      for (const text of ['seed decision', 'decision on B', ...(replaced ? ['the replacement'] : [])]) expect(onRemote(SNAP)).toContain(text);
      expect(b.once()).toMatchObject({ status: 'idle', printed: '' });

      a.ok('gstack-brain-sync', ['--pull']);
      a.decide('later decision on A');
      expect(a.sync().status).toBe('ok');
      expect(onRemote(LOG)).not.toContain('private words');
    });
  }

  test('a redacted decision also leaves the archive, and a copy an older computer pushed back leaves the remote', () => {
    const { a, b } = pair();
    const id = a.decide('private words');
    a.ok('gstack-decision-log', ['--supersede', id]);
    expect(a.sync().status).toBe('ok');
    b.ok('gstack-brain-sync', ['--pull']);
    const old = b.read(LOG);
    b.ok('gstack-decision-log', ['--compact']);
    expect(b.sync().status).toBe('ok');
    expect(onRemote(ARCHIVE)).toContain('private words');

    a.ok('gstack-brain-sync', ['--pull']);
    a.ok('gstack-decision-log', ['--redact', id]);
    b.decide('decision on B');
    expect(b.sync().status).toBe('ok');
    expect(a.sync().status).toBe('ok');
    for (const rel of [LOG, ARCHIVE]) for (const text of [a.read(rel), onRemote(rel)]) expect(text).not.toContain('private words');

    b.git('pull', '-q', '--ff-only', 'origin', 'main');
    b.write(LOG, b.read(LOG) + old);
    expect(b.git('commit', '-qam', 'an older gstack').status).toBe(0);
    expect(b.git('push', '-q', 'origin', 'HEAD').status).toBe(0);
    expect(onRemote(LOG)).toContain('private words');
    a.ok('gstack-brain-sync', ['--pull']);
    expect(a.once().status).toBe('ok');
    for (const text of [a.read(LOG), onRemote(LOG)]) {
      expect(text).not.toContain('private words');
      expect(text).toContain('decision on B');
    }
  });

  test('a merge that takes the other computer\'s snapshot whole leaves the redacted text out of it', () => {
    const { a, b } = pair();
    const id = a.decide('private words');
    a.decide('kept words – 0.5 "ünï"');
    expect(a.sync().status).toBe('ok');
    b.ok('gstack-decision-log', ['--redact', id]);
    expect(b.sync().status).toBe('ok');
    for (const rel of [LOG, SNAP]) for (const text of [b.read(rel), onRemote(rel)]) {
      expect(text).not.toContain('private words');
      expect(text).toContain('seed decision');
      expect(text).toContain('kept words – 0.5');
    }
  });

  test('a cleanup that stopped halfway is finished by the next sync, for any id', () => {
    const { a } = pair();
    const id = 'two\nlines\tid';
    a.ok('gstack-decision-log', [JSON.stringify({ id, decision: 'private words', rationale: 'r', scope: 'repo', source: 'user' })]);
    expect(a.sync().status).toBe('ok');
    const snapshot = a.read(SNAP);
    a.ok('gstack-decision-log', ['--redact', id]);
    a.ok('gstack-decision-log', ['--compact']);
    expect(a.once().status).toBe('ok');
    a.write(SNAP, snapshot);
    expect(a.git('commit', '-qam', 'cut short').status).toBe(0);
    expect(a.git('push', '-q', 'origin', 'HEAD').status).toBe(0);
    expect(onRemote(SNAP)).toContain('private words');
    expect(a.once()).toMatchObject({ status: 'ok' });
    for (const text of [a.read(SNAP), onRemote(SNAP)]) {
      expect(text).not.toContain('private words');
      expect(text).toContain('seed decision');
    }
  });

  test('while a compact holds the log, sync changes and pushes nothing, and the next one finishes', () => {
    const { a } = pair();
    const id = a.decide('private words');
    expect(a.sync().status).toBe('ok');
    a.ok('gstack-decision-log', ['--redact', id]);
    const [mine, pushed] = [a.read(LOG), onRemote(LOG)];
    a.write(`${LOG}.compact.lock`, '');
    expect(a.once()).toMatchObject({ status: 'error' });
    expect(a.read(LOG)).toBe(mine);
    expect(onRemote(LOG)).toBe(pushed);
    expect(fs.existsSync(path.join(a.state, `${LOG}.compact.lock`))).toBe(true);

    fs.rmSync(path.join(a.state, `${LOG}.compact.lock`));
    expect(a.once().status).toBe('ok');
    for (const rel of [LOG, SNAP]) expect(onRemote(rel)).not.toContain('private words');
    expect(fs.existsSync(path.join(a.state, `${LOG}.compact.lock`))).toBe(false);
  });

  test('a decision an older gstack redacted and compacted away: sync says so each time, and the documented steps settle it', () => {
    const { a, b } = pair();
    const seedId = JSON.parse(b.read(LOG).trim()).id as string;
    a.ok('gstack-decision-log', ['--redact', seedId]);
    a.ok('gstack-decision-log', ['--compact']);
    a.write(LOG, a.read(LOG).split('\n').filter((l) => !l.includes('"redact"')).join('\n'));
    a.decide('decision on A');
    expect(a.sync().status).toBe('ok');
    expect(onRemote(LOG)).not.toContain('seed decision');
    b.decide('decision on B');
    for (const s of [b.sync(), b.once()]) {
      expect(s.status).toBe('push_failed');
      expect(s.message).toContain(SNAP);
      expect(s.message).toContain('gbrain-sync-errors.md#two-computers');
      expect(s.message).not.toContain('--keep');
    }
    b.git('fetch', 'origin');
    b.git('merge', 'origin/main');
    b.write(LOG, b.read(LOG).split('\n').filter((l) => !l.includes(seedId) && !MARKS.test(l)).join('\n'));
    b.ok('gstack-decision-log', ['--rebuild-snapshot', 'acme-app']);
    b.git('add', '-f', LOG, SNAP);
    expect(b.git('commit', '--no-edit').status).toBe(0);
    expect(b.git('push', 'origin', 'HEAD').status).toBe(0);
    expect(b.once().status).toBe('idle');
    for (const text of ['decision on A', 'decision on B']) expect(onRemote(SNAP)).toContain(text);
    expect(onRemote(LOG)).not.toContain('seed decision');
  });

  test('a decision snapshot with conflict markers is rebuilt by the printed steps', () => {
    const { b } = pair();
    b.decide('decision on B');
    const good = b.read(SNAP);
    b.write(SNAP, `<<<<<<< HEAD\n${good}\n=======\n[]\n>>>>>>> origin/main\n`);
    const s = b.sync();
    expect(s.status).toBe('held');
    for (const step of steps(s.held[0]!.fixes[0]!)) b.shell(step);
    expect(JSON.parse(onRemote(SNAP))).toEqual(JSON.parse(good));
  });

  test('conflict markers an older sync committed are never pushed, and the printed steps repair them', () => {
    const { b } = pair();
    const good = b.read(PROFILE);
    const marked = good.replace('"seed"', '"seed"\n<<<<<<< HEAD\n=======\n>>>>>>> origin/main\n');
    b.write(PROFILE, marked);
    b.git('commit', '-qam', 'an older sync');
    b.decide('decision on B');
    for (const s of [b.sync(), b.once()]) {
      expect(s.status).toBe('held');
      expect(s.printed).toContain(`${PROFILE} is not valid JSON`);
      expect(onRemote(PROFILE)).toBe(good);
    }
    expect(b.run('gstack-developer-profile', ['--profile']).status).toBe(1);
    expect(b.doctor()).toMatch(/^warn.*developer-profile\.json holds git conflict markers/);
    for (const step of steps(b.once().held[0]!.fixes[0]!)) b.shell(step);
    expect(b.read(`${PROFILE}.broken`)).toBe(marked);
    expect(b.once().status).toBe('idle');
    expect(b.read(PROFILE)).toBe(good);
    expect(onRemote(PROFILE)).toBe(good);
    expect(onRemote(LOG)).toContain('decision on B');
    expect(b.doctor()).toMatch(/^ok/);
  });

  for (const [name, eol] of [['', '\n'], [' (Windows line ends)', '\r\n']] as const) {
    test(`a decision log with conflict markers is not synced; the printed steps keep every decision${name}`, () => {
      const { a, b } = pair();
      const seed = b.read(LOG);
      a.decide('decision on A');
      const fromA = a.read(LOG).slice(seed.length);
      b.decide('decision on B');
      const both = b.read(LOG);
      b.decide('later on B');
      const marked = `${seed}<<<<<<< HEAD\n${both.slice(seed.length)}||||||| base\n{"id":"base only"}\n=======\n${fromA}>>>>>>> origin/main\n${b.read(LOG).slice(both.length)}`;
      b.write(LOG, marked.replaceAll('\n', eol));
      const s = b.sync();
      expect(s.status).toBe('held');
      expect(onRemote(LOG)).toBe(seed);
      for (const step of steps(s.held[0]!.fixes[0]!)) b.shell(step);
      for (const rel of [LOG, SNAP]) for (const text of ['seed decision', 'decision on A', 'decision on B', 'later on B']) expect(onRemote(rel)).toContain(text);
      expect(onRemote(LOG)).not.toMatch(/^[<|=>]{7}/m);
      expect(onRemote(LOG)).not.toContain('base only');
    });
  }

  test('two readable versions that git combines into unreadable JSON are not published', () => {
    const { a, b } = pair();
    const list = (open: string, middle: string, close: string) => `{\n"a": ${open}\n0,\n1,\n2,\n3\n${middle}\n4,\n5,\n6,\n7\n${close}\n}\n`;
    a.write(PROFILE, list('[', ',', ']'));
    expect(a.sync().status).toBe('ok');
    b.ok('gstack-brain-sync', ['--pull']);
    a.write(PROFILE, list('[[', ',', ']]'));
    expect(a.sync().status).toBe('ok');
    const published = onRemote(PROFILE);
    b.write(PROFILE, list('[', '], "b": [', ']'));
    const mine = b.read(PROFILE);
    for (const m of [published, mine]) JSON.parse(m);
    const s = b.sync();
    expect(s.message).toContain(`different versions of ${PROFILE}`);
    expect(b.read(PROFILE)).toBe(mine);
    expect(onRemote(PROFILE)).toBe(published);
    b.shell(keepCommand(s.message, 'this-computer'));
    expect(onRemote(PROFILE)).toBe(mine);
  });
});
