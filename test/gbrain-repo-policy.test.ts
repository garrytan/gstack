/**
 * gstack-gbrain-repo-policy — per-remote trust-tier policy store.
 *
 * Covers the setup-gbrain D3/D2-eng decisions end-to-end:
 *   - D3 triad semantics (read-write / read-only / deny / unset)
 *   - Remote-URL normalization (ssh/https/shorthand all collapse to the same key)
 *   - D2-eng schema-version field (_schema_version: 2) written on new files
 *   - Legacy `allow` → `read-write` migration, one-shot, idempotent
 *   - Atomic writes (tmpfile + rename; no partial files visible)
 *   - Corrupt-file quarantine (file renamed to .corrupt-<ts>, fresh file created)
 *   - 0600 permissions on the policy file
 *
 * Each test uses a temp GSTACK_HOME so nothing leaks into the user's real ~/.gstack.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { canRevokeReads } from './helpers/fs-caps';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawnSync } from 'child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin', 'gstack-gbrain-repo-policy');

let tmpHome: string;

function isolateGitRemote(repo: string, url: string): void {
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 10_000 });
    expect(result.status).toBe(0);
    return result.stdout.trim();
  };
  expect(git('config', '--get', 'remote.origin.url')).toBe(url);
  git('config', '--local', `url.${url}.insteadOf`, url);
  expect(git('remote', 'get-url', 'origin')).toBe(url);
}

function run(args: string[], opts: { env?: Record<string, string> } = {}) {
  const res = spawnSync(BIN, args, {
    env: { ...process.env, GSTACK_HOME: tmpHome, ...(opts.env || {}) },
    encoding: 'utf-8',
    timeout: 30_000,
  });
  return {
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
    status: res.status ?? -1,
  };
}

function policyFile(): string {
  return path.join(tmpHome, 'gbrain-repo-policy.json');
}

function readPolicy(): any {
  return JSON.parse(fs.readFileSync(policyFile(), 'utf-8'));
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-policy-'));
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test('fixture origin isolation overrides a controlled URL rewrite without changing the stored remote', () => {
  const repo = path.join(tmpHome, 'repo');
  fs.mkdirSync(repo);
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 10_000 });
    expect(result.status).toBe(0);
    return result.stdout.trim();
  };
  const url = 'https://fixture.invalid/org/repo.git';
  git('init', '-q');
  git('remote', 'add', 'origin', url);
  git('config', '--local', 'url.https://mirror.invalid/.insteadOf', 'https://fixture.invalid/');
  expect(git('config', '--get', 'remote.origin.url')).toBe(url);
  expect(git('remote', 'get-url', 'origin')).toBe('https://mirror.invalid/org/repo.git');
  isolateGitRemote(repo, url);
  expect(git('config', '--get', 'remote.origin.url')).toBe(url);
  expect(git('remote', 'get-url', 'origin')).toBe(url);
});

describe('normalize', () => {
  test('strips https:// and .git', () => {
    const r = run(['normalize', 'https://github.com/foo/bar.git']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('github.com/foo/bar');
  });

  test('plain https without .git', () => {
    const r = run(['normalize', 'https://github.com/foo/bar']);
    expect(r.stdout).toBe('github.com/foo/bar');
  });

  test('ssh shorthand git@host:path collapses to the same key', () => {
    const r = run(['normalize', 'git@github.com:foo/bar.git']);
    expect(r.stdout).toBe('github.com/foo/bar');
  });

  test('ssh:// URL form collapses to the same key', () => {
    const r = run(['normalize', 'ssh://git@github.com/foo/bar.git']);
    expect(r.stdout).toBe('github.com/foo/bar');
  });

  test('uppercase hostname and path are lowercased', () => {
    const r = run(['normalize', 'HTTPS://GITHUB.COM/FOO/BAR']);
    expect(r.stdout).toBe('github.com/foo/bar');
  });

  test('gitlab subgroups preserved (ssh shorthand)', () => {
    const r = run(['normalize', 'git@gitlab.com:group/subgroup/project.git']);
    expect(r.stdout).toBe('gitlab.com/group/subgroup/project');
  });

  test('custom gitlab host with https', () => {
    const r = run(['normalize', 'https://gitlab.example.com/group/project']);
    expect(r.stdout).toBe('gitlab.example.com/group/project');
  });

  test('all variants collapse to a single key', () => {
    const forms = [
      'https://github.com/Foo/Bar.git',
      'https://github.com/foo/bar',
      'git@github.com:foo/bar.git',
      'ssh://git@github.com/foo/bar.git',
      'HTTPS://GITHUB.COM/FOO/BAR',
    ];
    const keys = forms.map((f) => run(['normalize', f]).stdout);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toBe('github.com/foo/bar');
  });
});

describe('set + get', () => {
  test('set persists the tier and get returns it', () => {
    const s = run(['set', 'https://github.com/foo/bar.git', 'read-write']);
    expect(s.status).toBe(0);
    const g = run(['get', 'https://github.com/foo/bar']);
    expect(g.status).toBe(0);
    expect(g.stdout).toBe('read-write');
  });

  test('all three tier values accepted', () => {
    run(['set', 'https://github.com/a/a', 'read-write']);
    run(['set', 'https://github.com/b/b', 'read-only']);
    run(['set', 'https://github.com/c/c', 'deny']);
    expect(run(['get', 'https://github.com/a/a']).stdout).toBe('read-write');
    expect(run(['get', 'https://github.com/b/b']).stdout).toBe('read-only');
    expect(run(['get', 'https://github.com/c/c']).stdout).toBe('deny');
  });

  test('invalid tier rejected with non-zero exit', () => {
    const r = run(['set', 'https://github.com/foo/bar', 'allow']);
    expect(r.status).not.toBe(0);
    expect(r.stderr.toLowerCase()).toContain('invalid tier');
  });

  test('get for unset remote returns literal unset', () => {
    run(['set', 'https://github.com/foo/bar', 'read-write']);
    const r = run(['get', 'https://github.com/baz/qux']);
    expect(r.stdout).toBe('unset');
  });

  test('ssh-set then https-get returns the same tier', () => {
    run(['set', 'git@github.com:foo/bar.git', 'deny']);
    const r = run(['get', 'https://github.com/foo/bar']);
    expect(r.stdout).toBe('deny');
  });
});

describe('file format + schema version', () => {
  test('_schema_version: 2 added on fresh file creation', () => {
    run(['set', 'https://github.com/foo/bar', 'read-write']);
    expect(readPolicy()._schema_version).toBe(2);
  });

  test('policy file mode is 0600', () => {
    run(['set', 'https://github.com/foo/bar', 'read-write']);
    const mode = fs.statSync(policyFile()).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test('re-running set does not duplicate schema version or entries', () => {
    run(['set', 'https://github.com/foo/bar', 'read-write']);
    run(['set', 'https://github.com/foo/bar', 'deny']);
    const p = readPolicy();
    expect(p._schema_version).toBe(2);
    expect(p['github.com/foo/bar']).toBe('deny');
    // Only the schema version + the one entry
    expect(Object.keys(p).length).toBe(2);
  });
});

describe('legacy migration (D3 allow → read-write)', () => {
  test('legacy allow value is rewritten to read-write on first read', () => {
    fs.writeFileSync(
      policyFile(),
      JSON.stringify({ 'github.com/foo/bar': 'allow' }),
      { mode: 0o600 }
    );
    const r = run(['get', 'https://github.com/foo/bar']);
    expect(r.stdout).toBe('read-write');
    expect(r.stderr).toContain('Migrated 1 legacy allow entries');
    const p = readPolicy();
    expect(p['github.com/foo/bar']).toBe('read-write');
    expect(p._schema_version).toBe(2);
  });

  test('migration preserves deny entries unchanged', () => {
    fs.writeFileSync(
      policyFile(),
      JSON.stringify({ 'github.com/foo/bar': 'allow', 'github.com/baz/qux': 'deny' }),
      { mode: 0o600 }
    );
    run(['get', 'https://github.com/foo/bar']);
    const p = readPolicy();
    expect(p['github.com/foo/bar']).toBe('read-write');
    expect(p['github.com/baz/qux']).toBe('deny');
  });

  test('migration is idempotent — second run is a no-op', () => {
    fs.writeFileSync(
      policyFile(),
      JSON.stringify({ 'github.com/foo/bar': 'allow' }),
      { mode: 0o600 }
    );
    const first = run(['get', 'https://github.com/foo/bar']);
    expect(first.stderr).toContain('Migrated 1');
    const second = run(['get', 'https://github.com/foo/bar']);
    expect(second.stderr).not.toContain('Migrated');
    expect(second.stdout).toBe('read-write');
  });

  test('already-v2 file is not re-migrated', () => {
    fs.writeFileSync(
      policyFile(),
      JSON.stringify({ _schema_version: 2, 'github.com/foo/bar': 'read-write' }),
      { mode: 0o600 }
    );
    const r = run(['get', 'https://github.com/foo/bar']);
    expect(r.stderr).not.toContain('Migrated');
    expect(r.stdout).toBe('read-write');
  });
});

describe('corrupt-file handling', () => {
  test('unparseable JSON is quarantined and a fresh file is started', () => {
    fs.writeFileSync(policyFile(), 'not valid json{', { mode: 0o600 });
    const r = run(['get', 'https://github.com/foo/bar']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('unset');
    expect(r.stderr).toContain('corrupt policy file quarantined');
    // New file exists, is valid, and has schema version
    const p = readPolicy();
    expect(p._schema_version).toBe(2);
    // Quarantine file exists
    const quarantine = fs.readdirSync(tmpHome).find((f) =>
      f.startsWith('gbrain-repo-policy.json.corrupt-')
    );
    expect(quarantine).toBeDefined();
  });
});

describe('list', () => {
  test('list prints entries sorted, excludes _schema_version', () => {
    run(['set', 'https://github.com/zebra/zz', 'deny']);
    run(['set', 'https://github.com/apple/aa', 'read-write']);
    run(['set', 'https://github.com/middle/mm', 'read-only']);
    const r = run(['list']);
    const lines = r.stdout.split('\n');
    expect(lines.length).toBe(3);
    expect(lines[0]).toBe('github.com/apple/aa\tread-write');
    expect(lines[1]).toBe('github.com/middle/mm\tread-only');
    expect(lines[2]).toBe('github.com/zebra/zz\tdeny');
  });

  test('list on missing file returns empty, no file created', () => {
    const r = run(['list']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(fs.existsSync(policyFile())).toBe(false);
  });
});

describe('get without arg (auto-detect from current dir)', () => {
  test('returns unset when not in a git repo', () => {
    const cwdTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'no-git-'));
    try {
      const res = spawnSync(BIN, ['get'], {
        env: { ...process.env, GSTACK_HOME: tmpHome },
        cwd: cwdTmp,
        encoding: 'utf-8',
        timeout: 30_000,
      });
      expect((res.stdout || '').trim()).toBe('unset');
    } finally {
      fs.rmSync(cwdTmp, { recursive: true, force: true });
    }
  });
});

// ── #2140 sync-path chokepoint ──────────────────────────────────────────────
// The tier above is a STORE. This block pins the ENFORCEMENT: a direct
// gstack-gbrain-sync invocation (skill prose bypassed — cron, curiosity,
// automation) must honor deny/read-only at the code-import stage, and the
// egress receipt's "per-repo policy chokepoint (repoPolicyTier)" consent
// string must describe code that exists. Wave-1 shipped the receipt string
// without the function; these tests make that impossible to repeat.

describe('gstack-gbrain-sync code stage honors the repo policy (#2140 sync path)', () => {
  const SYNC = path.join(ROOT, 'bin', 'gstack-gbrain-sync.ts');
  const REPO_URL = 'https://github.com/acme/widget.git';

  let repoDir: string;

  function makeRepo(): void {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-policy-repo-'));
    const git = (...args: string[]) =>
      spawnSync('git', args, { cwd: repoDir, encoding: 'utf-8', timeout: 30_000 });
    git('init', '-q', '.');
    git('remote', 'add', 'origin', REPO_URL);
    isolateGitRemote(repoDir, REPO_URL);
    expect(git('config', '--local', '--unset', `url.${REPO_URL}.insteadOf`).status).toBe(0);
    git('config', '--local', 'url.https://git.capy.ai/.insteadOf', 'https://github.com/');
    expect(git('remote', 'get-url', 'origin').stdout.trim()).toBe('https://git.capy.ai/acme/widget.git');
    expect(git('config', '--get', 'remote.origin.url').stdout.trim()).toBe(REPO_URL);
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'fixture\n');
    git('add', '-A');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'fixture');
  }

  function runSync(): { status: number; text: string; stages: any[] } {
    const res = spawnSync('bun', [SYNC, '--code-only', '--incremental'], {
      cwd: repoDir,
      encoding: 'utf-8',
      timeout: 60_000,
      // HOME also redirected so engine detection can't find a real ~/.gbrain.
      env: { ...process.env, GSTACK_HOME: tmpHome, HOME: tmpHome },
    });
    let stages: any[] = [];
    try {
      stages = JSON.parse(
        fs.readFileSync(path.join(tmpHome, '.gbrain-sync-state.json'), 'utf-8'),
      ).last_stages || [];
    } catch {
      // state file may be absent on early refusal paths — text asserts cover it
    }
    return {
      status: res.status ?? -1,
      text: `${res.stdout || ''}\n${res.stderr || ''}`,
      stages,
    };
  }

  afterEach(() => {
    if (repoDir) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  test('implicit lookup uses the configured remote rather than its rewritten transport URL', () => {
    makeRepo();
    expect(run(['set', REPO_URL, 'deny']).status).toBe(0);
    const r = spawnSync(BIN, ['get'], { cwd: repoDir, env: { ...process.env, GSTACK_HOME: tmpHome },
      encoding: 'utf8', timeout: 30_000 });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('deny');
  });

  test('deny → code stage refuses loudly, exit 1, status refused-policy-deny', () => {
    makeRepo();
    expect(run(['set', REPO_URL, 'deny']).status).toBe(0);
    const r = runSync();
    expect(r.status).toBe(1);
    expect(r.text).toContain('refused');
    expect(r.text).toContain('deny');
    const code = r.stages.find((s: any) => s.name === 'code');
    expect(code?.detail?.status).toBe('refused-policy-deny');
  });

  test('read-only → clean skip (exit 0), status skipped-policy-read-only', () => {
    makeRepo();
    expect(run(['set', REPO_URL, 'read-only']).status).toBe(0);
    const r = runSync();
    expect(r.status).toBe(0);
    expect(r.text).toContain('read-only');
    const code = r.stages.find((s: any) => s.name === 'code');
    expect(code?.detail?.status).toBe('skipped-policy-read-only');
  });

  test.each(['', '[]', '{}{}'])('batch refuses a store holding %p, in either root', (content) => {
    const batch = (env: Record<string, string>) => spawnSync(BIN, ['get', '--batch'], { input: 'https://github.com/acme/widget\n', encoding: 'utf-8', timeout: 30_000, env: { ...process.env, ...env } });
    fs.writeFileSync(policyFile(), content);
    expect(batch({ GSTACK_HOME: tmpHome }).status).toBe(2);
    const legacy = path.join(tmpHome, 'legacy'), other = path.join(tmpHome, 'other');
    for (const dir of [legacy, other]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(legacy, 'gbrain-repo-policy.json'), content);
    expect(batch({ GSTACK_TEST_LEGACY_ROOT: legacy, GSTACK_HOME: other }).status).toBe(2);
  });

  const policyCli = (args: string[], input = '') => spawnSync(BIN, args, { input, encoding: 'utf-8', timeout: 30_000, env: { ...process.env, GSTACK_HOME: tmpHome, GSTACK_TEST_LEGACY_ROOT: '' } });
  const signedIn = ['https://demo', 'placeholder@github.com/acme/widget.git'].join(':');
  const storeOf = (entries: Record<string, unknown>) => fs.writeFileSync(policyFile(), JSON.stringify({ _schema_version: 2, ...entries }));

  test('a deny set through any form of a remote covers every form of it, and a looser answer for one form lifts no other', () => {
    const forms = [signedIn, 'https://github.com/acme/widget', 'git@github.com:acme/widget.git', 'https://github.com:443/acme/widget', 'ssh://git@github.com:22/acme/widget', 'github.com:/acme/widget'];
    for (const from of forms) {
      fs.rmSync(policyFile(), { force: true });
      expect(policyCli(['set', from, 'deny']).status).toBe(0);
      for (const url of forms) {
        expect(policyCli(['get', '--batch'], `${url}\n`).stdout.trim(), `${from} ${url}`).toBe('deny');
        expect(policyCli(['get', url]).stdout.trim(), `${from} ${url}`).toBe('deny');
      }
      expect(policyCli(['get', '--batch'], 'https://github.com/acme/other\n').stdout.trim()).toBe('none');
      expect(policyCli(['set', forms[1], 'read-write']).status).toBe(0);
    }
    storeOf({ 'demo/placeholder@github.com/acme/widget': 'deny' });
    const set = policyCli(['set', 'https://github.com/acme/widget', 'read-write']);
    expect(set.stdout).toContain('It is still deny');
    expect(set.stdout).not.toContain('placeholder');
    expect(JSON.parse(fs.readFileSync(policyFile(), 'utf-8'))['demo/placeholder@github.com/acme/widget']).toBe('deny');
  });

  test('an entry an older gstack stored for a signed-in remote keeps its restriction', () => {
    storeOf({ 'github.com/acme/widget': 'read-write', 'demo/placeholder@github.com/acme/widget': 'deny', 'demo/placeholder@git.invalid:8443/acme/widget': 'deny' });
    for (const url of [signedIn, 'https://github.com/acme/widget', `https://demo:${'place'}holder@git.invalid:8443/acme/widget`, 'https://git.invalid:8443/acme/widget']) {
      expect(policyCli(['get', '--batch'], `${url}\n`).stdout.trim(), url).toBe('deny');
    }
    expect(policyCli(['memorable', 'get', signedIn]).stdout.trim()).toBe('deny\toff');
  });

  test('a deny on a signed-in clone is refused without printing or saving its login', () => {
    makeRepo();
    expect(spawnSync('git', ['-C', repoDir, 'remote', 'set-url', 'origin', signedIn], { timeout: 30_000 }).status).toBe(0);
    for (const tier of ['deny', 'read-only']) {
      storeOf({ 'github.com/acme/widget': tier });
      const r = runSync();
      expect(r.text).toContain(`repo policy is ${tier} for https://github.com/acme/widget.git`);
      const state = path.join(tmpHome, '.gbrain-sync-state.json');
      expect(r.text + (fs.existsSync(state) ? fs.readFileSync(state, 'utf-8') : '')).not.toContain('holder');
    }
  });

  test('a deny on any of several origin URLs refuses the code stage', () => {
    makeRepo();
    for (const name of ['denied', 'last']) expect(spawnSync('git', ['-C', repoDir, 'remote', 'set-url', '--add', 'origin', `https://github.com/acme/${name}.git`], { timeout: 30_000 }).status).toBe(0);
    storeOf({ 'github.com/acme/denied': 'deny' });
    expect(runSync().text).toContain('repo policy is deny for https://github.com/acme/denied.git');
    storeOf({ 'github.com/acme/denied': 'deny', 'github.com/acme/last': 'damaged' });
    expect(runSync().stages.find((s: any) => s.name === 'code')?.detail?.status).toBe('refused-policy-unreadable');
  });

  test('an entry that is no tier never reads as no policy, in either root', () => {
    const legacy = path.join(tmpHome, 'legacy');
    fs.mkdirSync(legacy);
    const batch = (env: Record<string, string> = {}) => spawnSync(BIN, ['get', '--batch'], { input: 'https://github.com/acme/widget\n', encoding: 'utf-8', timeout: 30_000, env: { ...process.env, GSTACK_HOME: tmpHome, ...env } }).stdout.trim();
    for (const value of [null, false, 'dany', 'none', 'unset', 3, {}]) {
      storeOf({ 'github.com/acme/widget': value } as any);
      expect(batch(), JSON.stringify(value)).toBe('invalid');
      expect(policyCli(['get', 'https://github.com/acme/widget']).stdout.trim(), JSON.stringify(value)).toBe('invalid');
      storeOf({ 'github.com/acme/widget': 'read-write' });
      fs.writeFileSync(path.join(legacy, 'gbrain-repo-policy.json'), JSON.stringify({ 'github.com/acme/widget': value }));
      expect(batch({ GSTACK_TEST_LEGACY_ROOT: legacy }), JSON.stringify(value)).toBe('invalid');
      storeOf({ 'github.com/acme/widget': 'deny' });
      expect(batch({ GSTACK_TEST_LEGACY_ROOT: legacy }), JSON.stringify(value)).toBe('deny');
    }
    makeRepo();
    storeOf({ 'github.com/acme/widget': null } as any);
    expect(spawnSync('git', ['-C', repoDir, 'remote', 'set-url', 'origin', 'https://github.com/acme/widget.git'], { timeout: 30_000 }).status).toBe(0);
    expect(runSync().stages.find((s: any) => s.name === 'code')?.detail?.status).toBe('refused-policy-unreadable');
  });

  test('batch refuses when it cannot tell whether a store exists', () => {
    const batch = (env: Record<string, string>) => spawnSync(BIN, ['get', '--batch'], { input: 'https://github.com/acme/widget\n', encoding: 'utf-8', timeout: 30_000, env: { ...process.env, ...env } }).status;
    const legacy = path.join(tmpHome, 'legacy'), other = path.join(tmpHome, 'other');
    fs.mkdirSync(other);
    fs.symlinkSync(path.join(tmpHome, 'offline'), legacy);
    expect(batch({ GSTACK_TEST_LEGACY_ROOT: legacy, GSTACK_HOME: other })).toBe(2);
    fs.rmSync(legacy);
    fs.writeFileSync(legacy, '');
    expect(batch({ GSTACK_TEST_LEGACY_ROOT: legacy, GSTACK_HOME: other })).toBe(2);
    fs.rmSync(legacy);
    expect(batch({ GSTACK_TEST_LEGACY_ROOT: legacy, GSTACK_HOME: other })).toBe(0);
    fs.symlinkSync(path.join(tmpHome, 'offline.json'), path.join(other, 'gbrain-repo-policy.json'));
    expect(batch({ GSTACK_HOME: other })).toBe(2);
  });

  test('a damaged store refuses the code stage and is left as it is', () => {
    makeRepo();
    fs.writeFileSync(policyFile(), '{');
    const r = runSync();
    expect(r.status).toBe(1);
    expect(r.stages.find((s: any) => s.name === 'code')?.detail?.status).toBe('refused-policy-unreadable');
    expect(fs.readFileSync(policyFile(), 'utf-8')).toBe('{');
  });

  test('a repository marked "no" for code search → clean skip, gbrain never gets its code', () => {
    makeRepo();
    const marked = spawnSync('bun', [path.join(ROOT, 'bin', 'gstack-code-intelligence'), 'consent', repoDir, 'no'], {
      encoding: 'utf-8', timeout: 30_000, env: { ...process.env, GSTACK_HOME: tmpHome, HOME: tmpHome },
    });
    expect(marked.status).toBe(0);
    const r = runSync();
    expect(r.status).toBe(0);
    expect(r.text).toContain('you marked this repository "no"');
    const code = r.stages.find((s: any) => s.name === 'code');
    expect(code?.detail?.status).toBe('skipped-kept-out');
  });

  test('store exists but unreadable → fail-closed refusal, never bypassed', () => {
    if (!canRevokeReads()) return; // chmod is advisory here (win32, root, DAC-override containers)
    makeRepo();
    expect(run(['set', REPO_URL, 'deny']).status).toBe(0);
    fs.chmodSync(policyFile(), 0o000);
    try {
      const r = runSync();
      expect(r.status).toBe(1);
      expect(r.text).toContain('refus');
      const code = r.stages.find((s: any) => s.name === 'code');
      expect(code?.detail?.status).toBe('refused-policy-unreadable');
    } finally {
      fs.chmodSync(policyFile(), 0o600);
    }
  });

  test('no policy store → fail-open, stage proceeds past the gate (no policy status)', () => {
    makeRepo();
    const r = runSync();
    const code = r.stages.find((s: any) => s.name === 'code');
    // With no engine in the redirected HOME the stage skips for ENGINE
    // reasons — what matters is that no policy refusal fired and the exit
    // is clean, preserving pre-policy behavior for every non-policy user.
    expect(r.status).toBe(0);
    expect(String(code?.detail?.status || '')).not.toContain('policy');
    expect(r.text).not.toContain('refused');
  });
});

describe('memorable recall opt-in (#3359)', () => {
  const A = 'https://github.com/acme/client-a.git';
  const memo = (url: string, extra: Record<string, string> = {}) => run(['memorable', 'get', url], { env: extra });

  test('off by default: a read-only remote reports off until it is opted in', () => {
    expect(run(['set', A, 'read-only']).status).toBe(0);
    expect(memo(A).stdout).toBe('read-only\toff');
    const r = run(['memorable', 'set', A, 'allow']);
    expect(r.status).toBe(0);
    expect(memo(A).stdout).toBe('read-only\tallow');
    expect(readPolicy()._memorable_recall).toEqual({ 'github.com/acme/client-a': 'allow' });
    expect(run(['list']).stdout).toBe('github.com/acme/client-a\tread-only\tmemorable=allow');
  });

  test('the opt-in is per remote: another remote, a prefix-sharing remote and an unset remote stay off; the SSH spelling of the same remote is the same key', () => {
    for (const u of [A, 'https://github.com/acme/client-b', 'https://github.com/acme/client-a-fork', 'https://github.com/acme/client']) {
      expect(run(['set', u, 'read-only']).status).toBe(0);
    }
    expect(run(['memorable', 'set', A, 'allow']).status).toBe(0);
    expect(memo('https://github.com/acme/client-b').stdout).toBe('read-only\toff');
    expect(memo('https://github.com/acme/client-a-fork').stdout).toBe('read-only\toff');
    expect(memo('https://github.com/acme/client').stdout).toBe('read-only\toff');
    expect(memo('https://gitlab.com/acme/client-a').stdout).toBe('unset\toff');
    expect(memo('git@github.com:acme/client-a.git').stdout).toBe('read-only\tallow');
  });

  test('deny always wins: the opt-in is refused on deny, and a hand-written opt-in on a deny remote reads off', () => {
    expect(run(['set', A, 'deny']).status).toBe(0);
    const before = fs.readFileSync(policyFile(), 'utf-8');
    const r = run(['memorable', 'set', A, 'allow']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('deny tier always vetoes');
    expect(fs.readFileSync(policyFile(), 'utf-8')).toBe(before);
    fs.writeFileSync(policyFile(), JSON.stringify({ ...readPolicy(), _memorable_recall: { 'github.com/acme/client-a': 'allow' } }));
    expect(memo(A).stdout).toBe('deny\toff');
  });

  test('the opt-in is refused on read-write and unset remotes (nothing to lift)', () => {
    expect(run(['set', A, 'read-write']).status).toBe(0);
    expect(run(['memorable', 'set', A, 'allow']).status).toBe(2);
    expect(run(['memorable', 'set', 'https://github.com/acme/never-set', 'allow']).status).toBe(2);
    expect(readPolicy()._memorable_recall).toBeUndefined();
  });

  test('changing the tier clears the opt-in, re-setting the same tier keeps it, and off removes it', () => {
    run(['set', A, 'read-only']);
    run(['memorable', 'set', A, 'allow']);
    expect(run(['set', A, 'read-only']).stdout).not.toContain('Cleared');
    expect(memo(A).stdout).toBe('read-only\tallow');
    const flip = run(['set', A, 'read-write']);
    expect(flip.stdout).toContain('Cleared the Memorable recall opt-in');
    run(['set', A, 'read-only']);
    expect(memo(A).stdout).toBe('read-only\toff');
    run(['memorable', 'set', A, 'allow']);
    expect(run(['memorable', 'set', A, 'off']).status).toBe(0);
    expect(memo(A).stdout).toBe('read-only\toff');
    expect(readPolicy()._memorable_recall).toBeUndefined();
  });

  test('a malformed opt-in reads off: any value but "allow", or a map that is not an object', () => {
    run(['set', A, 'read-only']);
    for (const bad of [{ 'github.com/acme/client-a': true }, { 'github.com/acme/client-a': 'ALLOW' }, 'allow', ['github.com/acme/client-a'], null]) {
      fs.writeFileSync(policyFile(), JSON.stringify({ _schema_version: 2, 'github.com/acme/client-a': 'read-only', _memorable_recall: bad }));
      expect(memo(A).stdout).toBe('read-only\toff');
    }
  });

  test('a corrupt store fails closed: exit 2, never quarantined, store left as is', () => {
    fs.writeFileSync(policyFile(), '{"_schema_version":2,"github.com/acme/client-a":"read-only",', { mode: 0o600 });
    const r = memo(A);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('corrupt');
    expect(fs.readFileSync(policyFile(), 'utf-8')).toContain('"read-only",');
    expect(fs.readdirSync(tmpHome).some((f) => f.includes('.corrupt-'))).toBe(false);
  });

  test('a second store that makes the remote read-only must opt it in too; its deny still wins; a corrupt second store fails closed', () => {
    const legacy = path.join(tmpHome, 'legacy');
    fs.mkdirSync(legacy);
    const extra = { GSTACK_TEST_LEGACY_ROOT: legacy };
    const legacyStore = path.join(legacy, 'gbrain-repo-policy.json');
    run(['set', A, 'read-only'], { env: extra });
    expect(run(['memorable', 'set', A, 'allow'], { env: extra }).status).toBe(0);
    expect(memo(A, extra).stdout).toBe('read-only\tallow');
    fs.writeFileSync(legacyStore, JSON.stringify({ _schema_version: 2, 'github.com/acme/client-a': 'read-only' }));
    expect(memo(A, extra).stdout).toBe('read-only\toff');
    expect(run(['memorable', 'set', A, 'allow'], { env: extra }).stderr).toContain('Opt in there too');
    fs.writeFileSync(legacyStore, JSON.stringify({ _schema_version: 2, 'github.com/acme/client-a': 'read-only', _memorable_recall: { 'github.com/acme/client-a': 'allow' } }));
    expect(memo(A, extra).stdout).toBe('read-only\tallow');
    fs.writeFileSync(legacyStore, JSON.stringify({ _schema_version: 2, 'github.com/acme/client-a': 'deny', _memorable_recall: { 'github.com/acme/client-a': 'allow' } }));
    expect(memo(A, extra).stdout).toBe('deny\toff');
    fs.writeFileSync(legacyStore, '{');
    expect(memo(A, extra).status).toBe(2);
  });

  test('a store path that is not a readable file fails closed, in either root', () => {
    fs.mkdirSync(policyFile());
    expect(memo(A).status).toBe(2);
    fs.rmdirSync(policyFile());
    const legacy = path.join(tmpHome, 'legacy');
    fs.mkdirSync(path.join(legacy, 'gbrain-repo-policy.json'), { recursive: true });
    const r = memo(A, { GSTACK_TEST_LEGACY_ROOT: legacy });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('not a readable file');
  });

  test('review hardening: empty, non-object or multi-document stores, and invalid tier values, fail closed in either root', () => {
    const legacy = path.join(tmpHome, 'legacy');
    fs.mkdirSync(legacy);
    const extra = { GSTACK_TEST_LEGACY_ROOT: legacy };
    const legacyStore = path.join(legacy, 'gbrain-repo-policy.json');
    run(['set', A, 'read-only']);
    for (const bad of ['', '  \n', 'null', '[]', '7', '{}{}']) {
      fs.writeFileSync(legacyStore, bad);
      const r = memo(A, extra);
      expect([bad, r.status, r.stdout]).toEqual([bad, 2, '']);
    }
    fs.rmSync(legacyStore);
    for (const value of [false, null, 7, 'none', 'Read-Only']) {
      fs.writeFileSync(policyFile(), JSON.stringify({ _schema_version: 2, 'github.com/acme/client-a': value }));
      expect([value, memo(A).status]).toEqual([value, 2]);
    }
    fs.writeFileSync(policyFile(), JSON.stringify({ _schema_version: 2, 'github.com/acme/client-a': false }));
    fs.writeFileSync(legacyStore, JSON.stringify({ 'github.com/acme/client-a': 'read-only', _memorable_recall: { 'github.com/acme/client-a': 'allow' } }));
    expect(memo(A, extra).status).toBe(2);
  });

  test('review hardening: a dangling symlink or an unsearchable directory is never read as no store', () => {
    fs.symlinkSync(path.join(tmpHome, 'missing.json'), policyFile());
    expect(memo(A).status).toBe(2);
    fs.rmSync(policyFile());
    const legacy = path.join(tmpHome, 'legacy');
    fs.mkdirSync(legacy);
    fs.symlinkSync(path.join(tmpHome, 'missing.json'), path.join(legacy, 'gbrain-repo-policy.json'));
    expect(memo(A, { GSTACK_TEST_LEGACY_ROOT: legacy }).status).toBe(2);
    fs.rmSync(path.join(legacy, 'gbrain-repo-policy.json'));
    if (!canRevokeReads()) return;
    fs.writeFileSync(path.join(legacy, 'gbrain-repo-policy.json'), JSON.stringify({ 'github.com/acme/client-a': 'deny' }));
    fs.chmodSync(legacy, 0o600);
    try {
      expect(memo(A, { GSTACK_TEST_LEGACY_ROOT: legacy }).status).toBe(2);
    } finally {
      fs.chmodSync(legacy, 0o700);
    }
    const nested = path.join(tmpHome, 'ancestor', 'nested');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, 'gbrain-repo-policy.json'), JSON.stringify({ 'github.com/acme/client-a': 'deny' }));
    fs.chmodSync(path.join(tmpHome, 'ancestor'), 0o600);
    try {
      const r = memo(A, { GSTACK_TEST_LEGACY_ROOT: nested });
      expect([r.status, r.stdout]).toEqual([2, '']);
      expect(r.stderr).toContain('not a searchable directory');
    } finally {
      fs.chmodSync(path.join(tmpHome, 'ancestor'), 0o700);
    }
    const absentUnder = path.join(tmpHome, 'no', 'such', 'root');
    expect(memo(A, { GSTACK_TEST_LEGACY_ROOT: absentUnder }).stdout).toBe('unset\toff');
  });

  test('review hardening: the lookup never writes: a schema-less store is not migrated or rewritten', () => {
    const legacyShape = JSON.stringify({ 'github.com/acme/client-a': 'read-only', 'github.com/acme/old': 'allow', _memorable_recall: { 'github.com/acme/client-a': 'allow' } });
    fs.writeFileSync(policyFile(), legacyShape);
    expect(memo(A).stdout).toBe('read-only\tallow');
    expect(memo('https://github.com/acme/old').stdout).toBe('read-write\toff');
    expect(fs.readFileSync(policyFile(), 'utf-8')).toBe(legacyShape);
  });

  test('the two metadata keys are never stored as remotes; the _unattributed sentinel still is', () => {
    const r = run(['set', '_memorable_recall', 'read-write']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('reserved key');
    expect(run(['set', '_schema_version', 'deny']).status).toBe(2);
    expect(run(['set', '_unattributed', 'deny']).status).toBe(0);
    expect(run(['list']).stdout).toBe('_unattributed\tdeny');
  });
});
