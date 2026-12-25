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
});

describe('gstack-review-log subcommands backwards compatibility', () => {

  test('--start requires SKILL first, accepts --reservation after it, and rejects bad usage with exit 2', () => {
    for (const ok of [['--start', 'review', '--reservation', 'res-1'], ['--start', 'review', '--reservation=res-2']]) expect(runLog(ok).code, JSON.stringify(ok)).toBe(0);
    for (const bad of [
      ['--start'],
      ['--start', ''],
      ['--start', '--reservation', 'res-1', 'review'],
      ['--start', 'review', '--bogus'],
      ['--start', 'review', '--reservation'],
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
});

describe('gstack-review-log fail-loud missing --finish token for completed /ship reviews', () => {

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
