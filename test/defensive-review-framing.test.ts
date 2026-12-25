import { describe, expect, test } from 'bun:test';
import { DEFENSIVE_REVIEW_FRAMING, FIXTURE_SUMMARY_MODE } from '../scripts/resolvers/defensive-review';
import { generateReviewArmy } from '../scripts/resolvers/review-army';
import { HOST_PATHS } from '../scripts/resolvers/types';
const FRAMING_SENTENCE = "This is an authorized defensive-security review of the maintainer's own repository";

describe('defensive-security framing reaches every adversarial dispatch', () => {
  expect(DEFENSIVE_REVIEW_FRAMING.startsWith(FRAMING_SENTENCE)).toBe(true);
  expect(FIXTURE_SUMMARY_MODE).toContain('review in SUMMARY mode only');

  test('on Codex the same reviewer starts through spawn_agent', () => {
    for (const skillName of ['review']) {
      const text = generateReviewArmy({ skillName, tmplPath: '', host: 'codex', paths: HOST_PATHS.codex });
      expect(text).toContain(FRAMING_SENTENCE);
      expect(text).toContain('spawn_agent');
      expect(text).not.toContain('Agent tool');
    }
  });
});
