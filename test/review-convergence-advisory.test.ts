/**
 * Contract test for advisory-only review convergence and rethink guidance across
 * pre-PR and post-PR review docs (docs/review-policy.md,
 * review/references/blocker-gate.md, review/SKILL.md, ship/SKILL.md, and
 * capy/skill/gstack/factory.md).
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';

const ROOT = path.resolve(import.meta.dir, '..');

const CANONICAL_WORDING =
  'As fixes converge, narrow rechecks to the fix and affected behavior. ' +
  'If the same root cause recurs AND fixes keep adding exceptions (often visible by rounds 4–6), ' +
  'stop patching: trace the failing cases and simplify or replace the design while keeping regression tests. ' +
  'Past ten, challenge the design unless concrete risks are shrinking; ' +
  'a count alone never forces another review, rewrite, or merge.';

const NON_FORCING_GUARD_RE = /count alone never forces (?:another )?review(?:,\s*|\s*\/\s*)rewrite(?:,\s*or\s*|\s*\/\s*)merge/i;
const FORBIDDEN_HARD_GATE_RE = /\b(mandatory rethink gate|hard round cap of (?:4|6|10)|must rewrite at round|auto-stop at round)\b/i;

function readFlat(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\s+/g, ' ');
}

function validateAdvisoryContract(doc: string, opts: { requirePrePr?: boolean } = {}): string[] {
  const errors: string[] = [];
  if (!/advisory/i.test(doc)) errors.push('missing-advisory-marker');
  if (opts.requirePrePr !== false && !/pre-PR/i.test(doc)) errors.push('missing-pre-pr-scope');
  if (!/narrow (?:converging )?rechecks/i.test(doc)) errors.push('missing-narrow-rechecks');
  if (!/(?:same|recurring) root cause/i.test(doc) || !/exceptions/i.test(doc) || !/4[–-]6/.test(doc)) {
    errors.push('missing-early-multiplying-exceptions-signal');
  }
  if (!/(?:simplify|rethink)[^.;]*tests/i.test(doc)) errors.push('missing-rethink-keep-tests');
  if (!NON_FORCING_GUARD_RE.test(doc)) errors.push('missing-non-forcing-count-guard');
  if (FORBIDDEN_HARD_GATE_RE.test(doc)) errors.push('forbidden-hard-gate');
  return errors;
}

describe('advisory review-convergence and rethink guidance contract', () => {
  test('canonical wording appears verbatim in docs/review-policy.md and review/references/blocker-gate.md', () => {
    for (const rel of ['docs/review-policy.md', 'review/references/blocker-gate.md']) {
      const text = readFlat(rel);
      expect(text, `${rel} missing canonical advisory wording`).toContain(CANONICAL_WORDING);
      expect(validateAdvisoryContract(text), `${rel} contract errors`).toEqual([]);
    }

    const policy = fs.readFileSync(path.join(ROOT, 'docs/review-policy.md'), 'utf8');
    const idx = policy.indexOf('### Convergence and rethink');
    expect(idx).toBeGreaterThan(-1);
    const section = policy.slice(idx, policy.indexOf('### Rounds per pull request', idx)).replace(/\s+/g, ' ');
    expect(section).toContain('strictly advisory');
    expect(section).toContain('no round counter, ledger, form, or hard stop');
    expect(section).toContain('never waives the blocking floor or safety checks');
    expect(section).toContain(CANONICAL_WORDING);

    const blocker = readFlat('review/references/blocker-gate.md');
    expect(blocker).toContain('### Advisory Convergence & Rethink Guidance');
    expect(blocker).toContain('without adding any round counter, ledger, form, hard stop, or safety waiver');
  });

  test('generated review/SKILL.md, ship/SKILL.md, and capy/skill/gstack/factory.md carry advisory pointers within existing byte budgets', () => {
    const reviewRaw = fs.readFileSync(path.join(ROOT, 'review/SKILL.md'), 'utf8');
    expect(Buffer.byteLength(reviewRaw, 'utf8')).toBeLessThanOrEqual(10_020);
    const reviewFlat = reviewRaw.replace(/\s+/g, ' ');
    expect(reviewFlat).toContain('`references/blocker-gate.md`(advisory converge/rethink)');
    expect(reviewFlat).toContain('Local tests pass: open PR, /gstack-ship once on CI/PR; no pre-PR multi-role loops.');

    const shipRaw = fs.readFileSync(path.join(ROOT, 'ship/SKILL.md'), 'utf8');
    const shipFlat = shipRaw.replace(/\s+/g, ' ');
    expect(validateAdvisoryContract(shipFlat, { requirePrePr: false })).toEqual([]);
    expect(shipFlat).toContain('docs/review-policy.md');
    expect(shipFlat).toContain('>10 challenge unless risks shrink');

    const factoryRaw = fs.readFileSync(path.join(ROOT, 'capy/skill/gstack/factory.md'), 'utf8');
    expect(Buffer.byteLength(factoryRaw, 'utf8')).toBeLessThanOrEqual(3000);
    const factoryFlat = factoryRaw.replace(/\s+/g, ' ');
    expect(validateAdvisoryContract(factoryFlat)).toEqual([]);
    expect(factoryFlat).toContain('[docs/review-policy.md]');
  });

  test('Codex generated review and ship skills carry the advisory guidance and bundled blocker-gate reference', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-conv-codex-'));
    try {
      const gen = spawnSync(
        'bun',
        [...bunIsolationArgs(), 'run', 'scripts/gen-skill-docs.ts', '--host', 'codex', '--out-dir', tmpDir],
        { cwd: ROOT, encoding: 'utf8', timeout: 120_000 },
      );
      expect(gen.status, gen.stderr || gen.stdout).toBe(0);
      const shipCodex = fs.readFileSync(path.join(tmpDir, '.agents/skills/gstack-ship/SKILL.md'), 'utf8').replace(/\s+/g, ' ');
      expect(validateAdvisoryContract(shipCodex, { requirePrePr: false })).toEqual([]);
      expect(shipCodex).toContain('docs/review-policy.md');

      const reviewCodex = fs.readFileSync(path.join(tmpDir, '.agents/skills/gstack-review/SKILL.md'), 'utf8').replace(/\s+/g, ' ');
      expect(reviewCodex).toContain('`references/blocker-gate.md`(advisory converge/rethink)');
      const blockerCodex = fs.readFileSync(path.join(tmpDir, '.agents/skills/gstack-review/references/blocker-gate.md'), 'utf8').replace(/\s+/g, ' ');
      expect(blockerCodex).toContain(CANONICAL_WORDING);
      expect(validateAdvisoryContract(blockerCodex)).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('negative controls: dropping the non-forcing guard or adding a hard round cap fails validation', () => {
    const valid = `Pre-PR & PR advisory: ${CANONICAL_WORDING}`;
    expect(validateAdvisoryContract(valid)).toEqual([]);
    expect(
      validateAdvisoryContract(valid.replace(NON_FORCING_GUARD_RE, 'stop after ten rounds')),
    ).toContain('missing-non-forcing-count-guard');
    expect(
      validateAdvisoryContract(`${valid} Enforce a mandatory rethink gate.`),
    ).toContain('forbidden-hard-gate');
    expect(
      validateAdvisoryContract(valid.replace(/4[–-]6/g, 'later')),
    ).toContain('missing-early-multiplying-exceptions-signal');
  });
});
