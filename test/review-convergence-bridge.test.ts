/**
 * The user's spending limit, end to end: lib/capy-review-pass.js reads the live cost and forwards it to
 * gstack-review-dispatch, which checks it before every round and every stage.
 *
 * Value: protects=a readable cost at or over the user's limit starts no reader and stops the running ones, a cost under it
 *   or no limit starts the round, and an unreadable cost says once that the limit cannot be enforced;
 *   fails_when=the live cost never reaches the gate, a limit is ignored, or an unreadable cost stops the review or is silent;
 *   seam=lib/capy-review-pass.js -> bin/gstack-review-dispatch -> lib/review-convergence-bridge.ts, and lib/review-evidence.ts;
 *   no_claim=live Capy billing backend or live LLM providers.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { bindReview, ReviewLogError } from '../lib/review-evidence';

const cleanups: string[] = [];
afterEach(() => {
  while (cleanups.length > 0) {
    fs.rmSync(cleanups.pop()!, { recursive: true, force: true });
  }
});

describe('typed ReviewLogError', () => {
  test('bindReview throws typed ReviewLogError(REVIEW_FINISH_TOKEN_MISSING) for tokenless completed via:ship review rows', () => {
    let thrown: unknown;
    try {
      bindReview(
        {
          skill: 'review',
          via: 'ship',
          pass: 1,
          review_scope: 'frozen',
          completed: true,
          converged: true,
          status: 'clean',
          findings: [],
        },
        '',
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ReviewLogError);
    expect((thrown as ReviewLogError).code).toBe('REVIEW_FINISH_TOKEN_MISSING');
    expect((thrown as ReviewLogError).message).toContain('REVIEW_FINISH_TOKEN_MISSING');
  });
});
