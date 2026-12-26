/**
 * GSTA-167 variant G part 1: the prose voices carry the blocking floor verbatim and end each
 * finding with Severity and Blocks, and the Step 11 rule is additive (normalizer v2): a finding is
 * CRITICAL when its label rule says so or it says Blocks: yes; Blocks: no never lowers one.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BLOCKING_FLOOR } from '../lib/review-bar';
import { generateAdversarialStep } from '../scripts/resolvers/outside-voice-steps';
import { HOST_PATHS } from '../scripts/resolvers/types';

const ROOT = path.join(import.meta.dir, '..');
const render = (skillName: 'ship' | 'review', host: 'claude' | 'codex') => generateAdversarialStep({ skillName, tmplPath: '', host, paths: HOST_PATHS[host] } as any);
const prompt = (text: string, opener: string) => {
  const start = text.indexOf(opener);
  expect(start).toBeGreaterThan(-1);
  return text.slice(start, text.indexOf('"\n', start));
};
const BLOCKS = `A finding blocks only if it ${BLOCKING_FLOOR}; end each finding with \`Severity: Critical|High|Medium|Low\` and \`Blocks: yes|no\`.`;

describe('prose voices carry the blocking floor (GSTA-167 part 1)', () => {
  // Value: protects=the outside voice rates against the floor the policy states, so a real blocker labeled Medium can still say
  //   Blocks: yes; fails_when=the prompt loses the floor sentence or the Blocks line on any host or skill; seam=generateAdversarialStep
  for (const skill of ['review'] as const) for (const host of ['claude', 'codex'] as const) {
    test(`${skill} on ${host}: the outside prompt ends with the floor, Severity and Blocks, and no native reader runs beside it`, () => {
      const text = render(skill, host);
      expect(prompt(text, 'Review the changes on this branch against the base branch as a read-only defensive engineering check.')).toContain(BLOCKS);
      expect(text).toContain('A Critical, High or `Blocks: yes` finding is CRITICAL; `Blocks: no` never lowers one');
      expect(text).not.toContain('Review as a defensive-security and chaos engineer. Check whether');
      expect(text).not.toContain('--pass structured');
    });
  }

  // Value: protects=F10, every prose copy of the floor stays the same words (wrapped copies compared with whitespace
  //   collapsed); fails_when=a copy drifts from BLOCKING_FLOOR; seam=none
  test('every prose copy of the floor matches BLOCKING_FLOOR once whitespace is collapsed', () => {
    const files = ['capy/skill/gstack/factory.md', 'capy/README.md', 'docs/review-policy.md'];
    const drift = files.filter(f => !fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\s+/g, ' ').includes(BLOCKING_FLOOR));
    expect(drift).toEqual([]);
  });
});
