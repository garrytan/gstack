/**
 * The mechanical gates embedded in sections/validation.md: the decomposition
 * gate's family rule (two pointwise repairs of one promise pass; a third fails
 * unless the task consolidates) and the run-end promise-closure shape check.
 * The prose IS the contract, so the tests extract the heredocs from the
 * GENERATED validation.md and run them against fixture tasks.json files — a
 * gate that drifts from its documented rule fails here first.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const VALIDATION = path.join(ROOT, 'implement', 'sections', 'validation.md');

function extractValidator(marker: string): string {
  const md = fs.readFileSync(VALIDATION, 'utf8');
  const at = md.indexOf(marker);
  if (at < 0) throw new Error(`validator containing ${marker} not found in ${VALIDATION} — regenerate with bun run gen:skill-docs`);
  const hd = md.lastIndexOf("<<'PY'", at);
  if (hd < 0) throw new Error(`no heredoc before ${marker}`);
  const codeStart = md.indexOf('\n', hd) + 1;
  const end = md.indexOf('\nPY', at);
  if (end < 0) throw new Error(`unterminated heredoc for ${marker}`);
  return md.slice(codeStart, end);
}

function runValidator(python: string, doc: unknown) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'impl-gates-'));
  const py = path.join(dir, 'validator.py');
  fs.writeFileSync(py, python);
  const tj = path.join(dir, 'tasks.json');
  fs.writeFileSync(tj, JSON.stringify(doc));
  return spawnSync('python3', [py, tj], { encoding: 'utf8', timeout: 15_000 });
}

function baseDoc(): Record<string, unknown> {
  return {
    plan_source: 'docs/designs/demo.md',
    tasks: [{ id: 'T1', description: 'd', acceptance_criteria: ['WHEN x THEN y'], files: ['a.ts'], deps: [] }],
  };
}

function mkTask(id: string, extra: Record<string, unknown> = {}) {
  return { id, description: 'd', acceptance_criteria: ['WHEN x THEN y'], files: [`${id}.ts`], deps: [], ...extra };
}

const PROMISE = { id: 'P1', promise: 'an acknowledged order is never released', tasks: ['T1'], closure_test: 'test/promises/ack.test.ts', closure_verified_at: null };

describe('validation.md mechanical gates', () => {
  const decomp = extractValidator('PLAN_LINT_VALIDATOR');
  const closure = extractValidator('PROMISE_CLOSURE');

  test('decomposition gate: two pointwise repairs pass', () => {
    const doc = baseDoc();
    doc.behavioral_promises = [PROMISE];
    doc.tasks = [mkTask('T1'), mkTask('T2', { repair_of: 'P1' }), mkTask('T3', { repair_of: 'P1' })];
    const r = runValidator(decomp, doc);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('PLAN_LINT_VALIDATOR: PASS');
  });

  test('decomposition gate: a third pointwise repair fails, a consolidation passes', () => {
    const doc = baseDoc();
    doc.behavioral_promises = [PROMISE];
    doc.tasks = [mkTask('T1'), mkTask('T2', { repair_of: 'P1' }), mkTask('T3', { repair_of: 'P1' }), mkTask('T4', { repair_of: 'P1' })];
    const r = runValidator(decomp, doc);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('PLAN_LINT_VALIDATOR: FAIL');
    expect(r.stdout).toContain('must consolidate P1');

    doc.tasks[3].consolidates = 'P1';
    const ok = runValidator(decomp, doc);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('PLAN_LINT_VALIDATOR: PASS');
  });

  test('decomposition gate: repair_of / consolidates naming no promise fail closed', () => {
    const doc = baseDoc();
    doc.behavioral_promises = [PROMISE];
    doc.tasks = [mkTask('T1'), mkTask('T2', { repair_of: 'PX' }), mkTask('T3', { consolidates: 'PY' })];
    const r = runValidator(decomp, doc);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('repair_of \'PX\' names no behavioral promise');
    expect(r.stdout).toContain('consolidates \'PY\' names no behavioral promise');
  });

  test('decomposition gate: repair marks without a promise inventory fail closed', () => {
    const doc = baseDoc();
    doc.tasks = [mkTask('T1'), mkTask('T2', { repair_of: 'P1' })];
    const r = runValidator(decomp, doc);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('names no behavioral promise');
  });

  test('run-end gate: an unverified or undeclared closure fails, a verified one passes', () => {
    const doc = baseDoc();
    doc.behavioral_promises = [{ ...PROMISE }];
    const r1 = runValidator(closure, doc);
    expect(r1.status).toBe(1);
    expect(r1.stdout).toContain('PROMISE_CLOSURE: FAIL');
    expect(r1.stdout).toContain('not verified at the run head');

    (doc.behavioral_promises as Record<string, unknown>[])[0].closure_verified_at = 'abc1234';
    expect(runValidator(closure, doc).status).toBe(0);

    (doc.behavioral_promises as Record<string, unknown>[])[0].closure_test = '';
    const r3 = runValidator(closure, doc);
    expect(r3.status).toBe(1);
    expect(r3.stdout).toContain('no closure test declared');
  });

  test('run-end gate: a run with no promises passes trivially', () => {
    const r = runValidator(closure, baseDoc());
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('PROMISE_CLOSURE: PASS');
  });
});