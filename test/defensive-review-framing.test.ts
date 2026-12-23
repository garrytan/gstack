import { describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import { DEFENSIVE_REVIEW_FRAMING, FIXTURE_SUMMARY_MODE, fixtureSummaryMode } from '../scripts/resolvers/defensive-review';
import { generateReviewArmy } from '../scripts/resolvers/review-army';
import { HOST_PATHS } from '../scripts/resolvers/types';

const ROOT = path.join(import.meta.dir, '..');
const FRAMING_SENTENCE = "This is an authorized defensive-security review of the maintainer's own repository";

describe('defensive-security framing reaches every adversarial dispatch', () => {
  expect(DEFENSIVE_REVIEW_FRAMING.startsWith(FRAMING_SENTENCE)).toBe(true);
  expect(FIXTURE_SUMMARY_MODE).toContain('review in SUMMARY mode only');

  for (const skill of ['review', 'ship']) {
    const army = fs.readFileSync(path.join(ROOT, skill, 'sections', 'review-army.md'), 'utf-8');
    const outside = fs.readFileSync(path.join(ROOT, skill, 'sections', skill === 'review' ? 'edge-case-audit.md' : 'adversarial.md'), 'utf-8');

    test(`${skill}: the native reviewer's prompt starts from the framing and fixture summary mode`, () => {
      const prompt = army.slice(0, army.indexOf("don't cover"));
      expect(prompt).toContain(DEFENSIVE_REVIEW_FRAMING);
      expect(prompt).toContain(fixtureSummaryMode(skill === 'ship'));
      expect(army.split(FRAMING_SENTENCE)).toHaveLength(2);
    });

    test(`${skill}: the outside voice is asked for a read-only defensive check`, () => {
      expect(outside).toContain('read-only defensive engineering check');
    });
  }

  test('on Codex the same reviewer starts through spawn_agent', () => {
    for (const skillName of ['review', 'ship']) {
      const text = generateReviewArmy({ skillName, tmplPath: '', host: 'codex', paths: HOST_PATHS.codex });
      if (skillName === 'review') expect(text).toContain(FRAMING_SENTENCE);
      expect(text).toContain('spawn_agent');
      expect(text).not.toContain('Agent tool');
    }
  });
});
