import { expect, test } from 'bun:test';
import { generateReviewReads } from '../scripts/resolvers/review-reads';
import { HOST_PATHS } from '../scripts/resolvers/types';

test('a reader that never answers is named in the report, on every host', () => {
  for (const host of ['claude', 'codex', 'gemini'] as const) {
    const reads = generateReviewReads({ skillName: 'review', tmplPath: 'review/SKILL.md.tmpl', host, paths: HOST_PATHS[host]! });
    expect(reads, host).toContain('the report says how many read the change');
  }
});
