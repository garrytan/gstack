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
});
