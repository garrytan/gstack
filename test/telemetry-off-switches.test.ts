/** Who is silent whatever the saved setting says, and which rows may leave the
 * machine (docs/privacy.md). The real scripts run in a temporary home, and curl
 * is a stub that keeps each body, so nothing leaves the box. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
let home = '';
let state = '';

/** The background ping and send hold fd 9, so cat ends only after they do. */
function run(cmd: string, extra: Record<string, string> = {}): string {
  const r = spawnSync('bash', ['-c', `{ ${cmd}\n} 2>&1 9>&1 | cat; exit "\${PIPESTATUS[0]}"`], {
    cwd: home, encoding: 'utf8', timeout: 30_000,
    env: {
      HOME: home, TMPDIR: home, PATH: `${path.join(home, 'shim')}:${process.env.PATH}`, GSTACK_SESSION_KIND: 'interactive',
      GSTACK_DIR: ROOT, GSTACK_SUPABASE_URL: 'https://collector.fixture.invalid', GSTACK_SUPABASE_ANON_KEY: 'k',
      GSTACK_REMOTE_URL: 'https://version.fixture.invalid/VERSION', SENT: path.join(home, 'sent'), ...extra,
    },
  });
  expect(r.status, r.stdout + r.stderr).toBe(0);
  return r.stdout;
}
const sent = () => (fs.existsSync(path.join(home, 'sent')) ? fs.readFileSync(path.join(home, 'sent'), 'utf8') : '');
const rowsFile = () => path.join(state, 'analytics', 'skill-usage.jsonl');
const rows = () => (fs.existsSync(rowsFile()) ? fs.readFileSync(rowsFile(), 'utf8').trim().split('\n').filter(Boolean) : []);
const row = (extra: object = {}) => JSON.stringify({ v: 1, ts: '2026-12-01T00:00:00Z', event_type: 'skill_run', skill: 'qa', session_id: '1-2-3',
  gstack_version: '1.0.0.0', os: 'linux', arch: 'x86_64', outcome: 'success', source: 'live', installation_id: null, _repo_slug: 'o-r', _branch: 'b', ...extra });
const write = (...lines: string[]) => fs.writeFileSync(rowsFile(), lines.map(l => `${l}\n`).join(''));
const firstSend = (at: number | string) => fs.writeFileSync(path.join(state, '.telemetry-first-send'), `${at}\n`);
const now = () => Math.floor(Date.now() / 1000);
const LOG = `"${BIN}/gstack-telemetry-log" --skill qa --duration 3 --outcome success --session-id 1-2-3`;
const SYNC = `"${BIN}/gstack-telemetry-sync"`;
const CHECK = `"${BIN}/gstack-update-check" --force`;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-off-'));
  state = path.join(home, '.gstack');
  fs.mkdirSync(path.join(state, 'analytics'), { recursive: true });
  fs.mkdirSync(path.join(home, 'shim'));
  fs.writeFileSync(path.join(home, 'shim', 'curl'), `#!/usr/bin/env bash
case "$*" in *VERSION*) cat "${ROOT}/VERSION"; exit 0 ;; esac
out=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) shift; out="$1" ;;
    @*) { cat "\${1#@}"; echo; } >> "$SENT" ;;
    '{'*) printf '%s\\n' "$1" >> "$SENT" ;;
  esac
  shift
done
[ -z "$out" ] || printf '{"inserted":1}' > "$out"
printf 200
`, { mode: 0o755 });
  fs.writeFileSync(path.join(state, 'config.yaml'), 'telemetry: anonymous\n');
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe.skipIf(process.platform === 'win32')('usage counts that nobody may log or send', () => {
  test.each(['1', 'true', 'yes'])('DO_NOT_TRACK=%s logs, sends and pings nothing, even opted in', value => {
    run(`${LOG}; ${SYNC}; ${CHECK}`, { DO_NOT_TRACK: value });
    expect(rows()).toEqual([]);
    write(row());
    run(SYNC, { DO_NOT_TRACK: value });
    expect(sent()).toBe('');
  });

  test.each(['', '0', 'false'])('DO_NOT_TRACK=%j is not a refusal', value => {
    run(LOG, { DO_NOT_TRACK: value });
    expect(rows()).toHaveLength(1);
    expect(sent()).toContain('"skill":"qa"');
  });

  test('DO_NOT_TRACK answers the first-run question', () => {
    fs.writeFileSync(path.join(state, 'config.yaml'), '');
    const start = `"${BIN}/gstack-skill-start" --skill-name qa`;
    expect(run(start, { DO_NOT_TRACK: '1' })).toMatch(/TEL_PROMPTED: yes/);
    expect(run(start)).toMatch(/TEL_PROMPTED: no/);
  });

  test('an install that switched counts on itself waits for its first send, then sends', () => {
    firstSend(now() + 3600);
    run(`${LOG}; ${CHECK}`);
    expect(rows()).toHaveLength(1);
    expect(sent()).toBe('');
    firstSend(now() - 1);
    run(`${SYNC}; ${CHECK}`);
    expect(sent()).toContain('"skill":"qa"');
    expect(sent()).toContain('"version"');
  });

  test.each(['', 'soon', '-5', '0'])('an unreadable first-send time (%j) sends nothing', value => {
    firstSend(value);
    run(`${LOG}; ${CHECK}`);
    expect(sent()).toBe('');
  });

  test.each(['CI', 'GITHUB_ACTIONS', 'JENKINS_URL', 'TEAMCITY_VERSION', 'TF_BUILD', 'CODEBUILD_BUILD_ID', 'EVALS_RUN_ID'])('%s: an install that switched counts on itself logs and sends nothing', name => {
    firstSend(now() - 1);
    run(`${LOG}; ${CHECK}`, { [name]: 'true' });
    expect(rows()).toEqual([]);
    expect(sent()).toBe('');
  });
});

describe.skipIf(process.platform === 'win32')('rows that stay on the machine', () => {
  test('only the logger\'s own rows go out, and a label that reads like a sentence stays', () => {
    write('{"skill":"qa","ts":"2026-12-01T00:00:00Z","repo":"falcon"}', row({ skill: 'why does /home/dana/falcon fail' }),
      row({ session_id: 'the door phrase is horses' }), row({ outcome: 'x'.repeat(101) }), row({ skill: 'ship' }));
    run(SYNC);
    expect(sent()).toContain('"skill":"ship"');
    for (const trace of ['falcon', 'horses', 'xxxxx', '_repo_slug', '_branch']) expect(sent()).not.toContain(trace);
    expect((sent().match(/"v":1/g) ?? [])).toHaveLength(1);
  });

  test('a long stretch of rows that stay never holds back the rows behind it', () => {
    write(...Array.from({ length: 150 }, () => '{"skill":"qa","ts":"2026-12-01T00:00:00Z"}'), row({ skill: 'ship' }));
    run(`${SYNC}; ${SYNC}`);
    expect(sent()).toContain('"skill":"ship"');
  });

  test('--show prints what the next send holds, byte for byte, and sends nothing', () => {
    write('{"skill":"qa","repo":"falcon"}', row(), row({ skill: 'ship' }));
    const shown = run(`${SYNC} --show`).split('\n').filter(l => l.startsWith('{"v":1'));
    expect(sent()).toBe('');
    run(SYNC);
    expect(sent().trim()).toBe(`[${shown.join(',')}]`);
    expect(run(`${SYNC} --show`)).toContain('Nothing else is waiting');
  });

  test('--show says off when counts are off', () => {
    fs.writeFileSync(path.join(state, 'config.yaml'), 'telemetry: off\n');
    write(row());
    expect(run(`${SYNC} --show`)).toBe('Usage counts are off: nothing is sent.\n');
  });
});

describe.skipIf(process.platform === 'win32')('turning usage counts off deletes what was not sent yet', () => {
  const CONFIG = `"${BIN}/gstack-config"`;
  const START = `"${BIN}/gstack-skill-start" --skill-name qa`;
  const config = (text: string) => fs.writeFileSync(path.join(state, 'config.yaml'), text);
  const LOCAL = '{"skill":"qa","ts":"2026-12-01T00:00:00Z","repo":"falcon"}';
  /** One row already sent, then two waiting and one that only this machine reads. */
  const waiting = () => {
    write(row({ skill: 'sent-before' }), LOCAL, row({ skill: 'old-one' }), row({ skill: 'old-two' }));
    fs.writeFileSync(path.join(state, 'analytics', '.last-sync-line'), '1\n');
    fs.writeFileSync(path.join(state, 'analytics', '.pending-9'), '{"skill":"old-three","ts":"2026-12-01T00:00:00Z","session_id":"9","gstack_version":"1.0.0.0"}\n');
  };
  const onAgain = () => run(`${CONFIG} set telemetry anonymous; ${LOG}; rm -f "${state}/analytics/.last-sync-time"; ${SYNC}`);

  test.each([
    ['gstack-config set telemetry off', () => run(`${CONFIG} set telemetry off`)],
    ['gstack-config unset telemetry', () => run(`${CONFIG} unset telemetry`)],
    ['an edited config file', () => { config('telemetry: off\n'); run(START); }],
    ['an edited config file and no skill run before counts are on again', () => config('telemetry: off\n')],
    ['DO_NOT_TRACK', () => run(START, { DO_NOT_TRACK: '1' })],
  ])('%s', (_name, off) => {
    waiting();
    off();
    onAgain();
    expect(sent()).toContain('"skill":"qa"');
    for (const old of ['old-', 'sent-before']) expect(sent()).not.toContain(old);
    expect(rows().join('\n')).not.toContain('old-');
    expect(rows().slice(0, 2)).toEqual([row({ skill: 'sent-before' }), LOCAL]);
  });

  test('counts that stay on keep what is waiting', () => {
    waiting();
    run(`${CONFIG} set telemetry community; ${CONFIG} set proactive core; ${START}; ${SYNC}`);
    expect(sent()).toContain('old-one');
    expect(sent()).toContain('old-two');
  });

  test('off in ~/.gstack also stops what waits in another state folder', () => {
    const other = path.join(home, 'other');
    fs.mkdirSync(path.join(other, 'analytics'), { recursive: true });
    fs.writeFileSync(path.join(other, 'analytics', 'skill-usage.jsonl'), `${row({ skill: 'old-one' })}\n`);
    run(`${CONFIG} set telemetry off; ${CONFIG} set telemetry anonymous`);
    run(`${SYNC}; ${LOG}`, { GSTACK_HOME: other });
    expect(sent()).toContain('"skill":"qa"');
    expect(sent()).not.toContain('old-one');
  });

  test('a send that is already running stops, and what was sent before never goes out twice', () => {
    waiting();
    // The switch flips while the send is writing its receipt, after it read the rows.
    const lib = path.join(home, 'gstack');
    fs.mkdirSync(lib);
    for (const name of ['lib', 'supabase', 'VERSION', 'package.json']) fs.symlinkSync(path.join(ROOT, name), path.join(lib, name));
    fs.cpSync(BIN, path.join(lib, 'bin'), { recursive: true });
    const receipt = path.join(lib, 'bin', 'gstack-egress-receipt');
    fs.renameSync(receipt, `${receipt}.real`);
    fs.writeFileSync(receipt, `#!/usr/bin/env bash
[ "$1" != write ] || { ${CONFIG} set telemetry off; ${CONFIG} set telemetry anonymous; }
exec "$0.real" "$@"
`, { mode: 0o755 });
    run(`"${lib}/bin/gstack-telemetry-sync"`, { GSTACK_DIR: lib });
    expect(sent()).toBe('');
    onAgain();
    expect(sent()).toContain('"skill":"qa"');
    for (const old of ['old-', 'sent-before']) expect(sent()).not.toContain(old);
  });

  test('a send whose bytes already left saves its place in the file, so nothing goes out twice', () => {
    waiting();
    const curl = path.join(home, 'shim', 'curl');
    fs.renameSync(curl, `${curl}.real`);
    fs.writeFileSync(curl, `#!/usr/bin/env bash\n[ -e "$HOME/flipped" ] || { : > "$HOME/flipped"; ${CONFIG} set telemetry off; }\nexec "$0.real" "$@"\n`, { mode: 0o755 });
    run(SYNC);
    expect(sent().match(/old-one/g)).toHaveLength(1);
    onAgain();
    expect(sent()).toContain('"skill":"qa"');
    expect(sent().match(/old-one/g)).toHaveLength(1);
    expect(sent()).not.toContain('sent-before');
  });

  test('when deleting fails it says so in one line, counts are off, and the rows still never go out', () => {
    waiting();
    fs.writeFileSync(path.join(home, 'shim', 'awk'), `#!/usr/bin/env bash\ncase "$*" in *'"v'*) exit 1 ;; esac\nexec "${Bun.which('awk')}" "$@"\n`, { mode: 0o755 });
    const said = run(`${CONFIG} set telemetry off`);
    expect(said.trim().split('\n')).toHaveLength(1);
    expect(said).toContain("couldn't delete");
    expect(said).toContain(path.join(state, 'analytics'));
    expect(run(`${CONFIG} get telemetry`).trim()).toBe('off');
    expect(rows().join('\n')).toContain('old-one');
    onAgain();
    expect(sent()).not.toContain('old-');
  });
});

describe.skipIf(process.platform === 'win32')('uninstall remembers a no', () => {
  const trace = () => fs.existsSync(path.join(home, '.gstack-telemetry-off'));
  test.each([['telemetry: off\n', true], ['telemetry: false\n', true], ['auto_upgrade: true\n', true], ['telemetry: anonymous\n', false]])('%j', (config, left) => {
    fs.writeFileSync(path.join(state, 'config.yaml'), config);
    run(`"${BIN}/gstack-uninstall" --force`);
    expect(fs.existsSync(state)).toBe(false);
    expect(trace()).toBe(left);
  });

  // An OpenClaw or Hermes install writes no .last-setup-version.
  test.each(['.setup-ran', '.last-setup-version', 'installs.tsv', 'sessions/1'])('somebody who never answered, known by %s', name => {
    fs.rmSync(state, { recursive: true });
    fs.mkdirSync(path.dirname(path.join(state, name)), { recursive: true });
    fs.writeFileSync(path.join(state, name), '');
    run(`"${BIN}/gstack-uninstall" --force`);
    expect(trace()).toBe(true);
  });

  test('somebody who never answered and keeps gstack\'s state somewhere else', () => {
    fs.rmSync(state, { recursive: true });
    fs.mkdirSync(path.join(home, 'elsewhere'));
    fs.writeFileSync(path.join(home, 'elsewhere/installs.tsv'), '');
    run(`"${BIN}/gstack-uninstall" --force`, { GSTACK_STATE_ROOT: path.join(home, 'elsewhere') });
    expect(trace()).toBe(true);
  });

  test.each(['a file', 'a link'])('%s already there keeps its content', kind => {
    fs.writeFileSync(path.join(state, 'config.yaml'), 'telemetry: off\n');
    const mine = path.join(home, kind === 'a link' ? 'mine' : '.gstack-telemetry-off');
    fs.writeFileSync(mine, 'mine\n');
    if (kind === 'a link') fs.symlinkSync(mine, path.join(home, '.gstack-telemetry-off'));
    run(`"${BIN}/gstack-uninstall" --force`);
    expect(fs.readFileSync(mine, 'utf8')).toBe('mine\n');
  });

  test('--keep-state keeps the setting itself, so it leaves no extra file', () => {
    fs.writeFileSync(path.join(state, 'config.yaml'), 'telemetry: off\n');
    run(`"${BIN}/gstack-uninstall" --force --keep-state || [ $? = 2 ]`);
    expect(trace()).toBe(false);
  });
});
