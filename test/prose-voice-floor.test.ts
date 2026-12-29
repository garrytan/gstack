/** GSTA-167 variant G part 1: every prose copy of the blocking floor stays the same words. */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BLOCKING_FLOOR } from '../lib/review-bar';

const ROOT = path.join(import.meta.dir, '..');

describe('the blocking floor (GSTA-167 part 1)', () => {
  // Value: protects=F10, every prose copy of the floor stays the same words (wrapped copies compared with whitespace
  //   collapsed); fails_when=a copy drifts from BLOCKING_FLOOR; seam=none
  test('every prose copy of the floor matches BLOCKING_FLOOR once whitespace is collapsed', () => {
    const files = ['capy/skill/gstack/factory.md', 'capy/README.md', 'docs/review-policy.md'];
    const drift = files.filter(f => !fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\s+/g, ' ').includes(BLOCKING_FLOOR));
    expect(drift).toEqual([]);
  });
});
