/**
 * Fixture for gstack-ship-preflight and gstack-ship-release tests (GSTA-167 PR 4): a bare
 * origin and a clone under the OS temp directory, outside this checkout, with an explicit
 * seed identity on every repository, a private state root, and a stub gh on PATH whose
 * output a test sets.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveWindowsBash, runScriptSync } from '../../lib/script-invocation';
import { CAPY_LAUNCH_MARKERS } from '../../scripts/lib/shard-engine';
import { withRecordedReview, seedRecordedReview } from './recorded-review-fixture';

const ROOT = path.resolve(import.meta.dir, '..', '..');
export const PREFLIGHT = path.join(ROOT, 'bin', 'gstack-ship-preflight');
export const RELEASE = path.join(ROOT, 'bin', 'gstack-ship-release');

export interface ShipFx {
  root: string; work: string; origin: string; state: string;
  git(...args: string[]): { status: number | null; stdout: string; stderr: string };
  write(files: Record<string, string>): void;
  commit(msg: string): void;
  /** Push to origin/main from a second clone, moving the base under the feature branch. */
  advanceBase(files: Record<string, string>): void;
  stubDir: string;
  /** Rewrite remote.origin.url (with insteadOf pointing back at the local bare origin so git stays offline). */
  setOriginUrl(url: string): void;
  gh(script: string): void;
  glab(script: string): void;
  markPrompted(): void;
  /** `finish` and `push` run on a recorded clean review of what they ship unless a test sets this false. */
  reviewed: boolean;
  run(bin: string, args: string[], extraEnv?: Record<string, string>, cwd?: string): { status: number | null; stdout: string; stderr: string };
  cleanup(): void;
}

/** origin's URL as a GitHub remote; the clone's insteadOf maps it to the bare repository, so gh calls see a GitHub repo and git still works offline. */
export const GITHUB_URL = 'https://github.com/fx/fx.git';

const IDENTITY = ['-c', 'user.email=fixture@example.com', '-c', 'user.name=Fixture', '-c', 'commit.gpgsign=false'];

export function shipFixture(base: Record<string, string> = {}, feat: Record<string, string> = { 'src/b.ts': 'export const b = 2;\n' }): ShipFx {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ship-bin-')));
  if (!path.relative(ROOT, root).startsWith('..')) throw new Error('fixture must live outside the checkout');
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const state = path.join(root, 'state');
  const stub = path.join(root, 'stub');
  fs.mkdirSync(stub, { recursive: true });
  const gitIn = (cwd: string, args: string[]) => {
    const r = spawnSync('git', [...IDENTITY, ...args], { cwd, encoding: 'utf8', timeout: 30_000 });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const writeIn = (dir: string, files: Record<string, string>) => {
    for (const [p, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), t); }
  };
  const must = (r: { status: number | null; stderr: string }, what: string) => { if (r.status !== 0) throw new Error(`${what}: ${r.stderr}`); };
  must(gitIn(root, ['init', '-q', '--bare', '-b', 'main', origin]), 'init origin');
  must(gitIn(root, ['clone', '-q', origin, work]), 'clone');
  writeIn(work, { VERSION: '1.0.0.0\n', 'CHANGELOG.md': '# Changelog\n\n## [Unreleased]\n\n- pending\n', 'package.json': '{"name":"fx","version":"1.0.0"}\n',
    'README.md': '# Fx\n', 'src/a.ts': 'export const a = 1;\n', ...base });
  must(gitIn(work, ['add', '-A']), 'add'); must(gitIn(work, ['commit', '-qm', 'base']), 'seed commit');
  must(gitIn(work, ['push', '-q', 'origin', 'main']), 'push base'); gitIn(work, ['remote', 'set-head', 'origin', 'main']);
  const originUrl = process.platform === 'win32' ? origin.replace(/\\/g, '/') : origin;
  must(gitIn(work, ['config', `url.${originUrl}.insteadOf`, GITHUB_URL]), 'insteadOf'); must(gitIn(work, ['config', 'remote.origin.url', GITHUB_URL]), 'github origin');
  must(gitIn(work, ['checkout', '-qb', 'feat']), 'branch');
  writeIn(work, feat);
  must(gitIn(work, ['add', '-A']), 'add feat'); must(gitIn(work, ['commit', '-qm', 'feat']), 'feat commit');
  const { GSTACK_HEADLESS: _h, OPENCLAW_SESSION: _o, CI: _c, GITHUB_ACTIONS: _g, ...ambient } = process.env;
  for (const name of CAPY_LAUNCH_MARKERS) delete ambient[name];
  const ambientPath = Object.entries(ambient).find(([k]) => k.toLowerCase() === 'path')?.[1] ?? '';
  for (const k of Object.keys(ambient)) if (k.toLowerCase() === 'path') delete ambient[k];
  const env = { ...ambient, PATH: `${stub}${path.delimiter}${ambientPath}`, GSTACK_STATE_ROOT: state, GSTACK_HOME: state, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com', GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GSTACK_SESSION_KIND: 'interactive' };
  fs.writeFileSync(path.join(root, 'gitconfig'), '[commit]\n\tgpgsign = false\n');
  const writeShim = (name: 'gh' | 'glab', script: string) => {
    const binPath = path.join(stub, name);
    fs.writeFileSync(binPath, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    if (process.platform === 'win32') {
      const bash = resolveWindowsBash({ env });
      const cmd = bash.ok
        ? `@echo off\r\n"${bash.bash.replace(/\//g, '\\')}" "${binPath.replace(/\\/g, '/')}" %*\r\n`
        : '@echo off\r\nexit /b 127\r\n';
      fs.writeFileSync(path.join(stub, `${name}.cmd`), cmd);
    }
  };
  let currentOriginUrl = GITHUB_URL;
  let finishedAt = '';
  const headNow = () => gitIn(work, ['rev-parse', 'HEAD']).stdout.trim();
  const review = (args: string[], runEnv: Record<string, string | undefined>) => {
    const finishing = args[0] === 'finish';
    if (!fx.reviewed || !(finishing || args[0] === 'push') || args.includes('--early') || (!finishing && headNow() === finishedAt)) return;
    const tree = finishing ? args[args.indexOf('--reviewed-tree') + 1] : undefined;
    if (gitIn(work, ['merge-base', 'origin/main', 'HEAD']).status === 0) seedRecordedReview({ work, env: runEnv, root, ...(tree && /^[0-9a-f]{40,64}$/.test(tree) ? { tree } : {}) });
  };
  const fx: ShipFx = {
    root, work, origin, state, stubDir: stub, reviewed: true,
    git: (...args) => gitIn(work, args),
    setOriginUrl: url => {
      gitIn(work, ['config', '--unset-all', `url.${originUrl}.insteadOf`]);
      currentOriginUrl = url;
      must(gitIn(work, ['config', `url.${originUrl}.insteadOf`, currentOriginUrl]), 'insteadOf');
      must(gitIn(work, ['config', 'remote.origin.url', currentOriginUrl]), 'origin url');
    },
    write: files => writeIn(work, files),
    commit: msg => { must(gitIn(work, ['add', '-A']), 'add'); must(gitIn(work, ['commit', '-qm', msg]), msg); },
    advanceBase: files => {
      const other = fs.mkdtempSync(path.join(root, 'other-'));
      must(gitIn(root, ['clone', '-q', origin, other]), 'clone other');
      writeIn(other, files);
      must(gitIn(other, ['add', '-A']), 'add'); must(gitIn(other, ['commit', '-qm', 'base moves']), 'base moves'); must(gitIn(other, ['push', '-q', 'origin', 'main']), 'push');
    },
    gh: script => writeShim('gh', script),
    glab: script => writeShim('glab', script),
    markPrompted: () => { fs.mkdirSync(state, { recursive: true }); fs.writeFileSync(path.join(state, '.redact-prepush-prompted'), ''); },
    run: (bin, args, extraEnv = {}, cwd = work) => {
      const runEnv = { ...env, ...extraEnv };
      if (bin === RELEASE) review(args, runEnv);
      const r = withRecordedReview({ root, env: runEnv, reviewed: fx.reviewed }, bin, args, {}, work, () => runScriptSync(bin, args, { cwd, encoding: 'utf8', timeout: 300_000, env: runEnv }, { env: runEnv }));
      if (bin === RELEASE && args[0] === 'finish' && r.status === 0) finishedAt = headNow();
      return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr || (r.error ? r.error.message : '') };
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
  fx.gh('case "$*" in *" -q "*|*" --jq "*) ;; "pr view "*--json*body*) echo \'{}\' ;; esac; exit 0');
  return fx;
}

export const lineOf = (out: string, key: string) => out.split('\n').find(l => l.startsWith(`${key}: `)) ?? '';
