/**
 * Structural regression guard for ETHOS.md Principle 10 (Clear Thinking, Fewer Moving Parts),
 * the harmonized Principle 1 wording, the /autoplan plain-prose thesis, subtraction check,
 * Scope challenge fix, and tiebreakers, the non-blocking /review simplification lens, and
 * capy/skill/gstack/factory.md item 22.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

describe('Principle 10: Clear Thinking, Fewer Moving Parts', () => {
  let renderedCodexDir = '';

  beforeAll(() => {
    renderedCodexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-p10-codex-'));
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
      expect(text, `${label}: missing non-blocking simplification lens`).toContain('simplification (`advisory:true`, ASK-only/no AUTO-FIX: scope creep, moving parts, CC>10)');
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
      expect(text, `${label}: missing full Non-blocking Simplification Lens`).toContain('**Non-blocking Simplification Lens (`INFORMATIONAL`, `advisory:true` — never `CRITICAL`, ASK-only in Fix-First):**');
      expect(text, `${label}: missing Scope creep check`).toContain('1. **Scope creep:**');
      expect(text, `${label}: missing Moving parts check`).toContain('2. **Moving parts:**');
      expect(text, `${label}: missing Complexity hotspot check`).toContain('3. **Complexity hotspot (optional deterministic check):**');
      expect(text, `${label}: missing zero blocking power guard`).toContain('zero blocking power');
      expect(text, `${label}: missing advisory:true ASK-only Fix-First guard`).toContain('always emit with `advisory:true` so Step 5a keeps it ASK-only');
    }
  });

  test('factory.md item 22 carries portable clear-writing and deterministic-checks rule in clean public prose', () => {
    const factory = read('capy/skill/gstack/factory.md');
    expect(factory).toContain('22. **Clear writing, fewer moving parts.**');
    expect(factory).toContain('3-5 sentence plain-prose thesis');
    expect(factory).toContain('deterministic code checks');
    expect(factory).toContain('[ETHOS.md: 10. Clear Thinking, Fewer Moving Parts]');
  });
});
