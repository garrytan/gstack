/**
 * Prompt-source deduplication and rendering alignment checks for review
 * severity/blocking guidance across generating sources, repo rendered outputs,
 * and isolated fresh + resumed host renders.
 *
 * Verifies:
 * 1. Contradictory severity-word-only veto and mandatory-informational wording
 *    is absent from generating sources and every rendered/installed copy.
 * 2. Credible catastrophic/one-way harm (data loss, security/privacy/authority
 *    breach, broken tests/install/invariants) ALWAYS hard-blocks shipment.
 * 3. Bounded reversible non-security behavior bugs ship with known issues and
 *    recorded follow-up when noted, and optional/informational notes stay
 *    note-only without forcing edits or extra passes.
 *
 * Note: these offline checks verify prompt-source and installed-rendering
 * alignment deterministically without running paid LLM evaluations.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { lightReliabilitySectionTexts, sectionTexts } from '../lib/review-brief';
import { BLOCKING_FLOOR } from '../lib/review-scope';
import { generateConfidenceCalibration } from '../scripts/resolvers/confidence';
import { generateReviewArmy } from '../scripts/resolvers/review-army';
import { HOST_PATHS, type TemplateContext } from '../scripts/resolvers/types';
import { cleanupFixtures, cleanupSeed, makeFixture, makeSource, runSetup } from './helpers/install-fixture';

const ROOT = path.resolve(import.meta.dir, '..');

const FORBIDDEN_CONTRADICTORY_PHRASES = [
  'CRITICAL (blocks shipping)',
  '(lower severity, still actioned)',
  '**`CRITICAL` (`blocking: yes`):**',
  'Mark `CRITICAL` (`blocking: yes`) ONLY',
  'Never downgrade a verified Pass 2 bug to `INFORMATIONAL`',
  'Never downgrade a verified bug to `INFORMATIONAL`',
  'never downgrade a verified behavioral bug to `INFORMATIONAL` out of caution',
  'CRITICAL means a test that would fail, a production break, wrong behavior, or silent data corruption or loss; everything else is INFORMATIONAL.',
] as const;

function assertNoContradictoryPhrases(text: string, label: string): void {
  for (const phrase of FORBIDDEN_CONTRADICTORY_PHRASES) {
    expect(text, `${label} still contains contradictory phrase: ${phrase}`).not.toContain(phrase);
  }
}

function assertProtectedHardBlockLanguage(text: string, label: string): void {
  expect(text, `${label} must protect data-loss blockers`).toMatch(/data(?:\/state)?\s+(?:corruption|loss)|data\s+loss/i);
  expect(text, `${label} must protect security/privacy/authority blockers`).toMatch(/security\/privacy\/authority|privacy\/authority/i);
  expect(text, `${label} must protect broken tests\/install\/invariants`).toMatch(/broken\s+tests?\/install/i);
  expect(text, `${label} must unambiguously hard-block protected classes`).toMatch(/ALWAYS\s+(?:hard-)?blocks?/);
}

function assertCompactReviewSkillHardBlockFloor(text: string, label: string): void {
  expect(text.replace(/\s+/g, ' '), `${label} must preserve verbatim BLOCKING_FLOOR`).toContain(BLOCKING_FLOOR);
  expect(text, `${label} must mark blocking floor as blocking`).toContain(`${BLOCKING_FLOOR} (blocks)`);
  expect(text, `${label} must keep safety/upgrade-gate skips CRITICAL`).toContain('Silent safety/upgrade-gate or validation/policy skip = `CRITICAL`');
  expect(text, `${label} must keep broken CLI/API contract CRITICAL`).toContain('Broken CLI/API contract = `CRITICAL`');
}

function assertReversibleNonVetoLanguage(text: string, label: string): void {
  expect(text, `${label} must allow bounded reversible non-security bugs to ship noted`).toMatch(
    /reversible\s+non-security\s+(?:behavior\s+)?bugs?/i,
  );
  expect(text, `${label} must preserve ship-with-known-issues / noted disposition`).toMatch(
    /ship\s+(?:with\s+known\s+issues|noted)/i,
  );
}

describe('review blocking prompt-source and installed-rendering alignment', () => {
  let freshOutDir = '';

  beforeAll(() => {
    freshOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-prompt-align-'));
    const codexGen = spawnSync(
      'bun',
      [...bunIsolationArgs(), 'run', 'scripts/gen-skill-docs.ts', '--host', 'codex', '--out-dir', freshOutDir],
      { cwd: ROOT, encoding: 'utf8', timeout: 120_000 },
    );
    if (codexGen.status !== 0) {
      throw new Error(`gen-skill-docs --host codex failed: ${codexGen.stderr || codexGen.stdout}`);
    }
  });

  afterAll(() => {
    if (freshOutDir) {
      fs.rmSync(freshOutDir, { recursive: true, force: true });
    }
    cleanupFixtures();
    cleanupSeed();
  });

  test('confidence resolver aligns ship and plan-eng-review with non-veto reversible bugs and protected hard blockers', () => {
    for (const skillName of ['ship', 'plan-eng-review'] as const) {
      const ctx: TemplateContext = {
        skillName,
        tmplPath: `${skillName}/SKILL.md.tmpl`,
        host: 'claude',
        paths: HOST_PATHS.claude,
      };
      const out = generateConfidenceCalibration(ctx);
      assertNoContradictoryPhrases(out, `confidence resolver (${skillName})`);
      assertProtectedHardBlockLanguage(out, `confidence resolver (${skillName})`);
      assertReversibleNonVetoLanguage(out, `confidence resolver (${skillName})`);
      expect(out).toContain('confidence score');
      expect(out).toContain('blocking: false');
      expect(out).toContain('action: "noted"');
      expect(out).toMatch(/note-only/i);
    }
  });

  test('review/references/blocker-gate.md eliminates its internal line 7 vs line 13 self-contradiction while protecting real blockers', () => {
    const claudeRef = fs.readFileSync(path.join(ROOT, 'review/references/blocker-gate.md'), 'utf8');
    const codexRef = fs.readFileSync(path.join(freshOutDir, '.agents/skills/gstack-review/references/blocker-gate.md'), 'utf8');

    for (const [label, doc] of [
      ['claude review/references/blocker-gate.md', claudeRef],
      ['codex .agents/skills/gstack-review/references/blocker-gate.md', codexRef],
    ] as const) {
      assertNoContradictoryPhrases(doc, label);
      assertProtectedHardBlockLanguage(doc, label);
      assertReversibleNonVetoLanguage(doc, label);
      expect(doc, label).toContain('Data loss, trust-boundary violation, or uncapped spend.');
      expect(doc, label).toContain('Silent safety or upgrade-gate skips:');
      expect(doc, label).toContain('Broken CLI flag, argument, or exit-code contracts:');
      expect(doc, label).toContain('severity words alone never veto release');
      expect(doc, label).toMatch(/note-only/i);
    }
  });

  test('review/SKILL.md and review/sections/full-workflow.md eliminate severity-only downgrade prohibitions across Claude and Codex renders', () => {
    const pairs: ReadonlyArray<[string, string]> = [
      ['claude review/SKILL.md', fs.readFileSync(path.join(ROOT, 'review/SKILL.md'), 'utf8')],
      ['codex gstack-review/SKILL.md', fs.readFileSync(path.join(freshOutDir, '.agents/skills/gstack-review/SKILL.md'), 'utf8')],
      ['claude review/sections/full-workflow.md', fs.readFileSync(path.join(ROOT, 'review/sections/full-workflow.md'), 'utf8')],
      ['codex gstack-review/sections/full-workflow.md', fs.readFileSync(path.join(freshOutDir, '.agents/skills/gstack-review/sections/full-workflow.md'), 'utf8')],
    ];

    for (const [label, doc] of pairs) {
      assertNoContradictoryPhrases(doc, label);
      if (label.endsWith('SKILL.md')) {
        assertCompactReviewSkillHardBlockFloor(doc, label);
      } else {
        assertProtectedHardBlockLanguage(doc, label);
      }
      assertReversibleNonVetoLanguage(doc, label);
    }
  });

  test('review-army light-reliability specialist brief aligns CRITICAL vs INFORMATIONAL without mutating the 6 full-depth briefs', () => {
    const ctx: TemplateContext = {
      skillName: 'ship',
      tmplPath: 'ship/SKILL.md.tmpl',
      host: 'claude',
      paths: HOST_PATHS.claude,
    };
    const resolverOut = generateReviewArmy(ctx);
    const shipArmy = fs.readFileSync(path.join(ROOT, 'ship/sections/review-army.md'), 'utf8');
    const light = lightReliabilitySectionTexts(ROOT);
    const fullBriefs = sectionTexts(ROOT);

    for (const [label, text] of [
      ['generateReviewArmy(ship)', resolverOut],
      ['ship/sections/review-army.md', shipArmy],
      ['lightReliabilitySectionTexts().specialistLight', light.specialistLight],
    ] as const) {
      assertNoContradictoryPhrases(text, label);
      assertProtectedHardBlockLanguage(text, label);
      assertReversibleNonVetoLanguage(text, label);
      expect(text, label).toMatch(/note-only/i);
    }

    // All 6 full-depth pinned briefs remain intact and non-empty
    expect(fullBriefs.specialist).toContain('CRITICAL means a test that would fail, a production break, or a security or data-loss defect; everything else is INFORMATIONAL.');
    expect(fullBriefs.redTeam.length).toBeGreaterThan(100);
  });

  test('fresh and resumed Codex/Claude renders read back identical aligned copies across all affected files', () => {
    // Second generation into the same directory simulates an upgraded/resumed refresh readback.
    const resumedGen = spawnSync(
      'bun',
      [...bunIsolationArgs(), 'run', 'scripts/gen-skill-docs.ts', '--host', 'codex', '--out-dir', freshOutDir],
      { cwd: ROOT, encoding: 'utf8', timeout: 120_000 },
    );
    expect(resumedGen.status, resumedGen.stderr || resumedGen.stdout).toBe(0);

    const renderedTargets = [
      path.join(ROOT, 'ship/sections/review-army.md'),
      path.join(ROOT, 'plan-eng-review/sections/review-sections.md'),
      path.join(ROOT, 'review/references/blocker-gate.md'),
      path.join(ROOT, 'review/SKILL.md'),
      path.join(ROOT, 'review/sections/full-workflow.md'),
      path.join(freshOutDir, '.agents/skills/gstack-ship/sections/review-army.md'),
      path.join(freshOutDir, '.agents/skills/gstack-plan-eng-review/sections/review-sections.md'),
      path.join(freshOutDir, '.agents/skills/gstack-review/references/blocker-gate.md'),
      path.join(freshOutDir, '.agents/skills/gstack-review/SKILL.md'),
      path.join(freshOutDir, '.agents/skills/gstack-review/sections/full-workflow.md'),
    ];

    for (const filePath of renderedTargets) {
      expect(fs.existsSync(filePath), `missing rendered target: ${filePath}`).toBe(true);
      const doc = fs.readFileSync(filePath, 'utf8');
      assertNoContradictoryPhrases(doc, filePath);
      if (filePath.endsWith('SKILL.md')) {
        assertCompactReviewSkillHardBlockFloor(doc, filePath);
      } else {
        assertProtectedHardBlockLanguage(doc, filePath);
      }
      assertReversibleNonVetoLanguage(doc, filePath);
    }
  });

  test.skipIf(process.platform === 'win32')(
    'isolated ./setup installs aligned Claude and Codex renderings on fresh and resumed runs',
    () => {
      const f = makeFixture();
      const source = makeSource(f, path.join(f.home, '.claude/skills/gstack'));
      const setupPath = path.join(source, 'setup');
      const setupArgsBase = ['--no-browser', '--no-timeline-stop-hook', '--no-team'];

      // Fresh install (Claude + Codex)
      const freshClaude = runSetup(f, setupPath, ['--host', 'claude', ...setupArgsBase]);
      expect(freshClaude.status, freshClaude.stdout + freshClaude.stderr).toBe(0);
      const freshCodex = runSetup(f, setupPath, ['--host', 'codex', ...setupArgsBase]);
      expect(freshCodex.status, freshCodex.stdout + freshCodex.stderr).toBe(0);

      const installedPaths = [
        path.join(f.home, '.claude/skills/review/SKILL.md'),
        path.join(f.home, '.claude/skills/review/references/blocker-gate.md'),
        path.join(f.home, '.claude/skills/review/sections/full-workflow.md'),
        path.join(f.home, '.claude/skills/gstack-ship/sections/review-army.md'),
        path.join(f.home, '.claude/skills/plan-eng-review/sections/review-sections.md'),
        path.join(f.home, '.codex/skills/gstack-review/SKILL.md'),
        path.join(f.home, '.codex/skills/gstack-review/references/blocker-gate.md'),
        path.join(f.home, '.codex/skills/gstack-review/sections/full-workflow.md'),
        path.join(f.home, '.codex/skills/gstack-ship/sections/review-army.md'),
        path.join(f.home, '.codex/skills/gstack-plan-eng-review/sections/review-sections.md'),
      ];

      const freshSnapshot = new Map<string, string>();
      for (const filePath of installedPaths) {
        expect(fs.existsSync(filePath), `fresh installed file missing: ${filePath}`).toBe(true);
        const resolved = fs.realpathSync(filePath);
        expect(resolved.startsWith(f.dir + path.sep), `installed path escaped fixture root: ${resolved}`).toBe(true);
        const doc = fs.readFileSync(filePath, 'utf8');
        assertNoContradictoryPhrases(doc, `fresh ${filePath}`);
        if (filePath.endsWith('SKILL.md')) {
          assertCompactReviewSkillHardBlockFloor(doc, `fresh ${filePath}`);
        } else {
          assertProtectedHardBlockLanguage(doc, `fresh ${filePath}`);
        }
        assertReversibleNonVetoLanguage(doc, `fresh ${filePath}`);
        freshSnapshot.set(filePath, doc);
      }

      // Resumed / refresh install (Claude + Codex)
      const resumedClaude = runSetup(f, setupPath, ['--host', 'claude', ...setupArgsBase]);
      expect(resumedClaude.status, resumedClaude.stdout + resumedClaude.stderr).toBe(0);
      const resumedCodex = runSetup(f, setupPath, ['--host', 'codex', ...setupArgsBase]);
      expect(resumedCodex.status, resumedCodex.stdout + resumedCodex.stderr).toBe(0);

      for (const filePath of installedPaths) {
        expect(fs.existsSync(filePath), `resumed installed file missing: ${filePath}`).toBe(true);
        const doc = fs.readFileSync(filePath, 'utf8');
        expect(doc, `resumed installed copy drifted: ${filePath}`).toBe(freshSnapshot.get(filePath)!);
        assertNoContradictoryPhrases(doc, `resumed ${filePath}`);
        if (filePath.endsWith('SKILL.md')) {
          assertCompactReviewSkillHardBlockFloor(doc, `resumed ${filePath}`);
        } else {
          assertProtectedHardBlockLanguage(doc, `resumed ${filePath}`);
        }
        assertReversibleNonVetoLanguage(doc, `resumed ${filePath}`);
      }
    },
    60_000,
  );

  test('negative controls: contradictory veto prose or dropped hard-blocker protections fail checks', () => {
    expect(() =>
      assertNoContradictoryPhrases(
        'Every finding MUST include a severity, CRITICAL (blocks shipping) or INFORMATIONAL (lower severity, still actioned)',
        'stale confidence',
      ),
    ).toThrow();
    expect(() =>
      assertNoContradictoryPhrases(
        'Never downgrade a verified bug to `INFORMATIONAL`.',
        'stale review skill',
      ),
    ).toThrow();
    expect(() =>
      assertProtectedHardBlockLanguage(
        'Everything is optional and ships with known issues.',
        'missing real blocker protection',
      ),
    ).toThrow();
  });
});
