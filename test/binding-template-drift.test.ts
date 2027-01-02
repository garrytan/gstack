import { describe, test, expect } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';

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
  test('diff callers capture before reading and consume the original token', () => {
    const review = rendered('review/SKILL.md');
    expect(review.indexOf('gstack-review-log --start review')).toBeGreaterThan(-1);
    expect(review.indexOf('gstack-review-log --start review')).toBeLessThan(review.indexOf('`git diff <DIFF_BASE>`'));
    expect(review).toContain('--finish <token>');
    expect(review).toContain('"completed":<true|false>}');
  });

  test('review bot triage reads bodies through the guard (metadata/body split)', () => {
    const triage = rendered('review/greptile-triage.md');
    expect(triage).toContain('gstack-issue-guard --stdin --source review-bot');
    expect(triage).toContain('gstack-issue-guard --stdin --source greptile-replies');
  });
});
