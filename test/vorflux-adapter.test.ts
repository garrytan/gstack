/**
 * Deterministic unit tests for the Vorflux sandbox adapter (vorflux/) and
 * host-aware GSTACK_HOST=vorflux PR coordination-comment guards across
 * lib/vorflux-guard.ts, bin/gstack-post, and bin/gstack-ship-queue.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { brokenLinks } from '../lib/doc-links';
import { EXIT as POST_EXIT, runPost, type PostEnv } from '../lib/gstack-post';
import {
  extractCoordinationLines,
  guardShipQueueGhArgs,
  guardVorfluxComment,
  isVorfluxHost,
  wrapShipQueueGh,
  type VorfluxCoordEvent,
} from '../lib/vorflux-guard';

const ROOT = path.resolve(import.meta.dir, '..');
const INSTALL_SH = path.join(ROOT, 'vorflux', 'install.sh');
const POST_BIN = path.join(ROOT, 'bin', 'gstack-post');
const QUEUE_BIN = path.join(ROOT, 'bin', 'gstack-ship-queue');
const CHECK_DOC_LINKS = path.join(ROOT, 'scripts', 'check-doc-links.ts');

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function parseVorfluxEvent(stdout: string): VorfluxCoordEvent | null {
  const line = stdout.split('\n').find((l) => l.startsWith('VORFLUX_COORD_EVENT: '));
  if (!line) return null;
  return JSON.parse(line.slice('VORFLUX_COORD_EVENT: '.length)) as VorfluxCoordEvent;
}

function makeFakePostEnv(opts: {
  files: Record<string, string>;
  hostEnv?: NodeJS.ProcessEnv;
  hostPublish?: PostEnv['hostPublish'];
  visibility?: 'PUBLIC' | 'PRIVATE';
}) {
  const ghCalls: Array<{ cmd: string; args: string[]; input?: string }> = [];
  let stdout = '';
  let stderr = '';
  const env: PostEnv = {
    run(cmd, args, input) {
      if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
        return { status: 0, stdout: 'https://github.com/acme/widget.git\n', stderr: '' };
      }
      if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
        return { status: 1, stdout: '', stderr: '' };
      }
      if (cmd === 'git' && args[0] === 'config' && args[1] === 'user.email') {
        return { status: 0, stdout: 'dev@example.com\n', stderr: '' };
      }
      if (cmd === 'gstack-config') {
        return { status: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'gh' && args[0] === 'repo' && args[1] === 'view') {
        if (args.includes('nameWithOwner,url')) {
          return {
            status: 0,
            stdout: JSON.stringify({ nameWithOwner: 'acme/widget', url: 'https://github.com/acme/widget' }),
            stderr: '',
          };
        }
        return { status: 0, stdout: `${opts.visibility ?? 'PRIVATE'}\n`, stderr: '' };
      }
      ghCalls.push({ cmd, args, input });
      return { status: 0, stdout: 'https://github.com/acme/widget/pull/42#issuecomment-1\n', stderr: '' };
    },
    readFile(p) {
      if (!(p in opts.files)) throw new Error(`ENOENT: ${p}`);
      return opts.files[p]!;
    },
    out(t) { stdout += t; },
    err(t) { stderr += t; },
    hostEnv: opts.hostEnv,
    hostPublish: opts.hostPublish,
  };
  return { env, ghCalls, getStdout: () => stdout, getStderr: () => stderr };
}

describe('lib/vorflux-guard: host detection and coordination parsing', () => {
  test('isVorfluxHost detects explicit GSTACK_HOST=vorflux and ambient Vorflux markers', () => {
    expect(isVorfluxHost({ GSTACK_HOST: 'vorflux' })).toBe(true);
    expect(isVorfluxHost({ GSTACK_HOST: '  VORFLUX  ' })).toBe(true);
    expect(isVorfluxHost({ GSTACK_HOST: 'vorflux', GSTACK_CAPY: '1' })).toBe(true);
    expect(isVorfluxHost({ VORFLUX_SANDBOX: '1' })).toBe(true);
    expect(isVorfluxHost({ VORFLUX_SANDBOX_ID: 'sbx-123' })).toBe(true);
    expect(isVorfluxHost({ VORFLUX_SESSION_ID: 'sess-9' })).toBe(true);
    expect(isVorfluxHost({ VORFLUX_API_URL: 'https://api.example.com' })).toBe(true);
    expect(isVorfluxHost({ VORFLUX_HOST: 'true' })).toBe(true);
  });

  test('isVorfluxHost returns false for non-Vorflux hosts and explicit overrides', () => {
    expect(isVorfluxHost({})).toBe(false);
    expect(isVorfluxHost({ GSTACK_HOST: 'capy', VORFLUX_SANDBOX: '1' })).toBe(false);
    expect(isVorfluxHost({ GSTACK_HOST: 'claude', VORFLUX_SANDBOX_ID: 'sbx-1' })).toBe(false);
    expect(isVorfluxHost({ GSTACK_CAPY: '1', VORFLUX_SANDBOX: '1' })).toBe(false);
    expect(isVorfluxHost({ VORFLUX_SANDBOX: '0' })).toBe(false);
    expect(isVorfluxHost({ VORFLUX_SANDBOX: 'false' })).toBe(false);
    expect(isVorfluxHost({ VORFLUX_HOST: 'off' })).toBe(false);
  });

  test('extractCoordinationLines matches queue/hold/question lines and ignores fenced code', () => {
    const body = [
      'Review summary:',
      'queue: ready for slot 2',
      '- **hold:** waiting on database migration',
      '> question: should we keep the legacy flag?',
      'queue:ready',
      'question:proceed?',
      '## queue: land after CI',
      '### hold: waiting on review',
      '+ queue: bullet plus form',
      '```x`y',
      'hold: after invalid backtick info string',
      '\t```ts',
      'queue: after tab-indented code line',
      '```ts',
      'const cfg = {',
      '  queue: [],',
      '  hold: true,',
      '  question: "ignored inside fence",',
      '};',
      '```',
      '    queue: ignored indented code block',
      'Normal prose mentioning hold logic and queue depth.',
    ].join('\n');

    expect(extractCoordinationLines(body)).toEqual([
      { kind: 'queue', line: 2, text: 'queue: ready for slot 2', detail: 'ready for slot 2' },
      { kind: 'hold', line: 3, text: '- **hold:** waiting on database migration', detail: 'waiting on database migration' },
      { kind: 'question', line: 4, text: '> question: should we keep the legacy flag?', detail: 'should we keep the legacy flag?' },
      { kind: 'queue', line: 5, text: 'queue:ready', detail: 'ready' },
      { kind: 'question', line: 6, text: 'question:proceed?', detail: 'proceed?' },
      { kind: 'queue', line: 7, text: '## queue: land after CI', detail: 'land after CI' },
      { kind: 'hold', line: 8, text: '### hold: waiting on review', detail: 'waiting on review' },
      { kind: 'queue', line: 9, text: '+ queue: bullet plus form', detail: 'bullet plus form' },
      { kind: 'hold', line: 11, text: 'hold: after invalid backtick info string', detail: 'after invalid backtick info string' },
      { kind: 'queue', line: 13, text: 'queue: after tab-indented code line', detail: 'after tab-indented code line' },
    ]);
  });

  test('guardVorfluxComment emits structured VORFLUX_COORD_EVENT JSON and concise guidance', () => {
    const res = guardVorfluxComment({
      source: 'gstack-post',
      op: 'pr-comment',
      target: '99',
      repo: 'acme/widget',
      body: 'hold: waiting on upstream release',
      env: { GSTACK_HOST: 'vorflux' },
    });
    expect(res.refused).toBe(true);
    if (!res.refused) return;
    expect(res.event).toEqual({
      schema_version: 1,
      host: 'vorflux',
      source: 'gstack-post',
      op: 'pr-comment',
      target: '99',
      repo: 'acme/widget',
      kinds: ['hold'],
      lines: [{ kind: 'hold', line: 1, detail: 'waiting on upstream release' }],
      body: 'hold: waiting on upstream release',
      action: 'route_via_host_api',
    });
    expect(parseVorfluxEvent(res.stdout)).toEqual(res.event);
    expect(res.stderr).toContain('GSTACK_HOST=vorflux');
    expect(res.stderr).toContain('VORFLUX_COORD_EVENT');
  });
});

describe('gstack-post & gstack-ship-queue Vorflux coordination guard (in-process)', () => {
  for (const [kind, text] of [
    ['queue', 'queue: ready for merge at abcdef123456'],
    ['hold', 'hold: blocked until schema lands'],
    ['question', 'question: keep backwards-compatible flag?'],
  ] as const) {
    test(`runPost refuses ${kind}: pr-comment under GSTACK_HOST=vorflux without invoking gh`, () => {
      const fx = makeFakePostEnv({
        files: { 'comment.md': `${text}\n` },
        hostEnv: { GSTACK_HOST: 'vorflux' },
      });
      const rc = runPost(['pr-comment', '42', '--body-file', 'comment.md'], fx.env);
      expect(rc).toBe(POST_EXIT.refused);
      expect(fx.ghCalls).toEqual([]);
      const event = parseVorfluxEvent(fx.getStdout());
      expect(event).not.toBeNull();
      expect(event?.host).toBe('vorflux');
      expect(event?.source).toBe('gstack-post');
      expect(event?.op).toBe('pr-comment');
      expect(event?.target).toBe('42');
      expect(event?.repo).toBe('acme/widget');
      expect(event?.kinds).toEqual([kind]);
      expect(event?.action).toBe('route_via_host_api');
      expect(fx.getStderr()).toContain('refused pr-comment on #42');
    });
  }

  test('runPost refuses coordination comments when VORFLUX_SANDBOX_ID is set', () => {
    const fx = makeFakePostEnv({
      files: { 'c.md': 'queue: ready\n' },
      hostEnv: { VORFLUX_SANDBOX_ID: 'vf-99' },
    });
    const rc = runPost(['issue-comment', '17', '--body-file', 'c.md'], fx.env);
    expect(rc).toBe(POST_EXIT.refused);
    expect(fx.ghCalls).toEqual([]);
    expect(parseVorfluxEvent(fx.getStdout())?.op).toBe('issue-comment');
  });

  test('runPost preserves reply --to comment id and resolves fork destination repo via gh repo view', () => {
    const fx = makeFakePostEnv({
      files: { 'r.md': 'question:proceed?\n' },
      hostEnv: { GSTACK_HOST: 'vorflux' },
    });
    const origRun = fx.env.run;
    fx.env.run = (cmd, args, input) => {
      if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
        return { status: 0, stdout: 'https://github.com/fork-user/widget.git\n', stderr: '' };
      }
      if (cmd === 'gh' && args[0] === 'repo' && args[1] === 'view' && args.includes('nameWithOwner,url')) {
        return {
          status: 0,
          stdout: JSON.stringify({ nameWithOwner: 'upstream-org/widget', url: 'https://github.com/upstream-org/widget' }),
          stderr: '',
        };
      }
      return origRun(cmd, args, input);
    };
    const rc = runPost(['reply', '42', '--to', '991', '--body-file', 'r.md'], fx.env);
    expect(rc).toBe(POST_EXIT.refused);
    expect(fx.ghCalls).toEqual([]);
    expect(parseVorfluxEvent(fx.getStdout())).toMatchObject({
      host: 'vorflux',
      source: 'gstack-post',
      op: 'reply',
      target: '42',
      to: '991',
      repo: 'upstream-org/widget',
      kinds: ['question'],
    });
  });

  test('runPost fails closed (exit 3) under Vorflux when gh repo view fails', () => {
    const fx = makeFakePostEnv({
      files: { 'c.md': 'queue: ready\n' },
      hostEnv: { GSTACK_HOST: 'vorflux' },
    });
    const origRun = fx.env.run;
    fx.env.run = (cmd, args, input) => {
      if (cmd === 'gh' && args[0] === 'repo' && args[1] === 'view' && args.includes('nameWithOwner,url')) {
        return { status: 1, stdout: '', stderr: 'not logged in\n' };
      }
      return origRun(cmd, args, input);
    };
    const rc = runPost(['pr-comment', '42', '--body-file', 'c.md'], fx.env);
    expect(rc).toBe(POST_EXIT.cliFailed);
    expect(fx.ghCalls).toEqual([]);
    expect(fx.getStdout()).not.toContain('VORFLUX_COORD_EVENT:');
    expect(fx.getStderr()).toContain('cannot resolve the repository');
  });

  test('runPost refuses secrets BEFORE emitting VORFLUX_COORD_EVENT (no secret echo)', () => {
    const sampleKey = ['AKIA', '12345678', '90ABCDEF'].join('');
    const fx = makeFakePostEnv({
      files: { 'c.md': `queue: ready key=${sampleKey}\n` },
      hostEnv: { GSTACK_HOST: 'vorflux' },
      visibility: 'PUBLIC',
    });
    const rc = runPost(['pr-comment', '42', '--body-file', 'c.md'], fx.env);
    expect(rc).toBe(POST_EXIT.refused);
    expect(fx.ghCalls).toEqual([]);
    expect(fx.getStdout()).toContain('HIGH RULE:');
    expect(fx.getStdout()).not.toContain('VORFLUX_COORD_EVENT:');
    expect(fx.getStdout()).not.toContain(sampleKey);
  });

  test('runPost allows non-coordination pr-body and leaves non-Vorflux paths unchanged', () => {
    const bodyFx = makeFakePostEnv({
      files: { 'body.md': 'Summary of changes.\n\n## Details\n\nAll checks pass.\n' },
      hostEnv: { GSTACK_HOST: 'vorflux' },
    });
    const bodyRc = runPost(['pr-body', '42', '--replace', '--body-file', 'body.md'], bodyFx.env);
    expect(bodyRc).toBe(POST_EXIT.posted);
    expect(bodyFx.ghCalls.some((c) => c.cmd === 'gh' && c.args[0] === 'pr' && c.args[1] === 'edit')).toBe(true);

    for (const hostEnv of [{}, { GSTACK_HOST: 'claude' }, { GSTACK_HOST: 'capy' }] as NodeJS.ProcessEnv[]) {
      const normalFx = makeFakePostEnv({
        files: { 'c.md': 'queue: ready for merge\n' },
        hostEnv,
      });
      const rc = runPost(['pr-comment', '42', '--body-file', 'c.md'], normalFx.env);
      expect(rc).toBe(POST_EXIT.posted);
      expect(normalFx.ghCalls).toHaveLength(1);
      expect(normalFx.ghCalls[0]!.args).toEqual(['pr', 'comment', '42', '--body-file=-']);
      expect(normalFx.getStdout()).not.toContain('VORFLUX_COORD_EVENT:');
    }
  });

  test('wrapShipQueueGh refuses gh pr/issue comment under Vorflux while keeping reads and non-Vorflux intact', () => {
    const calls: string[][] = [];
    let out = '';
    let err = '';
    const inner = (args: string[]) => {
      calls.push(args);
      return { ok: true, out: 'ok', err: '' };
    };

    const vfGh = wrapShipQueueGh(inner, {
      env: { GSTACK_HOST: 'vorflux' },
      stdout: (s) => { out += s; },
      stderr: (s) => { err += s; },
    });

    // Read calls pass through untouched
    expect(vfGh(['pr', 'view', '42', '--json', 'headRefOid']).ok).toBe(true);
    expect(calls).toHaveLength(1);

    // Coordination pr comment is refused and never reaches inner gh
    const refused = vfGh(['-R', 'acme/widget', 'pr', 'comment', '42', '--body', 'queue: frozen in wave']);
    expect(refused.ok).toBe(false);
    expect(calls).toHaveLength(1);
    const event = parseVorfluxEvent(out);
    expect(event).toMatchObject({
      schema_version: 1,
      host: 'vorflux',
      source: 'gstack-ship-queue',
      op: 'pr-comment',
      target: '42',
      repo: 'acme/widget',
      kinds: ['queue'],
      action: 'route_via_host_api',
    });
    expect(err).toContain('gstack-ship-queue: refused pr-comment on #42');

    // Non-Vorflux passes pr comment through untouched
    const normalCalls: string[][] = [];
    const plainGh = wrapShipQueueGh((a) => { normalCalls.push(a); return { ok: true, out: '', err: '' }; }, { env: {} });
    expect(plainGh(['pr', 'comment', '42', '--body', 'queue: frozen in wave']).ok).toBe(true);
    expect(normalCalls).toEqual([['pr', 'comment', '42', '--body', 'queue: frozen in wave']]);
    expect(guardShipQueueGhArgs(['pr', 'comment', '42', '--body', 'hold: wait'], { GSTACK_HOST: 'claude' }).refused).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('bin/gstack-post and bin/gstack-ship-queue CLI subprocesses (POSIX)', () => {
  function setupStubRepo() {
    const dir = makeTmp('vorflux-cli-');
    const repo = path.join(dir, 'repo');
    const stubs = path.join(dir, 'bin');
    const state = path.join(dir, 'state');
    const log = path.join(dir, 'gh.log');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(stubs, { recursive: true });
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(log, '');

    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    spawnSync('git', ['init', '-b', 'main'], { cwd: repo, env: gitEnv, timeout: 15_000 });
    spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/widget.git'], { cwd: repo, env: gitEnv, timeout: 15_000 });
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    spawnSync('git', ['add', 'README.md'], { cwd: repo, env: gitEnv, timeout: 15_000 });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: repo, env: gitEnv, timeout: 15_000 });

    const ghPath = path.join(stubs, 'gh');
    fs.writeFileSync(
      ghPath,
      [
        '#!/usr/bin/env sh',
        "printf '%s\\n' \"$*\" >> \"$GH_LOG\"",
        'case "$1 $2" in',
        '  "repo view")',
        '    case "$*" in',
        '      *nameWithOwner*) echo \'{"nameWithOwner":"acme/widget","url":"https://github.com/acme/widget"}\' ;;',
        '      *) echo "PRIVATE" ;;',
        '    esac',
        '    ;;',
        '  *) echo "https://github.com/acme/widget/pull/42#issuecomment-1" ;;',
        'esac',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    return { dir, repo, stubs, state, log };
  }

  test('bin/gstack-post refuses queue:/hold:/question: under GSTACK_HOST=vorflux and allows them when unset', () => {
    const fx = setupStubRepo();
    const bodyFile = path.join(fx.dir, 'coord.md');
    fs.writeFileSync(bodyFile, 'question: should we split this migration?\n');

    const baseEnv: Record<string, string> = {
      ...process.env as Record<string, string>,
      PATH: `${fx.stubs}:${process.env.PATH ?? ''}`,
      GH_LOG: fx.log,
      GSTACK_STATE_ROOT: fx.state,
      GSTACK_HOME: fx.state,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    };
    delete baseEnv.GSTACK_CAPY;
    delete baseEnv.GSTACK_HOST;
    delete baseEnv.VORFLUX_SANDBOX;
    delete baseEnv.VORFLUX_SANDBOX_ID;
    delete baseEnv.VORFLUX_SESSION_ID;
    delete baseEnv.VORFLUX_API_URL;
    delete baseEnv.VORFLUX_HOST;

    const refused = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), POST_BIN, 'pr-comment', '42', '--body-file', bodyFile],
      { cwd: fx.repo, encoding: 'utf8', timeout: 30_000, env: { ...baseEnv, GSTACK_HOST: 'vorflux' } },
    );
    expect(refused.status).toBe(POST_EXIT.refused);
    expect(parseVorfluxEvent(refused.stdout)).toMatchObject({
      host: 'vorflux',
      source: 'gstack-post',
      op: 'pr-comment',
      target: '42',
      kinds: ['question'],
      action: 'route_via_host_api',
    });
    expect(refused.stderr).toContain('GSTACK_HOST=vorflux');
    expect(fs.readFileSync(fx.log, 'utf8')).not.toContain('pr comment');

    // Capy (GSTACK_CAPY=1 without GSTACK_HOST=vorflux) still hands off via HOST_PUBLISH
    const capyRes = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), POST_BIN, 'pr-comment', '42', '--body-file', bodyFile],
      { cwd: fx.repo, encoding: 'utf8', timeout: 30_000, env: { ...baseEnv, GSTACK_CAPY: '1' } },
    );
    expect(capyRes.status).toBe(POST_EXIT.posted);
    expect(capyRes.stdout).toContain('HOST_PUBLISH: pr-comment 42');
    expect(capyRes.stdout).not.toContain('VORFLUX_COORD_EVENT:');
    expect(fs.readFileSync(fx.log, 'utf8')).not.toContain('pr comment');

    // Non-Vorflux posts via gh unchanged
    const allowed = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), POST_BIN, 'pr-comment', '42', '--body-file', bodyFile],
      { cwd: fx.repo, encoding: 'utf8', timeout: 30_000, env: baseEnv },
    );
    expect(allowed.status).toBe(POST_EXIT.posted);
    expect(allowed.stdout).not.toContain('VORFLUX_COORD_EVENT:');
    expect(fs.readFileSync(fx.log, 'utf8')).toContain('pr comment 42');
  });

  test('bin/gstack-ship-queue --help runs cleanly under GSTACK_HOST=vorflux', () => {
    const res = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), QUEUE_BIN, '--help'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000, env: { ...process.env, GSTACK_HOST: 'vorflux' } },
    );
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('gstack-ship-queue');
  });
});

describe.skipIf(process.platform === 'win32')('vorflux/install.sh (POSIX)', () => {
  function initOriginAndClone(opts: { packageBun?: string; bunVersionFile?: string; commitEpoch?: number } = {}) {
    const dir = makeTmp('vorflux-install-');
    const origin = path.join(dir, 'origin.git');
    const seed = path.join(dir, 'seed');
    const checkout = path.join(dir, 'gstack');
    const ts = opts.commitEpoch ?? 1_700_000_000;
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Bot',
      GIT_AUTHOR_EMAIL: 'bot@example.com',
      GIT_COMMITTER_NAME: 'Test Bot',
      GIT_COMMITTER_EMAIL: 'bot@example.com',
      GIT_AUTHOR_DATE: `${ts} +0000`,
      GIT_COMMITTER_DATE: `${ts} +0000`,
    };

    spawnSync('git', ['init', '--bare', '-b', 'main', origin], { env: gitEnv, timeout: 15_000 });
    spawnSync('git', ['clone', '--quiet', origin, seed], { env: gitEnv, timeout: 15_000 });
    spawnSync('git', ['checkout', '-B', 'main'], { cwd: seed, env: gitEnv, timeout: 15_000 });
    fs.writeFileSync(
      path.join(seed, 'package.json'),
      JSON.stringify({ name: 'gstack-fixture', engines: { bun: opts.packageBun ?? '>=1.4.2' } }, null, 2) + '\n',
    );
    if (opts.bunVersionFile) {
      fs.writeFileSync(path.join(seed, '.bun-version'), `${opts.bunVersionFile}\n`);
    }
    spawnSync('git', ['add', '-A'], { cwd: seed, env: gitEnv, timeout: 15_000 });
    spawnSync('git', ['commit', '-m', 'seed'], { cwd: seed, env: gitEnv, timeout: 15_000 });
    spawnSync('git', ['push', '--quiet', 'origin', 'main'], { cwd: seed, env: gitEnv, timeout: 15_000 });
    spawnSync('git', ['clone', '--quiet', '--single-branch', '--branch', 'main', origin, checkout], { env: gitEnv, timeout: 15_000 });
    return { dir, origin, seed, checkout, gitEnv };
  }

  function makeFakeBun(dir: string, version: string): string {
    const bin = path.join(dir, `bun-${version}`);
    fs.writeFileSync(bin, `#!/usr/bin/env sh
if [ "$1" = "--version" ]; then
  echo "${version}"
  exit 0
fi
exit 1
`, { mode: 0o755 });
    return bin;
  }

  function runInstall(args: string[], extraEnv: Record<string, string> = {}) {
    return spawnSync('sh', [INSTALL_SH, ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, ...extraEnv },
    });
  }

  test('passes POSIX sh -n syntax check and is executable', () => {
    const mode = fs.statSync(INSTALL_SH).mode;
    expect(mode & 0o111).toBeGreaterThan(0);
    const syntax = spawnSync('sh', ['-n', INSTALL_SH], { encoding: 'utf8', timeout: 15_000 });
    expect(syntax.status).toBe(0);
  });

  test('--dry-run on missing checkout prints clone plan and env exports without creating directory', () => {
    const dir = makeTmp('vorflux-dry-');
    const target = path.join(dir, 'missing-gstack');
    const res = runInstall(['--dry-run', '--dir', target, '--repo', 'https://example.invalid/gstack.git']);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('DRY_RUN: git clone --single-branch --branch main https://example.invalid/gstack.git');
    expect(res.stdout).toContain('export GSTACK_HOST=vorflux');
    expect(res.stdout).toContain('export GSTACK_PREGATE_CI_CARRY=1');
    expect(res.stdout).toContain('VORFLUX_INSTALL: dry-run');
    expect(fs.existsSync(target)).toBe(false);
  });

  test('refuses dirty checkout cleanly without modifying dirty files', () => {
    const fx = initOriginAndClone();
    const dirtyFile = path.join(fx.checkout, 'uncommitted.txt');
    fs.writeFileSync(dirtyFile, 'keep me\n');

    const dry = runInstall(['--dry-run', '--dir', fx.checkout, '--repo', fx.origin]);
    expect(dry.status).toBe(1);
    expect(dry.stderr).toContain('dirty checkout');

    const live = runInstall(['--dir', fx.checkout, '--repo', fx.origin]);
    expect(live.status).toBe(1);
    expect(live.stderr).toContain('dirty checkout');
    expect(fs.readFileSync(dirtyFile, 'utf8')).toBe('keep me\n');
  });

  test('refuses diverged checkout cleanly without overwriting local commits', () => {
    const fx = initOriginAndClone();
    fs.writeFileSync(path.join(fx.checkout, 'local.txt'), 'local work\n');
    spawnSync('git', ['add', 'local.txt'], { cwd: fx.checkout, env: fx.gitEnv, timeout: 15_000 });
    spawnSync('git', ['commit', '-m', 'local commit'], { cwd: fx.checkout, env: fx.gitEnv, timeout: 15_000 });
    const headBefore = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: fx.checkout, encoding: 'utf8', timeout: 15_000 }).stdout.trim();

    const res = runInstall(['--dir', fx.checkout, '--repo', fx.origin]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('refused: checkout');
    const headAfter = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: fx.checkout, encoding: 'utf8', timeout: 15_000 }).stdout.trim();
    expect(headAfter).toBe(headBefore);
  });

  test('auto-fast-forwards stale (>24h old) checkout to origin/main and --check detects staleness first', () => {
    const oldEpoch = 1_700_000_000;
    const nowEpoch = oldEpoch + 100_000; // > 86400s (24h)
    const fx = initOriginAndClone({ commitEpoch: oldEpoch });

    // Advance origin/main with a new commit
    fs.writeFileSync(path.join(fx.seed, 'update.txt'), 'upstream update\n');
    spawnSync('git', ['add', 'update.txt'], { cwd: fx.seed, env: fx.gitEnv, timeout: 15_000 });
    spawnSync('git', ['commit', '-m', 'upstream commit'], { cwd: fx.seed, env: fx.gitEnv, timeout: 15_000 });
    spawnSync('git', ['push', '--quiet', 'origin', 'main'], { cwd: fx.seed, env: fx.gitEnv, timeout: 15_000 });
    const upstreamHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: fx.seed, encoding: 'utf8', timeout: 15_000 }).stdout.trim();

    // --check reports stale without mutating
    const checkBefore = runInstall(['--check', '--dir', fx.checkout, '--repo', fx.origin], { VORFLUX_NOW_EPOCH: String(nowEpoch) });
    expect(checkBefore.status).toBe(1);
    expect(checkBefore.stdout).toContain('GIT: stale');

    // Live install auto-fast-forwards cleanly
    const updated = runInstall(['--dir', fx.checkout, '--repo', fx.origin], { VORFLUX_NOW_EPOCH: String(nowEpoch) });
    expect(updated.status).toBe(0);
    expect(updated.stdout).toContain('GIT: fast-forwarded');
    expect(updated.stdout).toContain('auto-refreshing checkout');
    expect(updated.stdout).toContain('VORFLUX_INSTALL: ok');
    const checkoutHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: fx.checkout, encoding: 'utf8', timeout: 15_000 }).stdout.trim();
    expect(checkoutHead).toBe(upstreamHead);
  });

  test('Bun version check detects stale 1.3.x Bun in --check/--dry-run and upgrades safely in install mode', () => {
    const fx = initOriginAndClone({ packageBun: '>=1.4.2', bunVersionFile: '1.4.4' });
    const fakeBin = makeFakeBun(fx.dir, '1.3.14');
    const upgradedMarker = path.join(fx.dir, 'upgraded-bun');

    const freshEpoch = String(1_700_000_000 + 100);

    // --check fails on stale 1.3.14 < 1.4.4
    const staleCheck = runInstall(['--check', '--dir', fx.checkout, '--repo', fx.origin], {
      GSTACK_BUN_BIN: fakeBin,
      VORFLUX_NOW_EPOCH: freshEpoch,
    });
    expect(staleCheck.status).toBe(1);
    expect(staleCheck.stdout).toContain('BUN: stale (found 1.3.14, require >=1.4.4');

    // --dry-run reports planned upgrade without executing it
    const dry = runInstall(['--dry-run', '--dir', fx.checkout, '--repo', fx.origin], {
      GSTACK_BUN_BIN: fakeBin,
      GSTACK_BUN_UPGRADE_CMD: `touch "${upgradedMarker}"`,
      VORFLUX_NOW_EPOCH: freshEpoch,
    });
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain('DRY_RUN: bun 1.3.14 < 1.4.4; would upgrade via:');
    expect(fs.existsSync(upgradedMarker)).toBe(false);

    // Live install runs upgrade command and verifies upgraded Bun version
    const upgradeCmd = `cat > "${fakeBin}" <<'EOF'
#!/usr/bin/env sh
if [ "$1" = "--version" ]; then echo "1.4.4"; exit 0; fi
exit 0
EOF
chmod +x "${fakeBin}"`;
    const upgraded = runInstall(['--dir', fx.checkout, '--repo', fx.origin], {
      GSTACK_BUN_BIN: fakeBin,
      GSTACK_BUN_UPGRADE_CMD: upgradeCmd,
      VORFLUX_NOW_EPOCH: freshEpoch,
    });
    expect(upgraded.status).toBe(0);
    expect(upgraded.stdout).toContain('BUN: upgraded (1.4.4 >= 1.4.4');
    expect(upgraded.stdout).toContain('VORFLUX_INSTALL: ok');
  });

  test('--env prepends upgraded Bun directory to PATH when a stale Bun sits earlier on PATH', () => {
    const fx = initOriginAndClone({ packageBun: '>=1.4.2' });
    const staleDir = path.join(fx.dir, 'sysbin');
    const homeDir = path.join(fx.dir, 'home');
    const upgradedDir = path.join(homeDir, '.bun', 'bin');
    fs.mkdirSync(staleDir, { recursive: true });
    fs.mkdirSync(upgradedDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, 'bun'), '#!/usr/bin/env sh\n[ "$1" = "--version" ] && { echo "1.3.14"; exit 0; }\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(path.join(upgradedDir, 'bun'), '#!/usr/bin/env sh\n[ "$1" = "--version" ] && { echo "1.4.4"; exit 0; }\nexit 1\n', { mode: 0o755 });

    const envRes = runInstall(['--env', '--dir', fx.checkout], {
      HOME: homeDir,
      PATH: `${staleDir}:${process.env.PATH ?? ''}`,
      GSTACK_BUN_BIN: '',
    });
    expect(envRes.status).toBe(0);
    expect(envRes.stdout).toContain(`export PATH='${upgradedDir}':"$PATH"`);
    expect(envRes.stdout).toContain('export GSTACK_HOST=vorflux');
    expect(envRes.stdout).toContain('export GSTACK_PREGATE_CI_CARRY=1');
  });

  test('resolves setup-installed gstack-bun/<version>/bun layout via GSTACK_BUN_TOOL_ROOT when stale Bun is earlier on PATH', () => {
    const fx = initOriginAndClone({ packageBun: '>=1.4.2' });
    const staleDir = path.join(fx.dir, 'sysbin');
    const homeDir = path.join(fx.dir, 'home');
    const toolRoot = path.join(fx.dir, 'custom-gstack-bun');
    const versionDir = path.join(toolRoot, '1.4.4');
    fs.mkdirSync(staleDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(versionDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, 'bun'), '#!/usr/bin/env sh\n[ "$1" = "--version" ] && { echo "1.3.14"; exit 0; }\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(path.join(versionDir, 'bun'), '#!/usr/bin/env sh\n[ "$1" = "--version" ] && { echo "1.4.4"; exit 0; }\nexit 1\n', { mode: 0o755 });

    const checkRes = runInstall(['--check', '--dir', fx.checkout, '--repo', fx.origin], {
      HOME: homeDir,
      PATH: `${staleDir}:${process.env.PATH ?? ''}`,
      GSTACK_BUN_BIN: '',
      GSTACK_BUN_TOOL_ROOT: toolRoot,
      VORFLUX_NOW_EPOCH: String(1_700_000_000 + 100),
    });
    expect(checkRes.status).toBe(0);
    expect(checkRes.stdout).toContain(`BUN: ok (1.4.4 >= 1.4.2 at ${path.join(versionDir, 'bun')})`);
    expect(checkRes.stdout).toContain(`export PATH='${versionDir}':"$PATH"`);
  });

  test('refuses subdirectory of an enclosing repo and mismatched origin, records freshness on fresh clone, and quotes apostrophes in PATH', () => {
    const fx = initOriginAndClone({ commitEpoch: 1_700_000_000 });
    const sub = path.join(fx.checkout, 'nested');
    fs.mkdirSync(sub, { recursive: true });

    // Refuses subdirectory inside an enclosing checkout
    const subRes = runInstall(['--dry-run', '--dir', sub, '--repo', fx.origin]);
    expect(subRes.status).toBe(1);
    expect(subRes.stderr).toContain('enclosing git checkout');

    // Refuses mismatched origin remote
    const mismatchRes = runInstall(['--dry-run', '--dir', fx.checkout, '--repo', 'https://example.invalid/other/repo.git']);
    expect(mismatchRes.status).toBe(1);
    expect(mismatchRes.stderr).toContain('expected');

    // Fresh clone of an older commit immediately passes --check
    const freshTarget = path.join(fx.dir, 'fresh-clone');
    const cloned = runInstall(['--dir', freshTarget, '--repo', fx.origin]);
    expect(cloned.status).toBe(0);
    expect(cloned.stdout).toContain('GIT: cloned');
    const postCheck = runInstall(['--check', '--dir', freshTarget, '--repo', fx.origin]);
    expect(postCheck.status).toBe(0);
    expect(postCheck.stdout).toContain('VORFLUX_INSTALL: ok');

    // Round-trip eval of --env with an apostrophe in the Bun path
    const staleDir = path.join(fx.dir, 'sysbin');
    const apostropheRoot = path.join(fx.dir, "O'Brien", 'gstack-bun');
    const versionDir = path.join(apostropheRoot, '1.4.4');
    fs.mkdirSync(staleDir, { recursive: true });
    fs.mkdirSync(versionDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, 'bun'), '#!/usr/bin/env sh\n[ "$1" = "--version" ] && { echo "1.3.14"; exit 0; }\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(path.join(versionDir, 'bun'), '#!/usr/bin/env sh\n[ "$1" = "--version" ] && { echo "1.4.4"; exit 0; }\nexit 1\n', { mode: 0o755 });

    const roundTrip = spawnSync(
      'sh',
      ['-c', `eval "$(sh "${INSTALL_SH}" --env --dir "${fx.checkout}")" && bun --version`],
      {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 20_000,
        env: {
          ...process.env,
          HOME: path.join(fx.dir, 'empty-home'),
          PATH: `${staleDir}:${process.env.PATH ?? ''}`,
          GSTACK_BUN_BIN: '',
          GSTACK_BUN_TOOL_ROOT: apostropheRoot,
        },
      },
    );
    expect(roundTrip.status).toBe(0);
    expect(roundTrip.stdout.trim()).toBe('1.4.4');

    // Credential-bearing URLs never leak in mismatch, dry-run, or clone failures,
    // and compare equal to their credential-free canonical origin.
    const runGit = (cwd: string, args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 });
    const withCreds = (user: string, val: string, hostPath: string) => ['https://', user, ':', val, '@', hostPath].join('');
    const credCheckout = path.join(fx.dir, 'cred-checkout');
    fs.mkdirSync(credCheckout, { recursive: true });
    expect(runGit(credCheckout, ['init', '-q', '-b', 'main']).status).toBe(0);
    expect(runGit(credCheckout, ['config', 'user.email', 'test@example.com']).status).toBe(0);
    expect(runGit(credCheckout, ['config', 'user.name', 'Test User']).status).toBe(0);
    fs.writeFileSync(path.join(credCheckout, 'package.json'), JSON.stringify({ engines: { bun: '>=1.4.2' } }));
    expect(runGit(credCheckout, ['add', '.']).status).toBe(0);
    expect(runGit(credCheckout, ['commit', '-q', '-m', 'init']).status).toBe(0);
    expect(runGit(credCheckout, ['remote', 'add', 'origin', withCreds('x-access', 'redacted999', 'github.com/acme/other.git')]).status).toBe(0);

    const credMismatch = runInstall(['--check', '--dir', credCheckout, '--repo', withCreds('acct', 'val888', 'github.com/garrytan/gstack.git')]);
    expect(credMismatch.status).toBe(1);
    expect(credMismatch.stderr).not.toContain('redacted999');
    expect(credMismatch.stderr).not.toContain('x-access');
    expect(credMismatch.stderr).not.toContain('val888');
    expect(credMismatch.stderr).toContain('https://github.com/acme/other.git');
    expect(credMismatch.stderr).toContain('https://github.com/garrytan/gstack.git');

    const credDry = runInstall(['--dry-run', '--dir', path.join(fx.dir, 'no-such-dir'), '--repo', withCreds('bot', 'val777', 'github.com/garrytan/gstack.git')]);
    expect(credDry.status).toBe(0);
    expect(credDry.stdout).not.toContain('val777');
    expect(credDry.stdout).toContain('https://github.com/garrytan/gstack.git');

    // Same repo with credentials passes origin check, and missing origin/main fails --check unhealthy
    expect(runGit(credCheckout, ['remote', 'set-url', 'origin', withCreds('x-access', 'redacted999', 'github.com/garrytan/gstack.git')]).status).toBe(0);
    const missingRefCheck = runInstall(['--check', '--dir', credCheckout, '--repo', 'https://github.com/garrytan/gstack.git']);
    expect(missingRefCheck.status).toBe(1);
    expect(missingRefCheck.stdout).toContain('GIT: missing-remote-ref');
    expect(missingRefCheck.stdout + missingRefCheck.stderr).not.toContain('redacted999');
  });

  test('keeps existing >= floor Bun on PATH and never prepends older managed Bun 1.4.2 ahead of 1.4.4', () => {
    const fx = initOriginAndClone({ packageBun: '>=1.4.2' });
    const freshEpoch = String(1_700_000_000 + 100);
    const noBunPath = (process.env.PATH ?? '/usr/bin:/bin')
      .split(path.delimiter)
      .filter((d) => d && !fs.existsSync(path.join(d, 'bun')))
      .join(path.delimiter) || '/usr/bin:/bin';
    const writeBun = (dir: string, version: string) => {
      fs.mkdirSync(dir, { recursive: true });
      const bin = path.join(dir, 'bun');
      fs.writeFileSync(bin, `#!/usr/bin/env sh\n[ "$1" = "--version" ] && { echo "${version}"; exit 0; }\nexit 1\n`, { mode: 0o755 });
      return bin;
    };

    const sysBun144Dir = path.join(fx.dir, 'sys-144');
    const sysBun144 = writeBun(sysBun144Dir, '1.4.4');
    const homeDir = path.join(fx.dir, 'home');
    const localBinDir = path.join(homeDir, '.local', 'bin');
    writeBun(localBinDir, '1.4.2');
    const toolRoot = path.join(fx.dir, 'managed-bun');
    const managed142Dir = path.join(toolRoot, '1.4.2');
    writeBun(managed142Dir, '1.4.2');

    // 1. PATH already has bun 1.4.4 AND managed store + ~/.local/bin have 1.4.2:
    //    --env, --check, and --dry-run all keep 1.4.4 and emit no PATH prepend.
    const base144Env = {
      HOME: homeDir,
      PATH: `${sysBun144Dir}:${noBunPath}`,
      GSTACK_BUN_BIN: '',
      GSTACK_BUN_TOOL_ROOT: toolRoot,
      BUN_INSTALL: '',
      VORFLUX_NOW_EPOCH: freshEpoch,
    };
    const env144 = runInstall(['--env', '--dir', fx.checkout], base144Env);
    expect(env144.status).toBe(0);
    expect(env144.stdout).not.toContain('export PATH=');
    expect(env144.stdout).not.toContain(managed142Dir);
    expect(env144.stdout).toContain('export GSTACK_HOST=vorflux');

    const check144 = runInstall(['--check', '--dir', fx.checkout, '--repo', fx.origin], base144Env);
    expect(check144.status).toBe(0);
    expect(check144.stdout).toContain(`BUN: ok (1.4.4 >= 1.4.2 at ${sysBun144})`);
    expect(check144.stdout).not.toContain('export PATH=');

    const dry144 = runInstall(['--dry-run', '--dir', fx.checkout, '--repo', fx.origin], base144Env);
    expect(dry144.status).toBe(0);
    expect(dry144.stdout).toContain(`BUN: ok (1.4.4 >= 1.4.2 at ${sysBun144})`);
    expect(dry144.stdout).not.toContain('export PATH=');

    // 2. Managed 1.4.2 previously prepended ahead of 1.4.4 on PATH: recovers 1.4.4.
    const poisonedEnv = { ...base144Env, PATH: `${managed142Dir}:${sysBun144Dir}:${noBunPath}` };
    for (const args of [
      ['--env', '--dir', fx.checkout],
      ['--check', '--dir', fx.checkout, '--repo', fx.origin],
      ['--dry-run', '--dir', fx.checkout, '--repo', fx.origin],
    ]) {
      const res = runInstall(args, poisonedEnv);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain(`export PATH='${sysBun144Dir}':"$PATH"`);
      expect(res.stdout).not.toContain(`export PATH='${managed142Dir}'`);
    }

    // 3. PATH has no bun (or 1.4.2), ~/.local/bin has 1.4.2, managed store has 1.4.2,
    //    and ~/.bun/bin has 1.4.4: prefers ~/.bun/bin (1.4.4) over 1.4.2.
    const homeBunDir = path.join(homeDir, '.bun', 'bin');
    const homeBun144 = writeBun(homeBunDir, '1.4.4');
    const sysBun142Dir = path.join(fx.dir, 'sys-142');
    writeBun(sysBun142Dir, '1.4.2');

    for (const pathVal of [noBunPath, `${sysBun142Dir}:${noBunPath}`]) {
      const resEnv = { ...base144Env, PATH: pathVal };
      const envRes = runInstall(['--env', '--dir', fx.checkout], resEnv);
      expect(envRes.status).toBe(0);
      expect(envRes.stdout).toContain(`export PATH='${homeBunDir}':"$PATH"`);
      expect(envRes.stdout).not.toContain(managed142Dir);
      expect(envRes.stdout).not.toContain(localBinDir);

      const checkRes = runInstall(['--check', '--dir', fx.checkout, '--repo', fx.origin], resEnv);
      expect(checkRes.status).toBe(0);
      expect(checkRes.stdout).toContain(`BUN: ok (1.4.4 >= 1.4.2 at ${homeBun144})`);
    }

    // 4. Existing >= floor Bun (1.4.2) on PATH with no newer user Bun keeps PATH 1.4.2
    //    and does not prepend managed fallback store (even if managed store has 1.4.4).
    const cleanHome = path.join(fx.dir, 'clean-home');
    fs.mkdirSync(cleanHome, { recursive: true });
    const managed144Dir = path.join(toolRoot, '1.4.4');
    const managed144 = writeBun(managed144Dir, '1.4.4');
    const keep142Env = {
      HOME: cleanHome,
      PATH: `${sysBun142Dir}:${noBunPath}`,
      GSTACK_BUN_BIN: '',
      GSTACK_BUN_TOOL_ROOT: toolRoot,
      BUN_INSTALL: '',
      VORFLUX_NOW_EPOCH: freshEpoch,
    };
    const envKeep = runInstall(['--env', '--dir', fx.checkout], keep142Env);
    expect(envKeep.status).toBe(0);
    expect(envKeep.stdout).not.toContain('export PATH=');
    expect(envKeep.stdout).not.toContain(toolRoot);

    // 5. Stale 1.3.14 (or missing bun) on PATH still falls back to managed store,
    //    picking the highest valid managed version (1.4.4 over 1.4.2) and also honoring BUN_INSTALL.
    const staleDir = path.join(fx.dir, 'sys-1314');
    writeBun(staleDir, '1.3.14');
    for (const pathVal of [noBunPath, `${staleDir}:${noBunPath}`]) {
      const fbEnv = { ...keep142Env, PATH: pathVal };
      const checkFb = runInstall(['--check', '--dir', fx.checkout, '--repo', fx.origin], fbEnv);
      expect(checkFb.status).toBe(0);
      expect(checkFb.stdout).toContain(`BUN: ok (1.4.4 >= 1.4.2 at ${managed144})`);
      expect(checkFb.stdout).toContain(`export PATH='${managed144Dir}':"$PATH"`);
    }

    const customBunInstall = path.join(fx.dir, 'custom-bun-install');
    const customBunBinDir = path.join(customBunInstall, 'bin');
    const customBun144 = writeBun(customBunBinDir, '1.4.4');
    const bunInstallEnv = {
      ...keep142Env,
      PATH: `${staleDir}:${noBunPath}`,
      BUN_INSTALL: customBunInstall,
      GSTACK_BUN_TOOL_ROOT: path.join(fx.dir, 'only-142-store'),
    };
    writeBun(path.join(fx.dir, 'only-142-store', '1.4.2'), '1.4.2');
    const checkBunInstall = runInstall(['--check', '--dir', fx.checkout, '--repo', fx.origin], bunInstallEnv);
    expect(checkBunInstall.status).toBe(0);
    expect(checkBunInstall.stdout).toContain(`BUN: ok (1.4.4 >= 1.4.2 at ${customBun144})`);
    expect(checkBunInstall.stdout).toContain(`export PATH='${customBunBinDir}':"$PATH"`);

    // 6. Stale 1.3.14 (or missing bun) with only managed 1.4.2 falls back to 1.4.2;
    //    when no managed fallback exists either, --check fails stale and --dry-run plans upgrade.
    const only142Root = path.join(fx.dir, 'only-142-store');
    const only142Dir = path.join(only142Root, '1.4.2');
    for (const pathVal of [noBunPath, `${staleDir}:${noBunPath}`]) {
      const only142Env = { ...keep142Env, PATH: pathVal, GSTACK_BUN_TOOL_ROOT: only142Root };
      const env142 = runInstall(['--env', '--dir', fx.checkout], only142Env);
      expect(env142.status).toBe(0);
      expect(env142.stdout).toContain(`export PATH='${only142Dir}':"$PATH"`);

      const emptyRootEnv = { ...keep142Env, PATH: pathVal, GSTACK_BUN_TOOL_ROOT: path.join(fx.dir, 'empty-store') };
      const checkMissing = runInstall(['--check', '--dir', fx.checkout, '--repo', fx.origin], emptyRootEnv);
      expect(checkMissing.status).toBe(1);
      expect(checkMissing.stdout).toContain('BUN: stale');

      const dryMissing = runInstall(['--dry-run', '--dir', fx.checkout, '--repo', fx.origin], emptyRootEnv);
      expect(dryMissing.status).toBe(0);
      expect(dryMissing.stdout).toContain('DRY_RUN: bun ');
      expect(dryMissing.stdout).toContain('would upgrade via:');
    }

    // 7. Symlinked PATH directory pointing to the same physical dir emits no redundant PATH export,
    //    and two-digit major semver (e.g. 10.0.0) parses without truncating leading digits.
    const symlinkBinDir = path.join(fx.dir, 'sys-144-link');
    fs.symlinkSync(sysBun144Dir, symlinkBinDir);
    const symlinkEnv = { ...base144Env, PATH: `${symlinkBinDir}:${noBunPath}` };
    const envSymlink = runInstall(['--env', '--dir', fx.checkout], symlinkEnv);
    expect(envSymlink.status).toBe(0);
    expect(envSymlink.stdout).not.toContain('export PATH=');

    const sysBun10Dir = path.join(fx.dir, 'sys-1000');
    const sysBun10 = writeBun(sysBun10Dir, '10.0.0');
    const env10 = { ...base144Env, PATH: `${sysBun10Dir}:${noBunPath}` };
    const check10 = runInstall(['--check', '--dir', fx.checkout, '--repo', fx.origin], env10);
    expect(check10.status).toBe(0);
    expect(check10.stdout).toContain(`BUN: ok (10.0.0 >= 1.4.2 at ${sysBun10})`);
    expect(check10.stdout).not.toContain('export PATH=');

    // 8. Relative/empty PATH segments are skipped during managed-store recovery so checkout-local binaries are never executed.
    const untrustedDir = path.join(fx.dir, 'untrusted-cwd');
    const markerFile = path.join(fx.dir, 'untrusted-executed');
    fs.mkdirSync(untrustedDir, { recursive: true });
    fs.writeFileSync(
      path.join(untrustedDir, 'bun'),
      `#!/usr/bin/env sh\ntouch "${markerFile}"\necho "9.9.9"\n`,
      { mode: 0o755 },
    );
    const relUntrusted = path.relative(ROOT, untrustedDir);
    const safeRecoveryEnv = {
      ...keep142Env,
      PATH: `${managed142Dir}::${relUntrusted}:${sysBun144Dir}:${noBunPath}`,
      GSTACK_BUN_TOOL_ROOT: toolRoot,
    };
    const checkSafeRecovery = runInstall(['--check', '--dir', fx.checkout, '--repo', fx.origin], safeRecoveryEnv);
    expect(checkSafeRecovery.status).toBe(0);
    expect(checkSafeRecovery.stdout).toContain(`BUN: ok (1.4.4 >= 1.4.2 at ${sysBun144})`);
    expect(fs.existsSync(markerFile)).toBe(false);

    // 9. Relative BUN_INSTALL exports an absolute PATH entry that survives cd.
    const relBunRoot = path.join(fx.dir, 'rel-bun-install');
    const relBunBin = path.join(relBunRoot, 'bin');
    writeBun(relBunBin, '1.4.4');
    const relFromRoot = path.relative(ROOT, relBunRoot);
    const relEnv = {
      ...keep142Env,
      PATH: `${staleDir}:${noBunPath}`,
      BUN_INSTALL: relFromRoot,
      GSTACK_BUN_TOOL_ROOT: path.join(fx.dir, 'empty-store'),
    };
    const relOut = runInstall(['--env', '--dir', fx.checkout], relEnv);
    expect(relOut.status).toBe(0);
    const relBinReal = fs.realpathSync(relBunBin);
    expect(relOut.stdout).toContain(`export PATH='${relBinReal}':"$PATH"`);
    const relRoundTrip = spawnSync(
      'sh',
      ['-c', `eval "$(sh "${INSTALL_SH}" --env --dir "${fx.checkout}")" && cd / && bun --version`],
      { cwd: ROOT, encoding: 'utf8', timeout: 20_000, env: { ...process.env, ...relEnv } },
    );
    expect(relRoundTrip.status).toBe(0);
    expect(relRoundTrip.stdout.trim()).toBe('1.4.4');

    // 10. SemVer prerelease identifiers compare numerically/lexically (canary.10 > canary.2).
    const canaryHome = path.join(fx.dir, 'canary-home');
    writeBun(path.join(canaryHome, '.local', 'bin'), '1.4.4-canary.2');
    const canary10 = writeBun(path.join(canaryHome, '.bun', 'bin'), '1.4.4-canary.10');
    const canaryCheck = runInstall(['--check', '--dir', fx.checkout, '--repo', fx.origin], {
      ...keep142Env,
      HOME: canaryHome,
      PATH: noBunPath,
      GSTACK_BUN_TOOL_ROOT: path.join(fx.dir, 'empty-store'),
    });
    expect(canaryCheck.status).toBe(0);
    expect(canaryCheck.stdout).toContain(`BUN: ok (1.4.4-canary.10 >= 1.4.2 at ${canary10})`);
  });

  test('upgrade_bun_verified prefers verified GSTACK_BUN_DEFAULT >= REQ_BUN and falls back to exact REQ_BUN', () => {
    const noBunPath = (process.env.PATH ?? '/usr/bin:/bin')
      .split(path.delimiter)
      .filter((d) => d && !fs.existsSync(path.join(d, 'bun')))
      .join(path.delimiter) || '/usr/bin:/bin';
    const freshEpoch = String(1_700_000_000 + 100);

    const runVerifiedUpgradeCase = (verScriptBody: string, expectedVer: string) => {
      const fx = initOriginAndClone({ packageBun: '>=1.4.2' });
      const binDir = path.join(fx.checkout, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, 'gstack-bun-version.sh'), verScriptBody, { mode: 0o644 });
      spawnSync('git', ['add', 'bin/gstack-bun-version.sh'], { cwd: fx.checkout, env: fx.gitEnv, timeout: 15_000 });
      spawnSync('git', ['commit', '-q', '-m', 'add fake ver script'], { cwd: fx.checkout, env: fx.gitEnv, timeout: 15_000 });
      spawnSync('git', ['push', '--quiet', 'origin', 'main'], { cwd: fx.checkout, env: fx.gitEnv, timeout: 15_000 });

      const stubs = path.join(fx.dir, 'stubs');
      const toolRoot = path.join(fx.dir, 'tool-root');
      const homeDir = path.join(fx.dir, 'home');
      const urlLog = path.join(fx.dir, 'curl-url.txt');
      fs.mkdirSync(stubs, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });

      fs.writeFileSync(
        path.join(stubs, 'curl'),
        `#!/usr/bin/env sh
out=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
printf '%s\n' "$url" > "${urlLog}"
printf 'fake-zip' > "$out"
`,
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(stubs, 'sha256sum'),
        '#!/usr/bin/env sh\nprintf "deadbeef  %s\n" "$1"\n',
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(stubs, 'unzip'),
        `#!/usr/bin/env sh
dest=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -d) dest="$2"; shift 2 ;;
    *) shift ;;
  esac
done
mkdir -p "$dest/bun-linux-x64"
cat > "$dest/bun-linux-x64/bun" <<'EOF'
#!/usr/bin/env sh
[ "$1" = "--version" ] && { echo "${expectedVer}"; exit 0; }
exit 0
EOF
chmod 755 "$dest/bun-linux-x64/bun"
`,
        { mode: 0o755 },
      );

      const res = runInstall(['--dir', fx.checkout, '--repo', fx.origin], {
        HOME: homeDir,
        PATH: `${stubs}:${noBunPath}`,
        GSTACK_BUN_BIN: '',
        GSTACK_BUN_TOOL_ROOT: toolRoot,
        BUN_INSTALL: '',
        VORFLUX_NOW_EPOCH: freshEpoch,
      });
      expect(res.status, res.stderr + res.stdout).toBe(0);
      expect(res.stdout).toContain(`BUN: upgraded (${expectedVer} >= 1.4.2 at ${path.join(toolRoot, expectedVer, 'bun')})`);
      expect(fs.readFileSync(urlLog, 'utf8')).toContain(`bun-v${expectedVer}/bun-linux-x64.zip`);
    };

    // Prefers verified GSTACK_BUN_DEFAULT (1.4.4) when >= REQ_BUN (1.4.2)
    runVerifiedUpgradeCase(
      `GSTACK_BUN_DEFAULT="1.4.4"
gstack_bun_target() { echo linux-x64; }
gstack_bun_archive_sha256() { case "$2" in 1.4.4|1.4.2) echo deadbeef ;; *) return 1 ;; esac; }
`,
      '1.4.4',
    );

    // Falls back to exact REQ_BUN (1.4.2) when GSTACK_BUN_DEFAULT is below floor
    runVerifiedUpgradeCase(
      `GSTACK_BUN_DEFAULT="1.4.1"
gstack_bun_target() { echo linux-x64; }
gstack_bun_archive_sha256() { case "$2" in 1.4.2) echo deadbeef ;; *) return 1 ;; esac; }
`,
      '1.4.2',
    );

    // Falls back to exact REQ_BUN (1.4.2) when GSTACK_BUN_DEFAULT lacks a checksum
    runVerifiedUpgradeCase(
      `GSTACK_BUN_DEFAULT="1.4.4"
gstack_bun_target() { echo linux-x64; }
gstack_bun_archive_sha256() { case "$2" in 1.4.2) echo deadbeef ;; *) return 1 ;; esac; }
`,
      '1.4.2',
    );
  });
});

describe('vorflux/ docs: links, privacy firewall, and conciseness', () => {
  const DOCS = ['vorflux/README.md', 'vorflux/factory.md'];
  const ALL_VORFLUX = [...DOCS, 'vorflux/install.sh', 'lib/vorflux-guard.ts'];

  test('all relative Markdown links in vorflux/ docs resolve cleanly', () => {
    expect(brokenLinks(ROOT, DOCS)).toEqual([]);
    const cli = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), CHECK_DOC_LINKS, ...DOCS],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
    );
    expect(cli.status).toBe(0);
    expect(cli.stdout).toContain('DOC_LINKS: ok (2 file(s))');
  });

  test('vorflux/ files and lib/vorflux-guard.ts contain zero private paths or internal codes', () => {
    const privatePathRe = /\/(?:home|Users)\/[A-Za-z0-9._-]+\/|\/memory\/knowledge\/|\/data\//;
    const internalRuleRe = /\bR(?:[1-9]|[1-9]\d|1[0-5]\d)\b/;
    const internalTicketRe = /\b(?!SHA-256\b)[A-Z]{3,5}-\d{2,}\b/;

    for (const rel of ALL_VORFLUX) {
      const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      expect(privatePathRe.test(content), `${rel} matched private path pattern`).toBe(false);
      expect(internalRuleRe.test(content), `${rel} matched internal rule code pattern`).toBe(false);
      expect(internalTicketRe.test(content), `${rel} matched internal ticket code pattern`).toBe(false);
    }
  });

  test('vorflux/factory.md stays lean and covers the core sandbox invariants', () => {
    const factory = fs.readFileSync(path.join(ROOT, 'vorflux/factory.md'), 'utf8');
    expect(factory.split('\n').length).toBeLessThanOrEqual(80);
    expect(factory).toContain('GSTACK_HOST=vorflux');
    expect(factory).toContain('GSTACK_PREGATE_CI_CARRY=1');
    expect(factory).toContain('250:1');
    expect(factory).toContain('500M');
    expect(factory).toContain('gstack-context-checkpoint');
    expect(factory).toContain('80%');
    expect(factory).toContain('VORFLUX_COORD_EVENT');
  });
});
