import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateReviewArmy } from '../scripts/resolvers/review-army';
import { HOST_PATHS } from '../scripts/resolvers/types';
import { expectMentions } from './helpers/prompt-structure';

const root = join(import.meta.dir, '..');

test('a failed cross-cutting review is never clean', () => {
  const army = generateReviewArmy({ skillName: 'review', tmplPath: 'review/SKILL.md.tmpl',
    host: 'claude', paths: HOST_PATHS.claude });
  expectMentions(army.replace(/\s+/g, ' '), [['failed', 'incomplete', 'never clean']], 'review army');
  expect(army).not.toContain('skip silently');
});

test('a failed outside voice is missing coverage, never a pass', () => {
  const section = readFileSync(join(root, 'review/sections/edge-case-audit.md'), 'utf8');
  expect(section.replace(/\s+/g, ' ')).toContain('a failed run is missing coverage. Say so; it is never a pass, and nothing else replaces it.');
  expect(section).not.toContain('All errors are non-blocking');
});
