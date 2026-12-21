/**
 * Unit and real-git parity tests for the fail-closed scoped-recheck deletion
 * guard and anchor-head policy / narrow-recheck range verifier.
 *
 * Value: protects=in-file removal of private non-exported helpers and narrow
 *   bugfix replacement hunks stay eligible for scoped recheck while removed
 *   exports, whole-file deletes, sensitive-path deletions, and non-JS/TS pure
 *   deletions fail closed to full review with planner/verifier parity on
 *   review_exclude_paths and review.risk_paths;
 * fails_when=a removed export, multi-hunk mixed removal, whole-file delete,
 *   sensitive-path deletion, or non-JS/TS pure deletion routes to NEXT: scoped
 *   or passes verifyNarrowRecheckManifest, or when planner and verifier
 *   diverge on anchor-head excluded or riskPaths;
 * why_new=prior scoped-recheck tests only checked whole-file commit.deleted
 *   and did not enforce in-file removed-export, sensitive-path, non-JS/TS
 *   pure-deletion, or planner-vs-verifier excluded/riskPaths parity;
 * seam=lib/review-dead-removal.ts, bin/gstack-review-plan,
 *   lib/review-exact-head-clearing.ts;
 * no_claim=live LLM reviewer quality or static call-graph reachability
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readBranchRoundLedger, readBranchRoundSummary } from '../lib/branch-review-rounds';
import {
  evaluateScopedDeletionGuard,
  verifyNarrowRecheckManifest,
} from '../lib/review-dead-removal';
import {
  computeExactHeadClearedPasses,
  verifyNarrowRecheckManifest as clearingVerifyManifest,
} from '../lib/review-exact-head-clearing';
import type { Manifest } from '../lib/review-pass';
import { BIN_DIR, runScriptSync } from '../lib/script-invocation';
import { spawnSync } from '../lib/spawn-sync';

const tmps: string[] = [];
afterAll(() => {
  for (const d of tmps) fs.rmSync(d, { recursive: true, force: true });
});

function makeModule(extra = ''): string {
  return [
    'function unusedLocalHelper(x: number): number {',
    '  return x * 2;',
    '}',
    '',
    'export function formatItem(value: string): string {',
    '  const trimmed = value.trim();',
    '  if (!trimmed) return "";',
    '  return trimmed.toLowerCase();',
    '}',
    '',
    'export const KEEP_CONST = 1;',
    extra,
    '',
  ].join('\n');
}

function makeFixture(branch = 'feat/deletion-guard') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-dead-removal-'));
  tmps.push(base);
  const dir = path.join(base, 'repo');
  const origin = path.join(base, 'origin.git');
  const home = path.join(base, 'home');
  const stateRoot = path.join(base, 'state');
  for (const d of [dir, home, stateRoot]) fs.mkdirSync(d, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_HOME: stateRoot,
    GIT_AUTHOR_NAME: 'Test Dev',
    GIT_AUTHOR_EMAIL: 'dev@example.com',
    GIT_COMMITTER_NAME: 'Test Dev',
    GIT_COMMITTER_EMAIL: 'dev@example.com',
    GIT_TERMINAL_PROMPT: '0',
  };
  for (const k of ['GSTACK_REVIEW_CAP_MODE', 'GSTACK_CONVERGENCE_ROLLBACK', 'GSTACK_CONVERGENCE_DISABLED', 'GSTACK_CONVERGENCE_PILOT', 'GSTACK_LAB_ACTIVE', 'GSTACK_LAB_HEAD', 'GSTACK_TOOL_SHA']) {
    delete env[k];
  }

  const git = (args: string[], cwd = dir) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return (r.stdout ?? '').trim();
  };

  git(['init', '--bare', '-q', origin], base);
  git(['init', '-q', '-b', 'main']);
  git(['remote', 'add', 'origin', origin]);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Guard Test Repo\n');
  fs.writeFileSync(path.join(dir, 'src', 'base.ts'), 'export const BASE_VER = 1;\n');
  git(['add', '-A']);
  git(['commit', '-qm', 'init']);
  git(['push', '-q', '-u', 'origin', 'main']);
  git(['checkout', '-q', '-b', branch]);

  const slugRes = runScriptSync(path.join(BIN_DIR, 'gstack-slug'), [], { cwd: dir, env, encoding: 'utf8', timeout: 15_000 });
  if (slugRes.status !== 0) throw new Error(`gstack-slug failed: ${slugRes.stderr}`);

  const commitFiles = (files: Record<string, string | null>, msg: string) => {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel);
      if (body === null) {
        if (fs.existsSync(full)) fs.rmSync(full);
      } else {
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, body);
      }
    }
    git(['add', '-A']);
    git(['commit', '-qm', msg]);
    return { head: git(['rev-parse', 'HEAD']), tree: git(['rev-parse', 'HEAD^{tree}']) };
  };

  const writeMainPolicy = (policy: Record<string, unknown>) => {
    const curBranch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
    git(['checkout', '-q', 'main']);
    fs.mkdirSync(path.join(dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      ...policy,
    }, null, 2) + '\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'chore: update ship policy']);
    git(['push', '-q', 'origin', 'main']);
    git(['checkout', '-q', curBranch]);
    git(['merge', '-q', '--no-edit', 'origin/main']);
    return git(['rev-parse', 'origin/main']);
  };

  const seedHistory = (rounds: Array<{
    pass: number;
    head: string;
    tree: string;
    status: 'clean' | 'issues_found';
    roundKind?: 'full' | 'scoped';
    voices?: boolean;
  }>) => {
    const summary = readBranchRoundSummary(dir, env, { base: 'main' })!;
    fs.mkdirSync(path.dirname(summary.file), { recursive: true });
    fs.mkdirSync(path.dirname(summary.review_log), { recursive: true });
    const ledger = readBranchRoundLedger(summary.file, summary.branch, summary.slug);
    ledger.rounds = [];
    ledger.stops = [];
    const baseSha = git(['rev-parse', 'origin/main']);
    const logLines: string[] = [];
    const baseMs = Date.now() - rounds.length * 60_000;
    for (let idx = 0; idx < rounds.length; idx++) {
      const r = rounds[idx]!;
      const ts = new Date(baseMs + idx * 10_000).toISOString();
      const mb = git(['merge-base', 'origin/main', r.head]);
      ledger.rounds.push({
        id: `dispatch:${r.head.slice(0, 12)}:${r.tree.slice(0, 12)}:${r.pass}:seed${idx}`,
        round_kind: r.roundKind ?? 'full',
        source: 'dispatch',
        run: 'run-seed',
        pass_id: `p${r.pass}`,
        head: r.head,
        tree: r.tree,
        wtree: r.tree,
        base: 'main',
        merge_base: mb,
        base_sha: baseSha,
        started_at: ts,
        completed_at: ts,
        status: r.status,
        blocking_open: [],
        evidence_paths: [],
      });
      logLines.push(JSON.stringify({
        skill: 'review', via: 'ship', timestamp: ts, pass: r.pass, status: r.status,
        review_scope: 'frozen',
        ...(r.roundKind === 'scoped' ? { scope: 'scoped', scoped_recheck: true } : {}),
        completed: true, converged: r.status === 'clean',
        commit: r.head.slice(0, 7), commit_full: r.head, tree: r.tree, wtree: r.tree, dirty: false,
        merge_base: mb, base_sha: baseSha,
        issues_found: 0, critical: 0, findings: [],
        review_binding: { state: 'verified', started_at: ts, start_wtree: r.tree, end_wtree: r.tree },
      }));
      if (r.voices !== false) {
        logLines.push(JSON.stringify({
          skill: 'adversarial-review', via: 'ship', timestamp: ts, pass: r.pass, status: 'clean',
          completed: true, converged: true, commit: r.head.slice(0, 7), commit_full: r.head,
          tree: r.tree, wtree: r.tree, dirty: false, findings: [],
          review_binding: { state: 'verified', started_at: ts, start_wtree: r.tree, end_wtree: r.tree },
        }));
        logLines.push(JSON.stringify({
          skill: 'codex-review', via: 'ship', source: 'outside', outside_provider: 'anthropic',
          outside_status: 'completed', timestamp: ts, pass: r.pass, status: 'clean',
          completed: true, converged: true, commit: r.head.slice(0, 7), commit_full: r.head,
          tree: r.tree, wtree: r.tree, dirty: false, findings: [],
          review_binding: { state: 'verified', started_at: ts, start_wtree: r.tree, end_wtree: r.tree },
        }));
      }
    }
    fs.writeFileSync(summary.file, JSON.stringify(ledger, null, 2));
    fs.writeFileSync(summary.review_log, logLines.join('\n') + '\n');
  };

  const runPlan = (args: string[]) =>
    runScriptSync(path.join(BIN_DIR, 'gstack-review-plan'), args, { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });

  const makeManifest = (rangeBase: string, head: string): Manifest => ({
    version: 1,
    pass: 'p2',
    out: path.join(base, 'out'),
    ledger: path.join(base, 'out', 'review-ledger.jsonl'),
    merged: path.join(base, 'out', 'merged.jsonl'),
    base: 'main',
    diff_base: rangeBase,
    stack: 'node',
    test_fw: 'bun',
    learnings: null,
    checklist_root: dir,
    next: 'scoped',
    plan_lines: [],
    readers: [],
    narrow_recheck: true,
    range_base: rangeBase,
    merge_base: git(['merge-base', 'origin/main', head]),
    base_sha: git(['rev-parse', 'origin/main']),
    bound_head: head,
    bound_tree: git(['rev-parse', `${head}^{tree}`]),
  });

  const assertParity = (rangeBase: string, head: string, expectedScoped: boolean) => {
    const planRes = runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', rangeBase, '--gate-tagged', '0', '--json']);
    expect(planRes.status, planRes.stderr).toBe(0);
    const plan = JSON.parse(planRes.stdout);
    const manifest = makeManifest(rangeBase, head);
    const verified = verifyNarrowRecheckManifest({ workdir: dir, head, base: 'main', manifest, env });
    const reExported = clearingVerifyManifest({ workdir: dir, head, base: 'main', manifest, env });
    expect(reExported.ok).toBe(verified.ok);
    expect(reExported.reasons).toEqual(verified.reasons);
    expect(plan.next.step === 'scoped').toBe(expectedScoped);
    expect(verified.ok).toBe(expectedScoped);
    return { plan, verified };
  };

  return { dir, base, env, git, commitFiles, writeMainPolicy, seedHistory, runPlan, makeManifest, assertParity };
}

describe('evaluateScopedDeletionGuard unit contracts', () => {
  test('positive: private helper removal, narrow bugfix replacement, same-symbol export edit, comment mentions, and non-JS replacement stay scoped', () => {
    expect(evaluateScopedDeletionGuard({
      paths: ['src/formatter.ts'],
      removed: { 'src/formatter.ts': ['function oldPrivate() {', '  return 1;', '}'] },
      added: { 'src/formatter.ts': [] },
      blocks: { 'src/formatter.ts': [{ removed: ['function oldPrivate() {', '  return 1;', '}'], added: [] }] },
    })).toMatchObject({ allowScoped: true, reasons: [] });

    expect(evaluateScopedDeletionGuard({
      paths: ['src/formatter.ts'],
      removed: { 'src/formatter.ts': ['  if (bad) return "";', 'export const fixOpen = 1;'] },
      added: { 'src/formatter.ts': ['  if (!value) return "";', 'export const fixOpen = 2;'] },
      blocks: { 'src/formatter.ts': [{ removed: ['  if (bad) return "";'], added: ['  if (!value) return "";'] }] },
    })).toMatchObject({ allowScoped: true, reasons: [] });

    expect(evaluateScopedDeletionGuard({
      paths: ['src/formatter.ts'],
      removed: { 'src/formatter.ts': ['// export function commentedOut() {}', ' * export const inJsDoc = 1;'] },
      added: { 'src/formatter.ts': [] },
      blocks: { 'src/formatter.ts': [{ removed: ['// export function commentedOut() {}'], added: [] }] },
    })).toMatchObject({ allowScoped: true, reasons: [] });

    expect(evaluateScopedDeletionGuard({
      paths: ['src/formatter.ts'],
      removed: { 'src/formatter.ts': ['export function moved() { return 1; }'] },
      added: { 'src/formatter.ts': ['function moved() { return 1; }', 'export { moved };'] },
    })).toMatchObject({ allowScoped: true, reasons: [] });

    expect(evaluateScopedDeletionGuard({
      paths: ['src/cjs.js'],
      removed: { 'src/cjs.js': ['function deadLocal() { return 0; }'] },
      added: { 'src/cjs.js': [] },
      beforeText: { 'src/cjs.js': 'function deadLocal() { return 0; }\nmodule.exports = {\n  ...shared,\n  keep,\n};\n' },
      afterText: { 'src/cjs.js': 'module.exports = {\n  ...shared,\n  keep,\n};\n' },
    })).toMatchObject({ allowScoped: true, reasons: [] });

    expect(evaluateScopedDeletionGuard({
      paths: ['scripts/helper.sh'],
      removed: { 'scripts/helper.sh': ['export FOO=old', 'echo "old"'] },
      added: { 'scripts/helper.sh': ['export FOO=new', 'echo "new"'] },
      blocks: { 'scripts/helper.sh': [{ removed: ['export FOO=old', 'echo "old"'], added: ['export FOO=new', 'echo "new"'] }] },
    })).toMatchObject({ allowScoped: true, reasons: [] });
  });

  test('negative: every removed ESM/TS/CommonJS export form and multi-hunk mixed edit fails closed', () => {
    const cases: Array<[string, string, string[], string[], string?, string?]> = [
      ['export function', 'src/a.ts', ['export function foo() { return 1; }'], []],
      ['export async function*', 'src/a.ts', ['export async function* gen() { yield 1; }'], []],
      ['export const', 'src/a.ts', ['export const FLAG = true;'], []],
      ['export let', 'src/a.ts', ['export let counter = 0;'], []],
      ['export class', 'src/a.ts', ['export class Widget {}'], []],
      ['export type', 'src/a.ts', ['export type Id = string;'], []],
      ['export interface', 'src/a.ts', ['export interface Opts { a: number }'], []],
      ['export enum', 'src/a.ts', ['export enum Mode { A, B }'], []],
      ['export default', 'src/a.ts', ['export default function main() {}'], ['export function main() {}']],
      ['export * from', 'src/a.ts', ['export * from "./sub";'], []],
      ['export { foo }', 'src/a.ts', ['export { foo, bar };'], ['export { foo };']],
      ['export destructure', 'src/a.ts', ['export const { a, b } = cfg;'], ['export const { a, b } = cfg;']],
      ['un-export', 'src/a.ts', ['export function foo() {}'], ['function foo() {}']],
      ['rename export', 'src/a.ts', ['export function foo() {}'], ['export function bar() {}']],
      ['value-to-type downgrade', 'src/a.ts', ['export const Foo = 1;'], ['export type Foo = 1;']],
      ['module.exports =', 'src/a.js', ['module.exports = { foo };'], []],
      ['exports.foo =', 'src/a.js', ['exports.foo = () => 1;'], []],
      ['module.exports.foo =', 'src/a.js', ['module.exports.foo = 1;'], []],
      ['exports["foo"] =', 'src/a.js', ['exports["foo"] = 1;'], []],
      [
        'multiline export block member removal',
        'src/a.ts',
        ['  bar,'],
        [],
        'export {\n  foo,\n  bar,\n};\n',
        'export {\n  foo,\n};\n',
      ],
      [
        'multiline module.exports object member removal',
        'src/a.js',
        ['  bar,'],
        [],
        'module.exports = {\n  foo,\n  bar,\n};\n',
        'module.exports = {\n  foo,\n};\n',
      ],
      [
        'nested braces in module.exports before removed member',
        'src/a.js',
        ['  dropMe,'],
        [],
        'module.exports = {\n  keep: { nested: 1 },\n  fn() { return { ok: true }; },\n  dropMe,\n};\n',
        'module.exports = {\n  keep: { nested: 1 },\n  fn() { return { ok: true }; },\n};\n',
      ],
      [
        'multiline exported variable declaration member removal',
        'src/a.ts',
        ['  dropMe = 2,'],
        [],
        'export const keep = 1,\n  dropMe = 2,\n  tail = 3;\n',
        'export const keep = 1,\n  tail = 3;\n',
      ],
      [
        'multiline exported variable with ternary and generic type before removed member',
        'src/a.ts',
        ['  dropMe = 3;'],
        [],
        'export const keep: Map<string, number> = cond ? new Map() : new Map(),\n  dropMe = 3;\n',
        'export const keep: Map<string, number> = cond ? new Map() : new Map();\n',
      ],
      [
        'runtime export list downgraded to export type',
        'src/a.ts',
        ['export { Widget };'],
        ['export type { Widget };'],
        'class Widget {}\nexport { Widget };\n',
        'class Widget {}\nexport type { Widget };\n',
      ],
      [
        'lone quote inside regex literal before multiline export block',
        'src/a.ts',
        ['  dropMe,'],
        [],
        "const strip = (s: string) => s.match(/[^']+/)?.[0] ?? s.replace(/'/g, '');\nexport {\n  keep,\n  dropMe,\n};\n",
        "const strip = (s: string) => s.match(/[^']+/)?.[0] ?? s.replace(/'/g, '');\nexport {\n  keep,\n};\n",
      ],
      [
        'regex with brace and quote inside module.exports before removed member',
        'src/a.js',
        ['  dropMe,'],
        [],
        "module.exports = {\n  re: /['/}]/g,\n  dropMe,\n};\n",
        "module.exports = {\n  re: /['/}]/g,\n};\n",
      ],
      [
        'multiline export const breaking line right after arrow =>',
        'src/a.ts',
        ['  dropMe = 2;'],
        [],
        'export const fn = (x: number) =>\n  x + 1,\n  dropMe = 2;\n',
        'export const fn = (x: number) =>\n  x + 1;\n',
      ],
    ];
    for (const [label, p, removed, added, beforeText, afterText] of cases) {
      const res = evaluateScopedDeletionGuard({
        paths: [p],
        removed: { [p]: removed },
        added: { [p]: added },
        ...(beforeText !== undefined && afterText !== undefined ? { beforeText: { [p]: beforeText }, afterText: { [p]: afterText } } : {}),
      });
      expect(res.allowScoped, label).toBe(false);
      expect(res.reasons.some(r => r.startsWith('removed_export:')), label).toBe(true);
    }

    // Multi-hunk file mixing harmless comment edit with removed export
    const multiHunk = evaluateScopedDeletionGuard({
      paths: ['src/mixed.ts'],
      removed: { 'src/mixed.ts': ['// old comment', 'export function gone() { return 1; }'] },
      added: { 'src/mixed.ts': ['// updated comment'] },
      blocks: {
        'src/mixed.ts': [
          { removed: ['// old comment'], added: ['// updated comment'] },
          { removed: ['export function gone() { return 1; }'], added: [] },
        ],
      },
    });
    expect(multiHunk.allowScoped).toBe(false);
    expect(multiHunk.reasons.some(r => r.startsWith('removed_export:'))).toBe(true);
  });

  test('negative: whole-file delete, sensitive-path deletions, and non-JS/TS pure deletions fail closed', () => {
    expect(evaluateScopedDeletionGuard({
      paths: ['src/dead.ts'],
      deleted: ['src/dead.ts'],
    })).toMatchObject({ allowScoped: false });

    for (const sensitive of [
      'src/auth/session.ts',
      'src/security/policy.ts',
      'src/secret/vault.ts',
      'src/money/ledger.ts',
      'src/data/store.ts',
      'src/gate/check.ts',
      'src/custom-critical/engine.ts',
    ]) {
      const res = evaluateScopedDeletionGuard({
        paths: [sensitive],
        removed: { [sensitive]: ['function helper() { return 1; }'] },
        added: { [sensitive]: [] },
        blocks: { [sensitive]: [{ removed: ['function helper() { return 1; }'], added: [] }] },
        riskPaths: ['src/custom-critical/**'],
      });
      expect(res.allowScoped, sensitive).toBe(false);
      expect(res.reasons.some(r => r.startsWith('sensitive_delete:')), sensitive).toBe(true);
    }

    for (const nonJs of ['scripts/deploy.sh', 'scripts/helper.py']) {
      const res = evaluateScopedDeletionGuard({
        paths: [nonJs],
        removed: { [nonJs]: ['echo "replace"', 'echo "deleted line"'] },
        added: { [nonJs]: ['echo "replaced"'] },
        blocks: {
          [nonJs]: [
            { removed: ['echo "replace"'], added: ['echo "replaced"'] },
            { removed: ['echo "deleted line"'], added: [] },
          ],
        },
      });
      expect(res.allowScoped, nonJs).toBe(false);
      expect(res.reasons.some(r => r.startsWith('non_js_ts_pure_delete:')), nonJs).toBe(true);
    }
  });
});

describe('planner vs verifier parity on real git repos', () => {
  test('positive & negative deletion-guard parity: private helper removal & narrow fix stay scoped; removed exports, multi-hunk mixed edit, whole-file git rm, sensitive paths, and non-JS/TS pure deletes fail closed', () => {
    const fx = makeFixture('feat/parity-deletions');
    const h1 = fx.commitFiles({
      'src/formatter.ts': makeModule('export function removableExport() { return 42; }\nexport default function mainFmt() { return "ok"; }\n'),
      'src/cjs.js': 'function deadLocal() { return 0; }\nexports.keep = () => 1;\nexports.dropMe = () => 2;\n',
      'src/cjs-nested.js': 'module.exports = {\n  keep: {},\n  dropMe() { return 2; },\n};\n',
      'src/multi-var.ts': 'export const keep = 1,\n  dropMe = 2,\n  tail = 3;\nclass Widget {}\nexport { Widget };\n',
      'src/pr-helper.ts': 'export const prOnly = 1;\n',
      'src/security/policy.ts': 'function checkLocal() { return true; }\nexport function allow() { return checkLocal(); }\n',
      'src/data/store.ts': 'function unused() { return 1; }\nexport const STORE = 1;\n',
      'scripts/helper.sh': 'step_a() { echo "a"; }\nstep_b() { echo "b"; }\n',
      'scripts/helper.py': 'def dead_py():\n    return 1\n\ndef live_py():\n    return 2\n',
    }, 'feat: initial code');
    fx.seedHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true }]);

    // 1. Positive: in-file removal of unreferenced private helper -> NEXT: scoped + verifier ok
    const hPrivateDel = fx.commitFiles({
      'src/formatter.ts': [
        'export function formatItem(value: string): string {',
        '  const trimmed = value.trim();',
        '  if (!trimmed) return "";',
        '  return trimmed.toLowerCase();',
        '}',
        '',
        'export const KEEP_CONST = 1;',
        'export function removableExport() { return 42; }',
        'export default function mainFmt() { return "ok"; }',
        '',
      ].join('\n'),
    }, 'refactor: remove unused private helper');
    fx.assertParity(h1.head, hPrivateDel.head, true);
    // Valid scoped round covering private helper removal certifies verifiedReuse as NEXT: done
    fx.seedHistory([
      { pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true },
      { pass: 2, head: hPrivateDel.head, tree: hPrivateDel.tree, status: 'clean', roundKind: 'scoped', voices: true },
    ]);
    const reuseAllowed = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(reuseAllowed.next.step).toBe('done');
    fx.seedHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true }]);

    // 2. Positive: ordinary narrow bugfix replacement hunk -> NEXT: scoped + verifier ok
    fx.git(['reset', '--hard', '-q', h1.head]);
    const hBugfix = fx.commitFiles({
      'src/formatter.ts': makeModule('export function removableExport() { return 42; }\nexport default function mainFmt() { return "ok"; }\n').replace('return trimmed.toLowerCase();', 'return trimmed.toUpperCase();'),
    }, 'fix: uppercase formatted output');
    fx.assertParity(h1.head, hBugfix.head, true);

    // 3. Negative: removing an exported function -> NEXT: full + verifier fail + verifiedReuse fail
    fx.git(['reset', '--hard', '-q', h1.head]);
    const hRemExport = fx.commitFiles({
      'src/formatter.ts': makeModule('export default function mainFmt() { return "ok"; }\n'),
    }, 'refactor: remove exported function');
    const remRes = fx.assertParity(h1.head, hRemExport.head, false);
    expect(remRes.verified.reasons.some(r => r.startsWith('removed_export:'))).toBe(true);
    // Seeded scoped round covering removed export must NOT certify verifiedReuse
    fx.seedHistory([
      { pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true },
      { pass: 2, head: hRemExport.head, tree: hRemExport.tree, status: 'clean', roundKind: 'scoped', voices: true },
    ]);
    const reuseBlocked = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(reuseBlocked.next.step).not.toBe('done');
    expect(['full', 'stop']).toContain(reuseBlocked.next.step);
    fx.seedHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true }]);

    // 4. Negative: multi-hunk file mixing harmless comment edit + removed export -> NEXT: full + verifier fail
    fx.git(['reset', '--hard', '-q', h1.head]);
    const hMultiHunk = fx.commitFiles({
      'src/formatter.ts': [
        '// harmless header note',
        'function unusedLocalHelper(x: number): number {',
        '  return x * 2;',
        '}',
        '',
        'export function formatItem(value: string): string {',
        '  const trimmed = value.trim();',
        '  if (!trimmed) return "";',
        '  return trimmed.toLowerCase();',
        '}',
        '',
        'export const KEEP_CONST = 1;',
        'export function removableExport() { return 42; }',
        '',
      ].join('\n'),
    }, 'fix: comment tweak and drop default export');
    fx.assertParity(h1.head, hMultiHunk.head, false);

    // 5. Negative: CommonJS exports.*, nested module.exports, multiline export const, and export->export type downgrade -> NEXT: full + verifier fail
    fx.git(['reset', '--hard', '-q', h1.head]);
    const hCjs = fx.commitFiles({
      'src/cjs.js': 'function deadLocal() { return 0; }\nexports.keep = () => 1;\n',
    }, 'refactor: drop cjs export');
    fx.assertParity(h1.head, hCjs.head, false);

    fx.git(['reset', '--hard', '-q', h1.head]);
    const hCjsNested = fx.commitFiles({
      'src/cjs-nested.js': 'module.exports = {\n  keep: {},\n};\n',
    }, 'refactor: drop nested cjs export');
    const cjsNestedRes = fx.assertParity(h1.head, hCjsNested.head, false);
    expect(cjsNestedRes.verified.reasons).toContain('removed_export: src/cjs-nested.js (cjs:dropMe)');

    fx.git(['reset', '--hard', '-q', h1.head]);
    const hMultiVar = fx.commitFiles({
      'src/multi-var.ts': 'export const keep = 1,\n  tail = 3;\nclass Widget {}\nexport { Widget };\n',
    }, 'refactor: drop multiline exported const');
    const multiVarRes = fx.assertParity(h1.head, hMultiVar.head, false);
    expect(multiVarRes.verified.reasons).toContain('removed_export: src/multi-var.ts (value:dropMe)');

    fx.git(['reset', '--hard', '-q', h1.head]);
    const hTypeDown = fx.commitFiles({
      'src/multi-var.ts': 'export const keep = 1,\n  dropMe = 2,\n  tail = 3;\nclass Widget {}\nexport type { Widget };\n',
    }, 'refactor: downgrade runtime export to export type');
    const typeDownRes = fx.assertParity(h1.head, hTypeDown.head, false);
    expect(typeDownRes.verified.reasons).toContain('removed_export: src/multi-var.ts (export:Widget)');

  }, 180_000);

  test('negative deletion-guard parity: whole-file git rm, sensitive paths, non-JS/TS pure deletes, and full-pass-only exact-head clearing', () => {
    const fx = makeFixture('feat/parity-deletions-extra');
    const h1 = fx.commitFiles({
      'src/pr-helper.ts': 'export const prOnly = 1;\n',
      'src/security/policy.ts': 'function checkLocal() { return true; }\nexport function allow() { return checkLocal(); }\n',
      'src/data/store.ts': 'function unused() { return 1; }\nexport const STORE = 1;\n',
      'scripts/helper.sh': 'step_a() { echo "a"; }\nstep_b() { echo "b"; }\n',
      'scripts/helper.py': 'def dead_py():\n    return 1\n\ndef live_py():\n    return 2\n',
    }, 'feat: initial extra files');
    fx.seedHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true }]);

    // 6. Negative: whole-file git rm (PR-introduced helper AND pre-existing main file) -> NEXT: full + verifier fail
    fx.git(['reset', '--hard', '-q', h1.head]);
    const hRmPr = fx.commitFiles({ 'src/pr-helper.ts': null }, 'chore: delete pr helper');
    fx.assertParity(h1.head, hRmPr.head, false);
    fx.git(['reset', '--hard', '-q', h1.head]);
    const hRmMain = fx.commitFiles({ 'src/base.ts': null }, 'chore: delete base file');
    fx.assertParity(h1.head, hRmMain.head, false);

    // 7. Negative: sensitive paths (security, data) in-file deletion -> NEXT: full + verifier fail
    fx.git(['reset', '--hard', '-q', h1.head]);
    const hSecDel = fx.commitFiles({ 'src/security/policy.ts': 'export function allow() { return true; }\n' }, 'refactor: simplify security policy');
    fx.assertParity(h1.head, hSecDel.head, false);
    fx.git(['reset', '--hard', '-q', h1.head]);
    const hDataDel = fx.commitFiles({ 'src/data/store.ts': 'export const STORE = 1;\n' }, 'refactor: remove unused data helper');
    fx.assertParity(h1.head, hDataDel.head, false);

    // 8. Non-JS/TS: pure deletion in .sh and .py fails closed; replacement in .py stays scoped
    fx.git(['reset', '--hard', '-q', h1.head]);
    const hShDel = fx.commitFiles({ 'scripts/helper.sh': 'step_a() { echo "a"; }\n' }, 'refactor: remove shell step');
    const shDelRes = fx.assertParity(h1.head, hShDel.head, false);
    expect(shDelRes.verified.reasons).toContain('non_js_ts_pure_delete: scripts/helper.sh');
    fx.git(['reset', '--hard', '-q', h1.head]);
    const hPyDel = fx.commitFiles({ 'scripts/helper.py': 'def live_py():\n    return 2\n' }, 'refactor: remove py helper');
    const pyDelRes = fx.assertParity(h1.head, hPyDel.head, false);
    expect(pyDelRes.verified.reasons).toEqual(['non_js_ts_pure_delete: scripts/helper.py']);
    fx.git(['reset', '--hard', '-q', h1.head]);
    const hPyReplace = fx.commitFiles({ 'scripts/helper.py': 'def dead_py():\n    return 1\n\ndef live_py():\n    return 3\n' }, 'fix: update py return');
    fx.assertParity(h1.head, hPyReplace.head, true);

    // 9. Exact-head clearing remains strictly full-pass-only (never clears via scoped manifest)
    const runDir = path.join(fx.base, 'clearing-run');
    const p1Dir = path.join(runDir, 'p1');
    const p2Dir = path.join(runDir, 'p2');
    fs.mkdirSync(p1Dir, { recursive: true });
    fs.mkdirSync(p2Dir, { recursive: true });
    const p1Ledger = path.join(p1Dir, 'review-ledger.jsonl');
    const p2Ledger = path.join(p2Dir, 'review-ledger.jsonl');
    fs.writeFileSync(path.join(p1Dir, 'pass-manifest.json'), JSON.stringify({ ...fx.makeManifest(h1.head, h1.head), pass: 'p1', next: 'full', narrow_recheck: undefined }));
    fs.writeFileSync(path.join(p2Dir, 'pass-manifest.json'), JSON.stringify(fx.makeManifest(h1.head, hPyReplace.head)));
    fs.writeFileSync(p1Ledger, '');
    fs.writeFileSync(p2Ledger, '');
    const cleared = computeExactHeadClearedPasses({
      workdir: fx.dir,
      head: hPyReplace.head,
      base: 'main',
      since: '2026-12-20T00:00:00Z',
      run: { run_dir: runDir } as any,
      files: [p1Ledger, p2Ledger],
      rows: [],
      ledgers: [[], []],
      ledgerPasses: [{ started: 1, name: 'p1' }, { started: 1, name: 'p2' }],
      runStages: {
        review_complete: true,
        workdir_clean: true,
        tree: hPyReplace.tree,
        incomplete: [],
        stale: [],
        bound: [{ reader: 'specialist-batched', pass: 'p2', tree: hPyReplace.tree }],
      } as any,
    });
    expect(cleared.clearedPassNumbers.size).toBe(0);
  }, 180_000);

  test('anchor-head policy parity: planner and verifier agree on review_exclude_paths and review.risk_paths', () => {
    const fx = makeFixture('feat/policy-parity');
    fx.writeMainPolicy({
      review_exclude_paths: ['generated/**'],
      review: { risk_paths: ['src/critical/**'] },
    });
    const h1 = fx.commitFiles({
      'src/formatter.ts': makeModule(),
      'generated/table.md': '# Auto-generated\n| k | v |\n',
    }, 'feat: formatter and excluded artifact');
    fx.seedHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true }]);

    // A. Editing non-excluded non-risk file while excluded file exists -> BOTH allow scoped with identical excluded & riskPaths
    const hNonRisk = fx.commitFiles({
      'src/formatter.ts': [
        'export function formatItem(value: string): string {',
        '  const trimmed = value.trim();',
        '  if (!trimmed) return "";',
        '  return trimmed.toLowerCase();',
        '}',
        '',
        'export const KEEP_CONST = 1;',
        '',
      ].join('\n'),
    }, 'refactor: remove private helper under policy');
    const okRes = fx.assertParity(h1.head, hNonRisk.head, true);
    expect(okRes.verified.riskPaths).toEqual(['src/critical/**']);
    expect(okRes.verified.excluded).toEqual(['generated/table.md']);

    // B. Touching an excluded path (reverting generated/table.md so whole-PR active.excluded omits it!) -> BOTH fail closed
    fx.git(['reset', '--hard', '-q', h1.head]);
    const hTouchExcl = fx.commitFiles({
      'generated/table.md': null,
      'src/formatter.ts': makeModule().replace('return trimmed.toLowerCase();', 'return trimmed.toUpperCase();'),
    }, 'chore: drop generated artifact with narrow edit');
    fx.assertParity(h1.head, hTouchExcl.head, false);

    // C. Editing a path matching anchor review.risk_paths -> BOTH fail closed with identical riskPaths
    fx.git(['reset', '--hard', '-q', h1.head]);
    const hRisk = fx.commitFiles({
      'src/critical/engine.ts': 'export const ENGINE = 1;\n',
    }, 'feat: touch policy risk path');
    const riskRes = fx.assertParity(h1.head, hRisk.head, false);
    expect(riskRes.verified.riskPaths).toEqual(['src/critical/**']);

    // D. Base merge after rangeBase fails closed in BOTH planner (sameMergeBase) and verifier (merge_base_mismatch)
    fx.git(['reset', '--hard', '-q', h1.head]);
    fx.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fx.dir, 'docs-main.md'), '# Main update\n');
    fx.git(['add', 'docs-main.md']);
    fx.git(['commit', '-qm', 'docs: main update after range base']);
    fx.git(['push', '-q', 'origin', 'main']);
    fx.git(['checkout', '-q', 'feat/policy-parity']);
    fx.git(['merge', '-q', '--no-edit', 'origin/main']);
    const hAfterBaseMerge = fx.commitFiles({
      'src/formatter.ts': makeModule().replace('return trimmed.toLowerCase();', 'return trimmed.toUpperCase();'),
    }, 'fix: narrow edit after base merge');
    const mergeRes = fx.assertParity(h1.head, hAfterBaseMerge.head, false);
    expect(mergeRes.verified.reasons).toContain('merge_base_mismatch');
  }, 180_000);
});
