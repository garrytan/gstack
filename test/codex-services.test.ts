/**
 * lib/codex-services.ts: a Codex run gstack starts for its own work gets none
 * of the user's connected services, and gstack-codex-probe passes that on.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { codexServiceArgs, hasCodexServiceArgs } from '../lib/codex-services';
import { classifyOutsideReview } from '../lib/outside-review-result';
import { spawnSync } from '../lib/spawn-sync';

const PROBE = path.resolve(import.meta.dir, '..', 'bin', 'gstack-codex-probe');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-services-')));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
const OFF = ['-c', 'features.apps=false', '-c', 'features.plugins=false'];
const WITHOUT_CONFIG = [...OFF, '--ignore-user-config'];

/** A made-up codex: `mcp list` answers with the servers.json of the folder it runs in; anything else is logged. */
function fake(servers: unknown, listing = 'cat servers.json') {
  const dir = fs.mkdtempSync(path.join(TMP, 'f-'));
  const project = path.join(dir, 'project');
  const log = path.join(dir, 'runs');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'servers.json'), JSON.stringify(servers));
  const codex = path.join(dir, 'codex');
  fs.writeFileSync(codex, `#!/usr/bin/env bash
case " $* " in *" mcp list "*) ${listing}; exit ;; esac
printf '%s\\n' "$@" > '${log}'
cat >> '${log}'
`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, HOME: dir, CODEX_HOME: path.join(dir, '.codex'), GSTACK_HOME: path.join(dir, 'state') };
  return { dir, project, env, ran: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) };
}
const servers = (...names: string[]) => names.map(name => ({ name, enabled: true }));

describe.skipIf(process.platform === 'win32')('codexServiceArgs', () => {
  test('names every server Codex has in the folder of the run, whatever its name', () => {
    const f = fake(servers('mail', 'my notes', "it's", 'dot.ted'));
    const value = `mcp_servers={mail={enabled=false},"my notes"={enabled=false},"it's"={enabled=false},"dot.ted"={enabled=false}}`;
    expect(codexServiceArgs({ env: f.env, cwd: f.project })).toEqual([...OFF, '-c', value]);
    expect(Bun.TOML.parse(value) as unknown).toEqual({ mcp_servers: Object.fromEntries(['mail', 'my notes', "it's", 'dot.ted'].map(name => [name, { enabled: false }])) });
    for (const args of [['-C', f.project], ['--cd', 'project'], [`--cd=${f.project}`], ['-Cproject'], ['-c', 'x=1', '-C', f.project]]) {
      expect(codexServiceArgs({ env: f.env, cwd: f.dir, args })).toEqual([...OFF, '-c', value]);
    }
  });

  test('without a list the run goes without the user config', () => {
    const inProject = (f: ReturnType<typeof fake>) => codexServiceArgs({ env: f.env, cwd: f.project });
    expect(inProject(fake([]))).toEqual([...OFF, '-c', 'mcp_servers={}']);
    expect(inProject(fake([], 'exit 1'))).toEqual(WITHOUT_CONFIG);
    expect(inProject(fake([], 'echo no json'))).toEqual(WITHOUT_CONFIG);
    expect(inProject(fake([{ title: 'no name' }]))).toEqual(WITHOUT_CONFIG);
    expect(codexServiceArgs({ codexBin: 'no-such-codex' })).toEqual(WITHOUT_CONFIG);
  });

  test('every form it gives counts as switched off', () => {
    for (const f of [fake([]), fake(servers('mail', 'my notes', "it's", 'a "b"')), fake([], 'exit 1')]) {
      expect(hasCodexServiceArgs(codexServiceArgs({ env: f.env, cwd: f.project }))).toBe(true);
    }
  });
});

test('hasCodexServiceArgs refuses anything less, and anything that switches a service back on', () => {
  const good = [...OFF, '-c', 'mcp_servers={mail={enabled=false}}'];
  expect(hasCodexServiceArgs(good)).toBe(true);
  for (const bad of [
    [], OFF, good.slice(2), ['-c', 'features.apps=false', '-c', 'mcp_servers={}'], ['--ignore-user-config'], ['--', ...good],
    [...OFF, '-c', 'mcp_servers={mail={enabled=true}}'], [...OFF, '-c', "mcp_servers={mail={enabled=false},notes={command='x'}}"],
    [...good, '-c', 'mcp_servers.notes.command=x'], [...good, '-c', 'mcp_servers={}'], [...WITHOUT_CONFIG, '--config=mcp_servers.notes.command=x'],
    [...good, '-c', 'features.apps=true'], [...good, '-c', 'features={apps=true}'], [...good, '--enable', 'apps'], [...good, '--enable=plugins'],
  ]) expect(hasCodexServiceArgs(bad), JSON.stringify(bad)).toBe(false);
});

describe.skipIf(process.platform === 'win32')('gstack-codex-probe run-with-timeout', () => {
  const run = (f: ReturnType<typeof fake>, ...args: string[]) =>
    spawnSync(PROBE, ['run-with-timeout', '--user-invoked', '20', ...args], { cwd: f.project, env: f.env, input: 'the prompt', encoding: 'utf8' });

  test('puts the settings behind exec and review and keeps the rest and the prompt', () => {
    const f = fake(servers('mail', 'my notes'));
    const set = [...OFF, '-c', 'mcp_servers={mail={enabled=false},"my notes"={enabled=false}}'];
    expect(run(f, 'codex', 'exec', '-', '-c', 'a="b c"', '--json').status).toBe(0);
    expect(f.ran()).toEqual(['exec', '-', '-c', 'a="b c"', '--json', ...set, 'the prompt']);
    run(f, 'codex', 'exec', 'resume', 'some-id', '-');
    expect(f.ran()).toEqual(['exec', 'resume', 'some-id', '-', ...set, 'the prompt']);
    run(f, 'codex', 'review', '--uncommitted');
    expect(f.ran()).toEqual(['review', '--uncommitted', ...set, 'the prompt']);
    run(f, 'codex', 'exec', '--json', '--', 'some text');
    expect(f.ran()).toEqual(['exec', ...set, '--json', '--', 'some text', 'the prompt']);
  });

  test('other commands are left as they are', () => {
    const f = fake(servers('mail'));
    run(f, 'codex', 'features', 'list');
    expect(f.ran()).toEqual(['features', 'list', 'the prompt']);
    expect(run(f, 'echo', 'exec', 'x').stdout).toBe('exec x\n');
  });

  test('a Codex that lists nothing still runs without the user config', () => {
    const f = fake([], 'exit 1');
    const res = run(f, 'codex', 'exec', '-');
    expect(f.ran()).toEqual(['exec', '-', ...WITHOUT_CONFIG, 'the prompt']);
    expect(res.stderr.split('\n').filter(line => line.includes('runs without your Codex settings'))).toHaveLength(1);
  });

  test('a review then goes through codex exec review, which can leave the user config out', () => {
    const f = fake([], 'exit 1');
    for (const [args, ran] of [
      [['--uncommitted', '-c', 'a="b c"'], ['--uncommitted', '-c', 'a="b c"', ...WITHOUT_CONFIG]],
      [['--base', 'main', '--', 'some text'], [...WITHOUT_CONFIG, '--base', 'main', '--', 'some text']],
    ]) {
      const res = run(f, 'codex', 'review', ...args!);
      expect([res.status, f.ran()]).toEqual([0, ['exec', 'review', ...ran!, 'the prompt']]);
      expect(res.stderr.split('\n').filter(line => line.includes('this review runs without your Codex settings'))).toHaveLength(1);
    }
  });

  test('it is still seen as a review when the model is looked up', () => {
    const model = (...args: string[]) => spawnSync('bash', ['-c', 'source "$1" && shift && _gstack_codex_extract_model_arg "$@"', 'bash', PROBE, ...args], { env: fake([]).env, encoding: 'utf8', timeout: 30_000 }).stdout;
    const set = ['-c', 'review_model="made-up"', '--ignore-user-config'];
    expect([model('review', ...set), model('exec', 'review', ...set), model('exec', ...set)]).toEqual(['made-up', 'made-up', '']);
  });

  test('a Codex too old for that runs nothing and says why', () => {
    const f = fake([], "exit 1 ;; *' --help '*) echo 'Usage: codex exec [OPTIONS]'");
    for (const sub of ['review', 'exec']) {
      const res = run(f, 'codex', sub, '-');
      expect(res.status).toBe(1);
      expect(res.stderr).toContain(`Codex ${sub} unavailable: `);
      expect(classifyOutsideReview({ text: res.stdout, gate: 'review', stderr: res.stderr, exit: res.status! }))
        .toMatchObject({ verdict: 'unavailable', detail: expect.stringContaining('update Codex') });
    }
    expect(f.ran).toThrow();
  });
});
