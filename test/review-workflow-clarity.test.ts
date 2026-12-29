import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateReviewReads } from '../scripts/resolvers/review-reads';
import { HOST_PATHS } from '../scripts/resolvers/types';
import { expectMentions } from './helpers/prompt-structure';

const root = join(import.meta.dir, '..');

test('a reader that never answers is named in the report, on every host', () => {
  for (const host of ['claude', 'codex', 'gemini'] as const) {
    const reads = generateReviewReads({ skillName: 'review', tmplPath: 'review/SKILL.md.tmpl', host, paths: HOST_PATHS[host]! });
    expect(reads, host).toContain('one more reader takes its place');
  }
  expect(readFileSync(join(root, 'review/SKILL.md'), 'utf8')).toContain('who read the change, and whether another company');
});
