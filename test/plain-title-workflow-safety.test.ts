/**
 * plain-title.yml runs on pull_request_target, so it is held to the same static
 * tripwire as pr-title-sync.yml (test/pr-title-sync-workflow-safety.test.ts):
 * the job checks out the base repo only (no ref:), every PR field reaches the
 * shell through env:, never as an inlined ${{ github.event.pull_request.* }}
 * inside run:, the token is read-only, and every action is pinned to a commit.
 * The job name "Plain title" is what ship-policy's required_checks will name.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { runBashScript } from './helpers/bash-script';

const WORKFLOW = path.resolve(import.meta.dir, '..', '.github/workflows/plain-title.yml');
const content = fs.readFileSync(WORKFLOW, 'utf8');

const indent = (line: string) => line.match(/^( *)/)![1]!.length;

/** The lines inside every run: block (inline or block scalar), with 1-based line numbers. */
function runBlockLines(text: string): Array<{ n: number; text: string }> {
  const out: Array<{ n: number; text: string }> = [];
  let runIndent = -1;
  text.split('\n').forEach((line, i) => {
    const inline = line.match(/^\s*(?:-\s*)?run:\s*(\S.*)$/);
    if (runIndent >= 0 && line.trim() !== '' && indent(line) <= runIndent) runIndent = -1;
    if (runIndent >= 0) { out.push({ n: i + 1, text: line }); return; }
    if (inline && !/^[|>]/.test(inline[1]!)) { out.push({ n: i + 1, text: inline[1]! }); return; }
    if (/^\s*(?:-\s*)?run:\s*[|>][+-]?\s*$/.test(line)) runIndent = indent(line);
  });
  return out;
}

describe('plain-title.yml pull_request_target safety', () => {
  test('runs on pull_request_target for the PR events that change a title, base or head', () => {
    expect(content).toMatch(/^on:\s*\n\s+pull_request_target:/m);
    expect(content).toMatch(/types:\s*\[opened, edited, synchronize, reopened\]/);
  });

  // Value: protects=every new commit gets the required check while a description-only edit starts no machine, and a skipped job never carries
  // the required name, which branch protection and ciAtHead would count as passing over a failure; fails_when=if: and name: disagree, or the
  // condition drops an event; why_new=92 needless runs in a day (#294378); seam=the job's if: and name: under GitHub's comparison rules;
  // no_claim=GitHub's display (a live pull request showed
  // a skipped job under its unevaluated name: text, which isn't "Plain title" either)
  test('runs on a new commit and on a title or base edit; any other edit skips under another name', () => {
    const job = (Bun.YAML.parse(content) as any).jobs['plain-title'];
    const evaluate = (expression: string, event: unknown) => {
      const read = (at: string) => at.split('.').slice(2).reduce((v: any, k) => v?.[k], event);
      const body = expression.replace(/^\$\{\{ | \}\}$/g, '')
        .replace(/github\.event\.action (==|!=) '(\w+)'/g, (_, op: string, want: string) => String((read('github.event.action') === want) === (op === '==')))
        .replace(/github\.event\.[\w.]+/g, at => String(!!read(at)));
      expect(body).toMatch(/^(?:true|false|!|'Plain title'|'Plain title not needed'|\|\||&&|\s)+$/);
      return new Function(`return ${body}`)() as unknown;
    };
    const runs = [
      { action: 'opened' }, { action: 'synchronize' }, { action: 'reopened' },
      { action: 'edited', changes: { title: { from: 'Old' } } },
      { action: 'edited', changes: { base: { ref: { from: 'dev' }, sha: { from: 'abc' } } } },
      { action: 'edited', changes: { title: { from: 'Old' }, body: { from: '' } } },
    ];
    for (const event of runs) expect([event, evaluate(job.if, event), evaluate(job.name, event)]).toEqual([event, true, 'Plain title']);
    for (const event of [{ action: 'edited', changes: { body: { from: 'Old' } } }, { action: 'edited', changes: {} }, { action: 'edited' }]) {
      expect([event, evaluate(job.if, event), evaluate(job.name, event)]).toEqual([event, false, 'Plain title not needed']);
    }
  });

  test('only a new commit cancels an older run, so two edits in one second leave no cancelled "Plain title"', () => {
    const wf = Bun.YAML.parse(content) as any;
    expect(wf.concurrency).toBeUndefined();
    expect(wf.jobs['plain-title'].concurrency).toEqual({
      group: "plain-title-${{ github.event.action != 'edited' && github.event.pull_request.number || github.run_id }}",
      'cancel-in-progress': true,
    });
  });

  test('checks out the base repo only: no ref: anywhere', () => {
    expect(content.split('\n').filter(l => /^\s*ref:/.test(l))).toEqual([]);
    expect(content).toMatch(/uses: actions\/checkout@/);
  });

  test('no ${{ github.event.pull_request.* }} inside any run: block', () => {
    const lines = runBlockLines(content);
    expect(lines.length).toBeGreaterThan(3);
    expect(lines.filter(l => /\$\{\{\s*github\.event\.pull_request/.test(l.text)).map(l => `L${l.n}: ${l.text.trim()}`)).toEqual([]);
  });

  test('the tripwire itself catches an inlined PR field', () => {
    const planted = 'steps:\n  - name: x\n    run: |\n      echo "${{ github.event.pull_request.title }}"\n  - run: echo ${{ github.event.pull_request.body }}\n';
    expect(runBlockLines(planted).filter(l => /\$\{\{\s*github\.event\.pull_request/.test(l.text)).length).toBe(2);
  });

  test('PR text reaches files through env: and printf, or straight from the event file, and is never echoed', () => {
    expect(content).toMatch(/PR_TITLE: \$\{\{ github\.event\.pull_request\.title \}\}/);
    expect(content).toMatch(/printf '%s' "\$PR_TITLE" >/);
    const run = runBlockLines(content).map(l => l.text).join('\n');
    expect(run).not.toMatch(/\becho\b[^\n]*\$\{?PR_/);
    expect(run).not.toMatch(/\bcat\b/);
  });

  // Value: protects=a PR body larger than one environment string (about 128 KiB) still reaches the checker, so a good
  // title never fails on E2BIG; fails_when=the body travels through env:; why_new=review finding plain-title.yml:58;
  // seam=the workflow text; no_claim=the runner's exact limit
  test('the body is read from the event file, never through env:', () => {
    expect(content).not.toMatch(/github\.event\.pull_request\.body/);
    expect(content).toMatch(/jq -j '\.pull_request\.body \/\/ ""' "\$GITHUB_EVENT_PATH" > "\$RUNNER_TEMP\/pr-body\.txt"/);
  });

  test('permissions are read-only', () => {
    const perms = content.match(/^permissions:\n((?:\s+.+\n)+)/m)?.[1] ?? '';
    expect(perms).toMatch(/contents: read/);
    expect(perms).toMatch(/pull-requests: read/);
    expect(content).not.toMatch(/:\s*write\b/);
  });

  test('every check runs against created_at and only warns', () => {
    const run = runBlockLines(content).map(l => l.text).join('\n').replace(/\\\n\s*/g, '');
    const checks = run.split('\n').filter(l => l.includes('bin/gstack-plain-title check'));
    expect(checks).toHaveLength(3);
    for (const l of checks) expect(l).toMatch(/--created-at "\$PR_CREATED_AT" --mode warn --annotate$/);
  });

  test('every action runs at a reviewed commit SHA, not a movable tag', () => {
    const uses = [...content.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)].map(m => m[1]!);
    expect(uses.length).toBeGreaterThan(0);
    for (const ref of uses) expect(ref).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  });

  // Value: protects=sparse-checkout in plain-title.yml always includes every runtime module
  // bin/gstack-plain-title loads so a future import cannot break the required check on main;
  // fails_when=bin/gstack-plain-title imports a file outside sparse-checkout directories;
  // why_new=plain-title.yml sparse-checkout narrowing; seam=Bun.build metafile + workflow YAML;
  // no_claim=actions/checkout network timing
  test('sparse-checkout covers every runtime module bin/gstack-plain-title imports and executes ok/refuse/warn', async () => {
    const wf = Bun.YAML.parse(content) as any;
    const checkout = wf.jobs['plain-title'].steps.find((s: any) => typeof s.uses === 'string' && s.uses.startsWith('actions/checkout@'));
    const sparseRaw: string = checkout?.with?.['sparse-checkout'] ?? '';
    const prefixes = sparseRaw.split(/\r?\n/).map((l: string) => l.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean);
    const isCovered = (rel: string, dirs: string[]) => dirs.some(p => rel === p || rel.startsWith(p + '/'));
    expect(prefixes).toContain('.gstack');
    expect(prefixes).toContain('bin');
    // Negative control: an unconfigured directory outside sparse-checkout must fail coverage.
    expect(isCovered('scripts/other.ts', prefixes)).toBe(false);
    const root = path.resolve(import.meta.dir, '..');
    const rootNorm = process.platform === 'win32' ? root.toLowerCase() : root;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-plain-title-sparse-'));
    try {
      const entry = path.join(tmp, 'entry.ts');
      const binText = fs.readFileSync(path.join(root, 'bin', 'gstack-plain-title'), 'utf8');
      const rootPosix = root.replaceAll('\\', '/');
      const binPosix = path.join(root, 'bin').replaceAll('\\', '/');
      const rewritten = binText
        .replace(/^#!.*\r?\n/, '')
        .replace(/(from\s+['"])\.\.\//g, `$1${rootPosix}/`)
        .replace(/(from\s+['"])\.\//g, `$1${binPosix}/`);
      fs.writeFileSync(entry, rewritten);
      const res = await Bun.build({ entrypoints: [entry], target: 'bun', metafile: true });
      expect(res.success).toBe(true);
      const inputs = Object.keys(res.metafile?.inputs ?? {});
      const checked: string[] = [];
      const uncovered: string[] = [];
      for (const inp of inputs) {
        const abs = path.resolve(inp);
        const absNorm = process.platform === 'win32' ? abs.toLowerCase() : abs;
        if (!absNorm.startsWith(rootNorm + path.sep)) continue;
        const rel = path.relative(root, abs).replaceAll(path.sep, '/');
        checked.push(rel);
        if (!isCovered(rel, prefixes)) uncovered.push(rel);
      }
      expect(checked).toContain('lib/plain-title.ts');
      expect(uncovered).toEqual([]);

      // Runtime smoke inside a temp copy holding ONLY the sparse-checkout directories.
      const sparseTree = path.join(tmp, 'sparse');
      fs.mkdirSync(sparseTree, { recursive: true });
      for (const dir of prefixes) {
        fs.cpSync(path.join(root, dir), path.join(sparseTree, dir), { recursive: true });
      }
      const titleOk = path.join(tmp, 'ok.txt');
      const titleBad = path.join(tmp, 'bad.txt');
      const commitsEmpty = path.join(tmp, 'commits.txt');
      fs.writeFileSync(titleOk, 'Narrow CI trigger paths on five workflows');
      fs.writeFileSync(titleBad, 'GST-9999 internal code in front');
      fs.writeFileSync(commitsEmpty, '');
      const runPlain = (args: string[]) => spawnSync(
        process.execPath,
        [...bunIsolationArgs(), path.join(sparseTree, 'bin', 'gstack-plain-title'), 'check', ...args],
        { cwd: sparseTree, encoding: 'utf8', timeout: 30_000 },
      );
      expect(runPlain(['--title-file', titleOk, '--created-at', '2026-12-16T00:00:00Z', '--mode', 'refuse']).status).toBe(0);
      expect(runPlain(['--title-file', titleBad, '--created-at', '2026-12-16T00:00:00Z', '--mode', 'refuse']).status).toBe(1);
      expect(runPlain(['--branch', 'feat/example', '--commits-file', commitsEmpty, '--created-at', '2026-12-16T00:00:00Z', '--mode', 'warn']).status).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // Value: protects=edited skips the paginated gh api commit fetch while still
  // creating an empty pr-commits.txt (so Check the branch name and commit subjects never fails exit 2),
  // and opened/synchronize/reopened still invoke gh api; fails_when=EVENT_ACTION skips creating the file
  // or skips gh api on opened/synchronize/reopened; why_new=plain-title.yml EVENT_ACTION narrowing;
  // seam=the workflow Write step executed under bash with stubbed gh and jq; no_claim=GitHub API payload shape
  test('Write step skips gh api on edited and runs it on opened/synchronize/reopened', () => {
    const wf = Bun.YAML.parse(content) as any;
    const step = wf.jobs['plain-title'].steps.find((s: any) => s.name === 'Write the PR fields to files');
    expect(step?.run).toBeDefined();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-plain-title-event-'));
    try {
      const stubDir = path.join(tmp, 'stubs');
      const runnerTemp = path.join(tmp, 'runner-temp');
      const eventPath = path.join(tmp, 'event.json');
      const ghCalls = path.join(tmp, 'gh-calls.log');
      fs.mkdirSync(stubDir, { recursive: true });
      fs.mkdirSync(runnerTemp, { recursive: true });
      fs.writeFileSync(eventPath, JSON.stringify({ pull_request: { body: 'Plain PR body' } }));
      fs.writeFileSync(path.join(stubDir, 'gh'), '#!/usr/bin/env bash\necho "$*" >> "$GH_CALLS"\necho "Commit subject"\n', { mode: 0o755 });
      fs.writeFileSync(path.join(stubDir, 'jq'), '#!/usr/bin/env bash\nprintf "%s" "Plain PR body"\n', { mode: 0o755 });
      const runFor = (action: string) => {
        fs.rmSync(ghCalls, { force: true });
        fs.rmSync(path.join(runnerTemp, 'pr-commits.txt'), { force: true });
        const r = runBashScript(step.run, {
          cwd: tmp,
          timeout: 15_000,
          env: {
            PATH: `${stubDir}${path.delimiter}${process.env.PATH ?? ''}`,
            RUNNER_TEMP: runnerTemp,
            GITHUB_EVENT_PATH: eventPath,
            GH_CALLS: ghCalls,
            PR_TITLE: 'Plain title',
            GH_TOKEN: 'stub-token',
            PR_NUM: '123',
            REPO: 'garrytan/gstack',
            EVENT_ACTION: action,
          },
        });
        expect(r.status, r.stderr).toBe(0);
        return {
          ghCalled: fs.existsSync(ghCalls),
          commitsExists: fs.existsSync(path.join(runnerTemp, 'pr-commits.txt')),
          commitsText: fs.readFileSync(path.join(runnerTemp, 'pr-commits.txt'), 'utf8'),
        };
      };
      for (const skipAction of ['edited']) {
        const res = runFor(skipAction);
        expect(res.ghCalled).toBe(false);
        expect(res.commitsExists).toBe(true);
        expect(res.commitsText).toBe('');
      }
      for (const fetchAction of ['opened', 'synchronize', 'reopened']) {
        const res = runFor(fetchAction);
        expect(res.ghCalled).toBe(true);
        expect(res.commitsText.trim()).toBe('Commit subject');
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
