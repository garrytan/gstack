/**
 * Narrow synthetic test-canary allowlist in gstack-pregate PREGATE_SECRETS:
 * allows ONLY explicitly marked synthetic test-canary tokens under `test/**`
 * for generic MEDIUM secret rules (`env.kv*`, `auth.bearer`), while keeping
 * real credential patterns anywhere (including `test/**`) and synthetic-looking
 * tokens anywhere outside `test/**` 100% fail-closed.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import {
  extractFlaggedToken,
  filterSyntheticTestCanaries,
  isStrictTestFixturePath,
  isSyntheticTestCanaryFinding,
  isSyntheticTestCanaryToken,
} from '../lib/pregate/synthetic-canary';
import { BASE_PREGATE, cleanup, commit, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/pregate-fixture';

setDefaultTimeout(120_000);

const repos: FixtureRepo[] = [];
const fixture = () => {
  const r = makeFixtureRepo({ pregate: BASE_PREGATE });
  repos.push(r);
  return r;
};
afterEach(() => {
  while (repos.length) cleanup(repos.pop()!);
});

const secrets = (repo: FixtureRepo, env: Record<string, string> = {}) =>
  runBin(repo, 'gstack-pregate', ['--base', 'main', '--only', 'secrets'], env);
const secretsRow = (repo: FixtureRepo) =>
  JSON.parse(fs.readFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), 'utf8')).checks.find(
    (c: any) => c.id === 'secrets',
  );

// Build realistic adversarial secret shapes dynamically so this test file itself stays free of real-secret literals.
const REAL_GH_PAT = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
const REAL_HIGH_ENTROPY = ['xK9mP2vQ', '7nR4wL8z', 'T3bY6cF1', 'hJ5dG0sA'].join('');
const REAL_BEARER = ['Bearer ', REAL_HIGH_ENTROPY].join('');
const REAL_ENV_LINE = ['API', 'KEY=' + REAL_HIGH_ENTROPY].join('_');

describe('synthetic-canary: unit invariants', () => {
  test('path lock accepts only strict clean test/** paths and rejects every escape or non-test root', () => {
    expect(isStrictTestFixturePath('test/canary.env')).toBe(true);
    expect(isStrictTestFixturePath('test/fixtures/nested/sample.ts')).toBe(true);
    for (const bad of [
      '',
      'test',
      'test/',
      'test//canary.env',
      'test/./canary.env',
      'test/../lib/canary.env',
      'test\\canary.env',
      'test/canary.env\0.txt',
      'tests/canary.env',
      'lib/canary.env',
      'bin/canary.sh',
      'scripts/canary.ts',
      'src/test/canary.env',
      'canary.env',
    ]) {
      expect([bad, isStrictTestFixturePath(bad)]).toEqual([bad, false]);
    }
  });

  test('token lock accepts explicit synthetic/test/fixture canary markers and rejects arbitrary or smuggled values', () => {
    for (const ok of [
      'synth_private_canary_001',
      'synth_private_canary_12345678',
      'synth_private_canary_42_1',
      'synthetic_test_canary_007',
      'synth_test_canary_99',
      'test_canary_001',
      'fixture_canary_a1b2c3d4',
      'synth-secret-canary-v1',
      'TEST_CANARY_ALPHA',
    ]) {
      expect([ok, isSyntheticTestCanaryToken(ok)]).toEqual([ok, true]);
    }

    for (const bad of [
      'canary_001',
      'private_canary_001',
      'test_secret_001',
      'synth_private_001',
      'synth_private_canary_',
      'synth_private_canary_001_' + REAL_HIGH_ENTROPY,
      'synth_private_canary_' + REAL_HIGH_ENTROPY,
      'synth_private_canary_0123456789abcdef0123456789abcdef',
      'synth_private_canary_001/realSecret',
      'synth_private_canary_001#realSecret',
      REAL_GH_PAT,
      REAL_HIGH_ENTROPY,
    ]) {
      expect([bad, isSyntheticTestCanaryToken(bad)]).toEqual([bad, false]);
    }
  });

  test('token extractor enforces normalization, quote matching, and strict line tails', () => {
    expect(extractFlaggedToken('API_KEY="synth_private_canary_001"', 10)).toBe('synth_private_canary_001');
    expect(extractFlaggedToken('API_KEY=synth_private_canary_001', 9)).toBe('synth_private_canary_001');
    expect(extractFlaggedToken('API_KEY=synth_private_canary_001 # comment', 9)).toBeNull();
    expect(extractFlaggedToken('API_KEY=synth_private_canary_001#attached', 9)).toBe('synth_private_canary_001#attached');
    expect(extractFlaggedToken('API_KEY="synth_private_canary_001" + "' + REAL_HIGH_ENTROPY + '"', 10)).toBeNull();
    expect(extractFlaggedToken('API_KEY=synth_private_canary_001;' + REAL_HIGH_ENTROPY, 9)).toBe('synth_private_canary_001;' + REAL_HIGH_ENTROPY);
    expect(extractFlaggedToken('API_KEY=synth_private_canary_001,' + REAL_HIGH_ENTROPY, 9)).toBe('synth_private_canary_001,' + REAL_HIGH_ENTROPY);
    expect(extractFlaggedToken('API_KEY="\u200Bsynth_private_canary_001 ' + REAL_HIGH_ENTROPY + '"', 11)).toBeNull();
    expect(extractFlaggedToken('API_KEY="synth_private_canary_001\\"tail"', 10)).toBeNull();
    expect(extractFlaggedToken('API_KEY="synth_private_canary_001', 10)).toBeNull();

    // Bearer mode allows at most one closing quote plus benign tail; rejects trailing concatenation or tokens.
    const bearerOk = `const h = "${['Authorization:', 'Bearer', 'synth_private_canary_42'].join(' ')}";`;
    expect(extractFlaggedToken(bearerOk, bearerOk.indexOf('synth_private_canary_42') + 1, true)).toBe('synth_private_canary_42');
    const bearerConcat = `const h = "${['Authorization:', 'Bearer', 'synth_private_canary_42'].join(' ')}" + "${REAL_HIGH_ENTROPY}";`;
    expect(extractFlaggedToken(bearerConcat, bearerConcat.indexOf('synth_private_canary_42') + 1, true)).toBeNull();

    // Non-tail findings on match-dense long lines reject before invoking full-line normalization.
    let normCalls = 0;
    const denseLine = 'API_KEY=synth_private_canary_001 ' + 'x=1 '.repeat(2000);
    expect(extractFlaggedToken(denseLine, 9, false, () => { normCalls++; return true; })).toBeNull();
    expect(normCalls).toBe(0);
  });

  test('finding filter rejects HIGH, provider rules, env.value, engine.*, binary, and positionless findings', () => {
    const base = {
      id: 'env.kv',
      category: 'secret',
      severity: 'MEDIUM',
      file: 'test/fixture.env',
      line: 1,
      col: 9,
      lineText: 'API_KEY=synth_private_canary_001',
    };
    expect(isSyntheticTestCanaryFinding(base)).toBe(true);
    expect(isSyntheticTestCanaryFinding({ ...base, severity: 'HIGH' })).toBe(false);
    expect(isSyntheticTestCanaryFinding({ ...base, id: 'github.pat' })).toBe(false);
    expect(isSyntheticTestCanaryFinding({ ...base, id: 'env.value' })).toBe(false);
    expect(isSyntheticTestCanaryFinding({ ...base, id: 'engine.input_too_large' })).toBe(false);
    expect(isSyntheticTestCanaryFinding({ ...base, binary: true })).toBe(false);
    expect(isSyntheticTestCanaryFinding({ ...base, col: undefined })).toBe(false);
    expect(isSyntheticTestCanaryFinding({ ...base, file: 'lib/fixture.env' })).toBe(false);

    const mixed = filterSyntheticTestCanaries([
      base,
      { ...base, line: 2, lineText: REAL_ENV_LINE },
    ]);
    expect(mixed.allowlisted).toHaveLength(1);
    expect(mixed.kept).toHaveLength(1);
  });
});

describe('synthetic-canary: end-to-end CLI PREGATE_SECRETS check', () => {
  test('invariant (c): explicit synthetic test-canary patterns strictly under test/** pass PREGATE_SECRETS', () => {
    const repo = fixture();
    commit(repo, {
      'test/fixtures/sample.env': 'API_KEY=synth_private_canary_001\nSECRET_TOKEN=synthetic_test_canary_007\n',
      'test/fixtures/config.json': JSON.stringify({ api_key: 'synth_test_canary_99', private_key: 'fixture_canary_a1b2c3d4' }, null, 2) + '\n',
      'test/fixtures/bearer.ts': `export const header = "${['Authorization:', 'Bearer', 'synth_private_canary_42'].join(' ')}";\n`,
      'test/fixtures/sample.rs': 'const api_key: &str = "synth_private_canary_002";\n',
      'test/fixtures/sample.py': 'secret_key = "test_canary_001"\n',
      'test/fixtures/sample.yaml': 'private_key: synth_private_canary_003\n',
    }, 'add explicit synthetic test canaries under test/**');

    const res = secrets(repo);
    expect(res.status).toBe(EXIT.ok);
    expect(res.err).not.toContain('PREGATE_SECRETS');
    const row = secretsRow(repo);
    expect(row.status).toBe('pass');
    expect(row.detail).toContain('allowlisted');
    expect((row.lines ?? []).join('\n')).toContain('builtin[synthetic-test-canary]');
  });

  test('invariant (d): real secret patterns inside test/** fail closed with PREGATE_SECRETS', () => {
    const cases: Array<[string, Record<string, string>]> = [
      ['GitHub PAT in test/**', { 'test/leak-pat.ts': `export const tok = "${REAL_GH_PAT}";\n` }],
      ['high-entropy env secret in test/**', { 'test/leak.env': `${REAL_ENV_LINE}\n` }],
      ['real bearer token in test/**', { 'test/leak-bearer.ts': `export const h = "Authorization: ${REAL_BEARER}";\n` }],
      ['smuggled secret appended to canary prefix in test/**', { 'test/smuggle.env': `API_KEY=synth_private_canary_001_${REAL_HIGH_ENTROPY}\n` }],
      ['unmarked private_canary in test/**', { 'test/unmarked.env': 'API_KEY=private_canary_9876543210\n' }],
      ['real secret co-located with synthetic canary in same test/** file', { 'test/mixed.env': `API_KEY=synth_private_canary_001\n${REAL_ENV_LINE}\n` }],
      ['binary file under test/** with synthetic canary', { 'test/blob.bin': '\0\0API_KEY=synth_private_canary_001\0\0' }],
      ['concatenated real secret after canary in TS', { 'test/concat.ts': `const api_key = "synth_private_canary_001" + "${REAL_HIGH_ENTROPY}";\n` }],
      ['split provider key concatenated after canary in TS', { 'test/split-pat.ts': `const api_key = "synth_private_canary_001" + "ghp_" + "${REAL_GH_PAT.slice(4)}";\n` }],
      ['Rust raw string embedded quote smuggling in test/**', { 'test/raw.rs': `const api_key: &str = r#"synth_private_canary_001"${REAL_HIGH_ENTROPY}"#;\n` }],
      ['unquoted semicolon-joined real secret in test/**', { 'test/semi.env': `API_KEY=synth_private_canary_001;${REAL_HIGH_ENTROPY}\n` }],
      ['unquoted comma-joined real secret in test/**', { 'test/comma.env': `API_KEY=synth_private_canary_001,${REAL_HIGH_ENTROPY}\n` }],
      ['unquoted quote-joined real secret in test/**', { 'test/quote-mid.env': `API_KEY=synth_private_canary_001"${REAL_HIGH_ENTROPY}"\n` }],
      ['nullish fallback real secret after canary in TS', { 'test/fallback-nullish.ts': `const cfg = {\n  api_key: synth_private_canary_001 ?? "${REAL_HIGH_ENTROPY}",\n};\n` }],
      ['logical-or fallback real secret after canary in TS', { 'test/fallback-or.ts': `const cfg = {\n  api_key: "synth_private_canary_001" || "${REAL_HIGH_ENTROPY}",\n};\n` }],
      ['Python or fallback real secret after canary', { 'test/fallback.py': `api_key = synth_private_canary_001 or "${REAL_HIGH_ENTROPY}"\n` }],
      ['space-separated trailing real secret in .env', { 'test/trailing.env': `API_KEY=synth_private_canary_001 ${REAL_HIGH_ENTROPY}\n` }],
      ['zero-width prefix smuggling inside single string literal', { 'test/zwsp.ts': `const api_key = "\u200Bsynth_private_canary_001 ${REAL_HIGH_ENTROPY}";\n` }],
      ['fullwidth quote normalization smuggling in test/**', { 'test/nfkc.ts': `const api_key = \uFF02synth_private_canary_001 ${REAL_HIGH_ENTROPY}\uFF02;\n` }],
      ['HTML quote entity normalization smuggling in test/**', { 'test/entity.ts': `const api_key = &quot;synth_private_canary_001 ${REAL_HIGH_ENTROPY}&quot;;\n` }],
      ['bearer header with trailing concatenated real secret in test/**', { 'test/bearer-concat.ts': `const h = "${['Authorization:', 'Bearer', 'synth_private_canary_42'].join(' ')}" + "${REAL_HIGH_ENTROPY}";\n` }],
    ];

    for (const [label, files] of cases) {
      const repo = fixture();
      commit(repo, files, label);
      const res = secrets(repo);
      expect([label, res.status]).toEqual([label, EXIT.fail]);
      expect(res.err).toContain('PREGATE_SECRETS');
      expect(secretsRow(repo).status).toBe('fail');
    }

    // Live env.value matching a synthetic canary string in test/** still fails closed (env.value is never allowlisted).
    const envRepo = fixture();
    commit(envRepo, { 'test/live-env.env': 'API_KEY=synth_private_canary_001\n' }, 'canary matching live env');
    const envFail = secrets(envRepo, { MY_REAL_SECRET_KEY: 'synth_private_canary_001' });
    expect(envFail.status).toBe(EXIT.fail);
    expect(envFail.err).toContain('PREGATE_SECRETS');
    expect(secretsRow(envRepo).detail).toContain('env.value');
  });

  test('invariant (d): synthetic canary tokens anywhere outside test/** (and via symlink from test/**) fail closed with PREGATE_SECRETS', () => {
    const outsidePaths: Array<[string, string]> = [
      ['lib/canary.env', 'API_KEY=synth_private_canary_001\n'],
      ['bin/canary.sh', 'API_KEY=synth_private_canary_001\n'],
      ['scripts/canary.ts', `export const h = "${['Authorization:', 'Bearer', 'synth_private_canary_99'].join(' ')}";\n`],
      ['tests/canary.env', 'API_KEY=synth_private_canary_001\n'],
      ['canary.env', 'API_KEY=synth_private_canary_001\n'],
    ];

    for (const [relPath, content] of outsidePaths) {
      const repo = fixture();
      commit(repo, { [relPath]: content }, `canary outside test at ${relPath}`);
      const res = secrets(repo);
      expect([relPath, res.status]).toEqual([relPath, EXIT.fail]);
      expect(res.err).toContain('PREGATE_SECRETS');
      expect(secretsRow(repo).status).toBe('fail');
    }

    // Untracked symlink inside test/** pointing to a file outside test/** fails closed.
    if (process.platform !== 'win32') {
      const symRepo = fixture();
      const target = path.join(symRepo.work, 'lib', 'target-secret.env');
      fs.writeFileSync(target, 'API_KEY=synth_private_canary_001\n');
      symRepo.git('add', 'lib/target-secret.env');
      symRepo.git('commit', '-q', '-m', 'base secret on main');
      // Put the target on main so only the untracked symlink under test/** is added on the branch.
      symRepo.git('checkout', '-q', 'main');
      fs.writeFileSync(target, 'API_KEY=synth_private_canary_001\n');
      symRepo.git('add', 'lib/target-secret.env');
      symRepo.git('commit', '-q', '-m', 'target on main');
      symRepo.git('push', '-q', 'origin', 'main');
      symRepo.git('checkout', '-q', 'feature');
      symRepo.git('reset', '--hard', 'main');
      fs.symlinkSync('../lib/target-secret.env', path.join(symRepo.work, 'test', 'escape.env'));
      const symRes = secrets(symRepo);
      expect(symRes.status).toBe(EXIT.fail);
      expect(symRes.err).toContain('PREGATE_SECRETS');
      expect(secretsRow(symRepo).status).toBe('fail');
    }
  });
});
