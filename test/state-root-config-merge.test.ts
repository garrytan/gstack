/**
 * Privacy and egress opt-outs never become more permissive when the state
 * root moves (W1): merged keys and trust-policy deny tiers take the most
 * restrictive value across the resolved root and $HOME/.gstack. These are the
 * dedicated merge tests, so they unset GSTACK_TEST_LEGACY_ROOT (test-setup.ts)
 * and use a fake HOME instead.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readConfigKey } from '../lib/state-root';
import { repoPolicyTier, repoPolicyTierBatch } from '../lib/gbrain-repo-policy-client';
import { CAPY_LAUNCH_MARKERS } from '../scripts/lib/shard-engine';
import { shipFixture } from './helpers/ship-bin-fixture';

const ROOT = path.resolve(import.meta.dir, '..');
const CONFIG = path.join(ROOT, 'bin', 'gstack-config');
const POLICY = path.join(ROOT, 'bin', 'gstack-gbrain-repo-policy');

let tmp: string, home: string, legacy: string, resolved: string, env: Record<string, string>;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gstack merge's-"));
  home = path.join(tmp, 'home');
  legacy = path.join(home, '.gstack');
  resolved = path.join(tmp, 'custom');
  fs.mkdirSync(legacy, { recursive: true });
  fs.mkdirSync(resolved, { recursive: true });
  env = {
    ...(process.env as Record<string, string>),
    HOME: home, GSTACK_HOME: resolved, GSTACK_STATE_ROOT: '', GSTACK_STATE_DIR: '', CLAUDE_PLUGIN_DATA: '',
  };
  delete env.GSTACK_TEST_LEGACY_ROOT;
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function config(args: string[], extra: Record<string, string> = {}) {
  return spawnSync('bash', [CONFIG, ...args], { env: { ...env, ...extra }, encoding: 'utf-8', timeout: 20_000 });
}

describe('merged config keys', () => {
  test('a restrictive $HOME/.gstack only applies when GSTACK_TEST_LEGACY_ROOT does not redirect the second root', () => {
    fs.writeFileSync(path.join(legacy, 'config.yaml'), 'telemetry: off\n');
    fs.writeFileSync(path.join(resolved, 'config.yaml'), 'telemetry: community\n');
    expect(config(['get', 'telemetry']).stdout).toBe('off');
    const emptyLegacy = path.join(tmp, 'empty-legacy');
    fs.mkdirSync(emptyLegacy);
    expect(config(['get', 'telemetry'], { GSTACK_TEST_LEGACY_ROOT: emptyLegacy }).stdout).toBe('community');
    expect(readConfigKey('telemetry', { ...env, GSTACK_TEST_LEGACY_ROOT: emptyLegacy })).toBe('community');
    expect(readConfigKey('telemetry', env)).toBe('off');
  });

  test('codex_reviews: disabled in $HOME/.gstack survives a later unrelated set in a different resolved root', () => {
    fs.writeFileSync(path.join(legacy, 'config.yaml'), 'codex_reviews: disabled\n');
    expect(config(['set', 'explain_level', 'terse']).status).toBe(0);
    expect(config(['set', 'codex_reviews', 'enabled']).status).toBe(0);
    expect(config(['get', 'codex_reviews']).stdout).toBe('disabled');
  });

  test('proactive: true in the resolved root wins even when $HOME/.gstack says false (not a merged key)', () => {
    fs.writeFileSync(path.join(legacy, 'config.yaml'), 'proactive: false\n');
    expect(config(['set', 'proactive', 'true']).status).toBe(0);
    expect(config(['get', 'proactive']).stdout).toBe('true');
  });

  test('set names the receiving root and the overriding root, and the printed command changes the merged value', () => {
    fs.writeFileSync(path.join(legacy, 'config.yaml'), 'codex_reviews: disabled\n');
    const r = config(['set', 'codex_reviews', 'enabled']);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain(`gstack-config: set codex_reviews in ${resolved}/config.yaml, but codex_reviews is still 'disabled': ${legacy}/config.yaml sets that more restrictive value`);
    expect(r.stderr).toContain('docs/state-root.md');
    const fix = r.stderr.split('\n').find((l) => l.startsWith('fix: '))!;
    const quoted = (v: string) => spawnSync('bash', ['-c', 'printf %q "$1"', '_', v], { encoding: 'utf-8', timeout: 20_000 }).stdout;
    expect(fix).toContain(`GSTACK_STATE_ROOT=${quoted(legacy)} `);
    const command = fix.slice('fix: '.length).replace(/ \(https:.*\)$/, '');
    expect(spawnSync('bash', ['-c', command], { env, encoding: 'utf-8', timeout: 20_000 }).status).toBe(0);
    expect(config(['get', 'codex_reviews']).stdout).toBe('enabled');
  });

  test('the printed recovery command runs from an install path containing a space and an apostrophe', () => {
    const install = path.join(tmp, "inst all's", 'bin');
    fs.cpSync(path.join(ROOT, 'bin'), install, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'config.yaml'), 'codex_reviews: disabled\n');
    const r = spawnSync('bash', [path.join(install, 'gstack-config'), 'set', 'codex_reviews', 'enabled'], { env, encoding: 'utf-8', timeout: 20_000 });
    expect(r.status).toBe(0);
    const fix = r.stderr.split('\n').find((l) => l.startsWith('fix: '))!;
    const command = fix.slice('fix: '.length).replace(/ \(https:.*\)$/, '');
    const ran = spawnSync('bash', ['-c', command], { env, encoding: 'utf-8', timeout: 20_000 });
    expect(ran.stderr).toBe('');
    expect(ran.status).toBe(0);
    expect(config(['get', 'codex_reviews']).stdout).toBe('enabled');
  });

  test('a set with no overriding root stays silent', () => {
    fs.writeFileSync(path.join(legacy, 'config.yaml'), 'telemetry: anonymous\n');
    const r = config(['set', 'telemetry', 'off']);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
  });

  test('list shows the winning root for merged keys and a disagreement line when root variables differ', () => {
    fs.writeFileSync(path.join(legacy, 'config.yaml'), 'telemetry: off\n');
    fs.writeFileSync(path.join(resolved, 'config.yaml'), 'telemetry: community\nproactive: false\n');
    const plain = config(['list']).stdout;
    expect(plain).toContain(`telemetry:               off (set, ${legacy})`);
    expect(plain).toContain('proactive:               false (set)');
    expect(plain).not.toContain('root-selecting variables disagree');
    // Two variables naming the same directory agree, even when the path contains spaces.
    expect(config(['list'], { GSTACK_STATE_ROOT: resolved }).stdout).not.toContain('root-selecting variables disagree');
    const other = path.join(tmp, 'other');
    const disagree = config(['list'], { GSTACK_STATE_DIR: other }).stdout;
    expect(disagree).toContain(`# note: root-selecting variables disagree: GSTACK_HOME=${resolved} GSTACK_STATE_DIR=${other}; using ${resolved} (GSTACK_HOME wins).`);
    expect(disagree).toContain('gstack-paths --explain');
  });
});

describe('trust-policy deny tiers merge through bin/gstack-gbrain-repo-policy', () => {
  const url = 'https://github.com/acme/secret';
  function policy(args: string[], input?: string) {
    return spawnSync('bash', [POLICY, ...args], { env, input, encoding: 'utf-8', timeout: 20_000 });
  }

  test('a deny in $HOME/.gstack wins over read-write in the resolved root, for get, get --batch and the client', () => {
    expect(policy(['set', url, 'read-write']).status).toBe(0);
    fs.writeFileSync(path.join(legacy, 'gbrain-repo-policy.json'), JSON.stringify({ _schema_version: 2, 'github.com/acme/secret': 'deny' }));
    expect(policy(['get', url]).stdout.trim()).toBe('deny');
    expect(policy(['get', '--batch'], `${url}\nhttps://github.com/acme/other\n`).stdout).toBe('deny\nnone\n');
    expect(repoPolicyTier(url, env).tier).toBe('deny');
    expect(repoPolicyTierBatch([url], env).get(url)?.tier).toBe('deny');
  });

  test('a legacy store alone still denies, and a legacy read-write never loosens the resolved tier', () => {
    fs.writeFileSync(path.join(legacy, 'gbrain-repo-policy.json'), JSON.stringify({ _schema_version: 2, 'github.com/acme/secret': 'deny', 'github.com/acme/open': 'read-write' }));
    expect(repoPolicyTier(url, env).tier).toBe('deny');
    expect(policy(['get', '--batch'], `${url}\n`).stdout).toBe('deny\n');
    expect(policy(['set', 'https://github.com/acme/open', 'read-only']).status).toBe(0);
    expect(policy(['get', 'https://github.com/acme/open']).stdout.trim()).toBe('read-only');
    expect(fs.readFileSync(path.join(legacy, 'gbrain-repo-policy.json'), 'utf-8')).toContain('"read-write"');
  });
});

describe('test preload hermeticity', () => {
  test('bun test strips an inherited GSTACK_STATE_ROOT / GSTACK_STATE_DIR with one line each, and redirects the legacy root', () => {
    const probe = path.join(tmp, 'probe.test.ts');
    fs.writeFileSync(probe, [
      "import { test, expect } from 'bun:test';",
      "import { resolveStateRoot } from '" + path.join(ROOT, 'lib', 'state-root.ts').replace(/\\/g, '/') + "';",
      "test('probe', () => {",
      "  expect(process.env.GSTACK_STATE_ROOT).toBeUndefined();",
      "  expect(process.env.GSTACK_STATE_DIR).toBeUndefined();",
      "  expect(process.env.GSTACK_TEST_LEGACY_ROOT).toBeTruthy();",
      "  expect(resolveStateRoot()).toBe(process.env.GSTACK_HOME);",
      "});",
    ].join('\n'));
    const r = spawnSync('bun', ['test', '--preload', path.join(ROOT, 'test-setup.ts'), probe], {
      cwd: tmp,
      env: { ...env, GSTACK_HOME: resolved, GSTACK_STATE_ROOT: path.join(tmp, 'ambient'), GSTACK_STATE_DIR: path.join(tmp, 'ambient2') },
      encoding: 'utf-8',
      timeout: 60_000,
    });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('test-setup: stripped inherited GSTACK_STATE_ROOT; tests isolate state via GSTACK_HOME');
    expect(r.stderr).toContain('test-setup: stripped inherited GSTACK_STATE_DIR; tests isolate state via GSTACK_HOME');
    expect(r.stderr.match(/test-setup: stripped/g)?.length).toBe(2);
  });

  test('bun test strips every variable the Capy launch file exports and the plugin state root (GSTA-666)', () => {
    const exported = [...fs.readFileSync(path.join(ROOT, 'bin', 'gstack-capy-install'), 'utf-8').matchAll(/echo "export (GSTACK_[A-Z_]+)=/g)].map(m => m[1]);
    expect(exported).toEqual(expect.arrayContaining(['GSTACK_STATE_ROOT', 'GSTACK_CAPY', 'GSTACK_PREFERENCES_FILE', 'GSTACK_LOADOUT_SKILL_ROOT']));
    const leaked = [...new Set([...exported, 'CLAUDE_PLUGIN_DATA'])].filter(k => k !== 'GSTACK_HOME');
    const probe = path.join(tmp, 'launch-probe.test.ts');
    fs.writeFileSync(probe, [
      "import { test, expect } from 'bun:test';",
      "import { resolveStateRoot } from '" + path.join(ROOT, 'lib', 'state-root.ts').replace(/\\/g, '/') + "';",
      "test('probe', () => {",
      `  expect(${JSON.stringify(leaked)}.filter(k => process.env[k] !== undefined)).toEqual([]);`,
      "  expect(resolveStateRoot()).toBe(process.env.GSTACK_HOME);",
      "});",
    ].join('\n'));
    const r = spawnSync('bun', ['test', '--preload', path.join(ROOT, 'test-setup.ts'), probe], {
      cwd: tmp,
      env: { ...env, ...Object.fromEntries(leaked.map(k => [k, path.join(tmp, 'real-root')])), GSTACK_HOME: resolved, CLAUDE_PLUGIN_ROOT: path.join(tmp, 'plugins', 'gstack') },
      encoding: 'utf-8',
      timeout: 60_000,
    });
    expect([r.status, r.stderr.match(/\(fail\)|error:.*$/gm)], r.stderr).toEqual([0, null]);
  });

  test.skipIf(process.platform === 'win32')('the ship bin fixture hands its children no launch marker, even without the preload (GSTA-666)', () => {
    const saved = Object.fromEntries(CAPY_LAUNCH_MARKERS.map(k => [k, process.env[k]]));
    for (const k of CAPY_LAUNCH_MARKERS) process.env[k] = 'leaked';
    let f: ReturnType<typeof shipFixture>;
    try { f = shipFixture(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
    try {
      const r = f.run(process.execPath, ['-e', `console.log(${JSON.stringify(CAPY_LAUNCH_MARKERS)}.filter(k => process.env[k] === 'leaked').join(','))`]);
      expect(r.stdout.trim()).toBe('');
    } finally { f.cleanup(); }
  });

  test('bun test strips an inherited live-brain URL, so a temp-HOME gbrain child never sees it (#3466)', () => {
    const live = path.join(tmp, 'live-gbrain');
    fs.mkdirSync(live, { recursive: true });
    fs.writeFileSync(path.join(live, 'config.json'), JSON.stringify({ database_url: 'postgresql://live-config.invalid/brain' }));
    const childHome = path.join(tmp, 'child-home');
    fs.mkdirSync(childHome, { recursive: true });
    const probe = path.join(tmp, 'brain-probe.test.ts');
    fs.writeFileSync(probe, [
      "import { test, expect } from 'bun:test';",
      "import { spawnSync } from 'child_process';",
      "test('probe', () => {",
      "  const script = \"const { buildGbrainEnv } = require(\" + JSON.stringify(" + JSON.stringify(path.join(ROOT, 'lib', 'gbrain-exec.ts')) + ") + \"); const e = buildGbrainEnv(); console.log(['GBRAIN_DATABASE_URL','GBRAIN_DIRECT_DATABASE_URL','DATABASE_URL','GBRAIN_HOME'].map(k => k + '=' + (e[k] ?? '<unset>')).join(' '));\";",
      "  const r = spawnSync(process.execPath, ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', '-e', script], {",
      "    env: { ...process.env, HOME: " + JSON.stringify(childHome) + " }, encoding: 'utf-8', timeout: 30_000,",
      "  });",
      "  expect(r.stdout.trim()).toBe('GBRAIN_DATABASE_URL=<unset> GBRAIN_DIRECT_DATABASE_URL=<unset> DATABASE_URL=<unset> GBRAIN_HOME=<unset>');",
      "});",
    ].join('\n'));
    const r = spawnSync('bun', ['test', '--preload', path.join(ROOT, 'test-setup.ts'), probe], {
      cwd: tmp,
      env: {
        ...env, GSTACK_HOME: resolved,
        GBRAIN_DATABASE_URL: 'postgresql://live-brain.invalid/brain',
        GBRAIN_DIRECT_DATABASE_URL: 'postgresql://live-brain.invalid/direct',
        DATABASE_URL: 'postgresql://live-brain.invalid/fallback',
        GBRAIN_HOME: live,
      },
      encoding: 'utf-8',
      timeout: 60_000,
    });
    expect(r.stderr).not.toContain('live-brain.invalid');
    expect(r.stderr).not.toContain('live-config.invalid');
    expect(r.status).toBe(0);
    for (const name of ['GBRAIN_DATABASE_URL', 'GBRAIN_DIRECT_DATABASE_URL', 'DATABASE_URL', 'GBRAIN_HOME']) {
      expect(r.stderr).toContain(`test-setup: stripped inherited ${name}; tests must not reach a live gbrain`);
    }
  });

  test.skipIf(process.platform === 'win32')('gstack_config_load_batch matches gstack_config_select on CRLF, duplicates, comments, metacharacters, and merged privacy keys', () => {
    const comments = Array.from({ length: 260 }, (_, i) => `# comment line ${i}: telemetry: community`).join('\r\n');
    // CRLF, duplicate keys (last-line-wins), prefix-similar keys, missing trailing newline, shell metachars
    fs.writeFileSync(
      path.join(resolved, 'config.yaml'),
      [
        comments,
        'proactive: all',
        'proactive: core',
        'artifacts_sync_mode: artifacts-only',
        'artifacts_sync_mode_prompted: true',
        'telemetry: community',
        'update_check: true',
        'explain_level: $(echo pwn) *',
        'operational_learnings: off # inline comment',
        'persistent_guard: off # inline comment',
      ].join('\r\n'),
    );
    // Legacy privacy keys are stricter (off / false) and must win the merge.
    fs.writeFileSync(
      path.join(legacy, 'config.yaml'),
      '# telemetry: community\ntelemetry: anonymous\nupdate_check: false',
    );
    const helper = path.join(ROOT, 'bin', 'gstack-state-root.sh');
    const keys = [
      'proactive',
      'artifacts_sync_mode',
      'artifacts_sync_mode_prompted',
      'telemetry',
      'update_check',
      'explain_level',
      'operational_learnings',
      'persistent_guard',
      'skill_prefix',
    ];
    const probe = [
      `. "${helper}"`,
      'gstack_config_load_batch',
      ...keys.map(k => `printf 'BATCH %s=%s\n' "${k}" "\${_gstack_cfg_b_${k}}"`),
      ...keys.map(k => `gstack_config_select "${k}"; printf 'SINGLE %s=%s\n' "${k}" "\$_gstack_cfg_value"`),
    ].join('\n');
    const r = spawnSync('bash', ['-c', probe], {
      env: { ...env, GSTACK_HOME: resolved },
      encoding: 'utf-8',
      timeout: 30_000,
    });
    expect(r.status).toBe(0);
    const batch: Record<string, string> = {};
    const single: Record<string, string> = {};
    for (const line of r.stdout.split('\n')) {
      if (line.startsWith('BATCH ')) {
        const rest = line.slice(6);
        const eq = rest.indexOf('=');
        batch[rest.slice(0, eq)] = rest.slice(eq + 1);
      } else if (line.startsWith('SINGLE ')) {
        const rest = line.slice(7);
        const eq = rest.indexOf('=');
        single[rest.slice(0, eq)] = rest.slice(eq + 1);
      }
    }
    expect(batch).toEqual(single);
    expect(batch.proactive).toBe('core');
    expect(batch.artifacts_sync_mode).toBe('artifacts-only');
    expect(batch.artifacts_sync_mode_prompted).toBe('true');
    expect(batch.telemetry).toBe('anonymous');
    expect(batch.update_check).toBe('false');
    expect(batch.explain_level).toBe('$(echo pwn) *');
    expect(batch.operational_learnings).toBe('off # inline comment');
    expect(batch.persistent_guard).toBe('off # inline comment');
    expect(batch.skill_prefix).toBe('');
  });

  test('embedded NUL bytes in config.yaml do not truncate privacy opt-outs', () => {
    const resolved = path.join(tmp, 'nul-resolved');
    const legacy = path.join(tmp, 'nul-legacy');
    fs.mkdirSync(resolved, { recursive: true });
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(
      path.join(resolved, 'config.yaml'),
      Buffer.concat([
        Buffer.from('proactive: all\n'),
        Buffer.from([0x00]),
        Buffer.from('junk\ntelemetry: off\nupdate_check: false\n'),
      ]),
    );
    fs.writeFileSync(
      path.join(legacy, 'config.yaml'),
      Buffer.concat([
        Buffer.from('comment: pre'),
        Buffer.from([0x00]),
        Buffer.from('\ncodex_reviews: disabled\nmemorable_recall: off\n'),
      ]),
    );
    const helper = path.join(ROOT, 'bin', 'gstack-state-root.sh');
    const probe = [
      `. "${helper}"`,
      'gstack_config_load_batch',
      'echo "BATCH_TEL=$_gstack_cfg_b_telemetry"',
      'echo "BATCH_UC=$_gstack_cfg_b_update_check"',
      'echo "BATCH_CR=$_gstack_cfg_b_codex_reviews"',
      'echo "BATCH_MR=$_gstack_cfg_b_memorable_recall"',
      'gstack_config_select telemetry; echo "SEL_TEL=$_gstack_cfg_value"',
      'gstack_config_select codex_reviews; echo "SEL_CR=$_gstack_cfg_value"',
    ].join('; ');
    const r = spawnSync('bash', ['-c', probe], {
      env: { ...env, GSTACK_HOME: resolved, GSTACK_TEST_LEGACY_ROOT: legacy },
      encoding: 'utf-8',
      timeout: 30_000,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('BATCH_TEL=off');
    expect(r.stdout).toContain('BATCH_UC=false');
    expect(r.stdout).toContain('BATCH_CR=disabled');
    expect(r.stdout).toContain('BATCH_MR=off');
    expect(r.stdout).toContain('SEL_TEL=off');
    expect(r.stdout).toContain('SEL_CR=disabled');
  });
});
