/**
 * gbrain-sync integration tests.
 *
 * Covers the core cross-machine memory sync feature end-to-end:
 *   - bin/gstack-config gbrain keys (validation, isolation)
 *   - bin/gstack-brain-enqueue (atomicity, skip list, no-op gates)
 *   - bin/gstack-jsonl-merge (3-way, ts-sort, hash-fallback)
 *   - bin/gstack-brain-sync --once (drain, commit, push, secret-scan, skip-file)
 *   - bin/gstack-artifacts-init + --restore round-trip
 *   - bin/gstack-brain-uninstall preserves user data
 *   - env isolation (GSTACK_HOME never bleeds into real ~/.gstack/config.yaml)
 *
 * Runs each test against a temp GSTACK_HOME and a local bare git repo as
 * a fake remote. No live GitHub, no live GBrain.
 */

import { describe, test as _test, expect, beforeEach, afterEach } from 'bun:test';

// Boost timeout: brain-sync tests spawn git, network-ls-remote, and 10-way
// parallel processes — 5s default is too tight.
const test = (name: string, fn: any) => _test(name, fn, 30000);
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawnSync } from 'child_process';
import { canRevokeWrites } from './helpers/fs-caps';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');

let tmpHome: string;
let bareRemote: string;

function run(argv: string[], opts: { env?: Record<string, string>; input?: string } = {}) {
  const bin = argv[0];
  const full = bin.startsWith('/') ? bin : path.join(BIN, bin);
  const res = spawnSync(full, argv.slice(1), {
    // HOME is overridden too: gstack-artifacts-init writes
    // $HOME/.gstack-artifacts-remote.txt (plain $HOME, not GSTACK_HOME), so
    // without this every free-suite run clobbers the operator's real
    // artifacts-remote pointer. Keep it inside tmpHome, which afterEach removes.
    env: { ...process.env, HOME: tmpHome, GSTACK_HOME: tmpHome, ...(opts.env || {}) },
    encoding: 'utf-8',
    input: opts.input,
    cwd: ROOT,
    timeout: 30_000,
  });
  return { stdout: res.stdout || '', stderr: res.stderr || '', status: res.status ?? -1 };
}

function git(args: string[], cwd?: string) {
  const res = spawnSync('git', args, { cwd: cwd || tmpHome, encoding: 'utf-8', timeout: 30_000 });
  return { stdout: res.stdout || '', stderr: res.stderr || '', status: res.status ?? -1 };
}

// ---- spool helpers (maildir-style queue: one FILE per record) ----
// Writers create <epoch>-<pid>-<uniq>.json under .brain-queue.d/ via tmp +
// atomic rename; the drain deletes exactly the files it snapshotted. The
// legacy single-file .brain-queue.jsonl exists only as a migration source.
const spoolDir = () => path.join(tmpHome, '.brain-queue.d');
const spoolFiles = () =>
  fs.existsSync(spoolDir())
    ? fs.readdirSync(spoolDir()).filter((f) => f.endsWith('.json')).sort()
    : [];
const spoolText = () =>
  spoolFiles()
    .map((f) => fs.readFileSync(path.join(spoolDir(), f), 'utf-8'))
    .join('');
let spoolSeq = 0;
function seedSpool(record: string): string {
  fs.mkdirSync(spoolDir(), { recursive: true });
  spoolSeq += 1;
  const name = `${Math.floor(Date.now() / 1000)}-${process.pid}-t${spoolSeq}.json`;
  fs.writeFileSync(path.join(spoolDir(), name), record.endsWith('\n') ? record : record + '\n');
  return name;
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-sync-home-'));
  bareRemote = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-sync-remote-'));
  spawnSync('git', ['init', '--bare', '-q', '-b', 'main', bareRemote], { timeout: 30_000 });
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(bareRemote, { recursive: true, force: true });
  // Clean up any remote-helper file init may have written. run() now pins
  // HOME to tmpHome so these land inside the removed temp dir, but scrub the
  // real home too as defense in depth — and cover BOTH the legacy brain-remote
  // name and the current artifacts-remote name (init writes the latter).
  for (const name of ['.gstack-brain-remote.txt', '.gstack-artifacts-remote.txt']) {
    const remoteFile = path.join(os.homedir(), name);
    // Only remove if it points at OUR bare remote (don't clobber a real user file).
    try {
      const contents = fs.readFileSync(remoteFile, 'utf-8').trim();
      if (contents === bareRemote) fs.unlinkSync(remoteFile);
    } catch {}
  }
});

// ---------------------------------------------------------------
// Config key validation + env isolation
// ---------------------------------------------------------------
describe('gstack-config gbrain keys', () => {
  test('default artifacts_sync_mode is off', () => {
    const r = run(['gstack-config', 'get', 'artifacts_sync_mode']);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('off');
  });

  test('default artifacts_sync_mode_prompted is false', () => {
    const r = run(['gstack-config', 'get', 'artifacts_sync_mode_prompted']);
    expect(r.stdout.trim()).toBe('false');
  });

  test('accepts full / artifacts-only / off', () => {
    for (const val of ['full', 'artifacts-only', 'off']) {
      const set = run(['gstack-config', 'set', 'artifacts_sync_mode', val]);
      expect(set.status).toBe(0);
      const get = run(['gstack-config', 'get', 'artifacts_sync_mode']);
      expect(get.stdout.trim()).toBe(val);
    }
  });

  test('invalid artifacts_sync_mode value warns + defaults', () => {
    const r = run(['gstack-config', 'set', 'artifacts_sync_mode', 'bogus']);
    expect(r.stderr).toContain('not recognized');
    const get = run(['gstack-config', 'get', 'artifacts_sync_mode']);
    expect(get.stdout.trim()).toBe('off');
  });

  test('GSTACK_HOME overrides real config dir', () => {
    // Real ~/.gstack/config.yaml must not change, regardless of what it
    // already contains on the developer's machine.
    const realConfig = path.join(os.homedir(), '.gstack', 'config.yaml');
    const before = fs.existsSync(realConfig) ? fs.readFileSync(realConfig, 'utf-8') : null;

    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);

    // The override actually took effect — temp config got the new value.
    const tempConfig = fs.readFileSync(path.join(tmpHome, 'config.yaml'), 'utf-8');
    expect(tempConfig).toContain('artifacts_sync_mode: full');

    // Real ~/.gstack/config.yaml must not be touched.
    const after = fs.existsSync(realConfig) ? fs.readFileSync(realConfig, 'utf-8') : null;
    expect(after).toBe(before);
  });
});

// ---------------------------------------------------------------
// Enqueue behavior
// ---------------------------------------------------------------
describe('gstack-brain-enqueue', () => {
  test('no-op when feature not initialized', () => {
    const r = run(['gstack-brain-enqueue', 'projects/foo/learnings.jsonl']);
    expect(r.status).toBe(0);
    expect(fs.existsSync(spoolDir())).toBe(false);
    expect(fs.existsSync(path.join(tmpHome, '.brain-queue.jsonl'))).toBe(false);
  });

  test('no-op when mode is off (even if .git exists)', () => {
    fs.mkdirSync(path.join(tmpHome, '.git'), { recursive: true });
    const r = run(['gstack-brain-enqueue', 'projects/foo/learnings.jsonl']);
    expect(r.status).toBe(0);
    expect(fs.existsSync(spoolDir())).toBe(false);
  });

  test('enqueues one spool file when mode is full and .git exists', () => {
    fs.mkdirSync(path.join(tmpHome, '.git'), { recursive: true });
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    run(['gstack-brain-enqueue', 'projects/foo/learnings.jsonl']);
    const files = spoolFiles();
    expect(files.length).toBe(1);
    // Sortable maildir name: <epoch>-<pid>-<uniq>.json.
    expect(files[0]).toMatch(/^\d+-\d+-\d+\.json$/);
    const obj = JSON.parse(fs.readFileSync(path.join(spoolDir(), files[0]), 'utf-8').trim());
    expect(obj.file).toBe('projects/foo/learnings.jsonl');
    expect(obj.ts).toBeTruthy();
    // No tmp-file droppings left behind.
    expect(fs.readdirSync(spoolDir()).filter((f) => f.startsWith('.tmp-')).length).toBe(0);
  });

  test('skip list honored', () => {
    fs.mkdirSync(path.join(tmpHome, '.git'), { recursive: true });
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    fs.writeFileSync(path.join(tmpHome, '.brain-skip.txt'), 'projects/foo/secret.jsonl\n');
    run(['gstack-brain-enqueue', 'projects/foo/secret.jsonl']);
    run(['gstack-brain-enqueue', 'projects/foo/ok.jsonl']);
    expect(spoolText()).not.toContain('secret.jsonl');
    expect(spoolText()).toContain('ok.jsonl');
  });

  test('concurrent enqueues all land (one spool file per record)', async () => {
    fs.mkdirSync(path.join(tmpHome, '.git'), { recursive: true });
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    const procs = [];
    for (let i = 0; i < 10; i++) {
      procs.push(new Promise<void>((resolve) => {
        const r = spawnSync(path.join(BIN, 'gstack-brain-enqueue'), [`file-${i}.jsonl`], {
          env: { ...process.env, GSTACK_HOME: tmpHome },
          encoding: 'utf-8',
          timeout: 30_000,
        });
        resolve();
      }));
    }
    await Promise.all(procs);
    expect(spoolFiles().length).toBe(10);
    for (let i = 0; i < 10; i++) {
      expect(spoolText()).toContain(`file-${i}.jsonl`);
    }
  });

  test('no args does not crash', () => {
    const r = run(['gstack-brain-enqueue']);
    expect(r.status).toBe(0);
  });
});

// ---------------------------------------------------------------
// JSONL merge driver
// ---------------------------------------------------------------
describe('gstack-jsonl-merge', () => {
  test('3-way merge dedups + sorts by ts', () => {
    const base = path.join(tmpHome, 'base.jsonl');
    const ours = path.join(tmpHome, 'ours.jsonl');
    const theirs = path.join(tmpHome, 'theirs.jsonl');
    fs.writeFileSync(base, '');
    fs.writeFileSync(ours, '{"x":1,"ts":"2026-01-01T10:00:00Z"}\n{"x":2,"ts":"2026-01-01T11:00:00Z"}\n');
    fs.writeFileSync(theirs, '{"x":3,"ts":"2026-01-01T09:00:00Z"}\n{"x":2,"ts":"2026-01-01T11:00:00Z"}\n');
    const r = run([path.join(BIN, 'gstack-jsonl-merge'), base, ours, theirs]);
    expect(r.status).toBe(0);
    const lines = fs.readFileSync(ours, 'utf-8').trim().split('\n');
    expect(lines.length).toBe(3);
    expect(lines[0]).toContain('"x":3');  // earliest ts
    expect(lines[2]).toContain('"x":2');  // latest ts
  });

  test('falls back to hash order for lines without ts', () => {
    const base = path.join(tmpHome, 'base.jsonl');
    const ours = path.join(tmpHome, 'ours.jsonl');
    const theirs = path.join(tmpHome, 'theirs.jsonl');
    fs.writeFileSync(base, '');
    fs.writeFileSync(ours, '{"a":1}\n{"a":2}\n');
    fs.writeFileSync(theirs, '{"a":3}\n{"a":2}\n');
    run([path.join(BIN, 'gstack-jsonl-merge'), base, ours, theirs]);
    const lines = fs.readFileSync(ours, 'utf-8').trim().split('\n');
    expect(lines.length).toBe(3);
    // Order is deterministic (sha256 of each line).
    const again = spawnSync(path.join(BIN, 'gstack-jsonl-merge'), [base, ours, theirs], { timeout: 30_000 });
    // (re-running doesn't change the order since same input → same output)
  });
});

// ---------------------------------------------------------------
// Init + sync + restore round-trip
// ---------------------------------------------------------------
describe('init + sync + restore round-trip', () => {
  test('init creates canonical files + registers drivers', () => {
    const r = run(['gstack-artifacts-init', '--remote', bareRemote]);
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(tmpHome, '.git'))).toBe(true);
    expect(fs.existsSync(path.join(tmpHome, '.gitignore'))).toBe(true);
    expect(fs.existsSync(path.join(tmpHome, '.brain-allowlist'))).toBe(true);
    expect(fs.existsSync(path.join(tmpHome, '.brain-privacy-map.json'))).toBe(true);
    expect(fs.existsSync(path.join(tmpHome, '.gitattributes'))).toBe(true);
    expect(fs.existsSync(path.join(tmpHome, '.git/hooks/pre-commit'))).toBe(true);
    // Merge driver registered in local git config.
    const cfg = git(['config', '--get', 'merge.jsonl-append.driver']);
    expect(cfg.stdout).toContain('gstack-jsonl-merge');
  });

  test('the pre-commit hook init and restore write catches a JSON auth header with a Bearer prefix', () => {
    for (const bin of ['gstack-artifacts-init', 'gstack-brain-restore']) {
      const src = fs.readFileSync(path.join(BIN, bin), 'utf-8');
      expect(src).toContain('cp "$SCRIPT_DIR/gstack-brain-secret-scan.py" "$(dirname "$HOOK")/gstack-brain-secret-scan.py"');
      expect(src).toContain('SCAN="$(dirname "$0")/gstack-brain-secret-scan.py"');
    }
    const scanner = fs.readFileSync(path.join(BIN, 'gstack-brain-secret-scan.py'), 'utf-8');
    expect(scanner).toContain('(Bearer |Basic |Token )?[A-Za-z0-9_./+=-]{16,}');
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    const token = ['Bearer ', 'abcd', 'efgh', 'ijkl', 'mnop', 'qrst'].join('');
    fs.writeFileSync(path.join(tmpHome, 'projects/p/headers.json'), `{"authorization": "${token}"}\n`);
    git(['add', '-f', 'projects/p/headers.json']);
    const r = git(['commit', '-q', '-m', 'manual commit']);
    expect(r.status).not.toBe(0);
    expect(git(['log', '--oneline']).stdout).not.toContain('manual commit');
  });

  test('the pre-commit hook init and restore write holds a Stripe live key (brain-sync scan families)', () => {
    const stripe = JSON.stringify({ leaked: 'sk_' + 'live_' + 'Q7d2Lm9Xr4Tb8Vn1Kp3Wz6Hc' }) + '\n';
    const commitRefused = (home: string) => {
      expect(fs.readFileSync(path.join(home, '.git/hooks/gstack-brain-secret-scan.py'), 'utf-8'))
        .toBe(fs.readFileSync(path.join(BIN, 'gstack-brain-secret-scan.py'), 'utf-8'));
      fs.mkdirSync(path.join(home, 'projects', 'p'), { recursive: true });
      fs.writeFileSync(path.join(home, 'projects/p/learnings.jsonl'), stripe);
      git(['add', '-f', 'projects/p/learnings.jsonl'], home);
      const r = git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'manual commit'], home);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('stripe-live-key');
      expect(git(['log', '--oneline'], home).stdout).not.toContain('manual commit');
    };
    expect(run(['gstack-artifacts-init', '--remote', bareRemote]).status).toBe(0);
    commitRefused(tmpHome);
    const machineB = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-machineB-'));
    try {
      expect(run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
      commitRefused(machineB);
    } finally {
      fs.rmSync(machineB, { recursive: true, force: true });
    }
  });

  test('the pre-commit hook init and restore write refuses an AWS key in a binary file (GST-2292)', () => {
    const body = Buffer.from('\0' + 'AKIA' + 'ABCDEFGHIJKLMNOP' + '\n', 'latin1');
    const commitRefused = (home: string) => {
      fs.mkdirSync(path.join(home, 'projects/p/ceo-plans'), { recursive: true });
      fs.writeFileSync(path.join(home, 'projects/p/ceo-plans/note.md'), body);
      git(['add', '-f', 'projects/p/ceo-plans/note.md'], home);
      const r = git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'manual commit'], home);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('aws-access-key');
    };
    expect(run(['gstack-artifacts-init', '--remote', bareRemote]).status).toBe(0);
    commitRefused(tmpHome);
    const machineB = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-machineB-'));
    try {
      expect(run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
      commitRefused(machineB);
    } finally {
      fs.rmSync(machineB, { recursive: true, force: true });
    }
  });

  test('the scanner flags a binary section it was not given the bytes of', () => {
    const textDiff = path.join(tmpHome, 'text.diff');
    const scan = (diff: string) => {
      fs.writeFileSync(textDiff, diff);
      return spawnSync('python3', [path.join(BIN, 'gstack-brain-secret-scan.py'), 'gate', '-', textDiff], { input: diff.replace(/^Binary files .*$|^GIT binary patch$/gm, ''), encoding: 'utf-8', timeout: 30_000 });
    };
    const header = 'diff --git a/n.md b/n.md\nnew file mode 100644\nindex 0000000..1111111\n';
    for (const tail of ['Binary files /dev/null and b/n.md differ\n', 'GIT binary patch\nliteral 3\nKcmZ?wFaQ7m\n\n']) {
      const r = scan(header + tail);
      expect(r.status).toBe(3);
      expect(r.stdout.trim()).toBe('binary-not-scanned');
    }
    const text = scan(header + '--- /dev/null\n+++ b/n.md\n@@ -0,0 +1 @@\n+Binary files are mentioned here\n');
    expect(text.status).toBe(0);
  });

  // GST-2292 audit: the hook keeps scanning the plain diff main scanned (the
  // user's diff.context and textconv drivers apply) beside the --text reading.
  for (const [name, setup, body] of [
    ['an AWS key on a context line that diff.context 5 shows', (home: string) => {
      fs.writeFileSync(path.join(home, 'projects/p/ceo-plans/note.md'), '  AKIA' + 'ABCDEFGHIJKLMNOP\n1\n2\n3\nbefore\n');
      git(['add', '-f', 'projects/p/ceo-plans/note.md'], home);
      expect(git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '--no-verify', '-m', 'baseline'], home).status).toBe(0);
      git(['config', 'diff.context', '5'], home);
    }, '  AKIA' + 'ABCDEFGHIJKLMNOP\n1\n2\n3\nafter\n'],
    ['an AWS key that only a textconv driver decodes', (home: string) => {
      fs.writeFileSync(path.join(home, '.git/info/attributes'), 'projects/p/ceo-plans/note.md diff=audit\n');
      git(['config', 'diff.audit.textconv', 'base64 -d'], home);
    }, Buffer.from('AKIA' + 'ABCDEFGHIJKLMNOP\n').toString('base64') + '\n'],
  ] as [string, (home: string) => void, string][]) {
    test(`the pre-commit hook refuses ${name}`, () => {
      expect(run(['gstack-artifacts-init', '--remote', bareRemote]).status).toBe(0);
      fs.mkdirSync(path.join(tmpHome, 'projects/p/ceo-plans'), { recursive: true });
      fs.mkdirSync(path.join(tmpHome, '.git/info'), { recursive: true });
      setup(tmpHome);
      fs.writeFileSync(path.join(tmpHome, 'projects/p/ceo-plans/note.md'), body);
      git(['add', '-f', 'projects/p/ceo-plans/note.md']);
      const r = git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'manual commit']);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('aws-access-key');
    });
  }

  test('the pre-commit hook fails closed when its scanner is missing or fails', () => {
    expect(run(['gstack-artifacts-init', '--remote', bareRemote]).status).toBe(0);
    const hook = path.join(tmpHome, '.git/hooks/pre-commit');
    const original = fs.readFileSync(hook, 'utf-8');
    expect(original).toMatch(/^SCAN=.*$/m);
    const failingScanner = path.join(tmpHome, '.git', 'failing-scan.py');
    fs.writeFileSync(failingScanner, 'import sys\nsys.stdin.read()\nsys.exit(1)\n');
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"insight":"nothing secret"}\n');
    git(['add', '-f', 'projects/p/learnings.jsonl']);
    for (const [scan, message] of [
      [path.join(tmpHome, 'no-such-scanner.py'), 'secret scanner'],
      [failingScanner, 'secret scan failed (exit 1)'],
    ] as [string, string][]) {
      fs.writeFileSync(hook, original.replace(/^SCAN=.*$/m, `SCAN='${scan}'`));
      const r = git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'manual commit']);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(message);
      expect(git(['log', '--oneline']).stdout).not.toContain('manual commit');
    }
  });

  test('the pre-commit hook keeps scanning after the gstack install that wrote it is deleted', () => {
    const install = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-install-'));
    try {
      fs.cpSync(BIN, path.join(install, 'bin'), { recursive: true });
      expect(run([path.join(install, 'bin', 'gstack-artifacts-init'), '--remote', bareRemote]).status).toBe(0);
    } finally {
      fs.rmSync(install, { recursive: true, force: true });
    }
    const file = path.join(tmpHome, 'projects/p/learnings.jsonl');
    const commit = () => {
      git(['add', '-f', 'projects/p/learnings.jsonl']);
      return git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'manual commit']);
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"insight":"nothing secret"}\n');
    expect(commit().status).toBe(0);
    fs.appendFileSync(file, JSON.stringify({ leaked: 'sk_' + 'live_' + 'Q7d2Lm9Xr4Tb8Vn1Kp3Wz6Hc' }) + '\n');
    const r = commit();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('stripe-live-key');
  });

  test('refuses init on different remote', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    const otherRemote = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-other-'));
    spawnSync('git', ['init', '--bare', '-q', '-b', 'main', otherRemote], { timeout: 30_000 });
    const r = run(['gstack-artifacts-init', '--remote', otherRemote]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('already a git repo pointing at');
    fs.rmSync(otherRemote, { recursive: true, force: true });
  });

  test('full sync: init → enqueue → --once → commit pushed', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'),
      '{"skill":"x","insight":"y","ts":"2026-04-22T10:00:00Z"}\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    const r = run(['gstack-brain-sync', '--once']);
    expect(r.status).toBe(0);
    // Check the remote got the commit.
    const log = spawnSync('git', ['--git-dir=' + bareRemote, 'log', '--oneline'], { encoding: 'utf-8', timeout: 30_000 });
    expect(log.stdout).toMatch(/sync: 1 file/);
  });

  test('staged transcript pages stay queued without transcript consent; other classes still push', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'),
      '{"skill":"x","insight":"y","ts":"2026-04-22T10:00:00Z"}\n');
    const page = 'transcripts/run-1-1/session.md';
    fs.mkdirSync(path.join(tmpHome, 'transcripts', 'run-1-1'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, page), '# Session\n\nhello\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    run(['gstack-brain-enqueue', page]);
    const remoteFiles = () =>
      spawnSync('git', ['--git-dir=' + bareRemote, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf-8', timeout: 30_000 }).stdout;

    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    expect(remoteFiles()).toContain('projects/p/learnings.jsonl');
    expect(remoteFiles()).not.toContain(page);
    expect(spoolText()).toContain(page);
    expect(fs.existsSync(path.join(tmpHome, page))).toBe(true);

    // A stored off or legacy value is not consent either.
    for (const value of ['off', 'A']) {
      fs.appendFileSync(path.join(tmpHome, 'config.yaml'), `transcript_ingest_mode: ${value}\n`);
      expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
      expect(remoteFiles()).not.toContain(page);
    }

    expect(run(['gstack-config', 'set', 'transcript_ingest_mode', 'recent']).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    expect(remoteFiles()).toContain(page);
    expect(spoolText()).not.toContain(page);
  });

  test('restore round-trip: writes on machine A visible on machine B', () => {
    // Machine A.
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    fs.mkdirSync(path.join(tmpHome, 'projects', 'myproj'), { recursive: true });
    const aLearning = '{"skill":"x","insight":"machine A wisdom","ts":"2026-04-22T10:00:00Z"}\n';
    fs.writeFileSync(path.join(tmpHome, 'projects/myproj/learnings.jsonl'), aLearning);
    run(['gstack-brain-enqueue', 'projects/myproj/learnings.jsonl']);
    run(['gstack-brain-sync', '--once']);

    // Machine B (new temp home).
    const machineB = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-machineB-'));
    const r = run(['gstack-brain-restore', bareRemote], {
      env: { GSTACK_HOME: machineB },
    });
    expect(r.status).toBe(0);
    const restored = fs.readFileSync(path.join(machineB, 'projects/myproj/learnings.jsonl'), 'utf-8');
    expect(restored).toContain('machine A wisdom');
    // Merge drivers re-registered on B.
    const cfg = spawnSync('git', ['-C', machineB, 'config', '--get', 'merge.jsonl-append.driver'], { encoding: 'utf-8', timeout: 30_000 });
    expect(cfg.stdout).toContain('gstack-jsonl-merge');
    fs.rmSync(machineB, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------
// Secret scan: all regex families block
// ---------------------------------------------------------------
describe('gstack-brain-sync secret scan', () => {
  const SECRETS: [string, string][] = [
    ['aws-access-key', 'AKIAABCDEFGHIJKLMNOP'],
    ['github-token-ghp', 'ghp_abcdefghij1234567890abcdef1234567890'],
    ['github-token-github-pat', 'github_pat_11ABCDEFG1234567890_abcdef'],
    ['openai-key', 'sk-abcdefghij1234567890abcdef1234567890'],
    ['pem-block', '-----BEGIN PRIVATE KEY-----'],
    ['jwt', 'eyJ0eXAiOiJKV1QiLCJh.eyJzdWIiOiIxMjM0NTY3.SflKxwRJSMeKKF30oGTbU'],
    ['bearer-json', '"authorization":"Bearer abcdef1234567890abcdef1234567890"'],
    // GST-2196: redact-engine rates these HIGH; the scanner used to push them.
    ['stripe-live-key', 'sk_' + 'live_' + 'Q7d2Lm9Xr4Tb8Vn1Kp3Wz6Hc'],
    ['slack-token', 'xox' + 'b-' + '2384710293-4829103847-Zr8Qm2Lx7Vn4Tb'],
    ['db-url-password', 'DATABASE_URL=postgres://app:' + 'Vq8zR2' + 'mLp7@db.internal.example.com:5432/prod'],
    ['npm-token', 'npm_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'],
  ];

  for (const [name, content] of SECRETS) {
    test(`blocks ${name}`, () => {
      run(['gstack-artifacts-init', '--remote', bareRemote]);
      run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
      fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
      fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'),
        `{"leaked":"${content}"}\n`);
      run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
      const r = run(['gstack-brain-sync', '--once']);
      expect(r.status).toBe(0);  // exits clean even when blocked
      // No new commit should have been created.
      const log = git(['log', '--oneline']);
      expect(log.stdout.split('\n').filter(Boolean).length).toBeLessThanOrEqual(3);
      // The flagged file is held back on its own (status held, not blocked):
      // named with its scanner rule, never the matched text, and still queued.
      const raw = fs.readFileSync(path.join(tmpHome, '.brain-sync-status.json'), 'utf-8');
      const status = JSON.parse(raw);
      expect(status.status).toBe('held');
      expect(status.held_count).toBe(1);
      expect(status.held.map((h: any) => h.path)).toEqual(['projects/p/learnings.jsonl']);
      expect(raw).not.toContain(content.slice(0, 12));
      expect(spoolText()).toContain('projects/p/learnings.jsonl');
    });
  }

  // GST-2263: a hand-written row can hide a secret behind JSON escapes. The
  // scan decodes JSON string values and scans them as well as the raw line.
  const ESCAPED: [string, string][] = [
    ['a \\u-escaped Stripe live key', '{"note":"sk_' + 'live_' + '\\u0051' + '7d2Lm9Xr4Tb8Vn1Kp3Wz6Hc"}'],
    ['an auth header inside an escaped JSON string', '{"headers":"{\\"authorization\\": \\"Bearer ' + 'abcdef1234567890' + 'abcdef1234567890\\"}"}'],
    ['an auth header whose key is \\u-escaped', '{"\\u0061uthorization":"Bearer ' + 'abcdef1234567890' + 'abcdef1234567890"}'],
    ['an auth header whose Bearer prefix is \\u-escaped', '{"authorization":"\\u0042earer ' + 'abcdef1234567890' + 'abcdef1234567890"}'],
  ];
  for (const [name, row] of ESCAPED) {
    test(`holds ${name}`, () => {
      run(['gstack-artifacts-init', '--remote', bareRemote]);
      run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
      fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
      fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), row + '\n');
      run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
      expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
      const status = JSON.parse(fs.readFileSync(path.join(tmpHome, '.brain-sync-status.json'), 'utf-8'));
      expect(status.status).toBe('held');
      expect(status.held.map((h: any) => h.path)).toEqual(['projects/p/learnings.jsonl']);
      expect(spoolText()).toContain('projects/p/learnings.jsonl');
    });
  }

  // GST-2263 audit: the scan reads the same diff lines main reads, context and
  // headers included, so a secret that only lines up across an unchanged line
  // or sits in a file name is still held.
  test('a key renamed to authorization above an unchanged Bearer value is held', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    const rel = 'projects/p/ceo-plans/headers.md';
    fs.mkdirSync(path.join(tmpHome, 'projects/p/ceo-plans'), { recursive: true });
    const value = '  "Bearer ' + 'abcdef1234567890' + 'abcdef1234567890"\n';
    fs.writeFileSync(path.join(tmpHome, rel), '{\n  "note":\n' + value + '}\n');
    run(['gstack-brain-enqueue', rel]);
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    const statusJson = () => JSON.parse(fs.readFileSync(path.join(tmpHome, '.brain-sync-status.json'), 'utf-8'));
    expect(statusJson().held_count ?? 0).toBe(0);

    fs.writeFileSync(path.join(tmpHome, rel), '{\n  "authorization":\n' + value + '}\n');
    run(['gstack-brain-enqueue', rel]);
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    expect(statusJson().status).toBe('held');
    expect(statusJson().held.map((h: any) => h.path)).toEqual([rel]);
  });

  // GST-2292: git prints "Binary files ... differ" for a file with a NUL byte
  // instead of its bytes, so the scan has to read the bytes some other way.
  function syncFile(rel: string, body: string | Buffer, env?: Record<string, string>) {
    fs.mkdirSync(path.dirname(path.join(tmpHome, rel)), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, rel), body);
    run(['gstack-brain-enqueue', rel]);
    expect(run(['gstack-brain-sync', '--once'], { env }).status).toBe(0);
    return JSON.parse(fs.readFileSync(path.join(tmpHome, '.brain-sync-status.json'), 'utf-8'));
  }
  const remoteFiles = () =>
    spawnSync('git', ['--git-dir=' + bareRemote, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf-8', timeout: 30_000 }).stdout;
  const AWS_KEY = 'AKIA' + 'ABCDEFGHIJKLMNOP';
  const BINARY_CASES: [string, Buffer][] = [
    ['a NUL byte', Buffer.from('\0' + AWS_KEY + '\n', 'latin1')],
    ['UTF-16LE text', Buffer.from('note ' + AWS_KEY + '\n', 'utf16le')],
    ['UTF-16BE text', Buffer.from('note ' + AWS_KEY + '\n', 'utf16le').swap16()],
  ];
  for (const [name, body] of BINARY_CASES) {
    test(`an AWS key in a file git calls binary (${name}) is held`, () => {
      run(['gstack-artifacts-init', '--remote', bareRemote]);
      run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
      const rel = 'projects/p/ceo-plans/note.md';
      const status = syncFile(rel, body);
      expect(status.status).toBe('held');
      expect(status.held.map((h: any) => h.path)).toEqual([rel]);
      expect(remoteFiles()).not.toContain(rel);
    });
  }

  test('an AWS key added to a clean binary file that already synced is held', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    const rel = 'projects/p/ceo-plans/note.md';
    const clean = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0xff, 0x00, 0x10]);
    const first = syncFile(rel, clean);
    expect(first.held_count ?? 0).toBe(0);
    expect(remoteFiles()).toContain(rel);
    const second = syncFile(rel, Buffer.concat([clean, Buffer.from('\n' + AWS_KEY + '\0', 'latin1')]));
    expect(second.status).toBe('held');
    expect(second.held.map((h: any) => h.path)).toEqual([rel]);
    const shown = spawnSync('git', ['--git-dir=' + bareRemote, 'show', 'main:' + rel], { timeout: 30_000 }).stdout as Buffer;
    expect(shown.toString('latin1')).not.toContain(AWS_KEY);
  });

  test('a Bearer value added under an unchanged authorization key is held', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    const rel = 'projects/p/ceo-plans/headers.md';
    const first = syncFile(rel, '{\n  "authorization":\n}\n');
    expect(first.held_count ?? 0).toBe(0);
    const value = '  "Bearer ' + 'abcdef1234567890' + 'abcdef1234567890"\n';
    const second = syncFile(rel, '{\n  "authorization":\n' + value + '}\n');
    expect(second.status).toBe('held');
    expect(second.held.map((h: any) => h.path)).toEqual([rel]);
  });

  test('a Bearer value added under an unchanged authorization key in UTF-16 text is held', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    const rel = 'projects/p/ceo-plans/headers.md';
    const first = syncFile(rel, Buffer.from('{\n  "authorization":\n}\n', 'utf16le'));
    expect(first.held_count ?? 0).toBe(0);
    const value = '  "Bearer ' + 'abcdef1234567890' + 'abcdef1234567890"\n';
    const second = syncFile(rel, Buffer.from('{\n  "authorization":\n' + value + '}\n', 'utf16le'));
    expect(second.status).toBe('held');
    expect(second.held.map((h: any) => h.path)).toEqual([rel]);
  });

  test('a Bearer value added under an unchanged authorization key is held when git diff.context is 0', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'diff.context', GIT_CONFIG_VALUE_0: '0' };
    const rel = 'projects/p/ceo-plans/headers.md';
    const first = syncFile(rel, '{\n  "authorization":\n}\n', env);
    expect(first.held_count ?? 0).toBe(0);
    const value = '  "Bearer ' + 'abcdef1234567890' + 'abcdef1234567890"\n';
    const second = syncFile(rel, '{\n  "authorization":\n' + value + '}\n', env);
    expect(second.status).toBe('held');
    expect(second.held.map((h: any) => h.path)).toEqual([rel]);
  });

  // GST-2292 audit: the scan keeps main's plain diff as one reading, so a
  // larger diff.context or a textconv driver still shows it what main saw.
  test('an AWS key on an unchanged line that the user\'s diff.context 5 shows is held', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    const rel = 'projects/p/ceo-plans/note.md';
    fs.mkdirSync(path.join(tmpHome, 'projects/p/ceo-plans'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, rel), '  ' + AWS_KEY + '\n1\n2\n3\nbefore\n');
    git(['add', '-f', rel]);
    expect(git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '--no-verify', '-m', 'baseline']).status).toBe(0);
    git(['config', 'diff.context', '5']);
    const status = syncFile(rel, '  ' + AWS_KEY + '\n1\n2\n3\nafter\n');
    expect(status.status).toBe('held');
    expect(status.held.map((h: any) => h.path)).toEqual([rel]);
  });

  test('a \\u-escaped AWS key in a UTF-16 JSON file is held', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    const rel = 'projects/p/ceo-plans/note.md';
    const status = syncFile(rel, Buffer.from('{"k":"\\u0041KIA' + 'ABCDEFGHIJKLMNOP"}\n', 'utf16le'));
    expect(status.status).toBe('held');
    expect(status.held.map((h: any) => h.path)).toEqual([rel]);
    expect(remoteFiles()).not.toContain(rel);
  });

  test('the scan files that hold staged bytes are private to the user', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    const shimDir = path.join(tmpHome, 'shim');
    const modes = path.join(tmpHome, 'scan-modes.txt');
    fs.mkdirSync(shimDir, { recursive: true });
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8', timeout: 30_000 }).stdout.trim();
    fs.writeFileSync(path.join(shimDir, 'git'), `#!/bin/sh\n"${realGit}" "$@"\nrc=$?\nfor f in "${tmpHome}"/brain-sync-paths.*.scan.diff "${tmpHome}"/brain-sync-paths.*.scan.text; do [ -f "$f" ] && ls -ln "$f" | cut -c1-10 >> '${modes}'; done\nexit $rc\n`, { mode: 0o755 });
    const status = syncFile('projects/p/ceo-plans/note.md', '# a plan\n', { PATH: shimDir + path.delimiter + process.env.PATH, TMPDIR: tmpHome });
    expect(status.held_count ?? 0).toBe(0);
    const seen = fs.readFileSync(modes, 'utf-8').split('\n').filter(Boolean);
    expect(seen.length).toBeGreaterThan(0);
    expect([...new Set(seen)]).toEqual(['-rw-------']);
  });

  test('an AWS key that only a configured textconv driver decodes is held', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    const rel = 'projects/p/ceo-plans/note.md';
    fs.mkdirSync(path.join(tmpHome, '.git/info'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.git/info/attributes'), rel + ' diff=audit\n');
    git(['config', 'diff.audit.textconv', 'base64 -d']);
    const status = syncFile(rel, Buffer.from(AWS_KEY + '\n').toString('base64') + '\n');
    expect(status.status).toBe('held');
    expect(status.held.map((h: any) => h.path)).toEqual([rel]);
    expect(remoteFiles()).not.toContain(rel);
  });

  test('a clean file whose name is an AWS access key is held', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    const rel = 'projects/p/ceo-plans/' + 'AKIA' + 'ABCDEFGHIJKLMNOP' + '.md';
    fs.mkdirSync(path.join(tmpHome, 'projects/p/ceo-plans'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, rel), '# a plan\n');
    run(['gstack-brain-enqueue', rel]);
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    const status = JSON.parse(fs.readFileSync(path.join(tmpHome, '.brain-sync-status.json'), 'utf-8'));
    expect(status.status).toBe('held');
    expect(status.held.map((h: any) => h.path)).toEqual([rel]);
  });

  test('prose about tokens and passwords and placeholder database urls still sync', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    const rows = [
      { insight: 'Rotate the npm token before release; the Slack bot token and the password live in the vault' },
      { insight: 'DATABASE_URL=postgres://app:PASSWORD@host/db or postgres://app:${DB_PASSWORD}@db/prod' },
      { insight: 'local dev uses postgres://postgres:postgres@localhost:5432/app' },
      { insight: 'cache is redis://localhost:6379', owner: 'ops@team.example.com' },
      { insight: 'test keys look like sk_' + 'live_' + 'EXAMPLEEXAMPLEEXAMPLEEXAMPLE' },
    ];
    fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'),
      rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    const status = JSON.parse(fs.readFileSync(path.join(tmpHome, '.brain-sync-status.json'), 'utf-8'));
    expect(status.held_count ?? 0).toBe(0);
    const log = spawnSync('git', ['--git-dir=' + bareRemote, 'log', '--oneline'], { encoding: 'utf-8', timeout: 30_000 });
    expect(log.stdout).toMatch(/sync: 1 file/);
  });

  test('--skip-file unblocks specific file', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    const leakPath = 'projects/p/leaked.jsonl';
    fs.writeFileSync(path.join(tmpHome, leakPath),
      '{"gh":"ghp_abcdefghij1234567890abcdef1234567890"}\n');
    run(['gstack-brain-enqueue', leakPath]);
    run(['gstack-brain-sync', '--once']);  // blocked
    run(['gstack-brain-sync', '--skip-file', leakPath]);
    // Any future enqueue of this path should no-op.
    run(['gstack-brain-enqueue', leakPath]);
    const skip = fs.readFileSync(path.join(tmpHome, '.brain-skip.txt'), 'utf-8');
    expect(skip).toContain(leakPath);
  });
});

// ---------------------------------------------------------------
// Per-file hold: a flagged file is held back on its own (with its coupled
// group) and stays queued, the rest syncs, and every failure that used to be
// silent lands in the status file. Contributor regression tests from
// PR #3055 (@v639dragoon) are adapted here to the rewritten drain.
// ---------------------------------------------------------------
describe('gstack-brain-sync per-file hold', () => {
  const FLAGGED = 'projects/p/learnings.jsonl';
  const CLEAN = 'projects/p/ceo-plans/clean.md';
  const LOG = 'projects/p/decisions.jsonl';
  const SNAP = 'projects/p/decisions.active.json';
  const TOKEN = ['ghp', 'abcdefghij1234567890abcdef1234567890'].join('_');
  const SELF = path.join(BIN, 'gstack-brain-sync');
  const statusRaw = () => fs.readFileSync(path.join(tmpHome, '.brain-sync-status.json'), 'utf-8');
  const statusJson = () => JSON.parse(statusRaw());
  const remoteFiles = () =>
    spawnSync('git', ['--git-dir=' + bareRemote, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf-8', timeout: 30_000 }).stdout;
  const remoteLog = () =>
    spawnSync('git', ['--git-dir=' + bareRemote, 'log', '--oneline'], { encoding: 'utf-8', timeout: 30_000 }).stdout;
  const remoteShow = (p: string) =>
    spawnSync('git', ['--git-dir=' + bareRemote, 'show', `main:${p}`], { encoding: 'utf-8', timeout: 30_000 });
  const staged = () => git(['diff', '--cached', '--name-only']).stdout.trim();
  const drain = (env: Record<string, string> = {}) => run(['gstack-brain-sync', '--once'], { env });

  function init(mode = 'full') {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', mode]);
    fs.mkdirSync(path.join(tmpHome, 'projects/p/ceo-plans'), { recursive: true });
  }
  function write(p: string, body: string, enqueue = true) {
    fs.mkdirSync(path.dirname(path.join(tmpHome, p)), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, p), body);
    if (enqueue) run(['gstack-brain-enqueue', p]);
  }
  const decide = (id: string) => JSON.stringify({ id, kind: 'decide', decision: `d ${id}`, scope: 'repo', date: `2026-10-0${id.length}`, source: 'user' });
  function writeDecisions(ids: string[], snapIds = ids, snapExtra = '') {
    write(SNAP, JSON.stringify(snapIds.map((id) => ({ id, kind: 'decide', note: snapExtra }))), false);
    write(LOG, ids.map(decide).join('\n') + '\n');
  }
  /** A PATH shim in front of the real git: logs every call, optionally
   *  injects one fault. Fault injection reaches the drain's fail-closed paths,
   *  which a correct git never takes. */
  function gitShim(fault = ''): { env: Record<string, string>; calls: () => string[] } {
    const dir = fs.mkdtempSync(path.join(tmpHome, 'shim-'));
    const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8', timeout: 30_000 }).stdout.trim();
    const log = path.join(dir, 'calls.log');
    fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n${fault}\nexec '${real}' "$@"\n`, { mode: 0o755 });
    return {
      env: { PATH: `${dir}${path.delimiter}${process.env.PATH}` },
      calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf-8').split('\n').filter(Boolean) : []),
    };
  }

  test('one flagged file is held back; the clean file still syncs and status is held', () => {
    init();
    write(FLAGGED, `{"gh":"${TOKEN}"}\n`);
    write(CLEAN, '# a plan\n');
    expect(drain().status).toBe(0);
    expect(remoteFiles()).toContain(CLEAN);
    expect(remoteFiles()).not.toContain(FLAGGED);
    expect(remoteLog()).toMatch(/sync: 1 file/);
    expect(staged()).toBe('');
    expect(spoolText()).toContain(FLAGGED);
    expect(spoolText()).not.toContain(CLEAN);
    const s = statusJson();
    expect(s.status).toBe('held');
    expect(s.held_count).toBe(1);
    expect(s.drainable).toBe(0);
    expect(s.last_push_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(s.last_drain_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(s.held).toHaveLength(1);
    expect(s.held[0].path).toBe(FLAGGED);
    expect(s.held[0].rule).toBe('github-token');
    expect(s.held[0].dependents).toEqual([]);
    // Both fixes, with the absolute helper path; skip is permanent and reversible.
    expect(s.held[0].fixes[0]).toContain(`edit ${FLAGGED}`);
    expect(s.held[0].fixes[1]).toContain(`${SELF} --skip-file ${FLAGGED}`);
    expect(s.held[0].fixes[1]).toContain('permanently');
    expect(s.held[0].fixes[1]).toContain(`${SELF} --unskip-file ${FLAGGED}`);
    // The matched text appears nowhere in the status.
    expect(statusRaw()).not.toContain('ghp_');
    // --status prints the held array.
    expect(run(['gstack-brain-sync', '--status']).stdout).toContain(`"path": "${FLAGGED}"`);
  });

  test('a held file is re-scanned every drain and clears once its content is edited', () => {
    init();
    write(FLAGGED, `{"gh":"${TOKEN}"}\n`);
    drain();
    drain();
    expect(statusJson().status).toBe('held');
    expect(spoolFiles()).toHaveLength(1);
    write(FLAGGED, '{"gh":"rotated and removed"}\n');
    drain();
    const s = statusJson();
    expect(s.status).toBe('ok');
    expect(s.held).toEqual([]);
    expect(s.held_count).toBe(0);
    expect(remoteFiles()).toContain(FLAGGED);
    expect(spoolFiles()).toEqual([]);
  });

  test('--skip-file clears a hold permanently and --unskip-file resumes syncing', () => {
    init();
    write(FLAGGED, `{"gh":"${TOKEN}"}\n`);
    drain();
    expect(run(['gstack-brain-sync', '--skip-file', FLAGGED]).stdout).toContain(`--unskip-file ${FLAGGED}`);
    drain();
    expect(statusJson().status).toBe('idle');
    expect(statusJson().held_count).toBe(0);
    expect(spoolFiles()).toEqual([]);
    expect(remoteFiles()).not.toContain(FLAGGED);

    write(FLAGGED, '{"gh":"clean now"}\n', false);
    const r = run(['gstack-brain-sync', '--unskip-file', FLAGGED]);
    expect(r.stdout).toContain(`removed from skip list: ${FLAGGED}`);
    expect(fs.readFileSync(path.join(tmpHome, '.brain-skip.txt'), 'utf-8')).not.toContain(FLAGGED);
    expect(spoolText()).toContain(FLAGGED);
    drain();
    expect(statusJson().status).toBe('ok');
    expect(remoteFiles()).toContain(FLAGGED);
    expect(run(['gstack-brain-sync', '--unskip-file', FLAGGED]).stdout).toContain('not in skip list');
  });

  test('undecodable bytes next to a secret cannot pass the scan as clean', () => {
    init();
    fs.writeFileSync(path.join(tmpHome, FLAGGED), Buffer.concat([Buffer.from('{"bin":"'), Buffer.from([0xff, 0xfe, 0xc3]), Buffer.from(`","gh":"${TOKEN}"}\n`)]));
    run(['gstack-brain-enqueue', FLAGGED]);
    write(CLEAN, '# a plan\n');
    drain();
    expect(remoteFiles()).not.toContain(FLAGGED);
    expect(remoteFiles()).toContain(CLEAN);
    expect(statusJson().status).toBe('held');
  });

  test('a re-scan that still flags after the hold falls back to blocked: nothing committed, queue kept', () => {
    init();
    write(FLAGGED, `{"gh":"${TOKEN}"}\n`);
    write(CLEAN, '# a plan\n');
    const before = git(['rev-list', '--count', 'HEAD']).stdout.trim();
    // git "succeeds" at unstaging the held file without doing it.
    const shim = gitShim(`case "$*" in *"reset -q HEAD --pathspec-from-file=-"*) cat >/dev/null; exit 0 ;; esac`);
    expect(drain(shim.env).status).toBe(0);
    const s = statusJson();
    expect(s.status).toBe('blocked');
    expect(s.message).toContain('re-scan');
    expect(statusRaw()).not.toContain('ghp_');
    expect(git(['rev-list', '--count', 'HEAD']).stdout.trim()).toBe(before);
    expect(staged()).toBe('');
    expect(spoolText()).toContain(FLAGGED);
    expect(spoolText()).toContain(CLEAN);
    expect(remoteFiles()).not.toContain(CLEAN);
  });

  test('findings the scanner cannot attribute to files block the drain (fail closed)', () => {
    init();
    write(CLEAN, '# a plan\n');
    const shim = gitShim(`case "$*" in *"--name-only"*) '${spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8', timeout: 30_000 }).stdout.trim()}' "$@"; printf 'extra\\0'; exit 0 ;; esac`);
    drain(shim.env);
    expect(statusJson().status).toBe('blocked');
    expect(staged()).toBe('');
    expect(remoteFiles()).not.toContain(CLEAN);
    expect(spoolText()).toContain(CLEAN);
  });

  _test('1,000 queued paths are attributed in one scanner pass and staged in one add', () => {
    init();
    for (let i = 0; i < 1000; i++) {
      const flagged = i % 400 === 7;
      fs.writeFileSync(path.join(tmpHome, `projects/p/ceo-plans/plan-${i}.md`), flagged ? `token ${TOKEN}\n` : `# plan ${i}\n`);
      seedSpool(`{"file":"projects/p/ceo-plans/plan-${i}.md","ts":"t"}`);
    }
    const shim = gitShim();
    expect(drain(shim.env).status).toBe(0);
    const s = statusJson();
    expect(s.status).toBe('held');
    expect(s.held.map((h: any) => h.path).sort()).toEqual(
      ['projects/p/ceo-plans/plan-407.md', 'projects/p/ceo-plans/plan-7.md', 'projects/p/ceo-plans/plan-807.md'],
    );
    expect(remoteLog()).toMatch(/sync: 997 file/);
    const calls = shim.calls();
    expect(calls.filter((c) => / add /.test(` ${c} `)).length).toBe(1);
    // attribution diffs (plain and --text, GST-2292) + name list + post-hold
    // re-scan diffs (plain and --text) + empty-diff check
    expect(calls.filter((c) => c.includes('diff --cached')).length).toBeLessThanOrEqual(6);
    expect(spoolFiles()).toHaveLength(3);
  }, 120_000);

  test('successful add without an index entry keeps the queue and refuses publication', () => {
    init();
    write(CLEAN, '# queued plan\n');
    const before = git(['rev-parse', 'HEAD']).stdout;
    const shim = gitShim('case " $* " in *" add "*) exit 0;; esac');
    expect(drain(shim.env).status).toBe(0);
    expect(statusJson().status).toBe('error');
    expect(statusJson().message).toContain('staged artifact validation refused');
    expect(spoolText()).toContain(CLEAN);
    expect(git(['rev-parse', 'HEAD']).stdout).toBe(before);
    expect(remoteFiles()).not.toContain(CLEAN);
  });

  test('assume-unchanged cannot silently acknowledge stale indexed content', () => {
    init();
    write(CLEAN, '# first version\n');
    drain();
    expect(git(['update-index', '--assume-unchanged', CLEAN]).status).toBe(0);
    write(CLEAN, '# second version\n');
    expect(drain().status).toBe(0);
    expect(statusJson().status).toBe('error');
    expect(spoolText()).toContain(CLEAN);
    expect(remoteShow(CLEAN).stdout).toBe('# first version\n');
  });

  test('unrelated staged entries are preserved and never included in a sync commit', () => {
    init();
    write(CLEAN, '# queued plan\n');
    const extra = 'projects/p/ceo-plans/manual.md';
    write(extra, '# manually staged\n', false);
    expect(git(['add', '-f', '--', extra]).status).toBe(0);
    const result = drain();
    expect(result.status).toBe(0);
    expect(statusJson().status).toBe('error');
    expect(spoolText()).toContain(CLEAN);
    expect(staged()).toContain(extra);
    expect(staged()).toContain(CLEAN);
    expect(remoteFiles()).not.toContain(extra);
    expect(remoteFiles()).not.toContain(CLEAN);
  });

  test('staged content verification respects Git clean conversion', () => {
    init();
    fs.writeFileSync(path.join(tmpHome, '.gitattributes'), '*.md text eol=lf\n');
    write(CLEAN, '# CRLF plan\r\n');
    expect(drain().status).toBe(0);
    expect(statusJson().status).toBe('ok');
    expect(remoteShow(CLEAN).stdout).toBe('# CRLF plan\n');
    expect(spoolFiles()).toHaveLength(0);
  });

  function seedIndexedPaths(paths: string[]) {
    const oid = spawnSync('git', ['-C', tmpHome, 'hash-object', '-w', '--stdin'], {
      input: '# historical artifact\n', encoding: 'utf-8', timeout: 30_000,
    });
    expect(oid.status).toBe(0);
    for (const p of paths) {
      expect(git(['update-index', '--add', '--cacheinfo', `100644,${oid.stdout.trim()},${p}`]).status).toBe(0);
    }
    expect(git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'historical paths']).status).toBe(0);
    expect(git(['push', '-q', 'origin', 'HEAD']).status).toBe(0);
  }

  for (const [oldPath, newPath] of [
    ['projects/P/ceo-plans/old.md', CLEAN],
    ['projects/p/ceo-plans/Foo/old.md', 'projects/p/ceo-plans/foo/new.md'],
    ['projects/Straße/ceo-plans/old.md', 'projects/STRASSE/ceo-plans/new.md'],
  ]) {
    test(`a new casefold prefix alias is held, never staged: ${oldPath}`, () => {
      init();
      // Create the historical tree directly so this works on either a case-
      // sensitive or insensitive host, without materializing conflicting dirs.
      seedIndexedPaths([oldPath]);
      expect(git(['config', 'core.ignorecase', 'false']).status).toBe(0);
      write(newPath, '# queued plan\n');
      const before = git(['rev-parse', 'HEAD']).stdout;
      expect(drain().status).toBe(0);
      const s = statusJson();
      expect(s.status).toBe('collision');
      expect(s.case_held).toBe(1);
      expect(spoolText()).toContain(newPath);
      expect(git(['rev-parse', 'HEAD']).stdout).toBe(before);
      expect(remoteFiles()).not.toContain(newPath);
      expect(staged()).toBe('');
    });
  }

  test('an unchanged historical collision does not block an unrelated artifact', () => {
    init();
    seedIndexedPaths(['projects/OLD/ceo-plans/a.md', 'projects/old/ceo-plans/b.md']);
    write(CLEAN, '# independent plan\n');
    expect(drain().status).toBe(0);
    expect(statusJson().status).toBe('ok');
    expect(statusJson().case_held).toBe(0);
    expect(statusJson().case_names).toBe('OLD,old');
    expect(remoteFiles()).toContain(CLEAN);
    expect(spoolFiles()).toHaveLength(0);
  });

  // #3220: two spellings of one project are both tracked (a case-sensitive
  // producer committed both). A write to either is held instead of staged, so
  // a case-insensitive checkout cannot record it under the other spelling and
  // report ok; every other file still syncs.
  const WS_UPPER = 'projects/Example_Workspace/learnings.jsonl';
  const WS_LOWER = 'projects/Example_workspace/learnings.jsonl';
  test('#3220: a write into a tracked case-colliding project is held; the rest syncs and nothing reports success', () => {
    init();
    seedIndexedPaths([WS_UPPER, WS_LOWER]);
    write(WS_LOWER, '{"key":"c","insight":"new on mac"}\n');
    write(CLEAN, '# independent plan\n');
    const result = drain();
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('differs only by letter case (Example_Workspace,Example_workspace)');
    expect(remoteFiles()).toContain(CLEAN);
    expect(remoteShow(WS_LOWER).stdout).toBe('# historical artifact\n');
    expect(staged()).toBe('');
    expect(spoolText()).toContain(WS_LOWER);
    expect(spoolText()).not.toContain(CLEAN);
    const s = statusJson();
    expect(s.status).toBe('collision');
    expect(s.case_held).toBe(1);
    expect(s.case_names).toBe('Example_Workspace,Example_workspace');
    expect(s.message).toContain(WS_LOWER);
    expect(s.message).toContain('docs/troubleshooting.md#artifact-case-collision');
    expect(run(['gstack-brain-sync', '--attention']).stdout.trim()).toBe(
      `ARTIFACTS_SYNC: attention: case-collision held=1 names=Example_Workspace,Example_workspace. Artifact paths differ only by letter case, which a Mac or Windows disk stores as one file; sync holds 1 queued file(s) under them and syncs everything else. Repair: https://github.com/garrytan/gstack/blob/main/docs/troubleshooting.md#artifact-case-collision. See the paths: ${SELF} --status`,
    );
    // Held, not dropped: the next drain holds it again and still never says ok.
    expect(drain().status).toBe(0);
    expect(statusJson().status).toBe('collision');
    expect(spoolText()).toContain(WS_LOWER);
  });

  test('publish-removals refuses to push a retained commit that adds a case alias', () => {
    init();
    const victim = 'projects/other/ceo-plans/remove.md';
    seedIndexedPaths(['projects/P/ceo-plans/old.md', victim]);
    write('projects/P/ceo-plans/old.md', '# historical artifact\n', false);
    const alias = 'projects/p/ceo-plans/local.md';
    write(alias, '# unsafe local alias\n', false);
    expect(git(['add', '-f', '--', alias]).status).toBe(0);
    expect(git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'retained local alias']).status).toBe(0);
    expect(drain().status).toBe(0);
    expect(statusJson().status).toBe('error');
    expect(run(['gstack-brain-sync', '--publish-removals', '--yes']).status).toBe(1);
    expect(remoteFiles()).not.toContain(alias);
    expect(remoteFiles()).toContain(victim);
  });

  test('the cached outgoing verdict is re-checked when the remote baseline moves', () => {
    init();
    const initial = git(['rev-parse', 'HEAD']).stdout.trim();
    seedIndexedPaths(['projects/MyApp/ceo-plans/a.md', 'projects/myapp/ceo-plans/b.md']);
    expect(drain().status).toBe(0);
    expect(statusJson().status).not.toBe('error');
    expect(git(['--git-dir=' + bareRemote, 'update-ref', 'refs/heads/main', initial]).status).toBe(0);
    expect(git(['fetch', '-q', 'origin']).status).toBe(0);
    expect(drain().status).toBe(0);
    expect(statusJson().status).toBe('error');
    expect(statusJson().case_names).toBe('MyApp,myapp');
  });

  test('a tracked spelling keeps syncing while only the new case alias is held', () => {
    init();
    seedIndexedPaths(['projects/MyApp/ceo-plans/a.md']);
    write('projects/MyApp/ceo-plans/a.md', '# updated\n');
    write('projects/myapp/ceo-plans/b.md', '# other project\n');
    expect(drain().status).toBe(0);
    expect(remoteShow('projects/MyApp/ceo-plans/a.md').stdout).toBe('# updated\n');
    expect(remoteFiles()).not.toContain('projects/myapp/ceo-plans/b.md');
    const s = statusJson();
    expect(s.status).toBe('collision');
    expect(s.case_held).toBe(1);
    expect(s.case_names).toBe('MyApp,myapp');
    expect(spoolText()).toContain('projects/myapp/ceo-plans/b.md');
  });

  test('without a case collision the status carries no case fields and skill start no case line', () => {
    init();
    write(CLEAN, '# a plan\n');
    expect(drain().status).toBe(0);
    const s = statusJson();
    expect(s.status).toBe('ok');
    expect(s.case_held).toBe(0);
    expect(s.case_names).toBe('');
    expect(run(['gstack-brain-sync', '--attention']).stdout).toBe('');
  });

  test('a retry merge introducing casefold aliases stays local and keeps the queue', () => {
    init();
    const peer = fs.mkdtempSync(path.join(tmpHome, 'peer-'));
    expect(git(['clone', '-q', bareRemote, peer]).status).toBe(0);
    const peerPath = 'projects/P/ceo-plans/remote.md';
    fs.mkdirSync(path.dirname(path.join(peer, peerPath)), { recursive: true });
    fs.writeFileSync(path.join(peer, peerPath), '# remote plan\n');
    expect(git(['add', '-f', '--', peerPath], peer).status).toBe(0);
    expect(git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'remote plan'], peer).status).toBe(0);
    expect(git(['push', '-q', 'origin', 'HEAD'], peer).status).toBe(0);
    expect(git(['config', 'core.ignorecase', 'false']).status).toBe(0);
    // The retry merge commits with the ambient identity; a CI runner has none.
    expect(git(['config', 'user.name', 'fixture']).status).toBe(0);
    expect(git(['config', 'user.email', 'fixture@example.com']).status).toBe(0);
    write(CLEAN, '# local plan\n');
    expect(drain().status).toBe(0);
    expect(statusJson().status).toBe('error');
    expect(statusJson().case_names).toBe('P,p');
    expect(spoolText()).toContain(CLEAN);
    expect(remoteFiles()).toContain(peerPath);
    expect(remoteFiles()).not.toContain(CLEAN);
    // A following empty/ordinary retry must not auto-push the retained merge.
    expect(drain().status).toBe(0);
    expect(statusJson().status).toBe('error');
    expect(remoteFiles()).not.toContain(CLEAN);
  });

  describe('a rejected push merges the remote without wedging (#3704)', () => {
    const SHARED = 'developer-profile.json';
    const OTHER = 'projects/p/ceo-plans/other.md';
    function peerCommit(p: string, body: string) {
      const peer = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-sync-peer-'));
      try {
        expect(git(['clone', '-q', bareRemote, peer]).status).toBe(0);
        fs.mkdirSync(path.dirname(path.join(peer, p)), { recursive: true });
        fs.writeFileSync(path.join(peer, p), body);
        expect(git(['add', '-f', '--', p], peer).status).toBe(0);
        expect(git(['-c', 'user.name=peer', '-c', 'user.email=peer@example.com', 'commit', '-qm', `peer ${p}`], peer).status).toBe(0);
        expect(git(['push', '-q', 'origin', 'HEAD'], peer).status).toBe(0);
      } finally {
        fs.rmSync(peer, { recursive: true, force: true });
      }
    }
    function setup() {
      init();
      write(SHARED, '{"note":"shared v1"}\n');
      write(OTHER, '# other v1\n');
      expect(drain().status).toBe(0);
      expect(statusJson().status).toBe('ok');
      // The retry merge commits with the ambient identity; a CI runner has none.
      expect(git(['config', 'user.name', 'fixture']).status).toBe(0);
      expect(git(['config', 'user.email', 'fixture@example.com']).status).toBe(0);
    }
    const unmerged = () => git(['ls-files', '--unmerged']).stdout.trim();
    const mergeHead = () => fs.existsSync(path.join(tmpHome, '.git', 'MERGE_HEAD'));

    test('a dirty tracked file the remote did not touch rides through the merge', () => {
      setup();
      peerCommit(SHARED, '{"note":"shared from the peer"}\n');
      write(OTHER, '# other, local edit not queued\n', false);
      write(CLEAN, '# a plan\n');
      expect(drain().status).toBe(0);
      expect(statusJson().status).toBe('ok');
      expect(remoteFiles()).toContain(CLEAN);
      expect(remoteShow(SHARED).stdout).toBe('{"note":"shared from the peer"}\n');
      expect(fs.readFileSync(path.join(tmpHome, OTHER), 'utf-8')).toBe('# other, local edit not queued\n');
      expect(fs.readFileSync(path.join(tmpHome, SHARED), 'utf-8')).toBe('{"note":"shared from the peer"}\n');
    });

    /** The restore command the status names, run as printed. */
    function recover(message: string) {
      const m = /get them back: (git -C \S+ --literal-pathspecs restore --source=([0-9a-f]{40}) -- .+?)\)/.exec(message);
      expect(m).not.toBeNull();
      const r = spawnSync('bash', ['-c', m![1]], { encoding: 'utf-8', timeout: 30_000 });
      expect(r.status).toBe(0);
      return m![2];
    }

    test('a dirty tracked file the remote also changed no longer leaves the push failed', () => {
      setup();
      peerCommit(SHARED, '{"note":"shared from the peer"}\n');
      write(SHARED, '{"note":"shared, local edit not queued"}\n', false);
      write(CLEAN, '# a plan\n');
      expect(drain().status).toBe(0);
      const s = statusJson();
      expect(s.status).toBe('ok');
      expect(remoteFiles()).toContain(CLEAN);
      expect(remoteShow(SHARED).stdout).toBe('{"note":"shared from the peer"}\n');
      // The merged version stays in the working tree: no conflict markers,
      // nothing staged, and nothing stale for a later sync to publish.
      expect(fs.readFileSync(path.join(tmpHome, SHARED), 'utf-8')).toBe('{"note":"shared from the peer"}\n');
      expect(unmerged()).toBe('');
      expect(staged()).toBe('');
      expect(s.message).toContain(`local edits to ${SHARED} conflicted`);
      const sha = /saved in stash ([0-9a-f]{40})/.exec(s.message)?.[1];
      expect(sha).toBeTruthy();
      // A second sync run (same file re-queued, plus another) keeps the peer's
      // edit on the remote and the stashed local edit intact.
      run(['gstack-brain-enqueue', SHARED]);
      write(OTHER, '# other v2\n');
      expect(drain().status).toBe(0);
      expect(statusJson().status).toBe('ok');
      expect(remoteShow(SHARED).stdout).toBe('{"note":"shared from the peer"}\n');
      expect(git(['show', `${sha}:${SHARED}`]).stdout).toBe('{"note":"shared, local edit not queued"}\n');
      // The printed command brings the local edit back.
      expect(recover(s.message)).toBe(sha!);
      expect(fs.readFileSync(path.join(tmpHome, SHARED), 'utf-8')).toBe('{"note":"shared, local edit not queued"}\n');
    });

    test('a local deletion of a file the remote changed keeps the remote file and stashes the deletion', () => {
      setup();
      peerCommit(SHARED, '{"note":"shared from the peer"}\n');
      fs.rmSync(path.join(tmpHome, SHARED));
      write(CLEAN, '# a plan\n');
      expect(drain().status).toBe(0);
      const s = statusJson();
      expect(s).toMatchObject({ status: 'ok' });
      expect(remoteShow(SHARED).stdout).toBe('{"note":"shared from the peer"}\n');
      expect(fs.readFileSync(path.join(tmpHome, SHARED), 'utf-8')).toBe('{"note":"shared from the peer"}\n');
      expect(unmerged()).toBe('');
      expect(s.message).toContain(`local edits to ${SHARED} conflicted`);
      recover(s.message);
      expect(fs.existsSync(path.join(tmpHome, SHARED))).toBe(false);
    });

    test('a local edit of a file the remote deleted keeps the deletion and stashes the edit', () => {
      setup();
      const peer = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-sync-peer-'));
      try {
        expect(git(['clone', '-q', bareRemote, peer]).status).toBe(0);
        expect(git(['rm', '-q', '--', SHARED], peer).status).toBe(0);
        expect(git(['-c', 'user.name=peer', '-c', 'user.email=peer@example.com', 'commit', '-qm', 'peer rm'], peer).status).toBe(0);
        expect(git(['push', '-q', 'origin', 'HEAD'], peer).status).toBe(0);
      } finally {
        fs.rmSync(peer, { recursive: true, force: true });
      }
      write(SHARED, '{"note":"shared, local edit not queued"}\n', false);
      write(CLEAN, '# a plan\n');
      expect(drain().status).toBe(0);
      const s = statusJson();
      expect(s.status).toBe('ok');
      expect(remoteFiles()).not.toContain(SHARED);
      expect(fs.existsSync(path.join(tmpHome, SHARED))).toBe(false);
      expect(unmerged()).toBe('');
      recover(s.message);
      expect(fs.readFileSync(path.join(tmpHome, SHARED), 'utf-8')).toBe('{"note":"shared, local edit not queued"}\n');
    });

    test('a conflicting file whose name looks like a pattern resets only itself', () => {
      setup();
      const GLOB = '[d]eveloper-profile.json';
      peerCommit(GLOB, '# glob v1\n');
      expect(git(['fetch', '-q', 'origin']).status).toBe(0);
      expect(git(['merge', '-q', '--ff-only', 'origin/main']).status).toBe(0);
      peerCommit(GLOB, '# glob from the peer\n');
      write(GLOB, '# glob, local edit not queued\n', false);
      write(SHARED, '{"note":"shared, local edit not queued"}\n', false);
      write(CLEAN, '# a plan\n');
      expect(drain().status).toBe(0);
      const s = statusJson();
      expect(s.status).toBe('ok');
      expect(fs.readFileSync(path.join(tmpHome, GLOB), 'utf-8')).toBe('# glob from the peer\n');
      expect(fs.readFileSync(path.join(tmpHome, SHARED), 'utf-8')).toBe('{"note":"shared, local edit not queued"}\n');
      recover(s.message);
      expect(fs.readFileSync(path.join(tmpHome, GLOB), 'utf-8')).toBe('# glob, local edit not queued\n');
      expect(fs.readFileSync(path.join(tmpHome, SHARED), 'utf-8')).toBe('{"note":"shared, local edit not queued"}\n');
    });

    test('a file that never checks out clean does not strand the other local edits', () => {
      setup();
      const CRLF = 'projects/p/ceo-plans/crlf.md';
      write(CRLF, '# crlf\r\nline\r\n');
      expect(drain().status).toBe(0);
      fs.mkdirSync(path.join(tmpHome, '.git', 'info'), { recursive: true });
      fs.writeFileSync(path.join(tmpHome, '.git', 'info', 'attributes'), '*.md text eol=lf\n');
      peerCommit(SHARED, '{"note":"shared from the peer"}\n');
      write(OTHER, '# other, local edit not queued\n', false);
      write(CLEAN, '# a plan\n');
      expect(drain().status).toBe(0);
      expect(statusJson().status).toBe('ok');
      expect(remoteFiles()).toContain(CLEAN);
      expect(fs.readFileSync(path.join(tmpHome, OTHER), 'utf-8')).toBe('# other, local edit not queued\n');
      expect(git(['stash', 'list']).stdout.trim()).toBe('');
    });

    test('a stash push that saves nothing never pops an older stash entry', () => {
      setup();
      write(OTHER, '# other, older stashed work\n', false);
      expect(git(['stash', 'push', '-q', '-m', 'older work']).status).toBe(0);
      peerCommit(SHARED, '{"note":"shared from the peer"}\n');
      write(SHARED, '{"note":"shared, local edit not queued"}\n', false);
      write(CLEAN, '# a plan\n');
      const shim = gitShim('case " $* " in *" stash push "*) exit 0;; esac');
      expect(drain(shim.env).status).toBe(0);
      expect(statusJson().status).toBe('push_failed');
      expect(git(['stash', 'list']).stdout).toContain('older work');
      expect(fs.readFileSync(path.join(tmpHome, OTHER), 'utf-8')).toBe('# other v1\n');
      expect(fs.readFileSync(path.join(tmpHome, SHARED), 'utf-8')).toBe('{"note":"shared, local edit not queued"}\n');
    });

    test('a conflicting merge is aborted and git\'s reason reaches the status', () => {
      setup();
      peerCommit(SHARED, '{"note":"shared from the peer"}\n');
      write(SHARED, '{"note":"shared, local commit"}\n');
      expect(drain().status).toBe(0);
      const s = statusJson();
      expect(s.status).toBe('push_failed');
      expect(s.message).toContain(`Merge conflict in ${SHARED}`);
      expect(mergeHead()).toBe(false);
      expect(unmerged()).toBe('');
      expect(fs.readFileSync(path.join(tmpHome, SHARED), 'utf-8')).toBe('{"note":"shared, local commit"}\n');
      // The next drain is not blocked by a half-finished merge.
      write(OTHER, '# other v2\n');
      expect(drain().status).toBe(0);
      expect(statusJson().message).not.toContain('unmerged');
      expect(statusJson().message).toContain(`Merge conflict in ${SHARED}`);
    });

    // Value: protects=a rejected push still fetches and merges when the remote's path reads like an auth failure (8 tests red at
    //   once in Free Tests 41847262176 shard 3: the shard's TMPDIR named it); fails_when=the classifier greps git's "To <url>" line
    //   or a quoted '<url>'; why_new=no test put an auth word in the remote path; seam=none; no_claim=real network auth failures
    test('a rejected push to a remote whose path reads like an auth failure still merges', () => {
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-sync-oauth-403-permission-'));
      fs.rmSync(bareRemote, { recursive: true, force: true });
      bareRemote = path.join(parent, 'author-401-forbidden.git');
      try {
        expect(spawnSync('git', ['init', '--bare', '-q', '-b', 'main', bareRemote], { timeout: 30_000 }).status).toBe(0);
        setup();
        peerCommit(SHARED, '{"note":"shared from the peer"}\n');
        write(CLEAN, '# a plan\n');
        expect(drain().status).toBe(0);
        expect(statusJson().status).toBe('ok');
        expect(remoteFiles()).toContain(CLEAN);
        expect(remoteShow(SHARED).stdout).toBe('{"note":"shared from the peer"}\n');
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    });

    // Value: protects=a real auth refusal still stops before the retry merge, with the keyword after git's quoted URL;
    //   fails_when=the URL strip also drops the rest of git's line; why_new=the auth branch had no test; seam=git PATH shim;
    //   no_claim=which wording each forge prints, the shim stands in for the server
    test('a push refused for auth is still reported as an auth error', () => {
      setup();
      write(CLEAN, '# a plan\n');
      const shim = gitShim(`case " $* " in *" push "*) echo "fatal: unable to access '${bareRemote}/': The requested URL returned error: 403" >&2; exit 128;; esac`);
      expect(drain(shim.env).status).toBe(0);
      const s = statusJson();
      expect(s.status).toBe('push_failed');
      expect(s.message).toContain('push failed: auth error');
      expect(shim.calls().some(call => /(^| )fetch( |$)/.test(call))).toBe(false);
    });
  });

  test('a git add failure is reported, never swallowed', () => {
    if (!canRevokeWrites()) return; // chmod is advisory here (win32, root)
    init();
    write(CLEAN, '# a plan\n');
    const unreadable = 'projects/p/ceo-plans/unreadable.md';
    write(unreadable, '# cannot be read\n');
    fs.chmodSync(path.join(tmpHome, unreadable), 0o000);
    try {
      expect(drain().status).toBe(0);
      const s = statusJson();
      expect(s.status).toBe('ok');
      expect(s.message).toContain('git add failed for 1 path(s)');
      expect(s.drainable).toBe(1);
      expect(remoteLog()).toMatch(/sync: 1 file/);
      expect(remoteFiles()).toContain(CLEAN);
      expect(spoolText()).toContain(unreadable);
      drain();
      const s2 = statusJson();
      expect(s2.status).toBe('error');
      expect(s2.message).toContain('git add failed for all 1 path(s)');
      expect(spoolText()).toContain(unreadable);
    } finally {
      fs.chmodSync(path.join(tmpHome, unreadable), 0o600);
    }
  });

  test('duplicate records for a privacy-held path collapse to the newest one', () => {
    init('artifacts-only');
    write('projects/p/timeline.jsonl', '{"skill":"x","event":"started"}\n', false);
    seedSpool('{"file":"projects/p/timeline.jsonl","ts":"a"}');
    seedSpool('{"file":"projects/p/timeline.jsonl","ts":"b"}');
    const newest = seedSpool('{"file":"projects/p/timeline.jsonl","ts":"c"}');
    expect(drain().status).toBe(0);
    expect(spoolFiles()).toEqual([newest]);
    expect(statusJson().message).toContain('privacy-held retained');
    expect(statusJson().drainable).toBe(0);
  });

  _test('--status counts a spool too deep for a shell glob', () => {
    init();
    fs.mkdirSync(spoolDir(), { recursive: true });
    // 12,000 names of ~200 bytes overflow ARG_MAX on Linux (2 MiB) and macOS alike.
    const N = 12_000;
    const pad = 'd'.repeat(180);
    for (let i = 0; i < N; i++) {
      fs.writeFileSync(path.join(spoolDir(), `1700000000-1-${pad}${String(i).padStart(6, '0')}.json`), '{"file":"x"}\n');
    }
    expect(run(['gstack-brain-sync', '--status']).stdout).toContain(`"queue_depth":${N}`);
  }, 60_000);

  describe('git index lock and the shared drain lock', () => {
    const indexLock = () => path.join(tmpHome, '.git', 'index.lock');
    const age = (p: string, ms: number) => { const t = new Date(Date.now() - ms); fs.utimesSync(p, t, t); };

    test('a fresh index lock is left alone: status error, queue kept', () => {
      init();
      write(CLEAN, '# a plan\n');
      fs.writeFileSync(indexLock(), '');
      expect(drain().status).toBe(0);
      const s = statusJson();
      expect(s.status).toBe('error');
      expect(s.message).toContain('index lock');
      expect(s.drainable).toBe(1);
      expect(fs.existsSync(indexLock())).toBe(true);
      expect(spoolText()).toContain(CLEAN);
      expect(remoteFiles()).not.toContain(CLEAN);
    });

    test('an index lock older than 10 minutes is cleared under the drain lock and the queue syncs', () => {
      init();
      write(CLEAN, '# a plan\n');
      fs.writeFileSync(indexLock(), '');
      age(indexLock(), 11 * 60_000);
      expect(drain().status).toBe(0);
      expect(fs.existsSync(indexLock())).toBe(false);
      expect(statusJson().status).toBe('ok');
      expect(statusJson().message).toContain('stale git index lock');
      expect(remoteFiles()).toContain(CLEAN);
    });

    test('an old index lock while another writer holds the drain lock is left alone', () => {
      init();
      write(CLEAN, '# a plan\n');
      const lockDir = path.join(tmpHome, '.brain-sync.lock.d');
      fs.mkdirSync(lockDir);
      fs.writeFileSync(path.join(lockDir, 'pid'), `${process.pid}\n`);
      fs.writeFileSync(indexLock(), '');
      age(indexLock(), 60 * 60_000);
      const statusBefore = fs.existsSync(path.join(tmpHome, '.brain-sync-status.json')) ? statusRaw() : null;
      expect(drain().status).toBe(0);
      expect(fs.existsSync(indexLock())).toBe(true);
      expect(fs.existsSync(path.join(tmpHome, '.brain-sync-status.json')) ? statusRaw() : null).toBe(statusBefore);
      expect(spoolText()).toContain(CLEAN);
      expect(fs.readFileSync(path.join(lockDir, 'pid'), 'utf-8').trim()).toBe(String(process.pid));
    });

    _test('a concurrent writer: init waits for the drain lock, and gives up after the wait', async () => {
      init();
      const holder = Bun.spawn(['bash', '-c', `. '${path.join(BIN, 'gstack-brain-lock.sh')}'; gstack_brain_lock_acquire "$1" try || exit 9; echo held; sleep 3; gstack_brain_lock_release`, '_', tmpHome], { stdout: 'pipe' });
      const reader = holder.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('held');
      // A drain skips while the lock is held; init with no wait budget refuses.
      write(CLEAN, '# a plan\n');
      expect(drain().status).toBe(0);
      expect(spoolText()).toContain(CLEAN);
      const refused = run(['gstack-artifacts-init', '--remote', bareRemote], { env: { GSTACK_BRAIN_LOCK_WAIT: '0' } });
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain('another gstack sync');
      // With a wait budget, init runs once the holder releases.
      const waited = Bun.spawn([path.join(BIN, 'gstack-artifacts-init'), '--remote', bareRemote], {
        env: { ...process.env, HOME: tmpHome, GSTACK_HOME: tmpHome, GSTACK_BRAIN_LOCK_WAIT: '20' }, stdout: 'pipe', stderr: 'pipe',
      });
      expect(await waited.exited).toBe(0);
      expect(await holder.exited).toBe(0);
      expect(fs.existsSync(path.join(tmpHome, '.brain-sync.lock.d'))).toBe(false);
      expect(drain().status).toBe(0);
      expect(remoteFiles()).toContain(CLEAN);
    }, 60_000);
  });

  describe('commit failures keep the queue', () => {
    for (const [name, hook] of [['a rejecting pre-commit hook', 'pre-commit'], ['a commit failure after staging (commit-msg)', 'commit-msg']]) {
      test(name, () => {
        init();
        write(CLEAN, '# a plan\n');
        const hookPath = path.join(tmpHome, '.git', 'hooks', hook);
        const original = fs.existsSync(hookPath) ? fs.readFileSync(hookPath) : null;
        fs.writeFileSync(hookPath, '#!/bin/sh\necho "refusing this commit" >&2\nexit 1\n', { mode: 0o755 });
        const before = git(['rev-list', '--count', 'HEAD']).stdout.trim();
        expect(drain().status).toBe(0);
        const s = statusJson();
        expect(s.status).toBe('error');
        expect(s.message).toContain('git commit failed');
        expect(s.drainable).toBe(1);
        expect(git(['rev-list', '--count', 'HEAD']).stdout.trim()).toBe(before);
        expect(staged()).toBe('');
        expect(spoolText()).toContain(CLEAN);
        if (original) fs.writeFileSync(hookPath, original); else fs.rmSync(hookPath);
        drain();
        expect(statusJson().status).toBe('ok');
        expect(remoteFiles()).toContain(CLEAN);
      });
    }
  });

  test('a push that keeps failing stays push_failed on the empty-queue runs after it', () => {
    init();
    write(CLEAN, '# a plan\n');
    drain();
    const hook = path.join(bareRemote, 'hooks', 'pre-receive');
    fs.writeFileSync(hook, '#!/bin/sh\necho "403 forbidden" >&2\nexit 1\n', { mode: 0o755 });
    write(CLEAN, '# a plan, revised\n');
    drain();
    expect(statusJson().status).toBe('push_failed');
    // The queue is empty now and the detector retry is throttled: still failed.
    drain();
    expect(spoolFiles()).toEqual([]);
    expect(statusJson().status).toBe('push_failed');
    expect(statusJson().message).toContain('not pushed yet');
  });

  // #4418: a drain whose queue held records but committed nothing used to
  // write idle over a push_failed whose commits were still unpushed.
  for (const [name, requeue] of [
    ['a queued file with no new changes', (CLEAN_PATH: string) => run(['gstack-brain-enqueue', CLEAN_PATH])],
    ['a queued file that is gone from disk', () => run(['gstack-brain-enqueue', 'projects/p/ceo-plans/gone.md'])],
  ] as const) {
    test(`a push that keeps failing stays push_failed after a drain of ${name} (#4418)`, () => {
      init();
      write(CLEAN, '# a plan\n');
      drain();
      const hook = path.join(bareRemote, 'hooks', 'pre-receive');
      fs.writeFileSync(hook, '#!/bin/sh\necho "403 forbidden" >&2\nexit 1\n', { mode: 0o755 });
      write(CLEAN, '# a plan, revised\n');
      drain();
      expect(statusJson().status).toBe('push_failed');
      requeue(CLEAN);
      expect(spoolFiles()).toHaveLength(1);
      drain();
      expect(spoolFiles()).toEqual([]);
      const s = statusJson();
      expect(s.status).toBe('push_failed');
      expect(s.message).toContain('1 local commit(s) are not pushed yet');
      expect(run(['gstack-brain-sync', '--attention']).stdout).toContain('status=push_failed');
      fs.rmSync(hook);
      fs.writeFileSync(path.join(tmpHome, '.brain-last-push-attempt'), '0');
      drain();
      expect(statusJson().status).not.toBe('push_failed');
      expect(remoteShow(CLEAN).stdout).toContain('revised');
    });
  }

  // #4445: a skill started where the project slug is empty spooled
  // projects//timeline.jsonl; git staged it as projects/timeline.jsonl, the
  // index check refused the batch, and every later record waited behind it.
  test('enqueue refuses a path with an empty, "." or ".." component (#4445)', () => {
    init();
    for (const bad of ['projects//timeline.jsonl', '/projects/p/timeline.jsonl', 'projects/p/', 'projects/./p/timeline.jsonl', 'projects/../timeline.jsonl']) {
      const r = run(['gstack-brain-enqueue', bad]);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('malformed path');
    }
    expect(spoolFiles()).toEqual([]);
    expect(run(['gstack-brain-enqueue', CLEAN]).status).toBe(0);
    expect(spoolFiles()).toHaveLength(1);
  });

  test('a malformed queued path is dropped and reported; the rest of the queue syncs (#4445)', () => {
    init();
    fs.writeFileSync(path.join(tmpHome, 'projects/timeline.jsonl'), '{"skill":"codex","event":"started"}\n');
    seedSpool('{"file":"projects//timeline.jsonl","ts":"2026-11-17T13:06:00Z"}');
    write(CLEAN, '# a plan\n');
    const r = drain();
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('1 queued record(s) with a malformed path');
    const s = statusJson();
    expect(s.status).toBe('ok');
    expect(s.message).toContain('pushed 1 file(s)');
    expect(s.message).toContain('dropped 1 queued record(s) with a malformed path');
    expect(remoteFiles()).toContain(CLEAN);
    expect(remoteFiles()).not.toContain('projects/timeline.jsonl');
    expect(staged()).toBe('');
    expect(spoolFiles()).toEqual([]);
    const drops = JSON.parse(fs.readFileSync(path.join(tmpHome, '.brain-sync-drops.json'), 'utf-8'));
    expect(drops.dropped.invalid).toEqual(['projects//timeline.jsonl']);
  });

  // #5474: a queued file inside an embedded git repository (dir, worktree/submodule
  // .git file, or .git symlink) is ignored by git add with exit 0; verify() then
  // refused the entire cross-project batch without naming the offending path.
  describe('embedded git repository isolation and mismatch path diagnostics (#5474)', () => {
    function makeCommittedRepo(dir: string) {
      fs.mkdirSync(dir, { recursive: true });
      expect(git(['init', '-q', '-b', 'main'], dir).status).toBe(0);
      fs.writeFileSync(path.join(dir, 'README.md'), '# embedded\n');
      expect(git(['add', 'README.md'], dir).status).toBe(0);
      expect(git(['-c', 'user.email=a@b.c', '-c', 'user.name=x', 'commit', '-qm', 'init'], dir).status).toBe(0);
    }

    test('enqueue refuses files inside embedded .git dir, .git worktree file, .git symlink, or .git component (#5474)', () => {
      init();
      const extBase = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-sync-ext-'));
      try {
        // Committed embedded repo (.git dir) + nested subdir
        const packDir = path.join(tmpHome, 'projects', 'pack');
        makeCommittedRepo(packDir);
        fs.writeFileSync(path.join(packDir, 'timeline.jsonl'), '{"skill":"y"}\n');
        fs.mkdirSync(path.join(packDir, 'sub', 'deep'), { recursive: true });
        fs.writeFileSync(path.join(packDir, 'sub', 'deep', 'learnings.jsonl'), '{"insight":"nested"}\n');

        // Unborn embedded repo (.git dir, no commits)
        const unbornDir = path.join(tmpHome, 'projects', 'unborn');
        fs.mkdirSync(unbornDir, { recursive: true });
        expect(git(['init', '-q', '-b', 'main'], unbornDir).status).toBe(0);
        fs.writeFileSync(path.join(unbornDir, 'timeline.jsonl'), '{"skill":"u"}\n');

        // Embedded git worktree (.git regular file)
        const extRepo = path.join(extBase, 'ext-repo');
        makeCommittedRepo(extRepo);
        const wtDir = path.join(tmpHome, 'projects', 'wt');
        expect(git(['worktree', 'add', '-q', '-b', 'wt-branch', wtDir], extRepo).status).toBe(0);
        expect(fs.statSync(path.join(wtDir, '.git')).isFile()).toBe(true);
        fs.writeFileSync(path.join(wtDir, 'timeline.jsonl'), '{"skill":"w"}\n');

        // Embedded .git dangling symlink (must detect via lstat without following)
        const symGitDir = path.join(tmpHome, 'projects', 'symgit');
        fs.mkdirSync(symGitDir, { recursive: true });
        fs.symlinkSync(path.join(extBase, 'nonexistent-git'), path.join(symGitDir, '.git'));
        fs.writeFileSync(path.join(symGitDir, 'timeline.jsonl'), '{"skill":"s"}\n');

        for (const bad of [
          'projects/pack/timeline.jsonl',
          'projects/pack/sub/deep/learnings.jsonl',
          'projects/unborn/timeline.jsonl',
          'projects/wt/timeline.jsonl',
          'projects/symgit/timeline.jsonl',
          'projects/pack/.git/timeline.jsonl',
        ]) {
          const r = run(['gstack-brain-enqueue', bad]);
          expect(r.status).not.toBe(0);
          expect(r.stderr).toContain('embedded git repository');
        }
        expect(spoolFiles()).toEqual([]);

        // Leaf symlink pointing into an external git repo must NOT follow outside root
        fs.writeFileSync(path.join(extRepo, 'plan.md'), '# external plan\n');
        const leafRel = 'projects/p/ceo-plans/leaf-link.md';
        fs.mkdirSync(path.join(tmpHome, 'projects/p/ceo-plans'), { recursive: true });
        fs.symlinkSync(path.join(extRepo, 'plan.md'), path.join(tmpHome, leafRel));
        expect(run(['gstack-brain-enqueue', leafRel]).status).toBe(0);
        expect(spoolFiles()).toHaveLength(1);

        // Symlinked ancestor directory pointing to an external git repo must NOT be followed
        fs.symlinkSync(extRepo, path.join(tmpHome, 'projects', 'ext-dir-link'));
        const symDirEnqueue = run(['gstack-brain-enqueue', 'projects/ext-dir-link/timeline.jsonl']);
        expect(symDirEnqueue.status).toBe(0);
        expect(symDirEnqueue.stderr).not.toContain('embedded git repository');
      } finally {
        fs.rmSync(extBase, { recursive: true, force: true });
      }
    });

    test('queued files inside embedded .git dir and .git worktree file are dropped cleanly while healthy projects still drain (#5474)', () => {
      init();
      const extBase = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-sync-ext-'));
      try {
        const healthyRel = 'projects/foo-bar/timeline.jsonl';
        write(healthyRel, '{"skill":"x"}\n');

        // Direct embedded repo (.git dir)
        const packDir = path.join(tmpHome, 'projects', 'pack');
        makeCommittedRepo(packDir);
        const packRel = 'projects/pack/timeline.jsonl';
        fs.writeFileSync(path.join(tmpHome, packRel), '{"skill":"y"}\n');

        // Deeply nested third-party clone inside a project dir (exact #5474 layout)
        const nestedRepo = path.join(tmpHome, 'projects', 'slug', 'trials', 'packs', 'repo');
        makeCommittedRepo(nestedRepo);
        const nestedRel = 'projects/slug/trials/packs/repo/learnings.jsonl';
        fs.writeFileSync(path.join(tmpHome, nestedRel), '{"insight":"nested"}\n');

        // Embedded git worktree (.git regular file)
        const extRepo = path.join(extBase, 'ext-repo');
        makeCommittedRepo(extRepo);
        const wtDir = path.join(tmpHome, 'projects', 'wt');
        expect(git(['worktree', 'add', '-q', '-b', 'wt-branch', wtDir], extRepo).status).toBe(0);
        const wtRel = 'projects/wt/timeline.jsonl';
        fs.writeFileSync(path.join(tmpHome, wtRel), '{"skill":"w"}\n');

        // Embedded .git dangling symlink
        const symGitDir = path.join(tmpHome, 'projects', 'symgit');
        fs.mkdirSync(symGitDir, { recursive: true });
        fs.symlinkSync(path.join(extBase, 'missing-target'), path.join(symGitDir, '.git'));
        const symRel = 'projects/symgit/timeline.jsonl';
        fs.writeFileSync(path.join(tmpHome, symRel), '{"skill":"s"}\n');

        // Seed spool directly (simulating pre-existing queued records before upgrade)
        for (const rel of [packRel, nestedRel, wtRel, symRel]) {
          seedSpool(JSON.stringify({ file: rel, ts: '2026-12-15T00:00:00Z' }));
        }

        const r = drain();
        expect(r.status).toBe(0);
        expect(r.stderr).toContain('dropped 4 queued record(s) inside embedded git repo(s)');
        expect(r.stderr).toContain(packRel);
        expect(r.stderr).toContain(wtRel);

        const s = statusJson();
        expect(s.status).toBe('ok');
        expect(s.message).toContain('pushed 1 file(s)');
        expect(s.message).toContain('embedded git repo(s)');
        expect(s.message).toContain(packRel);
        expect(s.message).toContain(wtRel);
        expect(s.message).toContain('.brain-sync-drops.json');

        // Healthy record synced; embedded-repo records never entered index or remote; queue cleared
        expect(remoteFiles()).toContain(healthyRel);
        for (const rel of [packRel, nestedRel, wtRel, symRel]) {
          expect(remoteFiles()).not.toContain(rel);
        }
        expect(staged()).toBe('');
        expect(spoolFiles()).toEqual([]);

        const dropsPath = path.join(tmpHome, '.brain-sync-drops.json');
        expect(fs.existsSync(dropsPath)).toBe(true);
        if (process.platform !== 'win32') {
          expect(fs.statSync(dropsPath).mode & 0o777).toBe(0o600);
        }
        const drops = JSON.parse(fs.readFileSync(dropsPath, 'utf-8'));
        expect(drops.dropped.embedded_git.sort()).toEqual([packRel, nestedRel, symRel, wtRel].sort());

        // Subsequent drain is idle, not stuck in error
        expect(drain().status).toBe(0);
        expect(statusJson().status).toBe('idle');

        // Queue with ONLY an embedded-repo entry drops cleanly and settles idle
        seedSpool(JSON.stringify({ file: packRel, ts: '2026-12-15T00:01:00Z' }));
        const onlyEmbedded = drain();
        expect(onlyEmbedded.status).toBe(0);
        expect(onlyEmbedded.stderr).toContain(packRel);
        expect(statusJson().status).toBe('idle');
        expect(statusJson().message).toContain('1 embedded-git dropped');
        expect(statusJson().message).toContain(packRel);
        expect(spoolFiles()).toEqual([]);

        // Upgrade self-heal: a healthy file already left staged from a pre-fix
        // refused drain commits and pushes cleanly once the embedded-repo entry drops
        const healRel = 'projects/foo-bar/learnings.jsonl';
        write(healRel, '{"insight":"recovered"}\n');
        expect(git(['add', '-f', '--', healRel]).status).toBe(0);
        seedSpool(JSON.stringify({ file: packRel, ts: '2026-12-15T00:02:00Z' }));
        const healed = drain();
        expect(healed.status).toBe(0);
        expect(statusJson().status).toBe('ok');
        expect(remoteFiles()).toContain(healRel);
        expect(staged()).toBe('');
        expect(spoolFiles()).toEqual([]);
      } finally {
        fs.rmSync(extBase, { recursive: true, force: true });
      }
    });

    test('stranded staged entries for newly embedded-git queued artifacts are unstaged before verification while unrelated staging still refuses (#5474)', () => {
      init();
      // Case 1: interrupted drain staged projects/was-clean/learnings.jsonl and its
      // .repo-identity companion before projects/was-clean/.git was created; next
      // drain has a healthy sibling queued and must recover without deadlocking.
      const wasCleanRel = 'projects/was-clean/learnings.jsonl';
      const wasCleanIdRel = 'projects/was-clean/.repo-identity';
      write(wasCleanRel, '{"insight":"before-git-init"}\n');
      write(wasCleanIdRel, 'remote:example.invalid/acme/was-clean\n', false);
      expect(git(['add', '-f', '--', wasCleanRel, wasCleanIdRel]).status).toBe(0);
      makeCommittedRepo(path.join(tmpHome, 'projects/was-clean'));

      const healthyRel = 'projects/healthy-after/learnings.jsonl';
      write(healthyRel, '{"insight":"healthy-sibling"}\n');

      const r1 = drain();
      expect(r1.status).toBe(0);
      expect(statusJson().status).toBe('ok');
      expect(remoteFiles()).toContain(healthyRel);
      expect(remoteFiles()).not.toContain(wasCleanRel);
      expect(remoteFiles()).not.toContain(wasCleanIdRel);
      expect(staged()).toBe('');
      expect(spoolFiles()).toEqual([]);

      // Case 2: ONLY the newly embedded-git artifact is queued while stranded in
      // the index (empty stageable set); it must be unstaged so a later healthy
      // drain does not trip on unrelated staged.
      const onlyRel = 'projects/only-staged/learnings.jsonl';
      write(onlyRel, '{"insight":"only-staged"}\n');
      expect(git(['add', '-f', '--', onlyRel]).status).toBe(0);
      makeCommittedRepo(path.join(tmpHome, 'projects/only-staged'));

      const r2 = drain();
      expect(r2.status).toBe(0);
      expect(statusJson().status).toBe('idle');
      expect(staged()).toBe('');
      expect(spoolFiles()).toEqual([]);

      const laterHealthy = 'projects/later-healthy/learnings.jsonl';
      write(laterHealthy, '{"insight":"after-empty-drop"}\n');
      const r2Next = drain();
      expect(r2Next.status).toBe(0);
      expect(statusJson().status).toBe('ok');
      expect(remoteFiles()).toContain(laterHealthy);
      expect(staged()).toBe('');

      // Case 3 (negative control): genuinely unrelated manually staged file must
      // STILL be preserved and refused by verification even while an excluded
      // embedded-git artifact is reconciled.
      const ctrlEmbRel = 'projects/was-clean-ctrl/learnings.jsonl';
      write(ctrlEmbRel, '{"insight":"ctrl-emb"}\n');
      expect(git(['add', '-f', '--', ctrlEmbRel]).status).toBe(0);
      makeCommittedRepo(path.join(tmpHome, 'projects/was-clean-ctrl'));

      const manualExtra = 'projects/stray-manual/ceo-plans/extra.md';
      write(manualExtra, '# manually staged\n', false);
      expect(git(['add', '-f', '--', manualExtra]).status).toBe(0);

      const ctrlHealthy = 'projects/healthy-ctrl/learnings.jsonl';
      write(ctrlHealthy, '{"insight":"ctrl-healthy"}\n');

      const r3 = drain();
      expect(r3.status).toBe(0);
      expect(r3.stderr).toContain('unrelated staged');
      expect(r3.stderr).toContain(manualExtra);
      expect(statusJson().status).toBe('error');
      expect(staged()).toContain(manualExtra);
      expect(staged()).not.toContain(ctrlEmbRel);
      expect(remoteFiles()).not.toContain(manualExtra);
      expect(remoteFiles()).not.toContain(ctrlHealthy);
    });

    test('leaf symlink pointing into an external git repo drains cleanly without following outside root (#5474)', () => {
      init();
      const extBase = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-sync-ext-'));
      try {
        const extRepo = path.join(extBase, 'ext-repo');
        makeCommittedRepo(extRepo);
        fs.writeFileSync(path.join(extRepo, 'plan.md'), '# external plan\n');
        const leafRel = 'projects/p/ceo-plans/leaf-link.md';
        fs.mkdirSync(path.join(tmpHome, 'projects/p/ceo-plans'), { recursive: true });
        fs.symlinkSync(path.join(extRepo, 'plan.md'), path.join(tmpHome, leafRel));
        expect(run(['gstack-brain-enqueue', leafRel]).status).toBe(0);
        expect(drain().status).toBe(0);
        expect(statusJson().status).toBe('ok');
        expect(remoteFiles()).toContain(leafRel);
        expect(spoolFiles()).toEqual([]);
      } finally {
        fs.rmSync(extBase, { recursive: true, force: true });
      }
    });

    test('genuine staged/index mismatches still fail closed and name offending paths in stderr and --status (#5474)', () => {
      init();
      // Case A: silent git add no-op (missing from index)
      write(CLEAN, '# queued plan\n');
      const before = git(['rev-parse', 'HEAD']).stdout;
      const shim = gitShim('case " $* " in *" add "*) exit 0;; esac');
      const missingRes = drain(shim.env);
      expect(missingRes.status).toBe(0);
      expect(missingRes.stderr).toContain('staged artifact validation refused');
      expect(missingRes.stderr).toContain('missing from index');
      expect(missingRes.stderr).toContain(CLEAN);
      const sMissing = statusJson();
      expect(sMissing.status).toBe('error');
      expect(sMissing.message).toContain('staged artifact validation refused');
      expect(sMissing.message).toContain('missing from index');
      expect(sMissing.message).toContain(CLEAN);
      expect(run(['gstack-brain-sync', '--status']).stdout).toContain(CLEAN);
      expect(spoolText()).toContain(CLEAN);
      expect(git(['rev-parse', 'HEAD']).stdout).toBe(before);
      expect(remoteFiles()).not.toContain(CLEAN);

      // Case B: unrelated manually staged entry
      const extra = 'projects/p/ceo-plans/manual.md';
      write(extra, '# manually staged\n', false);
      expect(git(['add', '-f', '--', extra]).status).toBe(0);
      const extraRes = drain();
      expect(extraRes.status).toBe(0);
      expect(extraRes.stderr).toContain('unrelated staged');
      expect(extraRes.stderr).toContain(extra);
      const sExtra = statusJson();
      expect(sExtra.status).toBe('error');
      expect(sExtra.message).toContain('unrelated staged');
      expect(sExtra.message).toContain(extra);
      expect(staged()).toContain(extra);
      expect(remoteFiles()).not.toContain(extra);
      expect(remoteFiles()).not.toContain(CLEAN);
    });

    test('index mismatch diagnostics bound path count, sanitize control chars, and redact token-shaped names (#5474)', () => {
      init();
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-sync-diag-'));
      try {
        const reqFile = path.join(scratch, 'requested.txt');
        const namesFile = path.join(scratch, 'names.z');
        const tokenName = 'projects/p/ceo-plans/' + 'AKIA' + 'ABCDEFGHIJKLMNOP' + '.md';
        const ctrlName = 'projects/p/ceo-plans/esc\x1b[31m-plan.md';
        const many = [
          tokenName,
          ctrlName,
          'projects/p/ceo-plans/m1.md',
          'projects/p/ceo-plans/m2.md',
          'projects/p/ceo-plans/m3.md',
          'projects/p/ceo-plans/m4.md',
          'projects/p/ceo-plans/m5.md',
        ];
        fs.writeFileSync(reqFile, many.join('\n') + '\n');
        fs.writeFileSync(namesFile, '');
        const res = spawnSync('python3', [path.join(BIN, 'gstack-brain-sync-index.py'), tmpHome, reqFile, namesFile], {
          encoding: 'utf-8',
          timeout: 30_000,
        });
        expect(res.status).toBe(1);
        expect(res.stderr).toContain('missing from index:');
        expect(res.stderr).toContain('(+2 more)');
        expect(res.stderr).toContain('[REDACTED]');
        expect(res.stderr).not.toContain('AKIA' + 'ABCDEFGHIJKLMNOP');
        expect(res.stderr).not.toContain('\x1b');
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    });

    test('reconciling a stranded staged embedded-git entry runs before case-collision holds under core.ignorecase=false (#5474)', () => {
      init();
      expect(git(['config', 'core.ignorecase', 'false']).status).toBe(0);

      // Stranded uncommitted staged entry inside a directory that later gains .git
      const embRel = 'projects/MyApp/ceo-plans/nested/plan.md';
      write(embRel, '# staged before nested git init\n');
      expect(git(['add', '-f', '--', embRel]).status).toBe(0);
      makeCommittedRepo(path.join(tmpHome, 'projects/MyApp/ceo-plans/nested'));

      // Case-colliding healthy sibling queued in the same drain must sync on the first pass
      const siblingRel = 'projects/myapp/ceo-plans/sibling.md';
      write(siblingRel, '# healthy lowercase sibling\n');

      const r = drain();
      expect(r.status).toBe(0);
      const s = statusJson();
      expect(s.status).toBe('ok');
      expect(s.case_held).toBe(0);
      expect(remoteFiles()).toContain(siblingRel);
      expect(remoteFiles()).not.toContain(embRel);
      expect(staged()).toBe('');
      expect(spoolFiles()).toEqual([]);

      // Negative control: if the embedded-git path was already committed in HEAD,
      // resetting the index keeps HEAD's tracked spelling so a case-colliding sibling
      // is still held as a real collision.
      const trackedEmbRel = 'projects/TrackedCase/ceo-plans/nested/plan.md';
      write(trackedEmbRel, '# committed before nested git init\n');
      expect(drain().status).toBe(0);
      expect(statusJson().status).toBe('ok');
      expect(remoteFiles()).toContain(trackedEmbRel);

      write(trackedEmbRel, '# modified staged after commit\n');
      expect(git(['add', '-f', '--', trackedEmbRel]).status).toBe(0);
      makeCommittedRepo(path.join(tmpHome, 'projects/TrackedCase/ceo-plans/nested'));

      const collidingSibling = 'projects/trackedcase/ceo-plans/sibling.md';
      write(collidingSibling, '# collides with tracked HEAD spelling\n');

      const r2 = drain();
      expect(r2.status).toBe(0);
      const s2 = statusJson();
      expect(s2.status).toBe('collision');
      expect(s2.case_held).toBe(1);
      expect(remoteFiles()).not.toContain(collidingSibling);
      expect(staged()).toBe('');
    });

    test('unborn-HEAD reconciliation unstages a modified staged embedded-git file without deleting working-tree edits (#5474)', () => {
      const unbornWork = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-sync-unborn-'));
      try {
        const unbornBare = path.join(unbornWork, 'remote.git');
        const unbornHome = path.join(unbornWork, 'home');
        expect(spawnSync('git', ['init', '--bare', '-q', '-b', 'main', unbornBare], { encoding: 'utf-8', timeout: 30_000 }).status).toBe(0);
        fs.mkdirSync(unbornHome, { recursive: true });
        expect(git(['init', '-q', '-b', 'main'], unbornHome).status).toBe(0);
        expect(git(['remote', 'add', 'origin', unbornBare], unbornHome).status).toBe(0);
        fs.writeFileSync(path.join(unbornHome, '.brain-allowlist'), 'projects/*/learnings.jsonl\n');
        fs.writeFileSync(path.join(unbornHome, '.brain-privacy-map.json'), JSON.stringify([{ pattern: 'projects/*/learnings.jsonl', class: 'artifact' }]) + '\n');
        expect(run(['gstack-config', 'set', 'artifacts_sync_mode', 'full'], { env: { GSTACK_HOME: unbornHome } }).status).toBe(0);
        expect(git(['rev-parse', '-q', '--verify', 'HEAD'], unbornHome).status).not.toBe(0);

        const embRel = 'projects/unborn-emb/learnings.jsonl';
        fs.mkdirSync(path.join(unbornHome, 'projects/unborn-emb'), { recursive: true });
        fs.writeFileSync(path.join(unbornHome, embRel), '{"insight":"v1-staged"}\n');
        expect(run(['gstack-brain-enqueue', embRel], { env: { GSTACK_HOME: unbornHome } }).status).toBe(0);
        expect(git(['add', '-f', '--', embRel], unbornHome).status).toBe(0);

        // Modify working-tree copy after staging so index != worktree while HEAD is unborn
        fs.writeFileSync(path.join(unbornHome, embRel), '{"insight":"v2-modified-on-disk"}\n');
        makeCommittedRepo(path.join(unbornHome, 'projects/unborn-emb'));

        const res = run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: unbornHome } });
        expect(res.status).toBe(0);
        const s = JSON.parse(fs.readFileSync(path.join(unbornHome, '.brain-sync-status.json'), 'utf-8'));
        expect(s.status).toBe('idle');
        expect(s.message).toContain('1 embedded-git dropped');
        expect(git(['diff', '--cached', '--name-only'], unbornHome).stdout.trim()).toBe('');
        expect(fs.readFileSync(path.join(unbornHome, embRel), 'utf-8')).toBe('{"insight":"v2-modified-on-disk"}\n');

        const remainingSpool = fs.readdirSync(path.join(unbornHome, '.brain-queue.d')).filter((f) => f.endsWith('.json'));
        expect(remainingSpool).toEqual([]);
      } finally {
        fs.rmSync(unbornWork, { recursive: true, force: true });
      }
    });

    test('path diagnostics redact underscore-suffixed tokens and hyphen-ending JWTs without over-redacting normal paths (#5474)', () => {
      init();
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-sync-diag-bounds-'));
      try {
        const reqFile = path.join(scratch, 'requested.txt');
        const namesFile = path.join(scratch, 'names.z');
        fs.writeFileSync(namesFile, '');

        const diagnoseMissing = (paths: string[]) => {
          fs.writeFileSync(reqFile, paths.join('\n') + '\n');
          const res = spawnSync('python3', [path.join(BIN, 'gstack-brain-sync-index.py'), tmpHome, reqFile, namesFile], {
            encoding: 'utf-8',
            timeout: 30_000,
          });
          expect(res.status).toBe(1);
          expect(res.stderr).toContain('missing from index:');
          return res.stderr;
        };

        const stripeSk = ['sk', 'live', 'AbCdEf0123456789AbCdEf01'].join('_');
        const stripeRk = ['rk', 'live', 'ZyXwVu9876543210ZyXwVu98'].join('_');
        const slackTok = 'xox' + 'b-' + '1234567890' + 'abcdef';
        const slackHyphenTok = 'xox' + 'p-' + '1234567890' + '-' + 'abcdef';
        const npmTok = 'npm_' + 'A1b2C3d4E5f6'.repeat(3);
        const jwtHyphen10 = 'eyJ' + 'abcdefghij' + '.' + 'klmnopqrst' + '.' + 'uvwxyz123-';
        const jwtHyphen11 = 'eyJ' + 'abcdefghij' + '.' + 'klmnopqrst' + '.' + 'uvwxyz1234-';

        const positiveCases: Array<[string, string, string]> = [
          [stripeSk, `projects/p/ceo-plans/${stripeSk}_backup.md`, 'projects/p/ceo-plans/[REDACTED]_backup.md'],
          [stripeRk, `projects/p/ceo-plans/${stripeRk}_notes.md`, 'projects/p/ceo-plans/[REDACTED]_notes.md'],
          [slackTok, `projects/p/ceo-plans/${slackTok}_export.md`, 'projects/p/ceo-plans/[REDACTED]_export.md'],
          [slackHyphenTok, `projects/p/ceo-plans/${slackHyphenTok}_dump.md`, 'projects/p/ceo-plans/[REDACTED]_dump.md'],
          [npmTok, `projects/p/ceo-plans/${npmTok}_cache.md`, 'projects/p/ceo-plans/[REDACTED]_cache.md'],
          [jwtHyphen10, `projects/p/ceo-plans/${jwtHyphen10}.md`, 'projects/p/ceo-plans/[REDACTED].md'],
          [jwtHyphen11, `projects/p/ceo-plans/${jwtHyphen11}.md`, 'projects/p/ceo-plans/[REDACTED].md'],
        ];

        for (const [secret, rawPath, expectedPath] of positiveCases) {
          const stderr = diagnoseMissing([rawPath]);
          expect(stderr).toContain(expectedPath);
          expect(stderr).not.toContain(secret);
        }
        expect(diagnoseMissing([`projects/p/ceo-plans/${slackHyphenTok}_dump.md`])).not.toContain('abcdef_dump');
        expect(diagnoseMissing([`projects/p/ceo-plans/${jwtHyphen11}.md`])).not.toContain('[REDACTED]-.md');

        // Negative controls: normal paths, short lookalikes, wrong-length npm token,
        // and alphanumeric-prefixed strings must stay verbatim without over-redaction.
        const negativeControls = [
          'projects/acme-app/ceo-plans/2026-12-15-launch_plan.md',
          'projects/p/ceo-plans/npm_package_manager_configuration_notes.md',
          'projects/p/ceo-plans/' + ['sk', 'live', 'short123'].join('_') + '_plan.md',
          'projects/p/ceo-plans/' + 'xox' + 'b-short_plan.md',
          'projects/p/ceo-plans/' + 'npm_' + 'A1b2C3d4E5'.repeat(4) + '.md',
          'projects/p/ceo-plans/eyJshort.short.short-.md',
          'projects/p/ceo-plans/ma' + stripeSk + '_doc.md',
          'projects/p/ceo-plans/my' + npmTok + '_doc.md',
          'projects/p/ceo-plans/k' + jwtHyphen10 + '.md',
        ];
        for (let i = 0; i < negativeControls.length; i += 3) {
          const batch = negativeControls.slice(i, i + 3);
          const stderr = diagnoseMissing(batch);
          for (const p of batch) {
            expect(stderr).toContain(p);
          }
          expect(stderr).not.toContain('[REDACTED]');
        }
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    });
  });

  describe('coupled groups (decision log and its active snapshot)', () => {
    test('a clean update publishes the group in one commit', () => {
      init();
      writeDecisions(['a']);
      drain();
      writeDecisions(['a', 'bb']);
      drain();
      expect(statusJson().status).toBe('ok');
      const last = spawnSync('git', ['--git-dir=' + bareRemote, 'show', '--name-only', '--format=', 'main'], { encoding: 'utf-8', timeout: 30_000 }).stdout;
      expect(last).toContain(LOG);
      expect(last).toContain(SNAP);
      expect(remoteShow(SNAP).stdout).toContain('"bb"');
    });

    test('a generation whose snapshot does not match its log waits, then publishes whole', () => {
      init();
      writeDecisions(['a']);
      drain();
      // The log gained a decision; the snapshot is not rebuilt yet.
      writeDecisions(['a', 'bb'], ['a']);
      drain();
      const s = statusJson();
      expect(s.status).toBe('idle');
      expect(s.drainable).toBe(2);
      expect(s.message).toContain('consistent generation');
      expect(remoteShow(LOG).stdout).not.toContain('"bb"');
      expect(spoolText()).toContain(LOG);
      writeDecisions(['a', 'bb']);
      drain();
      expect(statusJson().status).toBe('ok');
      expect(remoteShow(LOG).stdout).toContain('"bb"');
      expect(remoteShow(SNAP).stdout).toContain('"bb"');
    });

    test('a held snapshot holds its log; a second machine restores a consistent generation', async () => {
      init();
      writeDecisions(['a']);
      drain();
      writeDecisions(['a', 'bb'], ['a', 'bb'], TOKEN);
      drain();
      const s = statusJson();
      expect(s.status).toBe('held');
      expect(s.held).toHaveLength(1);
      expect(s.held[0].path).toBe(SNAP);
      expect(s.held[0].dependents).toEqual([LOG]);
      expect(s.held_count).toBe(2);
      expect(s.held[0].fixes[1]).toContain('the files coupled with it');
      expect(remoteShow(LOG).stdout).not.toContain('"bb"');
      expect(spoolText()).toContain(LOG);

      const machineB = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-machineB-'));
      try {
        expect(run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
        const { decisionPaths, readSnapshot, readEvents, computeActive } = await import('../lib/gstack-decision');
        const paths = decisionPaths('p', machineB);
        const fromSnapshot = readSnapshot(paths).map((d) => d.id).sort();
        const fromLog = computeActive(readEvents(paths)).map((d) => d.id).sort();
        expect(fromSnapshot).toEqual(['a']);
        expect(fromLog).toEqual(fromSnapshot);
      } finally {
        fs.rmSync(machineB, { recursive: true, force: true });
      }
    });

    test('skipping the blocking path stops the whole group; unskipping publishes it whole', () => {
      init();
      writeDecisions(['a']);
      drain();
      writeDecisions(['a', 'bb'], ['a', 'bb'], TOKEN);
      drain();
      expect(statusJson().status).toBe('held');
      run(['gstack-brain-sync', '--skip-file', SNAP]);
      drain();
      expect(statusJson().held_count).toBe(0);
      expect(spoolFiles()).toEqual([]);
      expect(remoteShow(LOG).stdout).not.toContain('"bb"');
      // Another decision while the group is skipped still never publishes the log alone.
      writeDecisions(['a', 'bb', 'ccc'], ['a', 'bb', 'ccc'], TOKEN);
      drain();
      expect(remoteShow(LOG).stdout).not.toContain('"ccc"');

      writeDecisions(['a', 'bb', 'ccc'], ['a', 'bb', 'ccc'], 'clean');
      run(['gstack-brain-sync', '--unskip-file', SNAP]);
      drain();
      expect(statusJson().status).toBe('ok');
      const last = spawnSync('git', ['--git-dir=' + bareRemote, 'show', '--name-only', '--format=', 'main'], { encoding: 'utf-8', timeout: 30_000 }).stdout;
      expect(last).toContain(LOG);
      expect(last).toContain(SNAP);
      expect(remoteShow(LOG).stdout).toContain('"ccc"');
      expect(remoteShow(SNAP).stdout).toContain('"ccc"');
    });

    describe('two machines that each log a decision between pushes (#4174)', () => {
      const ALOG = 'projects/acme-app/decisions.jsonl';
      const ASNAP = 'projects/acme-app/decisions.active.json';
      const PRE_FIX_ATTRIBUTES = [
        '# gstack-artifacts: merge drivers for cross-machine sync conflicts.',
        '*.jsonl merge=jsonl-append',
        'retros/*.md merge=union',
        'projects/*/designs/**/*.md merge=union',
        'projects/*/ceo-plans/**/*.md merge=union',
        'projects/*/*-design-*.md merge=union',
        'projects/*/*-test-plan-*.md merge=union',
        '',
      ].join('\n');
      let proj = '';
      let machineA = '';
      beforeEach(() => {
        proj = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-sync-proj-'));
        machineA = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-sync-machineA-'));
        expect(git(['init', '-q', '-b', 'main'], proj).status).toBe(0);
        expect(git(['remote', 'add', 'origin', 'https://example.invalid/acme/app.git'], proj).status).toBe(0);
      });
      afterEach(() => {
        fs.rmSync(proj, { recursive: true, force: true });
        fs.rmSync(machineA, { recursive: true, force: true });
      });
      function logDecision(home: string, decision: string): string {
        const r = spawnSync(path.join(BIN, 'gstack-decision-log'), [JSON.stringify({ decision, rationale: 'r', scope: 'repo', source: 'user' })], {
          cwd: proj,
          env: { ...process.env, HOME: tmpHome, GSTACK_HOME: home },
          encoding: 'utf-8',
          timeout: 30_000,
        });
        expect(r.stderr).toBe('');
        expect(r.status).toBe(0);
        return r.stdout.trim();
      }
      function setupMachineB(attributes: 'current' | 'pre-fix') {
        init();
        expect(git(['config', 'user.name', 'fixture']).status).toBe(0);
        expect(git(['config', 'user.email', 'fixture@example.com']).status).toBe(0);
        if (attributes === 'pre-fix') {
          fs.writeFileSync(path.join(tmpHome, '.gitattributes'), PRE_FIX_ATTRIBUTES);
          if (git(['diff', '--quiet', '--', '.gitattributes']).status !== 0) {
            expect(git(['commit', '-qm', 'gitattributes as gstack-artifacts-init wrote it before #4174', '--', '.gitattributes']).status).toBe(0);
            expect(git(['push', '-q', 'origin', 'HEAD']).status).toBe(0);
          }
        }
        const seed = logDecision(tmpHome, 'seed');
        expect(drain().status).toBe(0);
        expect(statusJson().status).toBe('ok');
        return seed;
      }
      function machineAPushesADecision(): string {
        expect(git(['clone', '-q', bareRemote, machineA]).status).toBe(0);
        const id = logDecision(machineA, 'decision on machine A');
        expect(git(['add', '-f', '--', ALOG, ASNAP], machineA).status).toBe(0);
        expect(git(['-c', 'user.name=peer', '-c', 'user.email=peer@example.com', 'commit', '-qm', 'sync A'], machineA).status).toBe(0);
        expect(git(['push', '-q', 'origin', 'HEAD'], machineA).status).toBe(0);
        return id;
      }
      /** An older gstack's --compact also dropped the redaction's marker. */
      function redactAndCompactOnA(id: string, gstack: 'older gstack' | 'this gstack') {
        for (const args of [['--redact', id], ['--compact']]) {
          const r = spawnSync(path.join(BIN, 'gstack-decision-log'), args, {
            cwd: proj,
            env: { ...process.env, HOME: tmpHome, GSTACK_HOME: machineA },
            encoding: 'utf-8',
            timeout: 30_000,
          });
          expect(r.status).toBe(0);
        }
        if (gstack === 'this gstack') return;
        const log = path.join(machineA, ALOG);
        fs.writeFileSync(log, fs.readFileSync(log, 'utf-8').split('\n').filter((l) => !l.includes('"redact"')).join('\n'));
      }
      async function expectPublishedSnapshotRebuiltFromMergedLog(ids: string[]) {
        const { computeActive } = await import('../lib/gstack-decision');
        const log = remoteShow(ALOG).stdout;
        const events = log.split('\n').filter(Boolean).map((l) => JSON.parse(l));
        expect(events.map((e) => e.id).sort()).toEqual([...ids].sort());
        const rebuilt = JSON.stringify(computeActive(events));
        expect(remoteShow(ASNAP).stdout).toBe(rebuilt);
        expect(fs.readFileSync(path.join(tmpHome, ASNAP), 'utf-8')).toBe(rebuilt);
        expect(git(['rev-list', '--left-right', '--count', 'HEAD...origin/main']).stdout.trim()).toBe('0\t0');
        expect(mergeHead()).toBe(false);
        expect(unmerged()).toBe('');
      }
      const unmerged = () => git(['ls-files', '--unmerged']).stdout.trim();
      const mergeHead = () => fs.existsSync(path.join(tmpHome, '.git', 'MERGE_HEAD'));

      for (const attributes of ['current', 'pre-fix'] as const) {
        test(`the retry merge rebuilds the snapshot from the merged log and publishes (${attributes} .gitattributes)`, async () => {
          const seed = setupMachineB(attributes);
          const a = machineAPushesADecision();
          const b = logDecision(tmpHome, 'decision on machine B');
          expect(drain().status).toBe(0);
          const s = statusJson();
          expect(s.message).not.toContain('Merge conflict');
          expect(s.status).toBe('ok');
          await expectPublishedSnapshotRebuiltFromMergedLog([seed, a, b]);
        });
      }

      test('a machine left holding a conflicting commit by an earlier failed merge recovers on its next drain', async () => {
        const seed = setupMachineB('pre-fix');
        const a = machineAPushesADecision();
        const b = logDecision(tmpHome, 'decision on machine B');
        const shim = gitShim('case " $* " in *" merge --no-edit "*) exit 1;; esac');
        expect(drain(shim.env).status).toBe(0);
        expect(statusJson().status).toBe('push_failed');
        expect(git(['rev-list', '--left-right', '--count', 'HEAD...origin/main']).stdout.trim()).toBe('1\t1');
        const c = logDecision(tmpHome, 'another decision on machine B');
        expect(drain().status).toBe(0);
        expect(statusJson().status).toBe('ok');
        await expectPublishedSnapshotRebuiltFromMergedLog([seed, a, b, c]);
      });

      test('a merge that would bring back a decision an older gstack redacted and compacted away still aborts', () => {
        const seed = setupMachineB('current');
        const x = machineAPushesADecision();
        const b = logDecision(tmpHome, 'decision on machine B');
        expect(drain().status).toBe(0);
        expect(statusJson().status).toBe('ok');
        expect(git(['pull', '-q', '--ff-only'], machineA).status).toBe(0);
        redactAndCompactOnA(x, 'older gstack');
        expect(fs.readFileSync(path.join(machineA, ALOG), 'utf-8')).not.toContain(x);
        expect(git(['add', '-f', '--', ALOG, ASNAP], machineA).status).toBe(0);
        expect(git(['-c', 'user.name=peer', '-c', 'user.email=peer@example.com', 'commit', '-qm', 'redact and compact on A'], machineA).status).toBe(0);
        expect(git(['push', '-q', 'origin', 'HEAD'], machineA).status).toBe(0);
        const c = logDecision(tmpHome, 'another decision on machine B');
        expect(drain().status).toBe(0);
        const s = statusJson();
        expect(s.status).toBe('push_failed');
        expect(s.message).toContain(`Merge conflict in ${ASNAP}`);
        expect(mergeHead()).toBe(false);
        expect(unmerged()).toBe('');
        expect(remoteShow(ALOG).stdout).not.toContain(x);
        expect(remoteShow(ASNAP).stdout).not.toContain(x);
        expect(remoteShow(ALOG).stdout).not.toContain(c);
        expect([seed, b].every((id) => remoteShow(ALOG).stdout.includes(id))).toBe(true);
      });

      for (const gstack of ['older gstack', 'this gstack'] as const) test(`a decision log that stash pop brings back with an expunged decision never reaches the remote (${gstack} on the other machine)`, () => {
        setupMachineB('current');
        const x = machineAPushesADecision();
        logDecision(tmpHome, 'decision on machine B');
        expect(drain().status).toBe(0);
        expect(statusJson().status).toBe('ok');
        expect(git(['pull', '-q', '--ff-only'], machineA).status).toBe(0);
        redactAndCompactOnA(x, gstack);
        expect(git(['add', '-f', '--', ALOG, ASNAP], machineA).status).toBe(0);
        expect(git(['-c', 'user.name=peer', '-c', 'user.email=peer@example.com', 'commit', '-qm', 'redact and compact on A'], machineA).status).toBe(0);
        expect(git(['push', '-q', 'origin', 'HEAD'], machineA).status).toBe(0);
        const compactedSnapshot = remoteShow(ASNAP).stdout;
        write(CLEAN, '# a plan from machine B\n');
        const marker = path.join(tmpHome, 'late-decision-logged');
        const late = JSON.stringify({ decision: 'decision logged during the merge', rationale: 'r', scope: 'repo', source: 'user' });
        const shim = gitShim(
          `case " $* " in *" push "*) [ -e '${marker}' ] || { : > '${marker}'; (cd '${proj}' && HOME='${tmpHome}' GSTACK_HOME='${tmpHome}' '${path.join(BIN, 'gstack-decision-log')}' '${late}' >/dev/null); };; esac`,
        );
        expect(drain(shim.env).status).toBe(0);
        expect(fs.existsSync(marker)).toBe(true);
        expect(fs.readFileSync(path.join(tmpHome, ALOG), 'utf-8')).toContain(x);
        expect(drain().status).toBe(0);
        const s = statusJson();
        if (gstack === 'this gstack') {
          expect(s.status).toBe('ok');
          expect(remoteShow(ALOG).stdout).not.toContain('decision on machine A');
          expect(fs.readFileSync(path.join(tmpHome, ALOG), 'utf-8')).not.toContain('decision on machine A');
          expect(remoteShow(ASNAP).stdout).toContain('decision logged during the merge');
          return;
        }
        expect(s.status).not.toBe('ok');
        expect(`${s.status} ${s.message ?? ''}`).toMatch(/held|consistent generation/);
        expect(remoteShow(ALOG).stdout).not.toContain(x);
        expect(remoteShow(ASNAP).stdout).toBe(compactedSnapshot);
        expect(remoteShow(CLEAN).stdout).toContain('a plan from machine B');
      });

      test('a conflict in another file still aborts the merge and leaves the snapshot alone', () => {
        setupMachineB('current');
        machineAPushesADecision();
        expect(git(['clone', '-q', bareRemote, machineA + '-x']).status).toBe(0);
        try {
          fs.writeFileSync(path.join(machineA + '-x', 'developer-profile.json'), '{"note":"from the peer"}\n');
          expect(git(['add', '-f', '--', 'developer-profile.json'], machineA + '-x').status).toBe(0);
          expect(git(['-c', 'user.name=peer', '-c', 'user.email=peer@example.com', 'commit', '-qm', 'peer profile'], machineA + '-x').status).toBe(0);
          expect(git(['push', '-q', 'origin', 'HEAD'], machineA + '-x').status).toBe(0);
        } finally {
          fs.rmSync(machineA + '-x', { recursive: true, force: true });
        }
        logDecision(tmpHome, 'decision on machine B');
        write('developer-profile.json', '{"note":"local"}\n');
        const before = fs.readFileSync(path.join(tmpHome, ASNAP), 'utf-8');
        expect(drain().status).toBe(0);
        const s = statusJson();
        expect(s.status).toBe('push_failed');
        expect(s.message).toContain('Merge conflict in developer-profile.json');
        expect(mergeHead()).toBe(false);
        expect(unmerged()).toBe('');
        expect(fs.readFileSync(path.join(tmpHome, ASNAP), 'utf-8')).toBe(before);
      });
    });
  });

  describe('a synced JSON file that does not parse is never committed (#3763)', () => {
    const PROFILE = 'developer-profile.json';
    const MARKED = '{\n  "sessions": [],\n<<<<<<< HEAD\n  "v": "local"\n=======\n  "v": "peer"\n>>>>>>> origin/main\n}\n';
    const parses = (text: string) => { try { JSON.parse(text); return true; } catch { return false; } };

    test('a queued profile holding conflict markers is held back; the rest syncs; a repaired profile syncs next', () => {
      init();
      write(PROFILE, MARKED);
      write(CLEAN, '# a plan\n');
      expect(drain().status).toBe(0);
      expect(remoteFiles()).toContain(CLEAN);
      expect(remoteFiles()).not.toContain(PROFILE);
      expect(staged()).toBe('');
      expect(spoolText()).toContain(PROFILE);
      const s = statusJson();
      expect(s.status).toBe('held');
      expect(s.held.map((h: { path: string; rule: string }) => [h.path, h.rule])).toEqual([[PROFILE, 'invalid-json']]);
      expect(s.held[0].fixes[0]).toContain(`${PROFILE} is not valid JSON`);
      expect(s.held[0].fixes).toHaveLength(1);
      expect(s.message).toContain('not valid JSON');
      expect(s.message).not.toContain('secret scan');

      write(PROFILE, '{"sessions":[],"v":"repaired"}\n', false);
      expect(drain().status).toBe(0);
      expect(statusJson().status).toBe('ok');
      expect(remoteShow(PROFILE).stdout).toBe('{"sessions":[],"v":"repaired"}\n');
    });

    test('a marker-free syntax error is held too', () => {
      init();
      write(PROFILE, '{"sessions": [],}\n');
      expect(drain().status).toBe(0);
      expect(remoteFiles()).not.toContain(PROFILE);
      expect(statusJson().held.map((h: { rule: string }) => h.rule)).toEqual(['invalid-json']);
      expect(spoolText()).toContain(PROFILE);
    });

    test('an unparseable decisions.active.json holds its coupled decisions.jsonl until repaired', () => {
      init();
      writeDecisions(['a'], ['a']);
      expect(drain().status).toBe(0);
      write(LOG, [decide('a'), decide('bb')].join('\n') + '\n', false);
      write(SNAP, '[{"id":"a"},\n<<<<<<< HEAD\n{"id":"bb"}\n=======\n{"id":"c"}\n>>>>>>> origin/main\n]\n', false);
      run(['gstack-brain-enqueue', LOG]);
      expect(drain().status).toBe(0);
      const s = statusJson();
      expect(s.status).toBe('held');
      expect(s.held.map((h: { path: string; rule: string; dependents: string[] }) => [h.path, h.rule, h.dependents])).toEqual([[SNAP, 'invalid-json', [LOG]]]);
      expect(remoteShow(LOG).stdout).toBe(decide('a') + '\n');
      expect(spoolText()).toContain(LOG);

      writeDecisions(['a', 'bb'], ['a', 'bb']);
      expect(drain().status).toBe(0);
      expect(statusJson().status).toBe('ok');
      expect(remoteShow(LOG).stdout).toBe([decide('a'), decide('bb')].join('\n') + '\n');
    });

    test('two machines editing the profile never put conflict markers on the remote', () => {
      init();
      write(PROFILE, '{"sessions":[],"v":"base"}\n');
      expect(drain().status).toBe(0);
      // The retry merge commits with the ambient identity; a CI runner has none.
      expect(git(['config', 'user.name', 'fixture']).status).toBe(0);
      expect(git(['config', 'user.email', 'fixture@example.com']).status).toBe(0);
      const peer = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-sync-peer-'));
      try {
        expect(git(['clone', '-q', bareRemote, peer]).status).toBe(0);
        fs.writeFileSync(path.join(peer, PROFILE), '{"sessions":[],"v":"peer"}\n');
        expect(git(['add', '-f', '--', PROFILE], peer).status).toBe(0);
        expect(git(['-c', 'user.name=peer', '-c', 'user.email=peer@example.com', 'commit', '-qm', 'peer profile'], peer).status).toBe(0);
        expect(git(['push', '-q', 'origin', 'HEAD'], peer).status).toBe(0);
      } finally {
        fs.rmSync(peer, { recursive: true, force: true });
      }
      write(PROFILE, '{"sessions":[],"v":"local"}\n');
      expect(drain().status).toBe(0);
      // Every later profile write queues the file again.
      run(['gstack-brain-enqueue', PROFILE]);
      write(CLEAN, '# a plan\n');
      expect(drain().status).toBe(0);
      expect(parses(remoteShow(PROFILE).stdout)).toBe(true);
      expect(remoteShow(PROFILE).stdout).not.toContain('<<<<<<<');
      expect(remoteShow(PROFILE).stdout).toBe('{"sessions":[],"v":"peer"}\n');
    });

    test('an unfinished merge with a held profile commits nothing until the profile is repaired', () => {
      init();
      write(PROFILE, '{"sessions":[],"v":"base"}\n');
      expect(drain().status).toBe(0);
      expect(git(['config', 'user.name', 'fixture']).status).toBe(0);
      expect(git(['config', 'user.email', 'fixture@example.com']).status).toBe(0);
      const peer = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-sync-peer-'));
      try {
        expect(git(['clone', '-q', bareRemote, peer]).status).toBe(0);
        fs.writeFileSync(path.join(peer, PROFILE), '{"sessions":[],"v":"peer"}\n');
        expect(git(['add', '-f', '--', PROFILE], peer).status).toBe(0);
        expect(git(['-c', 'user.name=peer', '-c', 'user.email=peer@example.com', 'commit', '-qm', 'peer profile'], peer).status).toBe(0);
        expect(git(['push', '-q', 'origin', 'HEAD'], peer).status).toBe(0);
      } finally {
        fs.rmSync(peer, { recursive: true, force: true });
      }
      fs.writeFileSync(path.join(tmpHome, PROFILE), '{"sessions":[],"v":"local"}\n');
      expect(git(['commit', '-qam', 'local profile']).status).toBe(0);
      expect(git(['fetch', '-q', 'origin']).status).toBe(0);
      const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
      expect(git(['merge', '--no-edit', `origin/${branch}`]).status).not.toBe(0);
      run(['gstack-brain-enqueue', PROFILE]);
      write(CLEAN, '# a plan\n');
      expect(drain().status).toBe(0);
      expect(statusJson().status).toBe('blocked');
      expect(statusJson().message).toContain('unfinished');
      expect(statusJson().message).not.toContain('--skip-file <path>');
      expect(remoteShow(PROFILE).stdout).toBe('{"sessions":[],"v":"peer"}\n');
      expect(remoteFiles()).not.toContain(CLEAN);
      expect(git(['rev-parse', '-q', '--verify', 'MERGE_HEAD']).status).toBe(0);

      write(PROFILE, '{"sessions":[],"v":"merged"}\n', false);
      expect(drain().status).toBe(0);
      expect(statusJson().status).toBe('ok');
      expect(remoteShow(PROFILE).stdout).toBe('{"sessions":[],"v":"merged"}\n');
      expect(remoteFiles()).toContain(CLEAN);
    });
  });
});

// ---------------------------------------------------------------
// Egress receipt gate: receipt-before-commit, queue intact on refusal
// ---------------------------------------------------------------
describe('gstack-brain-sync egress receipt gate', () => {
  test('refused receipt leaves the queue intact, makes no commit, and next run retries', () => {
    if (!canRevokeWrites()) return; // chmod is advisory here (win32, root, DAC-override containers)
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'),
      '{"skill":"x","insight":"y","ts":"2026-04-22T10:00:00Z"}\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    const commitsBefore = git(['rev-list', '--count', 'HEAD']).stdout.trim();

    // Make the receipt unwritable: security dir exists but is read-only.
    // (artifacts-init may have created it already — mkdirSync's mode is a
    // no-op on an existing dir, so chmod explicitly.)
    fs.mkdirSync(path.join(tmpHome, 'security'), { recursive: true });
    fs.chmodSync(path.join(tmpHome, 'security'), 0o500);
    try {
      const refused = run(['gstack-brain-sync', '--once']);
      expect(refused.status).toBe(1);
      // DX contract: problem + cause + fix, plain language.
      expect(refused.stderr).toContain('NOT sent');
      expect(refused.stderr).toContain('EGRESS_RECEIPT_FAILED');
      expect(refused.stderr).toContain('Fix: chmod -R u+w');
      expect(refused.stderr).toContain('ATTEMPTS to send off-machine');
      // Spool intact (receipt is written BEFORE finalize consumes records).
      expect(spoolText()).toContain('projects/p/learnings.jsonl');
      // No local commit was created.
      expect(git(['rev-list', '--count', 'HEAD']).stdout.trim()).toBe(commitsBefore);
      // Nothing reached the remote.
      const remoteLog = spawnSync('git', ['--git-dir=' + bareRemote, 'log', '--oneline'], { encoding: 'utf-8', timeout: 30_000 });
      expect(remoteLog.stdout).not.toMatch(/sync: 1 file/);
      const status = JSON.parse(fs.readFileSync(path.join(tmpHome, '.brain-sync-status.json'), 'utf-8'));
      expect(status.status).toBe('push_failed');
      expect(status.message).toContain('EGRESS_RECEIPT_FAILED');
    } finally {
      fs.chmodSync(path.join(tmpHome, 'security'), 0o700);
    }

    // Next run (ledger writable again) drains the intact queue and pushes.
    const retry = run(['gstack-brain-sync', '--once']);
    expect(retry.status).toBe(0);
    const log = spawnSync('git', ['--git-dir=' + bareRemote, 'log', '--oneline'], { encoding: 'utf-8', timeout: 30_000 });
    expect(log.stdout).toMatch(/sync: 1 file/);
  });

  test('successful push writes a git-class receipt before the send', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'),
      '{"skill":"x","insight":"y","ts":"2026-04-22T10:00:00Z"}\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    const r = run(['gstack-brain-sync', '--once']);
    expect(r.status).toBe(0);
    const ledger = fs.readFileSync(path.join(tmpHome, 'security', 'egress.jsonl'), 'utf-8');
    const records = ledger.trim().split('\n').map((l) => JSON.parse(l));
    const pushReceipt = records.find((rec) => rec.sink === 'brain-sync' && rec.payload_class === 'curated-memory-git-push');
    expect(pushReceipt).toBeTruthy();
    expect(pushReceipt.sha256).toBeNull(); // git owns the bytes
  });
});

// ---------------------------------------------------------------
// Uninstall preserves user data
// ---------------------------------------------------------------
describe('gstack-brain-uninstall', () => {
  test('removes sync config but preserves learnings/project data', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    fs.mkdirSync(path.join(tmpHome, 'projects', 'user-data'), { recursive: true });
    const preservedContent = '{"keep":"me","ts":"2026-04-22T12:00:00Z"}\n';
    fs.writeFileSync(path.join(tmpHome, 'projects/user-data/learnings.jsonl'), preservedContent);
    const r = run(['gstack-brain-uninstall', '--yes']);
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(tmpHome, '.git'))).toBe(false);
    expect(fs.existsSync(path.join(tmpHome, '.gitignore'))).toBe(false);
    expect(fs.existsSync(path.join(tmpHome, '.brain-allowlist'))).toBe(false);
    expect(fs.existsSync(path.join(tmpHome, 'consumers.json'))).toBe(false);
    // Project data preserved.
    const preserved = fs.readFileSync(path.join(tmpHome, 'projects/user-data/learnings.jsonl'), 'utf-8');
    expect(preserved).toBe(preservedContent);
    // Config key reset.
    const mode = run(['gstack-config', 'get', 'artifacts_sync_mode']);
    expect(mode.stdout.trim()).toBe('off');
  });
});

// ---------------------------------------------------------------
// --discover-new: cursor-based change detection
// ---------------------------------------------------------------
describe('gstack-brain-sync --discover-new', () => {
  test('enqueues new allowlisted files as spool records; idempotent on re-run', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    fs.mkdirSync(path.join(tmpHome, 'retros'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'retros/week-1.md'), '# retro\n');
    run(['gstack-brain-sync', '--discover-new']);
    expect(spoolText()).toContain('retros/week-1.md');
    // Clear the spool, run again — idempotent (no new records).
    for (const f of spoolFiles()) fs.unlinkSync(path.join(spoolDir(), f));
    run(['gstack-brain-sync', '--discover-new']);
    expect(spoolFiles().length).toBe(0);
  });

  test('skips files inside embedded .git dir, .git worktree file, and symlinked external git dir (#5474)', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    const extBase = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-sync-disc-ext-'));
    try {
      // Healthy project artifact
      fs.mkdirSync(path.join(tmpHome, 'projects', 'healthy'), { recursive: true });
      fs.writeFileSync(path.join(tmpHome, 'projects/healthy/timeline.jsonl'), '{"skill":"ok"}\n');

      // Embedded repo (.git dir) with nested subdir
      const packDir = path.join(tmpHome, 'projects', 'pack');
      fs.mkdirSync(packDir, { recursive: true });
      expect(git(['init', '-q', '-b', 'main'], packDir).status).toBe(0);
      fs.writeFileSync(path.join(packDir, 'timeline.jsonl'), '{"skill":"embedded"}\n');
      fs.mkdirSync(path.join(packDir, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(packDir, 'sub', 'learnings.jsonl'), '{"insight":"nested"}\n');

      // Embedded worktree (.git regular file)
      const extRepo = path.join(extBase, 'ext-repo');
      fs.mkdirSync(extRepo, { recursive: true });
      expect(git(['init', '-q', '-b', 'main'], extRepo).status).toBe(0);
      fs.writeFileSync(path.join(extRepo, 'README.md'), 'ext\n');
      expect(git(['add', 'README.md'], extRepo).status).toBe(0);
      expect(git(['-c', 'user.email=a@b.c', '-c', 'user.name=x', 'commit', '-qm', 'init'], extRepo).status).toBe(0);
      fs.writeFileSync(path.join(extRepo, 'timeline.jsonl'), '{"skill":"ext"}\n');

      const wtDir = path.join(tmpHome, 'projects', 'wt');
      expect(git(['worktree', 'add', '-q', '-b', 'wt-branch', wtDir], extRepo).status).toBe(0);
      fs.writeFileSync(path.join(wtDir, 'timeline.jsonl'), '{"skill":"wt"}\n');

      // Symlinked directory pointing to external git repo (must not be followed)
      fs.symlinkSync(extRepo, path.join(tmpHome, 'projects', 'ext-link'));

      expect(run(['gstack-brain-sync', '--discover-new']).status).toBe(0);
      const queued = spoolText();
      expect(queued).toContain('projects/healthy/timeline.jsonl');
      expect(queued).not.toContain('projects/pack/');
      expect(queued).not.toContain('projects/wt/');
      expect(queued).not.toContain('projects/ext-link/');

      // Cursor must not record skipped embedded-repo paths
      const cursor = JSON.parse(fs.readFileSync(path.join(tmpHome, '.brain-discover-cursor'), 'utf-8'));
      expect(Object.keys(cursor)).toContain('projects/healthy/timeline.jsonl');
      expect(Object.keys(cursor).some((k) => k.startsWith('projects/pack/') || k.startsWith('projects/wt/') || k.startsWith('projects/ext-link/'))).toBe(false);
    } finally {
      fs.rmSync(extBase, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------
// Enqueue tmp janitor: a writer killed between its tmp write and the
// atomic rename orphans a .tmp-* file forever (it never becomes a
// record, nothing else touches it). The drain reaps ones older than
// 1 hour, inside its lock; fresh ones (in-flight enqueues) survive.
// ---------------------------------------------------------------
describe('enqueue tmp janitor', () => {
  test('an orphaned .tmp-* older than 1h is reaped on --once; a fresh one survives', () => {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', 'full']);
    fs.mkdirSync(spoolDir(), { recursive: true });

    const oldTmp = path.join(spoolDir(), '.tmp-99999-x1');
    fs.writeFileSync(oldTmp, '{"file":"projects/p/learnings.jsonl"}\n');
    const past = new Date(Date.now() - 2 * 3600 * 1000);
    fs.utimesSync(oldTmp, past, past);

    const freshTmp = path.join(spoolDir(), '.tmp-99999-x2');
    fs.writeFileSync(freshTmp, '{"file":"projects/p/learnings.jsonl"}\n');

    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    expect(fs.existsSync(oldTmp)).toBe(false);  // orphan reaped
    expect(fs.existsSync(freshTmp)).toBe(true); // in-flight write untouched
  });
});

// ---------------------------------------------------------------
// #2549 queue integrity: classified drops, privacy retention,
// surgical rewrite, unpushed-commit detector
// ---------------------------------------------------------------
describe('#2549 queue integrity', () => {
  function initWithMode(mode: string) {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', mode]);
  }
  const statusJson = () => JSON.parse(fs.readFileSync(path.join(tmpHome, '.brain-sync-status.json'), 'utf-8'));

  test('privacy-held entries are RETAINED and classified, not wiped as "no allowlisted changes"', () => {
    // timeline.jsonl is class=behavioral; artifacts-only mode holds it.
    initWithMode('artifacts-only');
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'projects/p/timeline.jsonl'), '{"skill":"x","event":"started"}\n');
    run(['gstack-brain-enqueue', 'projects/p/timeline.jsonl']);
    const r = run(['gstack-brain-sync', '--once']);
    expect(r.status).toBe(0);
    // The exact #2549 repro: the old code truncated the queue here and said
    // "no allowlisted changes in queue". The record must survive, and the
    // status must attribute the hold honestly.
    expect(spoolText()).toContain('projects/p/timeline.jsonl');
    const s = statusJson();
    expect(s.status).toBe('idle');
    expect(s.message).toContain('privacy-held retained');
    expect(s.message).not.toContain('no allowlisted changes');
  });

  test('unmatched and missing entries drop WITH counts and a 0600 drops sidecar', () => {
    initWithMode('full');
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    // Unmatched: no allowlist glob covers .txt scratch files.
    fs.writeFileSync(path.join(tmpHome, 'projects/p/scratch.txt'), 'x\n');
    seedSpool('{"file":"projects/p/scratch.txt"}');
    // Missing: allowlisted name that does not exist on disk.
    seedSpool('{"file":"projects/p/learnings.jsonl"}');
    const r = run(['gstack-brain-sync', '--once']);
    expect(r.status).toBe(0);
    expect(spoolText()).not.toContain('scratch.txt');
    expect(spoolText()).not.toContain('learnings.jsonl');
    const s = statusJson();
    expect(s.message).toContain('1 unmatched dropped');
    expect(s.message).toContain('1 missing dropped');
    const drops = path.join(tmpHome, '.brain-sync-drops.json');
    expect(fs.existsSync(drops)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(drops).mode & 0o777).toBe(0o600);
    }
    const detail = JSON.parse(fs.readFileSync(drops, 'utf-8'));
    expect(detail.dropped.unmatched).toContain('projects/p/scratch.txt');
    expect(detail.dropped.missing).toContain('projects/p/learnings.jsonl');
  });

  test('an unparseable legacy queue line migrates as-is and is quarantined, never destroyed', () => {
    // The line lands in the legacy single-file queue (pre-spool writer);
    // migration converts it verbatim to a spool record, and the drain moves
    // what it cannot parse into quarantine (never deletes it, and never
    // leaves it re-warning at every boundary).
    initWithMode('full');
    fs.appendFileSync(path.join(tmpHome, '.brain-queue.jsonl'), 'not json at all\n');
    const r = run(['gstack-brain-sync', '--once']);
    expect(r.status).toBe(0);
    const qDir = path.join(spoolDir(), 'quarantine');
    expect(fs.existsSync(qDir)).toBe(true);
    const qFiles = fs.readdirSync(qDir);
    expect(qFiles.length).toBe(1);
    expect(fs.readFileSync(path.join(qDir, qFiles[0]), 'utf-8')).toContain('not json at all');
  });

  test('finalize: a synced record leaves the spool while a held sibling survives the same drain', () => {
    // Proves finalize is a per-record delete, not a truncation: two records
    // drain in one --once, one stages+pushes, one is mode-held.
    initWithMode('artifacts-only');
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"x","insight":"y","ts":"2026-01-01T00:00:00Z"}\n');
    fs.writeFileSync(path.join(tmpHome, 'projects/p/timeline.jsonl'), '{"skill":"x","event":"started"}\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    run(['gstack-brain-enqueue', 'projects/p/timeline.jsonl']);
    const r = run(['gstack-brain-sync', '--once']);
    expect(r.status).toBe(0);
    expect(spoolText()).not.toContain('learnings.jsonl');   // synced, removed
    expect(spoolText()).toContain('timeline.jsonl');        // held, retained
    const log = spawnSync('git', ['--git-dir=' + bareRemote, 'log', '--oneline'], { encoding: 'utf-8', timeout: 30_000 });
    expect(log.stdout).toMatch(/sync: 1 file/);
  });

  test('push failure retains the commit locally and the run-start detector re-pushes it', () => {
    initWithMode('full');
    // Establish origin/main so the detector has a remote ref to compare.
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"a","ts":"2026-01-01T00:00:00Z"}\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);

    // Reject the next push at the remote (pre-receive hook exits 1 with an
    // auth-shaped message so the auth branch is exercised too).
    const hook = path.join(bareRemote, 'hooks', 'pre-receive');
    fs.writeFileSync(hook, '#!/bin/sh\necho "403 forbidden" >&2\nexit 1\n');
    fs.chmodSync(hook, 0o755);

    fs.appendFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"b","ts":"2026-01-02T00:00:00Z"}\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    const fail = run(['gstack-brain-sync', '--once']);
    expect(fail.status).toBe(0);
    const s = statusJson();
    expect(s.status).toBe('push_failed');
    expect(s.message).toContain('commit retained locally');
    // Drained record left the spool — it lives in the local commit now.
    expect(spoolText()).not.toContain('learnings.jsonl');
    // The commit exists locally, ahead of origin.
    const ahead = git(['rev-list', '--count', 'origin/main..HEAD']).stdout.trim();
    expect(Number(ahead)).toBeGreaterThan(0);

    // Remote healthy again: an EMPTY-queue run must still deliver the
    // stranded commit (the detector, not the drain, pushes it).
    fs.rmSync(hook);
    const retry = run(['gstack-brain-sync', '--once']);
    expect(retry.status).toBe(0);
    const log = spawnSync('git', ['--git-dir=' + bareRemote, 'log', '--oneline'], { encoding: 'utf-8', timeout: 30_000 });
    expect(log.stdout).toMatch(/sync: 1 file/);
    expect(git(['rev-list', '--count', 'origin/main..HEAD']).stdout.trim()).toBe('0');
  });

  test('receipt refusal at the detector skips the retry without wedging the drain', () => {
    if (!canRevokeWrites()) return; // chmod is advisory here (win32, root, DAC-override containers)
    initWithMode('full');
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"a","ts":"2026-01-01T00:00:00Z"}\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);

    // Strand a commit: reject pushes, drain once.
    const hook = path.join(bareRemote, 'hooks', 'pre-receive');
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    fs.chmodSync(hook, 0o755);
    fs.appendFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"b","ts":"2026-01-02T00:00:00Z"}\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    fs.rmSync(hook);

    // Break receipts. The detector's retry must be SKIPPED (no wedge), and
    // the run must still exit 0 with nothing else to do.
    fs.mkdirSync(path.join(tmpHome, 'security'), { recursive: true });
    fs.chmodSync(path.join(tmpHome, 'security'), 0o500);
    try {
      const r = run(['gstack-brain-sync', '--once']);
      expect(r.status).toBe(0);
      // Commit still stranded (retry skipped, not attempted unreceipted).
      expect(Number(git(['rev-list', '--count', 'origin/main..HEAD']).stdout.trim())).toBeGreaterThan(0);
    } finally {
      fs.chmodSync(path.join(tmpHome, 'security'), 0o700);
    }

    // Receipts healthy: detector delivers. The refused attempt above stamped
    // the 10-minute throttle (deliberately — refusals must not busy-loop the
    // network at every skill boundary), so model the interval passing.
    fs.writeFileSync(path.join(tmpHome, '.brain-last-push-attempt'), '0');
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    expect(git(['rev-list', '--count', 'origin/main..HEAD']).stdout.trim()).toBe('0');
  });

  test('detector attempts are throttled to one per interval', () => {
    initWithMode('full');
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"a","ts":"2026-01-01T00:00:00Z"}\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);

    // Strand a commit behind a rejecting remote.
    const hook = path.join(bareRemote, 'hooks', 'pre-receive');
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    fs.chmodSync(hook, 0o755);
    fs.appendFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"b","ts":"2026-01-02T00:00:00Z"}\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    fs.rmSync(hook);

    // First empty-queue run: detector attempts (stamps the throttle), pushes.
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    const stamp1 = fs.readFileSync(path.join(tmpHome, '.brain-last-push-attempt'), 'utf-8');
    expect(Number(stamp1)).toBeGreaterThan(0);
    expect(git(['rev-list', '--count', 'origin/main..HEAD']).stdout.trim()).toBe('0');

    // Strand another; an immediate second run must NOT attempt (stamp fresh).
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    fs.chmodSync(hook, 0o755);
    fs.appendFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"c","ts":"2026-01-03T00:00:00Z"}\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    fs.rmSync(hook);
    const stampBefore = fs.readFileSync(path.join(tmpHome, '.brain-last-push-attempt'), 'utf-8');
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    // Throttled: stamp unchanged, commit still stranded.
    expect(fs.readFileSync(path.join(tmpHome, '.brain-last-push-attempt'), 'utf-8')).toBe(stampBefore);
    expect(Number(git(['rev-list', '--count', 'origin/main..HEAD']).stdout.trim())).toBeGreaterThan(0);

    // Interval passed: delivers.
    fs.writeFileSync(path.join(tmpHome, '.brain-last-push-attempt'), '0');
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    expect(git(['rev-list', '--count', 'origin/main..HEAD']).stdout.trim()).toBe('0');
  });

  test('an interleaved user commit disables the detector push (exclusive author gate)', () => {
    initWithMode('full');
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"a","ts":"2026-01-01T00:00:00Z"}\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);

    // Strand a bot commit behind a rejecting remote.
    const hook = path.join(bareRemote, 'hooks', 'pre-receive');
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    fs.chmodSync(hook, 0o755);
    fs.appendFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"b","ts":"2026-01-02T00:00:00Z"}\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    fs.rmSync(hook);

    // A user manually commits in ~/.gstack on top of the stranded bot commit.
    expect(git(['-c', 'user.name=Garry', '-c', 'user.email=garry@example.com',
                '-c', 'commit.gpgsign=false',
                'commit', '--allow-empty', '-m', 'manual note']).status).toBe(0);

    // Interval passed, remote healthy, queue empty: the detector must STILL
    // refuse — `push origin HEAD` would publish the user's commit uninvited.
    fs.writeFileSync(path.join(tmpHome, '.brain-last-push-attempt'), '0');
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    expect(Number(git(['rev-list', '--count', 'origin/main..HEAD']).stdout.trim())).toBe(2);

    // A REAL drain still rides the user commit along, as before — the gate
    // scopes only the detector's autonomous retry, not user-initiated syncs.
    fs.appendFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"c","ts":"2026-01-03T00:00:00Z"}\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    expect(git(['rev-list', '--count', 'origin/main..HEAD']).stdout.trim()).toBe('0');
  });
});

// ---------------------------------------------------------------
// C12 spool queue: per-record files kill the enqueue/drain race.
// One FILE per record under .brain-queue.d/ — writer and drainer never
// share an inode, so the lockless append-vs-rewrite race is structurally
// gone. Crash semantics are at-least-once (unfinalized records re-drain).
// ---------------------------------------------------------------
describe('C12 spool queue', () => {
  function initWithMode(mode: string) {
    run(['gstack-artifacts-init', '--remote', bareRemote]);
    run(['gstack-config', 'set', 'artifacts_sync_mode', mode]);
  }
  const remoteLog = () =>
    spawnSync('git', ['--git-dir=' + bareRemote, 'log', '--oneline'], { encoding: 'utf-8', timeout: 30_000 }).stdout;

  test('two rapid enqueues of different paths create two spool files; one drain syncs both', () => {
    initWithMode('full');
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, 'retros'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"x","ts":"2026-01-01T00:00:00Z"}\n');
    fs.writeFileSync(path.join(tmpHome, 'retros/week-1.md'), '# retro\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    run(['gstack-brain-enqueue', 'retros/week-1.md']);
    expect(spoolFiles().length).toBe(2);
    const r = run(['gstack-brain-sync', '--once']);
    expect(r.status).toBe(0);
    expect(spoolFiles().length).toBe(0);
    expect(remoteLog()).toMatch(/sync: 2 file/);
  });

  test('a record created after a drain survives untouched and drains on the NEXT --once', () => {
    // Structural form of the concurrent-append test: finalize deletes only
    // snapshot-manifest files, so a record the drain never listed cannot be
    // touched — whether it lands mid-drain or after.
    initWithMode('full');
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, 'retros'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"a","ts":"2026-01-01T00:00:00Z"}\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    expect(spoolFiles().length).toBe(0);
    // New record arrives (a writer that raced the previous drain).
    fs.writeFileSync(path.join(tmpHome, 'retros/week-1.md'), '# retro\n');
    run(['gstack-brain-enqueue', 'retros/week-1.md']);
    const [pending] = spoolFiles();
    expect(pending).toBeTruthy();
    const pendingContent = fs.readFileSync(path.join(spoolDir(), pending), 'utf-8');
    expect(pendingContent).toContain('retros/week-1.md');
    // Untouched by the completed drain; the NEXT drain delivers it.
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    expect(spoolFiles().length).toBe(0);
    expect(remoteLog()).toMatch(/sync: 1 file/);
  });

  test('at-least-once: a drain that fails before finalize leaves every spool file for the next run', () => {
    if (!canRevokeWrites()) return; // chmod is advisory here (win32, root, DAC-override containers)
    initWithMode('full');
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, 'retros'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"a","ts":"2026-01-01T00:00:00Z"}\n');
    fs.writeFileSync(path.join(tmpHome, 'retros/week-1.md'), '# retro\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    run(['gstack-brain-enqueue', 'retros/week-1.md']);
    const seeded = spoolFiles();
    expect(seeded.length).toBe(2);

    // Break the egress-receipt ledger: the drain fails AFTER staging but
    // BEFORE any commit or finalize — simulating a crash mid-drain.
    fs.mkdirSync(path.join(tmpHome, 'security'), { recursive: true });
    fs.chmodSync(path.join(tmpHome, 'security'), 0o500);
    try {
      const refused = run(['gstack-brain-sync', '--once']);
      expect(refused.status).toBe(1);
      // The exact same spool files are still present — nothing consumed.
      expect(spoolFiles()).toEqual(seeded);
    } finally {
      fs.chmodSync(path.join(tmpHome, 'security'), 0o700);
    }

    // Next run re-drains the surviving records.
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    expect(spoolFiles().length).toBe(0);
    expect(remoteLog()).toMatch(/sync: 2 file/);
  });

  test('legacy migration: .brain-queue.jsonl lines convert to spool records, nothing lost', () => {
    // Pre-spool writers appended to the single-file queue. Three lines: two
    // stageable artifacts, one behavioral (mode-held under artifacts-only).
    initWithMode('artifacts-only');
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, 'retros'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"x","ts":"2026-01-01T00:00:00Z"}\n');
    fs.writeFileSync(path.join(tmpHome, 'retros/week-1.md'), '# retro\n');
    fs.writeFileSync(path.join(tmpHome, 'projects/p/timeline.jsonl'), '{"skill":"x","event":"started"}\n');
    fs.writeFileSync(path.join(tmpHome, '.brain-queue.jsonl'),
      '{"file":"projects/p/learnings.jsonl","ts":"2026-01-01T00:00:00Z"}\n' +
      '{"file":"retros/week-1.md","ts":"2026-01-01T00:00:01Z"}\n' +
      '{"file":"projects/p/timeline.jsonl","ts":"2026-01-01T00:00:02Z"}\n');
    const r = run(['gstack-brain-sync', '--once']);
    expect(r.status).toBe(0);
    // Legacy file consumed; no .migrating remnant.
    expect(fs.existsSync(path.join(tmpHome, '.brain-queue.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(tmpHome, '.brain-queue.jsonl.migrating'))).toBe(false);
    // Both artifacts synced; the behavioral record survives as a spool file.
    expect(remoteLog()).toMatch(/sync: 2 file/);
    expect(spoolText()).toContain('projects/p/timeline.jsonl');
    expect(spoolText()).not.toContain('learnings.jsonl');
  });

  test('an unparseable spool record is quarantined with a warning; the drain continues', () => {
    initWithMode('full');
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"x","ts":"2026-01-01T00:00:00Z"}\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    const badFile = seedSpool('this is not json');
    const r = run(['gstack-brain-sync', '--once']);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('unparseable');
    // The good sibling synced; the unreadable record was never destroyed —
    // it moved to quarantine so it stops re-warning at every boundary.
    expect(remoteLog()).toMatch(/sync: 1 file/);
    expect(spoolFiles()).toEqual([]);
    const qPath = path.join(spoolDir(), 'quarantine', badFile);
    expect(fs.existsSync(qPath)).toBe(true);
    expect(fs.readFileSync(qPath, 'utf-8')).toContain('this is not json');
  });

  test('--status queue_depth counts spool records plus unmigrated legacy lines', () => {
    initWithMode('full');
    seedSpool('{"file":"projects/p/a.jsonl","ts":"t"}');
    seedSpool('{"file":"projects/p/b.jsonl","ts":"t"}');
    fs.writeFileSync(path.join(tmpHome, '.brain-queue.jsonl'), '{"file":"projects/p/c.jsonl","ts":"t"}\n');
    const r = run(['gstack-brain-sync', '--status']);
    expect(r.status).toBe(0);
    const supplemental = JSON.parse(r.stdout.trim().split('\n').pop()!);
    expect(supplemental.queue_depth).toBe(3);
  });

  test('G1: a malformed pulled privacy map (["bad"]) holds the queue — warns, deletes NOTHING, next run re-drains', () => {
    // Remotely triggerable kill vector: the privacy map arrives via the
    // artifacts-repo pull. A non-dict entry used to raise mid-classification
    // AFTER the snapshot manifest was written, and the old finalize polarity
    // ("delete unless retained") then unlinked EVERY snapshotted record.
    initWithMode('full');
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"x","ts":"2026-01-01T00:00:00Z"}\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    const seeded = spoolFiles();
    expect(seeded.length).toBe(1);
    fs.writeFileSync(path.join(tmpHome, '.brain-privacy-map.json'), '["bad"]');

    const r = run(['gstack-brain-sync', '--once']);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('privacy map');
    // Zero records deleted; nothing pushed.
    expect(spoolFiles()).toEqual(seeded);
    expect(remoteLog()).not.toMatch(/sync:/);

    // Fix the map: the surviving queue re-drains and syncs.
    fs.writeFileSync(path.join(tmpHome, '.brain-privacy-map.json'), '[]');
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    expect(spoolFiles().length).toBe(0);
    expect(remoteLog()).toMatch(/sync: 1 file/);
  });

  test('G1: a classifier that dies AFTER the snapshot write consumes nothing (call-site exit check + explicit-delete finalize)', () => {
    // A dict entry with a non-string pattern passes the shape filter but
    // raises inside fnmatch DURING classification — the post-manifest crash
    // window (same shape as ENOSPC/OOM mid-run). The call site must see the
    // nonzero exit, warn, skip finalize, and leave everything queued.
    initWithMode('full');
    fs.mkdirSync(path.join(tmpHome, 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'projects/p/learnings.jsonl'), '{"skill":"x","ts":"2026-01-01T00:00:00Z"}\n');
    run(['gstack-brain-enqueue', 'projects/p/learnings.jsonl']);
    const seeded = spoolFiles();
    expect(seeded.length).toBe(1);
    fs.writeFileSync(path.join(tmpHome, '.brain-privacy-map.json'), '[{"pattern": 123}]');

    const r = run(['gstack-brain-sync', '--once']);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('classification failed');
    expect(spoolFiles()).toEqual(seeded); // zero records deleted
    expect(remoteLog()).not.toMatch(/sync:/);
    const status = JSON.parse(fs.readFileSync(path.join(tmpHome, '.brain-sync-status.json'), 'utf-8'));
    expect(status.status).toBe('error');
    expect(status.message).toContain('queue preserved');

    // Fix the map: the surviving queue re-drains and syncs.
    fs.writeFileSync(path.join(tmpHome, '.brain-privacy-map.json'), '[]');
    expect(run(['gstack-brain-sync', '--once']).status).toBe(0);
    expect(spoolFiles().length).toBe(0);
    expect(remoteLog()).toMatch(/sync: 1 file/);
  });

  test('G1: finalize is explicit-delete-only and the fast path is .migrating-aware (static pins)', () => {
    const src = fs.readFileSync(path.join(BIN, 'gstack-brain-sync'), 'utf-8');
    // The compute call site checks the python exit status before finalizing.
    expect(src).toMatch(/if ! compute_paths_to_stage /);
    // finalize_queue takes the staged-paths file and deletes only staged ∪ dropped.
    expect(src).toContain('deletable = staged | dropped');
    expect(src).toContain('if p not in deletable:');
    // The empty fast path also treats a leftover .migrating file as non-idle.
    expect(src).toMatch(/spool_has_records && \[ ! -s "\$QUEUE" \] && \[ ! -s "\$QUEUE\.migrating" \]/);
  });

  test('--drop-queue keeps the --yes gate and counts spool + legacy entries', () => {
    initWithMode('full');
    seedSpool('{"file":"projects/p/a.jsonl","ts":"t"}');
    seedSpool('{"file":"projects/p/b.jsonl","ts":"t"}');
    fs.writeFileSync(path.join(tmpHome, '.brain-queue.jsonl'), '{"file":"projects/p/c.jsonl","ts":"t"}\n');
    const refused = run(['gstack-brain-sync', '--drop-queue']);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('--yes');
    expect(spoolFiles().length).toBe(2);
    const dropped = run(['gstack-brain-sync', '--drop-queue', '--yes']);
    expect(dropped.status).toBe(0);
    expect(dropped.stdout).toContain('dropped 3 queue entries');
    expect(spoolFiles().length).toBe(0);
    expect(fs.readFileSync(path.join(tmpHome, '.brain-queue.jsonl'), 'utf-8')).toBe('');
    const again = run(['gstack-brain-sync', '--drop-queue', '--yes']);
    expect(again.stdout).toContain('queue already empty');
  });
});

describe('portable .repo-identity cross-machine sync and restore hardening', () => {
  let machineA = '';
  let machineB = '';

  beforeEach(() => {
    machineA = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-id-machineA-'));
    machineB = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-id-machineB-'));
  });

  afterEach(() => {
    fs.rmSync(machineA, { recursive: true, force: true });
    fs.rmSync(machineB, { recursive: true, force: true });
  });

  function initPair(opts: { preUpgradeAllowlist?: boolean; preFixAttributes?: boolean } = {}) {
    expect(run(['gstack-artifacts-init', '--remote', bareRemote], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-config', 'set', 'artifacts_sync_mode', 'full'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    if (opts.preUpgradeAllowlist) {
      const allowPath = path.join(machineA, '.brain-allowlist');
      const filtered = fs.readFileSync(allowPath, 'utf-8')
        .split('\n')
        .filter((l) => l.trim() !== 'projects/*/.repo-identity')
        .join('\n');
      fs.writeFileSync(allowPath, filtered);
      expect(git(['add', '-f', '.brain-allowlist'], machineA).status).toBe(0);
    }
    if (opts.preFixAttributes) {
      const attrPath = path.join(machineA, '.gitattributes');
      fs.writeFileSync(attrPath, '*.jsonl merge=jsonl-append\n');
      expect(git(['add', '-f', '.gitattributes'], machineA).status).toBe(0);
    }
    if (opts.preUpgradeAllowlist || opts.preFixAttributes) {
      expect(git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'seed pre-upgrade config'], machineA).status).toBe(0);
      expect(git(['push', '-q', 'origin', 'HEAD'], machineA).status).toBe(0);
    }
    expect(run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    expect(run(['gstack-config', 'set', 'artifacts_sync_mode', 'full'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    // The retry merge commits with the ambient identity; a CI runner has none.
    expect(git(['config', 'user.name', 'fixture'], machineA).status).toBe(0);
    expect(git(['config', 'user.email', 'fixture@example.com'], machineA).status).toBe(0);
    expect(git(['config', 'user.name', 'fixture'], machineB).status).toBe(0);
    expect(git(['config', 'user.email', 'fixture@example.com'], machineB).status).toBe(0);
  }

  test('tracked .repo-identity conflicts fail closed to prevent cross-repo merge while matching owners merge cleanly', () => {
    initPair({ preFixAttributes: true });
    const idRel = 'projects/acme-app/.repo-identity';
    const learnRel = 'projects/acme-app/learnings.jsonl';

    // Both machines independently commit DIFFERENT .repo-identity owners + learnings for the same bucket name.
    fs.mkdirSync(path.join(machineA, 'projects/acme-app'), { recursive: true });
    fs.writeFileSync(path.join(machineA, idRel), 'remote:example.invalid/origin-org/acme-app\n');
    fs.writeFileSync(path.join(machineA, learnRel), '{"skill":"a","ts":"2026-04-22T10:00:00Z"}\n');
    expect(run(['gstack-brain-enqueue', learnRel], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

    fs.mkdirSync(path.join(machineB, 'projects/acme-app'), { recursive: true });
    fs.writeFileSync(path.join(machineB, idRel), 'remote:example.invalid/other-org/acme-app\n');
    fs.writeFileSync(path.join(machineB, learnRel), '{"skill":"b","ts":"2026-04-22T10:05:00Z"}\n');
    expect(run(['gstack-brain-enqueue', learnRel], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);

    // Must fail closed without merging Machine A's and Machine B's learnings or overwriting .repo-identity.
    const status1 = JSON.parse(fs.readFileSync(path.join(machineB, '.brain-sync-status.json'), 'utf-8'));
    expect(status1.status).toBe('push_failed');
    expect(status1.message).toContain('projects/acme-app/');
    expect(status1.message).toContain('.repo-identity');
    expect(fs.readFileSync(path.join(machineB, idRel), 'utf-8').trim()).toBe('remote:example.invalid/other-org/acme-app');
    const localLearn = fs.readFileSync(path.join(machineB, learnRel), 'utf-8');
    expect(localLearn).toContain('"skill":"b"');
    expect(localLearn).not.toContain('"skill":"a"');
    const remoteLearn = spawnSync('git', ['--git-dir=' + bareRemote, 'show', 'main:' + learnRel], {
      encoding: 'utf-8',
      timeout: 15_000,
    }).stdout;
    expect(remoteLearn).toContain('"skill":"a"');
    expect(remoteLearn).not.toContain('"skill":"b"');

    // Same-owner concurrent edits in a fresh pair merge cleanly.
    const sameRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-same-owner-'));
    try {
      const bare2 = path.join(sameRoot, 'bare.git');
      const mA2 = path.join(sameRoot, 'a');
      const mB2 = path.join(sameRoot, 'b');
      expect(spawnSync('git', ['init', '--bare', '-b', 'main', bare2], { encoding: 'utf-8', timeout: 15_000 }).status).toBe(0);
      fs.mkdirSync(mA2, { recursive: true });
      fs.mkdirSync(mB2, { recursive: true });
      expect(run(['gstack-artifacts-init', '--remote', bare2], { env: { GSTACK_HOME: mA2 } }).status).toBe(0);
      expect(run(['gstack-config', 'set', 'artifacts_sync_mode', 'full'], { env: { GSTACK_HOME: mA2 } }).status).toBe(0);
      expect(run(['gstack-brain-restore', bare2], { env: { GSTACK_HOME: mB2 } }).status).toBe(0);
      expect(run(['gstack-config', 'set', 'artifacts_sync_mode', 'full'], { env: { GSTACK_HOME: mB2 } }).status).toBe(0);
      for (const m of [mA2, mB2]) {
        expect(git(['config', 'user.name', 'fixture'], m).status).toBe(0);
        expect(git(['config', 'user.email', 'fixture@example.com'], m).status).toBe(0);
      }
      fs.mkdirSync(path.join(mA2, 'projects/shared-app'), { recursive: true });
      fs.writeFileSync(path.join(mA2, 'projects/shared-app/.repo-identity'), 'remote:example.invalid/acme/shared-app\n');
      fs.writeFileSync(path.join(mA2, 'projects/shared-app/learnings.jsonl'), '{"skill":"a","ts":"2026-04-22T10:00:00Z"}\n');
      expect(run(['gstack-brain-enqueue', 'projects/shared-app/learnings.jsonl'], { env: { GSTACK_HOME: mA2 } }).status).toBe(0);
      expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: mA2 } }).status).toBe(0);

      fs.mkdirSync(path.join(mB2, 'projects/shared-app'), { recursive: true });
      fs.writeFileSync(path.join(mB2, 'projects/shared-app/.repo-identity'), 'remote:example.invalid/acme/shared-app\n');
      fs.writeFileSync(path.join(mB2, 'projects/shared-app/learnings.jsonl'), '{"skill":"b","ts":"2026-04-22T10:05:00Z"}\n');
      expect(run(['gstack-brain-enqueue', 'projects/shared-app/learnings.jsonl'], { env: { GSTACK_HOME: mB2 } }).status).toBe(0);
      expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: mB2 } }).status).toBe(0);

      const stOk = JSON.parse(fs.readFileSync(path.join(mB2, '.brain-sync-status.json'), 'utf-8'));
      expect(stOk.status).toBe('ok');
      const merged = fs.readFileSync(path.join(mB2, 'projects/shared-app/learnings.jsonl'), 'utf-8');
      expect(merged).toContain('"skill":"a"');
      expect(merged).toContain('"skill":"b"');
    } finally {
      fs.rmSync(sameRoot, { recursive: true, force: true });
    }
  });

  test('untracked local .repo-identity refuses non-empty foreign buckets and adopts empty buckets in --pull and 3-way merge', () => {
    initPair();
    const idRel = 'projects/acme-app/.repo-identity';
    const learnRel = 'projects/acme-app/learnings.jsonl';
    const notesRel = 'projects/acme-app/notes.md';

    // Machine A publishes portable .repo-identity + learnings.
    fs.mkdirSync(path.join(machineA, 'projects/acme-app'), { recursive: true });
    fs.writeFileSync(path.join(machineA, idRel), 'remote:example.invalid/acme/app\n');
    fs.writeFileSync(path.join(machineA, learnRel), '{"skill":"a","ts":"2026-04-22T10:00:00Z"}\n');
    expect(run(['gstack-brain-enqueue', learnRel], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

    // Case 1: Machine B has a DIFFERENT untracked .repo-identity AND a disjoint local file -> --pull refuses
    // without importing origin's learnings or overwriting the local .repo-identity.
    fs.mkdirSync(path.join(machineB, 'projects/acme-app'), { recursive: true });
    fs.writeFileSync(path.join(machineB, idRel), 'git:local-only-hash-1111\n');
    fs.writeFileSync(path.join(machineB, notesRel), 'local-only-notes\n');
    const failedPull = run(['gstack-brain-sync', '--pull'], { env: { GSTACK_HOME: machineB } });
    expect(failedPull.status).not.toBe(0);
    expect(fs.readFileSync(path.join(machineB, idRel), 'utf-8').trim()).toBe('git:local-only-hash-1111');
    expect(fs.existsSync(path.join(machineB, learnRel))).toBe(false);

    // Case 2: Remove the local user file; now bucket is empty except .repo-identity -> --pull adopts origin cleanly.
    fs.unlinkSync(path.join(machineB, notesRel));
    expect(run(['gstack-brain-sync', '--pull'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    expect(fs.readFileSync(path.join(machineB, idRel), 'utf-8').trim()).toBe('remote:example.invalid/acme/app');

    // Case 3: Diverged 3-way merge where Machine B has an untracked foreign .repo-identity + local file in beta-app -> fails closed.
    const id2 = 'projects/beta-app/.repo-identity';
    const learn2 = 'projects/beta-app/learnings.jsonl';
    const notes2 = 'projects/beta-app/notes.md';
    fs.mkdirSync(path.join(machineA, 'projects/beta-app'), { recursive: true });
    fs.writeFileSync(path.join(machineA, id2), 'remote:example.invalid/beta/app\n');
    fs.writeFileSync(path.join(machineA, learn2), '{"skill":"a2","ts":"2026-04-22T11:00:00Z"}\n');
    expect(run(['gstack-brain-enqueue', learn2], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

    fs.mkdirSync(path.join(machineB, 'projects/beta-app'), { recursive: true });
    fs.writeFileSync(path.join(machineB, id2), 'git:local-beta-hash-2222\n');
    fs.writeFileSync(path.join(machineB, notes2), 'beta-local-notes\n');
    fs.mkdirSync(path.join(machineB, 'projects/gamma'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/gamma/learnings.jsonl'), '{"skill":"g","ts":"2026-04-22T11:05:00Z"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/gamma/learnings.jsonl'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    const stFail = JSON.parse(fs.readFileSync(path.join(machineB, '.brain-sync-status.json'), 'utf-8'));
    expect(stFail.status).toBe('push_failed');
    expect(stFail.message).toContain('projects/beta-app/');
    expect(fs.readFileSync(path.join(machineB, id2), 'utf-8').trim()).toBe('git:local-beta-hash-2222');
    expect(fs.existsSync(path.join(machineB, learn2))).toBe(false);

    // Case 4: Removing beta-app's local file leaves an empty bucket -> next sync adopts origin cleanly and pushes gamma.
    fs.unlinkSync(path.join(machineB, notes2));
    fs.appendFileSync(path.join(machineB, 'projects/gamma/learnings.jsonl'), '{"skill":"g2","ts":"2026-04-22T11:06:00Z"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/gamma/learnings.jsonl'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    const st = JSON.parse(fs.readFileSync(path.join(machineB, '.brain-sync-status.json'), 'utf-8'));
    expect(st.status).toBe('ok');
    expect(fs.readFileSync(path.join(machineB, id2), 'utf-8').trim()).toBe('remote:example.invalid/beta/app');
  });

  test('pre-upgrade .brain-allowlist syncs companion portable remote: .repo-identity while honoring skip-list and rejecting local identities', () => {
    initPair({ preUpgradeAllowlist: true });
    expect(fs.readFileSync(path.join(machineA, '.brain-allowlist'), 'utf-8')).not.toContain('projects/*/.repo-identity');

    // Portable remote: marker syncs as companion without needing allowlist edit.
    fs.mkdirSync(path.join(machineA, 'projects/portable-proj'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/portable-proj/.repo-identity'), 'remote:example.invalid/org/portable\n');
    fs.writeFileSync(path.join(machineA, 'projects/portable-proj/learnings.jsonl'), '{"skill":"p","ts":"2026-04-22T12:00:00Z"}\n');

    // Local git: marker must never sync.
    fs.mkdirSync(path.join(machineA, 'projects/local-proj'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/local-proj/.repo-identity'), 'git:deadbeef1234\n');
    fs.writeFileSync(path.join(machineA, 'projects/local-proj/learnings.jsonl'), '{"skill":"l","ts":"2026-04-22T12:01:00Z"}\n');

    // Explicitly skipped portable marker must not sync.
    fs.mkdirSync(path.join(machineA, 'projects/skipped-proj'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/skipped-proj/.repo-identity'), 'remote:example.invalid/org/skipped\n');
    fs.writeFileSync(path.join(machineA, 'projects/skipped-proj/learnings.jsonl'), '{"skill":"s","ts":"2026-04-22T12:02:00Z"}\n');
    expect(run(['gstack-brain-sync', '--skip-file', 'projects/skipped-proj/.repo-identity'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

    expect(run(['gstack-brain-enqueue', 'projects/portable-proj/learnings.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-enqueue', 'projects/local-proj/learnings.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-enqueue', 'projects/skipped-proj/learnings.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

    const files = spawnSync('git', ['--git-dir=' + bareRemote, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf-8', timeout: 30_000 }).stdout;
    expect(files).toContain('projects/portable-proj/.repo-identity');
    expect(files).not.toContain('projects/local-proj/.repo-identity');
    expect(files).not.toContain('projects/skipped-proj/.repo-identity');
  });

  test('gstack-brain-restore refuses merging a markerless backup into a foreign-owned local bucket on disjoint filenames', () => {
    // Machine A creates a markerless backup containing ONLY projects/acme-app/decisions.jsonl.
    expect(run(['gstack-artifacts-init', '--remote', bareRemote], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-config', 'set', 'artifacts_sync_mode', 'full'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    fs.mkdirSync(path.join(machineA, 'projects/acme-app'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/acme-app/decisions.jsonl'), '{"id":"d1","decision":"from-A"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/acme-app/decisions.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

    // Machine B already has a local non-git bucket owned by a different repo with disjoint files.
    fs.mkdirSync(path.join(machineB, 'projects/acme-app'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/acme-app/.repo-identity'), 'remote:example.invalid/beta/acme-app\n');
    fs.writeFileSync(path.join(machineB, 'projects/acme-app/learnings.jsonl'), '{"skill":"beta"}\n');

    const refused = run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('projects/acme-app/');
    expect(fs.existsSync(path.join(machineB, 'projects/acme-app/decisions.jsonl'))).toBe(false);
  });

  test('gstack-brain-restore refuses relabeling unowned local bucket files and allows matching-identity disjoint merge', () => {
    // Machine A publishes a bucket WITH portable .repo-identity + decisions.jsonl.
    expect(run(['gstack-artifacts-init', '--remote', bareRemote], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-config', 'set', 'artifacts_sync_mode', 'full'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    fs.mkdirSync(path.join(machineA, 'projects/acme-app'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/acme-app/.repo-identity'), 'remote:example.invalid/alpha/acme-app\n');
    fs.writeFileSync(path.join(machineA, 'projects/acme-app/decisions.jsonl'), '{"id":"d1","decision":"from-A"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/acme-app/decisions.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

    // Subcase 1: Machine B has unowned local files (no .repo-identity) -> restore refuses relabeling them.
    fs.mkdirSync(path.join(machineB, 'projects/acme-app'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/acme-app/learnings.jsonl'), '{"skill":"unowned"}\n');
    const refused = run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('projects/acme-app/');
    expect(fs.existsSync(path.join(machineB, 'projects/acme-app/decisions.jsonl'))).toBe(false);

    // Subcase 2: Same owner (.repo-identity matches) -> restore merges disjoint files safely.
    fs.writeFileSync(path.join(machineB, 'projects/acme-app/.repo-identity'), 'remote:example.invalid/alpha/acme-app\n');
    const ok = run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } });
    expect(ok.status).toBe(0);
    expect(fs.readFileSync(path.join(machineB, 'projects/acme-app/decisions.jsonl'), 'utf-8')).toContain('from-A');
    expect(fs.readFileSync(path.join(machineB, 'projects/acme-app/learnings.jsonl'), 'utf-8')).toContain('unowned');
  });

  test('non-UTF-8 .repo-identity fails closed in gstack-brain-restore and gstack-brain-sync without crashing', () => {
    // Machine A publishes a valid bucket + portable .repo-identity.
    expect(run(['gstack-artifacts-init', '--remote', bareRemote], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-config', 'set', 'artifacts_sync_mode', 'full'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    fs.mkdirSync(path.join(machineA, 'projects/acme-app'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/acme-app/.repo-identity'), 'remote:example.invalid/alpha/acme-app\n');
    fs.writeFileSync(path.join(machineA, 'projects/acme-app/decisions.jsonl'), '{"id":"d1","decision":"from-A"}\n');
    // Also verify Machine A's sync ignores a corrupted non-UTF-8 .repo-identity in another bucket without crashing.
    fs.mkdirSync(path.join(machineA, 'projects/corrupt-app'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/corrupt-app/.repo-identity'), Buffer.from([0xff, 0xfe, 0x00, 0x0a]));
    fs.writeFileSync(path.join(machineA, 'projects/corrupt-app/learnings.jsonl'), '{"skill":"c","ts":"2026-04-22T12:00:00Z"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/acme-app/decisions.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-enqueue', 'projects/corrupt-app/learnings.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    const remoteFiles = spawnSync('git', ['--git-dir=' + bareRemote, 'ls-tree', '-r', '--name-only', 'main'], {
      encoding: 'utf-8',
      timeout: 15_000,
    }).stdout;
    expect(remoteFiles).toContain('projects/acme-app/.repo-identity');
    expect(remoteFiles).not.toContain('projects/corrupt-app/.repo-identity');

    // Machine B has invalid UTF-8 bytes in projects/acme-app/.repo-identity + disjoint local file:
    // gstack-brain-restore MUST fail closed (never swallow UnicodeDecodeError and overwrite).
    fs.mkdirSync(path.join(machineB, 'projects/acme-app'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/acme-app/.repo-identity'), Buffer.from([0xff, 0xfe, 0x00, 0x0a]));
    fs.writeFileSync(path.join(machineB, 'projects/acme-app/notes.md'), 'keep-me\n');
    const refused = run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('projects/acme-app/');
    expect(fs.existsSync(path.join(machineB, 'projects/acme-app/decisions.jsonl'))).toBe(false);
    expect(fs.readFileSync(path.join(machineB, 'projects/acme-app/notes.md'), 'utf-8')).toBe('keep-me\n');
  });

  test('gstack-brain-sync --pull refuses relabeling an unowned non-empty local legacy bucket on disjoint filenames', () => {
    initPair();
    fs.mkdirSync(path.join(machineA, 'projects/legacy-app'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/legacy-app/.repo-identity'), 'remote:example.invalid/alpha/legacy-app\n');
    fs.writeFileSync(path.join(machineA, 'projects/legacy-app/decisions.jsonl'), '{"id":"d1","decision":"from-A"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/legacy-app/decisions.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

    // Machine B has an unowned (no .repo-identity) local file with a disjoint name.
    fs.mkdirSync(path.join(machineB, 'projects/legacy-app'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/legacy-app/learnings.jsonl'), '{"skill":"local-unowned"}\n');
    const refusedPull = run(['gstack-brain-sync', '--pull'], { env: { GSTACK_HOME: machineB } });
    expect(refusedPull.status).not.toBe(0);
    expect(fs.existsSync(path.join(machineB, 'projects/legacy-app/.repo-identity'))).toBe(false);
    expect(fs.existsSync(path.join(machineB, 'projects/legacy-app/decisions.jsonl'))).toBe(false);
  });
  function slugIn(cwd: string, home: string): string {
    const { GSTACK_PROJECT_SLUG: _drop, GSTACK_STATE_ROOT: _drop2, ...ambient } = process.env;
    const res = spawnSync('bash', [path.join(BIN, 'gstack-slug')], {
      cwd,
      env: { ...ambient, HOME: tmpHome, GSTACK_HOME: home },
      encoding: 'utf-8',
      timeout: 30_000,
    });
    expect(res.status).toBe(0);
    return (res.stdout || '').match(/^SLUG=(.+)$/m)?.[1]?.trim() ?? '';
  }

  test('gstack-brain-restore adopts a backup into a bucket where gstack-slug has written only .repo-identity', () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-id-work-'));
    try {
      // Markerless backup (the shape every older gstack wrote).
      expect(run(['gstack-artifacts-init', '--remote', bareRemote], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
      expect(run(['gstack-config', 'set', 'artifacts_sync_mode', 'full'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
      fs.mkdirSync(path.join(machineA, 'projects/acme-app'), { recursive: true });
      fs.writeFileSync(path.join(machineA, 'projects/acme-app/decisions.jsonl'), '{"id":"d1","decision":"from-A"}\n');
      expect(run(['gstack-brain-enqueue', 'projects/acme-app/decisions.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
      expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

      // Fresh machine B: the first slug resolution in the project creates the
      // bucket with a .repo-identity and nothing else.
      const proj = path.join(work, 'acme-app');
      fs.mkdirSync(proj, { recursive: true });
      expect(slugIn(proj, machineB)).toBe('acme-app');
      expect(fs.readdirSync(path.join(machineB, 'projects/acme-app'))).toEqual(['.repo-identity']);
      const localOwner = fs.readFileSync(path.join(machineB, 'projects/acme-app/.repo-identity'), 'utf-8');

      const ok = run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } });
      expect(ok.status).toBe(0);
      expect(fs.readFileSync(path.join(machineB, 'projects/acme-app/decisions.jsonl'), 'utf-8')).toContain('from-A');
      expect(fs.readFileSync(path.join(machineB, 'projects/acme-app/.repo-identity'), 'utf-8')).toBe(localOwner);

      // Same shape against a backup that carries its own portable marker:
      // the metadata-only bucket adopts the backup's files and marker.
      const bare2 = path.join(work, 'bare2.git');
      const mA2 = path.join(work, 'a2');
      const mB2 = path.join(work, 'b2');
      expect(spawnSync('git', ['init', '--bare', '-b', 'main', bare2], { encoding: 'utf-8', timeout: 15_000 }).status).toBe(0);
      fs.mkdirSync(mA2, { recursive: true });
      fs.mkdirSync(mB2, { recursive: true });
      expect(run(['gstack-artifacts-init', '--remote', bare2], { env: { GSTACK_HOME: mA2 } }).status).toBe(0);
      expect(run(['gstack-config', 'set', 'artifacts_sync_mode', 'full'], { env: { GSTACK_HOME: mA2 } }).status).toBe(0);
      fs.mkdirSync(path.join(mA2, 'projects/acme-app'), { recursive: true });
      fs.writeFileSync(path.join(mA2, 'projects/acme-app/.repo-identity'), 'remote:example.invalid/alpha/acme-app\n');
      fs.writeFileSync(path.join(mA2, 'projects/acme-app/decisions.jsonl'), '{"id":"d2","decision":"from-A2"}\n');
      expect(run(['gstack-brain-enqueue', 'projects/acme-app/decisions.jsonl'], { env: { GSTACK_HOME: mA2 } }).status).toBe(0);
      expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: mA2 } }).status).toBe(0);
      expect(slugIn(proj, mB2)).toBe('acme-app');
      expect(fs.readdirSync(path.join(mB2, 'projects/acme-app'))).toEqual(['.repo-identity']);
      const ok2 = run(['gstack-brain-restore', bare2], { env: { GSTACK_HOME: mB2 } });
      expect(ok2.status).toBe(0);
      expect(fs.readFileSync(path.join(mB2, 'projects/acme-app/decisions.jsonl'), 'utf-8')).toContain('from-A2');
      expect(fs.readFileSync(path.join(mB2, 'projects/acme-app/.repo-identity'), 'utf-8').trim()).toBe('remote:example.invalid/alpha/acme-app');

      // A symlinked .repo-identity is never written through, even in an otherwise empty bucket.
      const mB3 = path.join(work, 'b3');
      fs.mkdirSync(path.join(mB3, 'projects/acme-app'), { recursive: true });
      const outside = path.join(work, 'outside-marker');
      fs.writeFileSync(outside, 'remote:example.invalid/beta/acme-app\n');
      fs.symlinkSync(outside, path.join(mB3, 'projects/acme-app/.repo-identity'));
      const refused = run(['gstack-brain-restore', bare2], { env: { GSTACK_HOME: mB3 } });
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain('projects/acme-app/');
      expect(fs.readFileSync(outside, 'utf-8')).toBe('remote:example.invalid/beta/acme-app\n');
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  });

  test('a project whose slug is "z" cannot hide the ownership check from gstack-brain-sync --pull', () => {
    initPair();
    for (const slug of ['z', 'legacy-app']) {
      fs.mkdirSync(path.join(machineA, `projects/${slug}`), { recursive: true });
      fs.writeFileSync(path.join(machineA, `projects/${slug}/.repo-identity`), `remote:example.invalid/alpha/${slug}\n`);
      fs.writeFileSync(path.join(machineA, `projects/${slug}/decisions.jsonl`), `{"id":"d1","decision":"from-A-${slug}"}\n`);
      expect(run(['gstack-brain-enqueue', `projects/${slug}/decisions.jsonl`], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    }
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    const remoteFiles = spawnSync('git', ['--git-dir=' + bareRemote, 'ls-tree', '-r', '--name-only', 'main'], {
      encoding: 'utf-8',
      timeout: 15_000,
    }).stdout;
    expect(remoteFiles).toContain('projects/z/.repo-identity');
    expect(remoteFiles).toContain('projects/legacy-app/.repo-identity');

    // Machine B holds unowned local files in legacy-app under a disjoint name:
    // the pull must still refuse to relabel them, with project "z" in the same sync.
    fs.mkdirSync(path.join(machineB, 'projects/legacy-app'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/legacy-app/learnings.jsonl'), '{"skill":"local-unowned"}\n');
    const refusedPull = run(['gstack-brain-sync', '--pull'], { env: { GSTACK_HOME: machineB } });
    expect(refusedPull.status).not.toBe(0);
    expect(fs.existsSync(path.join(machineB, 'projects/legacy-app/.repo-identity'))).toBe(false);
    expect(fs.existsSync(path.join(machineB, 'projects/legacy-app/decisions.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(machineB, 'projects/z/decisions.jsonl'))).toBe(false);

    // With the unowned file gone, the same pull lands both projects.
    fs.unlinkSync(path.join(machineB, 'projects/legacy-app/learnings.jsonl'));
    expect(run(['gstack-brain-sync', '--pull'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    expect(fs.readFileSync(path.join(machineB, 'projects/z/.repo-identity'), 'utf-8').trim()).toBe('remote:example.invalid/alpha/z');
    expect(fs.readFileSync(path.join(machineB, 'projects/legacy-app/decisions.jsonl'), 'utf-8')).toContain('from-A-legacy-app');
  });

  test('a repeat gstack-brain-restore runs the ownership check before copying anything', () => {
    initPair();
    // Shared history: a markerless bucket both machines already track.
    fs.mkdirSync(path.join(machineA, 'projects/shared-app'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/shared-app/learnings.jsonl'), '{"skill":"a","ts":"2026-04-22T10:00:00Z"}\n');
    fs.mkdirSync(path.join(machineA, 'projects/legacy-shared'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/legacy-shared/learnings.jsonl'), '{"skill":"l","ts":"2026-04-22T10:00:00Z"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/shared-app/learnings.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-enqueue', 'projects/legacy-shared/learnings.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--pull'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    expect(fs.existsSync(path.join(machineB, 'projects/shared-app/learnings.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(machineB, 'projects/legacy-shared/learnings.jsonl'))).toBe(true);

    // Machine A upgrades shared-app with a portable marker and publishes a second, owned bucket.
    fs.writeFileSync(path.join(machineA, 'projects/shared-app/.repo-identity'), 'remote:example.invalid/acme/shared-app\n');
    fs.appendFileSync(path.join(machineA, 'projects/shared-app/learnings.jsonl'), '{"skill":"a2","ts":"2026-04-22T10:01:00Z"}\n');
    fs.mkdirSync(path.join(machineA, 'projects/acme-app'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/acme-app/.repo-identity'), 'remote:example.invalid/alpha/acme-app\n');
    fs.writeFileSync(path.join(machineA, 'projects/acme-app/decisions.jsonl'), '{"id":"d1","decision":"from-A"}\n');
    // ...and a bucket with no marker that is new to the shared history.
    fs.mkdirSync(path.join(machineA, 'projects/fresh-app'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/fresh-app/decisions.jsonl'), '{"id":"d2","decision":"from-A-fresh"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/shared-app/learnings.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-enqueue', 'projects/acme-app/decisions.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-enqueue', 'projects/fresh-app/decisions.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

    // Machine B (already restored once) owns acme-app for a different repository.
    fs.mkdirSync(path.join(machineB, 'projects/acme-app'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/acme-app/.repo-identity'), 'remote:example.invalid/beta/acme-app\n');
    fs.writeFileSync(path.join(machineB, 'projects/acme-app/learnings.jsonl'), '{"skill":"beta"}\n');
    const refused = run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('projects/acme-app/');
    expect(fs.readFileSync(path.join(machineB, 'projects/acme-app/.repo-identity'), 'utf-8').trim()).toBe('remote:example.invalid/beta/acme-app');
    expect(fs.existsSync(path.join(machineB, 'projects/acme-app/decisions.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(machineB, 'projects/shared-app/.repo-identity'))).toBe(false);

    // Unowned untracked local files under an incoming owned bucket refuse too.
    fs.unlinkSync(path.join(machineB, 'projects/acme-app/.repo-identity'));
    const refusedUnowned = run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } });
    expect(refusedUnowned.status).not.toBe(0);
    expect(refusedUnowned.stderr).toContain('projects/acme-app/');
    expect(fs.existsSync(path.join(machineB, 'projects/acme-app/decisions.jsonl'))).toBe(false);

    // A non-UTF-8 local marker beside local files refuses as well.
    fs.writeFileSync(path.join(machineB, 'projects/acme-app/.repo-identity'), Buffer.from([0xff, 0xfe, 0x00, 0x0a]));
    const refusedBytes = run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } });
    expect(refusedBytes.status).not.toBe(0);
    expect(fs.existsSync(path.join(machineB, 'projects/acme-app/decisions.jsonl'))).toBe(false);

    // A markerless backup bucket that is new to the shared history never lands in a
    // locally owned bucket with files, while one both machines already track is left alone.
    fs.rmSync(path.join(machineB, 'projects/acme-app'), { recursive: true, force: true });
    fs.writeFileSync(path.join(machineB, 'projects/legacy-shared/.repo-identity'), 'git:/machine-b/legacy-shared/.git\n');
    fs.writeFileSync(path.join(machineB, 'projects/legacy-shared/notes.md'), 'machine-b-notes\n');
    fs.mkdirSync(path.join(machineB, 'projects/fresh-app'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/fresh-app/.repo-identity'), 'remote:example.invalid/beta/fresh-app\n');
    fs.writeFileSync(path.join(machineB, 'projects/fresh-app/notes.md'), 'machine-b-fresh\n');
    const refusedFresh = run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } });
    expect(refusedFresh.status).not.toBe(0);
    expect(refusedFresh.stderr).toContain('projects/fresh-app/');
    expect(refusedFresh.stderr).not.toContain('projects/legacy-shared/');
    expect(fs.existsSync(path.join(machineB, 'projects/fresh-app/decisions.jsonl'))).toBe(false);

    // With the foreign files moved away, the repeat restore still works, and the
    // bucket this machine already tracks takes the marker the other machine added.
    fs.unlinkSync(path.join(machineB, 'projects/fresh-app/notes.md'));
    const ok = run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } });
    expect(ok.status).toBe(0);
    expect(fs.readFileSync(path.join(machineB, 'projects/fresh-app/decisions.jsonl'), 'utf-8')).toContain('from-A-fresh');
    expect(fs.readFileSync(path.join(machineB, 'projects/legacy-shared/.repo-identity'), 'utf-8').trim()).toBe('git:/machine-b/legacy-shared/.git');
    expect(fs.readFileSync(path.join(machineB, 'projects/acme-app/decisions.jsonl'), 'utf-8')).toContain('from-A');
    expect(fs.readFileSync(path.join(machineB, 'projects/shared-app/.repo-identity'), 'utf-8').trim()).toBe('remote:example.invalid/acme/shared-app');
    expect(fs.readFileSync(path.join(machineB, 'projects/shared-app/learnings.jsonl'), 'utf-8')).toContain('"skill":"a2"');
  });

  test('an incoming bucket with no .repo-identity never merges into a locally owned bucket, while an already shared bucket keeps syncing', () => {
    initPair();
    // Machine A works in a repository with no remote: its git: marker never syncs.
    for (const slug of ['app', 'app2']) {
      fs.mkdirSync(path.join(machineA, `projects/${slug}`), { recursive: true });
      fs.writeFileSync(path.join(machineA, `projects/${slug}/.repo-identity`), `git:/machine-a/${slug}/.git\n`);
      fs.writeFileSync(path.join(machineA, `projects/${slug}/decisions.jsonl`), `{"id":"d1","decision":"from-A-${slug}"}\n`);
      expect(run(['gstack-brain-enqueue', `projects/${slug}/decisions.jsonl`], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    }
    // A bucket both machines will share before either one has a marker.
    fs.mkdirSync(path.join(machineA, 'projects/shared'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/shared/learnings.jsonl'), '{"skill":"a","ts":"2026-04-22T10:00:00Z"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/shared/learnings.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    const remoteFiles = spawnSync('git', ['--git-dir=' + bareRemote, 'ls-tree', '-r', '--name-only', 'main'], {
      encoding: 'utf-8',
      timeout: 15_000,
    }).stdout;
    expect(remoteFiles).toContain('projects/app/decisions.jsonl');
    expect(remoteFiles).not.toContain('.repo-identity');

    // --pull: machine B owns projects/app for a different repository, with files of its own.
    fs.mkdirSync(path.join(machineB, 'projects/app'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/app/.repo-identity'), 'remote:example.invalid/org/app\n');
    fs.writeFileSync(path.join(machineB, 'projects/app/notes.md'), 'machine-b-notes\n');
    const refusedPull = run(['gstack-brain-sync', '--pull'], { env: { GSTACK_HOME: machineB } });
    expect(refusedPull.status).not.toBe(0);
    expect(fs.existsSync(path.join(machineB, 'projects/app/decisions.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(machineB, 'projects/shared/learnings.jsonl'))).toBe(false);

    // A bucket holding only the marker has nothing to mix: the pull lands.
    fs.unlinkSync(path.join(machineB, 'projects/app/notes.md'));
    fs.mkdirSync(path.join(machineB, 'projects/app2'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/app2/.repo-identity'), 'remote:example.invalid/org/app2\n');
    expect(run(['gstack-brain-sync', '--pull'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    expect(fs.readFileSync(path.join(machineB, 'projects/app/decisions.jsonl'), 'utf-8')).toContain('from-A-app');
    expect(fs.readFileSync(path.join(machineB, 'projects/app/.repo-identity'), 'utf-8').trim()).toBe('remote:example.invalid/org/app');
    expect(fs.existsSync(path.join(machineB, 'projects/shared/learnings.jsonl'))).toBe(true);

    // 3-way merge: machine A publishes a new markerless bucket while machine B
    // commits its own owned bucket of the same name; the retry merge refuses.
    fs.mkdirSync(path.join(machineA, 'projects/app3'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/app3/.repo-identity'), 'git:/machine-a/app3/.git\n');
    fs.writeFileSync(path.join(machineA, 'projects/app3/decisions.jsonl'), '{"id":"d3","decision":"from-A-app3"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/app3/decisions.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

    fs.mkdirSync(path.join(machineB, 'projects/app3'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/app3/.repo-identity'), 'remote:example.invalid/org/app3\n');
    fs.writeFileSync(path.join(machineB, 'projects/app3/learnings.jsonl'), '{"skill":"b3","ts":"2026-04-22T11:00:00Z"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/app3/learnings.jsonl'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    const stFail = JSON.parse(fs.readFileSync(path.join(machineB, '.brain-sync-status.json'), 'utf-8'));
    expect(stFail.status).toBe('push_failed');
    expect(stFail.message).toContain('projects/app3/');
    expect(fs.existsSync(path.join(machineB, 'projects/app3/decisions.jsonl'))).toBe(false);
    const remoteApp3 = spawnSync('git', ['--git-dir=' + bareRemote, 'ls-tree', '-r', '--name-only', 'main', '--', 'projects/app3'], {
      encoding: 'utf-8',
      timeout: 15_000,
    }).stdout;
    expect(remoteApp3).not.toContain('learnings.jsonl');
  });

  test('a bucket already in the shared history keeps merging after one machine gains a .repo-identity', () => {
    initPair();
    const learnRel = 'projects/shared/learnings.jsonl';
    fs.mkdirSync(path.join(machineA, 'projects/shared'), { recursive: true });
    fs.writeFileSync(path.join(machineA, learnRel), '{"skill":"a","ts":"2026-04-22T10:00:00Z"}\n');
    expect(run(['gstack-brain-enqueue', learnRel], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--pull'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);

    // Machine A (still without a marker) publishes another entry.
    fs.appendFileSync(path.join(machineA, learnRel), '{"skill":"a2","ts":"2026-04-22T10:01:00Z"}\n');
    expect(run(['gstack-brain-enqueue', learnRel], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

    // Machine B upgraded: it now owns the shared bucket and has its own new entry.
    fs.writeFileSync(path.join(machineB, 'projects/shared/.repo-identity'), 'remote:example.invalid/acme/shared\n');
    fs.appendFileSync(path.join(machineB, learnRel), '{"skill":"b","ts":"2026-04-22T10:02:00Z"}\n');
    expect(run(['gstack-brain-enqueue', learnRel], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    const st = JSON.parse(fs.readFileSync(path.join(machineB, '.brain-sync-status.json'), 'utf-8'));
    expect(st.status).toBe('ok');
    const merged = fs.readFileSync(path.join(machineB, learnRel), 'utf-8');
    expect(merged).toContain('"skill":"a2"');
    expect(merged).toContain('"skill":"b"');

    // A later markerless push from machine A still pulls into the owned, shared bucket.
    expect(run(['gstack-brain-sync', '--pull'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    fs.appendFileSync(path.join(machineA, learnRel), '{"skill":"a3","ts":"2026-04-22T10:03:00Z"}\n');
    expect(run(['gstack-brain-enqueue', learnRel], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--pull'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    expect(fs.readFileSync(path.join(machineB, learnRel), 'utf-8')).toContain('"skill":"a3"');
  });
  test('files a machine committed on its own in a markerless bucket still count as unowned when the bucket is new to the shared history', () => {
    initPair();
    // Machine A publishes an owned bucket.
    fs.mkdirSync(path.join(machineA, 'projects/app4'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/app4/.repo-identity'), 'remote:example.invalid/alpha/app4\n');
    fs.writeFileSync(path.join(machineA, 'projects/app4/decisions.jsonl'), '{"id":"d4","decision":"from-A"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/app4/decisions.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

    // Machine B independently commits a markerless bucket of the same name (never shared with A).
    fs.mkdirSync(path.join(machineB, 'projects/app4'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/app4/learnings.jsonl'), '{"skill":"b4","ts":"2026-04-22T11:00:00Z"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/app4/learnings.jsonl'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);

    // The retry merge refuses, leaving both sides as they were...
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    const st = JSON.parse(fs.readFileSync(path.join(machineB, '.brain-sync-status.json'), 'utf-8'));
    expect(st.status).toBe('push_failed');
    expect(st.message).toContain('projects/app4/');
    expect(fs.existsSync(path.join(machineB, 'projects/app4/.repo-identity'))).toBe(false);
    expect(fs.existsSync(path.join(machineB, 'projects/app4/decisions.jsonl'))).toBe(false);

    // ...and a repeat restore refuses before copying the incoming owner over the committed local files.
    const refusedRestore = run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } });
    expect(refusedRestore.status).not.toBe(0);
    expect(refusedRestore.stderr).toContain('projects/app4/');
    expect(fs.existsSync(path.join(machineB, 'projects/app4/.repo-identity'))).toBe(false);
    expect(fs.existsSync(path.join(machineB, 'projects/app4/decisions.jsonl'))).toBe(false);
    const remoteApp4 = spawnSync('git', ['--git-dir=' + bareRemote, 'ls-tree', '-r', '--name-only', 'main', '--', 'projects/app4'], {
      encoding: 'utf-8',
      timeout: 15_000,
    }).stdout;
    expect(remoteApp4).not.toContain('learnings.jsonl');
  });

  test('repeat restore refuses before overwriting an overlapping untracked local file in an unowned bucket', () => {
    initPair();
    // Machine A publishes an owned bucket containing decisions.jsonl.
    fs.mkdirSync(path.join(machineA, 'projects/app5'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/app5/.repo-identity'), 'remote:example.invalid/alpha/app5\n');
    fs.writeFileSync(path.join(machineA, 'projects/app5/decisions.jsonl'), '{"id":"a5","decision":"from-A"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/app5/decisions.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

    // Machine B has an initialized artifacts repo (repeat restore) and an unsynced,
    // untracked local decisions.jsonl in the same slug with no .repo-identity.
    fs.mkdirSync(path.join(machineB, 'projects/app5'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/app5/decisions.jsonl'), '{"id":"b5","decision":"from-B-unsynced"}\n');

    const refusedRestore = run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } });
    expect(refusedRestore.status).not.toBe(0);
    expect(refusedRestore.stderr).toContain('projects/app5/');
    expect(fs.existsSync(path.join(machineB, 'projects/app5/.repo-identity'))).toBe(false);
    expect(fs.readFileSync(path.join(machineB, 'projects/app5/decisions.jsonl'), 'utf-8')).toContain('from-B-unsynced');
  });

  test('shared-history bucket adopts incoming .repo-identity despite local untracked state while non-base buckets stay fail-closed', () => {
    initPair();
    // Both machines share projects/acme-two/learnings.jsonl before v3 (no .repo-identity yet).
    fs.mkdirSync(path.join(machineA, 'projects/acme-two'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/acme-two/learnings.jsonl'), '{"skill":"a1","ts":"2026-04-22T10:00:00Z"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/acme-two/learnings.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--pull'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);

    // Machine B has ordinary local untracked state in the shared bucket.
    fs.mkdirSync(path.join(machineB, 'projects/acme-two/checkpoints'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/acme-two/checkpoints/x.md'), '# local checkpoint\n');
    fs.writeFileSync(path.join(machineB, 'projects/acme-two/question-log.jsonl'), '{"q":1}\n');
    fs.mkdirSync(path.join(machineB, 'projects/acme-two/pregate/runs'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/acme-two/pregate/runs/r1.json'), '{}');

    // Machine A upgrades acme-two with .repo-identity and pushes.
    fs.writeFileSync(path.join(machineA, 'projects/acme-two/.repo-identity'), 'remote:example.invalid/acme/two\n');
    fs.appendFileSync(path.join(machineA, 'projects/acme-two/learnings.jsonl'), '{"skill":"a2","ts":"2026-04-22T10:01:00Z"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/acme-two/learnings.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

    // Machine B's --once push of an unrelated bucket must NOT wedge on acme-two's untracked local state.
    fs.mkdirSync(path.join(machineB, 'projects/zz'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/zz/learnings.jsonl'), '{"skill":"zz","ts":"2026-04-22T10:02:00Z"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/zz/learnings.jsonl'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    const stOnce = JSON.parse(fs.readFileSync(path.join(machineB, '.brain-sync-status.json'), 'utf-8'));
    expect(stOnce.status).toBe('ok');
    expect(fs.readFileSync(path.join(machineB, 'projects/acme-two/.repo-identity'), 'utf-8').trim()).toBe('remote:example.invalid/acme/two');
    expect(fs.readFileSync(path.join(machineB, 'projects/acme-two/checkpoints/x.md'), 'utf-8')).toBe('# local checkpoint\n');
    expect(fs.readFileSync(path.join(machineB, 'projects/acme-two/question-log.jsonl'), 'utf-8')).toBe('{"q":1}\n');

    // Second shared bucket: verify --pull succeeds with local checkpoints/.
    fs.mkdirSync(path.join(machineA, 'projects/acme-pull'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/acme-pull/learnings.jsonl'), '{"skill":"p1","ts":"2026-04-22T10:03:00Z"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/acme-pull/learnings.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--pull'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);

    fs.mkdirSync(path.join(machineB, 'projects/acme-pull/checkpoints'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/acme-pull/checkpoints/p.md'), '# pull checkpoint\n');
    fs.writeFileSync(path.join(machineA, 'projects/acme-pull/.repo-identity'), 'remote:example.invalid/acme/pull\n');
    fs.appendFileSync(path.join(machineA, 'projects/acme-pull/learnings.jsonl'), '{"skill":"p2","ts":"2026-04-22T10:04:00Z"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/acme-pull/learnings.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

    expect(run(['gstack-brain-sync', '--pull'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);
    expect(fs.readFileSync(path.join(machineB, 'projects/acme-pull/.repo-identity'), 'utf-8').trim()).toBe('remote:example.invalid/acme/pull');
    expect(fs.readFileSync(path.join(machineB, 'projects/acme-pull/checkpoints/p.md'), 'utf-8')).toBe('# pull checkpoint\n');

    // Third shared bucket: verify repeat gstack-brain-restore also succeeds with local checkpoints/.
    fs.mkdirSync(path.join(machineA, 'projects/acme-restore'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/acme-restore/learnings.jsonl'), '{"skill":"r1","ts":"2026-04-22T10:05:00Z"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/acme-restore/learnings.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--pull'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);

    fs.mkdirSync(path.join(machineB, 'projects/acme-restore/checkpoints'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/acme-restore/checkpoints/r.md'), '# restore checkpoint\n');
    fs.writeFileSync(path.join(machineA, 'projects/acme-restore/.repo-identity'), 'remote:example.invalid/acme/restore\n');
    fs.appendFileSync(path.join(machineA, 'projects/acme-restore/learnings.jsonl'), '{"skill":"r2","ts":"2026-04-22T10:06:00Z"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/acme-restore/learnings.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

    const restoreOk = run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } });
    expect(restoreOk.status, restoreOk.stderr).toBe(0);
    expect(fs.readFileSync(path.join(machineB, 'projects/acme-restore/.repo-identity'), 'utf-8').trim()).toBe('remote:example.invalid/acme/restore');
    expect(fs.readFileSync(path.join(machineB, 'projects/acme-restore/checkpoints/r.md'), 'utf-8')).toBe('# restore checkpoint\n');

    // Non-base bucket with ONLY untracked local checkpoints/ must STILL fail closed in both sync and restore.
    fs.mkdirSync(path.join(machineA, 'projects/foreign-only'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/foreign-only/.repo-identity'), 'remote:example.invalid/alpha/foreign-only\n');
    fs.writeFileSync(path.join(machineA, 'projects/foreign-only/decisions.jsonl'), '{"id":"f1","decision":"from-A"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/foreign-only/decisions.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

    fs.mkdirSync(path.join(machineB, 'projects/foreign-only/checkpoints'), { recursive: true });
    fs.writeFileSync(path.join(machineB, 'projects/foreign-only/checkpoints/local.md'), '# foreign local\n');
    expect(run(['gstack-brain-sync', '--pull'], { env: { GSTACK_HOME: machineB } }).status).not.toBe(0);
    expect(fs.existsSync(path.join(machineB, 'projects/foreign-only/.repo-identity'))).toBe(false);
    const restoreForeign = run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } });
    expect(restoreForeign.status).not.toBe(0);
    expect(restoreForeign.stderr).toContain('projects/foreign-only/');
    expect(fs.existsSync(path.join(machineB, 'projects/foreign-only/.repo-identity'))).toBe(false);
  });

  test('repeat restore refuses before overwriting an untracked local file matching an incoming path in a shared-history bucket', () => {
    initPair();
    // Both machines share projects/shared-clobber/learnings.jsonl before v3 (no .repo-identity, no decisions.jsonl).
    fs.mkdirSync(path.join(machineA, 'projects/shared-clobber'), { recursive: true });
    fs.writeFileSync(path.join(machineA, 'projects/shared-clobber/learnings.jsonl'), '{"skill":"s1","ts":"2026-04-22T10:00:00Z"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/shared-clobber/learnings.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--pull'], { env: { GSTACK_HOME: machineB } }).status).toBe(0);

    // Machine A upgrades with .repo-identity and adds decisions.jsonl.
    fs.writeFileSync(path.join(machineA, 'projects/shared-clobber/.repo-identity'), 'remote:example.invalid/acme/shared-clobber\n');
    fs.writeFileSync(path.join(machineA, 'projects/shared-clobber/decisions.jsonl'), '{"id":"a1","decision":"from-A-backup"}\n');
    expect(run(['gstack-brain-enqueue', 'projects/shared-clobber/decisions.jsonl'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);
    expect(run(['gstack-brain-sync', '--once'], { env: { GSTACK_HOME: machineA } }).status).toBe(0);

    // Machine B has an untracked local decisions.jsonl (not in HEAD) in that shared bucket.
    fs.writeFileSync(path.join(machineB, 'projects/shared-clobber/decisions.jsonl'), '{"id":"b1","decision":"from-B-unsynced"}\n');

    const refused = run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('projects/shared-clobber/');
    expect(fs.readFileSync(path.join(machineB, 'projects/shared-clobber/decisions.jsonl'), 'utf-8')).toContain('from-B-unsynced');
    expect(fs.existsSync(path.join(machineB, 'projects/shared-clobber/.repo-identity'))).toBe(false);

    // Even when Machine B already has the matching local .repo-identity, repeat restore still refuses to clobber untracked decisions.jsonl.
    fs.writeFileSync(path.join(machineB, 'projects/shared-clobber/.repo-identity'), 'remote:example.invalid/acme/shared-clobber\n');
    const refusedMatchingId = run(['gstack-brain-restore', bareRemote], { env: { GSTACK_HOME: machineB } });
    expect(refusedMatchingId.status).not.toBe(0);
    expect(refusedMatchingId.stderr).toContain('projects/shared-clobber/decisions.jsonl');
    expect(fs.readFileSync(path.join(machineB, 'projects/shared-clobber/decisions.jsonl'), 'utf-8')).toContain('from-B-unsynced');
  });
});
