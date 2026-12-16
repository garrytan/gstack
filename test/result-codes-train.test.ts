import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { scan } from '../lib/redact-engine';
import {
  TRAIN_RESULT_CODES,
  buildTrainErrorEnvelope,
  formatRepoCommandsFix,
  formatTrainErrorStderr,
  normalizeStateRoot,
  redactTrainCause,
  redactTrainCommand,
  writeRedactedTrace,
  type TrainEnvelopeCode,
} from '../lib/result-codes-train';

const CAUSE_WITHHELD = '(cause withheld: it could not be redacted safely)';
const CMD_WITHHELD = '(command withheld: it could not be redacted safely)';
const REL_TRACE_RE = /^merge-train\/traces\/\d{4}-\d{2}-\d{2}T[\d-]+Z-p\d+-r[0-9a-f]{12}-[a-z_]+\.log$/;

// Synthetic secret shapes assembled at runtime so this test file never carries live-format tokens.
const FAKE_GHP = ['ghp', '_', 'A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q7R8'].join('');
const FAKE_GHS = ['ghs', '_', 'SECRET999999999'].join('');
const FAKE_SK_ANT = ['sk', '-ant-', 'api03-TEST0000000000000000000000000000'].join('');
const FAKE_SK_LIVE = ['sk', '_live_', '1234567890abcdef12345678'].join('');
const FAKE_GOCSPX = ['GO', 'CSPX', '-', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4'].join('');
const FAKE_XOXB = ['xox', 'b', '-', '123456', '-', '789012', '-', 'AbCdEfGhIjKlMnOpQrStUvWx'].join('');
const FAKE_GLPAT = ['glpat', '-', 'abc-def-ghi-jkl-mno-pqr'].join('');
const FAKE_AKIA = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
const FAKE_PAT = ['pat', '_CONFORMANCE_VALUE_42'].join('');
const FAKE_PEM = ['-----BEGIN RSA ', 'PRIVATE KEY-----\nMIIEowIBAAKC\n-----END RSA ', 'PRIVATE KEY-----'].join('');
const SAMPLE_VERSION = ['1', '112', '0', '0'].join('.');

const makeRealTmp = (prefix: string): string => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));

describe('TRAIN_RESULT_CODES registry', () => {
  test('registers all 17 merge-planner result codes with unique anchors and non-empty metadata', () => {
    const entries = Object.entries(TRAIN_RESULT_CODES);
    expect(entries.length).toBe(17);
    const anchors = new Set<string>();
    for (const [code, entry] of entries) {
      expect(code).toMatch(/^TRAIN_[A-Z0-9_]+$/);
      expect(entry.doc).toBe('docs/merge-train.md');
      expect([1, 2, 3]).toContain(entry.exit_code);
      expect(entry.summary.trim().length).toBeGreaterThan(0);
      expect(entry.fix.trim().length).toBeGreaterThan(0);
      expect(entry.anchor).toMatch(/^[a-z0-9-]+$/);
      expect(anchors.has(entry.anchor)).toBe(false);
      anchors.add(entry.anchor);
    }
  });
});

describe('RED01..RED05 conformance vectors', () => {
  test('RED01_cli_token_flag withholds CLI --token credential', () => {
    const out = redactTrainCommand(`gstack-merge-train shadow --token ${FAKE_GHP}`, {});
    expect(out).toBe(CMD_WITHHELD);
    expect(out).not.toContain(FAKE_GHP);
  });

  test('RED02_url_userinfo_credentials withholds URL userinfo credentials', () => {
    const out = redactTrainCommand(
      `git ls-remote https://x-access-token:${FAKE_GHS}@github.com/garrytan/gbrain.git`,
      {},
    );
    expect(out).toBe(CMD_WITHHELD);
    expect(out).not.toContain(FAKE_GHS);
    expect(out).not.toContain('x-access-token:ghs_');
  });

  test('RED03_bearer_header_in_cause withholds Authorization Bearer header', () => {
    const out = redactTrainCause(`HTTP 401 Authorization: Bearer ${FAKE_SK_ANT}`, {});
    expect(out).toBe(CAUSE_WITHHELD);
    expect(out).not.toContain(FAKE_SK_ANT);
  });

  test('RED04_inline_env_secret withholds inline env assignment prefix', () => {
    const out = redactTrainCommand(`GITHUB_TOKEN=${FAKE_PAT} gstack-merge-train status`, {});
    expect(out).toBe(CMD_WITHHELD);
    expect(out).not.toContain(FAKE_PAT);
  });

  test('RED05_invalid_env_var_name_smuggling allows closed env var and replaces smuggled KEY=val', () => {
    const envObj = buildTrainErrorEnvelope({
      code: 'TRAIN_USAGE',
      context: {
        version: SAMPLE_VERSION,
        command: 'gstack-merge-train status',
        max_depth: 2,
        merge_method: 'squash',
        shadow_only: true,
        authority_mode: 'shadow_zero_merge_authority',
        env_var_names: ['GSTACK_MERGE_TRAIN_ENABLED', 'GITHUB_TOKEN=leaked_secret_val'],
        cause: 'invalid_usage',
      },
      env: {},
    });
    expect(envObj.context.env_var_names).toEqual(['GSTACK_MERGE_TRAIN_ENABLED', '<REDACTED-ENV-NAME>']);
    expect(JSON.stringify(envObj)).not.toContain('leaked_secret_val');
    expect(formatTrainErrorStderr(envObj)).not.toContain('leaked_secret_val');
  });
});

describe('positive-allowlist pass controls', () => {
  test('redactTrainCause echoes empty/canonical codes, result summaries, and closed templates', () => {
    expect(redactTrainCause('', {})).toBe('(no detail)');
    expect(redactTrainCause('   \t\n  ', {})).toBe('(no detail)');
    expect(redactTrainCause('churn', {})).toBe('churn');
    expect(redactTrainCause('  ship_policy_unreadable  ', {})).toBe('ship_policy_unreadable');
    expect(redactTrainCause('TRAIN_BINDING_MISMATCH', {})).toBe('TRAIN_BINDING_MISMATCH');
    expect(redactTrainCause(TRAIN_RESULT_CODES.TRAIN_LOCK_FROZEN.summary, {})).toBe(
      TRAIN_RESULT_CODES.TRAIN_LOCK_FROZEN.summary,
    );
    expect(redactTrainCause('HTTP 502', {})).toBe('HTTP 502');
    expect(redactTrainCause('exit code 128', {})).toBe('exit code 128');
    expect(redactTrainCause('PR #42 conflict', {})).toBe('PR #42 conflict');
    expect(redactTrainCause('requested max_depth 3 exceeds shadow cap 2', {})).toBe(
      'requested max_depth 3 exceeds shadow cap 2',
    );
    expect(redactTrainCause('replay --max-depth must be 1, 2, or 3 (got 4)', {})).toBe(
      'replay --max-depth must be 1, 2, or 3 (got 4)',
    );
    expect(redactTrainCause('expected tree deadbeef disagreed with actual cafebabe', {})).toBe(
      'expected tree deadbeef disagreed with actual cafebabe',
    );
    expect(redactTrainCause('base SHA 0123456789abcdef moved', {})).toBe('base SHA 0123456789abcdef moved');
    expect(redactTrainCause('active freeze deadbeef', {})).toBe('active freeze deadbeef');
    expect(redactTrainCause('unsupported shadow-state schema_version 9', {})).toBe(
      'unsupported shadow-state schema_version 9',
    );
  });

  test('redactTrainCommand echoes only closed subcommands, boolean flags, and numeric/enum/hex flags', () => {
    expect(redactTrainCommand('', {})).toBe('(unknown)');
    expect(redactTrainCommand('   ', {})).toBe('(unknown)');
    expect(redactTrainCommand('gstack-merge-train', {})).toBe('gstack-merge-train');
    expect(redactTrainCommand('shadow', {})).toBe('shadow');
    expect(redactTrainCommand('reconcile', {})).toBe('reconcile');
    expect(
      redactTrainCommand(
        'gstack-merge-train   shadow --max-depth 2 --depth=1 --merge-method=squash --pr 42 --pin 0123456789abcdef --repair-sha deadbeef --json',
        {},
      ),
    ).toBe(
      'gstack-merge-train shadow --max-depth 2 --depth=1 --merge-method=squash --pr 42 --pin 0123456789abcdef --repair-sha deadbeef --json',
    );
    expect(redactTrainCommand('gstack-merge-train --allow-repo-commands --dry-run', {})).toBe(
      'gstack-merge-train --allow-repo-commands --dry-run',
    );
  });

  test('formatRepoCommandsFix echoes closed flags and always redacts --base, --head, and --repo values', () => {
    expect(formatRepoCommandsFix([], {})).toBe('rerun with --allow-repo-commands to opt in to repository commands');
    expect(formatRepoCommandsFix(['--allow-repo-commands'], {})).toBe(
      'rerun with --allow-repo-commands to opt in to repository commands',
    );
    expect(
      formatRepoCommandsFix(
        ['shadow', '--max-depth', '2', '--merge-method=squash', '--pr', '42', '--pin', 'deadbeef', '--repo', 'garrytan/gbrain', '--base=main', '--head', 'feat/x', '--json'],
        {},
      ),
    ).toBe(
      'rerun with shadow --max-depth 2 --merge-method=squash --pr 42 --pin deadbeef --repo <REDACTED-ARG> --base=<REDACTED-ARG> --head <REDACTED-ARG> --json --allow-repo-commands to opt in to repository commands',
    );
    const mixed = formatRepoCommandsFix(
      ['shadow', '--max-depth=2', '--token', FAKE_GHP, '-H', 'Authorization:', 'Bearer', 'secValue99', '--json'],
      {},
    );
    expect(mixed).toBe(
      'rerun with shadow --max-depth=2 <REDACTED-ARG> --json --allow-repo-commands to opt in to repository commands',
    );
    expect(mixed).not.toContain(FAKE_GHP);
    expect(mixed).not.toContain('secValue99');
  });
});

describe('zero-echo regressions (all 6 prior security findings)', () => {
  test('1. writeRedactedTrace rejects trailing-slash symlinks and symlinked ancestors above existing children', () => {
    const base = makeRealTmp('train-sym-anc-');
    try {
      const target = path.join(base, 'target');
      const existing = path.join(target, 'existing');
      const nested = path.join(existing, 'sub');
      fs.mkdirSync(nested, { recursive: true });
      const sym = path.join(base, 'sym');
      fs.symlinkSync(target, sym);

      // Trailing slash on symlink, multiple trailing slashes, and symlinked ancestor above existing children
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: sym })).toBeUndefined();
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: `${sym}/` })).toBeUndefined();
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: `${sym}///` })).toBeUndefined();
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: path.join(sym, 'existing') })).toBeUndefined();
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: `${path.join(sym, 'existing')}/` })).toBeUndefined();
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: path.join(sym, 'existing', 'sub') })).toBeUndefined();
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: path.join(sym, 'nonexistent') })).toBeUndefined();
      expect(fs.existsSync(path.join(target, 'merge-train'))).toBe(false);
      expect(fs.existsSync(path.join(existing, 'merge-train'))).toBe(false);
      expect(fs.existsSync(path.join(nested, 'merge-train'))).toBe(false);

      // Dangling symlink as merge-train and symlinked traces subdir both fail closed
      const danglingHost = path.join(base, 'dangling-host');
      fs.mkdirSync(danglingHost);
      fs.symlinkSync(path.join(base, 'does-not-exist'), path.join(danglingHost, 'merge-train'));
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: danglingHost })).toBeUndefined();

      // File-in-the-way fails closed
      const fileHost = path.join(base, 'file-host');
      fs.mkdirSync(fileHost);
      fs.writeFileSync(path.join(fileHost, 'merge-train'), 'not-a-dir');
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: fileHost })).toBeUndefined();

      // Positive control: real non-symlink directory with trailing slash succeeds and returns relative path only
      const realDir = path.join(base, 'real-dir');
      fs.mkdirSync(realDir);
      const rel = writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: `${realDir}/` });
      expect(rel).toBeDefined();
      expect(rel!).toMatch(REL_TRACE_RE);
      expect(rel!).not.toContain(realDir);
      expect(fs.existsSync(path.join(realDir, rel!))).toBe(true);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  test('2. --base, --head, and --repo are ALWAYS withheld (benign and prefixed+suffixed provider tokens alike)', () => {
    const values = [
      'main',
      'garrytan/gbrain',
      `feat/${FAKE_GOCSPX}-fix`,
      `feat/${FAKE_XOXB}_v2`,
      `FOO_${FAKE_SK_LIVE}`,
      `x${FAKE_GHP}y`,
      `x${FAKE_GLPAT}`,
      `X${FAKE_AKIA}`,
    ];
    for (const val of values) {
      expect(redactTrainCommand(`gstack-merge-train shadow --base ${val}`, {})).toBe(CMD_WITHHELD);
      expect(redactTrainCommand(`gstack-merge-train shadow --base=${val}`, {})).toBe(CMD_WITHHELD);
      expect(redactTrainCommand(`gstack-merge-train shadow --head ${val}`, {})).toBe(CMD_WITHHELD);
      expect(redactTrainCommand(`gstack-merge-train shadow --head=${val}`, {})).toBe(CMD_WITHHELD);
      expect(redactTrainCommand(`gstack-merge-train shadow --repo ${val}`, {})).toBe(CMD_WITHHELD);
      expect(redactTrainCommand(`gstack-merge-train shadow --repo=${val}`, {})).toBe(CMD_WITHHELD);

      const fix = formatRepoCommandsFix(['shadow', '--base', val, '--head', val, '--repo', val], {});
      expect(fix).toBe(
        'rerun with shadow --base <REDACTED-ARG> --head <REDACTED-ARG> --repo <REDACTED-ARG> --allow-repo-commands to opt in to repository commands',
      );
      expect(fix).not.toContain(val);

      const fixEq = formatRepoCommandsFix(['shadow', `--base=${val}`, `--head=${val}`, `--repo=${val}`], {});
      expect(fixEq).toBe(
        'rerun with shadow --base=<REDACTED-ARG> --head=<REDACTED-ARG> --repo=<REDACTED-ARG> --allow-repo-commands to opt in to repository commands',
      );
      expect(fixEq).not.toContain(val);
    }
  });

  test('3. placeholder-substring doc-example payloads (example/<secret>, <secret>-example, your-<secret>) never leak', () => {
    const placeholders = [
      `example/${FAKE_GHP}`,
      `${FAKE_GHP}-example`,
      `your-${FAKE_GHP}`,
      `example/${FAKE_SK_LIVE}`,
      `your-${FAKE_GOCSPX}`,
      `EXAMPLE_${FAKE_SK_LIVE}`,
    ];
    for (const payload of placeholders) {
      expect(redactTrainCause(payload, {})).toBe(CAUSE_WITHHELD);
      expect(redactTrainCommand(`gstack-merge-train shadow --base ${payload}`, {})).toBe(CMD_WITHHELD);
      expect(redactTrainCommand(`gstack-merge-train shadow --repo org/${payload}`, {})).toBe(CMD_WITHHELD);
      const fix = formatRepoCommandsFix(['shadow', '--base', payload, '--repo', `org/${payload}`], {});
      expect(fix).not.toContain(payload);
      const envObj = buildTrainErrorEnvelope({
        code: 'TRAIN_USAGE',
        context: {
          version: SAMPLE_VERSION,
          command: `gstack-merge-train shadow --base ${payload}`,
          max_depth: 1,
          merge_method: 'squash',
          shadow_only: true,
          authority_mode: 'shadow_zero_merge_authority',
          env_var_names: [payload],
          cause: payload,
        },
        env: {},
      });
      expect(envObj.context.command).toBe(CMD_WITHHELD);
      expect(envObj.context.cause).toBe(CAUSE_WITHHELD);
      expect(envObj.context.env_var_names).toEqual(['<REDACTED-ENV-NAME>']);
      expect(JSON.stringify(envObj)).not.toContain(payload);
      expect(formatTrainErrorStderr(envObj)).not.toContain(payload);
    }
  });

  test('4. env_var_names allows only the closed enum and withholds arbitrary, short, PII, and NDA identifiers', () => {
    const allowed = ['GSTACK_MERGE_TRAIN_ENABLED', 'GSTACK_STATE_ROOT', 'CI', 'HOME', 'PATH', 'NODE_ENV', 'GITHUB_TOKEN'];
    const disallowed = [
      'GSTACK_OK',
      'A_1',
      'FOO_BAR_NDA',
      '_NDA_SECRET',
      'USER_SSN_123',
      'PII_EMAIL_CORP',
      `FOO_${FAKE_SK_LIVE}`,
      `x${FAKE_GHP}`,
      'toString',
      '__proto__',
      'constructor',
      'GITHUB_TOKEN=secret',
    ];
    const envObj = buildTrainErrorEnvelope({
      code: 'TRAIN_USAGE',
      context: {
        version: SAMPLE_VERSION,
        command: 'shadow',
        max_depth: 1,
        merge_method: 'squash',
        shadow_only: true,
        authority_mode: 'shadow_zero_merge_authority',
        env_var_names: [...allowed, ...disallowed],
        cause: 'invalid_usage',
      },
      env: {},
    });
    expect(envObj.context.env_var_names).toEqual([
      ...allowed,
      ...disallowed.map(() => '<REDACTED-ENV-NAME>'),
    ]);
    const serialized = JSON.stringify(envObj);
    const stderr = formatTrainErrorStderr(envObj);
    for (const bad of disallowed) {
      if (bad !== 'GITHUB_TOKEN=secret') {
        expect(serialized).not.toContain(bad);
        expect(stderr).not.toContain(bad);
      } else {
        expect(serialized).not.toContain('GITHUB_TOKEN=secret');
        expect(stderr).not.toContain('GITHUB_TOKEN=secret');
      }
    }
  });

  test('5. writeRedactedTrace never echoes raw root path even when root segments contain PII or secrets', () => {
    const base = makeRealTmp('train-zero-echo-');
    try {
      const emailSeg = ['alice', 'company.com'].join('@');
      const secretSeg = `prefix_${FAKE_GHP}`;
      const piiRoot = path.join(base, emailSeg, secretSeg);
      fs.mkdirSync(piiRoot, { recursive: true });

      const envObj = buildTrainErrorEnvelope({
        code: 'TRAIN_USAGE',
        writeTrace: true,
        context: {
          version: SAMPLE_VERSION,
          command: 'gstack-merge-train shadow --max-depth 2',
          max_depth: 2,
          merge_method: 'squash',
          shadow_only: true,
          authority_mode: 'shadow_zero_merge_authority',
          env_var_names: ['GSTACK_STATE_ROOT'],
          cause: 'invalid_usage',
        },
        env: { GSTACK_STATE_ROOT: piiRoot },
      });

      expect(envObj.trace_path).toBeDefined();
      expect(envObj.trace_path!).toMatch(REL_TRACE_RE);
      expect(envObj.trace_path!.startsWith('merge-train/traces/')).toBe(true);

      const jsonOut = JSON.stringify(envObj);
      const stderrOut = formatTrainErrorStderr(envObj);
      const traceBody = fs.readFileSync(path.join(piiRoot, envObj.trace_path!), 'utf8');

      for (const channel of [envObj.trace_path!, jsonOut, stderrOut, traceBody]) {
        expect(channel).not.toContain(base);
        expect(channel).not.toContain(emailSeg);
        expect(channel).not.toContain(FAKE_GHP);
        expect(channel).not.toContain(secretSeg);
      }
      if (process.platform !== 'win32') {
        expect(fs.statSync(path.join(piiRoot, envObj.trace_path!)).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.join(piiRoot, 'merge-train')).mode & 0o777).toBe(0o700);
        expect(fs.statSync(path.join(piiRoot, 'merge-train', 'traces')).mode & 0o777).toBe(0o700);
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  test('6. normalizeStateRoot and writeRedactedTrace explicitly reject Windows UNC, device, drive-relative, ADS, and traversal roots', () => {
    const win32Rejected = [
      '\\\\host\\share',
      '\\\\host\\share\\sub',
      '//host/share',
      '\\\\?\\C:\\state',
      '\\\\.\\pipe\\train',
      '//?/C:/state',
      '//./pipe/train',
      '\\dir',
      '\\dir\\sub',
      '/dir',
      '/tmp/state',
      'C:relative',
      'C:',
      'C:\\',
      'C:/',
      'C:\\Users\\dev\\state:ads',
      'C:\\Users\\dev\\..\\evil',
      'C:\\Users\\dev\\.\\sub',
      'C:\\Users\\dev\\\\sub',
      'C:\\Users\\NUL',
      'C:\\Users\\CON.txt',
      'C:\\Users\\trailing.',
      'C:\\Users\\trailing ',
      'C:\\Users\\bad<char',
      'relative\\state',
      '.gstack',
      '   ',
      ' C:\\Users\\dev ',
    ];
    for (const bad of win32Rejected) {
      expect(normalizeStateRoot(bad, 'win32')).toBeUndefined();
    }
    expect(normalizeStateRoot('C:\\Users\\dev\\.gstack', 'win32')).toBe('C:\\Users\\dev\\.gstack');
    expect(normalizeStateRoot('C:\\Users\\dev\\.gstack\\', 'win32')).toBe('C:\\Users\\dev\\.gstack');
    expect(normalizeStateRoot('C:/Users/dev/.gstack/', 'win32')).toBe('C:\\Users\\dev\\.gstack');
    expect(normalizeStateRoot('C:\\Users\\dev/.gstack', 'win32')).toBe('C:\\Users\\dev\\.gstack');

    const posixRejected = [
      '/',
      '//host/share',
      '\\\\host\\share',
      '\\\\?\\C:\\state',
      '\\dir',
      '/tmp/a\\b',
      '/tmp/a//b',
      '/tmp/a/../b',
      '/tmp/a/./b',
      'relative/root',
      '.gstack',
      '   ',
      ' /tmp/foo ',
      '/tmp/foo\x00bar',
    ];
    for (const bad of posixRejected) {
      expect(normalizeStateRoot(bad, 'linux')).toBeUndefined();
    }
    expect(normalizeStateRoot('/tmp/foo/', 'linux')).toBe('/tmp/foo');
    expect(normalizeStateRoot('/tmp/foo///', 'linux')).toBe('/tmp/foo');

    const base = makeRealTmp('train-win32-guard-');
    try {
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: '\\\\host\\share' }, 'win32')).toBeUndefined();
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: '\\\\?\\C:\\tmp' }, 'win32')).toBeUndefined();
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: '\\dir' }, 'win32')).toBeUndefined();
      // On win32 a leading POSIX slash path is drive-relative and MUST fail without creating files
      const driveRelativePosix = process.platform === 'win32' ? base.replace(/^[A-Za-z]:/, '').replace(/\\/g, '/') : base;
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: '/train-win32-guard' }, 'win32')).toBeUndefined();
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: driveRelativePosix }, 'win32')).toBeUndefined();
      expect(fs.existsSync(path.join(base, 'merge-train'))).toBe(false);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('fail-closed adversarial withholding (zero denylist)', () => {
  test('withholds adversarial secret, control-char, homoglyph, and prototype payloads on redactTrainCause and redactTrainCommand', () => {
    const attacks: Array<[string, string]> = [
      ['gstack-merge-train shadow --secretkey=secKeyVal1', 'secKeyVal1'],
      ['gstack-merge-train shadow --api.key=apiDotKeyVal2', 'apiDotKeyVal2'],
      ['gstack-merge-train shadow --db.password dbPassVal3', 'dbPassVal3'],
      ['GHPAT=ghPatVal4', 'ghPatVal4'],
      ['PRIVATEKEY:privKeyVal5', 'privKeyVal5'],
      ['X-Bearer xBearerVal6', 'xBearerVal6'],
      ['foo-Basic fooBasicVal7', 'fooBasicVal7'],
      ['curl -fsSLu alice:curlPassVal8 https://example.com', 'curlPassVal8'],
      ['curl\n--data\nhunter2Val9', 'hunter2Val9'],
      ['redis-cli AUTH redisAuthVal10 Authorization: Bearer tVal10', 'redisAuthVal10'],
      ['foo=eqSecretVal11', 'eqSecretVal11'],
      ['alice:colonSecretVal12', 'colonSecretVal12'],
      ['https://tok1@secret2!p3@example.com/app', 'secret2!p3'],
      ['Digest\ndigestCrossLineVal13', 'digestCrossLineVal13'],
      ['API_KEY\n=crossEqVal15', 'crossEqVal15'],
      ['password\n: crossColonVal16', 'crossColonVal16'],
      ['token=sec1/Bearer sec2LeakedVal17', 'sec2LeakedVal17'],
      ['--token=sec1/-token sec2FlagVal18', 'sec2FlagVal18'],
      ['\x1b[31mchurn\x1b[0m', 'churn'],
      ['churn\x00nulSecretVal24', 'nulSecretVal24'],
      ['\x9b31mchurn', 'churn'],
      ['\u0441hurn', '\u0441hurn'],
      ['&quot;churn&quot;', 'churn'],
      ['{"token":"jsonSecretVal25"}', 'jsonSecretVal25'],
      [FAKE_PEM, 'MIIEowIBAAKC'],
      ['gstack-merge-train shadow -- --max-depth 2', '--max-depth'],
      ['gstack-merge-train shadow --max-depth 9', '--max-depth'],
      ['gstack-merge-train shadow --repo garrytan/../secret', 'secret'],
      ['gstack-merge-train shadow --base', '--base'],
      ['toString', 'toString'],
      ['__proto__', '__proto__'],
      ['constructor', 'constructor'],
    ];
    for (const [payload, needle] of attacks) {
      const cOut = redactTrainCause(payload, {});
      expect(cOut).toBe(CAUSE_WITHHELD);
      expect(cOut).not.toContain(needle);
      const cmdOut = redactTrainCommand(payload, {});
      expect(cmdOut).toBe(CMD_WITHHELD);
      expect(cmdOut).not.toContain(needle);
    }
  });

  test('withholds env.value secrets (plain and base64) across every channel via lib/redact-engine.ts', () => {
    const secretVal = ['deadbeef', '01234567'].join('');
    const envTokenVal = ['fixture', 'Env', 'Val99'].join('');
    const b64Secret = Buffer.from(envTokenVal).toString('base64').replace(/=+$/, '');
    const env: NodeJS.ProcessEnv = Object.fromEntries([
      [['API', 'SECRET'].join('_'), secretVal],
      [['DEPLOY', 'TOKEN'].join('_'), envTokenVal],
      [['EXACT', 'KEY'].join('_'), 'GSTACK_STATE_ROOT'],
    ]);

    expect(redactTrainCause(`expected tree ${secretVal} disagreed with actual 00000000`, env)).toBe(CAUSE_WITHHELD);
    expect(redactTrainCommand(`gstack-merge-train shadow --pin ${secretVal}`, env)).toBe(CMD_WITHHELD);
    expect(redactTrainCommand(`gstack-merge-train shadow --base ${b64Secret}`, env)).toBe(CMD_WITHHELD);

    const fix = formatRepoCommandsFix(['shadow', '--pin', secretVal, '--base', b64Secret], env);
    expect(fix).not.toContain(secretVal);
    expect(fix).not.toContain(b64Secret);
    expect(fix).toContain('--pin <REDACTED-ARG>');
    expect(fix).toContain('--base <REDACTED-ARG>');

    const envObj = buildTrainErrorEnvelope({
      code: 'TRAIN_USAGE',
      context: {
        version: SAMPLE_VERSION,
        command: 'gstack-merge-train status',
        max_depth: 1,
        merge_method: 'squash',
        shadow_only: true,
        authority_mode: 'shadow_zero_merge_authority',
        env_var_names: ['GSTACK_MERGE_TRAIN_ENABLED', 'GSTACK_STATE_ROOT', secretVal],
        cause: `active freeze ${secretVal}`,
      },
      env,
    });
    expect(envObj.context.env_var_names).toEqual(['GSTACK_MERGE_TRAIN_ENABLED', '<REDACTED-ENV-NAME>', '<REDACTED-ENV-NAME>']);
    expect(envObj.context.cause).toBe(CAUSE_WITHHELD);
    expect(JSON.stringify(envObj)).not.toContain(secretVal);
  });

  test('formatRepoCommandsFix handles --, --allow-repo-commands pairing, unknown flags, trailing flags, and cap', () => {
    expect(formatRepoCommandsFix(['--base', '--allow-repo-commands', 'opaqueSecret999'], {})).toBe(
      'rerun with --base <REDACTED-ARG> --allow-repo-commands to opt in to repository commands',
    );
    expect(formatRepoCommandsFix(['shadow', '--', 'pos', '--base', 'opaqueSecret999'], {})).toBe(
      'rerun with shadow <REDACTED-ARG> --allow-repo-commands to opt in to repository commands',
    );
    expect(formatRepoCommandsFix(['--unknown', '--base', 'opaqueSecret999'], {})).toBe(
      'rerun with <REDACTED-ARG> --allow-repo-commands to opt in to repository commands',
    );
    expect(formatRepoCommandsFix(['--repo', 'garrytan/gbrain', '--base'], {})).toBe(
      'rerun with --repo <REDACTED-ARG> --allow-repo-commands to opt in to repository commands',
    );
    expect(formatRepoCommandsFix(['--repo=garrytan/../evil', '--base=main/..', '--pin=nothex'], {})).toBe(
      'rerun with --repo=<REDACTED-ARG> --base=<REDACTED-ARG> --pin=<REDACTED-ARG> --allow-repo-commands to opt in to repository commands',
    );
    expect(formatRepoCommandsFix(Array.from({ length: 65 }, () => '--json'), {})).toBe(
      'rerun with --allow-repo-commands to opt in to repository commands',
    );
  });

  test('rejects 80KB oversized inputs in O(1) time without ReDoS', () => {
    const huge = 'a'.repeat(80_000);
    const start = performance.now();
    expect(redactTrainCause(huge, {})).toBe(CAUSE_WITHHELD);
    expect(redactTrainCommand(huge, {})).toBe(CMD_WITHHELD);
    expect(normalizeStateRoot(`/${huge}`, 'linux')).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(100);
  });
});

describe('buildTrainErrorEnvelope, formatTrainErrorStderr, and writeRedactedTrace', () => {
  test('sanitizes every envelope field, validates runtime codes, and supports REPO_COMMANDS_NOT_ALLOWED', () => {
    const repoCmdEnv = buildTrainErrorEnvelope({
      code: 'REPO_COMMANDS_NOT_ALLOWED',
      callerFlags: ['shadow', '--max-depth', '2', '--token', FAKE_GHP],
      context: {
        version: 'alice:hunter2',
        command: `gstack-merge-train shadow --token ${FAKE_GHP}`,
        max_depth: 999_999,
        merge_method: 'squash',
        shadow_only: true,
        authority_mode: 'shadow_zero_merge_authority',
        env_var_names: ['GSTACK_STATE_ROOT', 'BAD=secretVal'],
        cause: `Bearer ${FAKE_SK_ANT}`,
      },
      env: {},
    });
    expect(repoCmdEnv.exit_code).toBe(3);
    expect(repoCmdEnv.context.version).toBe('(version withheld)');
    expect(repoCmdEnv.context.command).toBe(CMD_WITHHELD);
    expect(repoCmdEnv.context.max_depth).toBe(0);
    expect(repoCmdEnv.context.cause).toBe(CAUSE_WITHHELD);
    expect(repoCmdEnv.context.env_var_names).toEqual(['GSTACK_STATE_ROOT', '<REDACTED-ENV-NAME>']);
    expect(repoCmdEnv.fix).toBe(
      'rerun with shadow --max-depth 2 <REDACTED-ARG> --allow-repo-commands to opt in to repository commands',
    );
    const line = formatTrainErrorStderr(repoCmdEnv);
    expect(line).not.toContain('hunter2');
    expect(line).not.toContain(FAKE_GHP);
    expect(line).not.toContain(FAKE_SK_ANT);
    expect(line).not.toContain('secretVal');

    const okOverride = buildTrainErrorEnvelope({
      code: 'TRAIN_SHADOW_DEPTH_EXCEEDED',
      fixOverride: 'rerun with gstack-merge-train shadow --max-depth 2',
      context: {
        version: SAMPLE_VERSION,
        command: 'gstack-merge-train shadow --max-depth 2',
        max_depth: 2,
        merge_method: 'merge',
        shadow_only: true,
        authority_mode: 'read_only_replay',
        env_var_names: [],
        cause: 'requested max_depth 3 exceeds shadow cap 2',
      },
      env: {},
    });
    expect(okOverride.fix).toBe('rerun with gstack-merge-train shadow --max-depth 2');
    expect(okOverride.context.version).toBe(SAMPLE_VERSION);
    const okStderr = formatTrainErrorStderr(okOverride);
    expect(okStderr).toContain(`version=${SAMPLE_VERSION}`);
    expect(okStderr).not.toContain(`v=${SAMPLE_VERSION}`);
    expect(scan(okStderr, { processEnv: {} }).findings).toEqual([]);

    const sampleIp1 = ['8', '8', '8', '8'].join('.');
    const sampleIp2 = ['93', '184', '216', '34'].join('.');
    const samplePrivIp1 = ['192', '168', '1', '1'].join('.');
    const samplePrivIp2 = ['10', '0', '0', '1'].join('.');
    for (const [rawVer, expectedVer] of [
      [`${SAMPLE_VERSION}\n`, SAMPLE_VERSION],
      [`${SAMPLE_VERSION}\r\n`, SAMPLE_VERSION],
      [`${SAMPLE_VERSION}-rc.1\n`, `${SAMPLE_VERSION}-rc.1`],
      [`v${SAMPLE_VERSION}`, `v${SAMPLE_VERSION}`],
      [sampleIp1, '(version withheld)'],
      [`${sampleIp1}\n`, '(version withheld)'],
      [`v${sampleIp1}`, '(version withheld)'],
      [sampleIp2, '(version withheld)'],
      [samplePrivIp1, '(version withheld)'],
      [samplePrivIp2, '(version withheld)'],
      [`${SAMPLE_VERSION}\x00`, '(version withheld)'],
      [`\x1b${SAMPLE_VERSION}`, '(version withheld)'],
      [`\v${SAMPLE_VERSION}`, '(version withheld)'],
    ] as const) {
      const envVer = buildTrainErrorEnvelope({
        code: 'TRAIN_USAGE',
        context: {
          version: rawVer,
          command: 'shadow',
          max_depth: 1,
          merge_method: 'squash',
          shadow_only: true,
          authority_mode: 'shadow_zero_merge_authority',
          env_var_names: [],
          cause: 'churn',
        },
        env: {},
      });
      expect(envVer.context.version).toBe(expectedVer);
      const stderrVer = formatTrainErrorStderr(envVer);
      expect(scan(stderrVer, { processEnv: {} }).findings).toEqual([]);
      if (expectedVer === '(version withheld)') {
        expect(stderrVer).not.toContain(sampleIp1);
        expect(stderrVer).not.toContain(sampleIp2);
        expect(stderrVer).not.toContain(samplePrivIp1);
        expect(stderrVer).not.toContain(samplePrivIp2);
      }
    }

    for (const [secretVar, secretVer] of [
      ['API_KEY', SAMPLE_VERSION],
      ['API_KEY', `v${SAMPLE_VERSION}`],
      ['DEPLOY_SECRET', `v${SAMPLE_VERSION}-rc.1`],
    ] as const) {
      const secretEnv: NodeJS.ProcessEnv = { [secretVar]: secretVer };
      const envLeak = buildTrainErrorEnvelope({
        code: 'TRAIN_USAGE',
        context: {
          version: secretVer,
          command: 'shadow',
          max_depth: 1,
          merge_method: 'squash',
          shadow_only: true,
          authority_mode: 'shadow_zero_merge_authority',
          env_var_names: [],
          cause: 'churn',
        },
        env: secretEnv,
      });
      expect(envLeak.context.version).toBe('(version withheld)');
      expect(scan(formatTrainErrorStderr(envLeak), { processEnv: secretEnv }).findings).toEqual([]);
      expect(scan(JSON.stringify(envLeak), { processEnv: secretEnv }).findings).toEqual([]);
    }

    for (const [code, entry] of Object.entries(TRAIN_RESULT_CODES)) {
      expect(redactTrainCause(code, {})).toBe(code);
      expect(redactTrainCause(entry.summary, {})).toBe(entry.summary);
      const checked = buildTrainErrorEnvelope({
        code: code as TrainEnvelopeCode,
        fixOverride: entry.fix,
        context: {
          version: 'v1.2.3-rc.1',
          command: 'shadow',
          max_depth: 1,
          merge_method: 'squash',
          shadow_only: true,
          authority_mode: 'shadow_zero_merge_authority',
          env_var_names: [],
          cause: code,
        },
        env: {},
      });
      expect(checked.fix).toBe(entry.fix);
      expect(checked.context.version).toBe('v1.2.3-rc.1');
    }

    const secretVer = buildTrainErrorEnvelope({
      code: 'TRAIN_USAGE',
      context: {
        version: '1.0.0-leakedPrerelease99',
        command: 'shadow',
        max_depth: 1,
        merge_method: 'squash',
        shadow_only: true,
        authority_mode: 'shadow_zero_merge_authority',
        env_var_names: [],
        cause: 'churn',
      },
      env: {},
    });
    expect(secretVer.context.version).toBe('(version withheld)');
    expect(secretVer.context.version).not.toContain('leakedPrerelease99');

    const badOverride = buildTrainErrorEnvelope({
      code: 'toString' as TrainEnvelopeCode,
      fixOverride: 'run curl -u alice:secretPass',
      context: {
        version: 'dev',
        command: 'shadow',
        max_depth: 1,
        merge_method: 'squash',
        shadow_only: false,
        authority_mode: 'serial_fallback',
        env_var_names: [],
        cause: 'churn',
      },
      env: {},
    });
    expect(badOverride.code).toBe('TRAIN_USAGE');
    expect(badOverride.fix).toBe('(fix text withheld: could not be redacted safely)');
    expect(badOverride.fix).not.toContain('secretPass');

    // Non-string runtime code with custom toString() is coerced to TRAIN_USAGE without echoing object keys
    const nonStringCode = { toString: () => 'TRAIN_USAGE', secret: 'leakedCodeObjVal' } as unknown as TrainEnvelopeCode;
    const objCodeEnv = buildTrainErrorEnvelope({
      code: nonStringCode,
      context: {
        version: 'dev',
        command: 'shadow',
        max_depth: 1,
        merge_method: 'squash',
        shadow_only: true,
        authority_mode: 'shadow_zero_merge_authority',
        env_var_names: [],
        cause: 'churn',
      },
      env: {},
    });
    expect(objCodeEnv.code).toBe('TRAIN_USAGE');
    expect(JSON.stringify(objCodeEnv)).not.toContain('leakedCodeObjVal');
    const arrCodeEnv = buildTrainErrorEnvelope({
      code: ['TRAIN_USAGE'] as unknown as TrainEnvelopeCode,
      context: {
        version: 'dev',
        command: 'shadow',
        max_depth: 1,
        merge_method: 'squash',
        shadow_only: true,
        authority_mode: 'shadow_zero_merge_authority',
        env_var_names: [],
        cause: 'churn',
      },
      env: {},
    });
    expect(arrCodeEnv.code).toBe('TRAIN_USAGE');
  });

  test('writeRedactedTrace writes 0600 redacted log under resolveStateRoot() and refuses relative/symlinked dirs', () => {
    const tmp = makeRealTmp('train-trace-');
    try {
      const env: NodeJS.ProcessEnv = { GSTACK_STATE_ROOT: tmp };
      const rel = writeRedactedTrace(
        `gstack-merge-train shadow --token ${FAKE_GHP}`,
        '../../evil' as TrainEnvelopeCode,
        `HTTP 401 Authorization: Bearer ${FAKE_SK_ANT}`,
        env,
      );
      expect(rel).toBeDefined();
      expect(rel!).toMatch(REL_TRACE_RE);
      expect(rel!.endsWith('-train_usage.log')).toBe(true);
      expect(rel!).not.toContain(tmp);
      const fullPath = path.join(tmp, rel!);
      const body = fs.readFileSync(fullPath, 'utf8');
      expect(body).toContain(`command=${CMD_WITHHELD}`);
      expect(body).toContain('code=TRAIN_USAGE');
      expect(body).toContain(`cause=${CAUSE_WITHHELD}`);
      expect(body).not.toContain(FAKE_GHP);
      expect(body).not.toContain(FAKE_SK_ANT);
      const nonStrRel = writeRedactedTrace('shadow', { toString: () => 'TRAIN_USAGE' } as unknown as TrainEnvelopeCode, 'churn', env);
      expect(nonStrRel).toBeDefined();
      expect(nonStrRel!).toMatch(REL_TRACE_RE);
      expect(nonStrRel!.endsWith('-train_usage.log')).toBe(true);
      if (process.platform !== 'win32') {
        expect(fs.statSync(fullPath).mode & 0o777).toBe(0o600);
      }

      // Symlinked traces dir fails closed
      const symRoot = makeRealTmp('train-sym-');
      try {
        fs.mkdirSync(path.join(symRoot, 'merge-train'), { recursive: true });
        fs.symlinkSync(tmp, path.join(symRoot, 'merge-train', 'traces'));
        expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: symRoot })).toBeUndefined();
      } finally {
        fs.rmSync(symRoot, { recursive: true, force: true });
      }

      // Relative, empty, and whitespace roots fail closed
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', {})).toBeUndefined();
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: 'relative/root' })).toBeUndefined();
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: '   ' })).toBeUndefined();
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: ` ${tmp} ` })).toBeUndefined();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
