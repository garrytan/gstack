/**
 * Structural regression guard for ETHOS.md Principle 10 (Clear Thinking, Fewer Moving Parts),
 * the harmonized Principle 1 wording, the /autoplan plain-prose thesis, subtraction check,
 * Scope challenge fix, and tiebreakers, the non-blocking /review simplification lens, and
 * capy/skill/gstack/factory.md.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { foldIntoUnreleased, parseFragment } from '../lib/changelog-fragments';
import { generateAskUserFormat } from '../scripts/resolvers/preamble/generate-ask-user-format';
import { generateHotPathPreambleStub, HOT_PATH_PREAMBLE_MAX_BYTES } from '../scripts/resolvers/preamble/generate-hot-path-stub';
import { generateRecoverableSpeed, RECOVERABLE_SPEED_HOT_PATH } from '../scripts/resolvers/reversibility';
import { HOST_PATHS, type TemplateContext } from '../scripts/resolvers/types';
import { readSkillStartup } from './helpers/skill-startup';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

const RESOLVER_CTX: TemplateContext = {
  skillName: 'review',
  tmplPath: 'review/SKILL.md.tmpl',
  benefitsFrom: [],
  host: 'claude',
  paths: HOST_PATHS.claude,
  preambleTier: 2,
};

let renderedCodexDir = '';

beforeAll(() => {
  renderedCodexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-ethos-codex-'));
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
  if (renderedCodexDir) fs.rmSync(renderedCodexDir, { recursive: true, force: true });
});

describe('Principle 10: Clear Thinking, Fewer Moving Parts', () => {

  test('ETHOS.md harmonizes Principle 1 and defines Principle 10 with summary and Credits alignment', () => {
    const ethos = read('ETHOS.md');
    const ethosFlat = ethos.replace(/\s+/g, ' ');
    expect(ethosFlat).toContain("full test coverage for the module's behavior, full feature implementation, all reachable edge cases, and real error paths.");
    expect(ethosFlat).toContain('Boil the requirement, not the mechanism:');
    expect(ethosFlat).not.toContain('100% test coverage for a module, full feature implementation, all edge cases, complete error paths.');

    expect(ethos).toContain('## 10. Clear Thinking, Fewer Moving Parts');
    expect(ethos).toContain('Write the plain-prose thesis first; let structure and code follow.');
    expect(ethos).toContain('subtract before you add');
    expect(ethos).toContain('Beware the trap of extreme precision.');
    expect(ethos).toContain('Clear Thinking, Fewer Moving Parts says: **write the thesis plainly first, subtract before adding, and choose the simplest mechanism that covers the requirement.**');
    expect(ethos).toContain('principle-subtract-before-you-add');
  });

  test('/autoplan carries plain-prose thesis, subtraction check, fixed Scope challenge, and Fewer moving parts on Claude and Codex', () => {
    const ceoDocs = [
      { label: 'template', text: read('autoplan/sections/ceo-phase.md.tmpl') },
      { label: 'claude', text: read('autoplan/sections/ceo-phase.md') },
      { label: 'codex', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-autoplan/sections/ceo-phase.md'), 'utf8').replace(/\r\n/g, '\n') },
    ];
    for (const { label, text } of ceoDocs) {
      expect(text, `${label}: missing plain-prose thesis rule`).toContain('Plain-prose thesis first:');
      expect(text, `${label}: missing subtract & justify rule`).toContain('Subtract & justify moving parts:');
    }

    const engDocs = [
      { label: 'template', text: read('autoplan/sections/eng-phase.md.tmpl') },
      { label: 'claude', text: read('autoplan/sections/eng-phase.md') },
      { label: 'codex', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-autoplan/sections/eng-phase.md'), 'utf8').replace(/\r\n/g, '\n') },
    ];
    for (const { label, text } of engDocs) {
      expect(text, `${label}: legacy never reduce contradiction still present`).not.toContain('Scope challenge: never reduce (P2)');
      expect(text, `${label}: missing updated Scope challenge rule`).toContain('Scope challenge: never drop real user requirements or tests (P1/P2), DO cut speculative moving parts, premature abstractions, and over-engineered plumbing (P3).');
    }

    const skillDocs = [
      { label: 'template', text: read('autoplan/SKILL.md.tmpl') },
      { label: 'claude', text: read('autoplan/SKILL.md') },
      { label: 'codex', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-autoplan/SKILL.md'), 'utf8').replace(/\r\n/g, '\n') },
    ];
    for (const { label, text } of skillDocs) {
      expect(text, `${label}: missing refined Completeness`).toContain('**Completeness** (cover real cases & tests, not speculative precision)');
      expect(text, `${label}: missing Fewer moving parts P3`).toContain('**Fewer moving parts** (subtract first; simpler mechanism at equal coverage)');
      expect(text, `${label}: missing P3 in CEO and Eng tiebreakers`).toContain('Tiebreakers: **CEO** P1+P2+P3, **Eng** P5+P3, **Design** P5+P1.');
    }
  });

  test('/review carries the non-blocking INFORMATIONAL simplification lens without changing the CRITICAL blocking floor', () => {
    const skillDocs = [
      { label: 'template', text: read('review/SKILL.md.tmpl') },
      { label: 'claude', text: read('review/SKILL.md') },
      { label: 'codex', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-review/SKILL.md'), 'utf8').replace(/\r\n/g, '\n') },
    ];
    for (const { label, text } of skillDocs) {
      expect(text, `${label}: missing non-blocking simplification lens`).toContain('simplification (`advisory:true`, note-only/no edit/ASK: scope creep, moving parts, CC>10)');
      expect(text, `${label}: guesses must stay in never-CRITICAL INFORMATIONAL list`).toMatch(/INFORMATIONAL` \(never `CRITICAL`\):\*\*[^\n]*guesses/);
      expect(text, `${label}: missing (max severity) dedup rule`).toContain('**One root cause = one finding** (max severity).');
      expect(text, `${label}: missing bad flag/arg contract rule`).toContain('(bad flag/arg, exit `0` on err)');
      expect(text, `${label}: missing trigger+trace blocker gate`).toContain('trigger+trace');
      expect(text, `${label}: missing no commit/push/PR guard`).toContain('no commit/push/PR');
      expect(text, `${label}: missing CRITICAL blocking floor`).toContain('would fail a test, break production, or lose data or secrets');
    }

    const fullWorkflowDocs = [
      { label: 'template', text: read('review/sections/full-workflow.md.tmpl') },
      { label: 'claude', text: read('review/sections/full-workflow.md') },
      { label: 'codex', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-review/sections/full-workflow.md'), 'utf8').replace(/\r\n/g, '\n') },
    ];
    for (const { label, text } of fullWorkflowDocs) {
      expect(text, `${label}: missing full Non-blocking Simplification Lens`).toContain('**Non-blocking Simplification Lens (`INFORMATIONAL`, `advisory:true` — never `CRITICAL`, note-only in Fix-First):**');
      expect(text, `${label}: missing Scope creep check`).toContain('1. **Scope creep:**');
      expect(text, `${label}: missing Moving parts check`).toContain('2. **Moving parts:**');
      expect(text, `${label}: missing Complexity hotspot check`).toContain('3. **Complexity hotspot (optional deterministic check):**');
      expect(text, `${label}: missing zero blocking power guard`).toContain('zero blocking power');
      expect(text, `${label}: missing advisory:true note-only Fix-First guard`).toContain('always emit with `advisory:true` so Step 5a keeps it note-only');
    }
  });

  test('factory.md carries portable clear-writing and deterministic-checks rule in clean public prose', () => {
    const factory = read('capy/skill/gstack/factory.md');
    expect(factory).toContain('**Clear writing, fewer moving parts.**');
    expect(factory).toContain('3-5 sentence plain-prose thesis');
    expect(factory).toContain('deterministic code checks');
    expect(factory).toContain('[ETHOS.md: 10. Clear Thinking, Fewer Moving Parts]');
  });

  test('Scope Challenge, implementation guidance, and review guidance make Principle 10 actionable across ETHOS, Claude, Codex, and QM', () => {
    const FOUNDING_LENS =
      'Think like a founding engineer. What delivers the full user outcome with the least machinery? Challenge assumptions, reuse or remove dependencies, defer unrelated work';
    const FOUR_EXAMPLES = [
      'one source of truth instead of sync',
      'model valid states instead of flag combinations',
      'remove unnecessary dependency before retry logic',
      'record events instead of reconstructing history',
    ] as const;
    const DELETION_FIRST = 'before prescribing more code, ask whether deleting the cause resolves the finding more completely';

    const ethosFlat = read('ETHOS.md').replace(/\s+/g, ' ');
    expect(ethosFlat).toContain(FOUNDING_LENS);
    for (const ex of FOUR_EXAMPLES) {
      expect(ethosFlat.toLowerCase(), `ETHOS.md missing example: ${ex}`).toContain(ex);
    }
    expect(ethosFlat.toLowerCase()).toContain(DELETION_FIRST);

    const scopeSurfaces = [
      { label: 'plan-eng-review/sections/review-sections.md.tmpl', text: read('plan-eng-review/sections/review-sections.md.tmpl') },
      { label: 'plan-eng-review/sections/review-sections.md', text: read('plan-eng-review/sections/review-sections.md') },
      { label: 'codex plan-eng-review/sections/review-sections.md', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-plan-eng-review/sections/review-sections.md'), 'utf8').replace(/\r\n/g, '\n') },
      { label: 'codex autoplan/plan-eng-review.md', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-autoplan/plan-eng-review.md'), 'utf8').replace(/\r\n/g, '\n') },
      { label: 'qm gstack-plan/SKILL.md', text: read('qm/sandbox/skills/gstack-plan/SKILL.md') },
    ];
    for (const { label, text } of scopeSurfaces) {
      expect(text.replace(/\s+/g, ' '), `${label}: missing founding-engineer Scope Challenge lens`).toContain(FOUNDING_LENS);
    }

    const implSurfaces = [
      { label: 'plan-eng-review/SKILL.md.tmpl', text: read('plan-eng-review/SKILL.md.tmpl') },
      { label: 'plan-eng-review/SKILL.md', text: read('plan-eng-review/SKILL.md') },
      { label: 'codex plan-eng-review/SKILL.md', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-plan-eng-review/SKILL.md'), 'utf8').replace(/\r\n/g, '\n') },
      { label: 'codex autoplan/plan-eng-review.md', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-autoplan/plan-eng-review.md'), 'utf8').replace(/\r\n/g, '\n') },
      { label: 'qm gstack-plan/SKILL.md', text: read('qm/sandbox/skills/gstack-plan/SKILL.md') },
    ];
    for (const { label, text } of implSurfaces) {
      const flat = text.replace(/\s+/g, ' ').toLowerCase();
      for (const ex of FOUR_EXAMPLES) {
        expect(flat, `${label}: missing implementation example "${ex}"`).toContain(ex);
      }
    }

    const reviewSurfaces = [
      { label: 'review/sections/full-workflow.md.tmpl', text: read('review/sections/full-workflow.md.tmpl') },
      { label: 'review/sections/full-workflow.md', text: read('review/sections/full-workflow.md') },
      { label: 'codex review/sections/full-workflow.md', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-review/sections/full-workflow.md'), 'utf8').replace(/\r\n/g, '\n') },
    ];
    for (const { label, text } of reviewSurfaces) {
      const flat = text.replace(/\s+/g, ' ').toLowerCase();
      expect(flat, `${label}: missing deletion-first review guidance`).toContain(DELETION_FIRST);
      expect(flat, `${label}: missing Step 5a deletion-first defect check`).toContain(
        'before prescribing more code for a defect, check whether deleting the cause resolves it more completely',
      );
    }
  });

  test('requirement-preservation contract and negative controls reject naive simplifications that drop requirements, safety, tests, or approvals', () => {
    const assertRequirementPreservation = (
      label: string,
      text: string,
      requiredGuards: readonly RegExp[],
    ) => {
      const flat = text.replace(/\s+/g, ' ');
      for (const guard of requiredGuards) {
        expect(flat, `${label}: missing requirement-preservation guard ${guard}`).toMatch(guard);
      }
      expect(flat, `${label}: must not introduce a deletion quota`).not.toMatch(/deletion quota|delete at least \d+/i);
      expect(flat, `${label}: must not add a new review/planning gate or checkbox`).not.toMatch(/new simplification gate|simplification checkbox/i);
    };

    const ethosP10 = read('ETHOS.md').split('## 10. Clear Thinking, Fewer Moving Parts')[1]!.split('## 11.')[0]!;
    const ethosGuards = [
      /full user outcome/i,
      /product ambition/i,
      /safety, tests, and approvals/i,
      /never drop real requirements, skip tests, or ship stubs/i,
    ] as const;
    assertRequirementPreservation('ETHOS.md Principle 10', ethosP10, ethosGuards);

    const engScope = read('plan-eng-review/sections/review-sections.md').split('### A. Assess the target')[1]!.split('### B. Resolve complexity selectors')[0]!;
    const scopeGuards = [
      /full user outcome/i,
      /keeping product ambition, real requirements, safety, tests, and approvals intact/i,
      /boil the requirement \(full coverage\), not the mechanism/i,
    ] as const;
    assertRequirementPreservation('plan-eng-review Scope Challenge', engScope, scopeGuards);

    const engPrefs = read('plan-eng-review/SKILL.md').split('## My engineering preferences')[1]!.split('## Cognitive Patterns')[0]!;
    const prefsGuards = [
      /test every behavior; every test catches a regression/i,
      /covering full user outcome, real edges, safety, and tests/i,
    ] as const;
    assertRequirementPreservation('plan-eng-review engineering preferences', engPrefs, prefsGuards);

    const reviewFull = read('review/sections/full-workflow.md');
    const reviewStep4 = reviewFull.split('**Non-blocking Simplification Lens')[1]!.split('\n\n')[0]!;
    const reviewStep5a = reviewFull.split('### Step 5a: Classify each finding')[1]!.split('### Step 5b:')[0]!;
    assertRequirementPreservation('review Step 4 simplification lens', reviewStep4, [
      /without dropping real requirements, safety, or tests/i,
      /zero blocking power/i,
    ]);
    assertRequirementPreservation('review Step 5a defect classification', reviewStep5a, [
      /without weakening behavior, safety, or tests/i,
    ]);

    // Negative controls: a naive simplification prompt that strips safety/tests/requirements
    // or adds a deletion quota MUST fail the requirement-preservation contract.
    expect(() =>
      assertRequirementPreservation(
        'naive-drop-safety',
        engScope.replace(/keeping product ambition, real requirements, safety, tests, and approvals intact/i, 'cutting as much code as possible'),
        scopeGuards,
      ),
    ).toThrow();
    expect(() =>
      assertRequirementPreservation(
        'naive-drop-tests',
        reviewStep5a.replace(/without weakening behavior, safety, or tests/i, 'even if coverage drops'),
        [/without weakening behavior, safety, or tests/i],
      ),
    ).toThrow();
    expect(() =>
      assertRequirementPreservation(
        'naive-deletion-quota',
        `${ethosP10} Enforce a deletion quota of delete at least 50 lines per PR.`,
        ethosGuards,
      ),
    ).toThrow();

    // Clean-room hygiene across all Principle 10 touched public surfaces and changelog fragment.
    const cleanRoomFiles = [
      'ETHOS.md',
      'plan-eng-review/SKILL.md.tmpl',
      'plan-eng-review/SKILL.md',
      'plan-eng-review/sections/review-sections.md.tmpl',
      'plan-eng-review/sections/review-sections.md',
      'review/sections/full-workflow.md.tmpl',
      'review/sections/full-workflow.md',
      'qm/sandbox/skills/gstack-plan/SKILL.md',
      ...(fs.existsSync(path.join(ROOT, 'changelog.d/feat-ethos-p10-founding-engineer-lens.md'))
        ? ['changelog.d/feat-ethos-p10-founding-engineer-lens.md']
        : []),
    ];
    for (const rel of cleanRoomFiles) {
      expect(read(rel), `${rel} leaked internal identifier`).not.toMatch(/\b[A-Z]{4,}-\d{3,}\b/);
    }
  });
});

describe('Principle 11: Move fast where you can recover', () => {

  test('ETHOS.md defines Principle 11 and updates How They Work Together', () => {
    const ethos = read('ETHOS.md');
    const ethosFlat = ethos.replace(/\s+/g, ' ');
    expect(ethos).toContain('## 11. Move Fast Where You Can Recover');
    expect(ethosFlat).toContain('Can you undo the harm to the user, not just revert the code?');
    expect(ethosFlat).toContain('A fast patch cannot unpublish a document or recover erased history.');
    expect(ethosFlat).toContain('Unknown reversibility is not evidence.');
    expect(ethosFlat).toContain('Unproven is not reversible.');
    expect(ethosFlat).toContain('Move Fast Where You Can Recover says: **ship faster on bounded, detectable, reversible changes; prevent irreversible user harm before shipping, and never treat unknown reversibility as reversible.**');
  });

  test('shared resolver renders compact and all role modes, and fails closed on omitted, removed, or invalid args', () => {
    expect(generateRecoverableSpeed(RESOLVER_CTX, ['compact'])).toBe(
      '**Recoverable speed:** can harm be undone?',
    );
    expect(RECOVERABLE_SPEED_HOT_PATH).toBe(
      'Recoverable:undo harm?,unknown!=reversible,keep controls',
    );

    const roleExpectations: Array<[string, string]> = [
      ['plan', '**In engineering review:** Weigh option risk, proof depth, and scope recommendations by user-harm reversibility'],
      ['review', '**In pre-landing review:** Keep verified CRITICAL defects blocking and mandatory controls intact'],
      ['ship', '**In shipping:** Keep every required test, review, and approval gate intact'],
    ];
    for (const [role, expectedLine] of roleExpectations) {
      const rendered = generateRecoverableSpeed(RESOLVER_CTX, [role]);
      expect(rendered, role).toContain('Move fast where you can recover (ETHOS.md §11)');
      expect(rendered, role).toContain('can you undo the harm to the user, not just revert the code?');
      expect(rendered, role).toContain('Unknown reversibility is not evidence (unproven != reversible)');
      expect(rendered, role).toContain('no new gate and no skipping required approvals');
      expect(rendered, role).toContain(expectedLine);
    }

    expect(() => generateRecoverableSpeed(RESOLVER_CTX)).toThrow(/exactly 1 mode argument/i);
    expect(() => generateRecoverableSpeed(RESOLVER_CTX, [])).toThrow(/exactly 1 mode argument/i);
    expect(() => generateRecoverableSpeed(RESOLVER_CTX, ['full'])).toThrow(/unknown mode/i);
    expect(() => generateRecoverableSpeed(RESOLVER_CTX, ['typo'])).toThrow(/unknown mode/i);
    expect(() => generateRecoverableSpeed(RESOLVER_CTX, ['toString'])).toThrow(/unknown mode/i);
    expect(() => generateRecoverableSpeed(RESOLVER_CTX, ['constructor'])).toThrow(/unknown mode/i);
    expect(() => generateRecoverableSpeed(RESOLVER_CTX, ['__proto__'])).toThrow(/unknown mode/i);
    expect(() => generateRecoverableSpeed(RESOLVER_CTX, ['plan', 'extra'])).toThrow(/exactly 1 mode argument/i);
  });

  test('owner/approval card guidance carries literal Principle 11 clauses in default lean preamble, AskUserQuestion (standard + planReview), and preamble-full', () => {
    const stub = generateHotPathPreambleStub(RESOLVER_CTX);
    expect(Buffer.byteLength(stub, 'utf8')).toBeLessThanOrEqual(HOT_PATH_PREAMBLE_MAX_BYTES);
    expect(stub).toContain(RECOVERABLE_SPEED_HOT_PATH);

    const claudePreambles = fs.existsSync(path.join(ROOT, 'references/preamble.md'))
      ? ['references/preamble.md']
      : ['review/sections/preamble.md', 'plan-eng-review/sections/preamble.md', 'ship/sections/preamble.md'];
    for (const rel of claudePreambles) {
      const emitted = read(rel);
      expect(Buffer.byteLength(emitted, 'utf8'), rel).toBeLessThanOrEqual(HOT_PATH_PREAMBLE_MAX_BYTES);
      expect(emitted, rel).toContain('<!-- AUTO-GENERATED from ');
      expect(emitted, rel).toContain('<!-- Regenerate: bun run gen:skill-docs -->');
      expect(emitted, rel).toContain(RECOVERABLE_SPEED_HOT_PATH);
    }

    const codexPreambles = fs.existsSync(path.join(renderedCodexDir, '.agents/skills/gstack/references/preamble.md'))
      ? ['.agents/skills/gstack/references/preamble.md']
      : [
          '.agents/skills/gstack-review/sections/preamble.md',
          '.agents/skills/gstack-plan-eng-review/sections/preamble.md',
          '.agents/skills/gstack-ship/sections/preamble.md',
        ];
    for (const codexRel of codexPreambles) {
      const emitted = fs.readFileSync(path.join(renderedCodexDir, codexRel), 'utf8').replace(/\r\n/g, '\n');
      expect(emitted, codexRel).toContain('<!-- AUTO-GENERATED from ');
      expect(emitted, codexRel).toContain('<!-- Regenerate: bun run gen:skill-docs -->');
      expect(emitted, codexRel).toContain(RECOVERABLE_SPEED_HOT_PATH);
    }

    const auq = generateAskUserFormat(RESOLVER_CTX);
    const auqPlan = generateAskUserFormat({ ...RESOLVER_CTX, skillName: 'plan-eng-review', tmplPath: 'plan-eng-review/SKILL.md.tmpl' });
    const preambleFull = read('references/preamble-full.md');
    for (const [label, doc] of [
      ['generateAskUserFormat', auq],
      ['generateAskUserFormat(planReview:true)', auqPlan],
      ['references/preamble-full.md', preambleFull],
    ] as const) {
      expect(doc, label).toContain('**Move fast where you can recover (owner cards):**');
      expect(doc, label).toContain('can you undo the harm to the user, not just revert the code?');
      expect(doc, label).toContain('no internal jargon or acronyms');
      expect(doc, label).toContain('Unknown reversibility is not evidence (unproven != reversible)');
      expect(doc, label).toContain('no new gate and no skipping required approvals');
      expect(doc, label).toContain('When user harm or reversibility is at stake, user-harm reversibility is stated in plain English');
    }
  });

  test('/plan-eng-review, /review, and /gstack-ship carry literal Principle 11 guidance on Claude and Codex without dropping review commands or syntax', () => {
    const skeletons = [
      { label: 'plan-eng-review (claude)', text: read('plan-eng-review/SKILL.md') },
      { label: 'plan-eng-review (codex)', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-plan-eng-review/SKILL.md'), 'utf8').replace(/\r\n/g, '\n') },
      { label: 'ship (claude)', text: read('ship/SKILL.md') },
      { label: 'ship (codex)', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-ship/SKILL.md'), 'utf8').replace(/\r\n/g, '\n') },
    ];
    for (const { label, text } of skeletons) {
      expect(text, `${label}: missing compact Principle 11 cue`).toContain(
        '**Recoverable speed:** can harm be undone?',
      );
    }

    // Default quick /review (single-pass-inline) loads review/sections/preamble.md at startup
    // while keeping review/SKILL.md verbatim under its 10,020-byte cap with all commands intact.
    const reviewStartup = readSkillStartup(path.join(ROOT, 'review/SKILL.md'));
    expect(reviewStartup).toContain(RECOVERABLE_SPEED_HOT_PATH);
    const reviewClaude = read('review/SKILL.md');
    const reviewCodex = fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-review/SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
    expect(Buffer.byteLength(reviewClaude, 'utf8')).toBeLessThanOrEqual(10_020);
    for (const [label, doc] of [['review (claude)', reviewClaude], ['review (codex)', reviewCodex]] as const) {
      expect(doc, label).toContain('gh pr view --json baseRefName -q .baseRefName');
      expect(doc, label).toContain('(1.2-1.3,');
      expect(doc, label).toContain('- **Verified concrete behavioral defect = `CRITICAL`:**');
      expect(doc, label).toContain('- **Silent safety/upgrade-gate or validation/policy skip = `CRITICAL`**');
      expect(doc, label).toContain('- **Broken CLI/API contract = `CRITICAL`**');
      expect(doc, label).toContain('/`No issues found.`;');
      expect(doc, label).toContain('`Gate edits: <note|none>`');
    }

    const sections = [
      {
        label: 'plan-eng-review/sections/review-sections.md (claude)',
        text: read('plan-eng-review/sections/review-sections.md'),
        role: '**In engineering review:**',
      },
      {
        label: 'plan-eng-review/sections/review-sections.md (codex)',
        text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-plan-eng-review/sections/review-sections.md'), 'utf8').replace(/\r\n/g, '\n'),
        role: '**In engineering review:**',
      },
      {
        label: 'review/sections/full-workflow.md (claude)',
        text: read('review/sections/full-workflow.md'),
        role: '**In pre-landing review:**',
      },
      {
        label: 'review/sections/full-workflow.md (codex)',
        text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-review/sections/full-workflow.md'), 'utf8').replace(/\r\n/g, '\n'),
        role: '**In pre-landing review:**',
      },
      {
        label: 'ship/sections/preflight.md (claude)',
        text: read('ship/sections/preflight.md'),
        role: '**In shipping:**',
      },
      {
        label: 'ship/sections/preflight.md (codex)',
        text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-ship/sections/preflight.md'), 'utf8').replace(/\r\n/g, '\n'),
        role: '**In shipping:**',
      },
    ];
    for (const { label, text, role } of sections) {
      expect(text, `${label}: missing Principle 11 heading`).toContain('Move fast where you can recover (ETHOS.md §11)');
      expect(text, `${label}: missing core question`).toContain('can you undo the harm to the user, not just revert the code?');
      expect(text, `${label}: missing epistemic clause`).toContain('Unknown reversibility is not evidence (unproven != reversible)');
      expect(text, `${label}: missing controls-intact clause`).toContain('no new gate and no skipping required approvals');
      expect(text, `${label}: missing role-specific guidance`).toContain(role);
    }
  });

  const PRINCIPLE_11_FRAGMENT = 'changelog.d/feat-ethos-move-fast-where-recoverable.md';
  const PRINCIPLE_11_CHANGELOG_MARKER = '**Move fast where you can recover (ETHOS.md Principle 11):**';
  const PRINCIPLE_11_ENTRY_START =
    /^[ \t]{0,3}(?:[-*][ \t]+)?\*\*Move fast where you can recover \(ETHOS\.md Principle 11\):\*\*/;
  const PRINCIPLE_11_CHANGELOG_REQUIRED = [
    PRINCIPLE_11_CHANGELOG_MARKER,
    'ETHOS.md',
    'scripts/resolvers/reversibility.ts',
    'user-harm reversibility',
  ] as const;
  const FORBIDDEN_INTERNAL_ID = /\b(?:GST|GSTA|GBRA|GEVA|FOUN|HARN|ALPH|ETHOS|BACKTEST)-\d+\b/;

  const isHeadingOrBreak = (line: string) =>
    /^[ \t]{0,3}#{1,6}(?:[ \t]|$)/.test(line) ||
    /^[ \t]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);

  function extractFoldedPrinciple11Entries(changelogText: string): string | null {
    const lines = changelogText.replace(/\r\n/g, '\n').split('\n');
    const blocks: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (!PRINCIPLE_11_ENTRY_START.test(lines[i]!)) continue;
      const block: string[] = [lines[i]!];
      const pendingBlanks: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const line = lines[j]!;
        if (line.trim() === '') {
          pendingBlanks.push(line);
          j++;
          continue;
        }
        if (pendingBlanks.length > 0) {
          if (/^[ \t]+\S/.test(line) && !isHeadingOrBreak(line)) {
            block.push(...pendingBlanks, line);
            pendingBlanks.length = 0;
            j++;
            continue;
          }
          break;
        }
        if (isHeadingOrBreak(line) || /^(?:[-*]|\d+[.)])[ \t]+/.test(line)) {
          break;
        }
        block.push(line);
        j++;
      }
      blocks.push(block.join('\n'));
      i = j - 1;
    }
    return blocks.length > 0 ? blocks.join('\n\n') : null;
  }

  function readPrinciple11Changelog(rootDir: string): { source: string; text: string } {
    const fragmentPath = path.join(rootDir, PRINCIPLE_11_FRAGMENT);
    if (fs.existsSync(fragmentPath)) {
      return {
        source: PRINCIPLE_11_FRAGMENT,
        text: fs.readFileSync(fragmentPath, 'utf8').replace(/\r\n/g, '\n'),
      };
    }
    const changelogPath = path.join(rootDir, 'CHANGELOG.md');
    if (!fs.existsSync(changelogPath)) {
      throw new Error(
        `Principle 11 changelog entry missing: neither ${PRINCIPLE_11_FRAGMENT} nor CHANGELOG.md exists under ${rootDir}`,
      );
    }
    const changelogText = fs.readFileSync(changelogPath, 'utf8').replace(/\r\n/g, '\n');
    const folded = extractFoldedPrinciple11Entries(changelogText);
    if (folded === null) {
      throw new Error(
        `Principle 11 changelog entry missing: ${PRINCIPLE_11_FRAGMENT} was folded/removed and CHANGELOG.md has no "${PRINCIPLE_11_CHANGELOG_MARKER}" entry`,
      );
    }
    return {
      source: 'CHANGELOG.md (Principle 11 entry)',
      text: folded,
    };
  }

  function assertPrinciple11Changelog(rootDir: string): { source: string; text: string } {
    const entry = readPrinciple11Changelog(rootDir);
    for (const phrase of PRINCIPLE_11_CHANGELOG_REQUIRED) {
      expect(entry.text, `${entry.source} missing required Principle 11 text`).toContain(phrase);
    }
    expect(entry.text, `${entry.source} leaked internal identifier`).not.toMatch(FORBIDDEN_INTERNAL_ID);
    return entry;
  }

  test('public Principle 11 prose stays free of internal tracker IDs and private org names', () => {
    const publicFiles = [
      'ETHOS.md',
      'scripts/resolvers/reversibility.ts',
      'scripts/resolvers/preamble/generate-ask-user-format.ts',
      'references/preamble-full.md',
      ...(fs.existsSync(path.join(ROOT, 'references/preamble.md'))
        ? ['references/preamble.md']
        : ['review/sections/preamble.md', 'plan-eng-review/sections/preamble.md', 'ship/sections/preamble.md']),
      'hosts/qm.ts',
      'plan-eng-review/SKILL.md.tmpl',
      'plan-eng-review/SKILL.md',
      'plan-eng-review/sections/review-sections.md.tmpl',
      'plan-eng-review/sections/review-sections.md',
      'review/SKILL.md.tmpl',
      'review/SKILL.md',
      'review/sections/full-workflow.md.tmpl',
      'review/sections/full-workflow.md',
      'ship/SKILL.md.tmpl',
      'ship/SKILL.md',
      'ship/sections/preflight.md.tmpl',
      'ship/sections/preflight.md',
    ];
    for (const file of publicFiles) {
      expect(read(file), `${file} leaked internal identifier`).not.toMatch(FORBIDDEN_INTERNAL_ID);
    }
    assertPrinciple11Changelog(ROOT);
  });

  test('Principle 11 changelog guard passes for unfolded fragment and folded CHANGELOG.md, and fails when missing, incomplete, or leaking internal IDs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-p11-changelog-'));
    try {
      const sampleFragment = [
        '### Added',
        '- **Move fast where you can recover (ETHOS.md Principle 11):** Added the named principle to `ETHOS.md` and wired it from `scripts/resolvers/reversibility.ts` emphasizing user-harm reversibility over code revertability.',
        '',
      ].join('\n');
      const baseChangelog = [
        '# Changelog',
        '',
        '## [1.112.1.0] - 2026-12-17',
        '',
        '### Fixed',
        '- Historical release note with legacy tracker reference (GST-4292).',
        '',
      ].join('\n');

      // 1. Unfolded fragment present: reads changelog.d fragment and passes.
      fs.mkdirSync(path.join(tmp, 'changelog.d'), { recursive: true });
      fs.writeFileSync(path.join(tmp, PRINCIPLE_11_FRAGMENT), sampleFragment);
      fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), baseChangelog);
      const unfolded = assertPrinciple11Changelog(tmp);
      expect(unfolded.source).toBe(PRINCIPLE_11_FRAGMENT);
      expect(unfolded.text).toContain(PRINCIPLE_11_CHANGELOG_MARKER);

      // 2. Folded into CHANGELOG.md via release-stamp folding and fragment deleted: passes without tripping on historical IDs.
      const parsed = parseFragment(PRINCIPLE_11_FRAGMENT, sampleFragment);
      expect('code' in parsed).toBe(false);
      if ('code' in parsed) throw new Error(parsed.message);
      const foldedChangelog = foldIntoUnreleased(baseChangelog, [parsed])
        .replace('## [Unreleased]', '## [1.113.0.0] - 2026-12-18')
        .replace(
          'over code revertability.',
          'over code revertability.\n- Adjacent bullet with unrelated legacy ID (GST-9999).',
        );
      fs.rmSync(path.join(tmp, PRINCIPLE_11_FRAGMENT));
      fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), foldedChangelog);
      const folded = assertPrinciple11Changelog(tmp);
      expect(folded.source).toBe('CHANGELOG.md (Principle 11 entry)');
      expect(folded.text).toContain('user-harm reversibility');
      expect(folded.text).not.toContain('GST-9999');

      // 3. Folded entry leaking an internal ID on an indented continuation sub-bullet: must still fail.
      fs.writeFileSync(
        path.join(tmp, 'CHANGELOG.md'),
        foldedChangelog.replace(
          'over code revertability.',
          'over code revertability.\n\n  - Indented follow-up leaking GSTA-999.',
        ),
      );
      expect(() => assertPrinciple11Changelog(tmp)).toThrow();

      // 4. Folded entry truncated / missing required Principle 11 content: must still fail.
      fs.writeFileSync(
        path.join(tmp, 'CHANGELOG.md'),
        '# Changelog\n\n## [1.113.0.0] - 2026-12-18\n\n### Added\n- **Move fast where you can recover (ETHOS.md Principle 11):** Stub only.\n',
      );
      expect(() => assertPrinciple11Changelog(tmp)).toThrow();

      // 5. Neither fragment nor CHANGELOG.md holds the entry: must fail clearly.
      fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), baseChangelog);
      expect(() => assertPrinciple11Changelog(tmp)).toThrow(/Principle 11 changelog entry missing/);

      // 6. Neither file exists at all: must fail clearly.
      fs.rmSync(path.join(tmp, 'CHANGELOG.md'));
      expect(() => assertPrinciple11Changelog(tmp)).toThrow(/neither .* nor CHANGELOG\.md exists/);

      // 7. Unfolded fragment leaking an internal ID: must still fail.
      fs.writeFileSync(
        path.join(tmp, PRINCIPLE_11_FRAGMENT),
        sampleFragment.replace('over code revertability.', 'over code revertability (GST-1234).'),
      );
      expect(() => assertPrinciple11Changelog(tmp)).toThrow();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
