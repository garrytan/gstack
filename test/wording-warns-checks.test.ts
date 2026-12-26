/**
 * The two required checks that read wording, run as their real workflow steps: wording is a warning and the check
 * passes; a secret in the diff, a ShellCheck error, an unreadable PR and a broken checker still fail it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runWorkflowJob } from './helpers/workflow-job';

const ROOT = path.resolve(import.meta.dir, '..');
const WIN = process.platform === 'win32';
const PLAIN = path.join(ROOT, '.github/workflows/plain-title.yml');
const QUALITY = path.join(ROOT, '.github/workflows/quality-gate.yml');
const SECRET = 'AKIA' + '1234567890ABCDEF';
const WORDY = '## [Unreleased]\n\n- This pivotal change will enhance every run.\n';
const CLEAN = '## [Unreleased]\n\n- Pull requests with a clumsy title can merge.\n';
const SCAN = 'Scan changed text for credentials (added lines, own redact engine)';
const SHELLCHECK = 'ShellCheck setup and build boundaries';
const LINT = 'Prose lint (CHANGELOG [Unreleased] block, warnings only)';

let tmp: string;
beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wording-checks-')); });
// The repositories hold about 11,000 files, and this step took 34 to 62 s on the runners fork pull requests use.
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); }, 120_000);

/** A repository holding what the steps read, with a base commit and one PR commit writing `files`. */
function repo(files: Record<string, string>, base: Record<string, string> = {}): { cwd: string; base: string; head: string } {
  const cwd = fs.mkdtempSync(path.join(tmp, 'repo-'));
  // Without maintenance.auto=false each commit starts a background repack that can still be writing here during the cleanup.
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'maintenance.auto=false', ...args], { cwd, encoding: 'utf8', timeout: 60_000 });
    if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const put = (tree: Record<string, string>) => { for (const [f, text] of Object.entries(tree)) { fs.mkdirSync(path.dirname(path.join(cwd, f)), { recursive: true }); fs.writeFileSync(path.join(cwd, f), text); } };
  git('init', '-q');
  for (const dir of ['bin', 'lib', 'crew/lib', '.gstack', '.github/scripts']) fs.cpSync(path.join(ROOT, dir), path.join(cwd, dir), { recursive: true });
  put({ 'package.json': '{}', 'CHANGELOG.md': '# Changelog\n', ...base });
  git('add', '-A'); git('commit', '-qm', 'base');
  const at = git('rev-parse', 'HEAD');
  put(files);
  git('add', '-A'); git('commit', '-qm', 'change');
  return { cwd, base: at, head: git('rev-parse', 'HEAD') };
}

/** The quality job, with dependency install, the slop scan and the package installs left out and ShellCheck's verdict given. */
function quality(r: ReturnType<typeof repo>, shellcheck = 'true') {
  return runWorkflowJob({
    workflow: QUALITY, job: 'quality', cwd: r.cwd, env: process.env,
    expressions: { 'github.event.pull_request.base.sha || github.event.before': r.base, 'github.event.pull_request.head.sha || github.sha': r.head },
    replace: { 'Install frozen dependencies': 'true', 'Slop scan (changed files, advisory)': 'true', 'Install ShellCheck': 'true', [SHELLCHECK]: shellcheck },
  });
}

/** The Plain title job on an event naming `pr`; the base checkout is `cwd`. */
function plainTitle(cwd: string, pr: Record<string, unknown>) {
  const temp = fs.mkdtempSync(path.join(tmp, 'runner-'));
  const event = path.join(temp, 'event.json');
  fs.writeFileSync(event, JSON.stringify({ pull_request: pr }));
  return runWorkflowJob({
    workflow: PLAIN, job: 'plain-title', cwd, env: { ...process.env, RUNNER_TEMP: temp, GITHUB_EVENT_PATH: event },
    expressions: {
      'github.event.pull_request.title': String(pr.title ?? ''), 'github.token': 'none', 'github.event.pull_request.number': '7', 'github.repository': 'o/r',
      'github.event.action': 'edited', 'github.event.pull_request.created_at': String(pr.created_at ?? ''), 'github.event.pull_request.head.ref': 'pregate-work',
    },
  });
}
const outcome = (run: ReturnType<typeof runWorkflowJob>, name: string) => run.steps.find(s => s.name === name)!.outcome;

describe.skipIf(WIN)('Plain title', () => {
  const PR = { title: 'fix(ship): quieter pregate', body: '## Summary\n\nThe pregate is quieter.\n', created_at: '2026-12-22T00:00:00Z' };

  // Value: protects=a bad title, body and branch name pass the check and are shown as warnings; fails_when=wording fails the check again or the warnings disappear;
  //   why_new=wording can be edited later; seam=the workflow's own steps under bash; no_claim=how GitHub draws a warning
  test('a bad title, body and branch name warn and the check passes', () => {
    const run = plainTitle(repo({ x: '1' }).cwd, PR);
    expect(run.conclusion, JSON.stringify(run.steps)).toBe('success');
    for (const code of ['PLAIN_TITLE_REFUSED scope-prefix', 'PLAIN_TITLE_REFUSED term', 'PLAIN_OPENING_REFUSED', 'PLAIN_BODY_REFUSED term', 'PLAIN_BRANCH_REFUSED term']) expect(run.warnings.join('\n')).toContain(code);
  }, 60_000);

  // Value: protects=a check that read nothing never passes; fails_when=a missing title, a bad date, a broken policy or a crash exits 0; why_new=findings no longer fail the job, so only these can
  test('an event without a title, an unreadable date, an invalid policy and a crashing checker fail the check', () => {
    const { cwd } = repo({ x: '1' });
    expect(plainTitle(cwd, { ...PR, title: undefined }).conclusion).toBe('failure');
    expect(plainTitle(cwd, { ...PR, title: '' }).conclusion).toBe('failure');
    expect(plainTitle(cwd, { ...PR, created_at: undefined }).conclusion).toBe('failure');
    expect(plainTitle(repo({ '.gstack/plain-titles.json': '{ not json' }).cwd, PR).conclusion).toBe('failure');
    expect(plainTitle(repo({ 'lib/plain-title.ts': 'throw new Error("boom");\n' }).cwd, { ...PR, title: 'Plain words' }).conclusion).toBe('failure');
  }, 120_000);
});

describe.skipIf(WIN)('quality', () => {
  test('bad changelog wording warns on its line and the check passes', () => {
    const run = quality(repo({ 'CHANGELOG.md': `# Changelog\n\n${WORDY}` }));
    expect(run.conclusion, JSON.stringify(run.steps)).toBe('success');
    expect(run.warnings.join('\n')).toMatch(/::warning file=CHANGELOG\.md,line=5,title=[^:]+::vocabulary "pivotal"/);
  }, 60_000);

  // Value: protects=a secret in the diff fails the check with or without a wording problem, and both are shown; fails_when=the wording step skips, hides or replaces the scan's failure;
  //   why_new=the wording step used to sit before the scan in the same job; seam=the workflow's own steps over a real diff; no_claim=which secrets the scanner knows
  test('a secret in the diff fails the check, alone and beside bad wording, and both show', () => {
    const alone = quality(repo({ 'notes.txt': `key ${SECRET}\n`, 'CHANGELOG.md': `# Changelog\n\n${CLEAN}` }));
    expect([alone.conclusion, outcome(alone, SCAN), outcome(alone, LINT), alone.warnings]).toEqual(['failure', 'failure', 'success', []]);
    const both = quality(repo({ 'notes.txt': `key ${SECRET}\n`, 'CHANGELOG.md': `# Changelog\n\n${WORDY}` }));
    expect([both.conclusion, outcome(both, SCAN), outcome(both, LINT)]).toEqual(['failure', 'failure', 'success']);
    expect(both.steps.find(s => s.name === SCAN)!.output).toContain('credential scan: 1 high');
    expect(both.warnings.join('\n')).toContain('"pivotal"');
    const inEntry = quality(repo({ 'CHANGELOG.md': `# Changelog\n\n${WORDY}\n- key ${SECRET}\n` }));
    expect([inEntry.conclusion, outcome(inEntry, SCAN)]).toEqual(['failure', 'failure']);
  }, 120_000);

  test('a ShellCheck error, a crashing scanner and a crashing wording check each fail the check', () => {
    const wordy = { 'CHANGELOG.md': `# Changelog\n\n${WORDY}` };
    const shell = quality(repo(wordy), 'exit 1');
    expect([shell.conclusion, outcome(shell, SHELLCHECK), outcome(shell, LINT)]).toEqual(['failure', 'failure', 'success']);
    const scanner = quality(repo(wordy, { 'bin/gstack-redact': 'process.exit(9)\n' }));
    expect([scanner.conclusion, outcome(scanner, SCAN)]).toEqual(['failure', 'failure']);
    const lint = quality(repo(wordy, { 'lib/prose-lint.ts': 'throw new Error("boom");\n' }));
    expect([lint.conclusion, outcome(lint, SCAN), outcome(lint, LINT)]).toEqual(['failure', 'success', 'failure']);
  }, 120_000);

  test('the scan and ShellCheck run before the wording step, and the ShellCheck step itself is unguarded', () => {
    const steps = (Bun.YAML.parse(fs.readFileSync(QUALITY, 'utf8')) as any).jobs.quality.steps as Array<{ name?: string; run?: string; if?: string }>;
    const at = (name: string) => steps.findIndex(s => s.name === name);
    expect(at(SCAN)).toBeGreaterThan(-1);
    expect(at(SCAN)).toBeLessThan(at(SHELLCHECK));
    expect(at(SHELLCHECK)).toBeLessThan(at(LINT));
    expect(at(LINT)).toBe(steps.length - 1);
    for (const name of [SCAN, SHELLCHECK]) { expect(steps[at(name)]!.if).toBeUndefined(); expect(steps[at(name)]!.run!.trimEnd()).not.toMatch(/\|\|\s*(true|:|exit 0)\s*$/); }
  });
});
