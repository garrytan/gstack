/**
 * Section TemplateContext parity (v2 plan T9 / Codex consult absorbed-refinement #1).
 *
 * Section generation must use the SAME TemplateContext as the parent skill —
 * crucially the same skillName, so resolver `appliesTo` gating + tier behave
 * identically. If a section resolved with skillName "sections" (the bug
 * processSectionTemplate guards against), gated resolvers like CODEX_PLAN_REVIEW /
 * CONFIDENCE_CALIBRATION would render empty.
 *
 * We assert on the GENERATED section output: gated resolver content is present and
 * no placeholder is left unresolved. That can only be true if the parent ctx
 * (skillName=plan-eng-review) drove the resolve.
 */

import { describe, test, expect } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(import.meta.dir, '..');
const SECTIONS = path.join(ROOT, 'plan-eng-review', 'sections');

function readSection(file: string): string {
  return fs.readFileSync(path.join(SECTIONS, file), 'utf-8');
}

describe('section TemplateContext parity (skillName pinned to parent)', () => {
  test('no generated section has unresolved {{PLACEHOLDER}} tokens', () => {
    for (const md of fs.readdirSync(SECTIONS).filter(f => f.endsWith('.md') && !f.endsWith('.md.tmpl'))) {
      const content = readSection(md);
      const unresolved = content.match(/\{\{[A-Z_]+(?::[^}]+)?\}\}/g);
      expect({ md, unresolved }).toEqual({ md, unresolved: null });
    }
  });

  test('the review section rendered the parts gated on its parent skill', () => {
    const content = readSection('review-sections.md');
    expect(content).toContain('#### Test Framework Detection');
    expect(content).toContain('#### Test Plan Artifact');
  });
});
