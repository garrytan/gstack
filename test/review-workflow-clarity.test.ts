import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateReviewReads } from '../scripts/resolvers/review-reads';
import { generateConfidenceCalibration } from '../scripts/resolvers/confidence';
import { HOST_PATHS, type TemplateContext } from '../scripts/resolvers/types';
import { expectMentions } from './helpers/prompt-structure';

const root = join(import.meta.dir, '..');

test('a reader that never answers is named in the report, on every host', () => {
  for (const host of ['claude', 'codex', 'gemini'] as const) {
    const reads = generateReviewReads({ skillName: 'review', tmplPath: 'review/SKILL.md.tmpl', host, paths: HOST_PATHS[host]! });
    expect(reads, host).toContain('one more reader takes its place');
  }
  expect(readFileSync(join(root, 'review/SKILL.md'), 'utf8')).toContain('who read the change, and whether another company');
});

test('a failed outside voice is missing coverage, never a pass', () => {
  const section = readFileSync(join(root, 'review/sections/edge-case-audit.md'), 'utf8');
  expect(section.replace(/\s+/g, ' ')).toContain('a failed run is missing coverage. Say so; it is never a pass, and nothing else replaces it.');
  expect(section).not.toContain('All errors are non-blocking');
});

test('plan-eng-review confidence uses its severity labels without an undefined P0 exception', () => {
  const ctx: TemplateContext = { skillName: 'plan-eng-review', tmplPath: 'plan-eng-review/SKILL.md.tmpl',
    host: 'claude', paths: HOST_PATHS.claude };
  const confidence = generateConfidenceCalibration(ctx);
  expect(confidence).toContain('[CRITICAL]');
  expect(confidence).toContain('[CRITICAL|INFORMATIONAL]');
  expect(confidence).not.toMatch(/\bP[012]\b/);
  const flat = confidence.replace(/\s+/g, ' ');
  for (const row of [
    /\| 9-10 \|[^|]*\| Show normally \|/, /\| 7-8 \|[^|]*\| Show normally \|/,
    /\| 5-6 \|[^|]*\| Show with caveat/, /\| 3-4 \|[^|]*\| Suppress from main report/,
    /\| 1-2 \|[^|]*\| Suppress\. If a catastrophic risk is suspected, read the code and verify a reachable path first before reporting\b/,
  ]) expect(flat).toMatch(row);
  expect(flat).not.toMatch(/explicitly speculative/i);
  expect(flat).toMatch(/the finding is unverified/i);
  expect(flat).toContain('file:line');
  expect(flat).toMatch(/force its confidence to 4-5/i);
  expect(flat).toMatch(/never invent speculative confidence 7\+/i);
  expect(confidence).toContain('Pre-emit verification gate');
  expect(confidence).not.toContain('FP classes the gate kills');
  expect(confidence).not.toContain('1539-framework-aware-review.md');
  expectMentions(generateConfidenceCalibration({ ...ctx, skillName: 'ship' }), [['only', 'severity', 'report']], 'section');
});
