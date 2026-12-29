import { describe, test, expect } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import { generateReviewDashboard } from '../scripts/resolvers/review-dashboard';
import { HOST_PATHS } from '../scripts/resolvers/types';
import { ALL_HOST_CONFIGS } from '../hosts';
import { expectMentions } from './helpers/prompt-structure';

/**
 * Template-drift tripwire for the content-binding wave. The bins are
 * code-enforced; the GRADING rules live as prose in rendered templates that
 * agents follow. This test pins the load-bearing rule text in the GENERATED
 * files so a template refactor can't silently drop a rule while the bins keep
 * working. (Prompt-followed prose is honest tier-2 enforcement — this tripwire
 * is what keeps it from being tier-3 vibes.)
 */

const ROOT = path.resolve(import.meta.dir, '..');

function rendered(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf-8');
}

describe('content-binding template drift', () => {




  test('land-and-deploy asks gstack-land-check about the pinned head and checks test evidence', () => {
    // Carved (prompt-token-load-reduction): Step 3.5 moved out of the skeleton
    // into the on-demand readiness-gate section — the grading rules live there.
    const land = rendered('land-and-deploy/sections/readiness-gate.md');
    expect(land).toContain('gstack-land-check --pr "$PR_NUMBER" --sha "$PR_HEAD"');
    expect(land).toContain('gstack-evidence check --label tests --expect-cmd "$TEST_COMMAND" --max-age 24');
    expect(land).toContain('gstack-evidence run --label tests -- "$TEST_COMMAND"');
  });

  test('the review dashboard staleness rule is wtree-first for diff-scoped rows', () => {
    // The dashboard text is generated into every skill that embeds
    // {{REVIEW_DASHBOARD}}; plan-eng-review is the canonical carrier.
    const plan = rendered('plan-eng-review/sections/review-sections.md');
    expect(plan).toContain('---WTREE---');
    expect(plan).toContain('Content-first rule');
    expect(plan).toContain('A failed command means UNKNOWN, treated as stale');
  });


  test('diff callers capture before reading and consume the original token', () => {
    const review = rendered('review/SKILL.md');
    expect(review.indexOf('gstack-review-log --start review')).toBeGreaterThan(-1);
    expect(review.indexOf('gstack-review-log --start review')).toBeLessThan(review.indexOf('`git diff <DIFF_BASE>`'));
    expect(review).toContain('--finish <token>');
    expect(review).toContain('"completed":<true|false>}');
  });

  test('dashboard selection and freshness precede a verdict on every host', () => {
    for (const host of ALL_HOST_CONFIGS) {
      const text = generateReviewDashboard({ host: host.name, skillName: 'plan-eng-review',
        tmplPath: 'plan-eng-review/SKILL.md.tmpl', paths: HOST_PATHS[host.name] }).replace(/\s+/g, ' ');
      const positions = ['**1. Choose the records', '**2. Check freshness',
        '**3. Choose the historical verdict', '**4. Display the dashboard'].map(marker => text.indexOf(marker));
      expect(positions.every(position => position >= 0)).toBe(true);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
      expectMentions(text, [['never', 'substitute', 'success']], 'text');
      expect(text).toContain('CLEARED requires the selected Eng Review to be `clean` and fresh under step 2');
      expect(text).toContain('A record never expires because of its age');
      expect(text).toContain('a mismatch makes the record stale');
      expect(text).not.toMatch(/7[- ]days?|seven[- ]day/i);
      expect(text).toContain('STALE or UNVERIFIED cannot clear Eng Review');
      expect(text).toContain('Missing `review_freshness`, including legacy log-only records, means UNVERIFIED');
    }
  });

  test('review bot triage reads bodies through the guard (metadata/body split)', () => {
    const triage = rendered('review/greptile-triage.md');
    expect(triage).toContain('gstack-issue-guard --stdin --source review-bot');
    expect(triage).toContain('gstack-issue-guard --stdin --source greptile-replies');
  });
});
