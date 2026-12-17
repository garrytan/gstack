/**
 * gstack-implement-brief: the two-hat separation is structural, not
 * discipline. These tests prove the mechanical guarantee the dispatch mode
 * rests on: a SPEC brief is built from allowlisted state fields only, so it
 * cannot carry implementation context even when the task record carries
 * fields that would; and the IMPL brief fails closed until the SPEC report
 * binds the frozen tests and the recipe.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin', 'gstack-implement-brief');

const PLANTED = 'SECRET-IMPL-DETAIL-XYZ: refactor the parser into internal/parse with a BOM stripper';

function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'impl-brief-'));
  const doc = {
    plan_source: 'docs/designs/demo.md (APPROVED)',
    gates: {
      typecheck: { command: 'go vet ./...', result: 'resolved' },
      tests: { command: 'go test ./...', result: 'resolved' },
      slop_lint: { command: null, result: 'n/a', reason: 'not a gstack checkout; no linter configured' },
    },
    tasks: [
      {
        id: 'T1',
        description: 'Scaffold the module and packages',
        acceptance_criteria: [
          'WHEN the module is built THEN go build ./... exits 0',
          'WHEN each fixture in testdata is parsed THEN the output equals the committed golden byte-for-byte',
        ],
        files: ['go.mod', 'cmd/'],
        // A field the allowlist must never reach the brief:
        implementation_notes: PLANTED,
        design_fork_resolution: PLANTED,
      },
    ],
  };
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify(doc, null, 2));
  return dir;
}

function brief(...args: string[]) {
  return spawnSync(BIN, args, { encoding: 'utf8', timeout: 15_000 });
}

describe('gstack-implement-brief', () => {
  test('the SPEC brief carries allowlisted state and nothing else', () => {
    const dir = world();
    const r = brief('render', '--hat', 'spec', '--run', dir, '--task', 'T1');
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^BRIEF: .*T1-spec\.md$/m);
    expect(r.stdout).toMatch(/^SHA256: [0-9a-f]{64}$/m);
    const body = fs.readFileSync(path.join(dir, 'briefs', 'T1-spec.md'), 'utf8');
    // Allowlisted content present:
    expect(body).toContain('docs/designs/demo.md (APPROVED)');
    expect(body).toContain('Scaffold the module and packages');
    expect(body).toContain('WHEN each fixture in testdata is parsed');
    expect(body).toContain('go test ./...');
    expect(body).toContain('cmd/');
    // The cycle contract the SPEC hat must run:
    expect(body).toContain('Criterion fidelity is mandatory');
    expect(body).toContain('RED commit');
    expect(body).toContain('TESTS:');
    expect(body).toContain('FIDELITY:');
    // Non-allowlisted state fields never reach the brief — the isolation
    // guarantee: structure, not the parent's restraint.
    expect(body).not.toContain('SECRET-IMPL-DETAIL-XYZ');
    expect(body).not.toContain('implementation_notes');
    expect(body).not.toContain('design_fork_resolution');
  });

  test('the IMPL brief fails closed until the SPEC report binds tests and recipe', () => {
    const dir = world();
    const missing = brief('render', '--hat', 'impl', '--run', dir, '--task', 'T1');
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('SPEC report missing');

    fs.mkdirSync(path.join(dir, 'reports'), { recursive: true });
    // No RECIPE line — fails closed on the missing field.
    fs.writeFileSync(path.join(dir, 'reports', 'T1-spec.md'), 'TESTS: cmd/main_test.go\nRED: 1 failing\nRED_COMMIT: abc123\nDEVIATION: none\n');
    const r2 = brief('render', '--hat', 'impl', '--run', dir, '--task', 'T1');
    expect(r2.status).toBe(1);
    expect(r2.stderr).toContain('RECIPE');

    fs.writeFileSync(
      path.join(dir, 'reports', 'T1-spec.md'),
      'TESTS: cmd/main_test.go, golden_test.go\nRECIPE: drop the BOM strip; TestBomMustFail\nRED_COMMIT: abc123\n',
    );
    const r = brief('render', '--hat', 'impl', '--run', dir, '--task', 'T1');
    expect(r.status).toBe(0);
    const body = fs.readFileSync(path.join(dir, 'briefs', 'T1-impl.md'), 'utf8');
    expect(body).toContain('cmd/main_test.go, golden_test.go');
    expect(body).toContain('drop the BOM strip; TestBomMustFail');
    // The IMPL hat's constraints and gates:
    expect(body).toContain('you never edit them');
    expect(body).toContain('go vet ./...');
    expect(body).toContain('n/a — not a gstack checkout; no linter configured');
    expect(body).toContain('GREEN_COMMIT:');
    expect(body).toContain('CONTROL: red_confirmed=');
  });

  test('unknown task, bad hat, missing state all fail closed', () => {
    const dir = world();
    expect(brief('render', '--hat', 'spec', '--run', dir, '--task', 'T9').status).toBe(1);
    expect(brief('render', '--hat', 'both', '--run', dir, '--task', 'T1').status).toBe(1);
    expect(brief('render', '--hat', 'spec').status).toBe(1);
    expect(brief('render', '--hat', 'spec', '--run', path.join(dir, 'nope'), '--task', 'T1').status).toBe(1);
  });

  test('an unparseable tasks.json fails closed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'impl-brief-'));
    fs.writeFileSync(path.join(dir, 'tasks.json'), '{ broken');
    const r = brief('render', '--hat', 'spec', '--run', dir, '--task', 'T1');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('does not parse');
  });

  test('renders gates from the tasks.json shape state.md documents (plain strings)', () => {
    const dir = world();
    const doc = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8'));
    doc.gates = { typecheck: 'go vet ./...', tests: 'go test ./...', slop_lint: 'n/a — no linter configured' };
    fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify(doc));
    expect(brief('render', '--hat', 'spec', '--run', dir, '--task', 'T1').status).toBe(0);
    const body = fs.readFileSync(path.join(dir, 'briefs', 'T1-spec.md'), 'utf8');
    expect(body).toContain('go test ./...');
    expect(body).not.toContain('(no tests gate resolved)');
    // The IMPL brief binds all three from string gates too.
    fs.mkdirSync(path.join(dir, 'reports'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'reports', 'T1-spec.md'),
      'TESTS: cmd/main_test.go\nRECIPE: drop the BOM strip\nRED_COMMIT: abc123\nDEVIATION: none\n');
    expect(brief('render', '--hat', 'impl', '--run', dir, '--task', 'T1').status).toBe(0);
    const impl = fs.readFileSync(path.join(dir, 'briefs', 'T1-impl.md'), 'utf8');
    expect(impl).toContain('go vet ./...');
    expect(impl).toContain('go test ./...');
    expect(impl).toContain('n/a — no linter configured');
  });

  test('an unresolvable gate fails closed — never a placeholder', () => {
    const dir = world();
    const doc = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8'));
    doc.gates.tests = { result: 'pass' }; // no command, not n/a — unresolvable
    fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify(doc));
    const r = brief('render', '--hat', 'spec', '--run', dir, '--task', 'T1');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('unresolvable');
    expect(r.stderr).not.toContain('no tests gate resolved');

    delete doc.gates.tests; // missing key — preflight never resolved it
    fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify(doc));
    const r2 = brief('render', '--hat', 'spec', '--run', dir, '--task', 'T1');
    expect(r2.status).toBe(1);
    expect(r2.stderr).toContain('no tests gate');
  });

  test('a task id that is not a safe path component fails closed', () => {
    const dir = world();
    const doc = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8'));
    doc.tasks[0].id = '../escaped';
    fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify(doc));
    const r = brief('render', '--hat', 'spec', '--run', dir, '--task', '../escaped');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('safe path component');
    // Nothing was written outside briefs/.
    expect(fs.existsSync(path.join(dir, 'escaped-spec.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '..', 'escaped-spec.md'))).toBe(false);
  });

  test('an empty RECIPE: line fails closed — the next line is never its value', () => {
    const dir = world();
    fs.mkdirSync(path.join(dir, 'reports'), { recursive: true });
    // A halted child echoing the return template with RECIPE blank: the old
    // `\s*` capture crossed the newline and bound the FIDELITY line instead.
    fs.writeFileSync(path.join(dir, 'reports', 'T1-spec.md'),
      'TESTS: cmd/main_test.go\nRED: 3 failing\nRED_COMMIT: abc123\nRECIPE:\nFIDELITY: c1 -> test -> mode\nDEVIATION: none\n');
    const r = brief('render', '--hat', 'impl', '--run', dir, '--task', 'T1');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('RECIPE');
  });

  test('a missing TESTS: line fails closed', () => {
    const dir = world();
    fs.mkdirSync(path.join(dir, 'reports'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'reports', 'T1-spec.md'),
      'RECIPE: drop the BOM strip\nRED_COMMIT: abc123\n');
    const r = brief('render', '--hat', 'impl', '--run', dir, '--task', 'T1');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('TESTS');
  });

  test('a SPEC report recording a deviation fails closed', () => {
    const dir = world();
    fs.mkdirSync(path.join(dir, 'reports'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'reports', 'T1-spec.md'),
      'TESTS: cmd/main_test.go\nRECIPE: drop the BOM strip\nRED_COMMIT: abc123\nDEVIATION: criterion 2 needs a schema change\n');
    const r = brief('render', '--hat', 'impl', '--run', dir, '--task', 'T1');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('deviation');
  });

  test('a task with no criteria or files renders the halt instruction', () => {
    const dir = world();
    const doc = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8'));
    doc.tasks[0].acceptance_criteria = [];
    doc.tasks[0].files = [];
    fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify(doc));
    const r = brief('render', '--hat', 'spec', '--run', dir, '--task', 'T1');
    expect(r.status).toBe(0);
    const body = fs.readFileSync(path.join(dir, 'briefs', 'T1-spec.md'), 'utf8');
    expect(body).toContain('NO CRITERIA');
    expect(body).toContain('none declared');
  });

  test('a task with no promises carries no promise context', () => {
    const dir = world();
    const r = brief('render', '--hat', 'spec', '--run', dir, '--task', 'T1');
    expect(r.status).toBe(0);
    const body = fs.readFileSync(path.join(dir, 'briefs', 'T1-spec.md'), 'utf8');
    expect(body).not.toContain('Behavioral promise context');
  });

  test('a promise-enforcing task carries the promise context (allowlisted state only)', () => {
    const dir = world();
    const doc = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8'));
    doc.behavioral_promises = [
      { id: 'P1', promise: 'an acknowledged order is never released', tasks: ['T1'], closure_test: 'test/promises/ack.test.ts', closure_verified_at: null },
    ];
    fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify(doc));
    const r = brief('render', '--hat', 'spec', '--run', dir, '--task', 'T1');
    expect(r.status).toBe(0);
    const body = fs.readFileSync(path.join(dir, 'briefs', 'T1-spec.md'), 'utf8');
    expect(body).toContain('## Behavioral promise context');
    expect(body).toContain('P1: an acknowledged order is never released');
    expect(body).toContain('test/promises/ack.test.ts');
    // The isolation guarantee holds: promise context lifts state fields,
    // never the task record's implementation-carrying ones.
    expect(body).not.toContain('SECRET-IMPL-DETAIL-XYZ');
  });

  test('a repair task sees its repair history and the family rule', () => {
    const dir = world();
    const doc = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8'));
    doc.behavioral_promises = [
      { id: 'P1', promise: 'an acknowledged order is never released', tasks: ['T1'], closure_test: 'test/promises/ack.test.ts', closure_verified_at: null },
    ];
    const mk = (id: string, extra: Record<string, unknown> = {}) => ({
      id, description: 'd', acceptance_criteria: ['WHEN x THEN y'], files: [`${id}.ts`], ...extra,
    });
    doc.tasks = [mk('T1'), mk('T2', { repair_of: 'P1' }), mk('T3', { repair_of: 'P1' }), mk('T4', { repair_of: 'P1' })];
    fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify(doc));

    // Second repair: extend the closure test, no family-rule alarm.
    expect(brief('render', '--hat', 'spec', '--run', dir, '--task', 'T2').status).toBe(0);
    const b2 = fs.readFileSync(path.join(dir, 'briefs', 'T2-spec.md'), 'utf8');
    expect(b2).toContain('This task repairs P1');
    expect(b2).not.toContain('family rule applies');

    // Third repair: the family rule — consolidate, never another pointwise guard.
    expect(brief('render', '--hat', 'spec', '--run', dir, '--task', 'T4').status).toBe(0);
    const b4 = fs.readFileSync(path.join(dir, 'briefs', 'T4-spec.md'), 'utf8');
    expect(b4).toContain("P1's repair #3");
    expect(b4).toContain('family rule applies');
    expect(b4).toContain('consolidate P1');

    // A consolidation task says so — in both hats.
    doc.tasks.push(mk('T5', { consolidates: 'P1' }));
    fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify(doc));
    expect(brief('render', '--hat', 'spec', '--run', dir, '--task', 'T5').status).toBe(0);
    const b5 = fs.readFileSync(path.join(dir, 'briefs', 'T5-spec.md'), 'utf8');
    expect(b5).toContain('This task CONSOLIDATES P1');

    fs.mkdirSync(path.join(dir, 'reports'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'reports', 'T4-spec.md'),
      'TESTS: T4.ts\nRECIPE: drop the guard\nRED_COMMIT: abc123\nDEVIATION: none\n');
    expect(brief('render', '--hat', 'impl', '--run', dir, '--task', 'T4').status).toBe(0);
    const b4i = fs.readFileSync(path.join(dir, 'briefs', 'T4-impl.md'), 'utf8');
    expect(b4i).toContain('family rule applies');
  });
});
