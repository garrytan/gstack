import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runGeneration } from '../scripts/gen-skill-docs';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let generated: string;

beforeAll(async () => {
  generated = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-release-readme-craft-'));
  for (const host of ['claude', 'codex', 'factory'] as const) {
    const res = await runGeneration({ host, outputRoot: generated, contentLinkRoot: null, log: () => {} });
    expect(res.exitCode).toBe(0);
  }
});

afterAll(() => fs.rmSync(generated, { recursive: true, force: true }));

describe('/document-release conditional readme-craft check', () => {
  test('lives in audit-scope (lazy section), keeping SKILL.md skeleton free of always-on tax', () => {
    const skillTmpl = read('document-release/SKILL.md.tmpl');
    const skillMd = read('document-release/SKILL.md');
    expect(skillTmpl).not.toContain('readme-lint.mjs');
    expect(skillMd).not.toContain('readme-lint.mjs');
    expect(skillMd).not.toContain('## README quality check');

    const auditScope = read('document-release/sections/audit-scope.md');
    expect(auditScope).toContain('## README quality check (conditional on README.md edits)');
  });

  test('gates strictly on README.md modifications and protects non-README / ship-owned runs', () => {
    const scope = read('document-release/sections/audit-scope.md');
    const section = scope.slice(scope.indexOf('## README quality check'));
    expect(section).toContain('Run ONLY when `README.md` is modified');
    expect(section).toContain('When `README.md` is untouched, skip this entire');
    expect(section).toContain('never run external lint scripts or extra checks on non-README runs');
    expect(section).toContain('in ship-owned mode');
    expect(section).toContain('skip in ship-owned mode');

    const releaseBody = read('document-release/sections/release-body.md');
    expect(releaseBody).toContain('conditional README quality check from `sections/audit-scope.md`');
    expect(releaseBody).toContain('skip completely when');
  });

  test('documents Stage 1 readme-lint.mjs plus graceful 4-point inline fallback', () => {
    const scope = read('document-release/sections/audit-scope.md');
    expect(scope).toContain('readme-lint.mjs');
    expect(scope).toContain('Graceful fallback');
    expect(scope).toContain('Links & commands');
    expect(scope).toContain('Fork badges & URLs');
    expect(scope).toContain('Secret & private-path leaks');
    expect(scope).toContain('Prose & scannability (skip fenced code blocks and inline code)');
    expect(scope).toContain('>80 words');
    expect(scope).toContain('>3,000 words');
  });

  test('documents Stage 2 cross-family cold-developer 4-axis gate as advisory (>=7/10, max 2 passes)', () => {
    const scope = read('document-release/sections/audit-scope.md');
    expect(scope).toContain('Stage 2 — Cross-family cold-developer gate');
    expect(scope).toContain('two independent model families');
    expect(scope).toContain('Above-the-Fold Clarity');
    expect(scope).toContain('Setup & First Win');
    expect(scope).toContain('Verified Accuracy & Honest Limits');
    expect(scope).toContain('Zero Slop & Scannability');
    expect(scope).toContain('`>=7/10`');
    expect(scope).toContain('at most 2 fix passes');
    expect(scope).toContain('advisory quality bar, never a');
  });

  test('preserves the hard blocking floor (leaks, broken links/commands, unverified numbers only)', () => {
    const scope = read('document-release/sections/audit-scope.md');
    const floor = scope.slice(scope.indexOf('3. **Blocking floor:**'));
    expect(floor).toContain('Hard-block **only** on secret or private-path leaks');
    expect(floor).toContain('broken relative');
    expect(floor).toContain('nonexistent commands/flags');
    expect(floor).toContain('unverified/fabricated numbers');
    expect(floor).toContain('never stall a release over style');
  });

  test('renders across Claude, Codex, and Factory hosts with zero internal codes or private paths', () => {
    // Claude carves audit-scope into sections/; Codex and Factory inline it into SKILL.md.
    const outputs = [
      path.join(generated, 'document-release/sections/audit-scope.md'),
      path.join(generated, '.agents/skills/gstack-document-release/SKILL.md'),
      path.join(generated, '.factory/skills/gstack-document-release/SKILL.md'),
    ];
    for (const file of outputs) {
      expect(fs.existsSync(file)).toBe(true);
      const body = fs.readFileSync(file, 'utf8');
      expect(body).toContain('## README quality check (conditional on README.md edits)');
      expect(body).not.toMatch(/\b(?:GST|GSTA|GBRA|GEVA|FOUN|HARN|ALPH)-\d+\b/);
      expect(body).not.toMatch(/\bR(?:[1-9]\d?|1[0-5]\d)\b/);
      expect(body).not.toMatch(/\/data\/|\/home\/user\//);
    }
  });
});
