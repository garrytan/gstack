/**
 * Private prompt files for second-model reviews stay inside the project and clean up without a careful ask.
 *
 * #4841: /codex challenge and consult deleted their prompt with rm -f "$PROMPT_FILE". The assignment above it
 * holds a $, so careful/bin/check-careful.sh cannot resolve it and asks about a delete "through a variable that
 * may be empty" on every run. The cleanup now reads "${PROMPT_FILE:?}", which careful treats as guarded.
 *
 * #4851: a prompt left under the session folder's .gstack/tmp/ stays out of git.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { usePrivateStateRoot } from './helpers/private-state-root';

const ROOT = path.resolve(import.meta.dir, '..');
const CHECK = path.join(ROOT, 'careful', 'bin', 'check-careful.sh');
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-prompt-file-')));
usePrivateStateRoot();
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

function bashFences(file: string): string[] {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  return [...text.matchAll(/^```bash\n([\s\S]*?)\n```$/gm)].map(m => m[1]);
}

function careful(command: string, cwd: string): string {
  const r = spawnSync('bash', [CHECK], {
    cwd, encoding: 'utf8', timeout: 30_000,
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
    env: { ...process.env, GSTACK_HOOK_CWD: cwd },
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000 });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}

describe.skipIf(process.platform === 'win32')('/codex prompt cleanup passes careful (#4841)', () => {
  for (const file of ['codex/sections/challenge-mode.md', 'codex/sections/consult-mode.md']) {
    test(file, () => {
      const block = bashFences(file).find(b => /^PROMPT_FILE=/m.test(b) && /^rm -f .*PROMPT_FILE/m.test(b));
      expect(block).toBeDefined();
      const lines = block!.split('\n');
      const cleanup = lines.find(l => /^rm -f .*PROMPT_FILE/.test(l))!;
      const names = new Set([...cleanup.matchAll(/\$\{?([A-Z_]+)/g)].map(m => m[1]));
      const assignments = lines.filter(l => names.has(l.split('=')[0]));
      expect(assignments.some(l => l.startsWith('PROMPT_FILE='))).toBe(true);
      expect(careful([...assignments, cleanup].join('\n'), scratch)).toBe('{}');
      expect(cleanup).toContain('"${PROMPT_FILE:?}"');
      expect(careful(block!, scratch)).toBe('{}');
    });
  }
});

// Value: protects=a prompt file under .gstack/tmp/ is git-excluded by the Codex helper every outside review runs
//   (gstack-codex-probe role-ready), wherever the session runs: the repository root, a subdirectory, and a linked worktree (whose exclude file
//   is the main checkout's), with each exclude line written once and an exclude file missing its final newline kept intact; outside git it does
//   nothing; fails_when=a leftover prompt shows in git status and can be committed; why_new=#4851 follow-up (GST-4112);
//   seam=gstack-codex-probe role-ready; no_claim=a .gitignore negation that overrides info/exclude
describe.skipIf(process.platform === 'win32')('a prompt file is git-excluded (#4851 follow-up)', () => {
  const stub = path.join(scratch, 'stub-bin');
  fs.mkdirSync(stub, { recursive: true });
  fs.writeFileSync(path.join(stub, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const home = path.join(scratch, 'probe-home');
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, PATH: stub + path.delimiter + process.env.PATH, _TEL: 'off', HOME: home, GSTACK_HOME: path.join(home, '.gstack'), GSTACK_STATE_ROOT: path.join(home, '.gstack') };
  const status = (cwd: string) => git(cwd, 'status', '--porcelain', '--untracked-files=all');
  const session = (create: string, cwd: string) => {
    const made = spawnSync('bash', ['-c', create], { cwd, env, encoding: 'utf8', timeout: 30_000 });
    expect(made.status, made.stderr).toBe(0);
    const prompt = made.stdout.trim();
    expect(path.dirname(prompt)).toBe(path.join(cwd, '.gstack', 'tmp'));
    fs.writeFileSync(prompt, 'review this plan');
    spawnSync(path.join(ROOT, 'bin', 'gstack-codex-probe'), ['role-ready', 'exec'], { cwd, env, encoding: 'utf8', timeout: 30_000 });
  };
  test('at the root, in a subdirectory, in a worktree and outside git', () => {
    const create = 'mkdir -p .gstack/tmp && mktemp "$PWD/.gstack/tmp/gstack-plan-prompt.XXXXXXXX"';
    const base = path.join(scratch, 'excluded');
    const main = path.join(base, 'main');
    fs.mkdirSync(path.join(main, 'sub', 'dir'), { recursive: true });
    git(main, 'init', '-q');
    git(main, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'base');
    const excludeFile = path.join(main, '.git', 'info', 'exclude');
    fs.writeFileSync(excludeFile, '*.log');
    const lines = () => fs.readFileSync(excludeFile, 'utf8').split('\n');
    session(create, main); session(create, main);
    expect(status(main)).toBe('');
    expect(lines().filter(l => l === '/.gstack/tmp/')).toHaveLength(1);
    expect(lines()).toContain('*.log');

    session(create, path.join(main, 'sub', 'dir'));
    expect(status(main)).toBe('');
    expect(lines().filter(l => l === '/sub/dir/.gstack/tmp/')).toHaveLength(1);

    fs.mkdirSync(path.join(main, 'pkg[1]', 'a*b'), { recursive: true });
    session(create, path.join(main, 'pkg[1]', 'a*b'));
    expect(status(main)).toBe('');
    expect(lines()).toContain('/pkg\\[1\\]/a\\*b/.gstack/tmp/');

    git(main, 'worktree', 'add', '-q', path.join(base, 'wt'));
    session(create, path.join(base, 'wt')); session(create, path.join(base, 'wt'));
    expect(status(path.join(base, 'wt'))).toBe('');
    expect(lines().filter(l => l === '/.gstack/tmp/')).toHaveLength(1);

    const plain = path.join(base, 'not-a-repo');
    fs.mkdirSync(plain);
    session(create, plain);
    expect(fs.existsSync(path.join(plain, '.git'))).toBe(false);
  });
});
