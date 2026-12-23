/**
 * Unit, CLI, and planner/verifier parity tests for the fail-closed in-file
 * scoped deletion guard, GATE_PATH self-protection, manifest binding validation,
 * and anchor-head policy parity.
 *
 * Value: protects=scoped follow-up rechecks stay narrow for private helper
 *   cleanups and ordinary bug fixes while failing closed on whole-file deletes,
 *   removed or commented-out ESM/TS/CommonJS exports, sensitive or gate-path
 *   deletions, non-JS/TS pure deletions, manifest tampering, class/stampOnly
 *   escalations, and anchor-policy drift across both bin/gstack-review-plan
 *   and verifyNarrowRecheckManifest;
 * fails_when=a commented-out or removed export, sensitive/gate deletion,
 *   non-JS/TS pure deletion, tampered manifest, docs/stampOnly escalation,
 *   or policy drift routes to NEXT: scoped or verifies ok;
 * why_new=guards the new lib/gate-review-dead-removal.ts AST export guard,
 *   batched git cat-file loader, manifest binding checks, and GATE_PATH protection;
 * seam=lib/gate-review-dead-removal.ts, bin/gstack-review-plan,
 *   lib/review-exact-head-clearing.ts, lib/review-depth.ts;
 * no_claim=live LLM reviewer quality
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { promptHash } from '../lib/review-brief-check';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';
import { readBranchRoundLedger, readBranchRoundSummary } from '../lib/branch-review-rounds';
import { depthOfCommitInput, isGatePath, SCOPED_RANGE_LINES } from '../lib/review-depth';
import {
  evaluateScopedDeletionGuard,
  extractJsTsExports,
  isSensitiveDeletionPath,
  loadJsTsTexts,
  readVerifiedScopedReuseManifest,
  reviewPolicySemanticKey,
  verifyNarrowRecheckManifest,
  verifyNarrowRecheckRange,
  type NarrowRecheckManifestShape,
} from '../lib/gate-review-dead-removal';
import {
  computeExactHeadClearedPasses,
  verifyNarrowRecheckManifest as reexportedVerifyManifest,
} from '../lib/review-exact-head-clearing';
import { collectCommit } from '../lib/review-collect';

const ROOT = path.resolve(import.meta.dir, '..');
const PLAN_BIN = path.join(ROOT, 'bin', 'gstack-review-plan');

const tmps: string[] = [];
afterAll(() => {
  for (const d of tmps) fs.rmSync(d, { recursive: true, force: true });
});

function makeRepo(branch = 'feat/dead-removal') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-dead-removal-'));
  tmps.push(base);
  const dir = path.join(base, 'repo');
  const origin = path.join(base, 'origin.git');
  const home = path.join(base, 'home');
  const stateRoot = path.join(base, 'state');
  const workDir = path.join(base, 'work');
  for (const d of [dir, home, stateRoot, workDir]) fs.mkdirSync(d, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_HOME: stateRoot,
    GSTACK_NO_VOICE: '1',
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };

  const git = (args: string[], cwd = dir) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
    return (r.stdout ?? '').trim();
  };

  git(['init', '--bare', origin], base);
  git(['init', '-b', 'main'], dir);
  git(['remote', 'add', 'origin', origin], dir);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo repo\n');
  git(['add', 'README.md']);
  git(['commit', '-qm', 'init']);
  git(['push', '-q', '-u', 'origin', 'main']);
  git(['checkout', '-q', '-b', branch]);
  const slugRes = spawnSync(path.join(ROOT, 'bin', 'gstack-slug'), [], { cwd: dir, env, encoding: 'utf8', timeout: 15_000 });
  if (slugRes.status !== 0) throw new Error(`gstack-slug failed: ${slugRes.stderr}`);

  const commitFile = (rel: string, content: string, msg: string) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    git(['add', rel]);
    git(['commit', '-qm', msg]);
    return { head: git(['rev-parse', 'HEAD']), tree: git(['rev-parse', 'HEAD^{tree}']) };
  };

  const runPlan = (args: string[]) =>
    spawnSync('bun', ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', PLAN_BIN, ...args], {
      cwd: dir, env, encoding: 'utf8', timeout: 60_000,
    });

  const seedCleanFull = (head: string, tree: string, baseSha?: string) => {
    const summary = readBranchRoundSummary(dir, env, { base: 'main' })!;
    fs.mkdirSync(path.dirname(summary.file), { recursive: true });
    fs.mkdirSync(path.dirname(summary.review_log), { recursive: true });
    const ledger = readBranchRoundLedger(summary.file, summary.branch, summary.slug);
    const ts = new Date().toISOString();
    const mb = git(['merge-base', 'origin/main', head]);
    ledger.rounds = [{
      id: `dispatch:${head.slice(0, 12)}:${tree.slice(0, 12)}:1:seed`,
      round_kind: 'full', source: 'dispatch', run: 'run-seed', pass_id: 'p1',
      head, tree, wtree: tree, base: 'main', merge_base: mb,
      ...(baseSha ? { base_sha: baseSha } : {}),
      started_at: ts, completed_at: ts, status: 'clean', blocking_open: [], evidence_paths: [],
    }];
    ledger.stops = [];
    const logLines = [
      JSON.stringify({
        skill: 'review', via: 'ship', timestamp: ts, pass: 1, status: 'clean',
        review_scope: 'frozen', completed: true, converged: true, commit: head.slice(0, 7),
        commit_full: head, tree, wtree: tree, dirty: false, issues_found: 0, critical: 0,
        findings: [], review_binding: { state: 'verified', started_at: ts, start_wtree: tree, end_wtree: tree },
      }),
      JSON.stringify({
        skill: 'adversarial-review', via: 'ship', timestamp: ts, pass: 1, status: 'clean',
        completed: true, converged: true, commit: head.slice(0, 7), commit_full: head,
        tree, wtree: tree, dirty: false, findings: [],
        review_binding: { state: 'verified', started_at: ts, start_wtree: tree, end_wtree: tree },
      }),
      JSON.stringify({
        skill: 'codex-review', via: 'ship', source: 'outside', outside_provider: 'anthropic',
        outside_status: 'completed', timestamp: ts, pass: 1, status: 'clean', completed: true,
        converged: true, commit: head.slice(0, 7), commit_full: head, tree, wtree: tree,
        dirty: false, findings: [],
        review_binding: { state: 'verified', started_at: ts, start_wtree: tree, end_wtree: tree },
      }),
    ];
    fs.writeFileSync(summary.file, JSON.stringify(ledger, null, 2) + '\n');
    fs.writeFileSync(summary.review_log, logLines.join('\n') + '\n');
  };

  const makeManifest = (rangeBase: string, head: string, overrides: Partial<NarrowRecheckManifestShape> = {}): NarrowRecheckManifestShape => ({
    version: 1,
    pass: 'p2',
    base: 'main',
    diff_base: rangeBase,
    next: 'scoped',
    narrow_recheck: true,
    range_base: rangeBase,
    merge_base: git(['merge-base', 'origin/main', head]),
    bound_head: head,
    bound_tree: git(['rev-parse', `${head}^{tree}`]),
    readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', diff_base: rangeBase }],
    ...overrides,
  });

  return { dir, workDir, env, git, commitFile, runPlan, seedCleanFull, makeManifest };
}

const bigModule = (extra = '') => [
  'export function compute(x: number): number {',
  '  let total = x;',
  ...Array.from({ length: 16 }, (_, i) => `  total += ${i + 1};`),
  '  return total;',
  '}',
  extra,
].join('\n') + '\n';

describe('GATE_PATH self-protection for lib/gate-review-dead-removal.ts', () => {
  test('lib/gate-review-dead-removal.ts matches GATE_PATH, classifies as gate/full, and rejects in-file deletions', () => {
    expect(isGatePath('lib/gate-review-dead-removal.ts')).toBe(true);
    const depth = depthOfCommitInput({
      paths: ['lib/gate-review-dead-removal.ts'],
      perPath: [{ path: 'lib/gate-review-dead-removal.ts', lines: 4, binary: false }],
      added: { 'lib/gate-review-dead-removal.ts': ['const x = 1;'] },
      removed: { 'lib/gate-review-dead-removal.ts': ['const x = 0;'] },
      scope: {},
      gateTagged: 0,
    });
    expect(depth.class).toBe('gate');
    expect(depth.depth).toBe('full');

    const guard = evaluateScopedDeletionGuard({
      paths: ['lib/gate-review-dead-removal.ts'],
      removed: { 'lib/gate-review-dead-removal.ts': ['function helper() { return 1; }'] },
      added: { 'lib/gate-review-dead-removal.ts': [] },
      beforeText: { 'lib/gate-review-dead-removal.ts': 'function helper() { return 1; }\nexport const ok = true;\n' },
      afterText: { 'lib/gate-review-dead-removal.ts': 'export const ok = true;\n' },
    });
    expect(guard.allowScoped).toBe(false);
    expect(guard.reasons).toContain('sensitive_delete: lib/gate-review-dead-removal.ts');
  });
});

describe('AST-backed scoped deletion guard (ESM, TS, TSX, CJS, sensitive, non-JS/TS)', () => {
  test('allows unreferenced private helper removal, narrow replacement fixes, export style refactor, and untouched TSX generics / dynamic CJS', () => {
    const priv = evaluateScopedDeletionGuard({
      paths: ['src/formatter.ts'],
      removed: { 'src/formatter.ts': ['function deadHelper(n: number) { return n + 1; }'] },
      added: { 'src/formatter.ts': [] },
      beforeText: { 'src/formatter.ts': 'function deadHelper(n: number) { return n + 1; }\nexport function format(x: string) { return x.trim(); }\n' },
      afterText: { 'src/formatter.ts': 'export function format(x: string) { return x.trim(); }\n' },
    });
    expect(priv.allowScoped).toBe(true);

    const tsxGeneric = evaluateScopedDeletionGuard({
      paths: ['src/util.tsx'],
      removed: { 'src/util.tsx': ['function unused() { return 0; }'] },
      added: { 'src/util.tsx': [] },
      beforeText: { 'src/util.tsx': 'function unused() { return 0; }\nexport const id = <T,>(x: T) => x;\n' },
      afterText: { 'src/util.tsx': 'export const id = <T,>(x: T) => x;\n' },
    });
    expect(tsxGeneric.allowScoped).toBe(true);

    const refactorStyle = evaluateScopedDeletionGuard({
      paths: ['src/math.ts'],
      removed: { 'src/math.ts': ['export function add(a: number, b: number) { return a + b; }'] },
      added: { 'src/math.ts': ['function add(a: number, b: number) { return a + b; }', 'export { add };'] },
      beforeText: { 'src/math.ts': 'export function add(a: number, b: number) { return a + b; }\n' },
      afterText: { 'src/math.ts': 'function add(a: number, b: number) { return a + b; }\nexport { add };\n' },
    });
    expect(refactorStyle.allowScoped).toBe(true);

    const dynUnchanged = evaluateScopedDeletionGuard({
      paths: ['src/cjs.js'],
      removed: { 'src/cjs.js': ['function dead() {}'] },
      added: { 'src/cjs.js': [] },
      beforeText: { 'src/cjs.js': 'function dead() {}\nconst KEY = "foo";\nmodule.exports[KEY] = 1;\n' },
      afterText: { 'src/cjs.js': 'const KEY = "foo";\nmodule.exports[KEY] = 1;\n' },
    });
    expect(dynUnchanged.allowScoped).toBe(true);
  });

  test('fails closed on block-commented exports (0 removed lines), stringified exports, */ literals, and line-split export', () => {
    const wrappedFn = evaluateScopedDeletionGuard({
      paths: ['src/api.ts'],
      removed: { 'src/api.ts': [] },
      added: { 'src/api.ts': ['/*', '*/'] },
      beforeText: { 'src/api.ts': 'export function api() { return 1; }\n' },
      afterText: { 'src/api.ts': '/*\nexport function api() { return 1; }\n*/\n' },
    });
    expect(wrappedFn.allowScoped).toBe(false);
    expect(wrappedFn.reasons[0]).toContain('removed_export: src/api.ts');

    const stringified = evaluateScopedDeletionGuard({
      paths: ['src/api.ts'],
      removed: { 'src/api.ts': ['export function api() { return 1; }'] },
      added: { 'src/api.ts': ['const s = `export function api() { return 1; }`;'] },
      beforeText: { 'src/api.ts': 'export function api() { return 1; }\n' },
      afterText: { 'src/api.ts': 'const s = `export function api() { return 1; }`;\n' },
    });
    expect(stringified.allowScoped).toBe(false);

    const starSlashLit = evaluateScopedDeletionGuard({
      paths: ['src/api.ts'],
      removed: { 'src/api.ts': ['export function stripEnd(s: string) { return s.replace("*/", ""); }'] },
      added: { 'src/api.ts': [] },
      beforeText: { 'src/api.ts': 'export function stripEnd(s: string) { return s.replace("*/", ""); }\n' },
      afterText: { 'src/api.ts': '\n' },
    });
    expect(starSlashLit.allowScoped).toBe(false);

    const lineSplit = evaluateScopedDeletionGuard({
      paths: ['src/api.ts'],
      removed: { 'src/api.ts': ['export', 'function api() {}'] },
      added: { 'src/api.ts': [] },
      beforeText: { 'src/api.ts': 'export\nfunction api() {}\n' },
      afterText: { 'src/api.ts': '\n' },
    });
    expect(lineSplit.allowScoped).toBe(false);
  });

  test('fails closed on semicolon-less regex, nested template literals, TSX apostrophes, multiline unions, and runtime-vs-type export drops', () => {
    const afterRegex = evaluateScopedDeletionGuard({
      paths: ['src/re.ts'],
      removed: { 'src/re.ts': ['  b,'] },
      added: { 'src/re.ts': [] },
      beforeText: { 'src/re.ts': 'const a = 1, b = 2;\nexport const R = /x/g\nexport {\n  a,\n  b,\n};\n' },
      afterText: { 'src/re.ts': 'const a = 1, b = 2;\nexport const R = /x/g\nexport {\n  a,\n};\n' },
    });
    expect(afterRegex.allowScoped).toBe(false);

    const nestedTpl = evaluateScopedDeletionGuard({
      paths: ['src/tpl.ts'],
      removed: { 'src/tpl.ts': ['  bar,'] },
      added: { 'src/tpl.ts': [] },
      beforeText: { 'src/tpl.ts': 'const q = (s: string) => `\'${s.replace(/\'/g, `\'\\\'\'`)}\'`;\nconst foo = 1, bar = 2;\nexport {\n  foo,\n  bar,\n};\n' },
      afterText: { 'src/tpl.ts': 'const q = (s: string) => `\'${s.replace(/\'/g, `\'\\\'\'`)}\'`;\nconst foo = 1, bar = 2;\nexport {\n  foo,\n};\n' },
    });
    expect(nestedTpl.allowScoped).toBe(false);

    const tsxApos = evaluateScopedDeletionGuard({
      paths: ['src/view.tsx'],
      removed: { 'src/view.tsx': ['export function api() { return 1; }'] },
      added: { 'src/view.tsx': [] },
      beforeText: { 'src/view.tsx': 'export function View() { return <p>Don\'t panic</p>; }\nexport function api() { return 1; }\n' },
      afterText: { 'src/view.tsx': 'export function View() { return <p>Don\'t panic</p>; }\n' },
    });
    expect(tsxApos.allowScoped).toBe(false);

    const unionMulti = evaluateScopedDeletionGuard({
      paths: ['src/u.ts'],
      removed: { 'src/u.ts': ['  secondExport = 2;'] },
      added: { 'src/u.ts': [] },
      beforeText: { 'src/u.ts': 'type Foo = string; type Bar = number;\nexport const first:\n  | Foo\n  | Bar = "a",\n  secondExport = 2;\n' },
      afterText: { 'src/u.ts': 'type Foo = string; type Bar = number;\nexport const first:\n  | Foo\n  | Bar = "a";\n' },
    });
    expect(unionMulti.allowScoped).toBe(false);

    const runtimeVsType = evaluateScopedDeletionGuard({
      paths: ['src/rt.ts'],
      removed: { 'src/rt.ts': ['export const Foo = 1;'] },
      added: { 'src/rt.ts': [] },
      beforeText: { 'src/rt.ts': 'export type Foo = number;\nexport const Foo = 1;\n' },
      afterText: { 'src/rt.ts': 'export type Foo = number;\n' },
    });
    expect(runtimeVsType.allowScoped).toBe(false);
    expect(runtimeVsType.reasons[0]).toContain('val:Foo');
  });

  test('fails closed on CJS UMD/IIFE, multi-arg Object.assign, Object.freeze, local alias, trailing overwrite, and parse errors', () => {
    const umd = evaluateScopedDeletionGuard({
      paths: ['src/umd.js'],
      removed: { 'src/umd.js': ['  beta,'] },
      added: { 'src/umd.js': [] },
      beforeText: { 'src/umd.js': '(function () { if (typeof module !== "undefined") { module.exports = { alpha: 1, beta: 2 }; } })();\n' },
      afterText: { 'src/umd.js': '(function () { if (typeof module !== "undefined") { module.exports = { alpha: 1 }; } })();\n' },
    });
    expect(umd.allowScoped).toBe(false);

    const multiAssign = evaluateScopedDeletionGuard({
      paths: ['src/a.js'],
      removed: { 'src/a.js': ['Object.assign(module.exports, { a: 1 }, { b: 2 });'] },
      added: { 'src/a.js': ['Object.assign(module.exports, { a: 1 });'] },
      beforeText: { 'src/a.js': 'Object.assign(module.exports, { a: 1 }, { b: 2 });\n' },
      afterText: { 'src/a.js': 'Object.assign(module.exports, { a: 1 });\n' },
    });
    expect(multiAssign.allowScoped).toBe(false);

    const frozen = evaluateScopedDeletionGuard({
      paths: ['src/f.js'],
      removed: { 'src/f.js': ['module.exports = Object.freeze({ a: 1, b: 2 });'] },
      added: { 'src/f.js': ['module.exports = Object.freeze({ a: 1 });'] },
      beforeText: { 'src/f.js': 'module.exports = Object.freeze({ a: 1, b: 2 });\n' },
      afterText: { 'src/f.js': 'module.exports = Object.freeze({ a: 1 });\n' },
    });
    expect(frozen.allowScoped).toBe(false);

    const overwrite = evaluateScopedDeletionGuard({
      paths: ['src/ov.js'],
      removed: { 'src/ov.js': [] },
      added: { 'src/ov.js': ['module.exports = {};'] },
      beforeText: { 'src/ov.js': 'module.exports = { a: 1, b: 2 };\n' },
      afterText: { 'src/ov.js': 'module.exports = { a: 1, b: 2 };\nmodule.exports = {};\n' },
    });
    expect(overwrite.allowScoped).toBe(false);

    const aliasObj = evaluateScopedDeletionGuard({
      paths: ['src/al.js'],
      removed: { 'src/al.js': ['  b: 2,'] },
      added: { 'src/al.js': [] },
      beforeText: { 'src/al.js': 'const api = { a: 1, b: 2 };\nmodule.exports = api;\n' },
      afterText: { 'src/al.js': 'const api = { a: 1 };\nmodule.exports = api;\n' },
    });
    expect(aliasObj.allowScoped).toBe(false);

    const wrapperAlias = evaluateScopedDeletionGuard({
      paths: ['src/wrap.js'],
      removed: { 'src/wrap.js': ['  const api = { alpha: 1, beta: 2 };'] },
      added: { 'src/wrap.js': ['  const api = { alpha: 1 };'] },
      beforeText: { 'src/wrap.js': '(() => { const api = { alpha: 1, beta: 2 }; module.exports = api; })();\n' },
      afterText: { 'src/wrap.js': '(() => { const api = { alpha: 1 }; module.exports = api; })();\n' },
    });
    expect(wrapperAlias.allowScoped).toBe(false);
    expect(wrapperAlias.reasons[0]).toContain('cjs:beta');

    const wrapperMut = evaluateScopedDeletionGuard({
      paths: ['src/wrap-mut.js'],
      removed: { 'src/wrap-mut.js': ['  api.beta = 2;'] },
      added: { 'src/wrap-mut.js': [] },
      beforeText: { 'src/wrap-mut.js': '(() => { const api = {}; api.alpha = 1; api.beta = 2; module.exports = api; })();\n' },
      afterText: { 'src/wrap-mut.js': '(() => { const api = {}; api.alpha = 1; module.exports = api; })();\n' },
    });
    expect(wrapperMut.allowScoped).toBe(false);
    expect(wrapperMut.reasons[0]).toContain('cjs:beta');

    const postExportMut = evaluateScopedDeletionGuard({
      paths: ['src/post-mut.js'],
      removed: { 'src/post-mut.js': ['api.beta = 2;'] },
      added: { 'src/post-mut.js': [] },
      beforeText: { 'src/post-mut.js': '(() => { const api = { alpha: 1 }; module.exports = api; api.beta = 2; })();\n' },
      afterText: { 'src/post-mut.js': '(() => { const api = { alpha: 1 }; module.exports = api; })();\n' },
    });
    expect(postExportMut.allowScoped).toBe(false);
    expect(postExportMut.reasons[0]).toContain('cjs:beta');

    const spreadAlias = evaluateScopedDeletionGuard({
      paths: ['src/spread.js'],
      removed: { 'src/spread.js': ['const api = { alpha: 1, beta: 2 };'] },
      added: { 'src/spread.js': ['const api = { alpha: 1 };'] },
      beforeText: { 'src/spread.js': 'const api = { alpha: 1, beta: 2 };\nmodule.exports = { ...api };\n' },
      afterText: { 'src/spread.js': 'const api = { alpha: 1 };\nmodule.exports = { ...api };\n' },
    });
    expect(spreadAlias.allowScoped).toBe(false);
    expect(spreadAlias.reasons[0]).toContain('cjs:beta');

    const blockExportOuterMut = evaluateScopedDeletionGuard({
      paths: ['src/block-outer.js'],
      removed: { 'src/block-outer.js': ['api.beta = 2;'] },
      added: { 'src/block-outer.js': [] },
      beforeText: { 'src/block-outer.js': 'const api = { alpha: 1 };\nif (typeof module !== "undefined") { module.exports = api; }\napi.beta = 2;\n' },
      afterText: { 'src/block-outer.js': 'const api = { alpha: 1 };\nif (typeof module !== "undefined") { module.exports = api; }\n' },
    });
    expect(blockExportOuterMut.allowScoped).toBe(false);
    expect(blockExportOuterMut.reasons[0]).toContain('cjs:beta');

    const iifeExportOuterMut = evaluateScopedDeletionGuard({
      paths: ['src/iife-outer.js'],
      removed: { 'src/iife-outer.js': ['api.beta = 2;'] },
      added: { 'src/iife-outer.js': [] },
      beforeText: { 'src/iife-outer.js': 'const api = { alpha: 1 };\n(() => { module.exports = api; })();\napi.beta = 2;\n' },
      afterText: { 'src/iife-outer.js': 'const api = { alpha: 1 };\n(() => { module.exports = api; })();\n' },
    });
    expect(iifeExportOuterMut.allowScoped).toBe(false);
    expect(iifeExportOuterMut.reasons[0]).toContain('cjs:beta');

    const fnExportMut = evaluateScopedDeletionGuard({
      paths: ['src/debug.js'],
      removed: { 'src/debug.js': ['debug.enable = enable;'] },
      added: { 'src/debug.js': [] },
      beforeText: { 'src/debug.js': 'function debug() {}\nmodule.exports = debug;\ndebug.enable = enable;\n' },
      afterText: { 'src/debug.js': 'function debug() {}\nmodule.exports = debug;\n' },
    });
    expect(fnExportMut.allowScoped).toBe(false);
    expect(fnExportMut.reasons[0]).toContain('cjs:enable');

    const fnExportBlockMut = evaluateScopedDeletionGuard({
      paths: ['src/debug-blk.js'],
      removed: { 'src/debug-blk.js': ['debug.enable = enable;'] },
      added: { 'src/debug-blk.js': [] },
      beforeText: { 'src/debug-blk.js': 'function debug() {}\nif (typeof module !== "undefined") { module.exports = debug; }\ndebug.enable = enable;\n' },
      afterText: { 'src/debug-blk.js': 'function debug() {}\nif (typeof module !== "undefined") { module.exports = debug; }\n' },
    });
    expect(fnExportBlockMut.allowScoped).toBe(false);
    expect(fnExportBlockMut.reasons[0]).toContain('cjs:enable');

    const paramExportMut = evaluateScopedDeletionGuard({
      paths: ['src/param.js'],
      removed: { 'src/param.js': ['api.beta = 2;'] },
      added: { 'src/param.js': [] },
      beforeText: { 'src/param.js': 'function f(api) { module.exports = api; api.beta = 2; }\n' },
      afterText: { 'src/param.js': 'function f(api) { module.exports = api; }\n' },
    });
    expect(paramExportMut.allowScoped).toBe(false);
    expect(paramExportMut.reasons[0]).toContain('cjs:beta');

    const tsExportEq = evaluateScopedDeletionGuard({
      paths: ['src/ts-eq.ts'],
      removed: { 'src/ts-eq.ts': ['b: 2'] },
      added: { 'src/ts-eq.ts': [] },
      beforeText: { 'src/ts-eq.ts': 'export = { a: 1, b: 2 };\n' },
      afterText: { 'src/ts-eq.ts': 'export = { a: 1 };\n' },
    });
    expect(tsExportEq.allowScoped).toBe(false);
    expect(tsExportEq.reasons[0]).toContain('cjs:b');

    const typeNsDrop = evaluateScopedDeletionGuard({
      paths: ['src/ns-type.ts'],
      removed: { 'src/ns-type.ts': ['export * as ns from "./x";'] },
      added: { 'src/ns-type.ts': ['export type * as ns from "./x";'] },
      beforeText: { 'src/ns-type.ts': 'export * as ns from "./x";\n' },
      afterText: { 'src/ns-type.ts': 'export type * as ns from "./x";\n' },
    });
    expect(typeNsDrop.allowScoped).toBe(false);
    expect(typeNsDrop.reasons[0]).toContain('val:*as:ns');

    const selfExtendSpread = evaluateScopedDeletionGuard({
      paths: ['src/self-ext.js'],
      removed: { 'src/self-ext.js': ['exports.b = 2;'] },
      added: { 'src/self-ext.js': [] },
      beforeText: { 'src/self-ext.js': 'exports.a = 1;\nexports.b = 2;\nmodule.exports = { ...exports, c: 3 };\n' },
      afterText: { 'src/self-ext.js': 'exports.a = 1;\nmodule.exports = { ...exports, c: 3 };\n' },
    });
    expect(selfExtendSpread.allowScoped).toBe(false);
    expect(selfExtendSpread.reasons[0]).toContain('cjs:b');

    const selfExtendAssign = evaluateScopedDeletionGuard({
      paths: ['src/self-assign.js'],
      removed: { 'src/self-assign.js': ['exports.b = 2;'] },
      added: { 'src/self-assign.js': [] },
      beforeText: { 'src/self-assign.js': 'exports.a = 1;\nexports.b = 2;\nmodule.exports = Object.assign(module.exports, { c: 3 });\n' },
      afterText: { 'src/self-assign.js': 'exports.a = 1;\nmodule.exports = Object.assign(module.exports, { c: 3 });\n' },
    });
    expect(selfExtendAssign.allowScoped).toBe(false);
    expect(selfExtendAssign.reasons[0]).toContain('cjs:b');

    const exportsAlias = evaluateScopedDeletionGuard({
      paths: ['src/exp-alias.js'],
      removed: { 'src/exp-alias.js': ['e.bar = 2;'] },
      added: { 'src/exp-alias.js': [] },
      beforeText: { 'src/exp-alias.js': 'const e = exports;\ne.foo = 1;\ne.bar = 2;\n' },
      afterText: { 'src/exp-alias.js': 'const e = exports;\ne.foo = 1;\n' },
    });
    expect(exportsAlias.allowScoped).toBe(false);
    expect(exportsAlias.reasons[0]).toContain('cjs:bar');

    const nsNested = evaluateScopedDeletionGuard({
      paths: ['src/ns-nested.ts'],
      removed: { 'src/ns-nested.ts': ['export const b = 2;'] },
      added: { 'src/ns-nested.ts': [] },
      beforeText: { 'src/ns-nested.ts': 'export namespace Outer { export const a = 1; export const b = 2; }\nexport import Alias = Outer.a;\n' },
      afterText: { 'src/ns-nested.ts': 'export namespace Outer { export const a = 1; }\nexport import Alias = Outer.a;\n' },
    });
    expect(nsNested.allowScoped).toBe(false);
    expect(nsNested.reasons[0]).toContain('val:Outer.b');

    const tsImportEqDrop = evaluateScopedDeletionGuard({
      paths: ['src/ts-imp.ts'],
      removed: { 'src/ts-imp.ts': ['export import Alias = Outer.a;'] },
      added: { 'src/ts-imp.ts': [] },
      beforeText: { 'src/ts-imp.ts': 'namespace Outer { export const a = 1; }\nexport import Alias = Outer.a;\n' },
      afterText: { 'src/ts-imp.ts': 'namespace Outer { export const a = 1; }\n' },
    });
    expect(tsImportEqDrop.allowScoped).toBe(false);
    expect(tsImportEqDrop.reasons[0]).toContain('val:Alias');

    const parseFail = evaluateScopedDeletionGuard({
      paths: ['src/broken.ts'],
      removed: { 'src/broken.ts': ['x'] },
      added: { 'src/broken.ts': [] },
      beforeText: { 'src/broken.ts': 'export const a = 1;\n' },
      afterText: { 'src/broken.ts': 'export const a = {{{;\n' },
    });
    expect(parseFail.allowScoped).toBe(false);
    expect(parseFail.reasons[0]).toContain('export_parse_failed');

    const extracted = extractJsTsExports('src/all.ts', 'export default class C {}\nexport * from "./x";\nexport namespace N {}\nexport enum E { A }\nexport interface I {}\n');
    expect(extracted.ok).toBe(true);
    if (extracted.ok) {
      expect(extracted.exports.has('val:default')).toBe(true);
      expect(extracted.exports.has('val:*:./x')).toBe(true);
      expect(extracted.exports.has('val:N')).toBe(true);
      expect(extracted.exports.has('val:E')).toBe(true);
      expect(extracted.exports.has('type:I')).toBe(true);
    }
  });

  test('fails closed on whole-file delete, sensitive paths, and non-JS/TS pure deletes while allowing non-JS/TS replacements', () => {
    expect(evaluateScopedDeletionGuard({ paths: ['src/old.ts'], deleted: ['src/old.ts'] }).allowScoped).toBe(false);
    expect(evaluateScopedDeletionGuard({
      paths: ['src/auth/token.ts'],
      removed: { 'src/auth/token.ts': ['function dead() {}'] },
      added: { 'src/auth/token.ts': [] },
      beforeText: { 'src/auth/token.ts': 'function dead() {}\nexport const ok = 1;\n' },
      afterText: { 'src/auth/token.ts': 'export const ok = 1;\n' },
    }).reasons).toContain('sensitive_delete: src/auth/token.ts');

    const shPureDel = evaluateScopedDeletionGuard({
      paths: ['scripts/util.sh'],
      removed: { 'scripts/util.sh': ['echo old'] },
      added: { 'scripts/util.sh': [] },
      blocks: { 'scripts/util.sh': [{ removed: ['echo old'], added: [] }] },
    });
    expect(shPureDel.allowScoped).toBe(false);
    expect(shPureDel.reasons).toContain('non_js_ts_pure_delete: scripts/util.sh');

    const shReplace = evaluateScopedDeletionGuard({
      paths: ['scripts/util.sh'],
      removed: { 'scripts/util.sh': ['echo old'] },
      added: { 'scripts/util.sh': ['echo new'] },
      blocks: { 'scripts/util.sh': [{ removed: ['echo old'], added: ['echo new'] }] },
    });
    expect(shReplace.allowScoped).toBe(true);
  });
});

describe('CLI planner & verifyNarrowRecheckManifest parity, bindings, drift, and batched loading', () => {
  test('positive, negative, manifest tampering, commented-out exports, runtimeLines 150/151, base-merge parity, and anchor_policy_drift', () => {
    expect(reexportedVerifyManifest).toBe(verifyNarrowRecheckManifest);
    const fx = makeRepo('feat/parity-full');
    fx.git(['checkout', '-q', 'main']);
    fs.mkdirSync(path.join(fx.dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(fx.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review_exclude_paths: ['generated/**'],
      review: { risk_paths: ['src/critical/**'] },
    }, null, 2) + '\n');
    fx.git(['add', '-A']);
    fx.git(['commit', '-qm', 'chore: add base policy']);
    fx.git(['push', '-q', 'origin', 'main']);
    const base1 = fx.git(['rev-parse', 'origin/main']);
    fx.git(['checkout', '-q', '-B', 'feat/parity-full', 'main']);

    const baseSrc = [
      'function deadLocalHelper(n: number): number {',
      '  return n + 1;',
      '}',
      bigModule('export function publicApi(x: number): number { return x * 2; }'),
    ].join('\n');
    fx.commitFile('generated/summary.md', '# generated\n', 'chore: add generated file');
    fx.commitFile('scripts/util.py', 'def one():\n    return 1\n\ndef two():\n    return 2\n', 'chore: add python util');
    const h1 = fx.commitFile('src/formatter.ts', baseSrc, 'feat: formatter with private helper and export');
    fx.seedCleanFull(h1.head, h1.tree, base1);

    // 1. Positive: private helper removal + multi-byte UTF-8 comment. The planner sends both readers; the verifier still accepts a narrow recheck an older gstack ran
    const hPriv = fx.commitFile('src/formatter.ts', '// café — résumé\n' + bigModule('export function publicApi(x: number): number { return x * 2; }'), 'refactor: drop private helper');
    const privPlan = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout);
    const privVer = verifyNarrowRecheckManifest({ workdir: fx.dir, head: hPriv.head, base: 'main', env: fx.env, manifest: fx.makeManifest(h1.head, hPriv.head) });
    expect([privPlan.next.step, privPlan.dispatches.map((d: { role: string }) => d.role)]).toEqual(['full', ['red-team', 'outside-voice']]);
    expect(privVer.ok).toBe(true);
    expect(privVer.excluded).toEqual(['generated/summary.md']);
    expect(privVer.riskPaths).toEqual(['src/critical/**']);

    // 2. Manifest tampering checks fail closed
    expect(verifyNarrowRecheckManifest({ workdir: fx.dir, head: hPriv.head, base: 'main', env: fx.env, manifest: fx.makeManifest(h1.head, hPriv.head, { diff_base: hPriv.head }) }).reasons).toContain('diff_base_mismatch');
    expect(verifyNarrowRecheckManifest({ workdir: fx.dir, head: hPriv.head, base: 'main', env: fx.env, manifest: fx.makeManifest(h1.head, hPriv.head, { bound_head: undefined }) }).reasons).toContain('bound_head_mismatch');
    expect(verifyNarrowRecheckManifest({ workdir: fx.dir, head: hPriv.head, base: 'main', env: fx.env, manifest: fx.makeManifest(h1.head, hPriv.head, { bound_tree: '0'.repeat(40) }) }).reasons).toContain('bound_tree_mismatch');
    expect(verifyNarrowRecheckManifest({ workdir: fx.dir, head: hPriv.head, base: 'main', env: fx.env, manifest: fx.makeManifest(h1.head, hPriv.head, { base: 'wrong-branch' }) }).reasons).toContain('base_mismatch');
    expect(verifyNarrowRecheckManifest({ workdir: fx.dir, head: hPriv.head, base: 'main', env: fx.env, manifest: fx.makeManifest(h1.head, hPriv.head, { voices_only: true }) }).reasons).toContain('disallowed_manifest_mode');
    expect(verifyNarrowRecheckManifest({ workdir: fx.dir, head: hPriv.head, base: 'main', env: fx.env, manifest: fx.makeManifest(h1.head, hPriv.head, { readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', diff_base: hPriv.head }] }) }).reasons).toContain('reader_diff_base_mismatch');

    // 3. Commented-out export (0 removed lines!) fails closed in BOTH planner and verifier
    fx.git(['reset', '--hard', '-q', h1.head]);
    const hComment = fx.commitFile('src/formatter.ts', baseSrc.replace('export function publicApi(x: number): number { return x * 2; }', '/*\nexport function publicApi(x: number): number { return x * 2; }\n*/'), 'refactor: comment out export');
    const cmtPlan = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout);
    const cmtVer = verifyNarrowRecheckManifest({ workdir: fx.dir, head: hComment.head, base: 'main', env: fx.env, manifest: fx.makeManifest(h1.head, hComment.head) });
    expect(cmtPlan.next.step).toBe('full');
    expect(cmtVer.ok).toBe(false);
    expect(cmtVer.reasons.some(r => r.startsWith('removed_export:'))).toBe(true);

    // 4. runtimeLines 150 vs 151 boundary in the verifier; the planner sends both readers either way
    fx.git(['reset', '--hard', '-q', h1.head]);
    const lines150 = Array.from({ length: SCOPED_RANGE_LINES }, (_, i) => `const v${i} = ${i};`).join('\n');
    const h150 = fx.commitFile('src/formatter.ts', baseSrc + lines150 + '\n', 'feat: 150 lines');
    const plan150 = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout);
    const ver150 = verifyNarrowRecheckManifest({ workdir: fx.dir, head: h150.head, base: 'main', env: fx.env, manifest: fx.makeManifest(h1.head, h150.head) });
    expect([plan150.next.step, plan150.dispatches.map((d: { role: string }) => d.role)]).toEqual(['full', ['red-team', 'outside-voice']]);
    expect(ver150.ok).toBe(true);

    fx.git(['reset', '--hard', '-q', h1.head]);
    const lines151 = Array.from({ length: SCOPED_RANGE_LINES + 1 }, (_, i) => `const v${i} = ${i};`).join('\n');
    const h151 = fx.commitFile('src/formatter.ts', baseSrc + lines151 + '\n', 'feat: 151 lines');
    const plan151 = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout);
    const ver151 = verifyNarrowRecheckManifest({ workdir: fx.dir, head: h151.head, base: 'main', env: fx.env, manifest: fx.makeManifest(h1.head, h151.head) });
    expect(plan151.next.step).toBe('full');
    expect(ver151.ok).toBe(false);
    expect(ver151.reasons).toContain('runtime_lines_over_limit');

    // 5. Non-JS/TS pure delete & risk_paths fail closed in BOTH planner and verifier
    fx.git(['reset', '--hard', '-q', h1.head]);
    const hPy = fx.commitFile('scripts/util.py', 'def one():\n    return 1\n', 'refactor: drop python helper');
    expect(JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout).next.step).toBe('full');
    expect(verifyNarrowRecheckManifest({ workdir: fx.dir, head: hPy.head, base: 'main', env: fx.env, manifest: fx.makeManifest(h1.head, hPy.head) }).reasons.some(r => r.startsWith('non_js_ts_pure_delete:'))).toBe(true);

    fx.git(['reset', '--hard', '-q', h1.head]);
    const hRisk = fx.commitFile('src/critical/core.ts', 'export const CORE = 1;\n', 'feat: risk path');
    expect(JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout).next.step).toBe('full');
    expect(verifyNarrowRecheckManifest({ workdir: fx.dir, head: hRisk.head, base: 'main', env: fx.env, manifest: fx.makeManifest(h1.head, hRisk.head) }).ok).toBe(false);

    // 6. Anchor policy drift on origin/main fails closed in BOTH planner and verifier
    fx.git(['reset', '--hard', '-q', hPriv.head]);
    fx.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fx.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review_exclude_paths: [],
      review: { risk_paths: ['src/critical/**'] },
    }, null, 2) + '\n');
    fx.git(['add', '-A']);
    fx.git(['commit', '-qm', 'chore: change ship-policy on main']);
    fx.git(['push', '-q', 'origin', 'main']);
    fx.git(['checkout', '-q', 'feat/parity-full']);
    const driftPlan = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout);
    const driftVer = verifyNarrowRecheckManifest({ workdir: fx.dir, head: hPriv.head, base: 'main', env: fx.env, manifest: fx.makeManifest(h1.head, hPriv.head, { base_sha: base1 }) });
    expect(driftPlan.next.step).toBe('full');
    expect(driftVer.ok).toBe(false);
    expect(driftVer.reasons).toContain('anchor_policy_drift');

    // 7. loadJsTsTexts fails closed on unreadable ref
    const badCommit = collectCommit(fx.dir, h1.head, hPriv.head);
    const badLoad = loadJsTsTexts(fx.dir, '0'.repeat(40), hPriv.head, badCommit, new Set());
    expect(badLoad.ok).toBe(false);
  }, 120_000);

  test('verifyNarrowRecheckManifest preserves SCOPE_ERROR=unmatched when narrow range touches only an unrecognized code file', () => {
    const fx = makeRepo('feat/unmatched-scope');
    fx.commitFile('src/app.ts', bigModule('export const ok = 1;'), 'feat: add ts file');
    const h1 = fx.commitFile('src/math.c', 'int add(int a, int b) { return a + b; }\n', 'feat: add c file');
    fx.seedCleanFull(h1.head, h1.tree, fx.git(['rev-parse', 'origin/main']));
    const h2 = fx.commitFile('src/math.c', 'int add(int a, int b) { return a + b + 0; }\n', 'fix: tweak c file');
    const plan = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout);
    const ver = verifyNarrowRecheckManifest({ workdir: fx.dir, head: h2.head, base: 'main', env: fx.env, manifest: fx.makeManifest(h1.head, h2.head) });
    expect(plan.next.step).toBe('full');
    expect(ver.ok).toBe(false);
    expect(ver.reasons).toContain('range_depth_error');
  }, 60_000);

  test('verifyNarrowRecheckManifest rejects docs -> tests class escalation and readVerifiedScopedReuseManifest validates bindings', () => {
    const fx = makeRepo('feat/docs-to-tests');
    const d1 = fx.commitFile('docs/guide.md', '# Guide\nHello\n', 'docs: add guide');
    const d2 = fx.commitFile('test/new.test.ts', 'export const x = 1;\n', 'test: add test');
    const res = verifyNarrowRecheckManifest({ workdir: fx.dir, head: d2.head, base: 'main', env: fx.env, manifest: fx.makeManifest(d1.head, d2.head) });
    expect(res.ok).toBe(false);
    expect(res.reasons).toContain('whole_or_prior_escalated');

    expect(readVerifiedScopedReuseManifest({}, d1.head, d2.head, d2.tree).ok).toBe(false);
    const mfDir = path.join(fx.workDir, 'mf-check');
    fs.mkdirSync(mfDir, { recursive: true });
    fs.writeFileSync(path.join(mfDir, 'pass-manifest.json'), JSON.stringify(fx.makeManifest(d1.head, d2.head)));
    const baseMb = fx.git(['rev-parse', 'origin/main']);
    expect(readVerifiedScopedReuseManifest({ out: mfDir }, d1.head, d2.head, d2.tree, 'main', baseMb).ok).toBe(true);
    expect(readVerifiedScopedReuseManifest({ out: mfDir }, d2.head, d2.head, d2.tree, 'main', baseMb).reason).toBe('range_base_mismatch');
    expect(readVerifiedScopedReuseManifest({ out: mfDir }, d1.head, d2.head, d2.tree, 'wrong-base', baseMb).reason).toBe('base_mismatch');
    expect(readVerifiedScopedReuseManifest({ out: mfDir }, d1.head, d2.head, d2.tree, 'main', '0'.repeat(40)).reason).toBe('merge_base_mismatch');

    // Omitted diff_base on outside-voice falls back to rangeBase (!= merge_base) and must fail closed in both readVerifiedScopedReuseManifest and validateManifestBindings
    const badVoiceDir = path.join(fx.workDir, 'mf-bad-voice');
    fs.mkdirSync(badVoiceDir, { recursive: true });
    const badVoiceMf = fx.makeManifest(d1.head, d2.head, { readers: [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices' }] });
    fs.writeFileSync(path.join(badVoiceDir, 'pass-manifest.json'), JSON.stringify(badVoiceMf));
    expect(readVerifiedScopedReuseManifest({ out: badVoiceDir }, d1.head, d2.head, d2.tree, 'main', baseMb).reason).toBe('reader_diff_base_mismatch');
    expect(verifyNarrowRecheckManifest({ workdir: fx.dir, head: d2.head, base: 'main', env: fx.env, manifest: badVoiceMf }).reasons).toContain('reader_diff_base_mismatch');

    // Symlinked pass-manifest.json fails closed
    const symDir = path.join(fx.workDir, 'mf-sym');
    fs.mkdirSync(symDir, { recursive: true });
    fs.symlinkSync(path.join(mfDir, 'pass-manifest.json'), path.join(symDir, 'pass-manifest.json'));
    expect(readVerifiedScopedReuseManifest({ out: symDir }, d1.head, d2.head, d2.tree, 'main', baseMb).reason).toBe('symlinked_scoped_manifest');
  }, 60_000);

  test('verifyNarrowRecheckRange hydrates kept deferred pure deletes and enforces wholeClassInput.excluded', () => {
    const fx = makeRepo('feat/deferred-hydration');
    fx.git(['checkout', '-q', 'main']);
    fs.mkdirSync(path.join(fx.dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(fx.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review_exclude_paths: ['assets/**', 'scripts/**'],
    }, null, 2) + '\n');
    fx.git(['add', '-A']);
    fx.git(['commit', '-qm', 'chore: add exclude policy']);
    fx.git(['push', '-q', 'origin', 'main']);
    const baseSha = fx.git(['rev-parse', 'origin/main']);
    fx.git(['checkout', '-q', '-B', 'feat/deferred-hydration', 'main']);

    fx.commitFile('assets/out.json', '{"v":1}\n', 'chore: add asset');
    const h1 = fx.commitFile('scripts/worker.py', 'def keep():\n    return 1\n\ndef drop():\n    return 2\n', 'feat: add worker');
    const h2 = fx.commitFile('scripts/worker.py', 'def keep():\n    return 1\n', 'refactor: drop python fn');

    // deferExcludedDeletes=true leaves removed[] empty and blocks[p]=[] until hydrateRemoved runs with anchorPolicy.excluded
    const deferredCommit = collectCommit(fx.dir, h1.head, h2.head, { deferExcludedDeletes: true });
    expect(deferredCommit.deferredRemoved).toContain('scripts/worker.py');
    const wholeCommit = collectCommit(fx.dir, baseSha, h2.head);
    const rangeRes = verifyNarrowRecheckRange({
      root: fx.dir, policyRef: baseSha, ref: 'main', rangeBase: h1.head, rangeHead: h2.head,
      priorPaths: new Set(['scripts/worker.py', 'assets/out.json']),
      wholeClassInput: { ...wholeCommit, scope: { SCOPE_BACKEND: 'true' }, gateTagged: 0 },
      stamps: new Set(), scope: { SCOPE_BACKEND: 'true' }, gateTagged: 0, gateTaggedPaths: new Set(),
      context: 'test', commit: deferredCommit,
    });
    expect(rangeRes.ok).toBe(false);
    expect(rangeRes.reasons).toContain('non_js_ts_pure_delete: scripts/worker.py');

    // wholeClassInput.excluded path fails closed even when not excluded on the narrow range
    const h3 = fx.commitFile('assets/out.json', '{"v":2}\n', 'chore: update asset');
    const c3 = collectCommit(fx.dir, h2.head, h3.head);
    const wholeExclRes = verifyNarrowRecheckRange({
      root: fx.dir, policyRef: baseSha, ref: 'main', rangeBase: h2.head, rangeHead: h3.head,
      priorPaths: new Set(['scripts/worker.py', 'assets/out.json']),
      wholeClassInput: { ...wholeCommit, scope: { SCOPE_BACKEND: 'true' }, gateTagged: 0, excluded: new Set(['assets/out.json']) },
      stamps: new Set(), scope: { SCOPE_DOCS: 'true' }, gateTagged: 0, gateTaggedPaths: new Set(),
      context: 'test', commit: c3,
    });
    expect(wholeExclRes.ok).toBe(false);
    expect(wholeExclRes.reasons).toContain('narrow_excluded_path');
  }, 60_000);

  test('verifyNarrowRecheckManifest rejects money-targeted data files and fails closed on gate-diff failure', () => {
    const fx = makeRepo('feat/targeted-money');
    fx.commitFile('src/app.ts', bigModule('export const ok = 1;'), 'feat: app');
    const h1 = fx.commitFile('data/billing.json', '{"spend_cap": 500}\n', 'feat: add billing config');
    const h2 = fx.commitFile('src/app.ts', bigModule('export const ok = 1; // tweak'), 'fix: tiny comment');
    const moneyVer = verifyNarrowRecheckManifest({ workdir: fx.dir, head: h2.head, base: 'main', env: fx.env, manifest: fx.makeManifest(h1.head, h2.head) });
    expect(moneyVer.ok).toBe(false);
    expect(moneyVer.reasons).toContain('whole_or_prior_targeted_risk');

    // Broken gate-diff fails closed even on a clean non-money PR
    const fx2 = makeRepo('feat/gate-diff-fail');
    const g1 = fx2.commitFile('src/ok.ts', bigModule('export const x = 1;'), 'feat: ok');
    const g2 = fx2.commitFile('src/ok.ts', bigModule('export const x = 1; // note'), 'fix: note');
    const emptyBin = path.join(fx2.workDir, 'empty-bin');
    fs.mkdirSync(emptyBin, { recursive: true });
    const failGate = verifyNarrowRecheckManifest({
      workdir: fx2.dir, head: g2.head, base: 'main',
      env: { ...fx2.env, PATH: emptyBin },
      manifest: fx2.makeManifest(g1.head, g2.head),
    });
    expect(failGate.ok).toBe(false);
    expect(failGate.reasons).toContain('gate_scan_unavailable');
  }, 60_000);
});

describe('computeExactHeadClearedPasses full-pass-only invariant (non-vacuous control vs scoped)', () => {
  test('clears Pass 1 when Pass 2 is full, and refuses clearing when the exact same Pass 2 is scoped', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-clearing-nonvac-'));
    tmps.push(tmp);
    const work = path.join(tmp, 'repo');
    const runRoot = path.join(tmp, 'ship-run');
    fs.mkdirSync(path.join(work, 'src'), { recursive: true });
    fs.mkdirSync(runRoot, { recursive: true });

    const git = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: work, encoding: 'utf8', timeout: 30_000 });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
      return (r.stdout ?? '').trim();
    };
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test Author');
    fs.writeFileSync(path.join(work, 'src', 'a.ts'), 'export const a = 1;\n');
    git('add', '.'); git('commit', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    git('checkout', '-qb', 'feat');
    fs.writeFileSync(path.join(work, 'src', 'a.ts'), 'export const a = 2;\n');
    git('add', '.'); git('commit', '-qm', 'p1 change');
    const c1 = git('rev-parse', 'HEAD'), t1 = git('rev-parse', 'HEAD^{tree}');
    fs.writeFileSync(path.join(work, 'src', 'a.ts'), 'export const a = 3;\n');
    git('add', '.'); git('commit', '-qm', 'p2 fix');
    const c2 = git('rev-parse', 'HEAD'), t2 = git('rev-parse', 'HEAD^{tree}');

    const shaOf = (s: string) => promptHash(s);
    const t1Full = `${t1} ${work}`, t2Full = `${t2} ${work}`;
    const SINCE = '2026-12-17T00:00:00Z';

    const writePass = (dirName: string, treeFull: string, nextStep: 'full' | 'scoped', diffBase: string) => {
      const dir = path.join(runRoot, dirName);
      fs.mkdirSync(dir, { recursive: true });
      const pf = path.join(dir, 'sb.prompt.md');
      const of = path.join(dir, 'sb.out.txt');
      const pt = `prompt ${dirName} ${treeFull}`;
      const ot = `REVIEWED_TREE: ${treeFull}\nREVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n`;
      fs.writeFileSync(pf, pt);
      fs.writeFileSync(of, ot);
      const merged = path.join(dir, 'merged.jsonl');
      const judged = path.join(dir, 'judged.jsonl');
      const ledger = path.join(dir, 'review-ledger.jsonl');
      const manifest = path.join(dir, 'pass-manifest.json');
      fs.writeFileSync(merged, '');
      fs.writeFileSync(judged, '');
      const events = [
        { event: 'rendered', reader: 'specialist-batched', role: 'specialist-batched', pass: dirName, tree: treeFull, file: pf, sha256: shaOf(pt), diff_base: diffBase },
        { event: 'sent', reader: 'specialist-batched', pass: dirName, sha256: shaOf(pt) },
        { event: 'output', reader: 'specialist-batched', pass: dirName, tree: treeFull, reported_tree: treeFull, tree_ok: true, file: of, sha256: shaOf(ot), review: true, ids: [], merged },
        { event: 'judge', ok: true, judged, judged_sha256: shaOf(''), merged, merged_ids: [], dropped: [], downgraded: [], unexplained: [], invalid: [], added: 0, promoted: 0, folded: 0, dismissed: 0 },
      ];
      fs.writeFileSync(ledger, events.map(e => JSON.stringify(e)).join('\n') + '\n');
      fs.writeFileSync(manifest, JSON.stringify({
        version: 1, pass: dirName, base: 'main', diff_base: diffBase, next: nextStep,
        ...(nextStep === 'scoped' ? { narrow_recheck: true, range_base: c1, merge_base: baseSha, bound_head: c2, bound_tree: t2 } : {}),
        out: dir, ledger, merged, review_exclude: { state: 'none' },
        readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', checklists: ['testing'], diff_base: diffBase }],
      }, null, 2));
      return { ledger };
    };

    const mkRow = (pass: number, commit: string, tree: string, clean: boolean, extra?: Record<string, unknown>) => ({
      skill: 'review', via: 'ship', pass, review_scope: 'all', completed: true, converged: clean,
      status: clean ? 'clean' : 'issues_found', commit_full: commit, tree, wtree: tree,
      timestamp: `2026-12-17T00:0${pass}:00Z`,
      review_binding: { state: 'verified', started_at: `2026-12-17T00:0${pass}:00Z`, start_wtree: tree, end_wtree: tree },
      findings: [], ...(extra ?? {}),
    });

    const stages = {
      review_complete: true, workdir_clean: true, tree: t2, incomplete: [], stale: [],
      bound: [{ reader: 'specialist-batched', stage: 'specialists', role: 'specialist-batched', lane: 'functional', mandatory: true, status: 'bound', tree: t2 }],
    } as any;
    const p1Blockers = [{ id: 'specialist-batched#1', key: 'p1/specialist-batched#1', locus: 'src/a.ts:1' }];
    const ledgerPasses = [{ name: 'p1', started: 1000, fixCheck: false }, { name: 'p2', started: 2000, fixCheck: false }];

    // Control: full Pass 2 MUST clear Pass 1 (proves fixture is non-vacuous)
    const p1 = writePass('p1', t1Full, 'full', baseSha);
    const p2Full = writePass('p2', t2Full, 'full', baseSha);
    const fullRes = computeExactHeadClearedPasses({
      workdir: work, head: c2, base: 'main', since: SINCE, run: runRoot,
      files: [p1.ledger, p2Full.ledger],
      rows: [mkRow(1, c1, t1, false), mkRow(2, c2, t2, true)],
      ledgers: [p1Blockers, []],
      ledgerPasses,
      runStages: stages,
    });
    expect([...fullRes.clearedPassNumbers]).toEqual([1]);

    // Scoped Pass 2 on exact same fixture MUST NOT clear Pass 1
    const p2Scoped = writePass('p2', t2Full, 'scoped', c1);
    const scopedRes = computeExactHeadClearedPasses({
      workdir: work, head: c2, base: 'main', since: SINCE, run: runRoot,
      files: [p1.ledger, p2Scoped.ledger],
      rows: [mkRow(1, c1, t1, false), mkRow(2, c2, t2, true, { scope: 'scoped' })],
      ledgers: [p1Blockers, []],
      ledgerPasses,
      runStages: stages,
    });
    expect([...scopedRes.clearedPassNumbers]).toEqual([]);
  }, 60_000);

  test('dotted TS namespaces, ambient modules, string-literal namespace re-exports, TS-asserted/conditional CJS, and camelCase sensitive paths fail closed', () => {
    const dotted = extractJsTsExports('src/ns.ts', 'export namespace A.B.C { export const x = 1; export type T = string; }\n');
    expect(dotted.ok).toBe(true);
    if (dotted.ok) {
      expect(dotted.exports.has('val:A')).toBe(true);
      expect(dotted.exports.has('val:A.B')).toBe(true);
      expect(dotted.exports.has('val:A.B.C')).toBe(true);
      expect(dotted.exports.has('val:A.B.C.x')).toBe(true);
      expect(dotted.exports.has('type:A.B.C.T')).toBe(true);
    }
    const dottedDrop = evaluateScopedDeletionGuard({
      paths: ['src/ns.ts'],
      beforeText: { 'src/ns.ts': 'export namespace A.B { export const x = 1; export const y = 2; }\n' },
      afterText: { 'src/ns.ts': 'export namespace A.B { export const x = 1; }\n' },
    });
    expect(dottedDrop.allowScoped).toBe(false);
    expect(dottedDrop.reasons.some(r => r.includes('val:A.B.y'))).toBe(true);

    const ambientDrop = evaluateScopedDeletionGuard({
      paths: ['src/types.d.ts'],
      beforeText: { 'src/types.d.ts': "declare module 'pkg' {\n  function alpha(): void;\n  function beta(): void;\n}\n" },
      afterText: { 'src/types.d.ts': "declare module 'pkg' {\n  function alpha(): void;\n}\n" },
    });
    expect(ambientDrop.allowScoped).toBe(false);
    expect(ambientDrop.reasons.some(r => r.includes('val:pkg.beta'))).toBe(true);

    const strNs = extractJsTsExports('src/re.ts', 'export * as "foo-bar" from "./x";\n');
    expect(strNs.ok).toBe(true);
    if (strNs.ok) expect(strNs.exports.has('val:*as:foo-bar')).toBe(true);

    const tsCjs = evaluateScopedDeletionGuard({
      paths: ['src/cjs.ts'],
      beforeText: { 'src/cjs.ts': '(module.exports as any).alpha = 1;\n(module.exports as any).beta = 2;\n' },
      afterText: { 'src/cjs.ts': '(module.exports as any).alpha = 1;\n' },
    });
    expect(tsCjs.allowScoped).toBe(false);
    expect(tsCjs.reasons.some(r => r.includes('cjs:beta'))).toBe(true);

    const condCjs = evaluateScopedDeletionGuard({
      paths: ['src/cond.js'],
      beforeText: { 'src/cond.js': 'module.exports = flag ? { a: 1, b: 2 } : { c: 3 };\n' },
      afterText: { 'src/cond.js': 'module.exports = flag ? { a: 1 } : { c: 3 };\n' },
    });
    expect(condCjs.allowScoped).toBe(false);
    expect(condCjs.reasons.some(r => r.includes('cjs:b'))).toBe(true);

    const emptySpread = extractJsTsExports('src/sp.js', 'module.exports = { ...exports };\n');
    expect(emptySpread.ok).toBe(true);
    if (emptySpread.ok) expect(emptySpread.exports.has('cjs:dyn:spread:exports')).toBe(true);

    const aliasMirror = evaluateScopedDeletionGuard({
      paths: ['src/mirror.js'],
      beforeText: { 'src/mirror.js': 'exports.a = 1;\nconst alias = exports;\nconst copy = { ...alias, b: 2 };\nmodule.exports = copy;\n' },
      afterText: { 'src/mirror.js': 'const alias = exports;\nconst copy = { ...alias, b: 2 };\nmodule.exports = copy;\n' },
    });
    expect(aliasMirror.allowScoped).toBe(false);
    expect(aliasMirror.reasons.some(r => r.includes('cjs:a'))).toBe(true);

    const detachedLeak = evaluateScopedDeletionGuard({
      paths: ['src/detach.js'],
      beforeText: { 'src/detach.js': 'const api = module.exports;\napi.a = 1;\n' },
      afterText: { 'src/detach.js': 'const api = module.exports;\nmodule.exports = {};\napi.a = 1;\n' },
    });
    expect(detachedLeak.allowScoped).toBe(false);
    expect(detachedLeak.reasons.some(r => r.includes('cjs:a'))).toBe(true);

    const detachedExportsWrite = evaluateScopedDeletionGuard({
      paths: ['src/detach2.js'],
      beforeText: { 'src/detach2.js': 'exports.a = 1;\n' },
      afterText: { 'src/detach2.js': 'module.exports = {};\nexports.a = 1;\n' },
    });
    expect(detachedExportsWrite.allowScoped).toBe(false);
    expect(detachedExportsWrite.reasons.some(r => r.includes('cjs:a'))).toBe(true);

    const nestedReset = evaluateScopedDeletionGuard({
      paths: ['src/reset.js'],
      beforeText: { 'src/reset.js': 'if (ok) exports.a = 1;\n' },
      afterText: { 'src/reset.js': 'if (ok) exports.a = 1;\nmodule.exports = {};\n' },
    });
    expect(nestedReset.allowScoped).toBe(false);
    expect(nestedReset.reasons.some(r => r.includes('cjs:a'))).toBe(true);

    const chainedReset = evaluateScopedDeletionGuard({
      paths: ['src/chain.js'],
      beforeText: { 'src/chain.js': 'exports = module.exports = { a: 1 };\n' },
      afterText: { 'src/chain.js': 'exports = module.exports = {};\n' },
    });
    expect(chainedReset.allowScoped).toBe(false);
    expect(chainedReset.reasons.some(r => r.includes('cjs:a'))).toBe(true);

    const hoistedFn = evaluateScopedDeletionGuard({
      paths: ['src/hoist.js'],
      beforeText: { 'src/hoist.js': 'module.exports = fn;\nfunction fn() {}\nfn.a = 1;\n' },
      afterText: { 'src/hoist.js': 'module.exports = fn;\nfunction fn() {}\n' },
    });
    expect(hoistedFn.allowScoped).toBe(false);
    expect(hoistedFn.reasons.some(r => r.includes('cjs:a'))).toBe(true);

    const deferredFnWrite = evaluateScopedDeletionGuard({
      paths: ['src/routes.js'],
      beforeText: { 'src/routes.js': 'function addRoutes() { module.exports.health = () => true; }\nmodule.exports = {};\naddRoutes();\n' },
      afterText: { 'src/routes.js': 'function addRoutes() {}\nmodule.exports = {};\naddRoutes();\n' },
    });
    expect(deferredFnWrite.allowScoped).toBe(false);
    expect(deferredFnWrite.reasons.some(r => r.includes('cjs:health'))).toBe(true);

    const chainedMethodWrite = evaluateScopedDeletionGuard({
      paths: ['src/chained.js'],
      beforeText: { 'src/chained.js': 'exports = module.exports = { run() { module.exports.hidden = 1; } };\n' },
      afterText: { 'src/chained.js': 'exports = module.exports = { run() {} };\n' },
    });
    expect(chainedMethodWrite.allowScoped).toBe(false);
    expect(chainedMethodWrite.reasons.some(r => r.includes('cjs:hidden'))).toBe(true);

    expect(isSensitiveDeletionPath('src/secretStore.ts', [])).toBe(true);
    expect(isSensitiveDeletionPath('src/sessionManager.ts', [])).toBe(true);
    expect(isSensitiveDeletionPath('src/paymentService.ts', [])).toBe(true);
    expect(isSensitiveDeletionPath('src/dbClient.ts', [])).toBe(true);
    expect(isSensitiveDeletionPath('src/policyLoader.ts', [])).toBe(true);
    expect(isSensitiveDeletionPath('src/costume.ts', [])).toBe(false);
  });

  test('off-branch skill-directory new_code_path, malformed/retired/roleless manifests, raw tree SHA policy key, and null gateTagged fail closed', () => {
    const fx = makeRepo('feat/off-branch-and-manifest-hardening');
    const h1 = fx.commitFile('src/formatter.ts', bigModule('export const keep = 1;'), 'feat: formatter');
    fs.mkdirSync(path.join(fx.dir, 'my-skill'), { recursive: true });
    fs.writeFileSync(path.join(fx.dir, 'my-skill', 'SKILL.md'), '# Skill\n');
    fx.git(['add', 'my-skill/SKILL.md']);
    fx.git(['commit', '-qm', 'feat: add skill']);
    const hSkillBase = { head: fx.git(['rev-parse', 'HEAD']), tree: fx.git(['rev-parse', 'HEAD^{tree}']) };
    const hSkillNewDoc = fx.commitFile('my-skill/notes.md', '# New prompt guide\n', 'feat: add skill guide');

    fx.git(['checkout', '-q', 'main']);
    const offBranchVer = verifyNarrowRecheckManifest({
      workdir: fx.dir,
      head: hSkillNewDoc.head,
      base: 'main',
      env: fx.env,
      manifest: fx.makeManifest(hSkillBase.head, hSkillNewDoc.head),
    });
    expect(offBranchVer.ok).toBe(false);
    expect(offBranchVer.reasons).toContain('new_code_path');

    expect(reviewPolicySemanticKey(fx.dir, h1.head)).not.toBeNull();
    expect(reviewPolicySemanticKey(fx.dir, h1.tree)).toBeNull();

    fx.git(['checkout', '-q', 'feat/off-branch-and-manifest-hardening']);
    const h2 = fx.commitFile('src/formatter.ts', bigModule('export const keep = 2;'), 'fix: tiny edit');
    const rangeCommit = collectCommit(fx.dir, hSkillNewDoc.head, h2.head);
    const wholeCommit = collectCommit(fx.dir, 'origin/main', h2.head);
    const nullGate = verifyNarrowRecheckRange({
      root: fx.dir,
      policyRef: hSkillNewDoc.head,
      ref: h2.head,
      rangeBase: hSkillNewDoc.head,
      rangeHead: h2.head,
      priorPaths: new Set(['src/formatter.ts']),
      wholeClassInput: { ...wholeCommit, scope: {}, gateTagged: 0 },
      stamps: new Set(),
      scope: {},
      gateTagged: null,
      gateTaggedPaths: null,
      context: 'unit',
      commit: rangeCommit,
    });
    expect(nullGate.ok).toBe(false);
    expect(nullGate.reasons).toContain('range_gate_scan_unavailable');

    const baseMf = fx.makeManifest(hSkillNewDoc.head, h2.head);
    const badManifests: Array<{ label: string; mf: Record<string, unknown>; expectedReason: string }> = [
      { label: 'non-array readers object', mf: { ...baseMf, readers: {} }, expectedReason: 'reader_diff_base_mismatch' },
      { label: 'string readers', mf: { ...baseMf, readers: 'specialist-batched' }, expectedReason: 'reader_diff_base_mismatch' },
      { label: 'null entry in readers', mf: { ...baseMf, readers: [null] }, expectedReason: 'reader_diff_base_mismatch' },
      { label: 'empty readers', mf: { ...baseMf, readers: [] }, expectedReason: 'reader_diff_base_mismatch' },
      { label: 'audit-only readers', mf: { ...baseMf, readers: [{ reader: 'audit', role: 'audit', stage: 'audit', diff_base: hSkillNewDoc.head }] }, expectedReason: 'reader_diff_base_mismatch' },
      { label: 'non-string diff_base', mf: { ...baseMf, readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', diff_base: null }] }, expectedReason: 'reader_diff_base_mismatch' },
      { label: 'roleless outside-voice with rangeBase', mf: { ...baseMf, readers: [{ reader: 'outside-voice', diff_base: hSkillNewDoc.head }] }, expectedReason: 'reader_diff_base_mismatch' },
      { label: 'retired_zero_readers', mf: { ...baseMf, retired_zero_readers: true }, expectedReason: 'retired_zero_readers' },
      { label: 'wrong version', mf: { ...baseMf, version: 2 }, expectedReason: 'invalid_scoped_manifest' },
    ];
    const mb = fx.git(['merge-base', 'origin/main', h2.head]);
    for (const tc of badManifests) {
      const dir = path.join(fx.workDir, 'bad-mf-' + tc.label.replace(/[^a-z0-9]+/gi, '-'));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'pass-manifest.json'), JSON.stringify(tc.mf));
      const readRes = readVerifiedScopedReuseManifest({ out: dir }, hSkillNewDoc.head, h2.head, h2.tree, 'main', mb);
      expect(readRes.ok, tc.label).toBe(false);
      expect(readRes.reason, tc.label).toBe(tc.expectedReason);
      const verRes = verifyNarrowRecheckManifest({
        workdir: fx.dir, head: h2.head, base: 'main', env: fx.env, manifest: tc.mf as NarrowRecheckManifestShape,
      });
      expect(verRes.ok, tc.label).toBe(false);
      expect(verRes.reasons, tc.label).toContain(tc.expectedReason);
    }

    const dirAsFile = path.join(fx.workDir, 'dir-as-manifest');
    fs.mkdirSync(path.join(dirAsFile, 'pass-manifest.json'), { recursive: true });
    const dirRead = readVerifiedScopedReuseManifest({ out: dirAsFile }, hSkillNewDoc.head, h2.head, h2.tree, 'main', mb);
    expect(dirRead.ok).toBe(false);
    expect(dirRead.reason).toBe('invalid_scoped_manifest');
  }, 60_000);
});
