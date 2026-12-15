import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  TRAIN_RESULT_CODES,
  buildTrainErrorEnvelope,
  formatRepoCommandsFix,
  formatTrainErrorStderr,
  redactTrainCause,
  redactTrainCommand,
  writeRedactedTrace,
  type TrainEnvelopeCode,
} from '../lib/result-codes-train';

const CAUSE_WITHHELD = '(cause withheld: it could not be redacted safely)';
const CMD_WITHHELD = '(command withheld: it could not be redacted safely)';

// Synthetic secret shapes assembled at runtime so this test file never carries live-format tokens.
const FAKE_GHP = ['ghp', '_', 'A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q7R8'].join('');
const FAKE_GHS = ['ghs', '_', 'SECRET999999999'].join('');
const FAKE_SK_ANT = ['sk', '-ant-', 'api03-TEST0000000000000000000000000000'].join('');
const FAKE_PAT = ['pat', '_CONFORMANCE_VALUE_42'].join('');
const FAKE_PEM = ['-----BEGIN RSA ', 'PRIVATE KEY-----\nMIIEowIBAAKC\n-----END RSA ', 'PRIVATE KEY-----'].join('');
const SAMPLE_VERSION = ['1', '111', '7', '0'].join('.');

describe('TRAIN_RESULT_CODES registry', () => {
  test('registers all 17 merge-train result codes with unique anchors and non-empty metadata', () => {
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

describe('HARN-1 RED01..RED05 conformance vectors', () => {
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

  test('RED05_invalid_env_var_name_smuggling replaces smuggled KEY=val env names', () => {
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

  test('redactTrainCommand echoes only allowlisted gstack-merge-train subcommands and safe flags', () => {
    expect(redactTrainCommand('', {})).toBe('(unknown)');
    expect(redactTrainCommand('   ', {})).toBe('(unknown)');
    expect(redactTrainCommand('gstack-merge-train', {})).toBe('gstack-merge-train');
    expect(redactTrainCommand('shadow', {})).toBe('shadow');
    expect(redactTrainCommand('reconcile', {})).toBe('reconcile');
    expect(
      redactTrainCommand(
        'gstack-merge-train   shadow --max-depth 2 --merge-method=squash --repo garrytan/gbrain --base main --pin 0123456789abcdef --json',
        {},
      ),
    ).toBe(
      'gstack-merge-train shadow --max-depth 2 --merge-method=squash --repo garrytan/gbrain --base main --pin 0123456789abcdef --json',
    );
    expect(redactTrainCommand('gstack-merge-train --allow-repo-commands --dry-run', {})).toBe(
      'gstack-merge-train --allow-repo-commands --dry-run',
    );
  });

  test('formatRepoCommandsFix echoes only safe flags and drops/redacts everything else', () => {
    expect(formatRepoCommandsFix([], {})).toBe('rerun with --allow-repo-commands to opt in to repository commands');
    expect(formatRepoCommandsFix(['--allow-repo-commands'], {})).toBe(
      'rerun with --allow-repo-commands to opt in to repository commands',
    );
    expect(
      formatRepoCommandsFix(
        ['shadow', '--max-depth', '2', '--merge-method=squash', '--repo', 'garrytan/gbrain', '--json'],
        {},
      ),
    ).toBe(
      'rerun with shadow --max-depth 2 --merge-method=squash --repo garrytan/gbrain --json --allow-repo-commands to opt in to repository commands',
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

describe('fail-closed adversarial withholding (zero denylist)', () => {
  test('withholds every #5500/#5506 bypass permutation on redactTrainCause and redactTrainCommand', () => {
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
      ['Digest digestSpaceVal14', 'digestSpaceVal14'],
      ['API_KEY\n=crossEqVal15', 'crossEqVal15'],
      ['password\n: crossColonVal16', 'crossColonVal16'],
      ['token=sec1/Bearer sec2LeakedVal17', 'sec2LeakedVal17'],
      ['--token=sec1/-token sec2FlagVal18', 'sec2FlagVal18'],
      ['signature=sigVal19', 'sigVal19'],
      ['signature sigSpaceVal20', 'sigSpaceVal20'],
      ['ghPat ghPatSpaceVal21', 'ghPatSpaceVal21'],
      ['PAT1=patOneVal22', 'patOneVal22'],
      ['passphrase passPhraseVal23', 'passPhraseVal23'],
      ['\x1b[31mchurn\x1b[0m', 'churn'],
      ['churn\x00nulSecretVal24', 'nulSecretVal24'],
      ['\x9b31mchurn', 'churn'],
      ['\u0441hurn', '\u0441hurn'], // Cyrillic confusable
      ['&quot;churn&quot;', 'churn'],
      ['{"token":"jsonSecretVal25"}', 'jsonSecretVal25'],
      [FAKE_PEM, 'MIIEowIBAAKC'],
      ['gstack-merge-train shadow -- --base main', '--base'],
      ['gstack-merge-train shadow --max-depth 9', '--max-depth'],
      ['gstack-merge-train shadow --repo garrytan/../secret', 'secret'],
      ['gstack-merge-train shadow --repo garrytan/.git', '.git'],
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
    const branchVal = ['release/', 'fixture-branch'].join('');
    const b64Secret = Buffer.from(envTokenVal).toString('base64').replace(/=+$/, '');
    const env: NodeJS.ProcessEnv = Object.fromEntries([
      [['API', 'SECRET'].join('_'), secretVal],
      [['DEPLOY', 'TOKEN'].join('_'), envTokenVal],
      [['BRANCH', 'KEY'].join('_'), branchVal],
    ]);

    expect(redactTrainCause(`expected tree ${secretVal} disagreed with actual 00000000`, env)).toBe(CAUSE_WITHHELD);
    expect(redactTrainCommand(`gstack-merge-train shadow --pin ${secretVal}`, env)).toBe(CMD_WITHHELD);
    expect(redactTrainCommand(`gstack-merge-train shadow --base ${b64Secret}`, env)).toBe(CMD_WITHHELD);

    const fix = formatRepoCommandsFix(['shadow', '--base', branchVal, '--pin', secretVal], env);
    expect(fix).not.toContain(branchVal);
    expect(fix).not.toContain(secretVal);
    expect(fix).toContain('--base <REDACTED-ARG>');
    expect(fix).toContain('--pin <REDACTED-ARG>');

    const envObj = buildTrainErrorEnvelope({
      code: 'TRAIN_USAGE',
      context: {
        version: SAMPLE_VERSION,
        command: 'gstack-merge-train status',
        max_depth: 1,
        merge_method: 'squash',
        shadow_only: true,
        authority_mode: 'shadow_zero_merge_authority',
        env_var_names: ['GSTACK_OK', secretVal],
        cause: `active freeze ${secretVal}`,
      },
      env,
    });
    expect(envObj.context.env_var_names).toEqual(['GSTACK_OK', '<REDACTED-ENV-NAME>']);
    expect(envObj.context.cause).toBe(CAUSE_WITHHELD);
    expect(JSON.stringify(envObj)).not.toContain(secretVal);
  });

  test('formatRepoCommandsFix handles --, --allow-repo-commands pairing, unknown flags, trailing value flags, and cap', () => {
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
      'rerun with --repo garrytan/gbrain <REDACTED-ARG> --allow-repo-commands to opt in to repository commands',
    );
    expect(formatRepoCommandsFix(['--repo=garrytan/../evil', '--base=main/..'], {})).toBe(
      'rerun with --repo=<REDACTED-ARG> --base=<REDACTED-ARG> --allow-repo-commands to opt in to repository commands',
    );
    expect(formatRepoCommandsFix(Array.from({ length: 65 }, () => '--json'), {})).toBe(
      'rerun with --allow-repo-commands to opt in to repository commands',
    );
  });

  test('rejects 80KB oversized inputs in linear/O(1) time without ReDoS', () => {
    const huge = 'a'.repeat(80_000);
    const start = performance.now();
    expect(redactTrainCause(huge, {})).toBe(CAUSE_WITHHELD);
    expect(redactTrainCommand(huge, {})).toBe(CMD_WITHHELD);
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
        env_var_names: ['GSTACK_OK', 'BAD=secretVal'],
        cause: `Bearer ${FAKE_SK_ANT}`,
      },
      env: {},
    });
    expect(repoCmdEnv.exit_code).toBe(3);
    expect(repoCmdEnv.context.version).toBe('(version withheld)');
    expect(repoCmdEnv.context.command).toBe(CMD_WITHHELD);
    expect(repoCmdEnv.context.max_depth).toBe(0);
    expect(repoCmdEnv.context.cause).toBe(CAUSE_WITHHELD);
    expect(repoCmdEnv.context.env_var_names).toEqual(['GSTACK_OK', '<REDACTED-ENV-NAME>']);
    expect(repoCmdEnv.fix).toBe(
      'rerun with shadow --max-depth 2 <REDACTED-ARG> --allow-repo-commands to opt in to repository commands',
    );
    const line = formatTrainErrorStderr(repoCmdEnv);
    expect(line).not.toContain('hunter2');
    expect(line).not.toContain(FAKE_GHP);
    expect(line).not.toContain(FAKE_SK_ANT);
    expect(line).not.toContain('secretVal');

    // Safe fixOverride passes; arbitrary/secret fixOverride is withheld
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

    // Every registered TRAIN_RESULT_CODES key, summary, and fix passes the closed positive allowlist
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

    // Secret smuggled in prerelease suffix is withheld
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
  });

  test('writeRedactedTrace writes 0600 redacted log under GSTACK_STATE_ROOT and refuses symlinked trace dirs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'train-trace-'));
    try {
      const env: NodeJS.ProcessEnv = { GSTACK_STATE_ROOT: tmp };
      const file = writeRedactedTrace(
        `gstack-merge-train shadow --token ${FAKE_GHP}`,
        '../../evil' as TrainEnvelopeCode,
        `HTTP 401 Authorization: Bearer ${FAKE_SK_ANT}`,
        env,
      );
      expect(file).toBeDefined();
      expect(file!.startsWith(path.join(tmp, 'merge-train', 'traces'))).toBe(true);
      expect(file!.endsWith('-train_usage.log')).toBe(true);
      const body = fs.readFileSync(file!, 'utf8');
      expect(body).toContain(`command=${CMD_WITHHELD}`);
      expect(body).toContain('code=TRAIN_USAGE');
      expect(body).toContain(`cause=${CAUSE_WITHHELD}`);
      expect(body).not.toContain(FAKE_GHP);
      expect(body).not.toContain(FAKE_SK_ANT);
      if (process.platform !== 'win32') {
        expect(fs.statSync(file!).mode & 0o777).toBe(0o600);
      }

      // Secret-bearing GSTACK_STATE_ROOT fails closed
      expect(
        writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: path.join(tmp, FAKE_GHP) }),
      ).toBeUndefined();

      // Symlinked traces dir fails closed
      const symRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'train-sym-'));
      try {
        fs.mkdirSync(path.join(symRoot, 'merge-train'), { recursive: true });
        fs.symlinkSync(tmp, path.join(symRoot, 'merge-train', 'traces'));
        expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: symRoot })).toBeUndefined();
      } finally {
        fs.rmSync(symRoot, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('withholds prefixed provider tokens across --base, --head, --repo, formatRepoCommandsFix, and env_var_names', () => {
    const prefixedGhp = `x${FAKE_GHP}`;
    const prefixedGl = ['x', 'glpat', '-abc-def-ghi-jkl-mno-pqr'].join('');
    const prefixedAws = ['X', 'AKIA', 'ABCDEFGHIJKLMNOP'].join('');

    for (const token of [prefixedGhp, `${prefixedGhp}y`, `feat/${prefixedGhp}`, prefixedGl, prefixedAws]) {
      expect(redactTrainCommand(`gstack-merge-train shadow --base ${token}`, {})).toBe(CMD_WITHHELD);
      expect(redactTrainCommand(`gstack-merge-train shadow --head ${token}`, {})).toBe(CMD_WITHHELD);
      expect(redactTrainCommand(`gstack-merge-train shadow --repo garrytan/${token}`, {})).toBe(CMD_WITHHELD);

      const fix = formatRepoCommandsFix(['shadow', '--base', token, '--repo', `garrytan/${token}`], {});
      expect(fix).not.toContain(token);
      expect(fix).toContain('--base <REDACTED-ARG>');
      expect(fix).toContain('--repo <REDACTED-ARG>');

      const envObj = buildTrainErrorEnvelope({
        code: 'TRAIN_USAGE',
        context: {
          version: SAMPLE_VERSION,
          command: `gstack-merge-train shadow --base ${token}`,
          max_depth: 1,
          merge_method: 'squash',
          shadow_only: true,
          authority_mode: 'shadow_zero_merge_authority',
          env_var_names: ['GSTACK_OK', token],
          cause: 'invalid_usage',
        },
        env: {},
      });
      expect(envObj.context.command).toBe(CMD_WITHHELD);
      expect(envObj.context.env_var_names).toEqual(['GSTACK_OK', '<REDACTED-ENV-NAME>']);
      expect(JSON.stringify(envObj)).not.toContain(token);
      expect(formatTrainErrorStderr(envObj)).not.toContain(token);
    }
  });

  test('writeRedactedTrace refuses symlinked root/ancestor, traversal, relative/whitespace roots, PII roots, and normalized-secret roots', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'train-hard-'));
    try {
      const target = path.join(base, 'target');
      fs.mkdirSync(target);
      const sym = path.join(base, 'sym');
      fs.symlinkSync(target, sym);

      // Symlinked root, symlinked ancestor, and .. / . traversal segments
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: sym })).toBeUndefined();
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: path.join(sym, 'sub') })).toBeUndefined();
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: `${base}/safe/../target` })).toBeUndefined();
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: `${base}/./target` })).toBeUndefined();
      expect(fs.existsSync(path.join(target, 'merge-train'))).toBe(false);

      // Relative roots (including empty env falling back to '.gstack') and whitespace roots
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', {})).toBeUndefined();
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: 'relative/root' })).toBeUndefined();
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: '   ' })).toBeUndefined();
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: ` ${target} ` })).toBeUndefined();

      // PII/internal findings in state root fail closed
      const emailRoot = path.join(base, ['alice', 'company.com'].join('@'));
      fs.mkdirSync(emailRoot);
      expect(writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', { GSTACK_STATE_ROOT: emailRoot })).toBeUndefined();
      expect(fs.existsSync(path.join(emailRoot, 'merge-train'))).toBe(false);

      // Normalized path reconstructing an env.value secret fails closed (both /./ and //)
      const splitSecret = ['m7QpV2aK', 'x8RbC4dN'].join('/');
      const secretEnvBase = Object.fromEntries([[['API', 'KEY'].join('_'), splitSecret]]);
      expect(
        writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', {
          ...secretEnvBase,
          GSTACK_STATE_ROOT: `${base}/m7QpV2aK/./x8RbC4dN`,
        }),
      ).toBeUndefined();
      expect(
        writeRedactedTrace('shadow', 'TRAIN_USAGE', 'churn', {
          ...secretEnvBase,
          GSTACK_STATE_ROOT: `${base}/m7QpV2aK//x8RbC4dN`,
        }),
      ).toBeUndefined();
      expect(fs.existsSync(path.join(base, 'm7QpV2aK'))).toBe(false);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
