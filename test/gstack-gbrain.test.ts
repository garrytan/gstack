/** bin/gstack-gbrain: how gstack's skills save a page to the brain. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runScriptSync } from '../lib/script-invocation';

const BIN = path.join(import.meta.dir, '..', 'bin', 'gstack-gbrain');
const PAGE = '---\ntitle: "Retro: week 12"\ntags: [retro, week-12]\n---\n# Week 12\n\nWe shipped 4 changes. Ünïcode stays.\n';
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-gbrain-'));
  fs.mkdirSync(path.join(root, 'bin'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** A gbrain with `sources` that notes each put, keeps the page it was given, and exits with `code`. */
function fakeGbrain(code = 0, sources: object[] = []): void {
  const file = path.join(root, 'bin', 'gbrain');
  fs.writeFileSync(path.join(root, 'sources.json'), JSON.stringify({ sources }));
  fs.writeFileSync(file, `#!/bin/sh
case "$1" in
  sources) cat "${root}/sources.json"; exit 0 ;;
  config) exit 1 ;;
esac
echo "$@" >> "${root}/calls"\ncat > "${root}/page"\nexit ${code}\n`, { mode: 0o755 });
}
function save(args: string[], input = PAGE, cwd?: string) {
  const PATH = `${path.join(root, 'bin')}:${path.dirname(process.execPath)}:/usr/bin:/bin`;
  return runScriptSync(BIN, args, { input, cwd, encoding: 'utf-8', env: { PATH, HOME: root, GSTACK_HOME: path.join(root, '.gstack') } });
}
const calls = () => (fs.existsSync(path.join(root, 'calls')) ? fs.readFileSync(path.join(root, 'calls'), 'utf-8') : '');

describe.skipIf(process.platform === 'win32')('gstack-gbrain put', () => {
  test('hands an ordinary page to gbrain byte for byte, in the default source', () => {
    fakeGbrain();
    expect(save(['put', 'retros/week-12']).status).toBe(0);
    expect(fs.readFileSync(path.join(root, 'page'), 'utf-8')).toBe(PAGE);
    expect(calls()).toBe('put retros/week-12 --source default\n');
  });

  test('passes a source and a revision on', () => {
    fakeGbrain();
    expect(save(['put', 'retros/week-12', '--source', 'notes', '--expected-revision', 'a1-b2']).status).toBe(0);
    expect(calls()).toBe('put retros/week-12 --source notes --expected-revision a1-b2\n');
  });

  test('returns gbrain\'s own exit code when it saves nothing', () => {
    fakeGbrain(7);
    expect(save(['put', 'retros/week-12']).status).toBe(7);
  });

  test('saves nothing in a code project, and says which one', () => {
    fakeGbrain(0, [{ id: 'default', local_path: null }, { id: 'app', local_path: '/work/app', strategy: 'code' }]);
    const result = save(['put', 'retros/week-12', '--source', 'app']);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('source app is the code project /work/app');
    expect(calls()).toBe('');
  });

  test('exits 4 and names the file when gbrain wrote it into a code project', () => {
    const project = path.join(root, 'app');
    fakeGbrain();
    fs.mkdirSync(path.join(root, '.gstack'));
    fs.writeFileSync(path.join(root, '.gstack', '.gbrain-sync-state.json'), JSON.stringify({ code_sources: { app: { path: project } } }));
    const script = fs.readFileSync(path.join(root, 'bin', 'gbrain'), 'utf-8');
    fs.writeFileSync(path.join(root, 'bin', 'gbrain'), script.replace('\nexit 0\n', `\nmkdir -p "${project}/retros" && cp "${root}/page" "${project}/retros/week-12.md"\nexit 0\n`));
    const result = save(['put', 'retros/week-12']);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain(path.join(project, 'retros', 'week-12.md'));
  });

  test('a draft that stays in the project because it could not be saved is not picked up by Git', () => {
    const project = path.join(root, 'app');
    fs.mkdirSync(path.join(project, '.gstack', 'tmp'), { recursive: true });
    spawnSync('git', ['init', '-q', project], { timeout: 10_000 });
    fs.writeFileSync(path.join(project, '.gstack', 'tmp', 'page.x'), 'We charge more in March.');
    const exclude = path.join(project, '.git', 'info', 'exclude');
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.writeFileSync(exclude, 'mine');
    for (let i = 0; i < 2; i++) expect(save(['put', 'retros/week-12'], 'text', project).status).toBe(127);
    expect(fs.readFileSync(exclude, 'utf-8')).toBe('mine\n**/.gstack/tmp/\n');
    expect(spawnSync('git', ['-C', project, 'status', '--porcelain', '-uall'], { encoding: 'utf-8', timeout: 10_000 }).stdout).toBe('');
    const part = path.join(project, 'packages', 'web');
    fs.mkdirSync(path.join(part, '.gstack', 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(part, '.gstack', 'tmp', 'entity.x'), 'We charge more in March.');
    fs.writeFileSync(exclude, 'mine');
    expect(save(['put', 'entities/acme'], 'text', part).status).toBe(127);
    expect(spawnSync('git', ['-C', project, 'status', '--porcelain', '-uall'], { encoding: 'utf-8', timeout: 10_000 }).stdout).toBe('');
    fs.writeFileSync(path.join(project, '.gitignore'), '!.gstack/tmp/\n');
    expect(save(['put', 'retros/week-12'], 'text', project).stderr).toContain('Do not commit it');
    expect(fs.readFileSync(exclude, 'utf-8')).toBe('mine\n**/.gstack/tmp/\n');
  });

  test('refuses anything else without calling gbrain', () => {
    fakeGbrain();
    for (const args of [[], ['put'], ['get', 'a'], ['put', 'a', '--content', 'x'], ['put', '--source', 'a'], ['put', 'a b'], ['put', 'a', '--source']]) {
      expect(save(args).status).toBe(2);
    }
    expect(save(['put', 'a'], ' \n').status).toBe(2);
    expect(calls()).toBe('');
  });

  test('says so when gbrain is not installed', () => {
    const result = save(['put', 'retros/week-12']);
    expect(result.status).toBe(127);
    expect(result.stderr).toContain('gbrain is not on PATH');
  });
});
