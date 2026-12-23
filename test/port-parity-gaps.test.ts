import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { diffGapRows, parseGapRows } from '../lib/port/gap-rows';
import { parseBaselineRows } from '../lib/port/gaps';
import { compareJsonLexical, tokenizeJson, validateTolerances } from '../lib/port/parity-json';
import { planVerifyProgress } from '../lib/port/report';
import { parseDiagnosticPaths, referencedPaths } from '../lib/port/verify';
import { checkVerifyCommandWarnings, commandRunsTests, isCompileOnlyCommand, verifyCmdRequiresFullExit, VERIFY_NO_TESTS_CODE } from '../lib/port/verify-cmd-check';
import { stripBranchName } from '../lib/port/sync';
import { applyPlanHints, canonicalizeSliceItemParts, markReadiness, placeAtFront, rebuildPlanSlices, spillOverflow, type WorkSlice } from '../lib/port/verify-items';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const PORT_BIN = path.join(ROOT, 'bin', 'gstack-port');
const BUN = process.execPath;
setDefaultTimeout(60_000);

const tempDirs: string[] = [];

function makeTempDir(prefix = 'gstack-port-pg-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
});

const GIT_ID = {
  GIT_AUTHOR_NAME: 'Port Test',
  GIT_AUTHOR_EMAIL: 'port-test@example.com',
  GIT_COMMITTER_NAME: 'Port Test',
  GIT_COMMITTER_EMAIL: 'port-test@example.com',
  GIT_TERMINAL_PROMPT: '0',
};

function git(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...GIT_ID } });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
  return r.stdout.trim();
}

function write(repo: string, rel: string, content: string): void {
  const full = path.join(repo, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function commitAll(repo: string, msg: string): string {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', msg]);
  return git(repo, ['rev-parse', 'HEAD']);
}

interface PortRun {
  status: number | null;
  stdout: string;
  stderr: string;
  json: () => { ok: boolean; exit_code: number; result?: Record<string, any>; error?: { code: string; detail?: string } };
}

function runPort(repo: string, stateRoot: string, args: string[], extraEnv: Record<string, string> = {}): PortRun {
  const env: NodeJS.ProcessEnv = { ...process.env, ...GIT_ID, GSTACK_STATE_ROOT: stateRoot, GSTACK_HOME: stateRoot, ...extraEnv };
  for (const key of ['CI', 'GITHUB_ACTIONS', 'GITHUB_BASE_REF', 'GITHUB_EVENT_NAME']) if (!(key in extraEnv)) delete env[key];
  const r = spawnSync(BUN, [...bunIsolationArgs(), PORT_BIN, ...args], { cwd: repo, encoding: 'utf8', timeout: 120_000, env });
  const stdout = r.stdout ?? '';
  return { status: r.status, stdout, stderr: r.stderr ?? '', json: () => JSON.parse(stdout) };
}

function newRepo(): { repo: string; state: string; tools: string } {
  const repo = makeTempDir('gstack-port-pg-repo-');
  git(repo, ['init', '-q', '-b', 'main']);
  write(repo, 'README.md', '# sample\n');
  return { repo, state: makeTempDir('gstack-port-pg-state-'), tools: makeTempDir('gstack-port-pg-tools-') };
}

function writeConfig(repo: string, extra: Record<string, unknown>): void {
  write(repo, '.gstack/port.json', JSON.stringify({ schema_version: 1, base_branch: 'main', trunk_branch: 'trunk', paths: { port_paths: ['src/**'], test_globs: ['test/**'] }, ...extra }, null, 2));
}

describe('parity JSON comparator', () => {
  const tol = validateTolerances([{ name: 'score-rounding', cases: ['rank'], path: '/rows/*/score', abs: 1e-5, reason: 'the port rounds scores in single precision' }], 'test');

  test('64-bit ids stay exact next to a tolerated float', () => {
    const ref = '{"rows":[{"id":18446744073709551615,"score":0.123451}]}';
    expect(compareJsonLexical(ref, '{ "rows": [ { "id": 18446744073709551615, "score": 0.123452 } ] }', tol)).toEqual({ equal: true, applied: ['score-rounding'] });
    const offByOne = compareJsonLexical(ref, '{"rows":[{"id":18446744073709551616,"score":0.123451}]}', tol);
    expect(offByOne.equal).toBe(false);
    expect(offByOne.first_diff?.path).toBe('/rows/0/id');
    const tooFar = compareJsonLexical(ref, '{"rows":[{"id":18446744073709551615,"score":0.2}]}', tol);
    expect(tooFar.first_diff?.reason).toContain('outside tolerance');
  });

  test('number spelling matters outside a tolerance and malformed JSON is rejected', () => {
    expect(compareJsonLexical('{"n":1.0}', '{"n":1}', []).equal).toBe(false);
    expect(compareJsonLexical('{"n":1,"s":"a b"}', '{ "n" : 1 , "s" : "a b" }', []).equal).toBe(true);
    expect(compareJsonLexical('{"a":1,"b":2}', '{"b":2,"a":1}', []).equal).toBe(false);
    for (const bad of ['{"a":1,}', '[1 2]', '{"a":01}', '"open', '{} trailing']) expect(() => tokenizeJson(bad)).toThrow();
  });

  test('wildcard case selectors and overlapping tolerances are refused', () => {
    const reason = 'explained in ten or more characters';
    expect(() => validateTolerances([{ name: 'a', cases: ['*'], path: '/x', abs: 1, reason }], 't')).toThrow(/PORT_TOLERANCE_WILDCARD|wildcard/);
    expect(() => validateTolerances([{ name: 'a', cases: ['c'], path: '/x*', abs: 1, reason }], 't')).toThrow(/whole array index/);
    expect(() => validateTolerances([{ name: 'a', cases: ['c'], path: '/x/*', abs: 1, reason }, { name: 'b', cases: ['c'], path: '/x/0', abs: 1, reason }], 't')).toThrow(/overlaps/);
    expect(() => validateTolerances([{ name: 'a', cases: ['c'], path: '/x', reason }], 't')).toThrow(/abs/);
  });

  test('array wildcard does not match numeric object keys, and large decimals are compared without rounding', () => {
    const objKey = compareJsonLexical('{"rows":{"0":{"score":1.0}}}', '{"rows":{"0":{"score":1.000001}}}', tol);
    expect(objKey.equal).toBe(false);
    expect(objKey.first_diff?.path).toBe('/rows/0/score');
    expect(objKey.first_diff?.reason).toBe('number lexemes differ');

    const subUnit = validateTolerances([{ name: 'tiny', cases: ['c'], path: '/x', abs: 0.01, reason: 'allow sub-unit decimal rounding only' }], 't');
    expect(compareJsonLexical('{"x":9007199254740992.0}', '{"x":9007199254740993.0}', subUnit).equal).toBe(false);
    expect(compareJsonLexical('{"x":9007199254740992}', '{"x":9007199254740993.0}', subUnit).equal).toBe(false);
    expect(compareJsonLexical('{"x":9007199254740992.00}', '{"x":9007199254740992.01}', subUnit).equal).toBe(true);
    expect(compareJsonLexical('{"x":9007199254740992.00}', '{"x":9007199254740992.02}', subUnit).equal).toBe(false);
    expect(compareJsonLexical('{"x":1e100000}', '{"x":1}', subUnit).equal).toBe(false);
    expect(compareJsonLexical('{"x":1e-100000}', '{"x":0}', subUnit).equal).toBe(true);
  });

  test('validateTolerances rejects impossible calendar dates in expires', () => {
    const reason = 'explained in ten or more characters';
    for (const bad of ['2026-99-99', '2026-20-01', '2026-02-30', '2026-04-31']) {
      expect(() => validateTolerances([{ name: 'a', cases: ['c'], path: '/x', abs: 1, reason, expires: bad }], 't')).toThrow(/valid calendar date/);
    }
    expect(validateTolerances([{ name: 'a', cases: ['c'], path: '/x', abs: 1, reason, expires: '2028-02-29' }], 't')[0]!.expires).toBe('2028-02-29');
  });
});

const ARM_SCRIPT = String.raw`
import fs from 'node:fs';
import path from 'node:path';
const [arm, id, dir] = process.argv.slice(2);
const port = arm !== 'reference';
console.error('runner banner for ' + arm + ' took ' + (port ? 91 : 12) + 'ms');
const envelope = (code, out) => { fs.writeFileSync(path.join(dir, 'stdout'), out); fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ harness: 'ok', exit_code: code })); };
if (id === 'list') console.log('row 1\nrow 2');
else if (id === 'one-byte') console.log(port ? 'abd' : 'abc');
else if (id === 'rank') console.log(JSON.stringify({ rows: [{ id: '18446744073709551615', score: port ? 0.500001 : 0.5 }] }).replace('"18446744073709551615"', '18446744073709551615'));
else if (id === 'intended-error') envelope(2, 'error: unknown flag\n');
else if (id === 'crash') { console.error('startup crashed'); process.exit(1); }
else if (id === 'refuse') console.log(port || process.env.BOTH_REFUSE ? 'not supported by this engine' : 'served');
else if (id === 'artifact') { if (!port) fs.writeFileSync(path.join(dir, 'report.txt'), 'done\n'); console.log('ok'); }
else if (id === 'secret') console.log(port ? 'token ' + 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8' : 'token none');
`;

function parityRepo(cases: Array<Record<string, unknown>>, parityExtra: Record<string, unknown> = {}): { repo: string; state: string } {
  const { repo, state, tools } = newRepo();
  fs.writeFileSync(path.join(tools, 'arm.mjs'), ARM_SCRIPT);
  write(repo, 'parity-cases.json', JSON.stringify({ schema_version: 1, cases }));
  writeConfig(repo, {
    arms: { reference_arm: 'reference', port_arms: ['port'] },
    parity: { arm_cmd: { argv: [BUN, path.join(tools, 'arm.mjs'), '{arm}', '{case}', '{artifact_dir}'] }, cases_file: 'parity-cases.json', ...parityExtra },
  });
  commitAll(repo, 'base');
  return { repo, state };
}

const PARITY_ARGS = ['parity', '--trust', 'worktree', '--allow-repo-commands', '--json'];

describe('gstack-port parity', () => {
  test('product bytes match regardless of runner banners; a named loss is reported when used', () => {
    const tolerances = [{ name: 'score-rounding', cases: ['rank'], path: '/rows/*/score', abs: 1e-5, reason: 'the port rounds scores in single precision', expires: '2027-06-01' }];
    const { repo, state } = parityRepo([{ id: 'list' }, { id: 'rank', format: 'json' }, { id: 'intended-error', expected_outcome: 'error' }], { tolerances });
    const ok = runPort(repo, state, [...PARITY_ARGS, '--today', '2026-12-01']);
    expect(ok.status).toBe(0);
    const res = ok.json().result!;
    expect([res.expected_cases, res.executed_cases, res.matched, res.mismatched]).toEqual([3, 3, 3, 0]);
    expect(res.named_losses_applied).toEqual(['score-rounding']);
    const text = runPort(repo, state, ['parity', '--trust', 'worktree', '--allow-repo-commands', '--today', '2026-12-01']);
    expect(text.stdout).toContain('Named Losses Applied: score-rounding');
    expect(text.stdout).toMatch(/PORT: cmd=parity status=ok expected_cases=3 executed_cases=3 arms=2 losses=1/);
    const expired = runPort(repo, state, [...PARITY_ARGS, '--today', '2027-06-02']);
    expect(expired.status).toBe(1);
    expect(expired.json().error?.code).toBe('PORT_PARITY_FAILED');
    expect(expired.json().result!.expired_tolerances).toEqual(['score-rounding (expired 2027-06-01)']);
    const soon = runPort(repo, state, [...PARITY_ARGS, '--today', '2027-05-25']);
    expect(soon.status).toBe(0);
    expect(soon.stderr).toContain('close to expiry');
  });

  test('a one-byte difference with exit 0 fails and names the byte', () => {
    const { repo, state } = parityRepo([{ id: 'list' }, { id: 'one-byte' }]);
    const r = runPort(repo, state, PARITY_ARGS);
    expect(r.status).toBe(1);
    const body = r.json();
    expect(body.error?.code).toBe('PORT_PARITY_FAILED');
    const bad = body.result!.cases.find((c: any) => c.id === 'one-byte');
    expect(bad.status).toBe('mismatch');
    expect(bad.detail).toContain('stdout differs at byte 2 (line 1)');
  });

  test('a shared crash is a harness failure, never a matching intended error', () => {
    const asError = parityRepo([{ id: 'crash', expected_outcome: 'error' }]);
    const r1 = runPort(asError.repo, asError.state, PARITY_ARGS);
    expect(r1.status).toBe(3);
    expect(r1.json().error?.code).toBe('PORT_PARITY_HARNESS_FAILED');
    expect(r1.json().error?.detail).toContain('status.json');
    const asSuccess = parityRepo([{ id: 'crash' }]);
    const r2 = runPort(asSuccess.repo, asSuccess.state, PARITY_ARGS);
    expect(r2.status).toBe(3);
    expect(r2.json().error?.detail).toContain('shared crash');
  });

  test('a refusal fails even when both arms refuse identically', () => {
    const { repo, state } = parityRepo([{ id: 'refuse' }], { refusal_pattern: 'not supported by this engine' });
    const one = runPort(repo, state, PARITY_ARGS);
    expect(one.status).toBe(1);
    expect(one.json().result!.cases[0].status).toBe('refused');
    const passthrough = parityRepo([{ id: 'refuse' }], { refusal_pattern: 'not supported by this engine' });
    write(passthrough.repo, '.gstack/port.json', fs.readFileSync(path.join(passthrough.repo, '.gstack/port.json'), 'utf8').replace('"arms"', '"commands": { "env_passthrough": ["BOTH_REFUSE"] }, "arms"'));
    const equal = runPort(passthrough.repo, passthrough.state, PARITY_ARGS, { BOTH_REFUSE: '1' });
    expect(equal.status).toBe(1);
    expect(equal.json().result!.cases[0].detail).toContain('equal refusals are not parity');
  });

  test('a missing port artifact fails and secret-shaped output is withheld from the report', () => {
    const { repo, state } = parityRepo([{ id: 'artifact', artifacts: ['report.txt'] }, { id: 'secret' }]);
    const r = runPort(repo, state, PARITY_ARGS);
    expect(r.status).toBe(1);
    const cases = r.json().result!.cases;
    expect(cases[0].detail).toContain('did not write artifact "report.txt"');
    expect(cases[1].status).toBe('mismatch');
    expect(r.stdout + r.stderr).not.toContain('ghp_A1b2');
    expect(cases[1].detail).toContain('REDACTED');
  });

  test('refuses zero cases, missing consent, and privileged CI events', () => {
    const empty = parityRepo([]);
    const zero = runPort(empty.repo, empty.state, PARITY_ARGS);
    expect(zero.status).toBe(2);
    expect(zero.json().error?.detail).toContain('zero cases');
    const { repo, state } = parityRepo([{ id: 'list' }]);
    const noConsent = runPort(repo, state, ['parity', '--trust', 'worktree', '--json']);
    expect(noConsent.status).toBe(3);
    expect(noConsent.json().error?.code).toBe('PORT_COMMANDS_DISABLED');
    const privileged = runPort(repo, state, PARITY_ARGS, { GITHUB_EVENT_NAME: 'pull_request_target' });
    expect(privileged.status).toBe(2);
    expect(privileged.json().error?.code).toBe('PORT_UNSAFE_CI_EVENT');
  });

  test('refusal_pattern fails an expected_outcome=error case as refused instead of match, and --today rejects impossible dates', () => {
    const { repo, state, tools } = newRepo();
    fs.writeFileSync(path.join(tools, 'err-arm.mjs'), String.raw`
import fs from 'node:fs';
import path from 'node:path';
const [arm, _id, dir] = process.argv.slice(2);
fs.writeFileSync(path.join(dir, 'stdout'), '');
fs.writeFileSync(path.join(dir, 'stderr'), arm === 'reference' ? 'invalid flag\n' : 'not supported by this engine\n');
fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ harness: 'ok', exit_code: 2 }));
`);
    write(repo, 'parity-cases.json', JSON.stringify({ schema_version: 1, cases: [{ id: 'bad-flag', expected_outcome: 'error' }] }));
    writeConfig(repo, {
      arms: { reference_arm: 'reference', port_arms: ['port'] },
      parity: {
        arm_cmd: { argv: [BUN, path.join(tools, 'err-arm.mjs'), '{arm}', '{case}', '{artifact_dir}'], env: { CUSTOM_ART: '{artifact_dir}' } },
        cases_file: 'parity-cases.json',
        refusal_pattern: 'not supported by this engine',
      },
    });
    commitAll(repo, 'base');
    const r = runPort(repo, state, PARITY_ARGS);
    expect(r.status).toBe(1);
    expect(r.json().result!.cases[0].status).toBe('refused');
    expect(r.json().result!.cases[0].detail).toContain('expected-error');
    const badToday = runPort(repo, state, [...PARITY_ARGS, '--today', '2026-02-30']);
    expect(badToday.status).toBe(2);
    expect(badToday.json().error?.detail).toContain('valid calendar date');
  });

  test('parity arm_cmd expands placeholders in spec.env', () => {
    const { repo, state, tools } = newRepo();
    fs.writeFileSync(path.join(tools, 'env-arm.mjs'), String.raw`
import fs from 'node:fs';
import path from 'node:path';
const dir = process.env.MY_ART;
if (!dir || dir.includes('{')) process.exit(2);
fs.writeFileSync(path.join(dir, 'out.txt'), 'ok:' + process.env.MY_CASE);
console.log('ok');
`);
    write(repo, 'parity-cases.json', JSON.stringify({ schema_version: 1, cases: [{ id: 'env-ok', artifacts: ['out.txt'] }] }));
    writeConfig(repo, {
      arms: { reference_arm: 'reference', port_arms: ['port'] },
      parity: {
        arm_cmd: { argv: [BUN, path.join(tools, 'env-arm.mjs')], env: { MY_ART: '{artifact_dir}', MY_CASE: '{case}' } },
        cases_file: 'parity-cases.json',
      },
    });
    commitAll(repo, 'base');
    const r = runPort(repo, state, PARITY_ARGS);
    expect(r.status).toBe(0);
    expect(r.json().result!.matched).toBe(1);
  });

  test('JSON parity rejects invalid UTF-8, UTF-8 BOM, and malformed JSON while accepting deep byte-identical valid JSON', () => {
    const { repo, state, tools } = newRepo();
    fs.writeFileSync(path.join(tools, 'bad-json-arm.mjs'), String.raw`
const [arm, id] = process.argv.slice(2);
const port = arm !== 'reference';
if (id === 'diff-bad-utf8') process.stdout.write(Buffer.concat([Buffer.from('{"s":"'), Buffer.from([port ? 0x81 : 0x80]), Buffer.from('"}\n')]));
else if (id === 'same-bad-utf8') process.stdout.write(Buffer.concat([Buffer.from('{"s":"'), Buffer.from([0xff]), Buffer.from('"}\n')]));
else if (id === 'same-malformed') process.stdout.write('not json\n');
else if (id === 'port-bom') process.stdout.write(port ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{}\n')]) : Buffer.from('{}\n'));
else if (id === 'same-bom') process.stdout.write(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{}\n')]));
else if (id === 'deep-valid') process.stdout.write('['.repeat(513) + '0' + ']'.repeat(513) + '\n');
else process.stdout.write('{"ok":true}\n');
`);
    write(repo, 'parity-cases.json', JSON.stringify({
      schema_version: 1,
      cases: [
        { id: 'diff-bad-utf8', format: 'json' },
        { id: 'same-bad-utf8', format: 'json' },
        { id: 'same-malformed', format: 'json' },
        { id: 'port-bom', format: 'json' },
        { id: 'same-bom', format: 'json' },
        { id: 'deep-valid', format: 'json' },
        { id: 'valid-json', format: 'json' },
      ],
    }));
    writeConfig(repo, {
      arms: { reference_arm: 'reference', port_arms: ['port'] },
      parity: { arm_cmd: { argv: [BUN, path.join(tools, 'bad-json-arm.mjs'), '{arm}', '{case}'] }, cases_file: 'parity-cases.json' },
    });
    commitAll(repo, 'base');
    const r = runPort(repo, state, PARITY_ARGS);
    expect(r.status).toBe(1);
    const byId = new Map<string, any>(r.json().result!.cases.map((c: any) => [c.id, c]));
    expect(byId.get('diff-bad-utf8').status).toBe('mismatch');
    expect(byId.get('diff-bad-utf8').detail).toContain('not valid UTF-8 JSON');
    expect(byId.get('same-bad-utf8').status).toBe('mismatch');
    expect(byId.get('same-bad-utf8').detail).toContain('not valid UTF-8 JSON');
    expect(byId.get('same-malformed').status).toBe('mismatch');
    expect(byId.get('same-malformed').detail).toContain('not valid JSON');
    expect(byId.get('port-bom').status).toBe('mismatch');
    expect(byId.get('same-bom').status).toBe('mismatch');
    expect(byId.get('deep-valid').status).toBe('match');
    expect(byId.get('valid-json').status).toBe('match');
  });
});

const GAP_SCANNER = String.raw`
import fs from 'node:fs';
import path from 'node:path';
const target = process.argv[2];
const dir = path.join(target, 'src');
for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
  let symbol = '';
  fs.readFileSync(path.join(dir, name), 'utf8').split('\n').forEach((line, i) => {
    const fn = /^export function (\w+)/.exec(line);
    if (fn) symbol = fn[1];
    const call = /\b(rawCall|otherCall)\(/.exec(line);
    if (call) console.log('src/' + name + ':' + (i + 1) + '\t' + symbol + '\t' + call[1]);
  });
}
`;

const BASELINE_HEADER = '# Reviewed raw calls.\n# Columns: path<TAB>function<TAB>callee<TAB>count<TAB>kind<TAB>reason. Kinds: safe-read, known-gap\n';

function gapsRepo(opts: { baseline?: string; gaps?: Record<string, unknown> } = {}): { repo: string; state: string } {
  const { repo, state } = newRepo();
  write(repo, 'tools/scan.mjs', GAP_SCANNER);
  write(repo, 'src/store.ts', 'export function readAll() {\n  return rawCall("select 1");\n}\n');
  if (opts.baseline !== undefined) write(repo, 'gaps.tsv', BASELINE_HEADER + opts.baseline);
  writeConfig(repo, {
    commands: { gap_cmd: { argv: [BUN, 'tools/scan.mjs', '{target}'] } },
    ...(opts.baseline !== undefined ? { gaps: { baseline_file: 'gaps.tsv', ...(opts.gaps ?? {}) } } : {}),
  });
  commitAll(repo, 'base');
  return { repo, state };
}

function branchCommit(repo: string, branch: string, from: string, edit: () => void): string {
  git(repo, ['checkout', '-q', '-B', branch, from]);
  edit();
  const sha = commitAll(repo, branch);
  git(repo, ['checkout', '-q', 'main']);
  return sha;
}

const GAPS_ARGS = ['gaps', '--trust', 'base', '--base', 'main', '--allow-repo-commands', '--json'];
const STORE_ROW = 'src/store.ts\treadAll\trawCall\t1\tsafe-read\tread-only probe guarded in src/store.ts:2 by the caller\n';

describe('gstack-port gaps', () => {
  test('a new call fails with its file:line; a line shift above an old call stays green', () => {
    const { repo, state } = gapsRepo();
    branchCommit(repo, 'shift', 'main', () => write(repo, 'src/store.ts', '// note\n// note\nexport function readAll() {\n  return rawCall("select 1");\n}\n'));
    expect(runPort(repo, state, [...GAPS_ARGS, '--head', 'shift']).status).toBe(0);
    branchCommit(repo, 'adds', 'main', () => {
      write(repo, 'src/extra.ts', 'export function readMore() {\n  return rawCall("select 2");\n}\n');
      write(repo, 'tools/scan.mjs', '// a pull request cannot silence the scanner\n');
    });
    const r = runPort(repo, state, [...GAPS_ARGS, '--head', 'adds']);
    expect(r.status).toBe(1);
    expect(r.json().error?.code).toBe('PORT_GAP_REGRESSION');
    expect(r.json().result!.regressions).toEqual([expect.objectContaining({ kind: 'new_gap', cite: 'src/extra.ts:2', symbol: 'readMore', callee: 'rawCall', before: 0, after: 1 })]);
    const text = runPort(repo, state, ['gaps', '--trust', 'base', '--base', 'main', '--allow-repo-commands', '--head', 'adds']);
    expect(text.stdout).toContain('[regression:new_gap] src/extra.ts:2 symbol=readMore');
    expect(text.stdout).toMatch(/PORT: cmd=gaps status=error code=PORT_GAP_REGRESSION exit=1/);
  });

  test('an equal-count swap inside one function is caught', () => {
    const { repo, state } = gapsRepo();
    branchCommit(repo, 'swap', 'main', () => write(repo, 'src/store.ts', 'export function readAll() {\n  return otherCall("select 1");\n}\n'));
    const r = runPort(repo, state, [...GAPS_ARGS, '--head', 'swap']);
    expect(r.status).toBe(1);
    expect(r.json().result!.regressions[0]).toEqual(expect.objectContaining({ callee: 'otherCall', symbol: 'readAll' }));
  });

  test('baseline: uncovered calls, unaccepted new rows and stale rows each fail; reviewed safe rows are accepted', () => {
    const { repo, state } = gapsRepo({ baseline: STORE_ROW });
    expect(runPort(repo, state, [...GAPS_ARGS, '--head', 'main']).status).toBe(0);
    const addCall = () => write(repo, 'src/extra.ts', 'export function readMore() {\n  return rawCall("select 2");\n}\n');
    branchCommit(repo, 'uncovered', 'main', addCall);
    const uncovered = runPort(repo, state, [...GAPS_ARGS, '--head', 'uncovered']);
    expect(uncovered.json().error?.code).toBe('PORT_GAP_REGRESSION');
    expect(uncovered.json().result!.regressions[0].kind).toBe('uncovered');
    branchCommit(repo, 'known-gap', 'main', () => {
      addCall();
      write(repo, 'gaps.tsv', BASELINE_HEADER + STORE_ROW + 'src/extra.ts\treadMore\trawCall\t1\tknown-gap\tthe port refuses this path for now, tracked\n');
    });
    const weakened = runPort(repo, state, [...GAPS_ARGS, '--head', 'known-gap']);
    expect(weakened.status).toBe(1);
    expect(weakened.json().error?.code).toBe('PORT_GAP_BASELINE_WEAKENED');
    expect(weakened.json().result!.weakened[0].detail).toContain('new known-gap row');
    branchCommit(repo, 'safe-row', 'main', () => {
      addCall();
      write(repo, 'gaps.tsv', BASELINE_HEADER + STORE_ROW + 'src/extra.ts\treadMore\trawCall\t1\tsafe-read\tguarded by the engine-kind test in src/extra.ts:1 before the call\n');
    });
    const accepted = runPort(repo, state, [...GAPS_ARGS, '--head', 'safe-row']);
    expect(accepted.status).toBe(0);
    expect(accepted.json().result!.accepted).toEqual([expect.objectContaining({ path: 'src/extra.ts', accepted_by: 'codeowners' })]);
    branchCommit(repo, 'bad-cite', 'main', () => {
      addCall();
      write(repo, 'gaps.tsv', BASELINE_HEADER + STORE_ROW + 'src/extra.ts\treadMore\trawCall\t1\tsafe-read\tguarded by the engine-kind test in src/extra.ts:99 before the call\n');
    });
    expect(runPort(repo, state, [...GAPS_ARGS, '--head', 'bad-cite']).json().result!.weakened[0].detail).toContain('does not exist');
    branchCommit(repo, 'stale', 'main', () => write(repo, 'src/store.ts', 'export function readAll() {\n  return 1;\n}\n'));
    const stale = runPort(repo, state, [...GAPS_ARGS, '--head', 'stale']);
    expect(stale.status).toBe(1);
    expect(stale.json().error?.code).toBe('PORT_GAP_BASELINE_STALE');
  });

  test('label policy needs the label, and a first baseline is accepted as adoption', () => {
    const { repo, state } = gapsRepo({ baseline: STORE_ROW, gaps: { accept_known_gap_rows: 'label', accept_label: 'port-gap-ok' } });
    branchCommit(repo, 'labelled', 'main', () => {
      write(repo, 'src/extra.ts', 'export function readMore() {\n  return rawCall("select 2");\n}\n');
      write(repo, 'gaps.tsv', BASELINE_HEADER + STORE_ROW + 'src/extra.ts\treadMore\trawCall\t1\tknown-gap\ttracked gap\n');
    });
    expect(runPort(repo, state, [...GAPS_ARGS, '--head', 'labelled']).status).toBe(1);
    const ok = runPort(repo, state, [...GAPS_ARGS, '--head', 'labelled', '--label', 'port-gap-ok']);
    expect(ok.status).toBe(0);
    expect(ok.json().result!.accepted[0].accepted_by).toBe('label:port-gap-ok');
    const fresh = gapsRepo();
    write(fresh.repo, '.gstack/port.json', fs.readFileSync(path.join(fresh.repo, '.gstack/port.json'), 'utf8').replace('"commands"', '"gaps": { "baseline_file": "gaps.tsv" }, "commands"'));
    commitAll(fresh.repo, 'configure baseline');
    branchCommit(fresh.repo, 'adopt', 'main', () => write(fresh.repo, 'gaps.tsv', BASELINE_HEADER + 'src/store.ts\treadAll\trawCall\t1\tknown-gap\tx\n'));
    const adopt = runPort(fresh.repo, fresh.state, [...GAPS_ARGS, '--head', 'adopt']);
    expect(adopt.status).toBe(0);
    expect(adopt.json().result!.baseline_state).toBe('adopted');
    expect(adopt.json().result!.accepted[0].accepted_by).toBe('baseline-adoption');
  });

  test('two pull requests that each pass are caught together on the push that lands both', () => {
    const { repo, state } = gapsRepo({ baseline: 'src/store.ts\treadAll\trawCall\t2\tsafe-read\tread-only probes guarded in src/store.ts:1 by the caller\n' });
    const body = (n: number) => 'export function readAll() {\n' + '  rawCall("probe");\n'.repeat(n) + '  return rawCall("select 1");\n}\n';
    branchCommit(repo, 'stale-fix', 'main', () => write(repo, 'src/store.ts', body(1)));
    git(repo, ['merge', '-q', '--ff-only', 'stale-fix']);
    const before = git(repo, ['rev-parse', 'main']);
    branchCommit(repo, 'pr-a', 'main', () => write(repo, 'src/store.ts', body(1).replace('export', '// a\nexport')));
    expect(runPort(repo, state, [...GAPS_ARGS, '--head', 'pr-a']).status).toBe(0);
    const landed = branchCommit(repo, 'landed', 'main', () => write(repo, 'src/store.ts', body(2)));
    const push = runPort(repo, state, ['gaps', '--trust', 'base', '--base', before, '--override-base', '--head', landed, '--allow-repo-commands', '--json']);
    expect(push.status).toBe(1);
    expect(push.json().result!.regressions[0]).toEqual(expect.objectContaining({ kind: 'count_raised', before: 2, after: 3 }));
  });

  test('--from-file is labelled and refused in CI; --init-baseline writes once and never in CI', () => {
    const { repo, state } = gapsRepo();
    write(repo, 'rows.tsv', 'src/store.ts:2\treadAll\trawCall\n');
    const local = runPort(repo, state, ['gaps', '--trust', 'worktree', '--from-file', 'rows.tsv', '--json']);
    expect(local.status).toBe(0);
    expect(local.json().result!.source).toBe('file:rows.tsv');
    expect(local.stderr).toContain('does not satisfy a CI gate');
    const ci = runPort(repo, state, ['gaps', '--ci', '--base', 'main', '--from-file', 'rows.tsv', '--json']);
    expect(ci.status).toBe(2);
    const cfg = path.join(repo, '.gstack/port.json');
    fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace('"commands"', '"gaps": { "baseline_file": "gaps.tsv" }, "commands"'));
    const init = runPort(repo, state, ['gaps', '--trust', 'worktree', '--from-file', 'rows.tsv', '--init-baseline', '--json']);
    expect(init.status).toBe(0);
    expect(parseBaselineRows(fs.readFileSync(path.join(repo, 'gaps.tsv'), 'utf8'))).toEqual([expect.objectContaining({ path: 'src/store.ts', symbol: 'readAll', callee: 'rawCall', count: 1, status: 'known-gap' })]);
    expect(runPort(repo, state, ['gaps', '--trust', 'worktree', '--from-file', 'rows.tsv', '--init-baseline', '--json']).status).toBe(2);
  });

  test('row parsing: a status change is a new row, and comment headers name baseline columns', () => {
    const before = parseGapRows('{"path":"src/a.ts","symbol":"f","callee":"rawCall","status":"safe"}');
    const after = parseGapRows('{"path":"src/a.ts","symbol":"f","callee":"rawCall","status":"refused"}');
    expect(diffGapRows(before, after).added).toHaveLength(1);
    const rows = parseBaselineRows(BASELINE_HEADER + STORE_ROW + 'src/b.ts\tg\trawCall\t3\tknown-gap\twhy\n');
    expect(rows.map((r) => [r.path, r.symbol, r.callee, r.count, r.status])).toEqual([['src/store.ts', 'readAll', 'rawCall', 1, 'safe'], ['src/b.ts', 'g', 'rawCall', 3, 'known-gap']]);
    expect(() => parseBaselineRows('src/a.ts\tf\trawCall\n')).toThrow(/Columns/);
  });

  test('gaps refuses a cwd-only scanner rather than passing a head-only gap, and supports env-bound {target} in gaps and sync', () => {
    const { repo, state } = newRepo();
    write(repo, 'tools/cwd-scan.mjs', [
      "import fs from 'node:fs';",
      "console.log('path\tsymbol\tmember\tcallee\tcount\tstatus');",
      "if (fs.existsSync('src/head-only.ts')) console.log('src/head-only.ts\tfn\t\trawCall\t1\trefused');",
    ].join('\n') + '\n');
    write(repo, 'src/ok.ts', 'export const ok = 1;\n');
    writeConfig(repo, { commands: { gap_cmd: { argv: [BUN, 'tools/cwd-scan.mjs'] } } });
    commitAll(repo, 'base');
    branchCommit(repo, 'adds-gap', 'main', () => write(repo, 'src/head-only.ts', 'export const g = 1;\n'));
    const refused = runPort(repo, state, [...GAPS_ARGS, '--head', 'adds-gap']);
    expect(refused.status).toBe(2);
    expect(refused.json().error?.code).toBe('PORT_CONFIG_INVALID');
    expect(refused.json().error?.detail).toContain('{target}');

    // Env-bound {target} works in both gaps and sync
    const envRepo = newRepo();
    write(envRepo.repo, 'tools/env-scan.mjs', [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      'const root = process.env.SCAN_ROOT;',
      "console.log('path\tsymbol\tmember\tcallee\tcount\tstatus');",
      "if (root && fs.existsSync(path.join(root, 'src/head-only.ts'))) console.log('src/head-only.ts\tfn\t\trawCall\t1\trefused');",
    ].join('\n') + '\n');
    write(envRepo.repo, 'tools/ok-parity.mjs', "console.log(JSON.stringify({ files_executed: ['test/p.test.ts'], executed_cases: 1, passed_cases: 1, skipped_cases: 0, failed_cases: 0 }));\n");
    write(envRepo.repo, 'test/p.test.ts', 'export const p = 1;\n');
    writeConfig(envRepo.repo, {
      arms: { reference_arm: 'ts', port_arms: ['rust'] },
      ci_parity: { globs: ['test/**/*.test.ts'] },
      commands: {
        parity_test_cmd: { argv: [BUN, 'tools/ok-parity.mjs'] },
        gap_cmd: { argv: [BUN, 'tools/env-scan.mjs'], env: { SCAN_ROOT: '{target}' } },
      },
    });
    commitAll(envRepo.repo, 'base');
    git(envRepo.repo, ['checkout', '-q', '-b', 'trunk']);
    write(envRepo.repo, 'src/t.ts', 'export const t = 1;\n');
    commitAll(envRepo.repo, 'trunk');
    git(envRepo.repo, ['checkout', '-q', 'main']);
    branchCommit(envRepo.repo, 'head-gap', 'main', () => write(envRepo.repo, 'src/head-only.ts', 'export const g = 1;\n'));
    const caught = runPort(envRepo.repo, envRepo.state, [...GAPS_ARGS, '--head', 'head-gap']);
    expect(caught.status).toBe(1);
    expect(caught.json().error?.code).toBe('PORT_GAP_REGRESSION');
    write(envRepo.repo, 'src/head-only.ts', 'export const g = 1;\n');
    commitAll(envRepo.repo, 'main adds gap');
    const synced = runPort(envRepo.repo, envRepo.state, ['sync', '--base', 'main', '--trunk', 'trunk', '--allow-repo-commands', '--json']);
    expect(synced.status).toBe(0);
    expect(synced.json().result!.new_gaps).toBe(1);
  });

  test('mixed-status duplicate baseline identities fail in either order, and duplicate safe rows cannot reuse an earlier reason', () => {
    const safeRow = 'src/store.ts\treadAll\trawCall\t1\tsafe-read\tread-only probe guarded in src/store.ts:2 by the caller\n';
    const gapRow = 'src/store.ts\treadAll\trawCall\t1\tknown-gap\ttracked gap waiting for implementation\n';
    expect(() => parseBaselineRows(BASELINE_HEADER + safeRow + gapRow)).toThrow(/conflicting duplicate identity/);
    expect(() => parseBaselineRows(BASELINE_HEADER + gapRow + safeRow)).toThrow(/conflicting duplicate identity/);

    const { repo, state } = gapsRepo({ baseline: STORE_ROW });
    const twoCalls = 'export function readAll() {\n  rawCall("a");\n  return rawCall("b");\n}\n';
    branchCommit(repo, 'mixed-safe-first', 'main', () => {
      write(repo, 'src/store.ts', twoCalls);
      write(repo, 'gaps.tsv', BASELINE_HEADER + STORE_ROW + gapRow);
    });
    expect(runPort(repo, state, [...GAPS_ARGS, '--head', 'mixed-safe-first']).status).toBe(2);
    branchCommit(repo, 'mixed-gap-first', 'main', () => {
      write(repo, 'src/store.ts', twoCalls);
      write(repo, 'gaps.tsv', BASELINE_HEADER + gapRow + STORE_ROW);
    });
    expect(runPort(repo, state, [...GAPS_ARGS, '--head', 'mixed-gap-first']).status).toBe(2);
    branchCommit(repo, 'dup-short-reason', 'main', () => {
      write(repo, 'src/store.ts', twoCalls);
      write(repo, 'gaps.tsv', BASELINE_HEADER + STORE_ROW + 'src/store.ts\treadAll\trawCall\t1\tsafe-read\tshort\n');
    });
    const dupShort = runPort(repo, state, [...GAPS_ARGS, '--head', 'dup-short-reason']);
    expect(dupShort.status).toBe(1);
    expect(dupShort.json().error?.code).toBe('PORT_GAP_BASELINE_WEAKENED');
  });

  test('reclassifying a known-gap baseline row to safe or refused enforces the acceptance policy', () => {
    const initRow = 'src/store.ts\treadAll\trawCall\t1\tknown-gap\tunreviewed initial row\n';
    const { repo, state } = gapsRepo({ baseline: initRow });
    branchCommit(repo, 'to-safe-short', 'main', () => {
      write(repo, 'gaps.tsv', BASELINE_HEADER + 'src/store.ts\treadAll\trawCall\t1\tsafe-read\ttoo short\n');
    });
    const shortRes = runPort(repo, state, [...GAPS_ARGS, '--head', 'to-safe-short']);
    expect(shortRes.status).toBe(1);
    expect(shortRes.json().error?.code).toBe('PORT_GAP_BASELINE_WEAKENED');
    expect(shortRes.json().result!.weakened[0].detail).toContain('known-gap to safe');

    branchCommit(repo, 'to-safe-valid', 'main', () => {
      write(repo, 'gaps.tsv', BASELINE_HEADER + STORE_ROW);
    });
    const validRes = runPort(repo, state, [...GAPS_ARGS, '--head', 'to-safe-valid']);
    expect(validRes.status).toBe(0);
    expect(validRes.json().result!.accepted[0]).toEqual(expect.objectContaining({ status: 'safe', accepted_by: 'codeowners' }));

    branchCommit(repo, 'to-refused', 'main', () => {
      write(repo, 'gaps.tsv', BASELINE_HEADER + 'src/store.ts\treadAll\trawCall\t1\trefused\tstill refused by port\n');
    });
    const refusedRes = runPort(repo, state, [...GAPS_ARGS, '--head', 'to-refused']);
    expect(refusedRes.status).toBe(1);
    expect(refusedRes.json().error?.code).toBe('PORT_GAP_BASELINE_WEAKENED');

    const neverSafe = gapsRepo({ baseline: initRow, gaps: { accept_new_rows: 'never' } });
    branchCommit(neverSafe.repo, 'to-safe', 'main', () => {
      write(neverSafe.repo, 'gaps.tsv', BASELINE_HEADER + STORE_ROW);
    });
    expect(runPort(neverSafe.repo, neverSafe.state, [...GAPS_ARGS, '--head', 'to-safe']).status).toBe(1);
  });

  test('a scoped --approved-label passes a label-approved row on queue and push without approving unrelated rows or extra count', () => {
    const { repo, state } = gapsRepo({ baseline: STORE_ROW, gaps: { accept_known_gap_rows: 'label', accept_label: 'port-gap-ok' } });
    const baseSha = git(repo, ['rev-parse', 'main']);
    const rowA = 'src/a.ts\treadA\trawCall\t1\tknown-gap\tapproved gap A\n';
    const rowB = 'src/b.ts\treadB\trawCall\t1\tknown-gap\tunapproved gap B\n';
    const prA = branchCommit(repo, 'pr-a', 'main', () => {
      write(repo, 'src/a.ts', 'export function readA() {\n  return rawCall("a");\n}\n');
      write(repo, 'gaps.tsv', BASELINE_HEADER + STORE_ROW + rowA);
    });
    // Single approved PR in queue/push passes with scoped --approved-label (no global --label)
    const okOne = runPort(repo, state, [
      'gaps', '--trust', 'base', '--base', baseSha, '--override-base', '--head', prA,
      '--approved-label', 'port-gap-ok=' + baseSha + '..' + prA,
      '--allow-repo-commands', '--json',
    ]);
    expect(okOne.status).toBe(0);
    expect(okOne.json().result!.accepted).toEqual([expect.objectContaining({ path: 'src/a.ts', accepted_by: 'label:port-gap-ok' })]);

    // Queue/push combining approved pr-a + unapproved pr-b must fail on rowB
    const both = branchCommit(repo, 'queue-both', 'pr-a', () => {
      write(repo, 'src/b.ts', 'export function readB() {\n  return rawCall("b");\n}\n');
      write(repo, 'gaps.tsv', BASELINE_HEADER + STORE_ROW + rowA + rowB);
    });
    const failUnrelated = runPort(repo, state, [
      'gaps', '--trust', 'base', '--base', baseSha, '--override-base', '--head', both,
      '--approved-label', 'port-gap-ok=' + baseSha + '..' + prA,
      '--allow-repo-commands', '--json',
    ]);
    expect(failUnrelated.status).toBe(1);
    expect(failUnrelated.json().error?.code).toBe('PORT_GAP_BASELINE_WEAKENED');
    expect(failUnrelated.json().result!.accepted.map((a: any) => a.path)).toEqual(['src/a.ts']);
    expect(failUnrelated.json().result!.weakened.map((w: any) => w.path)).toEqual(['src/b.ts']);

    // Approved +1 on src/a.ts must not approve an extra unapproved +1 on the same identity
    const bumped = branchCommit(repo, 'queue-bumped', 'pr-a', () => {
      write(repo, 'src/a.ts', 'export function readA() {\n  rawCall("a1");\n  return rawCall("a2");\n}\n');
      write(repo, 'gaps.tsv', BASELINE_HEADER + STORE_ROW + 'src/a.ts\treadA\trawCall\t2\tknown-gap\tapproved gap A plus unapproved\n');
    });
    const failBump = runPort(repo, state, [
      'gaps', '--trust', 'base', '--base', baseSha, '--override-base', '--head', bumped,
      '--approved-label', 'port-gap-ok=' + baseSha + '..' + prA,
      '--allow-repo-commands', '--json',
    ]);
    expect(failBump.status).toBe(1);
    expect(failBump.json().error?.code).toBe('PORT_GAP_BASELINE_WEAKENED');
  });

  test('--label does not split on commas: comma-spoofed label fails and comma-containing accept_label works', () => {
    const { repo, state } = gapsRepo({ baseline: STORE_ROW, gaps: { accept_known_gap_rows: 'label', accept_label: 'port-gap-ok' } });
    branchCommit(repo, 'labelled', 'main', () => {
      write(repo, 'src/extra.ts', 'export function readMore() {\n  return rawCall("select 2");\n}\n');
      write(repo, 'gaps.tsv', BASELINE_HEADER + STORE_ROW + 'src/extra.ts\treadMore\trawCall\t1\tknown-gap\ttracked gap\n');
    });
    expect(runPort(repo, state, [...GAPS_ARGS, '--head', 'labelled', '--label', 'triage,port-gap-ok']).status).toBe(1);
    expect(runPort(repo, state, [...GAPS_ARGS, '--head', 'labelled', '--label', 'triage', '--label', 'port-gap-ok']).status).toBe(0);

    const commaRepo = gapsRepo({ baseline: STORE_ROW, gaps: { accept_known_gap_rows: 'label', accept_label: 'port,gap-ok' } });
    branchCommit(commaRepo.repo, 'labelled-comma', 'main', () => {
      write(commaRepo.repo, 'src/extra.ts', 'export function readMore() {\n  return rawCall("select 2");\n}\n');
      write(commaRepo.repo, 'gaps.tsv', BASELINE_HEADER + STORE_ROW + 'src/extra.ts\treadMore\trawCall\t1\tknown-gap\ttracked gap\n');
    });
    expect(runPort(commaRepo.repo, commaRepo.state, [...GAPS_ARGS, '--head', 'labelled-comma', '--label', 'port,gap-ok']).status).toBe(0);
  });

  test('citeResolves checks every file:line citation and exact line counts without trailing-newline off-by-one', () => {
    const { repo, state } = gapsRepo({ baseline: STORE_ROW });
    const addFiles = () => {
      write(repo, 'src/extra.ts', 'export function readMore() {\n  return rawCall("select 2");\n}\n');
      write(repo, 'src/empty.ts', '');
    };
    // src/extra.ts has 3 lines ending in \n -> line 3 is valid, line 4 is out of bounds
    branchCommit(repo, 'cite-exact', 'main', () => {
      addFiles();
      write(repo, 'gaps.tsv', BASELINE_HEADER + STORE_ROW + 'src/extra.ts\treadMore\trawCall\t1\tsafe-read\tguarded in src/extra.ts:1 and closed at src/extra.ts:3 cleanly\n');
    });
    expect(runPort(repo, state, [...GAPS_ARGS, '--head', 'cite-exact']).status).toBe(0);

    branchCommit(repo, 'cite-trailing-oob', 'main', () => {
      addFiles();
      write(repo, 'gaps.tsv', BASELINE_HEADER + STORE_ROW + 'src/extra.ts\treadMore\trawCall\t1\tsafe-read\tguarded in src/extra.ts:4 past the trailing newline boundary\n');
    });
    expect(runPort(repo, state, [...GAPS_ARGS, '--head', 'cite-trailing-oob']).json().error?.code).toBe('PORT_GAP_BASELINE_WEAKENED');

    branchCommit(repo, 'cite-empty-file', 'main', () => {
      addFiles();
      write(repo, 'gaps.tsv', BASELINE_HEADER + STORE_ROW + 'src/extra.ts\treadMore\trawCall\t1\tsafe-read\tguarded by the empty file check at src/empty.ts:1 before call\n');
    });
    expect(runPort(repo, state, [...GAPS_ARGS, '--head', 'cite-empty-file']).json().error?.code).toBe('PORT_GAP_BASELINE_WEAKENED');

    branchCommit(repo, 'cite-second-bad', 'main', () => {
      addFiles();
      write(repo, 'gaps.tsv', BASELINE_HEADER + STORE_ROW + 'src/extra.ts\treadMore\trawCall\t1\tsafe-read\tguarded in src/extra.ts:1 and also references src/missing.ts:1\n');
    });
    expect(runPort(repo, state, [...GAPS_ARGS, '--head', 'cite-second-bad']).json().error?.code).toBe('PORT_GAP_BASELINE_WEAKENED');

    // Quoted path with spaces resolves as one complete path; extensionless explicit cite is validated
    branchCommit(repo, 'cite-spaced-ok', 'main', () => {
      addFiles();
      write(repo, 'docs/my file.md', '# guide\nline two\n');
      write(repo, 'gaps.tsv', BASELINE_HEADER + STORE_ROW + 'src/extra.ts\treadMore\trawCall\t1\tsafe-read\tguarded in src/extra.ts:1 and documented in `docs/my file.md:1`\n');
    });
    expect(runPort(repo, state, [...GAPS_ARGS, '--head', 'cite-spaced-ok']).status).toBe(0);

    branchCommit(repo, 'cite-extensionless-bad', 'main', () => {
      addFiles();
      write(repo, 'Makefile', 'all:\n\techo ok\n');
      const hdr = 'path\tsymbol\tcallee\tcount\tstatus\tcite\treason\n';
      const baseRow = 'src/store.ts\treadAll\trawCall\t1\tsafe-read\t\tread-only probe guarded in src/store.ts:1 by the caller\n';
      write(repo, 'gaps.tsv', hdr + baseRow + 'src/extra.ts\treadMore\trawCall\t1\tsafe-read\tMakefile:999\tguarded by the engine-kind test in the caller before call\n');
    });
    expect(runPort(repo, state, [...GAPS_ARGS, '--head', 'cite-extensionless-bad']).json().error?.code).toBe('PORT_GAP_BASELINE_WEAKENED');
  });

  test('unreviewed --init-baseline placeholder and reused known-gap reasons cannot pass codeowners on reclassification to safe', () => {
    const placeholder = 'unreviewed: mark safe with a cited reason, or replace the call';
    const initRow = 'src/store.ts\treadAll\trawCall\t1\tknown-gap\t' + placeholder + '\n';
    const { repo, state } = gapsRepo({ baseline: initRow });
    branchCommit(repo, 'flip-placeholder', 'main', () => {
      write(repo, 'src/store.ts', 'export function readAll() {\n  rawCall("a");\n  return rawCall("b");\n}\n');
      write(repo, 'gaps.tsv', BASELINE_HEADER + 'src/store.ts\treadAll\trawCall\t2\tsafe\t' + placeholder + '\n');
    });
    const flipped = runPort(repo, state, [...GAPS_ARGS, '--head', 'flip-placeholder']);
    expect(flipped.status).toBe(1);
    expect(flipped.json().error?.code).toBe('PORT_GAP_BASELINE_WEAKENED');
    expect(flipped.json().result!.weakened[0].detail).toContain('placeholder unreviewed');

    const priorLongReason = 'legacy bridge call not yet ported to the target engine';
    const longGapRepo = gapsRepo({ baseline: 'src/store.ts\treadAll\trawCall\t1\tknown-gap\t' + priorLongReason + '\n' });
    branchCommit(longGapRepo.repo, 'flip-reused', 'main', () => {
      write(longGapRepo.repo, 'gaps.tsv', BASELINE_HEADER + 'src/store.ts\treadAll\trawCall\t1\tsafe\t' + priorLongReason + '\n');
    });
    const reused = runPort(longGapRepo.repo, longGapRepo.state, [...GAPS_ARGS, '--head', 'flip-reused']);
    expect(reused.status).toBe(1);
    expect(reused.json().error?.code).toBe('PORT_GAP_BASELINE_WEAKENED');
    expect(reused.json().result!.weakened[0].detail).toContain('requires a new reason');

    branchCommit(repo, 'new-placeholder', 'main', () => {
      write(repo, 'src/extra.ts', 'export function readMore() {\n  return rawCall("select 2");\n}\n');
      write(repo, 'gaps.tsv', BASELINE_HEADER + initRow + 'src/extra.ts\treadMore\trawCall\t1\tsafe\t' + placeholder + '\n');
    });
    expect(runPort(repo, state, [...GAPS_ARGS, '--head', 'new-placeholder']).json().error?.code).toBe('PORT_GAP_BASELINE_WEAKENED');
  });
});

const CHECKER = String.raw`
import fs from 'node:fs';
import path from 'node:path';
let bad = 0;
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(d + '/' + e.name) : [d + '/' + e.name])) : []);
const files = [...walk('src'), ...walk('test')];
const fail = (f, i, msg) => { console.log(f + '(' + (i + 1) + ',1): error: ' + msg); bad += 1; };
for (const f of files) {
  fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
    const need = /^need '?([^'\s]+)'? (\w+)$/.exec(line);
    const imp = /^import \{ ([\w, ]+) \} from '(\.[^']+)';$/.exec(line);
    const impl = /^implements '([^']+)'$/.exec(line);
    const uses = /^uses '([^']+)' (\w+)$/.exec(line);
    if (impl || uses) {
      const iface = path.posix.join(path.posix.dirname(f), (impl ?? uses)[1]);
      const decl = fs.existsSync(iface) ? fs.readFileSync(iface, 'utf8').split('\n') : [];
      const has = (kind, name) => decl.includes(kind + ' ' + name);
      if (uses && !has('member', uses[2])) fail(f, i, "no member '" + uses[2] + "' in '" + uses[1] + "'");
      if (impl) {
        const own = fs.readFileSync(f, 'utf8').split('\n');
        for (const d of decl) {
          const m = /^member (\w+)$/.exec(d);
          if (m && !own.some((l) => l.startsWith('def ' + m[1] + ' '))) fail(f, i, "missing member '" + m[1] + "' of '" + impl[1] + "'");
        }
        own.forEach((l, j) => {
          const d = /^def \w+ (\w+)$/.exec(l);
          if (d && !has('type', d[1])) fail(f, j, "unknown type '" + d[1] + "' of '" + impl[1] + "'");
        });
      }
      return;
    }
    if (!need && !imp) return;
    const target = path.posix.join(path.posix.dirname(f), need ? need[1] : imp[2] + '.ts');
    if (!fs.existsSync(target)) return fail(f, i, "cannot find module '" + (need ? need[1] : imp[2]) + "'");
    const text = fs.readFileSync(target, 'utf8');
    for (const name of need ? [need[2]] : imp[1].split(', ')) {
      if (!new RegExp('^(def|export const) ' + name + '\\b', 'm').test(text)) fail(f, i, 'no definition of ' + name + ' in that module');
    }
  });
}
if (process.env.CHECK_MODE === 'silent-crash' ) process.exit(134);
process.exit(bad ? 2 : 0);
`;

const defs = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => 'def ' + prefix + '_' + (i + 1)).join('\n') + '\n';

function verifyRepo(opts: { cap?: number; commands?: Record<string, unknown>; hints?: Record<string, unknown>; baseExtra?: (repo: string) => void; trunkExtra?: (repo: string) => void } = {}): { repo: string; state: string; tools: string } {
  const { repo, state, tools } = newRepo();
  fs.writeFileSync(path.join(tools, 'check.mjs'), CHECKER);
  write(repo, 'src/a.mod', 'def oldName\n' + defs('a', 3));
  write(repo, 'src/b.mod', 'need ./a.mod oldName\n' + defs('b', 3));
  writeConfig(repo, {
    limits: { cap_source_lines: opts.cap ?? 12 },
    member_map: [
      { id: 'c', paths: ['src/c.mod'] },
      { id: 'a', paths: ['src/a.mod'], depends_on: ['c'] },
      { id: 'b', paths: ['src/b.mod'], depends_on: ['a'] },
      { id: 'd', paths: ['src/d.mod'], depends_on: ['b'] },
    ],
    commands: { verify_cmd: { argv: [BUN, path.join(tools, 'check.mjs')] }, ...(opts.commands ?? {}) },
    ...(opts.hints ? { plan_hints: opts.hints } : {}),
  });
  opts.baseExtra?.(repo);
  commitAll(repo, 'base');
  git(repo, ['checkout', '-q', '-b', 'trunk']);
  write(repo, 'src/a.mod', 'def newName\n' + defs('a', 6));
  write(repo, 'src/b.mod', 'need ./a.mod newName\n' + defs('b', 6));
  write(repo, 'src/c.mod', 'need ./d.mod late\n' + defs('c', 5));
  write(repo, 'src/d.mod', 'def late\n' + defs('d', 5));
  write(repo, 'test/c.test.mod', 'need ../src/c.mod c_1\n');
  opts.trunkExtra?.(repo);
  commitAll(repo, 'trunk');
  git(repo, ['checkout', '-q', 'main']);
  return { repo, state, tools };
}

const VERIFY_ARGS = ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--json'];

describe('gstack-port plan --verify', () => {
  test('a static plan is a draft; --verify repairs the order under the same cap and marks slices verified', () => {
    const { repo, state } = verifyRepo();
    const draft = runPort(repo, state, ['plan', '--trust', 'worktree', '--json']).json().result!;
    expect(draft.plan_status).toBe('draft');
    expect(draft.slices.every((s: any) => s.verification === 'unverified' && s.ready_to_cut === false)).toBe(true);
    expect(draft.slices[0].files).toEqual(['src/a.mod', 'src/c.mod']);
    const out = path.join(repo, '..', path.basename(repo) + '-plan.json');
    tempDirs.push(out);
    const r = runPort(repo, state, [...VERIFY_ARGS, '--write', out]);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    expect(plan.plan_status).toBe('verified');
    expect(plan.cap_source_lines).toBe(12);
    expect(plan.verify.first_unverified_slice).toBeNull();
    expect(plan.slices.every((s: any) => s.verification === 'verified' && s.ready_to_cut === true && s.source_lines <= 12 && /^[0-9a-f]{40,64}$/.test(s.verified_tree))).toBe(true);
    expect(plan.slices.map((s: any) => s.files)).toEqual([['src/a.mod', 'src/b.mod'], ['src/c.mod', 'src/d.mod'], ['test/c.test.mod']]);
    expect(plan.verify.repairs.map((x: any) => x.action).sort()).toEqual(['defer', 'pull']);
    expect(git(repo, ['worktree', 'list']).split('\n')).toHaveLength(1);
    expect(git(repo, ['status', '--porcelain', '--untracked-files=no'])).toBe('');
    const resumed = runPort(repo, state, [...VERIFY_ARGS, '--verify-resume', out]);
    expect(resumed.status).toBe(0);
    expect(resumed.stderr).toContain('resumed 3 already verified slice(s)');
    expect(resumed.json().result!.verify.runs).toBe(0);
    const otherCap = runPort(repo, state, [...VERIFY_ARGS, '--cap', '11', '--verify-resume', out]);
    expect(otherCap.status).toBe(2);
    const text = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands']);
    expect(text.stdout).toContain('VERIFIED: every slice passed');
    expect(text.stdout).toMatch(/PORT: cmd=plan status=ok .*plan=verified verified=3\/3/);
  });

  test('an item that passes in no order is reported, never forced in and never by raising the cap', () => {
    const { repo, state } = verifyRepo({ trunkExtra: (r) => write(r, 'src/e.mod', 'need ./a.mod neverDefined\n' + defs('e', 2)) });
    const r = runPort(repo, state, VERIFY_ARGS);
    expect(r.status).toBe(1);
    const body = r.json() as any;
    expect(body.error?.code).toBe('PORT_SLICE_VERIFY_FAILED');
    expect(body.result!.cap_source_lines).toBe(12);
    expect(body.result!.verify.unrepaired.items).toEqual(['src/e.mod']);
    expect(body.result!.plan_status).toBe('partial');
    const last = body.result!.slices[body.result!.slices.length - 1];
    expect([body.status, body.first_unverified_slice, body.verified_slices, body.total_slices]).toEqual(['verify_incomplete', last.id, body.result!.slices.length - 1, body.result!.slices.length]);
    expect(last.ready_to_cut).toBe(false);
    expect([last.files, last.verification]).toEqual([['src/e.mod'], 'unverified']);
    expect(body.result!.slices.filter((s: any) => s.verification === 'verified').length).toBe(body.result!.slices.length - 1);
  });

  test('a stopped --verify is never ok: it names the first unverified slice and shows no unverified slice as ready to cut', () => {
    for (const [maxRuns, verified] of [['0', 0], ['4', 1], ['5', 2]] as const) {
      const { repo, state } = verifyRepo();
      const out = path.join(repo, '..', path.basename(repo) + '-partial.json');
      tempDirs.push(out);
      const stop = ['--max-verify-runs', maxRuns];
      const r = runPort(repo, state, [...VERIFY_ARGS, ...stop, '--write', out]);
      const body = r.json() as any;
      const first = 'slice-0' + (verified + 1);
      expect([r.status, body.ok, body.error?.code]).toEqual([1, false, 'PORT_SLICE_VERIFY_FAILED']);
      expect([body.status, body.first_unverified_slice, body.verified_slices, body.total_slices]).toEqual(['verify_incomplete', first, verified, 3]);
      expect(body.error.detail).toContain('verified up to slice ' + verified + ' of 3, first unverified slice ' + first);
      for (const plan of [body.result, JSON.parse(fs.readFileSync(out, 'utf8'))]) {
        expect([plan.plan_status, plan.verify.first_unverified_slice, plan.verify.verified_slices, plan.verify.total_slices]).toEqual(['partial', first, verified, 3]);
        plan.slices.forEach((s: any, i: number) => {
          expect([s.id, s.verification, s.ready_to_cut, typeof s.verified_tree]).toEqual(
            i < verified ? [s.id, 'verified', true, 'string'] : [s.id, 'unverified', false, 'undefined'],
          );
        });
      }
      const text = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', ...stop]);
      expect(text.status).toBe(1);
      expect(text.stdout).toContain('PARTIAL: verified up to slice ' + verified + ' of 3. First unverified slice: ' + first + '.');
      expect(text.stdout).not.toContain('VERIFIED: every slice passed');
      expect(text.stdout).toMatch(new RegExp('PORT: cmd=plan status=verify_incomplete code=PORT_SLICE_VERIFY_FAILED exit=1 verified=' + verified + '/3 first_unverified=' + first + ' '));
      expect(text.stdout).not.toContain('status=ok');
      const recipes = text.stdout.slice(text.stdout.indexOf('Slice Cut Recipes'));
      expect(recipes).toContain('verified slices only, ' + verified + ' of 3');
      const held = ['slice-01', 'slice-02', 'slice-03'].slice(verified);
      expect(recipes).toContain('Not ready to cut (unverified, no recipe shown): ' + held.join(', '));
      for (const id of held) expect(recipes).not.toContain('- ' + id + ':');
      for (const row of text.stdout.split('\n').filter((l) => /^\| \d+ \| slice-/.test(l))) {
        expect(row.endsWith(held.some((id) => row.includes('| ' + id + ' |')) ? '| unverified |' : '| verified |')).toBe(true);
      }
    }
  });

  test('status --plan reports against a saved plan: its slice ids, what is verified, and an unverified next slice', () => {
    const { repo, state } = verifyRepo({ commands: { deps_cmd: { argv: [BUN, '-e', 'console.log(JSON.stringify({schema_version:1,edges:[]}))'] } } });
    const out = path.join(repo, '..', path.basename(repo) + '-status-plan.json');
    tempDirs.push(out);
    expect(runPort(repo, state, [...VERIFY_ARGS, '--max-verify-runs', '4', '--write', out]).status).toBe(1);
    const saved = JSON.parse(fs.readFileSync(out, 'utf8'));
    const status = (extra: string[] = []) => runPort(repo, state, ['status', '--trust', 'worktree', '--open-source', 'none', '--json', ...extra]);
    const staticRes = status().json().result as any;
    expect([staticRes.plan_source, staticRes.plan_file, typeof staticRes.plan_note, staticRes.slice_progress[0].verification]).toEqual(['static', undefined, 'string', undefined]);
    const first = status(['--plan', out]).json().result as any;
    expect(first.plan_source).toBe('plan_file');
    expect(first.plan_file).toEqual({ plan_status: 'partial', merge_base: saved.merge_base, trunk_sha: saved.trunk_sha, current: true, verified_slices: 1, total_slices: 3, first_unverified_slice: 'slice-02' });
    expect(first.slice_progress.map((s: any) => [s.id, s.landed, s.verification, s.ready_to_cut])).toEqual([
      ['slice-01', false, 'verified', true], ['slice-02', false, 'unverified', false], ['slice-03', false, 'unverified', false],
    ]);
    expect([first.next_slice, first.warnings.filter((w: string) => w.includes('is unverified'))]).toEqual(['slice-01', []]);
    git(repo, ['checkout', '-q', 'trunk', '--', ...saved.slices[0].files]);
    commitAll(repo, 'land the first slice');
    const landed = status(['--plan', out]).json().result as any;
    expect([landed.slices_landed, landed.slices_planned, landed.next_slice, landed.plan_file.current]).toEqual([1, 3, 'slice-02', true]);
    expect(landed.warnings.join('\n')).toContain('the next slice to land (slice-02) is unverified in the plan given with --plan (verified up to slice 1 of 3)');
    const text = runPort(repo, state, ['status', '--trust', 'worktree', '--open-source', 'none', '--plan', out]);
    expect(text.stdout).toContain('Plan: source=plan_file status=partial verified=1/3 first_unverified=slice-02 current=yes next=slice-02');
    expect(text.stdout).toMatch(/PORT: cmd=status status=warn .*plan_source=plan_file/);
    fs.writeFileSync(out, JSON.stringify({ ...saved, slices: [saved.slices[0], saved.slices[1], { ...saved.slices[2], verification: 'verified' }] }));
    const forged = status(['--plan', out]).json().result as any;
    expect(forged.slice_progress.map((s: any) => [s.verification, s.ready_to_cut])).toEqual([['verified', true], ['unverified', false], ['unverified', false]]);
    fs.writeFileSync(out, JSON.stringify({ ...saved, cap_source_lines: 5000 }));
    expect(status(['--plan', out]).status).toBe(2);
    fs.writeFileSync(out, JSON.stringify({ ...saved, merge_base: 'f'.repeat(40) }));
    const moved = status(['--plan', out]).json().result as any;
    expect([moved.plan_file.current, moved.warnings.some((w: string) => w.includes('which have moved'))]).toEqual([false, true]);
  });

  test('the cap cannot be raised through a resume file: an oversized slice marked verified is taken apart again', () => {
    const { repo, state } = verifyRepo();
    const out = path.join(repo, '..', path.basename(repo) + '-forged.json');
    tempDirs.push(out);
    const plan = runPort(repo, state, VERIFY_ARGS).json().result!;
    expect(plan.slices.map((s: any) => s.source_lines)).toEqual([10, 12, 0]);
    const [one, two, three] = plan.slices;
    const merged = { ...two, files: [...one.files, ...two.files].sort(), source_lines: one.source_lines + two.source_lines };
    fs.writeFileSync(out, JSON.stringify({ ...plan, slices: [merged, three] }));
    const r = runPort(repo, state, [...VERIFY_ARGS, '--verify-resume', out]);
    const again = r.json().result!;
    expect([r.status, again.plan_status, again.cap_source_lines]).toEqual([0, 'verified', 12]);
    expect(r.stderr).not.toContain('resumed');
    expect(again.slices.every((s: any) => s.source_lines <= 12)).toBe(true);
    expect(again.slices.flatMap((s: any) => s.files).sort()).toEqual(plan.slices.flatMap((s: any) => s.files).sort());
    for (const flag of [['--cap', '24'], ['--cap', '11']]) {
      expect(runPort(repo, state, [...VERIFY_ARGS, ...flag, '--verify-resume', out]).status).toBe(2);
    }
  });

  test('readiness is a verified prefix: a slice after an unverified one is never ready and loses its verified mark', () => {
    const mk = (id: string, verified: boolean): any => ({ id, verification: verified ? 'verified' : 'unverified', ...(verified ? { verified_tree: 'a'.repeat(40) } : {}) });
    const slices = [mk('slice-01', true), mk('slice-02', false), mk('slice-03', true)];
    expect(markReadiness(slices)).toBe('slice-02');
    expect(slices.map((s) => [s.verification, s.ready_to_cut, 'verified_tree' in s])).toEqual([['verified', true, true], ['unverified', false, false], ['unverified', false, false]]);
    expect(planVerifyProgress({ verify: { first_unverified_slice: 'slice-02', verified_slices: 1, total_slices: 3 } })).toEqual({ status: 'verify_incomplete', first_unverified_slice: 'slice-02', verified_slices: 1, total_slices: 3 });
    const all = [mk('slice-01', true), mk('slice-02', true)];
    expect([markReadiness(all), all.every((s) => s.ready_to_cut === true), planVerifyProgress({ verify: { first_unverified_slice: null } })]).toEqual([null, true, null]);
  });

  test('a change that breaks a file outside the slice is sent to land with that file, without bisecting', () => {
    const { repo, state, tools } = newRepo();
    fs.writeFileSync(path.join(tools, 'check.mjs'), CHECKER);
    write(repo, 'src/api.mod', 'def oldName\n');
    write(repo, 'src/user.mod', "need './api.mod' oldName\n");
    writeConfig(repo, {
      limits: { cap_source_lines: 12 },
      member_map: [
        { id: 'api', paths: ['src/api.mod'] },
        { id: 'filler', paths: ['src/filler.mod'], depends_on: ['api'] },
        { id: 'user', paths: ['src/user.mod'], depends_on: ['filler'] },
      ],
      commands: { verify_cmd: { argv: [BUN, path.join(tools, 'check.mjs')] } },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/api.mod', 'def newName\n' + defs('api', 3));
    write(repo, 'src/filler.mod', defs('filler', 7));
    write(repo, 'src/user.mod', "need './api.mod' newName\n" + defs('user', 5));
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);
    const draft = runPort(repo, state, ['plan', '--trust', 'worktree', '--json']).json().result!;
    expect(draft.slices.map((s: any) => s.files)).toEqual([['src/api.mod', 'src/filler.mod'], ['src/user.mod']]);
    const r = runPort(repo, state, VERIFY_ARGS);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    expect(plan.slices.map((s: any) => s.files)).toEqual([['src/filler.mod'], ['src/api.mod', 'src/user.mod']]);
    expect(plan.slices.every((s: any) => s.verification === 'verified' && s.source_lines <= 12)).toBe(true);
    expect(plan.verify.repairs.map((x: any) => x.action)).toEqual(['defer']);
    expect(plan.verify.runs).toBe(4);
  });

  test('one change that breaks many files outside the slice is found by bisecting, not by pulling its victims', () => {
    const { repo, state, tools } = newRepo();
    fs.writeFileSync(path.join(tools, 'check.mjs'), CHECKER);
    const users = Array.from({ length: 35 }, (_, i) => 'src/u' + String(i + 1).padStart(2, '0') + '.mod');
    write(repo, 'src/core.mod', 'def oldName\n');
    for (const u of users) write(repo, u, "need './core.mod' oldName\n");
    writeConfig(repo, {
      limits: { cap_source_lines: 80 },
      member_map: [
        { id: 'core', paths: ['src/core.mod'] },
        { id: 'filler', paths: ['src/filler.mod'], depends_on: ['core'] },
        { id: 'users', paths: ['src/u*.mod'], depends_on: ['filler'] },
      ],
      commands: { verify_cmd: { argv: [BUN, path.join(tools, 'check.mjs')] } },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/core.mod', 'def newName\n');
    write(repo, 'src/filler.mod', defs('filler', 70));
    for (const u of users) write(repo, u, "need './core.mod' newName\n");
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);
    const r = runPort(repo, state, VERIFY_ARGS);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    expect(plan.slices.map((s: any) => s.files)).toEqual([['src/filler.mod'], ['src/core.mod', ...users]]);
    expect(plan.slices.every((s: any) => s.verification === 'verified' && s.source_lines <= 80)).toBe(true);
    const actions = plan.verify.repairs.map((x: any) => x.action);
    expect(actions).toContain('bisect_defer');
    expect(actions).not.toContain('pull');
  });

  test('one interface with three implementations lands region by region where whole files cannot fit the cap', () => {
    const { repo, state, tools } = newRepo();
    fs.writeFileSync(path.join(tools, 'check.mjs'), CHECKER);
    const pad = (tag: string) => Array.from({ length: 6 }, (_, i) => '# ' + tag + ' ' + i).join('\n') + '\n';
    const seq = (n: number, line: (i: number) => string) => Array.from({ length: n }, (_, i) => line(i + 1)).join('\n') + '\n';
    const impls = ['src/implA.mod', 'src/implB.mod', 'src/implC.mod'];
    write(repo, 'src/iface.mod', 'type ItemKind0\n' + pad('types end') + 'member readItem0\n' + pad('members end'));
    for (const f of impls) write(repo, f, "implements './iface.mod'\ndef readItem0 ItemKind0\n" + pad('impl end'));
    writeConfig(repo, {
      limits: { cap_source_lines: 70 },
      member_map: [
        { id: 'iface', paths: ['src/iface.mod'] },
        { id: 'a', paths: ['src/implA.mod'], depends_on: ['iface'] },
        { id: 'b', paths: ['src/implB.mod'], depends_on: ['a'] },
        { id: 'c', paths: ['src/implC.mod'], depends_on: ['b'] },
        { id: 'user', paths: ['src/user.mod'], depends_on: ['c'] },
      ],
      commands: { verify_cmd: { argv: [BUN, path.join(tools, 'check.mjs')] } },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/iface.mod', 'type ItemKind0\n' + seq(22, (i) => 'type ItemKind' + i) + pad('types end') + 'member readItem0\n' + seq(22, (i) => 'member readItem' + i) + pad('members end'));
    for (const f of impls) write(repo, f, "implements './iface.mod'\ndef readItem0 ItemKind0\n" + seq(22, (i) => 'def readItem' + i + ' ItemKind' + i) + pad('impl end'));
    write(repo, 'src/user.mod', "uses './iface.mod' readItem7\n");
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);
    const draft = runPort(repo, state, ['plan', '--trust', 'worktree', '--json']).json().result!;
    expect(draft.total_source_lines).toBe(111);
    const out = path.join(repo, '..', path.basename(repo) + '-plan.json');
    tempDirs.push(out);
    const r = runPort(repo, state, [...VERIFY_ARGS, '--write', out]);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    expect(plan.plan_status).toBe('verified');
    expect(plan.cap_source_lines).toBe(70);
    expect(plan.slices.every((s: any) => s.verification === 'verified' && s.source_lines <= 70)).toBe(true);
    expect(plan.slices.reduce((n: number, s: any) => n + s.source_lines, 0)).toBe(111);
    expect(plan.verify.repairs.map((x: any) => x.action)).toContain('split');
    const ifaceParts = plan.slices.flatMap((s: any) => (s.file_parts ?? []).filter((p: any) => p.path === 'src/iface.mod').map((p: any) => [s.id, p.part_id, p.total_parts, p.lines]));
    expect(ifaceParts).toEqual([['slice-01', 'src/iface.mod#part-1', 2, 22], ['slice-02', 'src/iface.mod#part-final', 2, 22]]);
    expect(plan.slices.flatMap((s: any) => s.files)).not.toContain('src/iface.mod');
    const resumed = runPort(repo, state, [...VERIFY_ARGS, '--verify-resume', out]);
    expect(resumed.status).toBe(0);
    expect(resumed.stderr).toContain('resumed 2 already verified slice(s)');
    expect(resumed.json().result!.verify.runs).toBe(0);
  });

  test('smoke_cmd failures are repaired the same way, and consent and config are required', () => {
    const smoke = "const fs=require('fs');if(fs.existsSync('src/d.mod')&&!fs.readFileSync('src/b.mod','utf8').includes('b_6')){console.error('ReferenceError: before initialization\\n    at src/d.mod:1:1');process.exit(1)}";
    const { repo, state } = verifyRepo({ cap: 30, commands: { smoke_cmd: { argv: [BUN, '-e', smoke] } }, hints: { land_after: [{ path: 'src/b.mod', after: 'src/d.mod' }] } });
    const r = runPort(repo, state, VERIFY_ARGS);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    expect(plan.verify.smoke).toBe(true);
    const sliceOf = (f: string) => plan.slices.findIndex((s: any) => s.files.includes(f));
    expect(sliceOf('src/b.mod')).toBeLessThanOrEqual(sliceOf('src/d.mod'));
    expect(plan.plan_status).toBe('verified');
    const noConsent = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--json']);
    expect(noConsent.status).toBe(3);
    expect(noConsent.json().error?.code).toBe('PORT_COMMANDS_DISABLED');
    const bare = verifyRepo({ commands: { verify_cmd: undefined } });
    const noCmd = runPort(bare.repo, bare.state, VERIFY_ARGS);
    expect(noCmd.status).toBe(2);
    expect(noCmd.json().error?.detail).toContain('commands.verify_cmd');
  });

  test('hints move work but never raise the cap', () => {
    const together = verifyRepo({ cap: 30, hints: { co_land: [['src/a.mod', 'src/d.mod']] } });
    const plan = runPort(together.repo, together.state, ['plan', '--trust', 'worktree', '--json']).json().result!;
    const holder = plan.slices.find((s: any) => s.files.includes('src/a.mod'));
    expect(holder.files).toContain('src/d.mod');
    const tooBig = verifyRepo({ cap: 6, hints: { co_land: [['src/a.mod', 'src/d.mod']] } });
    const refused = runPort(tooBig.repo, tooBig.state, ['plan', '--trust', 'worktree', '--json']);
    expect(refused.status).toBe(1);
    expect(refused.json().error?.code).toBe('PORT_SLICE_OVERSIZED');
    expect(refused.json().error?.detail).toContain('hints never raise the cap');
    const ordered = verifyRepo({ cap: 6, hints: { land_after: [{ path: 'src/a.mod', after: 'src/d.mod' }] } });
    const op = runPort(ordered.repo, ordered.state, ['plan', '--trust', 'worktree', '--json']).json().result!;
    const at = (f: string) => op.slices.findIndex((s: any) => s.files.includes(f));
    expect(at('src/a.mod')).toBeGreaterThanOrEqual(at('src/d.mod'));
    expect(op.slices.every((s: any) => s.source_lines <= 6)).toBe(true);
    const bad = verifyRepo({ hints: { co_land: [['src/a.mod']] } });
    expect(runPort(bad.repo, bad.state, ['plan', '--trust', 'worktree', '--json']).status).toBe(2);
  });

  test('port_paths scope ignores test-only diagnostics but a silent non-zero exit still fails', () => {
    const broken = (r: string) => write(r, 'test/z.test.mod', 'need ../src/a.mod neverDefined\n');
    const all = verifyRepo({ trunkExtra: broken });
    expect(runPort(all.repo, all.state, VERIFY_ARGS).status).toBe(1);
    const tcDir = makeTempDir();
    const tcStub = path.join(tcDir, 'tsc');
    fs.writeFileSync(tcStub, '#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null\n' + CHECKER);
    fs.chmodSync(tcStub, 0o755);
    const scoped = verifyRepo({ trunkExtra: broken, commands: { verify_scope: 'port_paths', verify_cmd: { argv: [tcStub] } } });
    const ok = runPort(scoped.repo, scoped.state, VERIFY_ARGS);
    expect(ok.status).toBe(0);
    expect(ok.json().result!.verify.scope).toBe('port_paths');
    const silent = verifyRepo({ commands: { verify_scope: 'port_paths', verify_cmd: { argv: [tcStub] }, env_passthrough: ['CHECK_MODE'] } });
    const crash = runPort(silent.repo, silent.state, VERIFY_ARGS, { CHECK_MODE: 'silent-crash' });
    expect(crash.status).toBe(3);
    expect(crash.json().error?.detail).toContain('already fails on the merge base');
  });

  test('a two-file cycle split into file parts verifies part by part at cap 6', () => {
    const { repo, state, tools } = newRepo();
    fs.writeFileSync(path.join(tools, 'check.mjs'), CHECKER);
    write(repo, 'src/seed.ts', 'export const seed = 0;\n');
    writeConfig(repo, { commands: { verify_cmd: { argv: [BUN, path.join(tools, 'check.mjs')] } } });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/alpha.ts', "import { betaOne, betaTwo } from './beta';\nexport const alphaOne = 1;\nexport const alphaTwo = betaOne + 1;\nexport const alphaThree = betaTwo + 1;\nexport const alphaFour = 4;\n");
    write(repo, 'src/beta.ts', "import { alphaOne, alphaFour } from './alpha';\nexport const betaOne = alphaOne + 1;\nexport const betaTwo = 2;\nexport const betaThree = alphaFour + 1;\nexport const betaFour = 4;\n");
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);
    const r = runPort(repo, state, [...VERIFY_ARGS, '--cap', '6']);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    expect(plan.plan_status).toBe('verified');
    expect(plan.slices.length).toBeGreaterThanOrEqual(2);
    expect(plan.slices.every((s: any) => s.source_lines <= 6 && s.verification === 'verified')).toBe(true);
    expect(plan.slices.flatMap((s: any) => (s.file_parts ?? []).map((p: any) => p.path)).sort()).toEqual(['src/alpha.ts', 'src/alpha.ts', 'src/beta.ts', 'src/beta.ts']);
    expect(git(repo, ['ls-tree', '-r', '--name-only', plan.slices[plan.slices.length - 1].verified_tree])).toBe(git(repo, ['ls-tree', '-r', '--name-only', 'trunk']));
    expect(git(repo, ['rev-parse', plan.slices[plan.slices.length - 1].verified_tree])).toBe(git(repo, ['rev-parse', 'trunk^{tree}']));
  });

  test('plan and check-slice count a slice to the same line', () => {
    const { repo, state, tools } = newRepo();
    const block = (n: number) => Array.from({ length: n }, (_, i) => (i % 3 === 0 ? '}' : i % 3 === 1 ? '' : 'export function f' + i + '() {')).join('\n') + '\n';
    fs.writeFileSync(path.join(tools, 'ok.mjs'), '');
    write(repo, 'src/big.ts', block(60));
    write(repo, 'test/big.test.ts', block(45));
    writeConfig(repo, { ci_parity: { globs: ['parity/**'], require_per_slice: false }, commands: { verify_cmd: { argv: [BUN, path.join(tools, 'ok.mjs')] } } });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/big.ts', block(9) + 'export const moved = 1;\n' + block(75));
    write(repo, 'test/big.test.ts', block(12) + 'export const t = 1;\n' + block(60));
    write(repo, 'parity/cases.txt', 'one\ntwo\nthree\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);
    const plan = runPort(repo, state, ['plan', '--trust', 'worktree', '--json']).json().result!;
    const check = runPort(repo, state, ['check-slice', '--trust', 'worktree', '--head', 'trunk', '--json']).json().result!;
    const sum = (p: any, key: string) => p.slices.reduce((n: number, s: any) => n + s[key], 0);
    expect(check.source_lines).toBeGreaterThan(0);
    expect([sum(plan, 'source_lines'), sum(plan, 'excluded_lines')]).toEqual([check.source_lines, check.excluded_lines]);
    const verified = runPort(repo, state, VERIFY_ARGS).json().result!;
    expect(verified.plan_status).toBe('verified');
    expect([sum(verified, 'source_lines'), sum(verified, 'excluded_lines')]).toEqual([check.source_lines, check.excluded_lines]);
    expect(sum(verified, 'excluded_lines')).toBe(verified.total_excluded_lines);
  });

  test('a renamed file moves as one change, and halves that are apart count as check-slice counts them', () => {
    const filler = ['need ../src/b.mod b_1', 'need ../src/b.mod b_2', 'need ../src/b.mod b_3', 'need ../src/a.mod a_1', 'need ../src/a.mod a_2', 'need ../src/a.mod a_3'].join('\n') + '\n';
    const { repo, state } = verifyRepo({
      baseExtra: (r) => write(r, 'test/b-old.test.mod', filler + 'need ../src/a.mod oldName\n'),
      trunkExtra: (r) => {
        git(r, ['mv', 'test/b-old.test.mod', 'test/b.test.mod']);
        write(r, 'test/b.test.mod', filler + 'need ../src/a.mod newName\n');
      },
    });
    const sameAsCheckSlice = (plan: any) => {
      let prev = plan.merge_base;
      for (const s of plan.slices) {
        const commit = git(repo, ['commit-tree', s.verified_tree, '-p', prev, '-m', s.id]);
        const check = runPort(repo, state, ['check-slice', '--trust', 'worktree', '--base', prev, '--override-base', '--head', commit, '--json']).json().result!;
        expect([s.id, check.source_lines, check.excluded_lines]).toEqual([s.id, s.source_lines, s.excluded_lines]);
        prev = commit;
      }
    };
    const at = (plan: any, key: 'files' | 'deleted_files', p: string) => plan.slices.filter((s: any) => s[key].includes(p)).map((s: any) => s.id);
    const r = runPort(repo, state, VERIFY_ARGS);
    const plan = r.json().result!;
    expect([r.status, plan.plan_status]).toEqual([0, 'verified']);
    expect(at(plan, 'files', 'test/b.test.mod')).toEqual(['slice-01']);
    expect(at(plan, 'deleted_files', 'test/b-old.test.mod')).toEqual(['slice-01']);
    sameAsCheckSlice(plan);

    const apart = JSON.parse(JSON.stringify(plan));
    const last = apart.slices[apart.slices.length - 1];
    apart.slices[0].files = apart.slices[0].files.filter((f: string) => f !== 'test/b.test.mod');
    last.files = [...last.files, 'test/b.test.mod'].sort();
    for (const s of apart.slices) Object.assign(s, { verification: 'unverified', verified_tree: undefined });
    const file = path.join(repo, '..', path.basename(repo) + '-apart.json');
    tempDirs.push(file);
    fs.writeFileSync(file, JSON.stringify(apart));
    const again = runPort(repo, state, [...VERIFY_ARGS, '--verify-resume', file]).json().result!;
    expect(again.plan_status).toBe('verified');
    expect([at(again, 'deleted_files', 'test/b-old.test.mod'), at(again, 'files', 'test/b.test.mod')]).toEqual([['slice-01'], [last.id]]);
    expect([again.slices[0].excluded_lines, again.slices[again.slices.length - 1].excluded_lines]).toEqual([7, 8]);
    sameAsCheckSlice(again);
  });

  test('diagnostic parsing finds tool paths and quoted module references', () => {
    const wt = makeTempDir();
    const known = new Set(['src/a.ts', 'src/core/b.rs', 'src/x/y.ts']);
    const out = ['src/a.ts(12,5): error TS2305: Module \'"./x/y"\' has no exported member', '  --> src/core/b.rs:10:5', '    at ' + wt + '/src/x/y.ts:3:1', 'unrelated node_modules/zz/index.js:1'].join('\n');
    const diag = parseDiagnosticPaths(out, wt, known);
    expect([...diag.keys()].sort()).toEqual(['src/a.ts', 'src/core/b.rs', 'src/x/y.ts']);
    expect(referencedPaths('src/a.ts', diag.get('src/a.ts')!, ['src/x/y.ts', 'src/other.ts'])).toEqual(['src/x/y.ts']);
  });

  test('changing smoke_cmd or verify_cmd invalidates a verified checkpoint on --verify-resume', () => {
    const { repo, state } = verifyRepo();
    const out = path.join(repo, '..', path.basename(repo) + '-resume-cfg.json');
    tempDirs.push(out);
    const first = runPort(repo, state, [...VERIFY_ARGS, '--write', out]);
    expect(first.status).toBe(0);
    expect(first.json().result!.verify.config_sha).toMatch(/^[0-9a-f]{64}$/);
    const cfgPath = path.join(repo, '.gstack/port.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    // Add a failing smoke_cmd on base without changing merge_base, trunk, or cap
    fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, commands: { ...cfg.commands, smoke_cmd: { argv: [BUN, '-e', 'process.exit(1)'] } } }));
    const afterSmoke = runPort(repo, state, [...VERIFY_ARGS, '--verify-resume', out]);
    expect(afterSmoke.status).toBe(2);
    expect(afterSmoke.json().error?.code).toBe('PORT_USAGE');
    expect(afterSmoke.json().error?.detail).toContain('different verification config');

    // Removing verify.config_sha from a checkpoint claiming verified slices is also refused
    const stripped = JSON.parse(fs.readFileSync(out, 'utf8'));
    delete stripped.verify;
    fs.writeFileSync(out, JSON.stringify(stripped));
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
    const noSha = runPort(repo, state, [...VERIFY_ARGS, '--verify-resume', out]);
    expect(noSha.status).toBe(2);
    expect(noSha.json().error?.code).toBe('PORT_USAGE');
  });

  test('verify_scope port_paths fails closed on runtime crashes in node_modules or scripts/, signal exits, and warning-only output', () => {
    const noCoreDumpOnLinux =
      'if (process.platform === "linux") { try { const { dlopen, FFIType } = require("bun:ffi"); dlopen("libc.so.6", { prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 } }).symbols.prctl(4, 0, 0, 0, 0); } catch {} } ';
    const crashCases = [
      { name: 'node_modules stack frame', script: "console.error('TypeError: boom'); console.error('    at node_modules/tool/index.js:12:3'); process.exit(1);", file: 'node_modules/tool/index.js', expectText: 'TypeError: boom' },
      { name: 'scripts stack frame', script: "console.error('ReferenceError: bad'); console.error('    at scripts/verify.ts:5:1'); process.exit(1);", file: 'scripts/verify.ts', expectText: 'ReferenceError: bad' },
      { name: 'warning-only non-zero exit', script: "console.log('test/w.test.mod(1,1): warning: unused'); process.exit(1);", file: 'test/w.test.mod' },
      { name: 'signal exit after non-port error', script: noCoreDumpOnLinux + "console.log('test/w.test.mod(1,1): error: non-port'); process.kill(process.pid, 'SIGABRT');", file: 'test/w.test.mod' },
    ];
    for (const c of crashCases) {
      const { repo, state } = verifyRepo({
        baseExtra: (r) => write(r, c.file, '// fixture\n'),
        commands: { verify_scope: 'port_paths', verify_cmd: { argv: [BUN, '-e', c.script] } },
      });
      const res = runPort(repo, state, VERIFY_ARGS);
      expect([c.name, res.status]).toEqual([c.name, 3]);
      if ('expectText' in c && c.expectText) {
        expect(res.json().error?.detail).toContain(c.expectText);
      }
    }
  });

  test('settleSlice cap spill preserves co_land groups when a verified slice exceeds cap', () => {
    const { repo, state } = verifyRepo({
      cap: 12,
      hints: { co_land: [['src/a.mod', 'src/b.mod']] },
    });
    const r = runPort(repo, state, VERIFY_ARGS);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    const aSlice = plan.slices.findIndex((s: any) => s.files.includes('src/a.mod'));
    const bSlice = plan.slices.findIndex((s: any) => s.files.includes('src/b.mod'));
    expect(aSlice).toBe(bSlice);
    expect(plan.slices.every((s: any) => s.source_lines <= 12)).toBe(true);
  });
});

describe('config and slice-check hardening', () => {
  function sliceRepo(): { repo: string; state: string } {
    const { repo, state } = newRepo();
    write(repo, 'pkg/run-parity.ts', "import fs from 'node:fs';\nconst files = process.argv.slice(2);\nfor (const f of files) if (!fs.existsSync(f)) { console.error('missing ' + f); process.exit(1); }\nconsole.log(JSON.stringify({ files_executed: files, executed_cases: files.length, passed_cases: files.length, skipped_cases: 0, failed_cases: 0 }));\n");
    write(repo, '.gstack/port.json', JSON.stringify({
      schema_version: 1, base_branch: 'main', trunk_branch: 'trunk', paths: { port_paths: ['pkg/src/**'], test_globs: ['pkg/tests/**'] },
      arms: { reference_arm: 'reference', port_arms: ['port'] }, ci_parity: { globs: ['pkg/tests/**/*.test.ts'] },
      member_map: [{ id: 'core', paths: ['pkg/src/**'], parity_files: ['pkg/tests/core.test.ts'] }],
      commands: { parity_test_cmd: { argv: [BUN, 'run-parity.ts', '{files}'], cwd: 'pkg' } },
    }));
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'slice']);
    write(repo, 'pkg/src/core.ts', 'export const core = 1;\n');
    write(repo, 'pkg/tests/core.test.ts', 'export const t = 1;\n');
    commitAll(repo, 'slice');
    return { repo, state };
  }

  test('parity files are passed relative to the command cwd and reported repo-relative', () => {
    const { repo, state } = sliceRepo();
    const r = runPort(repo, state, ['check-slice', '--base', 'main', '--head', 'slice', '--run-parity', '--allow-repo-commands', '--json']);
    expect(r.status).toBe(0);
    expect(r.json().result!.arm_results.map((a: any) => a.files_executed)).toEqual([['pkg/tests/core.test.ts'], ['pkg/tests/core.test.ts']]);
  });

  test('a receipt with the wrong field types is refused', () => {
    const { repo, state } = sliceRepo();
    const receipt = path.join(makeTempDir(), 'receipt.json');
    fs.writeFileSync(receipt, JSON.stringify({ tree_oid: 'x', executed_files: 'pkg/tests/core.test.ts', arms: ['reference', 'port'], executed_cases: 2 }));
    const r = runPort(repo, state, ['check-slice', '--base', 'main', '--head', 'slice', '--receipt', receipt, '--json']);
    expect(r.status).toBe(2);
    expect(r.json().error?.code).toBe('PORT_UNTRUSTED_RECEIPT');
    expect(r.json().error?.detail).toContain('string arrays');
  });

  test('arms may not repeat, and a pull request that edits the config is validated as data', () => {
    const { repo, state } = sliceRepo();
    const cfgPath = path.join(repo, '.gstack/port.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    git(repo, ['checkout', '-q', '-b', 'edits-config', 'slice']);
    fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, limits: { cap_source_lines: 9000 } }));
    commitAll(repo, 'valid config change');
    const valid = runPort(repo, state, ['check-slice', '--base', 'main', '--head', 'edits-config', '--json']);
    expect(valid.status).toBe(0);
    expect(valid.json().result!.cap_source_lines).toBe(5000);
    expect(valid.stderr).toContain('validated as data only');
    fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, arms: { reference_arm: 'reference', port_arms: ['reference'] } }));
    commitAll(repo, 'broken config change');
    const broken = runPort(repo, state, ['check-slice', '--base', 'main', '--head', 'edits-config', '--json']);
    expect(broken.status).toBe(2);
    expect(broken.json().error?.detail).toContain('must not repeat reference_arm');

    // Invalid parity.tolerances in candidate config edit is rejected
    fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, parity: { tolerances: [{ name: 'bad', cases: ['*'], path: '/x', abs: 1, reason: 'wildcard should be rejected' }] } }));
    commitAll(repo, 'bad tolerance');
    expect(runPort(repo, state, ['check-slice', '--base', 'main', '--head', 'edits-config', '--json']).status).toBe(2);

    // Invalid parity.refusal_pattern regex in candidate config edit is rejected
    fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, parity: { refusal_pattern: '[unclosed' } }));
    commitAll(repo, 'bad refusal_pattern');
    const badRegex = runPort(repo, state, ['check-slice', '--base', 'main', '--head', 'edits-config', '--json']);
    expect(badRegex.status).toBe(2);
    expect(badRegex.json().error?.detail).toContain('regular expression');

    // Broken member_map_file in candidate config edit is rejected
    const { member_map: _drop, ...cfgNoMap } = cfg;
    write(repo, '.gstack/bad-members.json', '{not json');
    fs.writeFileSync(cfgPath, JSON.stringify({ ...cfgNoMap, member_map_file: '.gstack/bad-members.json' }));
    commitAll(repo, 'bad member_map_file');
    expect(runPort(repo, state, ['check-slice', '--base', 'main', '--head', 'edits-config', '--json']).status).toBe(2);

    // Breaking an existing base-referenced member_map_file without touching port.json is also rejected
    git(repo, ['checkout', '-q', 'main']);
    write(repo, '.gstack/members.json', JSON.stringify(cfg.member_map));
    fs.writeFileSync(cfgPath, JSON.stringify({ ...cfgNoMap, member_map_file: '.gstack/members.json' }));
    commitAll(repo, 'base external member map');
    git(repo, ['checkout', '-q', '-b', 'breaks-map', 'main']);
    write(repo, '.gstack/members.json', '{broken');
    commitAll(repo, 'break member map only');
    expect(runPort(repo, state, ['check-slice', '--base', 'main', '--head', 'breaks-map', '--json']).status).toBe(2);
  });

  test('audit runs preflight and mutants cleanly when commands.parity_test_cmd.cwd is set', () => {
    const { repo, state } = sliceRepo();
    git(repo, ['checkout', '-q', 'main']);
    write(repo, 'pkg/src/core.ts', 'export const core = 1;\n');
    write(repo, 'pkg/tests/core.test.ts', 'export const t = 1;\n');
    write(repo, 'pkg/run-parity.ts', String.raw`
import fs from 'node:fs';
const files = process.argv.slice(2);
for (const f of files) if (!fs.existsSync(f)) { console.error('missing ' + f); process.exit(1); }
if (fs.readFileSync('src/core.ts', 'utf8').includes('core = 2')) {
  console.error('FAIL ' + files[0]);
  console.log('0 pass\n1 fail');
  process.exit(1);
}
console.log(JSON.stringify({ files_executed: files, executed_cases: files.length, passed_cases: files.length, skipped_cases: 0, failed_cases: 0 }));
`);
    write(repo, '.gstack/mutants.json', JSON.stringify({
      mutants: [{ id: 'm-cwd', file: 'pkg/src/core.ts', find: 'core = 1;', replace: 'core = 2;' }],
    }));
    const cfgPath = path.join(repo, '.gstack/port.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, audit: { mutants_file: '.gstack/mutants.json' } }));
    commitAll(repo, 'audit cwd setup');
    const r = runPort(repo, state, ['audit', '--base', 'main', '--head', 'main', '--allow-repo-commands', '--json']);
    expect(r.status).toBe(0);
    expect(r.json().result!.caught).toBe(1);
    expect(r.json().result!.survived).toBe(0);
  });
});

describe('port workflow templates', () => {
  const read = (name: string) => fs.readFileSync(path.join(ROOT, 'port', 'templates', name), 'utf8');
  const triggers = (text: string) => (/^on:\n((?:  .*\n|\n)+)/m.exec(text)?.[1] ?? '').split('\n').filter((l) => /^  \w/.test(l)).map((l) => l.trim().replace(':', ''));
  const jobs = (text: string) => [...text.slice(text.indexOf('\njobs:')).matchAll(/^  ([a-z0-9-]+):$/gm)].map((m) => m[1]);

  test('the trusted and candidate gates are separate files with separate triggers, merge_group coverage, and read-only permissions', () => {
    const trusted = ['port-pr-gate.yml', 'port-slice-pr.yml'];
    const candidate = ['port-pr-candidate.yml', 'port-slice-pr-candidate.yml'];
    for (const name of trusted) {
      const text = read(name);
      expect(triggers(text)).not.toContain('pull_request');
      expect(triggers(text)).toContain('pull_request_target');
      expect(triggers(text)).toContain('merge_group');
      expect(text).not.toMatch(/--run-parity|gstack-port" parity|plan --verify|secrets\.\w/);
      expect(text).not.toMatch(/ref: \$\{\{ github\.event\.pull_request\.head/);
    }
    for (const name of candidate) {
      const text = read(name);
      expect(triggers(text).sort()).toEqual(['merge_group', 'pull_request']);
      expect(text).not.toMatch(/pull_request_target|workflow_run|secrets\.\w/);
    }
    for (const name of [...trusted, ...candidate]) {
      const text = read(name);
      expect(text).toContain('persist-credentials: false');
      expect(text).toMatch(/^permissions:\n  contents: read/m);
      expect(text).not.toMatch(/:\s*write\b|write-all/);
      expect(text).not.toMatch(/^\s+if: github\.event_name/m);
    }
    const names = [...trusted, ...candidate].flatMap((n) => jobs(read(n)));
    expect(new Set(names).size).toBe(names.length);
    const gate = read('port-pr-gate.yml');
    expect(triggers(gate).sort()).toEqual(['merge_group', 'pull_request_target', 'push']);
    expect(gate).toContain('labeled');
    expect(gate).toContain('unlabeled');
    expect(gate).toContain('github.event.before');
    expect(gate).toContain('--approved-label');
    expect(gate).toContain('toJSON(github.event.pull_request.labels.*.name)');
    expect(gate).not.toContain('join(github.event.pull_request.labels.*.name');
    expect(gate).toContain('github.event.merge_group.base_sha');
    expect(gate).toContain('git merge-base "$q_base" "$q_head"');
    expect(read('port-pr-candidate.yml')).toContain('--head');
  });
});

describe('Step-11 regressions', () => {
  test('1 (Condition 2): status --plan marks every slice ready_to_cut=false when trunk or merge_base moves', () => {
    const { repo, state } = verifyRepo();
    const out = path.join(repo, '..', path.basename(repo) + '-stale-plan.json');
    tempDirs.push(out);
    expect(runPort(repo, state, [...VERIFY_ARGS, '--write', out]).status).toBe(0);
    const fresh = runPort(repo, state, ['status', '--trust', 'worktree', '--open-source', 'none', '--plan', out, '--json']).json().result!;
    expect(fresh.plan_file.current).toBe(true);
    expect(fresh.slice_progress.every((s: any) => s.verification === 'verified' && s.ready_to_cut === true)).toBe(true);
    git(repo, ['checkout', '-q', 'trunk']);
    write(repo, 'src/e.mod', 'def e_1\n');
    commitAll(repo, 'move trunk forward');
    git(repo, ['checkout', '-q', 'main']);
    const stale = runPort(repo, state, ['status', '--trust', 'worktree', '--open-source', 'none', '--plan', out, '--json']).json().result!;
    expect(stale.plan_file.current).toBe(false);
    expect(stale.slice_progress.every((s: any) => s.ready_to_cut === false)).toBe(true);
    expect(stale.slice_progress.every((s: any) => s.verification === 'verified')).toBe(true);
    expect(stale.warnings.some((w: string) => w.includes('which have moved'))).toBe(true);
  });

  test('2: parity --head executes arms at the requested commit instead of the current checkout', () => {
    const { repo, state } = newRepo();
    write(repo, 'arm.mjs', [
      'const fs = require("fs");',
      'const arm = process.argv[2];',
      'const mode = fs.readFileSync("mode.txt", "utf8").trim();',
      'console.log(arm === "port" && mode === "broken" ? "bad" : "ok");',
    ].join('\n') + '\n');
    write(repo, 'mode.txt', 'good\n');
    write(repo, 'parity-cases.json', JSON.stringify({ schema_version: 1, cases: [{ id: 'basic' }] }));
    writeConfig(repo, {
      arms: { reference_arm: 'ref', port_arms: ['port'] },
      parity: { arm_cmd: { argv: [BUN, 'arm.mjs', '{arm}', '{case}'] }, cases_file: 'parity-cases.json' },
    });
    const goodSha = commitAll(repo, 'good base');
    git(repo, ['checkout', '-q', '-b', 'broken-pr']);
    write(repo, 'mode.txt', 'broken\n');
    const badSha = commitAll(repo, 'broken candidate');
    git(repo, ['checkout', '-q', 'main']);
    // Current checkout is good, but --head points to broken candidate -> must fail
    const badRun = runPort(repo, state, ['parity', '--base', 'main', '--head', badSha, '--allow-repo-commands', '--json']);
    expect(badRun.status).toBe(1);
    expect(badRun.json().error?.code).toBe('PORT_PARITY_FAILED');
    // Switch to broken checkout, but --head points to good commit -> must pass
    git(repo, ['checkout', '-q', 'broken-pr']);
    const goodRun = runPort(repo, state, ['parity', '--base', 'main', '--head', goodSha, '--allow-repo-commands', '--json']);
    expect(goodRun.status).toBe(0);
  });

  test('3: stripBranchName preserves explicit refs/heads/ and refs/remotes/ branch names containing the remote name', () => {
    expect(stripBranchName('refs/heads/upstream/port', 'upstream')).toBe('upstream/port');
    expect(stripBranchName('refs/heads/origin/port', 'origin')).toBe('origin/port');
    expect(stripBranchName('refs/remotes/upstream/upstream/port', 'upstream')).toBe('upstream/port');
    expect(stripBranchName('upstream/port', 'upstream')).toBe('port');
    expect(stripBranchName('refs/heads/main', 'origin')).toBe('main');
  });

  test('5: plan --verify preserves member_map.strict isolation when repairing slices', () => {
    const { repo, state, tools } = newRepo();
    fs.writeFileSync(path.join(tools, 'check.mjs'), CHECKER);
    write(repo, 'src/base.mod', 'def base_0\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 12 },
      member_map: [
        { id: 'strict-mod', paths: ['src/sec/**'], strict: true },
        { id: 'regular-mod', paths: ['src/app/**'] },
      ],
      commands: { verify_cmd: { argv: [BUN, path.join(tools, 'check.mjs')] } },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    // strict file depends on regular file, forcing strict file to defer past regular file
    write(repo, 'src/sec/guard.mod', 'need ../app/core.mod core_1\ndef guard_1\n');
    write(repo, 'src/app/core.mod', 'def core_1\n');
    write(repo, 'src/app/extra.mod', 'def extra_1\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);
    const r = runPort(repo, state, VERIFY_ARGS);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    const strictSlice = plan.slices.find((s: any) => s.files.includes('src/sec/guard.mod'));
    expect(strictSlice).toBeDefined();
    expect(strictSlice.strict).toBe(true);
    expect(strictSlice.strict_reasons).toContain('member_strict');
    expect(strictSlice.files).toEqual(['src/sec/guard.mod']);
  });

  test('6: plan --verify rebinds parity_files and recomputes missing_parity_slices on newly created/spilled slices', () => {
    // 6a: spilled source file with member_map parity gets its parity_files populated on the new slice
    const { repo: r1, state: s1, tools: t1 } = newRepo();
    fs.writeFileSync(path.join(t1, 'check.mjs'), CHECKER);
    write(r1, 'test/core.test.ts', 'export const ok = true;\n');
    writeConfig(r1, {
      limits: { cap_source_lines: 6 },
      ci_parity: { globs: ['test/**/*.test.ts'], require_per_slice: true },
      member_map: [
        { id: 'core-a', paths: ['src/a.mod'], parity_files: ['test/core.test.ts'] },
        { id: 'core-b', paths: ['src/b.mod'], parity_files: ['test/core.test.ts'] },
      ],
      commands: { verify_cmd: { argv: [BUN, path.join(t1, 'check.mjs')] } },
    });
    commitAll(r1, 'base');
    git(r1, ['checkout', '-q', '-b', 'trunk']);
    write(r1, 'src/a.mod', 'need ./b.mod b_1\ndef a_1\ndef a_2\ndef a_3\n');
    write(r1, 'src/b.mod', 'def b_1\ndef b_2\ndef b_3\ndef b_4\n');
    commitAll(r1, 'trunk');
    git(r1, ['checkout', '-q', 'main']);
    const okPlan = runPort(r1, s1, VERIFY_ARGS);
    expect(okPlan.status).toBe(0);
    expect(okPlan.json().result!.slices.length).toBeGreaterThanOrEqual(2);
    expect(okPlan.json().result!.slices.every((sl: any) => sl.parity_files.includes('test/core.test.ts'))).toBe(true);
    expect(okPlan.json().result!.missing_parity_slices).toEqual([]);

    // 6b: orphan source file starts in a covered static slice (missing_parity_slices=[]), then verify defers it into an uncovered slice -> PORT_SLICE_MISSING_PARITY
    const { repo: r2, state: s2, tools: t2 } = newRepo();
    fs.writeFileSync(path.join(t2, 'check.mjs'), CHECKER);
    write(r2, 'test/alpha.test.ts', "import '../src/alpha';\n");
    writeConfig(r2, {
      limits: { cap_source_lines: 6 },
      ci_parity: { globs: ['test/**/*.test.ts'], require_per_slice: true },
      member_map: [
        { id: 'alpha', paths: ['src/alpha.mod'], parity_files: ['test/alpha.test.ts'] },
        { id: 'orphan', paths: ['src/orphan.mod'] },
        { id: 'zz_later', paths: ['src/zz_later.mod'], parity_files: ['test/alpha.test.ts'] },
      ],
      commands: { verify_cmd: { argv: [BUN, path.join(t2, 'check.mjs')] } },
    });
    commitAll(r2, 'base');
    git(r2, ['checkout', '-q', '-b', 'trunk']);
    write(r2, 'src/alpha.mod', 'def alpha_1\ndef alpha_2\ndef alpha_3\n');
    write(r2, 'src/orphan.mod', 'need ./zz_later.mod later_1\ndef orphan_1\ndef orphan_2\n');
    write(r2, 'src/zz_later.mod', 'def later_1\ndef later_2\ndef later_3\ndef later_4\n');
    commitAll(r2, 'trunk');
    git(r2, ['checkout', '-q', 'main']);
    // Statically slice-01 holds alpha+orphan (5L <= 6L, covered by test/alpha.test.ts) and slice-02 holds later (4L, covered), so draft passes with 0 missing parity slices.
    const draft2 = runPort(r2, s2, ['plan', '--trust', 'worktree', '--json']);
    expect(draft2.status).toBe(0);
    expect(draft2.json().result!.missing_parity_slices).toEqual([]);
    // Verify defers orphan past later into a new slice-03 that has no parity coverage -> must fail PORT_SLICE_MISSING_PARITY.
    const missing = runPort(r2, s2, VERIFY_ARGS);
    expect(missing.status).toBe(1);
    expect(missing.json().error?.code).toBe('PORT_SLICE_MISSING_PARITY');
    expect(missing.json().result!.missing_parity_slices.length).toBeGreaterThan(0);
  });

  test('7 + env_passthrough: --verify-resume rejects dropped slices and changed env_passthrough values', () => {
    const { repo, state } = verifyRepo({ commands: { env_passthrough: ['CHECK_MODE'] } });
    const out = path.join(repo, '..', path.basename(repo) + '-resume-inv.json');
    tempDirs.push(out);
    const full = runPort(repo, state, [...VERIFY_ARGS, '--write', out], { CHECK_MODE: 'fast' });
    expect(full.status).toBe(0);
    const saved = JSON.parse(fs.readFileSync(out, 'utf8'));
    expect(saved.slices.length).toBeGreaterThanOrEqual(2);

    // Changing env_passthrough value invalidates resume checkpoint
    const envChanged = runPort(repo, state, [...VERIFY_ARGS, '--verify-resume', out], { CHECK_MODE: 'strict' });
    expect(envChanged.status).toBe(2);
    expect(envChanged.json().error?.code).toBe('PORT_USAGE');

    // Dropping the last slice from a verified checkpoint is rejected
    const truncated = path.join(repo, '..', path.basename(repo) + '-resume-trunc.json');
    tempDirs.push(truncated);
    fs.writeFileSync(truncated, JSON.stringify({ ...saved, slices: saved.slices.slice(0, -1) }));
    const dropRes = runPort(repo, state, [...VERIFY_ARGS, '--verify-resume', truncated], { CHECK_MODE: 'fast' });
    expect(dropRes.status).toBe(2);
    expect(dropRes.json().error?.code).toBe('PORT_USAGE');
    expect(dropRes.json().error?.detail).toContain('migration inventory');

    // Dropping a file from a slice while keeping the same slice count is also rejected
    const droppedFile = path.join(repo, '..', path.basename(repo) + '-resume-dropfile.json');
    tempDirs.push(droppedFile);
    const mutatedSlices = saved.slices.map((s: any, idx: number) => idx === 0 ? { ...s, files: s.files.slice(1) } : s);
    fs.writeFileSync(droppedFile, JSON.stringify({ ...saved, slices: mutatedSlices }));
    const dropFileRes = runPort(repo, state, [...VERIFY_ARGS, '--verify-resume', droppedFile], { CHECK_MODE: 'fast' });
    expect(dropFileRes.status).toBe(2);
    expect(dropFileRes.json().error?.code).toBe('PORT_USAGE');
  });

  test('8: rebuildPlanSlices compares slice indices numerically so slice-100 retains slice-99 dependency', () => {
    const slices: WorkSlice[] = Array.from({ length: 105 }, (_, i) => {
      const id = 'slice-' + String(i + 1).padStart(2, '0');
      const prevId = i > 0 ? 'slice-' + String(i).padStart(2, '0') : null;
      return {
        origin: {
          index: i + 1,
          id,
          members: ['m-' + (i + 1)],
          files: ['src/f' + (i + 1) + '.ts'],
          deleted_files: [],
          source_lines: 1,
          excluded_lines: 0,
          strict: false,
          strict_reasons: [],
          depends_on_slices: prevId ? [prevId] : [],
          parity_files: [],
          cut_mode: 'base_ancestor_of_trunk',
          cut_commands: [],
        },
        strict: false,
        items: [{ key: 'src/f' + (i + 1) + '.ts', path: 'src/f' + (i + 1) + '.ts', kind: 'file', lines: 1, excluded: 0, strict: false, strictReasons: [], deferrals: 0 }],
      };
    });
    const rebuilt = rebuildPlanSlices(slices, { cutMode: 'base_ancestor_of_trunk', mergeBase: 'a'.repeat(40), trunkSha: 'b'.repeat(40), lineMode: 'changed' });
    const slice100 = rebuilt.find((s) => s.id === 'slice-100')!;
    const slice101 = rebuilt.find((s) => s.id === 'slice-101')!;
    expect(slice100.depends_on_slices).toEqual(['slice-99']);
    expect(slice101.depends_on_slices).toEqual(['slice-100']);
  });

  test('9: gaps --init-baseline refuses secret-shaped scanner identity fields without writing baseline', () => {
    const fakeToken = ['ghp', 'A'.repeat(36)].join('_');
    const { repo, state, tools } = newRepo();
    fs.writeFileSync(path.join(tools, 'scan.mjs'), [
      'const row = { path: "src/a.ts", symbol: "fn", member: "core", callee: "legacy", site_id: ' + JSON.stringify(fakeToken) + ', count: 1 };',
      'console.log(JSON.stringify(row));',
    ].join('\n') + '\n');
    write(repo, 'src/a.ts', 'export const x = 1;\n');
    writeConfig(repo, {
      commands: { gap_cmd: { argv: [BUN, path.join(tools, 'scan.mjs'), '{target}'] } },
      gaps: { baseline_file: '.gstack/gaps.tsv' },
    });
    commitAll(repo, 'base');
    const r = runPort(repo, state, ['gaps', '--trust', 'worktree', '--init-baseline', '--allow-repo-commands', '--json']);
    expect(r.status).toBe(2);
    expect(r.json().error?.code).toBe('PORT_CONFIG_INVALID');
    expect(r.json().error?.detail).toContain('site_id');
    expect(r.stdout).not.toContain(fakeToken);
    expect(fs.existsSync(path.join(repo, '.gstack/gaps.tsv'))).toBe(false);
  });

  test('verify quick fixes: rejects tracked edits during check, cleans stale build outputs while keeping setup_cmd dir', () => {
    // Tracked source rewrite during verify_cmd cannot be certified
    const { repo: r1, state: s1, tools: t1 } = newRepo();
    fs.writeFileSync(path.join(t1, 'rewrite-verify.mjs'), [
      'const fs = require("fs");',
      'if (fs.existsSync("src/a.ts")) fs.writeFileSync("src/a.ts", "export const ok = true;\\n");',
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(t1, 'smoke.mjs'), [
      'const fs = require("fs");',
      'if (fs.existsSync("src/a.ts") && !fs.readFileSync("src/a.ts", "utf8").includes("ok = true")) process.exit(1);',
    ].join('\n') + '\n');
    write(r1, 'src/seed.ts', 'export const s = 0;\n');
    writeConfig(r1, {
      commands: {
        verify_cmd: { argv: [BUN, path.join(t1, 'rewrite-verify.mjs')] },
        smoke_cmd: { argv: [BUN, path.join(t1, 'smoke.mjs')] },
      },
    });
    commitAll(r1, 'base');
    git(r1, ['checkout', '-q', '-b', 'trunk']);
    write(r1, 'src/a.ts', 'export const ok = false;\n');
    commitAll(r1, 'trunk');
    git(r1, ['checkout', '-q', 'main']);
    const dirtyRes = runPort(r1, s1, VERIFY_ARGS);
    expect(dirtyRes.status).toBe(1);
    expect(dirtyRes.json().result!.slices.every((s: any) => s.ready_to_cut === false)).toBe(true);

    // Stale untracked build output from failed attempt is cleaned before retry, while setup_cmd output stays
    const { repo: r2, state: s2, tools: t2 } = newRepo();
    fs.writeFileSync(path.join(t2, 'setup.mjs'), [
      'const fs = require("fs");',
      'fs.mkdirSync("deps_cache", { recursive: true });',
      'fs.writeFileSync("deps_cache/ready.txt", "ok");',
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(t2, 'build-and-check.mjs'), [
      'const fs = require("fs");',
      'if (!fs.existsSync("deps_cache/ready.txt")) { console.error("missing setup deps"); process.exit(1); }',
      'if (fs.existsSync("src/b.mod")) { fs.mkdirSync("dist", { recursive: true }); fs.writeFileSync("dist/b.js", "compiled"); }',
      'if (fs.existsSync("src/b.mod") && !fs.existsSync("src/c.mod")) { console.error("src/b.mod:1:1: needs ./c.mod"); process.exit(1); }',
      'if (fs.existsSync("src/a.mod") && !fs.existsSync("dist/b.js")) { console.error("src/a.mod:1:1: missing compiled ./b.mod"); process.exit(1); }',
    ].join('\n') + '\n');
    write(r2, '.gitignore', 'dist/\ndeps_cache/\n');
    writeConfig(r2, {
      limits: { cap_source_lines: 4 },
      member_map: [
        { id: 'a', paths: ['src/a.mod'] },
        { id: 'b', paths: ['src/b.mod'] },
        { id: 'c', paths: ['src/c.mod'] },
      ],
      commands: {
        setup_cmd: { argv: [BUN, path.join(t2, 'setup.mjs')] },
        verify_cmd: { argv: [BUN, path.join(t2, 'build-and-check.mjs')] },
      },
    });
    commitAll(r2, 'base');
    git(r2, ['checkout', '-q', '-b', 'trunk']);
    write(r2, 'src/a.mod', 'def a_1\ndef a_2\n');
    write(r2, 'src/b.mod', 'def b_1\ndef b_2\n');
    write(r2, 'src/c.mod', 'def c_1\ndef c_2\ndef c_3\n');
    commitAll(r2, 'trunk');
    git(r2, ['checkout', '-q', 'main']);
    // Slice 1 starts with [a, b] (4L); b writes dist/b.js then fails needing c; b defers.
    // On retry of slice 1 with [a] alone, dist/b.js MUST be cleaned so a cannot falsely pass before b!
    const cleanRes = runPort(r2, s2, VERIFY_ARGS);
    expect(cleanRes.status).toBe(0);
    const ordered = cleanRes.json().result!.slices.map((s: any) => s.files);
    const idxOf = (f: string) => ordered.findIndex((fsList: string[]) => fsList.includes(f));
    expect(idxOf('src/c.mod')).toBeLessThanOrEqual(idxOf('src/b.mod'));
    expect(idxOf('src/b.mod')).toBeLessThanOrEqual(idxOf('src/a.mod'));
  });

  test('spillOverflow keeps whole co_land bundle together when tail covers the full slice', () => {
    const slices: WorkSlice[] = [{
      origin: null,
      strict: false,
      items: [
        { key: 'src/a.ts', path: 'src/a.ts', kind: 'file', lines: 6, excluded: 0, strict: false, strictReasons: [], group: 1, deferrals: 0 },
        { key: 'src/b.ts', path: 'src/b.ts', kind: 'file', lines: 6, excluded: 0, strict: false, strictReasons: [], deferrals: 0 },
        { key: 'src/c.ts', path: 'src/c.ts', kind: 'file', lines: 3, excluded: 0, strict: false, strictReasons: [], group: 1, deferrals: 0 },
      ],
    }];
    spillOverflow(slices, 0, 10);
    expect(slices.map((s) => s.items.map((it) => it.key))).toEqual([['src/a.ts', 'src/c.ts'], ['src/b.ts']]);
  });

  test('gaps --approved-label revokes allowance after an intervening unlabeled revert', () => {
    const { repo, state, tools } = newRepo();
    fs.writeFileSync(path.join(tools, 'scan.mjs'), [
      'const fs = require("fs"); const path = require("path");',
      'const target = process.argv[2];',
      'const text = fs.readFileSync(path.join(target, "src/a.ts"), "utf8");',
      'if (text.includes("legacyCall()")) console.log("src/a.ts:1\tfn\tlegacyCall");',
    ].join('\n') + '\n');
    write(repo, 'src/a.ts', 'export function fn() { return 1; }\n');
    write(repo, '.gstack/gaps.tsv', 'path\tsymbol\tmember\tcallee\tsite_id\tcount\tstatus\treason\n');
    writeConfig(repo, {
      commands: { gap_cmd: { argv: [BUN, path.join(tools, 'scan.mjs'), '{target}'] } },
      gaps: { baseline_file: '.gstack/gaps.tsv', accept_known_gap_rows: 'label', accept_label: 'allow-gap' },
    });
    const baseSha = commitAll(repo, 'base');
    write(repo, 'src/a.ts', 'export function fn() { return legacyCall(); }\n');
    write(repo, '.gstack/gaps.tsv', 'path\tsymbol\tmember\tcallee\tsite_id\tcount\tstatus\treason\nsrc/a.ts\tfn\t\tlegacyCall\t\t1\tknown-gap\tapproved temporary call during staged rollout\n');
    const c1 = commitAll(repo, 'labeled add');
    write(repo, 'src/a.ts', 'export function fn() { return 1; }\n');
    write(repo, '.gstack/gaps.tsv', 'path\tsymbol\tmember\tcallee\tsite_id\tcount\tstatus\treason\n');
    commitAll(repo, 'unlabeled revert');
    write(repo, 'src/a.ts', 'export function fn() { return legacyCall(); }\n');
    write(repo, '.gstack/gaps.tsv', 'path\tsymbol\tmember\tcallee\tsite_id\tcount\tstatus\treason\nsrc/a.ts\tfn\t\tlegacyCall\t\t1\tknown-gap\tunlabeled reintroduction after revert\n');
    const c3 = commitAll(repo, 'unlabeled re-add');
    // c1 alone with its scoped approval passes
    const c1Run = runPort(repo, state, ['gaps', '--base', baseSha, '--override-base', '--head', c1, '--approved-label', 'allow-gap=' + baseSha + '..' + c1, '--allow-repo-commands', '--json']);
    expect(c1Run.status).toBe(0);
    // c3 cannot spend c1's revoked approval (on-chain)
    const c3Run = runPort(repo, state, ['gaps', '--base', baseSha, '--override-base', '--head', c3, '--approved-label', 'allow-gap=' + baseSha + '..' + c1, '--allow-repo-commands', '--json']);
    expect(c3Run.status).toBe(1);
    expect(c3Run.json().error?.code).toBe('PORT_GAP_BASELINE_WEAKENED');

    // Off-chain squash PR approval (with @anchor or without) also cannot survive a later removal + unlabeled restore
    git(repo, ['checkout', '-q', '-b', 'pr-branch', baseSha]);
    write(repo, 'src/a.ts', 'export function fn() { return legacyCall(); }\n');
    write(repo, '.gstack/gaps.tsv', 'path\tsymbol\tmember\tcallee\tsite_id\tcount\tstatus\treason\nsrc/a.ts\tfn\t\tlegacyCall\t\t1\tknown-gap\tapproved temporary call during staged rollout\n');
    const prHead = commitAll(repo, 'off-chain pr branch');
    git(repo, ['checkout', '-q', 'main']);
    const offAnchored = runPort(repo, state, ['gaps', '--base', baseSha, '--override-base', '--head', c3, '--approved-label', 'allow-gap=' + baseSha + '..' + prHead + '@' + c1, '--allow-repo-commands', '--json']);
    expect(offAnchored.status).toBe(1);
    expect(offAnchored.json().error?.code).toBe('PORT_GAP_BASELINE_WEAKENED');
    const offUnanchored = runPort(repo, state, ['gaps', '--base', baseSha, '--override-base', '--head', c3, '--approved-label', 'allow-gap=' + baseSha + '..' + prHead, '--allow-repo-commands', '--json']);
    expect(offUnanchored.status).toBe(1);
    expect(offUnanchored.json().error?.code).toBe('PORT_GAP_BASELINE_WEAKENED');
  });

  test('parity tolerances treat * as array indices only, and init-baseline preserves #-prefixed paths losslessly', () => {
    expect(() => validateTolerances([
      { name: 'arr', cases: ['c'], path: '/groups/0/*', abs: 1, reason: 'array element rounding' },
      { name: 'obj', cases: ['c'], path: '/groups/*/summary', abs: 1, reason: 'summary rounding' },
    ], 'fixture')).not.toThrow();
    expect(() => validateTolerances([
      { name: 'arr0', cases: ['c'], path: '/groups/0/*', abs: 1, reason: 'array element rounding' },
      { name: 'arr1', cases: ['c'], path: '/groups/*/1', abs: 1, reason: 'overlapping array index' },
    ], 'fixture')).toThrow();

    // #-prefixed path survives init-baseline -> commit -> rerun with zero regressions
    const { repo, state, tools } = newRepo();
    fs.writeFileSync(path.join(tools, 'scan.mjs'), [
      'const fs = require("fs"); const path = require("path");',
      'const target = process.argv[2];',
      'if (fs.existsSync(path.join(target, "#generated.ts"))) console.log(JSON.stringify({ path: "#generated.ts", symbol: "fn", member: "core", callee: "legacy", count: 1 }));',
    ].join('\n') + '\n');
    write(repo, '#generated.ts', 'export const g = 1;\n');
    writeConfig(repo, {
      commands: { gap_cmd: { argv: [BUN, path.join(tools, 'scan.mjs'), '{target}'] } },
      gaps: { baseline_file: '.gstack/gaps.tsv' },
    });
    commitAll(repo, 'base');
    const init = runPort(repo, state, ['gaps', '--trust', 'worktree', '--init-baseline', '--allow-repo-commands', '--json']);
    expect(init.status).toBe(0);
    commitAll(repo, 'commit baseline');
    const rerun = runPort(repo, state, ['gaps', '--trust', 'worktree', '--allow-repo-commands', '--json']);
    expect(rerun.status).toBe(0);
    expect(rerun.json().result!.regressions).toEqual([]);
  });

  test('Pass-1 Astra fixes: overlapping co_land union, chained land_after, status verify config drift, and trailing-space JSON gap paths', () => {
    // 1. Overlapping co_land groups [a,b] + [b,c] land all three in one slice at cap 3
    const makeSlices = (): WorkSlice[] => ['src/a.ts', 'src/b.ts', 'src/c.ts'].map((p) => ({
      origin: null,
      strict: false,
      items: [{ key: p, path: p, kind: 'file' as const, lines: 1, excluded: 0, strict: false, strictReasons: [], deferrals: 0 }],
    }));
    const coSlices = makeSlices();
    applyPlanHints(coSlices, { co_land: [['src/a.ts', 'src/b.ts'], ['src/b.ts', 'src/c.ts']] }, 3);
    const liveCo = coSlices.filter((s) => s.items.length > 0);
    expect(liveCo.length).toBe(1);
    expect(liveCo[0]!.items.map((it) => it.path).sort()).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);

    // 2. Chained land_after rules hold in both declaration orders
    for (const rules of [
      [{ path: 'src/a.ts', after: 'src/b.ts' }, { path: 'src/b.ts', after: 'src/c.ts' }],
      [{ path: 'src/b.ts', after: 'src/c.ts' }, { path: 'src/a.ts', after: 'src/b.ts' }],
    ]) {
      const chSlices = makeSlices();
      applyPlanHints(chSlices, { land_after: rules }, 3);
      const liveCh = chSlices.filter((s) => s.items.length > 0);
      const at = (p: string) => liveCh.findIndex((s) => s.items.some((it) => it.path === p));
      expect(at('src/a.ts')).toBeGreaterThanOrEqual(at('src/b.ts'));
      expect(at('src/b.ts')).toBeGreaterThanOrEqual(at('src/c.ts'));
    }

    // 3. Changing verify_cmd on base invalidates status --plan readiness even when merge_base/trunk_sha stay identical
    const { repo: rSt, state: sSt } = verifyRepo();
    const planFile = path.join(rSt, '..', path.basename(rSt) + '-cfg-drift.json');
    tempDirs.push(planFile);
    expect(runPort(rSt, sSt, [...VERIFY_ARGS, '--write', planFile]).status).toBe(0);
    const cfgPath = path.join(rSt, '.gstack/port.json');
    const cfgObj = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfgObj.commands.verify_cmd = { argv: [BUN, '-e', 'process.exit(0)'] };
    fs.writeFileSync(cfgPath, JSON.stringify(cfgObj, null, 2));
    const drifted = runPort(rSt, sSt, ['status', '--trust', 'worktree', '--open-source', 'none', '--plan', planFile, '--json']).json().result!;
    expect(drifted.plan_file.current).toBe(false);
    expect(drifted.slice_progress.every((s: any) => s.ready_to_cut === false)).toBe(true);
    expect(drifted.warnings.some((w: string) => w.includes('verification config'))).toBe(true);

    // 4. JSON scanner preserves trailing-space path distinct from trimmed path
    const { repo: rSp, state: sSp, tools: tSp } = newRepo();
    fs.writeFileSync(path.join(tSp, 'scan.mjs'), [
      'const fs = require("fs"); const path = require("path");',
      'const target = process.argv[2];',
      'for (const f of ["src/file.ts", "src/file.ts "]) {',
      '  if (fs.existsSync(path.join(target, f)) && fs.readFileSync(path.join(target, f), "utf8").includes("legacy()")) {',
      '    console.log(JSON.stringify({ path: f, symbol: "fn", member: "core", callee: "legacy", count: 1 }));',
      '  }',
      '}',
    ].join('\n') + '\n');
    write(rSp, 'src/file.ts', 'export const fn = () => legacy();\n');
    writeConfig(rSp, {
      commands: { gap_cmd: { argv: [BUN, path.join(tSp, 'scan.mjs'), '{target}'] } },
      gaps: { baseline_file: '.gstack/gaps.tsv' },
    });
    commitAll(rSp, 'base');
    expect(runPort(rSp, sSp, ['gaps', '--trust', 'worktree', '--init-baseline', '--allow-repo-commands', '--json']).status).toBe(0);
    commitAll(rSp, 'commit baseline');
    // Move the call to the distinct trailing-space file -> must fail as uncovered regression + stale original row
    write(rSp, 'src/file.ts', 'export const fn = () => 1;\n');
    write(rSp, 'src/file.ts ', 'export const fn = () => legacy();\n');
    commitAll(rSp, 'move call to trailing-space path');
    const movedGap = runPort(rSp, sSp, ['gaps', '--trust', 'worktree', '--allow-repo-commands', '--json']);
    expect(movedGap.status).toBe(1);
    expect(movedGap.json().error?.code).toBe('PORT_GAP_REGRESSION');
  });

  test('Pass-2 regressions: parity envelope stdout/stderr, audit collection/all-skipped, verify root-level path, and gap NUL identity', () => {
    // 1. Parity envelope (status.json) without stdout fails as PORT_PARITY_HARNESS_FAILED (never silent match)
    const { repo: rPar, state: sPar, tools: tPar } = newRepo();
    fs.writeFileSync(
      path.join(tPar, 'no-stdout.mjs'),
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        'const [arm, id, dir] = process.argv.slice(2);',
        "fs.writeFileSync(path.join(dir, 'product.log'), arm === 'reference' ? 'reference output\\n' : 'totally different port output\\n');",
        "if (id === 'missing-stderr') fs.writeFileSync(path.join(dir, 'stdout'), 'same\\n');",
        "fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ harness: 'ok', exit_code: 0 }));",
      ].join('\n') + '\n',
    );
    write(rPar, 'parity-cases.json', JSON.stringify({ schema_version: 1, cases: [{ id: 'missing-stdout' }] }));
    writeConfig(rPar, {
      arms: { reference_arm: 'reference', port_arms: ['port'] },
      parity: {
        arm_cmd: { argv: [BUN, path.join(tPar, 'no-stdout.mjs'), '{arm}', '{case}', '{artifact_dir}'] },
        cases_file: 'parity-cases.json',
      },
    });
    commitAll(rPar, 'base');
    const noStdoutRes = runPort(rPar, sPar, PARITY_ARGS);
    expect(noStdoutRes.status).toBe(3);
    expect(noStdoutRes.json().error?.code).toBe('PORT_PARITY_HARNESS_FAILED');
    expect(noStdoutRes.json().error?.detail).toContain('without stdout artifact');

    write(rPar, 'parity-cases.json', JSON.stringify({ schema_version: 1, cases: [{ id: 'missing-stderr', compare_stderr: true }] }));
    commitAll(rPar, 'require stderr');
    const noStderrRes = runPort(rPar, sPar, PARITY_ARGS);
    expect(noStderrRes.status).toBe(3);
    expect(noStderrRes.json().error?.code).toBe('PORT_PARITY_HARNESS_FAILED');
    expect(noStderrRes.json().error?.detail).toContain('without stderr artifact');

    // 2 & 3. Audit: pytest collection-time AssertionError with other items collected -> unbuildable (not caught);
    // all-skipped mutant run (exit 0) -> unbuildable (not survived)
    for (const mode of ['collect-assert', 'all-skipped'] as const) {
      const { repo: rAud, state: sAud, tools: tAud } = newRepo();
      write(rAud, 'src/mod.ts', 'export const calc = (n: number) => n + 1;\n');
      write(rAud, 'test/mod.parity.test.ts', 'export const ok = true;\n');
      fs.writeFileSync(
        path.join(tAud, 'mut-runner.mjs'),
        [
          "import fs from 'node:fs';",
          "const body = fs.readFileSync('src/mod.ts', 'utf8');",
          "if (body.includes('n + 1')) {",
          "  console.log('test/mod.parity.test.ts\\n=== 2 passed in 0.01s ===');",
          '  process.exit(0);',
          '}',
          "if (process.argv[2] === 'collect-assert') {",
          "  console.log('collected 2 items / 1 error\\nERROR collecting test/mod.parity.test.ts\\nAssertionError: import guard failed\\n=== 1 error in 0.01s ===');",
          '  process.exit(2);',
          '}',
          "console.log('test/mod.parity.test.ts\\n=== 1 skipped in 0.01s ===');",
          'process.exit(0);',
        ].join('\n') + '\n',
      );
      write(rAud, '.gstack/mutants.json', JSON.stringify({ mutants: [{ id: 'm1', file: 'src/mod.ts', find: 'n + 1', replace: 'n + 2' }] }));
      writeConfig(rAud, {
        arms: { reference_arm: 'reference', port_arms: ['port'] },
        paths: { port_paths: ['src/**'] },
        ci_parity: { globs: ['test/**/*.parity.test.ts'] },
        audit: { mutants_file: '.gstack/mutants.json' },
        commands: {
          parity_test_cmd: { argv: [BUN, path.join(tAud, 'mut-runner.mjs'), mode, '{files}'] },
        },
      });
      commitAll(rAud, 'base');
      const audRes = runPort(rAud, sAud, ['audit', '--trust', 'worktree', '--allow-repo-commands', '--json']);
      expect(audRes.status).toBe(4);
      expect(audRes.json().result!.unbuildable).toBe(1);
      expect(audRes.json().result!.caught).toBe(0);
      expect(audRes.json().result!.survived).toBe(0);
    }

    // 4. verify_scope: port_paths does not ignore unchanged root-level source file when an out-of-scope file also errors
    const { repo: rVer, state: sVer, tools: tVer } = newRepo();
    write(rVer, 'index.ts', 'export const rootBroken = 1;\n');
    write(rVer, 'tests/helper.ts', 'export const h = 1;\n');
    write(rVer, 'src/a.ts', 'export const a = 1;\n');
    fs.writeFileSync(
      path.join(tVer, 'verify-root.mjs'),
      [
        "import fs from 'node:fs';",
        "if (fs.existsSync('src/a.ts') && fs.readFileSync('src/a.ts', 'utf8').includes('a = 2')) {",
        "  console.error('index.ts(1,14): error TS2322: bad root type');",
        "  console.error('tests/helper.ts(1,14): error TS2322: out of scope');",
        '  process.exit(1);',
        '}',
        'process.exit(0);',
      ].join('\n') + '\n',
    );
    writeConfig(rVer, {
      trunk_branch: 'trunk',
      paths: { port_paths: ['index.ts', 'src/**'] },
      commands: {
        verify_cmd: { argv: [BUN, path.join(tVer, 'verify-root.mjs')] },
        verify_scope: 'port_paths',
      },
    });
    commitAll(rVer, 'base');
    git(rVer, ['checkout', '-b', 'trunk']);
    write(rVer, 'src/a.ts', 'export const a = 2;\n');
    commitAll(rVer, 'trunk change');
    git(rVer, ['checkout', 'main']);
    const verRes = runPort(rVer, sVer, VERIFY_ARGS);
    expect(verRes.status).toBe(1);
    expect(verRes.json().result!.plan_status).toBe('partial');

    // 5. Gaps identity() does not collide on embedded NUL in JSONL fields
    const { repo: rNul, state: sNul, tools: tNul } = newRepo();
    fs.writeFileSync(
      path.join(tNul, 'nul-scan.mjs'),
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        'const target = process.argv[2];',
        "const mode = fs.readFileSync(path.join(target, 'src/mode.txt'), 'utf8').trim();",
        "if (mode === 'base') {",
        "  console.log(JSON.stringify({ path: 'src/a.ts', symbol: 'fn\\u0000x', member: '', callee: 'c', count: 1 }));",
        '} else {',
        "  console.log(JSON.stringify({ path: 'src/a.ts', symbol: 'fn', member: 'x', callee: 'c', count: 1 }));",
        '}',
      ].join('\n') + '\n',
    );
    write(rNul, 'src/mode.txt', 'base\n');
    writeConfig(rNul, {
      commands: { gap_cmd: { argv: [BUN, path.join(tNul, 'nul-scan.mjs'), '{target}'] } },
      gaps: { baseline_file: '.gstack/gaps.tsv' },
    });
    commitAll(rNul, 'base');
    expect(runPort(rNul, sNul, ['gaps', '--trust', 'worktree', '--init-baseline', '--allow-repo-commands', '--json']).status).toBe(0);
    commitAll(rNul, 'commit baseline');
    write(rNul, 'src/mode.txt', 'head\n');
    commitAll(rNul, 'head');
    const nulGap = runPort(rNul, sNul, ['gaps', '--trust', 'worktree', '--allow-repo-commands', '--json']);
    expect(nulGap.status).toBe(1);
    expect(nulGap.json().error?.code).toBe('PORT_GAP_REGRESSION');
  });
});

describe('verify deferral progress, bounded partial plans, and file_parts ordering', () => {
  test('mutually-failing items terminate in O(n) as unpassable instead of exhausting max-verify-runs, while parked passable items unpark on progress', () => {
    // 1. Two mutually-failing items at cap 3 terminate cleanly instead of ping-ponging to 400 runs
    const { repo, state } = newRepo();
    write(repo, 'src/base.ts', 'export const base = 1;\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 3 },
      commands: {
        verify_cmd: { argv: ['sh', '-c', 'true'] },
        smoke_cmd: { argv: ['sh', '-c', 'test ! -e src/newb.ts && test ! -e src/newc.ts'] },
      },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/newa.ts', 'export const a1 = 1;\nexport const a2 = 2;\nexport const a3 = 3;\n');
    write(repo, 'src/newb.ts', 'export const b1 = 1;\nexport const b2 = 2;\nexport const b3 = 3;\n');
    write(repo, 'src/newc.ts', 'export const c1 = 1;\nexport const c2 = 2;\nexport const c3 = 3;\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const out = path.join(makeTempDir('gstack-port-unpassable-'), 'plan.json');
    const r = runPort(repo, state, [...VERIFY_ARGS, '--cap', '3', '--write', out]);
    expect(r.status).toBe(1);
    const body = r.json() as any;
    expect(body.error?.code).toBe('PORT_SLICE_VERIFY_FAILED');
    expect(body.error?.detail).toContain('pass verification in no order');
    expect(body.error?.detail).not.toContain('--max-verify-runs');
    expect(body.result.verify.runs).toBeLessThan(20);
    expect(body.result.verify.verified_slices).toBe(1);
    expect(body.result.verify.total_slices).toBe(3);
    expect(body.result.verify.first_unverified_slice).toBe('slice-02');
    expect([...body.result.verify.unrepaired.items].sort()).toEqual(['src/newb.ts', 'src/newc.ts']);
    expect(body.result.slices.every((s: any) => s.source_lines <= 3)).toBe(true);
    expect(body.result.slices[0].files).toEqual(['src/newa.ts']);
    expect(body.result.slices[0].verification).toBe('verified');
    expect(body.result.slices.slice(1).every((s: any) => s.verification === 'unverified' && s.ready_to_cut === false)).toBe(true);

    // 2. Reverse-ordered passable chain + one unpassable item: parked items unpark once prerequisite passes
    const { repo: rChain, state: sChain } = newRepo();
    write(rChain, 'src/base.ts', 'export const base = 1;\n');
    writeConfig(rChain, {
      limits: { cap_source_lines: 3 },
      commands: {
        verify_cmd: {
          argv: [
            'sh',
            '-c',
            'test ! -e src/zbad.ts && (! test -e src/a3.ts || test -e src/b2.ts) && (! test -e src/b2.ts || test -e src/c1.ts)',
          ],
        },
      },
    });
    commitAll(rChain, 'base');
    git(rChain, ['checkout', '-q', '-b', 'trunk']);
    write(rChain, 'src/a3.ts', 'export const a1 = 1;\nexport const a2 = 2;\nexport const a3 = 3;\n');
    write(rChain, 'src/b2.ts', 'export const b1 = 1;\nexport const b2 = 2;\nexport const b3 = 3;\n');
    write(rChain, 'src/c1.ts', 'export const c1 = 1;\nexport const c2 = 2;\nexport const c3 = 3;\n');
    write(rChain, 'src/zbad.ts', 'export const z1 = 1;\nexport const z2 = 2;\nexport const z3 = 3;\n');
    commitAll(rChain, 'trunk');
    git(rChain, ['checkout', '-q', 'main']);

    const cr = runPort(rChain, sChain, [...VERIFY_ARGS, '--cap', '3']);
    expect(cr.status).toBe(1);
    const cbody = cr.json() as any;
    expect(cbody.error?.detail).toContain('pass verification in no order');
    expect(cbody.result.verify.verified_slices).toBe(3);
    expect(cbody.result.verify.total_slices).toBe(4);
    expect(cbody.result.verify.unrepaired.items).toEqual(['src/zbad.ts']);
    expect(cbody.result.slices.slice(0, 3).map((s: any) => s.files)).toEqual([['src/c1.ts'], ['src/b2.ts'], ['src/a3.ts']]);
    expect(cbody.result.slices.every((s: any) => s.source_lines <= 3)).toBe(true);
  });

  test('stopped verify run packs deferred unverified slices within cap, resumes cleanly, and status --plan warns on over-cap slices', () => {
    const { repo, state } = newRepo();
    write(repo, 'src/base.ts', 'export const base = 1;\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 6 },
      commands: {
        verify_cmd: { argv: ['sh', '-c', 'test ! -e src/f1.ts && test ! -e src/f2.ts'] },
      },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    for (let i = 1; i <= 6; i++) {
      write(repo, 'src/f' + i + '.ts', 'export const a' + i + ' = 1;\nexport const b' + i + ' = 2;\nexport const c' + i + ' = 3;\n');
    }
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const workDir = makeTempDir('gstack-port-overcap-');
    const planPath = path.join(workDir, 'plan.json');
    const r = runPort(repo, state, [...VERIFY_ARGS, '--cap', '6', '--max-verify-runs', '3', '--write', planPath]);
    expect(r.status).toBe(1);
    const body = r.json() as any;
    const diskPlan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
    for (const plan of [body.result, diskPlan]) {
      expect(plan.plan_status).toBe('partial');
      expect(plan.slices.every((s: any) => s.source_lines <= 6)).toBe(true);
      expect(plan.slices.flatMap((s: any) => s.files).sort()).toEqual([
        'src/f1.ts', 'src/f2.ts', 'src/f3.ts', 'src/f4.ts', 'src/f5.ts', 'src/f6.ts',
      ]);
    }

    // Partial bounded plan reloads cleanly with --verify-resume (no inventory or ordering error)
    const resumed = runPort(repo, state, [...VERIFY_ARGS, '--cap', '6', '--verify-resume', planPath]);
    expect(resumed.status).toBe(1);
    const rbody = resumed.json() as any;
    expect(rbody.error?.code).toBe('PORT_SLICE_VERIFY_FAILED');
    expect(rbody.error?.detail).toContain('pass verification in no order');
    expect(rbody.result.verify.verified_slices).toBe(2);
    expect(rbody.result.slices.every((s: any) => s.source_lines <= 6)).toBe(true);

    // status --plan has no over-cap warning on the clean bounded plan
    const cleanStatus = runPort(repo, state, ['status', '--trust', 'worktree', '--open-source', 'none', '--plan', planPath, '--json']).json().result as any;
    expect(cleanStatus.plan_file.over_cap_slices).toBeUndefined();
    expect(cleanStatus.warnings.some((w: string) => w.includes('over cap'))).toBe(false);

    // Synthetic over-cap plan (forged verified) triggers explicit status --plan warnings and refuses ready_to_cut
    const overCapPath = path.join(workDir, 'overcap.json');
    const mergedSlice = {
      ...diskPlan.slices[2],
      files: [...diskPlan.slices[2].files, ...diskPlan.slices[3].files].sort(),
      source_lines: diskPlan.slices[2].source_lines + diskPlan.slices[3].source_lines,
      verification: 'verified',
      ready_to_cut: true,
    };
    const forgedPlan = {
      ...diskPlan,
      slices: [
        { ...diskPlan.slices[0], verification: 'verified', ready_to_cut: true },
        { ...diskPlan.slices[1], verification: 'verified', ready_to_cut: true },
        mergedSlice,
      ],
    };
    fs.writeFileSync(overCapPath, JSON.stringify(forgedPlan, null, 2));
    const overJson = runPort(repo, state, ['status', '--trust', 'worktree', '--open-source', 'none', '--plan', overCapPath, '--json']).json().result as any;
    expect(overJson.overall_status).toBe('warn');
    expect(overJson.plan_file.over_cap_slices).toEqual([mergedSlice.id]);
    expect(overJson.plan_file.verified_slices).toBe(2);
    expect(overJson.plan_file.first_unverified_slice).toBe(mergedSlice.id);
    expect(overJson.slice_progress[2]).toMatchObject({ id: mergedSlice.id, verification: 'unverified', ready_to_cut: false });
    expect(overJson.warnings.some((w: string) => w.includes('over cap 6') && w.includes(mergedSlice.id + ' (9 > 6)'))).toBe(true);
    const overText = runPort(repo, state, ['status', '--trust', 'worktree', '--open-source', 'none', '--plan', overCapPath]);
    expect(overText.stdout).toContain('over_cap=' + mergedSlice.id);
    expect(overText.stdout).toContain('over cap 6');
    const strictFail = runPort(repo, state, ['status', '--trust', 'worktree', '--open-source', 'none', '--plan', overCapPath, '--strict-warnings', '--json']);
    expect(strictFail.status).toBe(1);
    expect(strictFail.json().error?.code).toBe('PORT_STATUS_WARN');
  });

  test('repair keeps file_parts in ascending part_index order so emitted cut recipes git-apply cleanly and --verify-resume round-trips', () => {
    const { repo, state } = newRepo();
    write(repo, 'src/hub.ts', 'export interface Hub {\n  base(): void;\n}\n');
    write(repo, 'src/impl.ts', 'import type { Hub } from "./hub";\n\nexport class Impl implements Hub {\n  base(): void {}\n}\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 15 },
      commands: {
        verify_cmd: {
          argv: ['sh', '-c', 'if grep -q "m1(" src/impl.ts && ! grep -q "m3(" src/impl.ts; then echo "src/impl.ts(1,1): error incomplete impl"; exit 1; fi'],
        },
      },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(
      repo,
      'src/hub.ts',
      ['export interface Row { id: number; }', 'export interface Hub {', '  base(): void;', '  m1(): Row;', '  m2(): Row;', '  m3(): Row;', '}'].join('\n') + '\n',
    );
    write(
      repo,
      'src/impl.ts',
      [
        'import type { Hub, Row } from "./hub";',
        '',
        'export class Impl implements Hub {',
        '  base(): void {}',
        '  m1(): Row {',
        '    const a0 = 0;',
        '    const a1 = 1;',
        '    return { id: a0 + a1 };',
        '  }',
        '  m2(): Row {',
        '    return { id: 2 };',
        '  }',
        '  m3(): Row {',
        '    return { id: 3 };',
        '  }',
        '}',
      ].join('\n') + '\n',
    );
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const workDir = makeTempDir('gstack-port-parts-order-');
    const planPath = path.join(workDir, 'plan.json');
    const r = runPort(repo, state, [...VERIFY_ARGS, '--cap', '15', '--write', planPath]);
    expect(r.status).toBe(0);
    const plan = r.json().result!;
    expect(plan.plan_status).toBe('verified');
    expect(plan.slices).toHaveLength(2);
    expect(plan.slices.every((s: any) => s.verification === 'verified' && s.ready_to_cut === true && s.source_lines <= 15)).toBe(true);

    // slice-02 holds both parts of src/impl.ts in strictly ascending part_index order
    const implParts = (plan.slices[1].file_parts ?? []).filter((p: any) => p.path === 'src/impl.ts');
    expect(implParts.map((p: any) => p.part_index)).toEqual([1, 2]);
    expect(implParts.map((p: any) => p.part_id)).toEqual(['src/impl.ts#part-1', 'src/impl.ts#part-final']);

    // Every emitted slice cut recipe applies cleanly via git apply and matches trunk byte-for-byte
    const wt = path.join(workDir, 'cut-wt');
    git(workDir, ['clone', '-q', '-c', 'core.autocrlf=false', repo, wt]);
    git(wt, ['checkout', '-q', '--detach', plan.merge_base]);
    for (const s of plan.slices) {
      for (const f of s.files) git(wt, ['checkout', plan.trunk_sha, '--', f]);
      for (const d of s.deleted_files) git(wt, ['rm', '-q', '-f', '--ignore-unmatch', '--', d]);
      for (const p of s.file_parts ?? []) {
        const applied = spawnSync('git', ['apply', '--index', '-'], { cwd: wt, input: p.patch, encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...GIT_ID } });
        expect({ slice: s.id, part: p.part_id, status: applied.status, stderr: applied.stderr }).toEqual({ slice: s.id, part: p.part_id, status: 0, stderr: '' });
      }
    }
    expect(git(wt, ['diff', '--cached', '--name-only', plan.trunk_sha, '--', 'src'])).toBe('');

    // --verify-resume cleanly reloads and reuses the saved plan with 0 verify runs
    const resumed = runPort(repo, state, [...VERIFY_ARGS, '--cap', '15', '--verify-resume', planPath]);
    expect(resumed.status).toBe(0);
    expect(resumed.stderr).toContain('resumed 2 already verified slice(s)');
    expect(resumed.json().result!.verify.runs).toBe(0);

    // status --plan flags tampered out-of-order file_parts and strips verified/ready_to_cut
    const badPartsPath = path.join(workDir, 'bad-parts.json');
    const diskPlan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
    diskPlan.slices[1].file_parts = [...diskPlan.slices[1].file_parts].reverse();
    fs.writeFileSync(badPartsPath, JSON.stringify(diskPlan, null, 2));
    const badStatus = runPort(repo, state, ['status', '--trust', 'worktree', '--open-source', 'none', '--plan', badPartsPath, '--json']).json().result as any;
    expect(badStatus.overall_status).toBe('warn');
    expect(badStatus.warnings.some((w: string) => w.includes('out-of-order file_parts') && w.includes('src/impl.ts'))).toBe(true);
    expect(badStatus.slice_progress[1]).toMatchObject({ id: 'slice-02', verification: 'unverified', ready_to_cut: false });
  });

  test('canonicalizeSliceItemParts, placeAtFront, spillOverflow, and applyPlanHints keep multi-part chains in ascending order', () => {
    const mkPart = (p: string, idx: number, total: number, lines: number) => ({
      key: p + '#part-' + idx,
      path: p,
      kind: 'part' as const,
      part: { path: p, part_id: p + (idx === total ? '#part-final' : '#part-' + idx), part_index: idx, total_parts: total, lines, members: [], ranges: [], patch: '' },
      lines,
      excluded: 0,
      strict: false,
      strictReasons: [],
      deferrals: 0,
    });
    const p1 = mkPart('src/a.ts', 1, 3, 4);
    const p2 = mkPart('src/a.ts', 2, 3, 4);
    const p3 = mkPart('src/a.ts', 3, 3, 4);
    const other = { key: 'src/b.ts', path: 'src/b.ts', kind: 'file' as const, lines: 2, excluded: 0, strict: false, strictReasons: [], deferrals: 0 };

    // Out-of-order slice canonicalizes before spilling so cap 6 never falsely throws PORT_SLICE_OVERSIZED
    const slices: WorkSlice[] = [{ origin: null, strict: false, items: [p3, other, p1, p2] }];
    canonicalizeSliceItemParts(slices[0]!.items);
    expect(slices[0]!.items.map((it) => it.key)).toEqual(['src/a.ts#part-1', 'src/b.ts', 'src/a.ts#part-2', 'src/a.ts#part-3']);
    spillOverflow(slices, 0, 6);
    expect(slices.map((s) => s.items.map((it) => it.key))).toEqual([
      ['src/a.ts#part-1', 'src/b.ts'],
      ['src/a.ts#part-2'],
      ['src/a.ts#part-3'],
    ]);

    // placeAtFront canonicalizes when prepending a later part ahead of an earlier one
    placeAtFront(slices, 0, [mkPart('src/a.ts', 2, 2, 1)]);
    expect(slices[0]!.items.filter((it) => it.path === 'src/a.ts').map((it) => it.part!.part_index)).toEqual([1, 2]);

    // co_land across 3 slices keeps 3 parts in ascending order (1, 2, 3) rather than reversing via unshift
    const hintSlices: WorkSlice[] = [
      { origin: null, strict: false, items: [mkPart('src/a.ts', 1, 3, 2)] },
      { origin: null, strict: false, items: [mkPart('src/a.ts', 2, 3, 2)] },
      { origin: null, strict: false, items: [mkPart('src/a.ts', 3, 3, 2)] },
    ];
    applyPlanHints(hintSlices, { co_land: [['src/a.ts']] }, 10);
    const nonEmpty = hintSlices.filter((s) => s.items.length > 0);
    expect(nonEmpty).toHaveLength(1);
    expect(nonEmpty[0]!.items.map((it) => it.part!.part_index)).toEqual([1, 2, 3]);
  });

  test('joint SCC split shrinks target when first pack collapses to one batch, and plan --write leaves no file on over-cap failure', () => {
    const { repo, state } = newRepo();
    write(repo, 'src/base.ts', 'export const base = 1;\n');
    writeConfig(repo, { limits: { cap_source_lines: 5000 } });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(
      repo,
      'src/alpha.ts',
      [
        "import { betaA, betaB } from './beta';",
        'export function alphaA(): number { return 1; }',
        'export function alphaB(): number { return betaA() + 1; }',
        'export function alphaC(): number { return betaB() + 1; }',
        'export const alphaD = alphaA();',
      ].join('\n') + '\n',
    );
    write(
      repo,
      'src/beta.ts',
      [
        "import { alphaA, alphaB } from './alpha';",
        'export function betaA(): number { return 2; }',
        'export function betaB(): number { return alphaA() + 2; }',
        'export function betaC(): number { return alphaB() + 2; }',
        'export const betaD = betaA();',
      ].join('\n') + '\n',
    );
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    for (const cap of [7, 8, 9, 10]) {
      const r = runPort(repo, state, ['plan', '--trust', 'worktree', '--cap', String(cap), '--json']);
      const body = r.json() as any;
      expect({ cap, status: r.status, ok: body.ok }).toEqual({ cap, status: 0, ok: true });
      expect(body.result.slices.every((s: any) => s.source_lines <= cap)).toBe(true);
    }

    // Irreducible over-cap SCC fails with PORT_SLICE_SCC_OVERSIZED and --write leaves no file on disk
    const { repo: rBig, state: sBig } = newRepo();
    write(rBig, 'src/base.ts', 'export const base = 1;\n');
    writeConfig(rBig, { limits: { cap_source_lines: 5000 } });
    commitAll(rBig, 'base');
    git(rBig, ['checkout', '-q', '-b', 'trunk']);
    write(
      rBig,
      'src/a.ts',
      [
        "import { b } from './b';",
        'export function a(x: number): number {',
        '  const v1 = x + 1;',
        '  const v2 = v1 + 2;',
        '  return x > 0 ? b(v2 - 1) : v2;',
        '}',
      ].join('\n') + '\n',
    );
    write(
      rBig,
      'src/b.ts',
      [
        "import { a } from './a';",
        'export function b(x: number): number {',
        '  const v1 = x + 1;',
        '  const v2 = v1 + 2;',
        '  return x > 0 ? a(v2 - 1) : v2;',
        '}',
      ].join('\n') + '\n',
    );
    commitAll(rBig, 'trunk');
    git(rBig, ['checkout', '-q', 'main']);

    const outDir = makeTempDir('gstack-port-no-overcap-write-');
    const outPath = path.join(outDir, 'overcap-plan.json');
    const failRes = runPort(rBig, sBig, ['plan', '--trust', 'worktree', '--cap', '8', '--write', outPath, '--json']);
    const failBody = failRes.json() as any;
    expect(failRes.status).toBe(1);
    expect(failBody.ok).toBe(false);
    expect(failBody.error?.code).toBe('PORT_SLICE_SCC_OVERSIZED');
    expect(failBody.result?.written_path).toBeUndefined();
    expect(fs.existsSync(outPath)).toBe(false);
  });

  test('status --cap matches plans created with plan --cap and cap mismatch recommends --cap instead of --override-base', () => {
    const { repo, state } = newRepo();
    write(repo, 'src/base.ts', 'export const base = 1;\n');
    writeConfig(repo, { limits: { cap_source_lines: 5000 } });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/f1.ts', 'export const a1 = 1;\nexport const a2 = 2;\nexport const a3 = 3;\n');
    write(repo, 'src/f2.ts', 'export const b1 = 1;\nexport const b2 = 2;\nexport const b3 = 3;\n');
    write(repo, 'src/f3.ts', 'export const c1 = 1;\nexport const c2 = 2;\nexport const c3 = 3;\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const outDir = makeTempDir('gstack-port-status-cap-');
    const planPath = path.join(outDir, 'p3.json');
    const planRes = runPort(repo, state, ['plan', '--trust', 'worktree', '--cap', '3', '--write', planPath, '--json']);
    expect(planRes.status).toBe(0);
    expect(planRes.json().result!.slices).toHaveLength(3);

    const okStatus = runPort(repo, state, ['status', '--trust', 'worktree', '--open-source', 'none', '--cap', '3', '--plan', planPath, '--json']);
    expect(okStatus.status).toBe(0);
    const okBody = okStatus.json() as any;
    expect(okBody.ok).toBe(true);
    expect(okBody.result.plan_source).toBe('plan_file');
    expect(okBody.result.slices_planned).toBe(3);

    const mismatchJson = runPort(repo, state, ['status', '--trust', 'worktree', '--open-source', 'none', '--plan', planPath, '--json']);
    expect(mismatchJson.status).toBe(2);
    const misBody = mismatchJson.json() as any;
    expect(misBody.error?.code).toBe('PORT_USAGE');
    expect(misBody.error?.fix).toContain('--cap 3');
    expect(misBody.error?.fix).not.toContain('--override-base');

    const mismatchText = runPort(repo, state, ['status', '--trust', 'worktree', '--open-source', 'none', '--plan', planPath]);
    expect(mismatchText.status).toBe(2);
    expect(mismatchText.stderr).toContain('--cap 3');
    expect(mismatchText.stderr).not.toContain('--override-base');

    const staticCap = runPort(repo, state, ['status', '--trust', 'worktree', '--open-source', 'none', '--cap', '3', '--json']);
    expect(staticCap.status).toBe(0);
    expect(staticCap.json().result!.slices_planned).toBe(3);

    const badCap = runPort(repo, state, ['status', '--trust', 'worktree', '--open-source', 'none', '--cap', '0', '--json']);
    expect(badCap.status).toBe(2);
    expect(badCap.json().error?.code).toBe('PORT_USAGE');
  });

  test('plan --verify warns on compile-only verify_cmd unless tests run or verify_skips_tests opts out', () => {
    // 1. Unit matrix: compile-only commands trigger PORT_VERIFY_NO_TESTS
    const compileOnlyCases: string[][] = [
      ['tsc', '--noEmit'],
      ['bunx', 'tsc', '--noEmit', '--pretty', 'false'],
      ['npx', 'tsc', '--noEmit'],
      ['bun', 'run', 'typecheck'],
      ['bun', '--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', 'run', 'typecheck:test'],
      ['npm', 'run', 'typecheck'],
      ['cargo', 'check'],
      ['cargo', 'clippy', '--all-targets'],
      ['cargo', 'test', '--no-run'],
      ['go', 'vet', './...'],
      ['go', 'build', './...'],
      ['mypy', 'src'],
      ['pyright'],
      ['eslint', '.'],
      ['biome', 'check', '.'],
      ['sh', '-c', 'bunx tsc --noEmit'],
      ['bash', '-lc', 'set -e && cd pkg && NODE_OPTIONS=--max-old-space-size=4096 bunx tsc --noEmit && cargo check'],
    ];
    for (const argv of compileOnlyCases) {
      expect(isCompileOnlyCommand({ argv })).toBe(true);
      const warns = checkVerifyCommandWarnings({ verify_cmd: { argv } });
      expect(warns).toHaveLength(1);
      expect(warns[0]!.code).toBe(VERIFY_NO_TESTS_CODE);
      expect(warns[0]!.message).toContain('verify_skips_tests');
    }

    // Compile-only verify_cmd + non-test smoke_cmd still warns
    const nonTestSmoke = checkVerifyCommandWarnings({
      verify_cmd: { argv: ['bunx', 'tsc', '--noEmit'] },
      smoke_cmd: { argv: ['bun', 'run', 'src/cli.ts', '--version'] },
    });
    expect(nonTestSmoke).toHaveLength(1);
    expect(nonTestSmoke[0]!.code).toBe(VERIFY_NO_TESTS_CODE);

    // 2. Unit matrix: test-running verify_cmd or smoke_cmd does NOT trigger the warning
    const testCases: string[][] = [
      ['bun', 'test'],
      ['sh', '-c', 'tsc --noEmit && bun test'],
      ['sh', '-c', 'bunx tsc --noEmit --pretty false && bun test'],
      ['pytest'],
      ['cargo', 'test'],
      ['go', 'test', './...'],
      ['npm', 'test'],
      ['npm', 'run', 'test:parity'],
    ];
    for (const argv of testCases) {
      expect(isCompileOnlyCommand({ argv })).toBe(false);
      expect(commandRunsTests({ argv })).toBe(true);
      expect(checkVerifyCommandWarnings({ verify_cmd: { argv } })).toEqual([]);
    }
    for (const smokeArgv of [['bun', 'test'], ['sh', '-c', 'bun test tests/parity'], ['pytest'], ['cargo', 'test']]) {
      expect(checkVerifyCommandWarnings({
        verify_cmd: { argv: ['bunx', 'tsc', '--noEmit'] },
        smoke_cmd: { argv: smokeArgv },
      })).toEqual([]);
    }

    // 3. Explicit opt-out suppresses the warning
    expect(checkVerifyCommandWarnings({
      verify_cmd: { argv: ['tsc', '--noEmit'] },
      verify_skips_tests: true,
    })).toEqual([]);

    // 4. Config schema advertises commands.verify_skips_tests as boolean
    const { repo, state, tools } = newRepo();
    const schemaRes = runPort(repo, state, ['schema', '--kind', 'config']);
    expect(schemaRes.status).toBe(0);
    const schemaJson = JSON.parse(schemaRes.stdout) as any;
    expect(schemaJson.properties.commands.properties.verify_skips_tests).toEqual({ type: 'boolean' });

    // 5. End-to-end CLI tests with fake bin stubs on PATH so commands run deterministically
    const binDir = path.join(tools, 'fake-bin');
    fs.mkdirSync(binDir, { recursive: true });
    for (const stub of ['tsc', 'bunx', 'cargo', 'pytest']) {
      const p = path.join(binDir, stub);
      fs.writeFileSync(p, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    const stubPath = binDir + path.delimiter + (process.env.PATH ?? '/usr/bin:/bin');

    write(repo, 'src/base.ts', 'export const base = 1;\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 20 },
      commands: {
        verify_cmd: { argv: ['tsc', '--noEmit'], env: { PATH: stubPath } },
      },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/a.ts', 'export const a = 1;\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    const setVerifyCfg = (commands: Record<string, unknown>) => {
      writeConfig(repo, { limits: { cap_source_lines: 20 }, commands });
    };

    // (a) Warning fires in text + JSON (and saved plan file) on compile-only verify_cmd, keeping exit 0
    for (const argv of [
      ['tsc', '--noEmit'],
      ['bunx', 'tsc', '--noEmit'],
      ['sh', '-c', 'bunx tsc --noEmit'],
      ['cargo', 'check'],
    ]) {
      setVerifyCfg({ verify_cmd: { argv, env: { PATH: stubPath } } });
      const planOut = path.join(tools, 'warn-plan.json');
      const jsonRun = runPort(repo, state, [...VERIFY_ARGS, '--write', planOut]);
      expect(jsonRun.status).toBe(0);
      const body = jsonRun.json() as any;
      expect(body.ok).toBe(true);
      expect(body.warnings?.some((w: string) => w.includes('PORT_VERIFY_NO_TESTS'))).toBe(true);
      expect(body.structured_warnings).toEqual([
        expect.objectContaining({ code: 'PORT_VERIFY_NO_TESTS', message: expect.stringContaining('runtime tests') }),
      ]);
      expect(body.result.warnings?.some((w: string) => w.includes('PORT_VERIFY_NO_TESTS'))).toBe(true);
      expect(body.result.verify.warnings).toEqual([
        expect.objectContaining({ code: 'PORT_VERIFY_NO_TESTS' }),
      ]);
      const saved = JSON.parse(fs.readFileSync(planOut, 'utf8'));
      expect(saved.verify.warnings).toEqual([expect.objectContaining({ code: 'PORT_VERIFY_NO_TESTS' })]);

      const textRun = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands']);
      expect(textRun.status).toBe(0);
      expect(textRun.stdout).toContain('WARNING [PORT_VERIFY_NO_TESTS]:');
      expect(textRun.stdout).toContain('commands.verify_skips_tests: true');
      expect(textRun.stderr).toContain('warning: PORT_VERIFY_NO_TESTS:');
    }

    // (a2) Warning still appears on verify_incomplete without breaking exit 1
    setVerifyCfg({ verify_cmd: { argv: ['sh', '-c', 'bunx tsc --noEmit'], env: { PATH: stubPath } } });
    const partialJson = runPort(repo, state, [...VERIFY_ARGS, '--max-verify-runs', '0']);
    expect(partialJson.status).toBe(1);
    const pBody = partialJson.json() as any;
    expect(pBody.status).toBe('verify_incomplete');
    expect(pBody.error?.code).toBe('PORT_SLICE_VERIFY_FAILED');
    expect(pBody.warnings?.some((w: string) => w.includes('PORT_VERIFY_NO_TESTS'))).toBe(true);
    expect(pBody.structured_warnings).toEqual([expect.objectContaining({ code: 'PORT_VERIFY_NO_TESTS' })]);
    expect(pBody.result.verify.warnings).toEqual([expect.objectContaining({ code: 'PORT_VERIFY_NO_TESTS' })]);
    const partialText = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands', '--max-verify-runs', '0']);
    expect(partialText.status).toBe(1);
    expect(partialText.stdout).toContain('WARNING [PORT_VERIFY_NO_TESTS]:');

    // (b) No warning when verify_cmd runs tests or smoke_cmd runs tests
    for (const commands of [
      { verify_cmd: { argv: ['pytest'], env: { PATH: stubPath } } },
      { verify_cmd: { argv: ['cargo', 'test'], env: { PATH: stubPath } } },
      { verify_cmd: { argv: ['sh', '-c', 'tsc --noEmit && pytest'], env: { PATH: stubPath } } },
      {
        verify_cmd: { argv: ['bunx', 'tsc', '--noEmit'], env: { PATH: stubPath } },
        smoke_cmd: { argv: ['pytest'], env: { PATH: stubPath } },
      },
    ]) {
      setVerifyCfg(commands);
      const cleanJson = runPort(repo, state, VERIFY_ARGS);
      expect(cleanJson.status).toBe(0);
      const cBody = cleanJson.json() as any;
      expect(cBody.structured_warnings).toBeUndefined();
      expect(cBody.result.verify.warnings).toBeUndefined();
      expect((cBody.warnings ?? []).some((w: string) => w.includes('PORT_VERIFY_NO_TESTS'))).toBe(false);
      const cleanText = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands']);
      expect(cleanText.status).toBe(0);
      expect(cleanText.stdout).not.toContain('PORT_VERIFY_NO_TESTS');
      expect(cleanText.stderr).not.toContain('PORT_VERIFY_NO_TESTS');
    }

    // (c) commands.verify_skips_tests: true suppresses the warning cleanly; non-boolean fails config validation
    setVerifyCfg({
      verify_cmd: { argv: ['tsc', '--noEmit'], env: { PATH: stubPath } },
      verify_skips_tests: true,
    });
    const optOutJson = runPort(repo, state, VERIFY_ARGS);
    expect(optOutJson.status).toBe(0);
    const oBody = optOutJson.json() as any;
    expect(oBody.structured_warnings).toBeUndefined();
    expect(oBody.result.verify.warnings).toBeUndefined();
    expect((oBody.warnings ?? []).some((w: string) => w.includes('PORT_VERIFY_NO_TESTS'))).toBe(false);
    const optOutText = runPort(repo, state, ['plan', '--trust', 'worktree', '--verify', '--allow-repo-commands']);
    expect(optOutText.status).toBe(0);
    expect(optOutText.stdout).not.toContain('PORT_VERIFY_NO_TESTS');

    setVerifyCfg({
      verify_cmd: { argv: ['tsc', '--noEmit'], env: { PATH: stubPath } },
      verify_skips_tests: 'yes',
    });
    const badOpt = runPort(repo, state, VERIFY_ARGS);
    expect(badOpt.status).toBe(2);
    expect(badOpt.json().error?.code).toBe('PORT_CONFIG_INVALID');
  });

  test('verify_scope port_paths never certifies a slice when out-of-scope compiler errors short-circuit chained tests', () => {
    expect(verifyCmdRequiresFullExit({ argv: ['sh', '-c', 'bunx tsc --noEmit --pretty false && bun test'] })).toBe(true);
    expect(verifyCmdRequiresFullExit({ argv: ['sh', '-c', 'tsc --noEmit && cargo check'] })).toBe(true);
    expect(verifyCmdRequiresFullExit({ argv: ['bun', 'test'] })).toBe(true);
    expect(verifyCmdRequiresFullExit({ argv: ['bunx', 'tsc', '--noEmit'] })).toBe(false);
    expect(verifyCmdRequiresFullExit({ argv: ['sh', '-c', 'set -e && cd pkg && bunx tsc --noEmit'] })).toBe(false);

    const { repo, state, tools } = newRepo();
    const binDir = path.join(tools, 'scope-bin');
    fs.mkdirSync(binDir, { recursive: true });
    // Fake tsc fails on an excluded test file whenever src/a.ts has landed
    fs.writeFileSync(
      path.join(binDir, 'tsc'),
      [
        '#!/bin/sh',
        'if [ -f src/a.ts ]; then',
        '  echo "test/excluded.test.ts(1,1): error TS2322: out-of-scope failure" >&2',
        '  exit 1',
        'fi',
        'exit 0',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );
    // Fake pytest records execution and fails if runtime broken marker exists
    const ranMarker = path.join(tools, 'pytest-ran.flag');
    fs.writeFileSync(
      path.join(binDir, 'pytest'),
      [
        '#!/bin/sh',
        `echo ran >> "${ranMarker}"`,
        'if [ -f src/a.ts ] && grep -q "BROKEN_RUNTIME" src/a.ts; then',
        '  echo "FAILED src/a.ts runtime assertion" >&2',
        '  exit 1',
        'fi',
        'exit 0',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );
    const stubPath = binDir + path.delimiter + (process.env.PATH ?? '/usr/bin:/bin');

    write(repo, 'src/base.ts', 'export const base = 1;\n');
    write(repo, 'test/excluded.test.ts', 'export const excluded = 1;\n');
    writeConfig(repo, {
      limits: { cap_source_lines: 20 },
      paths: { port_paths: ['src/**'], test_globs: ['test/**'] },
      commands: {
        verify_cmd: { argv: ['sh', '-c', 'tsc --noEmit && pytest'], env: { PATH: stubPath } },
        verify_scope: 'port_paths',
      },
    });
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    write(repo, 'src/a.ts', 'export const a = "BROKEN_RUNTIME";\n');
    commitAll(repo, 'trunk');
    git(repo, ['checkout', '-q', 'main']);

    // Chained verify_cmd under verify_scope: port_paths must NOT discard the out-of-scope tsc exit when && pytest was skipped
    const chainedRes = runPort(repo, state, VERIFY_ARGS);
    expect(chainedRes.status).toBe(1);
    const cBody = chainedRes.json() as any;
    expect(cBody.status).toBe('verify_incomplete');
    expect(cBody.result.slices.every((s: any) => s.verification === 'unverified')).toBe(true);

    // Putting bare tsc in verify_cmd + pytest in smoke_cmd scopes out-of-scope tsc while still failing on smoke_cmd runtime failure
    writeConfig(repo, {
      limits: { cap_source_lines: 20 },
      paths: { port_paths: ['src/**'], test_globs: ['test/**'] },
      commands: {
        verify_cmd: { argv: ['tsc', '--noEmit'], env: { PATH: stubPath } },
        smoke_cmd: { argv: ['pytest'], env: { PATH: stubPath } },
        verify_scope: 'port_paths',
      },
    });
    const splitFail = runPort(repo, state, VERIFY_ARGS);
    expect(splitFail.status).toBe(1);
    expect(fs.existsSync(ranMarker)).toBe(true);
    expect((splitFail.json() as any).structured_warnings).toBeUndefined();
  });
});
