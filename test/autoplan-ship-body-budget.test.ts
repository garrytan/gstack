/**
 * Deterministic progressive-disclosure body-budget, scope-gate, context-bill
 * freshness wiring, and evidence.json sync guard (GST-4814 / B1.2d).
 *
 * Enforces <=2,000 estimated core tokens (<=8,000 B excluding shared preamble)
 * on Claude and <16,000 B on Codex for autoplan and ship, verifies the <=3-file
 * small-feature scope gate in /autoplan, verifies gen-skill-docs --dry-run
 * catches stale docs/context-bill.md, and verifies plan-ceo-review #402 sync
 * in docs/inventory/evidence.json.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { runGeneration } from '../scripts/gen-skill-docs';

const ROOT = path.resolve(import.meta.dir, '..');

const CORE_EXCL_PREAMBLE_BYTE_BUDGET = 8_000;
const CORE_EST_TOKEN_BUDGET = 2_000;
const CORE_TMPL_BYTE_BUDGET = 8_000;
const CODEX_TOTAL_BYTE_BUDGET = 16_000;

const PREAMBLE_START_MARKER = '## Shared preamble (load first)';
const PREAMBLE_END_SENTINEL = 'Treat an unterminated block as ending at end-of-output.';

function measureExclPreambleBytes(content: string, skillName: string) {
  const preambleStart = content.indexOf(PREAMBLE_START_MARKER);
  expect(preambleStart, `${skillName}: missing shared preamble header`).toBeGreaterThan(-1);
  const sentinelIdx = content.indexOf(PREAMBLE_END_SENTINEL, preambleStart);
  expect(sentinelIdx, `${skillName}: missing preamble end sentinel`).toBeGreaterThan(preambleStart);
  let preambleEnd = sentinelIdx + PREAMBLE_END_SENTINEL.length;
  while (preambleEnd < content.length && (content[preambleEnd] === '\n' || content[preambleEnd] === '\r')) {
    preambleEnd++;
  }
  const preambleBytes = Buffer.byteLength(content.slice(preambleStart, preambleEnd));
  const totalBytes = Buffer.byteLength(content);
  const exclPreambleBytes = totalBytes - preambleBytes;
  return { totalBytes, preambleBytes, exclPreambleBytes, estTokens: Math.ceil(exclPreambleBytes / 4) };
}

describe('Core-10 Wave 2b body budget (autoplan & ship <=2,000 core tokens)', () => {
  let renderedCodexDir = '';

  beforeAll(() => {
    renderedCodexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-wave2b-codex-'));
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

  const SPECS = [
    {
      name: 'autoplan',
      codexRelPath: '.agents/skills/gstack-autoplan/SKILL.md',
      mustContainSkeleton: [
        '## Scope gate (small-feature check)',
        '`<= 3` files',
        '## The 6 Decision Principles & Classification',
        'Concrete harm only:',
        'Phases MUST run in strict order: CEO → Design (if UI scope) → DX (if developer-facing scope) → Eng.',
        'sections/intake-and-preflight.md',
        'sections/gate-and-completion.md',
      ],
      mustContainSections: [
        'sections/intake-and-preflight.md',
        'sections/ceo-phase.md',
        'sections/design-phase.md',
        'sections/dx-phase.md',
        'sections/eng-phase.md',
        'sections/phase-close.md',
        'sections/gate-and-completion.md',
        'sections/tasks-aggregator.md',
        'sections/unattended.md',
        'sections/ceo-only.md',
      ],
    },
    {
      name: 'ship',
      codexRelPath: '.agents/skills/gstack-ship/SKILL.md',
      mustContainSkeleton: [
        '# Ship:',
        'only a finding that would fail a test, break production, or lose data or secrets',
        'gstack-ship-budget start',
        'sections/preflight.md',
        'sections/release-prep.md',
        'sections/verify-and-push.md',
        '## Section self-check (before you finish)',
        '## Important Rules',
      ],
      mustContainSections: [
        'sections/preflight.md',
        'sections/tests.md',
        'sections/review-army.md',
        'sections/adversarial.md',
        'sections/release-prep.md',
        'sections/changelog.md',
        'sections/documentation.md',
        'sections/verify-and-push.md',
        'sections/pr-body.md',
        'sections/handoff.md',
      ],
    },
  ] as const;

  for (const spec of SPECS) {
    test(`${spec.name}/SKILL.md stays <= ${CORE_EST_TOKEN_BUDGET} est. core tokens (<=${CORE_EXCL_PREAMBLE_BYTE_BUDGET} B excl. preamble) on Claude and <${CODEX_TOTAL_BYTE_BUDGET} B on Codex`, () => {
      const tmpl = fs.readFileSync(path.join(ROOT, spec.name, 'SKILL.md.tmpl'), 'utf8');
      const claude = fs.readFileSync(path.join(ROOT, spec.name, 'SKILL.md'), 'utf8');
      const codex = fs.readFileSync(path.join(renderedCodexDir, spec.codexRelPath), 'utf8');
      const { exclPreambleBytes, estTokens } = measureExclPreambleBytes(claude, spec.name);

      expect(Buffer.byteLength(tmpl)).toBeLessThanOrEqual(CORE_TMPL_BYTE_BUDGET);
      expect(exclPreambleBytes).toBeLessThanOrEqual(CORE_EXCL_PREAMBLE_BYTE_BUDGET);
      expect(estTokens).toBeLessThanOrEqual(CORE_EST_TOKEN_BUDGET);
      expect(Buffer.byteLength(codex)).toBeLessThan(CODEX_TOTAL_BYTE_BUDGET);

      for (const marker of spec.mustContainSkeleton) {
        expect(claude, `${spec.name}/SKILL.md missing "${marker}"`).toContain(marker);
      }
      for (const relSection of spec.mustContainSections) {
        const secPath = path.join(ROOT, spec.name, relSection);
        expect(fs.existsSync(secPath), `${spec.name}/${relSection} missing`).toBe(true);
        const secBody = fs.readFileSync(secPath, 'utf8');
        expect(secBody).not.toMatch(/^> \*\*STOP\.\*\*[^\n]*SKILL\.md/m);
      }
    });
  }

  test('gen-skill-docs --dry-run flags a stale docs/context-bill.md in an isolated output root', async () => {
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-context-bill-fresh-'));
    try {
      const first = await runGeneration({ host: 'claude', outputRoot: tmpOut, contentLinkRoot: null });
      expect(first.exitCode, JSON.stringify(first.diagnostics)).toBe(0);
      expect(first.artifacts.some(a => a.kind === 'context-bill' && a.relativePath === 'docs/context-bill.md')).toBe(true);

      fs.writeFileSync(path.join(tmpOut, 'docs', 'context-bill.md'), '# stale context bill\n');
      const dry = await runGeneration({ host: 'claude', dryRun: true, outputRoot: tmpOut, contentLinkRoot: null });
      expect(dry.exitCode).toBe(1);
      expect(dry.diagnostics.some(d => d.kind === 'stale' && d.relativePath === 'docs/context-bill.md')).toBe(true);
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  test('docs/inventory/evidence.json records plan-ceo-review #273 as no-effect with FIX-METHOD', () => {
    const ledger = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/inventory/evidence.json'), 'utf8'));
    const row = ledger.parts['plan-ceo-review'];
    expect(row.status).toBe('no-effect');
    expect(row.sources.some((s: string) => s.includes('gstack-evals #273'))).toBe(true);
    expect(row.r48?.verdict).toBe('FIX-METHOD');
  });

  test('autoplan requires the zero-LLM deterministic baseline check in Phase 1 and excludes new LLM calls from the small-feature fast-path on Claude and Codex', () => {
    const BASELINE_BULLET =
      '- Zero-LLM baseline: for any LLM step, answer "What does a deterministic (zero-LLM)\n' +
      '  baseline get, and what measured delta justifies LLM latency and tokens?" with evidence\n' +
      '  or a test plan (else note "no LLM step"); a missing answer is a finding.';

    const skillDocs = [
      { label: 'template', text: fs.readFileSync(path.join(ROOT, 'autoplan', 'SKILL.md.tmpl'), 'utf8') },
      { label: 'claude', text: fs.readFileSync(path.join(ROOT, 'autoplan', 'SKILL.md'), 'utf8') },
      { label: 'codex', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-autoplan/SKILL.md'), 'utf8') },
    ];
    for (const { label, text } of skillDocs) {
      const gateStart = text.indexOf('## Scope gate (small-feature check)');
      const principlesStart = text.indexOf('## The 6 Decision Principles & Classification');
      expect(gateStart, `${label}: missing Scope gate heading`).toBeGreaterThan(-1);
      expect(principlesStart, `${label}: missing Decision Principles heading`).toBeGreaterThan(gateStart);
      const gateBlock = text.slice(gateStart, principlesStart);
      expect(gateBlock, `${label}: small-feature scope gate must exclude new LLM calls`).toContain('new LLM calls');
    }

    const ceoDocs = [
      { label: 'template', text: fs.readFileSync(path.join(ROOT, 'autoplan', 'sections', 'ceo-phase.md.tmpl'), 'utf8') },
      { label: 'claude', text: fs.readFileSync(path.join(ROOT, 'autoplan', 'sections', 'ceo-phase.md'), 'utf8') },
      { label: 'codex', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-autoplan/sections/ceo-phase.md'), 'utf8') },
    ];

    for (const { label, text } of ceoDocs) {
      const overrideStart = text.indexOf('**Override rules:**');
      const checklistStart = text.indexOf('**Required execution checklist (CEO):**');
      expect(overrideStart, `${label}: missing Override rules heading`).toBeGreaterThan(-1);
      expect(checklistStart, `${label}: missing Required execution checklist heading`).toBeGreaterThan(overrideStart);

      const overrideBlock = text.slice(overrideStart, checklistStart);
      expect(overrideBlock, `${label}: missing zero-LLM baseline bullet`).toContain(BASELINE_BULLET);

      const gstackPartsIdx = overrideBlock.indexOf('- List each part the plan adds to gstack');
      const baselineIdx = overrideBlock.indexOf(BASELINE_BULLET);
      const alternativesIdx = overrideBlock.indexOf('- Alternatives:');
      expect(gstackPartsIdx, `${label}: missing gstack-parts bullet`).toBeGreaterThan(-1);
      expect(baselineIdx, `${label}: zero-LLM bullet should follow gstack-parts bullet`).toBeGreaterThan(gstackPartsIdx);
      expect(alternativesIdx, `${label}: zero-LLM bullet should precede Alternatives bullet`).toBeGreaterThan(baselineIdx);
    }
  });
});
