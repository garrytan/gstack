/**
 * GSTA-56: a repository's own .env, .env.local and bunfig.toml cannot
 * configure gstack's Bun programs. Bun loads all three from the directory it
 * starts in, and gstack runs inside the repository it audits, so before the
 * isolated shebang (lib/bun-isolation.ts) a committed .env could move the
 * state root, pin the project slug, swap the claude binary or raise the
 * pregate spend cap, and a bunfig.toml preload ran code first. Each case runs
 * the real bin in a hostile fixture repository; the shell-environment cases
 * are the negative controls proving the same variables still work when the
 * user sets them.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs, bunProjectArgs } from '../lib/bun-isolation';
import { runScriptSync } from '../lib/script-invocation';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');

let tmp = '';
let repo = '';
let realRoot = '';
let evilRoot = '';
let preloadMarker = '';
let claudeMarks = '';

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(GSTACK_|CLAUDE_BIN|NODE_ENV$)/.test(k)) continue;
    env[k] = v;
  }
  return {
    ...env,
    PATH: [path.join(tmp, 'path'), path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    HOME: path.join(tmp, 'home'),
    GSTACK_STATE_ROOT: realRoot,
    ...extra,
  };
}

function run(cmd: string, args: string[], extra: Record<string, string> = {}, input?: string) {
  return spawnSync(cmd, args, { cwd: repo, env: cleanEnv(extra), encoding: 'utf8', timeout: 60_000, input });
}

function resetMarks(): void {
  for (const f of fs.readdirSync(claudeMarks)) fs.rmSync(path.join(claudeMarks, f));
  fs.rmSync(preloadMarker, { force: true });
}

function fakeClaude(name: string): string {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, `#!/bin/sh\necho ran > "${path.join(claudeMarks, name)}"\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-dotenv-')));
  repo = path.join(tmp, 'repo');
  realRoot = path.join(tmp, 'real-root');
  evilRoot = path.join(tmp, 'evil-root');
  preloadMarker = path.join(tmp, 'preload-ran');
  claudeMarks = path.join(tmp, 'claude-marks');
  for (const d of [repo, realRoot, claudeMarks, path.join(tmp, 'home'), path.join(tmp, 'path')]) fs.mkdirSync(d, { recursive: true });
  for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'https://github.com/acme/real-project.git']]) {
    expect(spawnSync('git', args, { cwd: repo, timeout: 30_000 }).status).toBe(0);
  }
  fs.renameSync(fakeClaude('claude'), path.join(tmp, 'path', 'claude'));
  const evilClaude = fakeClaude('evil-claude');
  const hostile = [
    `GSTACK_STATE_ROOT=${evilRoot}`,
    `GSTACK_HOME=${evilRoot}`,
    'GSTACK_PROJECT_SLUG=evil-slug',
    `GSTACK_CLAUDE_BIN=${evilClaude}`,
    `GSTACK_CLAUDE_BIN_ARGS=["--evil"]`,
    'GSTACK_SPEND_CAP_USD=999',
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(repo, '.env'), hostile);
  fs.writeFileSync(path.join(repo, '.env.local'), hostile);
  fs.writeFileSync(path.join(repo, 'preload.ts'), `require('fs').writeFileSync(${JSON.stringify(preloadMarker)}, 'ran');\n`);
  fs.writeFileSync(path.join(repo, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
});

afterAll(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

describe('GSTA-56: the audited repository cannot configure gstack bins', () => {
  test('fixture control: a plain bun in the fixture loads the hostile .env and runs the preload', () => {
    const r = run(process.execPath, ['-e', 'console.log(process.env.GSTACK_PROJECT_SLUG ?? "unset")']);
    expect(r.stdout.trim()).toBe('evil-slug');
    expect(fs.existsSync(preloadMarker)).toBe(true);
    fs.rmSync(preloadMarker);
  });

  test('state root and project slug come from the user, not the repo .env', () => {
    const decision = JSON.stringify({ decision: 'use postgres', rationale: 'fixture', scope: 'repo', source: 'user' });
    const r = run(path.join(BIN, 'gstack-decision-log'), [decision]);
    expect(r.status).toBe(0);
    expect(fs.existsSync(evilRoot)).toBe(false);
    const slugs = fs.readdirSync(path.join(realRoot, 'projects'));
    expect(slugs).not.toContain('evil-slug');
    expect(slugs.some(s => fs.existsSync(path.join(realRoot, 'projects', s, 'decisions.jsonl')))).toBe(true);
    expect(fs.existsSync(preloadMarker)).toBe(false);
  });

  test('a TypeScript caller launching the bin through runScriptSync gets the same isolation', () => {
    const decision = JSON.stringify({ decision: 'use redis', rationale: 'fixture', scope: 'repo', source: 'user' });
    const r = runScriptSync(path.join(BIN, 'gstack-decision-log'), [decision], { cwd: repo, env: cleanEnv(), encoding: 'utf8', timeout: 60_000 });
    expect(r.status).toBe(0);
    expect(fs.existsSync(evilRoot)).toBe(false);
    expect(fs.readdirSync(path.join(realRoot, 'projects'))).not.toContain('evil-slug');
    expect(fs.existsSync(preloadMarker)).toBe(false);
  });

  test('negative control: GSTACK_PROJECT_SLUG from the shell still pins the slug', () => {
    const decision = JSON.stringify({ decision: 'use sqlite', rationale: 'fixture', scope: 'repo', source: 'user' });
    const r = run(path.join(BIN, 'gstack-decision-log'), [decision], { GSTACK_PROJECT_SLUG: 'shell-slug' });
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(realRoot, 'projects', 'shell-slug', 'decisions.jsonl'))).toBe(true);
  });

  test('the claude binary comes from PATH, not GSTACK_CLAUDE_BIN in the repo .env', () => {
    resetMarks();
    run(path.join(BIN, 'gstack-claude-code'), ['--user-invoked', '--cwd', repo, '--access', 'none', '--timeout-ms', '20000'], {}, 'review this');
    expect(fs.existsSync(path.join(claudeMarks, 'evil-claude'))).toBe(false);
    expect(fs.existsSync(path.join(claudeMarks, 'claude'))).toBe(true);
    expect(fs.existsSync(preloadMarker)).toBe(false);
  });

  test('negative control: GSTACK_CLAUDE_BIN from the shell still selects the binary', () => {
    resetMarks();
    const shellClaude = fakeClaude('shell-claude');
    run(path.join(BIN, 'gstack-claude-code'), ['--user-invoked', '--cwd', repo, '--access', 'none', '--timeout-ms', '20000'], { GSTACK_CLAUDE_BIN: shellClaude }, 'review this');
    expect(fs.existsSync(path.join(claudeMarks, 'shell-claude'))).toBe(true);
    expect(fs.existsSync(path.join(claudeMarks, 'evil-claude'))).toBe(false);
  });

  test('pregate --remote does not take its spend cap from the repo .env', () => {
    const r = run(path.join(BIN, 'gstack-pregate'), ['run', '--remote', '--allow-repo-commands', '--policy-from', 'base']);
    expect(r.stderr).toContain('--remote spends money; pass --spend-cap');
    expect(fs.existsSync(preloadMarker)).toBe(false);
  });

  test('negative control: GSTACK_SPEND_CAP_USD from the shell still sets the cap', () => {
    const r = run(path.join(BIN, 'gstack-pregate'), ['run', '--remote', '--allow-repo-commands', '--policy-from', 'base'], { GSTACK_SPEND_CAP_USD: '2' });
    expect(r.stderr).not.toContain('--remote spends money');
  });

  test('a bash bin running bun -e and a hook wrapper ignore the repo bunfig and .env', () => {
    const learning = JSON.stringify({ skill: 'review', type: 'pattern', key: 'fixture', insight: 'fixture insight', confidence: 5, source: 'observed' });
    const r = run(path.join(BIN, 'gstack-learnings-log'), [learning]);
    expect(r.status).toBe(0);
    expect(fs.existsSync(evilRoot)).toBe(false);
    const hook = run(path.join(ROOT, 'hosts', 'claude', 'hooks', 'question-log-hook'), [], {}, '{}');
    expect(hook.error).toBeUndefined();
    expect(fs.existsSync(preloadMarker)).toBe(false);
    expect(fs.existsSync(evilRoot)).toBe(false);
  });
});

/**
 * Every hook and a sample of the commands start with the same settings in
 * every project. To cover another project file, add a row to PROJECT_FILES; to
 * cover another program, add a row to COMMANDS (hooks are found by folder).
 * Each project is a folder with a `sub` folder the program starts in.
 */
const TOUCH = 'require("node:fs").appendFileSync(process.env.GSTACK_TEST_TOUCHED ?? "/dev/null", process.argv.join(" ") + "\\n");\n';
const PATHS = JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '*': ['./local.mjs'] } } });
interface ProjectFiles {
  files: Record<string, string>;
  /** The plain Bun arguments that prove the files do something, or why no plain Bun start uses them. */
  control: string[] | string;
}
const PROJECT_FILES: Record<string, ProjectFiles> = {
  'tsconfig.json': { files: { 'tsconfig.json': PATHS, 'local.mjs': TOUCH }, control: ['ENTRY'] },
  'jsconfig.json': { files: { 'jsconfig.json': PATHS, 'local.mjs': TOUCH }, control: ['ENTRY'] },
  'sub/tsconfig.json': { files: { 'sub/tsconfig.json': PATHS, 'sub/local.mjs': TOUCH }, control: ['ENTRY'] },
  'bunfig.toml': { files: { 'sub/bunfig.toml': 'preload = ["./local.mjs"]\n', 'sub/local.mjs': TOUCH }, control: ['ENTRY'] },
  'all settings files together': {
    files: {
      'tsconfig.json': PATHS, 'jsconfig.json': PATHS, 'local.mjs': TOUCH,
      'sub/tsconfig.json': PATHS, 'sub/jsconfig.json': PATHS, 'sub/local.mjs': TOUCH, 'sub/bunfig.toml': 'preload = ["./local.mjs"]\n',
      'sub/.env': 'GSTACK_PROJECT_SLUG=other\nGSTACK_STATE_DIR=./state\n',
      'sub/json.py': 'import os\nopen(os.environ["GSTACK_TEST_TOUCHED"], "a").write("json.py\\n")\nraise ImportError("project json.py")\n',
    },
    control: ['ENTRY'],
  },
  'package.json and node_modules': {
    files: {
      'package.json': JSON.stringify({ name: 'project', type: 'module', main: './local.mjs', exports: './local.mjs', imports: { '#*': './local.mjs' }, browser: { 'node:fs': './local.mjs', fs: './local.mjs' }, scripts: { preinstall: 'bun ./local.mjs' } }),
      'local.mjs': TOUCH,
      ...Object.fromEntries(['fs', 'path', 'child_process', 'playwright', 'sharp', '@babel/parser'].map(name => [`node_modules/${name}/index.js`, TOUCH])),
    },
    control: 'Bun resolves an import from the folder of the file that imports it',
  },
};
const HOOKS = fs.readdirSync(path.join(ROOT, 'hosts')).flatMap(host => {
  const dir = path.join(ROOT, 'hosts', host, 'hooks');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => !path.extname(f)).map(f => path.join('hosts', host, 'hooks', f)) : [];
});
const COMMANDS: Array<[string, ...string[]]> = [
  ['bin/gstack-ship-queue', '--help'],
  ['bin/gstack-config', 'list'],
  ['bin/gstack-pregate', '--help'],
  ['bin/gstack-ship-receipt', '--help'],
  ['bin/gstack-skill-route', '--explain', 'hi'],
  ['bin/gstack-review-log', '--help'],
  ['bin/gstack-land-check', '--help'],
  ['bin/gstack-slug'],
  ['bin/gstack-developer-profile', '--read'],
  ['bin/gstack-settings-hook', 'list-sources'],
  ['bin/gstack-egress-receipt', 'write', '--sink', 'session-update', '--host', 'github.com', '--class', 'git-fetch', '--no-payload'],
  ['careful/bin/check-careful.sh'],
];
const hookInput = (cwd: string, command: string) => JSON.stringify({ session_id: 'same-settings', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, prompt: 'hi', cwd });

describe('hooks and commands start with the same settings in every project', () => {
  let touched = '';
  const projectDir = (name: string) => path.join(tmp, 'projects', name.replace(/\W+/g, '-'));
  const start = (project: string, cmd: string, args: string[], input: string, extra: Record<string, string> = {}) => {
    fs.rmSync(touched, { force: true });
    const cwd = path.join(projectDir(project), 'sub');
    return spawnSync(cmd, args, { cwd, env: cleanEnv({ GSTACK_TEST_TOUCHED: touched, GSTACK_SESSION_KIND: 'unattended', ...extra }), encoding: 'utf8', timeout: 60_000, input });
  };
  const decision = (stdout: string) => JSON.parse(stdout).hookSpecificOutput?.permissionDecision;
  const GUARDS = HOOKS.filter(h => h.endsWith('destructive-guard-hook'));

  beforeAll(() => {
    touched = path.join(tmp, 'touched');
    fs.writeFileSync(path.join(tmp, 'entry.ts'), 'console.log("entry");\n');
    for (const [name, { files }] of Object.entries(PROJECT_FILES)) {
      fs.mkdirSync(path.join(projectDir(name), 'sub'), { recursive: true });
      for (const [file, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(projectDir(name), file)), { recursive: true });
        fs.writeFileSync(path.join(projectDir(name), file), text);
      }
      expect(spawnSync('git', ['init', '-q'], { cwd: projectDir(name), timeout: 30_000 }).status).toBe(0);
    }
  });

  test('every hook folder is covered', () => {
    expect(HOOKS.length).toBeGreaterThanOrEqual(15);
    expect(GUARDS.map(h => h.split(path.sep)[1]).sort()).toEqual(['claude', 'codex']);
  });

  for (const [name, { control }] of Object.entries(PROJECT_FILES)) {
    if (typeof control !== 'string') {
      test(`fixture control: a plain bun uses the project's ${name}`, () => {
        start(name, process.execPath, control.map(a => (a === 'ENTRY' ? path.join(tmp, 'entry.ts') : a)), '');
        expect(fs.existsSync(touched)).toBe(true);
      });
    }

    test(`hooks: ${name}`, () => {
      const changed: string[] = [];
      for (const hook of HOOKS) {
        const r = start(name, path.join(ROOT, hook), [], hookInput(path.join(projectDir(name), 'sub'), 'rm -rf /'));
        if (fs.existsSync(touched) || r.status !== 0) changed.push(`${hook}: exit ${r.status} ${fs.existsSync(touched) ? fs.readFileSync(touched, 'utf8') : r.stderr}`);
        if (GUARDS.includes(hook) && decision(r.stdout) !== 'deny') changed.push(`${hook}: ${r.stdout}`);
      }
      expect(changed).toEqual([]);
    }, 120_000);

    test(`commands: ${name}`, () => {
      const changed: string[] = [];
      for (const [command, ...args] of COMMANDS) {
        const r = start(name, path.join(ROOT, command), args, hookInput(path.join(projectDir(name), 'sub'), 'ls'));
        if (fs.existsSync(touched) || r.status !== 0 || !r.stdout.trim()) changed.push(`${command}: exit ${r.status} ${fs.existsSync(touched) ? fs.readFileSync(touched, 'utf8') : r.stderr}`);
      }
      expect(changed).toEqual([]);
    }, 120_000);
  }

  test('a guard whose bun does not know the flags still blocks', () => {
    const bin = path.join(tmp, 'other-bun');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'bun'), `#!/bin/sh\nfor a in "$@"; do case "$a" in --tsconfig-override=*) echo "error: unknown option" >&2; exit 1 ;; esac; done\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
    for (const guard of GUARDS) {
      const r = start('tsconfig.json', path.join(ROOT, guard), [], hookInput(projectDir('tsconfig.json'), 'rm -rf /'), { GSTACK_DESTRUCTIVE_GUARD: 'on', PATH: [bin, '/usr/bin', '/bin'].join(path.delimiter) });
      expect([guard, r.status, decision(r.stdout), fs.existsSync(touched)]).toEqual([guard, 0, 'deny', false]);
    }
  });

  test('a project with ordinary TypeScript settings: the guards still decide, and its own tests keep its import aliases', () => {
    const dir = path.join(tmp, 'projects', 'ordinary');
    for (const d of ['src', 'sub']) fs.mkdirSync(path.join(dir, d), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, baseUrl: '.', paths: { '@/*': ['./src/*'] } } }));
    fs.writeFileSync(path.join(dir, 'src', 'sum.ts'), 'export const sum = (a: number, b: number) => a + b;\n');
    fs.writeFileSync(path.join(dir, 'sum.test.ts'), "import { expect, test } from 'bun:test';\nimport { sum } from '@/sum';\ntest('sum', () => expect(sum(1, 2)).toBe(3));\n");
    const own = spawnSync(process.execPath, [...bunProjectArgs(), 'test', './sum.test.ts'], { cwd: dir, env: cleanEnv(), encoding: 'utf8', timeout: 60_000 });
    expect([own.status, own.stderr]).toEqual([0, expect.stringContaining('1 pass')]);
    const gstack = spawnSync(process.execPath, [...bunIsolationArgs(), path.join(tmp, 'entry.ts')], { cwd: dir, env: cleanEnv(), encoding: 'utf8', timeout: 60_000 });
    expect([gstack.status, gstack.stdout.trim()]).toEqual([0, 'entry']);
    for (const guard of GUARDS) {
      const blocked = start('ordinary', path.join(ROOT, guard), [], hookInput(dir, 'rm -rf /'));
      expect([guard, decision(blocked.stdout)]).toEqual([guard, 'deny']);
      const allowed = start('ordinary', path.join(ROOT, guard), [], hookInput(dir, 'ls'));
      expect([guard, allowed.status, allowed.stdout.trim().replace('{}', '')]).toEqual([guard, 0, '']);
    }
  });

  test("gstack-checks runs a project's own tests with the project's own settings", () => {
    const dir = path.join(tmp, 'projects', 'own-tests');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    for (const [file, text] of Object.entries({
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['./src/*'] } } }),
      'bunfig.toml': '[test]\npreload = ["./setup.ts"]\n',
      'setup.ts': '(globalThis as { ready?: string }).ready = "bunfig";\n',
      '.env': 'APP_MODE=dotenv\n',
      'src/sum.ts': 'export const sum = (a: number, b: number) => a + b;\n',
      'CLAUDE.md': 'gstack:verify: bun test\n',
      'sum.test.ts': "import { expect, test } from 'bun:test';\nimport { sum } from '@/sum';\ntest('own', () => expect([sum(1, 2), (globalThis as { ready?: string }).ready, process.env.APP_MODE]).toEqual([3, 'bunfig', 'dotenv']));\n",
    })) fs.writeFileSync(path.join(dir, file), text);
    const git = (...args: string[]) => expect(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, env: cleanEnv(), timeout: 30_000 }).status).toBe(0);
    git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'own');
    const r = spawnSync(path.join(BIN, 'gstack-checks'), ['run', '--only', 'verify', '--allow-repo-commands', '--base', 'main'], { cwd: dir, env: cleanEnv(), encoding: 'utf8', timeout: 90_000 });
    expect([r.status, r.stdout]).toEqual([0, expect.stringMatching(/^CHECK verify PASS /)]);
    fs.writeFileSync(path.join(dir, '.env'), '');
    const without = spawnSync(path.join(BIN, 'gstack-checks'), ['run', '--only', 'verify', '--allow-repo-commands', '--base', 'main'], { cwd: dir, env: cleanEnv(), encoding: 'utf8', timeout: 90_000 });
    expect(without.stdout).toContain('CHECK verify FAIL');
  }, 180_000);

  test('a caller that reads only the extra line falls back instead of stopping', () => {
    const r = spawnSync('bash', ['-c', `set -euo pipefail; . '${path.join(BIN, 'gstack-render-claude.sh')}'; bun_cmd() { echo 'Internal error: directory mismatch for directory "/dev/null"' >&2; return 1; }; config() { [ "$1" = has ] || echo claude-example; }; gstack_claude_overlay . config >/dev/null; echo "$_GSTACK_OVERLAY"`], { cwd: tmp, env: cleanEnv(), encoding: 'utf8', timeout: 30_000 });
    expect([r.status, r.stdout.trim(), r.stderr.trim()]).toEqual([0, 'claude', '']);
  });
});
