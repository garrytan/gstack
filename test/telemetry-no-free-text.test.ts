/** No free text in gstack's error reports (docs/privacy.md). `error_message`
 * and `failed_step` are neither recorded nor sent, whether an older skill text
 * still passes the flags or an older gstack left a row with both on disk.
 * Each case reads the body the real gstack-telemetry-sync hands to curl;
 * curl is a stub, so nothing leaves the box. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
const MESSAGE = 'Dana Reyes could not open "Project Falcon" on build.falcon.example \\ branch dana/new-pricing: the door phrase is seven blue horses';
const STEP = 'deploy "falcon-api" for Dana, then const price = 42 \\';
const TRACES = ['Dana', 'alcon', 'pricing', 'horses', 'const price', 'error_message', 'failed_step'];
let tmp: string;

function run(cmd: string, extra: Record<string, string> = {}): string {
  const r = spawnSync('bash', ['-c', `{ ${cmd}\n} | cat; exit "\${PIPESTATUS[0]}"`], {
    cwd: tmp,
    env: {
      ...process.env as Record<string, string>,
      HOME: path.join(tmp, 'home'), GSTACK_HOME: tmp, GSTACK_STATE_ROOT: tmp, GSTACK_STATE_DIR: tmp,
      GSTACK_DIR: ROOT, GSTACK_SUPABASE_URL: 'https://telemetry.fixture.invalid', GSTACK_SUPABASE_ANON_KEY: 'fixture',
      GSTACK_SESSION_KIND: 'interactive', CI: '', GSTACK_TELEMETRY_SOURCE: '', EVALS_RUN_ID: '', GSTACK_EVAL_DIR: '',
      SENT: path.join(tmp, 'sent'), JQ_RAN: path.join(tmp, 'jq-ran'), MESSAGE, STEP,
      PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}`,
      ...extra,
    },
    encoding: 'utf-8',
    timeout: 20_000,
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}
const read = (file: string) => (fs.existsSync(path.join(tmp, file)) ? fs.readFileSync(path.join(tmp, file), 'utf-8') : '');
const rowsFile = () => path.join(tmp, 'analytics', 'skill-usage.jsonl');

function oldRow(id: string, message: string | null, step: string | null): string {
  return JSON.stringify({ v: 1, ts: '2026-12-01T00:00:00Z', event_type: 'skill_run', skill: 'qa', session_id: id,
    gstack_version: '1.113.3.0', os: 'linux', arch: 'x86_64', duration_s: 9, outcome: 'error', error_class: 'test_failed',
    error_message: message, failed_step: step, used_browse: false, sessions: 1, installation_id: null, source: 'live',
    exit_reason: 'test_failed', _repo_slug: 'owner-repo', _branch: 'main' });
}

/** Hides jq from `command -v`, so gstack-telemetry-sync takes its sed path; the jq stub records any call. */
function withoutJq(): Record<string, string> {
  fs.writeFileSync(path.join(tmp, 'bin', 'jq'), '#!/bin/sh\n: > "$JQ_RAN"\nexit 127\n', { mode: 0o755 });
  const file = path.join(tmp, 'no-jq.sh');
  fs.writeFileSync(file, 'command() { if [ "$1" = -v ] && [ "$2" = jq ]; then return 1; fi; builtin command "$@"; }\n');
  return { BASH_ENV: file };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-nofree-'));
  for (const dir of ['home', 'bin', 'analytics']) fs.mkdirSync(path.join(tmp, dir));
  fs.writeFileSync(path.join(tmp, 'bin', 'curl'), `#!/bin/sh
out=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) shift; out="$1" ;;
    @*) cat "\${1#@}" >> "$SENT" ;;
  esac
  shift
done
[ -z "$out" ] || printf '{"inserted":1}' > "$out"
printf 200
`, { mode: 0o755 });
  run(`${BIN}/gstack-config set telemetry community`);
});
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe.skipIf(process.platform === 'win32')('error reports carry no free text', () => {
  test('a new failing run that still passes both flags records and sends its fixed reason only', () => {
    run(`${BIN}/gstack-skill-end --skill qa --outcome error --session-id 99-new --tel-start 1 --error-message "$MESSAGE" --failed-step "$STEP" --exit-reason test_failed --checks failed`);
    const body = read('sent');
    const [sent] = JSON.parse(body).filter((e: any) => e.v === 1);
    expect(sent).toMatchObject({ session_id: '99-new', outcome: 'error', error_class: 'test_failed', exit_reason: 'test_failed', checks: 'failed' });
    const onDisk = fs.readFileSync(rowsFile(), 'utf-8');
    for (const trace of TRACES) {
      expect(body).not.toContain(trace);
      expect(onDisk).not.toContain(trace);
    }
  });

  test('gstack-telemetry-log ignores both flags, with or without a value', () => {
    run(`${BIN}/gstack-telemetry-log --skill qa --error-message "$MESSAGE" --failed-step "$STEP" --outcome error --error-class blocked --session-id 99-log --failed-step`);
    const [sent] = JSON.parse(read('sent'));
    expect(sent).toMatchObject({ session_id: '99-log', outcome: 'error', error_class: 'blocked' });
    for (const trace of TRACES) expect(read('sent') + fs.readFileSync(rowsFile(), 'utf-8')).not.toContain(trace);
  });

  for (const tier of ['community', 'anonymous']) {
    for (const jq of [true, false]) {
      test.skipIf(jq && !Bun.which('jq'))(`rows an older gstack left on disk are sent without both fields (${tier}, ${jq ? 'jq' : 'no jq'})`, () => {
        run(`${BIN}/gstack-config set telemetry ${tier}`);
        fs.writeFileSync(rowsFile(), [oldRow('old-both', MESSAGE, STEP), oldRow('old-null', null, null), oldRow('old-lines', `${MESSAGE}\n\t"`, STEP)].join('\n') + '\n');
        run(`${BIN}/gstack-telemetry-sync`, jq ? {} : withoutJq());
        expect(fs.existsSync(path.join(tmp, 'jq-ran'))).toBe(false);
        const body = read('sent');
        const sent = JSON.parse(body);
        expect(sent.map((e: any) => e.session_id)).toEqual(['old-both', 'old-null', 'old-lines']);
        for (const e of sent) expect(e).toMatchObject({ outcome: 'error', error_class: 'test_failed', used_browse: false, source: 'live' });
        for (const trace of TRACES) expect(body).not.toContain(trace);
      });
    }
  }

  test('without jq, a row whose free text sed cannot remove is dropped, not sent', () => {
    fs.writeFileSync(rowsFile(), oldRow('spaced', MESSAGE, STEP).replace('"error_message":', '"error_message": ') + '\n' + oldRow('next', MESSAGE, STEP) + '\n');
    run(`${BIN}/gstack-telemetry-sync`, withoutJq());
    expect(JSON.parse(read('sent')).map((e: any) => e.session_id)).toEqual(['next']);
    for (const trace of TRACES) expect(read('sent')).not.toContain(trace);
    expect(read('analytics/.last-sync-line').trim()).toBe('2');
  });
});
