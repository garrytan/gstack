import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { gitIn } from './helpers/scratch-repo';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin', 'gstack-review-log');
const USAGE_EXIT_LINE = 'Exit codes: 0 written · 1 rejected · 2 usage';

let scratch: string;
let repo: string;
let stateDir: string;
let baseEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-revlog-cli-')));
  repo = path.join(scratch, 'repo');
  stateDir = path.join(scratch, 'state');
  fs.mkdirSync(repo, { recursive: true });
  baseEnv = { ...process.env, GSTACK_STATE_ROOT: stateDir, GSTACK_SESSION_KIND: 'unattended' };
  delete baseEnv.GSTACK_HOME;
  delete baseEnv.GSTACK_STATE_DIR;

  gitIn(repo, 'init -q -b feature');
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const value = 1;\n');
  gitIn(repo, 'add app.ts');
  gitIn(repo, 'commit -q -m init');
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

function runLog(args: string[], opts: { input?: string; cwd?: string } = {}) {
  const res = spawnSync(BIN, args, {
    cwd: opts.cwd ?? repo,
    env: baseEnv,
    input: opts.input,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { code: res.status, out: res.stdout ?? '', err: res.stderr ?? '' };
}

function readRows(): Record<string, any>[] {
  const projects = path.join(stateDir, 'projects');
  if (!fs.existsSync(projects)) return [];
  return fs.readdirSync(projects).flatMap(slug => {
    const dir = path.join(projects, slug);
    return fs.readdirSync(dir)
      .filter(name => name.endsWith('-reviews.jsonl'))
      .flatMap(name =>
        fs.readFileSync(path.join(dir, name), 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map(line => JSON.parse(line) as Record<string, any>),
      );
  });
}

function startFiles(): string[] {
  const projects = path.join(stateDir, 'projects');
  if (!fs.existsSync(projects)) return [];
  return fs.readdirSync(projects).flatMap(slug => {
    const dir = path.join(projects, slug, '.review-starts');
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  });
}

function writeFindings(rows: Record<string, unknown>[], name = 'findings.jsonl'): string {
  const file = path.join(scratch, name);
  const body = rows
    .map(row => JSON.stringify({ schema_version: 1, run: 'r1', phase: 'review', voice: 'native', title: 'finding', ...row }))
    .join('\n');
  fs.writeFileSync(file, body ? body + '\n' : '');
  return file;
}

function startReview(args: string[] = ['--start', 'review']): string {
  const res = runLog(args);
  expect(res.code, res.err).toBe(0);
  const token = res.out.trim().split('\n')[0] ?? '';
  expect(token).toMatch(/^[0-9a-f-]{36}$/);
  return token;
}

const cleanPayload = JSON.stringify({
  skill: 'review',
  status: 'clean',
  completed: true,
  converged: true,
});

const derivedPayload = JSON.stringify({
  skill: 'review',
  completed: true,
  converged: true,
});

describe('gstack-review-log CLI argument ordering', () => {
  test('accepts positional JSON before --finish TOKEN (legacy order)', () => {
    const token = startReview();
    const res = runLog([cleanPayload, '--finish', token]);
    expect(res.code, res.err).toBe(0);
    const [row] = readRows();
    expect(row).toMatchObject({ skill: 'review', status: 'clean', completed: true, converged: true });
    expect(row?.review_binding?.state).toBe('verified');
    expect(row?.wtree).toMatch(/^[0-9a-f]{40}$/);
  });

  test('accepts --finish TOKEN before positional JSON', () => {
    const token = startReview();
    const res = runLog(['--finish', token, cleanPayload]);
    expect(res.code, res.err).toBe(0);
    const [row] = readRows();
    expect(row).toMatchObject({ skill: 'review', status: 'clean', completed: true, converged: true });
    expect(row?.review_binding?.state).toBe('verified');
    expect(row?.review_binding?.start_wtree).toBe(row?.review_binding?.end_wtree);
  });

  test('accepts --finish TOKEN --findings FILE before positional JSON', () => {
    const token = startReview();
    const file = writeFindings([{ id: 'f-1', severity: 'High', disposition: 'open' }]);
    const res = runLog(['--finish', token, '--findings', file, derivedPayload]);
    expect(res.code, res.err).toBe(0);
    const [row] = readRows();
    expect(row).toMatchObject({
      skill: 'review',
      status: 'issues_open',
      findings_open: 1,
      findings_total: 1,
      status_source: 'derived',
      findings_file: file,
    });
    expect(row?.review_binding?.state).toBe('verified');
  });

  test('accepts --findings FILE, positional JSON, and --finish TOKEN in interleaved order', () => {
    const token = startReview();
    const file = writeFindings([{ id: 'f-1', severity: 'Critical', disposition: 'fixed' }]);
    const res = runLog(['--findings', file, derivedPayload, '--finish', token]);
    expect(res.code, res.err).toBe(0);
    const [row] = readRows();
    expect(row).toMatchObject({
      skill: 'review',
      status: 'clean',
      findings_open: 0,
      findings_resolved: 1,
      status_source: 'derived',
    });
    expect(row?.review_binding?.state).toBe('verified');
  });

  test('accepts --payload JSON flag alias in any position alongside --finish and --findings', () => {
    const token1 = startReview();
    const res1 = runLog(['--finish', token1, '--payload', cleanPayload]);
    expect(res1.code, res1.err).toBe(0);

    const token2 = startReview();
    const file = writeFindings([{ id: 'f-1', severity: 'Low', disposition: 'open' }]);
    const res2 = runLog(['--payload', derivedPayload, '--findings', file, '--finish', token2]);
    expect(res2.code, res2.err).toBe(0);

    const token3 = startReview();
    const payloadWithEquals = JSON.stringify({ skill: 'review', completed: true, converged: true, note: 'a=b=c' });
    const res3 = runLog([`--finish=${token3}`, `--findings=${file}`, `--payload=${payloadWithEquals}`]);
    expect(res3.code, res3.err).toBe(0);

    const rows = readRows();
    expect(rows).toHaveLength(3);
    expect(rows[0]?.review_binding?.state).toBe('verified');
    expect(rows[1]).toMatchObject({ status: 'issues_open', status_source: 'derived', findings_open: 1 });
    expect(rows[1]?.review_binding?.state).toBe('verified');
    expect(rows[2]).toMatchObject({ status: 'issues_open', status_source: 'derived', findings_open: 1, note: 'a=b=c' });
    expect(rows[2]?.review_binding?.state).toBe('verified');
  });

  test('supports -- end-of-options separator for the positional JSON payload', () => {
    const token = startReview();
    const res = runLog(['--finish', token, '--', cleanPayload]);
    expect(res.code, res.err).toBe(0);
    const [row] = readRows();
    expect(row?.review_binding?.state).toBe('verified');

    const nonJsonDash = runLog(['--', '--not-json']);
    expect(nonJsonDash.code).toBe(1);
    expect(nonJsonDash.err).toContain('invalid JSON');
  });

  test('accepts findings filenames starting with -- in both --findings FILE and --findings=FILE forms', () => {
    const dashFindings = path.join(repo, '--audit.jsonl');
    fs.writeFileSync(
      dashFindings,
      JSON.stringify({ schema_version: 1, run: 'r1', phase: 'review', voice: 'native', title: 'finding', id: 'f-1', severity: 'High', disposition: 'open' }) + '\n',
    );

    const token1 = startReview();
    const res1 = runLog(['--finish', token1, '--findings', '--audit.jsonl', derivedPayload]);
    expect(res1.code, res1.err).toBe(0);

    const token2 = startReview();
    const res2 = runLog(['--findings=--audit.jsonl', derivedPayload, '--finish', token2]);
    expect(res2.code, res2.err).toBe(0);

    const rows = readRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ status: 'issues_open', findings_open: 1, status_source: 'derived', findings_file: dashFindings });
    expect(rows[1]).toMatchObject({ status: 'issues_open', findings_open: 1, status_source: 'derived', findings_file: dashFindings });
  });

  test('--help and -h print usage to stdout and exit 0 without creating state files', () => {
    for (const flag of ['--help', '-h']) {
      const res = runLog([flag]);
      expect(res.code).toBe(0);
      expect(res.out).toContain('Usage: gstack-review-log');
      expect(res.out).toContain(USAGE_EXIT_LINE);
      expect(res.err).toBe('');
    }
    expect(fs.existsSync(stateDir)).toBe(false);
    expect(runLog(['--help', '--extra']).code).toBe(2);
  });
});

describe('gstack-review-log CLI usage rejections and binding safety', () => {
  test('rejects missing payload, duplicate flags/payload, missing values, and unknown flags with exit 2', () => {
    const token = startReview();
    const file = writeFindings([]);
    const cases: Array<[string, string[]]> = [
      ['no arguments', []],
      ['missing payload with --finish', ['--finish', token]],
      ['missing payload with --findings', ['--findings', file]],
      ['missing payload with both flags', ['--finish', token, '--findings', file]],
      ['bare -- separator without payload', ['--']],
      ['--finish and -- without payload', ['--finish', token, '--']],
      ['duplicate positional payload', [cleanPayload, cleanPayload]],
      ['positional and --payload', [cleanPayload, '--payload', cleanPayload]],
      ['--payload and positional', ['--payload', cleanPayload, cleanPayload]],
      ['duplicate --payload', ['--payload', cleanPayload, '--payload', cleanPayload]],
      ['extra arg after --', ['--', cleanPayload, '--finish', token]],
      ['duplicate --finish', ['--finish', token, '--finish', token, cleanPayload]],
      ['duplicate --finish mixed =', [`--finish=${token}`, '--finish', token, cleanPayload]],
      ['duplicate --findings', ['--findings', file, '--findings', file, derivedPayload]],
      ['missing --finish value at end', [cleanPayload, '--finish']],
      ['missing --finish value standalone', ['--finish']],
      ['empty --finish value', ['--finish', '', cleanPayload]],
      ['flag as --finish value', ['--finish', '--findings', file, derivedPayload]],
      ['missing --findings value at end', [cleanPayload, '--findings']],
      ['empty --findings value', ['--findings', '', cleanPayload]],
      ['flag as --findings value', ['--findings', '--finish', token, derivedPayload]],
      ['missing --payload value at end', ['--finish', token, '--payload']],
      ['empty --payload value', ['--finish', token, '--payload', '']],
      ['empty --payload= value', ['--finish', token, '--payload=']],
      ['flag as --payload value', ['--payload', '--finish', token]],
      ['unknown flag before JSON', ['--bogus', cleanPayload]],
      ['unknown flag after JSON', [cleanPayload, '--bogus']],
      ['unknown flag between --finish and JSON', ['--finish', token, '--bogus', cleanPayload]],
    ];

    for (const [label, args] of cases) {
      const res = runLog(args);
      expect(res.code, `case "${label}"`).toBe(2);
      expect(res.err, `case "${label}"`).toContain(USAGE_EXIT_LINE);
    }
    expect(readRows()).toEqual([]);
    // Usage rejections must never consume the pending start token.
    expect(startFiles()).toEqual([`${token}.json`]);
  });

  test('invalid JSON exits 1 (not 2) for both positional and --payload forms and preserves start token', () => {
    const token = startReview();
    for (const args of [
      ['--finish', token, 'not valid json'],
      ['--finish', token, '--payload', '{broken'],
      ['--finish', token, '[1, 2, 3]'],
    ]) {
      const res = runLog(args);
      expect(res.code).toBe(1);
      expect(res.err).toContain('invalid JSON');
    }
    expect(readRows()).toEqual([]);
    expect(startFiles()).toEqual([`${token}.json`]);
  });

  test('preserves REVIEW_STATUS_MISMATCH exit 1, token retention, and forged-binding stripping when flags precede JSON', () => {
    const token = startReview();
    const file = writeFindings([{ id: 'f-1', severity: 'Critical', disposition: 'open' }]);
    const forgedMismatch = JSON.stringify({
      skill: 'review',
      status: 'clean',
      completed: true,
      converged: true,
      wtree: 'forged',
      commit_full: 'forged',
    });

    const rejected = runLog(['--finish', token, '--findings', file, forgedMismatch]);
    expect(rejected.code).toBe(1);
    expect(rejected.err).toContain('(REVIEW_STATUS_MISMATCH)');
    expect(readRows()).toEqual([]);
    expect(startFiles()).toEqual([`${token}.json`]);

    const forgedValid = JSON.stringify({
      skill: 'review',
      completed: true,
      converged: true,
      wtree: 'forged',
      tree: 'forged',
      commit_full: 'forged',
      dirty: 'forged',
    });
    const retry = runLog(['--findings', file, '--finish', token, '--payload', forgedValid]);
    expect(retry.code, retry.err).toBe(0);
    const [row] = readRows();
    expect(row).toMatchObject({ status: 'issues_open', findings_open: 1, status_source: 'derived' });
    expect(row?.review_binding?.state).toBe('verified');
    expect(row?.wtree).toMatch(/^[0-9a-f]{40}$/);
    expect(row?.commit_full).toMatch(/^[0-9a-f]{40}$/);
    expect(typeof row?.dirty).toBe('boolean');
    expect(startFiles()).toEqual([]);
  });
});

describe('gstack-review-log subcommands backwards compatibility', () => {
  test('--start requires SKILL first, accepts --fix-range and --reservation in any order after SKILL, and rejects bad usage with exit 2', () => {
    // Seed a completed fixing pass so --fix-range has a valid base.
    const t1 = startReview(['--start', 'review']);
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const value = 2;\n');
    const fin1 = runLog([
      '--finish',
      t1,
      JSON.stringify({ skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_found', issues_found: 1, findings: [{ fingerprint: 'app.ts:1:value', action: 'fixed' }], completed: true, converged: false }),
    ]);
    expect(fin1.code, fin1.err).toBe(0);
    gitIn(repo, 'commit -q -am fix');

    // --fix-range before --reservation
    const s1 = runLog(['--start', 'review', '--fix-range', '--reservation', 'res-1']);
    expect(s1.code, s1.err).toBe(0);
    expect(s1.out).toContain('FIX_BASE=');

    // --reservation before --fix-range
    const s2 = runLog(['--start', 'review', '--reservation', 'res-1', '--fix-range']);
    expect(s2.code, s2.err).toBe(0);
    expect(s2.out).toContain('FIX_BASE=');

    // --reservation=ID before --fix-range
    const s3 = runLog(['--start', 'review', '--reservation=res-2', '--fix-range']);
    expect(s3.code, s3.err).toBe(0);
    expect(s3.out).toContain('FIX_BASE=');

    // Usage rejections under --start (including flags before SKILL)
    for (const bad of [
      ['--start'],
      ['--start', ''],
      ['--start', '--fix-range'],
      ['--start', '--fix-range', 'review'],
      ['--start', '--reservation', 'res-1', 'review'],
      ['--start', 'review', '--bogus'],
      ['--start', 'review', '--reservation'],
      ['--start', 'review', '--reservation', '--fix-range'],
      ['--start', 'review', '--reservation=--fix-range'],
      ['--start', 'review', '--reservation', 'a', '--reservation', 'b'],
      ['--start', 'review', 'extra-skill'],
    ]) {
      expect(runLog(bad).code, JSON.stringify(bad)).toBe(2);
    }
  }, 15_000);

  test('--start lets an empty --reservation fall through instead of exiting 2', () => {
    const s1 = runLog(['--start', 'review', '--reservation', '']);
    expect(s1.code, s1.err).toBe(0);
    const s2 = runLog(['--start', 'review', '--reservation=']);
    expect(s2.code, s2.err).toBe(0);
  }, 15_000);

  test('--check-shared-libs and --skip-record stay backwards-compatible', () => {
    const token = startReview();
    const check = runLog(['--check-shared-libs', token], {
      input: JSON.stringify({
        advisory: true,
        severity: 'INFORMATIONAL',
        action: 'skipped',
        category: 'shared-libs',
        evidence_paths: ['app.ts'],
        helper_target: { path: 'app.ts', symbol: 'value' },
      }),
    });
    expect(check.code, check.err).toBe(0);
    expect(JSON.parse(check.out).reusable).toBe(false);
    expect(runLog(['--check-shared-libs']).code).toBe(2);
    expect(runLog(['--check-shared-libs', token, 'extra']).code).toBe(2);

    const skip = runLog(['--skip-record', '--reason', 'time_budget', '--skill', 'review']);
    expect(skip.code, skip.err).toBe(0);
    const rows = readRows();
    expect(rows.at(-1)).toMatchObject({ skill: 'review', status: 'skipped', reason: 'time_budget', completed: false });
  });
});

describe('gstack-review-log fail-loud missing --finish token for completed /ship reviews', () => {
  test('rejects tokenless skill:"review", via:"ship", completed:true with REVIEW_FINISH_TOKEN_MISSING without writing an uncaptured row or consuming pending start tokens', () => {
    const pendingToken = startReview();
    const shipPayload = JSON.stringify({
      skill: 'review',
      via: 'ship',
      pass: 1,
      review_scope: 'frozen',
      completed: true,
      converged: true,
      status: 'clean',
      findings: [],
    });

    const missing = runLog([shipPayload]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('REVIEW_FINISH_TOKEN_MISSING');
    expect(readRows()).toEqual([]);
    expect(startFiles()).toEqual([`${pendingToken}.json`]);

    const whitespaceToken = runLog(['--finish', '   ', shipPayload]);
    expect(whitespaceToken.code).toBe(1);
    expect(whitespaceToken.err).toContain('REVIEW_FINISH_TOKEN_MISSING');
    expect(readRows()).toEqual([]);
    expect(startFiles()).toEqual([`${pendingToken}.json`]);

    // Retry with the valid --finish token succeeds and writes a verified binding
    const withFinish = runLog(['--finish', pendingToken, shipPayload]);
    expect(withFinish.code, withFinish.err).toBe(0);
    const rows = readRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ skill: 'review', via: 'ship', completed: true, status: 'clean' });
    expect(rows[0]?.review_binding?.state).toBe('verified');
    expect(startFiles()).toEqual([]);
  });

  test('preserves review-late-defer, --skip-record, incomplete /ship rows, and standalone non-ship reviews without --finish', () => {
    const lateDefer = runLog([JSON.stringify({
      skill: 'review-late-defer',
      via: 'ship',
      pass: 1,
      status: 'issues_found',
      findings: [{ fingerprint: 'app.ts:1:late', severity: 'INFORMATIONAL', blocking: false, action: 'deferred' }],
    })]);
    expect(lateDefer.code, lateDefer.err).toBe(0);

    const incompleteShip = runLog([JSON.stringify({
      skill: 'review',
      via: 'ship',
      pass: 1,
      review_scope: 'frozen',
      completed: false,
      converged: false,
      status: 'unavailable',
      findings: [],
    })]);
    expect(incompleteShip.code, incompleteShip.err).toBe(0);

    const standalone = runLog([JSON.stringify({
      skill: 'review',
      completed: true,
      converged: true,
      status: 'clean',
      findings: [],
    })]);
    expect(standalone.code, standalone.err).toBe(0);

    const skip = runLog(['--skip-record', '--skill', 'review', '--reason', 'time_budget']);
    expect(skip.code, skip.err).toBe(0);

    const rows = readRows();
    expect(rows.map(r => [r.skill, r.via ?? null, r.status])).toEqual([
      ['review-late-defer', 'ship', 'issues_found'],
      ['review', 'ship', 'unavailable'],
      ['review', null, 'clean'],
      ['review', null, 'skipped'],
    ]);
  });
});
