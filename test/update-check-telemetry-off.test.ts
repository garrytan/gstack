/**
 * bin/gstack-update-check pings gstack's collector (version and OS) only when
 * the telemetry setting is exactly anonymous or community, and never when the
 * update reminders are off. The real script runs in a temporary home with a
 * stand-in curl that logs each URL.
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
});

/** `/gstack-upgrade` typed by a person: the skill's own first command, run as written against a 1.0.0 install. */
function typedUpgrade(config: string, opts: { online?: boolean; script?: boolean; version?: string } = {}) {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-upd-typed-'));
  const [state, shim, install, log] = ['.gstack', 'shim', '.claude/skills/gstack', 'net.log'].map(p => path.join(home, p)) as [string, string, string, string];
  for (const d of [state, shim, install]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(install, 'VERSION'), `${opts.version ?? '1.0.0'}\n`);
  if (opts.script !== false) for (const d of ['bin', 'lib']) fs.symlinkSync(path.join(ROOT, d), path.join(install, d));
  fs.writeFileSync(path.join(state, 'config.yaml'), config);
  const answer = opts.online === false ? 'exit 6' : 'case "$*" in *VERSION*) echo 1.0.1 ;; esac';
  fs.writeFileSync(path.join(shim, 'curl'), `#!/usr/bin/env bash\nprintf 'curl %s\\n' "$*" >> "${log}"\n${answer}\n`, { mode: 0o755 });
  const refs = opts.online === false ? 'exit 128' : `printf '%s\\trefs/heads/main\\n' ${'a'.repeat(40)}`;
  fs.writeFileSync(path.join(shim, 'git'), `#!/usr/bin/env bash\ncase "$1" in ls-remote) printf 'git %s\\n' "$*" >> "${log}"; ${refs} ;; *) exit 1 ;; esac\n`, { mode: 0o755 });
  const skill = fs.readFileSync(path.join(ROOT, 'gstack-upgrade/SKILL.md'), 'utf8');
  const command = /\n## Standalone usage\n[\s\S]*?```bash\n([\s\S]*?)```/.exec(skill)![1]!;
  const r = spawnSync('bash', ['-c', `{ ${command}\n} 9>&1 | cat`], {
    cwd: home, encoding: 'utf8', timeout: 30_000,
    env: { PATH: `${shim}:${process.env.PATH}`, HOME: home, TMPDIR: home, GSTACK_STATE_ROOT: state, GSTACK_SESSION_KIND: 'interactive', GSTACK_SUPABASE_URL: COLLECTOR, GSTACK_SUPABASE_ANON_KEY: 'k' },
  });
  expect(r.status, r.stderr).toBe(0);
  const read = (f: string) => fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
  return {
    said: r.stdout.trim(), config: read(path.join(state, 'config.yaml')), events: read(path.join(state, 'analytics/skill-usage.jsonl')),
    hosts: [...new Set([...read(log).matchAll(/https?:\/\/([^/\s]+)/g)].map(m => m[1]!))].sort(),
  };
}

describe.skipIf(process.platform === 'win32')('a typed /gstack-upgrade after "Never ask again"', () => {
  const OFF = 'telemetry: community\nupdate_check: false\n';
  const GITHUB = ['github.com', 'raw.githubusercontent.com'];

  // Value: protects=someone who turned the check off gets the newest version when they ask, and only GitHub hears of it (docs/privacy.md);
  //   fails_when=the check stays silent (#6026), pings the collector, or logs an upgrade_prompted event for a later upload; why_new=a typed
  //   upgrade now checks with update_check false; seam=the skill's command with stand-in curl and git; no_claim=what the upgrade after it sends
  test('finds the new version, asks only GitHub, sends and logs nothing for Supabase, and leaves the choice as it was', () => {
    expect(typedUpgrade(OFF)).toEqual({ said: 'UPGRADE_AVAILABLE 1.0.0 1.0.1', config: OFF, events: '', hosts: GITHUB });
    fs.rmSync(home, { recursive: true, force: true });
    const on = typedUpgrade('telemetry: community\n');
    expect(on.said).toBe('UPGRADE_AVAILABLE 1.0.0 1.0.1');
    expect(on.hosts).toEqual(['collector.example.invalid', ...GITHUB]);
    expect(on.events).toContain('upgrade_prompted');
  });

  test.each([
    ['this is the newest version', { version: '1.0.1' }, /^UP_TO_DATE 1\.0\.1$/],
    ['no network', { online: false }, /^CHECK_FAILED could not read the remote gstack version from /],
    ['a broken install', { script: false }, /^CHECK_FAILED .*gstack-update-check did not run$/],
  ] as [string, Parameters<typeof typedUpgrade>[1], RegExp][])('%s: it says so', (_name, opts, said) => {
    expect(typedUpgrade(OFF, opts).said).toMatch(said);
  });
});
