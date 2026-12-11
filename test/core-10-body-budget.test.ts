/**
 * Deterministic Core-10 progressive-disclosure body-budget guard (GST-4793 / B1.2c).
 *
 * Enforces the <=2,000 estimated core-token (<=8,000 byte excluding the shared
 * lean preamble block) budget on the slimmed Core-10 skills:
 *   - office-hours
 *   - plan-ceo-review
 *   - plan-eng-review
 *   - qa
 *   - review (slimmed in #4994)
 *
 * Also checks the Codex generated output (<16 KB) and verifies each skeleton
 * retains its safety gates, core step contracts, and lazy section STOP pointers.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { bunIsolationArgs } from '../lib/bun-isolation';

const ROOT = path.resolve(import.meta.dir, '..');

const CORE_EXCL_PREAMBLE_BYTE_BUDGET = 8_000;
const CORE_EST_TOKEN_BUDGET = 2_000;
const CORE_TMPL_BYTE_BUDGET = 8_000;
const CODEX_TOTAL_BYTE_BUDGET = 16_000;

const PREAMBLE_START_MARKER = '## Shared preamble (load first)';
const PREAMBLE_END_SENTINEL = 'Treat an unterminated block as ending at end-of-output.';

interface CoreSkillBudgetSpec {
  readonly name: string;
  readonly codexRelPath: string;
  readonly mustContainSkeleton: readonly string[];
  readonly mustContainSections: readonly string[];
}

const SLIMMED_CORE_SKILLS: readonly CoreSkillBudgetSpec[] = [
  {
    name: 'office-hours',
    codexRelPath: '.agents/skills/gstack-office-hours/SKILL.md',
    mustContainSkeleton: [
      'HARD GATE:',
      "what's your goal",
      '**Mode mapping:**',
      'sections/preflight.md',
      'sections/phase-2a-startup-diagnostic.md',
      'sections/premises.md',
      'sections/alternatives.md',
      '**Approval gate:**',
      'sections/design-and-handoff.md',
      '## Section self-check',
    ],
    mustContainSections: ['sections/preflight.md', 'sections/premises.md', 'sections/alternatives.md', 'sections/landscape.md', 'sections/design-and-handoff.md'],
  },
  {
    name: 'plan-ceo-review',
    codexRelPath: '.agents/skills/gstack-plan-ceo-review/SKILL.md',
    mustContainSkeleton: [
      '## Philosophy',
      '## Prime Directives',
      '## Engineering Preferences',
      '## Step 0: Nuclear Scope Challenge',
      'sections/review-sections.md',
      'EXIT PLAN MODE GATE',
      '## Section self-check',
    ],
    mustContainSections: ['sections/review-sections.md'],
  },
  {
    name: 'plan-eng-review',
    codexRelPath: '.agents/skills/gstack-plan-eng-review/SKILL.md',
    mustContainSkeleton: [
      '## Scope gate',
      '## Cognitive Patterns',
      'DESIGN_PLAN_COPY',
      'STALE_DESIGN_DOC',
      '### Step 0: Scope Challenge',
      '**Concrete harm only:**',
      '**Complexity gate:**',
      '**Paused question:**',
      'sections/review-sections.md',
      'EXIT PLAN MODE GATE',
      '## Section self-check',
    ],
    mustContainSections: ['sections/review-sections.md'],
  },
  {
    name: 'qa',
    codexRelPath: '.agents/skills/gstack-qa/SKILL.md',
    mustContainSkeleton: [
      '## Setup',
      'Test Plan Context',
      '## Phases 1-6: QA Baseline',
      '## Phase 7: Triage',
      '## Phase 8: Fix Loop',
      '### 8f. Self-Regulation',
      'sections/fix-loop-and-report.md',
      '## Additional Rules (qa-specific)',
    ],
    mustContainSections: [
      'sections/scope.md',
      'sections/browser-setup.md',
      'sections/exploratory.md',
      'sections/fix-loop-and-report.md',
    ],
  },
  {
    name: 'review',
    codexRelPath: '.agents/skills/gstack-review/SKILL.md',
    mustContainSkeleton: [
      '## Step 0: Detect platform and base branch',
      'Evidence-Backed Blocker Gate',
      'Read-Only Sandbox Calibration',
      'sections/full-workflow.md',
      'sections/review-army.md',
      '## Important Rules',
    ],
    mustContainSections: [
      'sections/plan-completion.md',
      'sections/full-workflow.md',
      'sections/review-army.md',
      'sections/edge-case-audit.md',
      'sections/shared-code-reuse.md',
    ],
  },
];

function measureExclPreambleBytes(content: string, skillName: string): {
  totalBytes: number;
  preambleBytes: number;
  exclPreambleBytes: number;
  estTokens: number;
} {
  const preambleStart = content.indexOf(PREAMBLE_START_MARKER);
  expect(preambleStart, `${skillName}: missing shared preamble header`).toBeGreaterThan(-1);

  const sentinelIdx = content.indexOf(PREAMBLE_END_SENTINEL, preambleStart);
  expect(sentinelIdx, `${skillName}: missing preamble end sentinel`).toBeGreaterThan(preambleStart);

  // Advance past the sentinel line and any blank lines immediately following the preamble block.
  let preambleEnd = sentinelIdx + PREAMBLE_END_SENTINEL.length;
  while (preambleEnd < content.length && (content[preambleEnd] === '\n' || content[preambleEnd] === '\r')) {
    preambleEnd++;
  }

  const preambleBytes = Buffer.byteLength(content.slice(preambleStart, preambleEnd));
  const totalBytes = Buffer.byteLength(content);
  const exclPreambleBytes = totalBytes - preambleBytes;
  return {
    totalBytes,
    preambleBytes,
    exclPreambleBytes,
    estTokens: Math.ceil(exclPreambleBytes / 4),
  };
}

describe('Core-10 progressive-disclosure body budget (<=2,000 core tokens)', () => {
  let renderedCodexDir = '';

  beforeAll(() => {
    renderedCodexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-core10-codex-'));
    const gen = spawnSync(
      'bun',
      [...bunIsolationArgs(), 'run', 'scripts/gen-skill-docs.ts', '--host', 'codex', '--out-dir', renderedCodexDir],
      { cwd: ROOT, encoding: 'utf8', timeout: 120_000 },
    );
    if (gen.status !== 0) {
      throw new Error(`gen-skill-docs --host codex failed: ${gen.stderr || gen.stdout}`);
    }
  });

  afterAll(() => {
    if (renderedCodexDir) {
      fs.rmSync(renderedCodexDir, { recursive: true, force: true });
    }
  });

  for (const spec of SLIMMED_CORE_SKILLS) {
    test(`${spec.name}/SKILL.md stays <= ${CORE_EST_TOKEN_BUDGET} est. core tokens (<=${CORE_EXCL_PREAMBLE_BYTE_BUDGET} B excl. preamble) on Claude and <${CODEX_TOTAL_BYTE_BUDGET} B on Codex`, () => {
      const tmplPath = path.join(ROOT, spec.name, 'SKILL.md.tmpl');
      const claudePath = path.join(ROOT, spec.name, 'SKILL.md');
      const codexPath = path.join(renderedCodexDir, spec.codexRelPath);

      const tmpl = fs.readFileSync(tmplPath, 'utf8');
      const claude = fs.readFileSync(claudePath, 'utf8');
      const codex = fs.readFileSync(codexPath, 'utf8');

      const { exclPreambleBytes, estTokens } = measureExclPreambleBytes(claude, spec.name);

      expect(
        Buffer.byteLength(tmpl),
        `${spec.name}/SKILL.md.tmpl exceeds ${CORE_TMPL_BYTE_BUDGET} B`,
      ).toBeLessThanOrEqual(CORE_TMPL_BYTE_BUDGET);

      expect(
        exclPreambleBytes,
        `${spec.name}/SKILL.md excl-preamble bytes (${exclPreambleBytes} B) exceed ${CORE_EXCL_PREAMBLE_BYTE_BUDGET} B`,
      ).toBeLessThanOrEqual(CORE_EXCL_PREAMBLE_BYTE_BUDGET);

      expect(
        estTokens,
        `${spec.name}/SKILL.md est. core tokens (${estTokens}) exceed ${CORE_EST_TOKEN_BUDGET}`,
      ).toBeLessThanOrEqual(CORE_EST_TOKEN_BUDGET);

      expect(
        Buffer.byteLength(codex),
        `${spec.codexRelPath} exceeds ${CODEX_TOTAL_BYTE_BUDGET} B`,
      ).toBeLessThan(CODEX_TOTAL_BYTE_BUDGET);

      for (const marker of spec.mustContainSkeleton) {
        expect(claude, `${spec.name}/SKILL.md missing required core contract "${marker}"`).toContain(marker);
      }
      for (const relSection of spec.mustContainSections) {
        expect(
          fs.existsSync(path.join(ROOT, spec.name, relSection)),
          `${spec.name}/${relSection} missing on disk`,
        ).toBe(true);
      }
    });
  }

  test('qa worst-case mode routes to Phase 7 instead of falling through into exploratory baseline', () => {
    const qaSkill = fs.readFileSync(path.join(ROOT, 'qa', 'SKILL.md'), 'utf8');
    expect(qaSkill).toContain('replaces baseline below → Phase 7 (skip exploratory)');
    expect(qaSkill).toContain('**Other runs:** Follow the shared section\'s ordered preparation');
    const bv = fs.readFileSync(path.join(ROOT, 'qa', 'sections', 'browser-verify.md'), 'utf8');
    expect(bv).toContain('for worst-case runs');
  });

  test('self-contained external autoplan plan-eng-review copy has no unresolved sections/review-sections.md read', () => {
    const autoplanEng = fs.readFileSync(
      path.join(renderedCodexDir, '.agents/skills/gstack-autoplan/plan-eng-review.md'),
      'utf8',
    );
    const startupLine = autoplanEng.split('\n').find((l) => l.startsWith('**Startup sequence**'));
    expect(startupLine).toBeDefined();
    expect(startupLine).not.toContain('sections/review-sections.md');
    expect(startupLine).not.toContain('{{');
    expect(startupLine).toContain('the `review-sections` section inlined in this SKILL.md');
    expect(autoplanEng).not.toContain('Read `sections/review-sections.md`');
  });
});
