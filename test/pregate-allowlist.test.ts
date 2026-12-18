/**
 * Lane D (GSTA-112, E5): `allowlist` in the pregate policy lets a repo accept
 * benign findings the `secrets` check would otherwise refuse (dummy per-trial
 * tokens in receipts, a run id read as a phone number, a known public key in
 * a rebuilt bundle: harness-evals #81/#83, GSTA-102, GSTA-106), by finding id
 * or category, path and a pattern anchored at the finding. The real value of a
 * credential-named environment variable (`env.value`, #3449) can never be
 * allowlisted: validation refuses the entry, and the matcher ignores one.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { applyAllowlist, type AllowlistFinding } from '../lib/pregate/allowlist';
import { NON_ALLOWLISTABLE, validateConfig } from '../lib/pregate/config';
import { CHECK_IDS } from '../lib/pregate/index';
import { extractFlaggedToken, filterSyntheticTestCanaries, isStrictTestFixturePath, isSyntheticTestCanaryFinding, isSyntheticTestCanaryToken } from '../lib/pregate/synthetic-canary';
import { BASE_PREGATE, cleanup, commit, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/pregate-fixture';

const repos: FixtureRepo[] = [];
const fixture = (pregate: Record<string, unknown> | null) => { const r = makeFixtureRepo({ pregate }); repos.push(r); return r; };
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });
const secrets = (repo: FixtureRepo, env: Record<string, string> = {}) => runBin(repo, 'gstack-pregate', ['--base', 'main', '--only', 'secrets'], env);
const row = (repo: FixtureRepo) => JSON.parse(fs.readFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), 'utf8')).checks.find((c: any) => c.id === 'secrets');
const codes = (c: unknown) => validateConfig(c, CHECK_IDS).map(e => `${e.code}:${e.path}`);

const TRIAL = '{\n  "trial": 1,\n  "key": "sk-trial-9f8e7d6c-5b4a-3f2e-1d0c-7b6a5f4e3d2c"\n}\n';
const TRIAL_ENTRY = { finding: 'env.kv', paths: ['evals/**'], pattern: 'sk-trial-[0-9a-f-]+', reason: 'dummy per-trial meter ids in eval receipts' };

describe('allowlist: policy validation', () => {
  // Value: protects=the key's shape: finding id or non-secret category, paths and/or pattern, a reason; the env.value rule and
  //   the secret wildcard are refused at validation; fails_when=an entry without a reason or scope is accepted, or env.value can be
  //   named; why_new=the key is new; seam=none; no_claim=regex runtime cost
  test('accepts an id or category entry with a reason and a scope; refuses env.value, the secret wildcard, an empty scope and a bad regex', () => {
    expect(codes({ allowlist: [TRIAL_ENTRY] })).toEqual([]);
    expect(codes({ allowlist: [{ finding: 'pii', pattern: '\\d{11}', reason: 'GitHub run ids' }] })).toEqual([]);
    expect(codes({ allowlist: [{ finding: 'env.kv', paths: ['evals/**'] }] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].reason']);
    expect(codes({ allowlist: [{ finding: 'env.kv', reason: 'x' }] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0]']);
    expect(codes({ allowlist: [{ finding: 'env.value', pattern: '.*', reason: 'never' }] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].finding']);
    expect(codes({ allowlist: [{ finding: 'secret', pattern: '.*', reason: 'never' }] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].finding']);
    expect(codes({ allowlist: [{ finding: 'env.kv', pattern: '(', reason: 'x' }] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].pattern']);
    expect(codes({ allowlist: [{ finding: 'env.kv', paths: ['../x'], reason: 'x' }] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].paths[0]']);
    expect(codes({ allowlist: { finding: 'env.kv' } })).toEqual(['PREGATE_CONFIG_INVALID:allowlist']);
    expect(codes({ allowlist: Array.from({ length: 65 }, () => TRIAL_ENTRY) })).toContain('PREGATE_CONFIG_INVALID:allowlist');
    expect(codes({ allowlist: [{ ...TRIAL_ENTRY, extra: 1 }] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].extra']);
    expect(codes({ allowlist: [{ finding: 'env.kv', paths: [], reason: 'x' }] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].paths']);
    expect(codes({ allowlist: [{ finding: 'env.kv', pattern: 'a'.repeat(257), reason: 'x' }] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].pattern']);
    // A pattern entry never covers a finding the scanner gave no position; a paths-only entry does.
    const positionless: AllowlistFinding = { id: 'env.kv', category: 'secret', severity: 'MEDIUM', file: 'evals/x.json' };
    const inert = applyAllowlist([positionless], [TRIAL_ENTRY]);
    expect(inert.kept).toHaveLength(1);
    expect(inert.untested.map(u => [u.index, u.finding.id])).toEqual([[0, 'env.kv']]);
    expect(applyAllowlist([positionless], [{ finding: 'env.kv', paths: ['evals/**'], reason: 'r' }]).allowlisted).toHaveLength(1);
    expect(NON_ALLOWLISTABLE).toContain('env.value');
    // The scanner's own refusal (an oversize input fails closed) is never a benign finding: refused by validation, kept by the matcher.
    expect(codes({ allowlist: [{ finding: 'engine.input_too_large', paths: ['**'], reason: 'x' }] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].finding']);
    const refusal: AllowlistFinding = { id: 'engine.input_too_large', category: 'engine', severity: 'HIGH', file: 'big.json' };
    expect(applyAllowlist([refusal], [{ finding: 'engine.input_too_large', paths: ['**'], reason: 'x' }]).kept).toHaveLength(1);
  });
});

describe('allowlist: the secrets check', () => {
  // Value: protects=a benign dummy token in the allowlisted path with the allowlisted shape passes and is named as allowlisted;
  //   the same token outside the path, or a shape the pattern does not cover, still fails PREGATE_SECRETS; fails_when=the
  //   allowlist is ignored (the pre-change behaviour: 1,800 dummy tokens failed harness-evals #81) or it silences a finding its
  //   scope does not cover; why_new=the key is new; seam=none; no_claim=none
  test('a dummy trial token is allowlisted by path and pattern, and named; outside the scope it still fails', () => {
    const repo = fixture({ ...BASE_PREGATE, allowlist: [TRIAL_ENTRY] });
    commit(repo, { 'evals/receipts/t1.json': TRIAL });
    const ok = secrets(repo);
    expect(ok.status).toBe(EXIT.ok);
    expect(ok.err).not.toContain('PREGATE_SECRETS');
    const r = row(repo);
    expect(r.status).toBe('pass');
    expect(r.detail).toContain('1 allowlisted (env.kv)');
    expect(r.lines.join('\n')).toContain('allowlisted env.kv (evals/receipts/t1.json, added line 3) by allowlist[0] env.kv: dummy per-trial meter ids in eval receipts');
    expect(r.inputs.allowlist).toMatch(/^[0-9a-f]{64}$/);
    commit(repo, { 'notes/t2.json': TRIAL });
    const outside = secrets(repo);
    expect(outside.status).toBe(EXIT.fail);
    expect(outside.err).toContain('(PREGATE_SECRETS)');
    expect(row(repo).lines.join('\n')).toContain('notes/t2.json');
    const shape = fixture({ ...BASE_PREGATE, allowlist: [{ ...TRIAL_ENTRY, pattern: 'sk-trial-[0-9]+' }] });
    commit(shape, { 'evals/receipts/t1.json': TRIAL });
    expect(secrets(shape).status).toBe(EXIT.fail);
  });

  // Value: protects=a pattern entry scoped to the finding that misses it says so, naming the column the pattern is tested from
  //   (#3630: `session: HttpSession` as a pattern never matched, and the row was silent); fails_when=the miss is silent again or
  //   the finding is dropped; why_new=the row is new; seam=none; no_claim=none
  test('a pattern entry that names the finding but misses its value prints a row and keeps the finding', () => {
    const line = 'session: HttpSessionStore\n';
    const missed = fixture({ ...BASE_PREGATE, allowlist: [{ finding: 'env.kv', paths: ['config.yaml'], pattern: 'session: HttpSessionStore', reason: 'a type name' }] });
    commit(missed, { 'config.yaml': line });
    expect(secrets(missed).status).toBe(EXIT.fail);
    expect(row(missed).lines.join('\n')).toContain('allowlist[0] env.kv pattern did not match env.kv (config.yaml, added line 1, col 10): a pattern is matched from where the flagged value starts, not from the name; the finding is kept');
    const value = fixture({ ...BASE_PREGATE, allowlist: [{ finding: 'env.kv', paths: ['config.yaml'], pattern: 'HttpSessionStore', reason: 'a type name' }] });
    commit(value, { 'config.yaml': line });
    expect(secrets(value).status).toBe(EXIT.ok);
    expect(row(value).detail).toContain('1 allowlisted (env.kv)');
    const other = fixture({ ...BASE_PREGATE, allowlist: [{ finding: 'env.kv', paths: ['config.yaml'], pattern: 'dummy-[0-9]+', reason: 'another value' }] });
    commit(other, { 'config.yaml': line });
    expect(secrets(other).status).toBe(EXIT.fail);
    expect(row(other).lines.join('\n')).not.toContain('pattern did not match');
    const token = 'Fk2pQ9vXz4wL7mN3rT6yB1cD5eG0hJx';
    const py = fixture({ ...BASE_PREGATE, allowlist: [{ finding: 'env.kv', paths: ['app.py'], pattern: token, reason: 'a fixture' }] });
    commit(py, { 'app.py': `x = 1\nCONFIG = """\npassword: ${token}\n"""\n` });
    expect(secrets(py).status).toBe(EXIT.ok);
    expect(row(py).lines.join('\n')).toContain('allowlisted env.kv (app.py, line 3) by allowlist[0] env.kv: a fixture');
  });

  // Value: protects=a category entry covers an advisory pii hit (a run id after a generic word, which the engine's run-word exemption does not cover, read as a phone number) and the WARN count drops;
  //   fails_when=category matching is id-only; why_new=new; seam=none; no_claim=none
  test('a category entry silences the advisory pii finding for a run id', () => {
    const repo = fixture({ ...BASE_PREGATE, allowlist: [{ finding: 'pii', pattern: '\\d{11}', reason: 'GitHub Actions run ids in reports' }] });
    commit(repo, { 'docs/runs.md': 'job 40302077688 passed\n' });
    expect(secrets(repo).status).toBe(EXIT.ok);
    const r = row(repo);
    expect([r.status, r.code]).toEqual(['pass', undefined]);
    expect(r.detail).toContain('1 allowlisted (pii.phone.e164)');
    const control = fixture(BASE_PREGATE);
    commit(control, { 'docs/runs.md': 'job 40302077688 passed\n' });
    secrets(control);
    expect([row(control).status, row(control).code]).toEqual(['warn', 'PREGATE_SECRETS']);
    expect(row(control).detail).toContain('pii.phone.e164');
  });

  // Value: protects=env.value is never allowlisted: a config naming it is refused before any check runs, and the matcher keeps an
  //   env.value finding even when an entry's scope would match it; fails_when=either path lets a configured credential's value
  //   through; why_new=the rule is new; seam=none; no_claim=none
  test('env.value survives every allowlist: the config is refused, and the matcher never drops it', () => {
    const value = 'q8Zt3vRm7Lk2Xn9Pw4Cs6Hd1Yf5Gb0Je';
    const refused = fixture({ ...BASE_PREGATE, allowlist: [{ finding: 'env.value', pattern: '.*', reason: 'no' }] });
    commit(refused, { 'lib/leak.txt': `token=${value}\n` });
    const r = secrets(refused, { FIXTURE_API_TOKEN: value });
    expect(r.status).toBe(EXIT.refused);
    expect(r.err).toContain('(PREGATE_CONFIG_INVALID)');
    expect(r.err).toContain('allowlist[0].finding');
    const findings: AllowlistFinding[] = [
      { id: 'env.value', category: 'secret', severity: 'HIGH', file: 'lib/leak.txt', line: 1, col: 7, lineText: `token=${value}` },
      { id: 'env.kv', category: 'secret', severity: 'MEDIUM', file: 'lib/leak.txt', line: 1, col: 7, lineText: `token=${value}` },
    ];
    const wide = [{ finding: 'env.value', pattern: '.*', reason: 'no' }, { finding: 'env.kv', pattern: '.*', reason: 'wide' }];
    const applied = applyAllowlist(findings, wide);
    expect(applied.kept.map(f => f.id)).toEqual(['env.value']);
    expect(applied.allowlisted.map(a => a.finding.id)).toEqual(['env.kv']);
    const live = fixture({ ...BASE_PREGATE, allowlist: [{ finding: 'env.kv', pattern: '.*', reason: 'wide' }] });
    commit(live, { 'lib/leak.txt': `token=${value}\n` });
    const leak = secrets(live, { FIXTURE_API_TOKEN: value });
    expect(leak.status).toBe(EXIT.fail);
    expect(row(live).lines.join('\n')).toContain('env.value');
  });
});

setDefaultTimeout(120_000);

describe('synthetic-canary allowlist', () => {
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
});
