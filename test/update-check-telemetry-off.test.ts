/**
 * bin/gstack-update-check pings gstack's collector (version and OS) only when
 * the telemetry setting is exactly anonymous or community. The real script runs
 * in a temporary home with a stand-in curl that logs each URL.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const COLLECTOR = 'https://collector.example.invalid';
let home = '';

/** Collector requests from one update check. The background ping holds fd 9, so cat ends only after it does. */
function pings(config: string, set?: string): number {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-upd-tel-'));
  const [state, shim, log] = ['.gstack', 'shim', 'curl.log'].map(p => path.join(home, p)) as [string, string, string];
  for (const d of [state, shim]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(shim, 'curl'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${log}"\ncase "$*" in *VERSION*) cat "${path.join(ROOT, 'VERSION')}" ;; esac\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(state, 'config.yaml'), config);
  const env = {
    PATH: `${shim}:${process.env.PATH}`, HOME: home, TMPDIR: home, GSTACK_STATE_ROOT: state, GSTACK_DIR: ROOT,
    GSTACK_REMOTE_URL: 'https://version.example.invalid/VERSION', GSTACK_SUPABASE_URL: COLLECTOR, GSTACK_SUPABASE_ANON_KEY: 'k',
  };
  const run = (script: string) => spawnSync('bash', ['-c', script], { cwd: home, encoding: 'utf8', timeout: 30_000, env });
  if (set !== undefined) run(`"${ROOT}/bin/gstack-config" set telemetry '${set}'`);
  const r = run(`{ "${ROOT}/bin/gstack-update-check" --force >/dev/null 2>&1; } 9>&1 | cat`);
  expect(r.status, r.stderr).toBe(0);
  const urls = fs.readFileSync(log, 'utf8').split('\n');
  expect(urls.some(u => u.includes('version.example.invalid'))).toBe(true);
  return urls.filter(u => u.includes(COLLECTOR)).length;
}

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

// The stand-in curl is a bash script on a colon-joined PATH, which a Windows drive letter breaks; the rule itself is plain bash.
describe.skipIf(process.platform === 'win32')('gstack-update-check pings the collector only when telemetry is on', () => {
  // Value: protects=someone who turned telemetry off in any spelling sends no version or OS; fails_when=the ping goes out for a value other than
  //   anonymous or community; why_new=false, OFF, none and a quoted or commented off still pinged; seam=the real script with a stand-in curl;
  //   no_claim=what the collector stores
  test.each(['telemetry: false\n', 'telemetry: OFF\n', 'telemetry: none\n', 'telemetry: "off"\n', 'telemetry: off   # no thanks\n', 'telemetry: off\n', ''])('%j sends nothing', config => {
    expect(pings(config)).toBe(0);
  });

  test('gstack-config set telemetry false sends nothing', () => {
    expect(pings('', 'false')).toBe(0);
  });

  test.each(['anonymous', 'community'])('%s sends one', tier => {
    expect(pings(`telemetry: ${tier}\n`)).toBe(1);
  });

  // Value: protects=someone who turned update checks off sends no update ping by running /gstack-upgrade; fails_when=--force pings with
  //   update_check false, or does not look for a new version at all; why_new=--force now looks for them too; seam=the real script with a stand-in curl
  test('with update checks off, --force looks for a new version and sends nothing', () => {
    expect(pings('telemetry: community\nupdate_check: false\n')).toBe(0);
  });
});
