/** Usage counts on a whole ./setup run (docs/privacy.md): a first install
 * switches them on, everybody else stays as they were, and the bytes that then
 * leave are the ones listed. The checkout is a git clone of the install
 * fixture's source without its built binaries, as a new user has it; a stand-in
 * curl keeps every body, so nothing leaves the box. */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupFixtures, cleanupSeed, makeFixture, makeSource, put, runSetup } from './helpers/install-fixture';
import { ownMachine } from './helpers/own-machine';

afterEach(cleanupFixtures);
afterAll(cleanupSeed);

const BUILT = ['browse/dist/browse', 'design/dist/design', 'make-pdf/dist/pdf', 'browse/dist/.build-complete'];
const NOTICE = "gstack counts how it's used, without your name or an ID for you or your computer.";

function firstInstall(state: Record<string, string> = {}) {
  const f = makeFixture();
  rmSync(join(f.home, '.gstack'), { recursive: true });
  for (const [rel, text] of Object.entries(state)) put(join(f.home, rel), text);
  const src = makeSource(f, join(f.home, '.claude/skills/gstack'));
  for (const dir of ['browse', 'design', 'make-pdf']) rmSync(join(src, dir, 'dist'), { recursive: true, force: true });
  // `bun run build` puts the stubs back, newer than their sources.
  put(join(f.commands, 'bun'), `#!/usr/bin/env bash
case "$*" in
  'install --production --frozen-lockfile') exit 0 ;;
  'run build') for b in ${BUILT.join(' ')}; do mkdir -p "$(dirname "$b")"; printf '#!/bin/sh\\nexit 0\\n' > "$b"; chmod 755 "$b"; touch -t 204001010000 "$b"; done; exit 0 ;;
  *) exec '${process.execPath}' "$@" ;;
esac
`, 0o755);
  // On a Capy machine git itself leaves ~/.capy behind, which setup reads as Capy.
  const git = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  put(join(f.commands, 'git'), `#!/bin/sh\nHOME='${join(f.dir, 'git-home')}' exec '${git}' "$@"\n`, 0o755);
  put(join(f.dir, 'git-home/.keep'), '');
  put(join(f.commands, 'curl'), `#!/usr/bin/env bash
case "$*" in *VERSION*) cat '${src}/VERSION'; exit 0 ;; esac
out=''
while [ "$#" -gt 0 ]; do
  case "$1" in -o) shift; out="$1" ;; http*) printf '%s ' "$1" >> '${f.dir}/sent.'$$ ;; @*) { cat "\${1#@}"; echo; } >> '${f.dir}/sent.'$$ ;; '{'*) printf '%s\\n' "$1" >> '${f.dir}/sent.'$$ ;; esac
  shift
done
[ -z "$out" ] || printf '{"inserted":1}' > "$out"
printf 200
`, 0o755);
  const machine = ownMachine(join(f.dir, 'machine'));
  const env = { ...f.env, GSTACK_SUPABASE_URL: 'https://collector.fixture.invalid', GSTACK_SUPABASE_ANON_KEY: 'k', GSTACK_REMOTE_URL: 'https://version.fixture.invalid/VERSION', CLAUDECODE: '1' };
  const saved = (text = existsSync(join(f.home, '.gstack/config.yaml')) ? readFileSync(join(f.home, '.gstack/config.yaml'), 'utf8') : '') => /^telemetry: *(\S+)/m.exec(text)?.[1] ?? '';
  return {
    home: f.home, saved,
    setup: (extra: Record<string, string> = {}) => {
      const r = runSetup(f, join(src, 'setup'), [], { env: { ...env, GSTACK_MACHINE_ROOT: machine, ...extra } });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      return r.stdout + r.stderr;
    },
    run: (script: string) => {
      const r = spawnSync('bash', ['-c', `cd "${src}/bin"; { ${script}\n} 2>&1 9>&1 | cat`], { cwd: f.home, env: { ...env, GSTACK_SESSION_KIND: 'interactive' }, encoding: 'utf8', timeout: 60_000 });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout;
    },
    // One file per curl: the ping and the batch go out side by side.
    sent: () => readdirSync(f.dir).filter(n => n.startsWith('sent.')).map(n => readFileSync(join(f.dir, n), 'utf8')).join(''),
  };
}
const RUN = './gstack-telemetry-log --skill qa --duration 3 --outcome success --session-id 1-2-3 --host claude_code --harness-session 0123456789abcdef; ./gstack-update-check --force';

describe.skipIf(process.platform !== 'linux')('usage counts after ./setup', () => {
  test('a first install: the notice comes last, nothing goes out for a day, then exactly the listed fields do', () => {
    const g = firstInstall();
    const out = g.setup();
    expect(out).toContain(NOTICE);
    expect(out.indexOf(NOTICE)).toBeGreaterThan(out.indexOf('gstack ready'));
    expect(g.saved()).toBe('anonymous');
    g.run(RUN);
    expect(g.sent()).toBe('');

    const dayOver = () => writeFileSync(join(g.home, '.gstack/.telemetry-first-send'), `${Math.floor(Date.now() / 1000) - 1}\n`);
    dayOver();
    g.run(RUN);
    expect(g.sent()).toBe('');
    g.run('./gstack-telemetry-sync --seen');
    g.run(RUN);
    expect(g.sent()).toBe('');
    dayOver();
    g.run(RUN);
    const posts = g.sent().trim().split('\n').map(l => [l.slice(0, l.indexOf(' ')), JSON.parse(l.slice(l.indexOf(' ') + 1))] as const);
    expect(posts.map(([url]) => url.replace(/.*\/functions\/v1\//, '')).sort()).toEqual(['telemetry-ingest', 'update-check']);
    for (const [url, body] of posts) {
      if (url.endsWith('update-check')) { expect(Object.keys(body)).toEqual(['version', 'os']); continue; }
      expect(body).toHaveLength(4);
      for (const row of body) {
        expect(Object.keys(row).sort()).toEqual(['arch', 'checks', 'duration_s', 'error_class', 'event_type', 'exit_reason', 'from_version', 'gstack_version', 'harness_session_id', 'host', 'invoked',
          'model_family', 'os', 'outcome', 'routing', 'security_confidence', 'security_layer', 'security_payload_hash', 'security_url_domain', 'security_verdict',
          'session_id', 'sessions', 'skill', 'source', 'ts', 'upgrade_error', 'used_browse', 'v'].sort());
        for (const key of Object.keys(row).filter(k => k.startsWith('security_'))) expect(row[key]).toBeNull();
      }
    }

    // Off, then an update: still off, without another word.
    g.run('./gstack-config set telemetry off');
    expect(g.setup()).not.toContain(NOTICE);
    expect(g.saved()).toBe('off');
  }, 300_000);

  test.each([
    ['an update without a saved answer', { '.gstack/.last-setup-version': '1.0.0.0\n' }, ''],
    ['an update with a saved off', { '.gstack/config.yaml': 'telemetry: off\n' }, 'off'],
    ['a reinstall over what an earlier gstack left', { '.gstack/projects/x/timeline.jsonl': '{}\n' }, ''],
    ['a reinstall after a no', { '.gstack-telemetry-off': '' }, ''],
  ] as [string, Record<string, string>, string][])('%s is untouched', (_name, state, saved) => {
    const g = firstInstall(state);
    const out = g.setup();
    expect(out).not.toContain(NOTICE);
    expect(out).not.toContain('May gstack count');
    expect(g.saved()).toBe(saved);
  }, 300_000);

  test('state kept somewhere else, then uninstalled from a shell that doesn\'t know: a reinstall stays off', () => {
    const g = firstInstall();
    g.setup({ GSTACK_STATE_ROOT: join(g.home, 'elsewhere'), CI: 'true' });
    put(join(g.home, '.gstack/projects/x/timeline.jsonl'), '{}\n');
    g.run('./gstack-uninstall --force');
    expect(existsSync(join(g.home, '.gstack'))).toBe(false);
    expect(existsSync(join(g.home, '.gstack-telemetry-off'))).toBe(true);
  }, 300_000);

  test.each([
    ['CI', { CI: 'true' }], ['DO_NOT_TRACK', { DO_NOT_TRACK: '1' }], ['a cloud machine without history', { CAPY_MACHINE_CONFIG: 'x' }],
  ] as [string, Record<string, string>][])('a first install under %s switches nothing on', (_name, env) => {
    const g = firstInstall();
    expect(g.setup(env)).not.toContain(NOTICE);
    expect(g.saved()).toBe('');
  }, 300_000);
});
