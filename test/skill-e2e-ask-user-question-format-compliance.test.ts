/**
 * AskUserQuestion format-compliance gate (gate, paid, native SDK tool capture).
 *
 * Drives /plan-devex-review to its first question through AskUserQuestion, then
 * captures the exact public permission-callback fields without answering. It
 * checks the fields software reads (one Recommendation line, exactly one
 * (recommended) option) and recommendation substance >=4; the periodic
 * skill-e2e-auq-matrix holds the same bar for the other question-heavy skills.
 */
import { test, expect } from 'bun:test';
import { CAPTURE_MS } from './helpers/eval-budgets';
import { describeE2ETier } from './helpers/e2e-gate';
import * as fs from 'node:fs';
import { captureNativeFirstAuq, type NativeAuqCapture } from './helpers/auq-native-capture';
import {
  setupSkillDir,
  skillFromWorktree,
  scoreAuqFormat,
  auqMachineFormatProblems,
  gradeAuqRecommendation,
} from './helpers/auq-sdk-capture';

const describeE2E = describeE2ETier('gate');
const runId = `auq-format-gate-${process.env.EVALS_RUN_ID ?? 'local'}`;

const PLAN = `# Plan: Launch a "developer-friendly" pricing tier

## Goal
Increase developer adoption.

## Success metric
More signups.

## Premise
We haven't talked to any developers about whether price is the barrier. The team
agreed it "feels like" it should be cheaper. We'll add a new Stripe tier, a React
pricing page, a Postgres entitlements table, and a Redis cache — no tests
mentioned, no rollout plan, no auth check on the upgrade endpoint.

## CLI
Ship a \`mytool pricing\` command and a setup wizard for the new tier.
`;

describeE2E('AskUserQuestion format compliance (gate)', () => {
  test(
    "/plan-devex-review's first AskUserQuestion is a compliant decision brief",
    async () => {
      const skillName = 'plan-devex-review';
      const dir = setupSkillDir({
        skillName, ...skillFromWorktree(skillName), fixtures: { 'plan.md': PLAN }, tmpPrefix: 'auq-format-gate-',
      });

      let capture: NativeAuqCapture;
      try {
        capture = await captureNativeFirstAuq({
          planDir: dir, skillName, testName: 'auq-format-gate', runId,
          scenario: 'Read plan.md — that is the plan to review (developer-experience scope). Walk the review until the first AskUserQuestion.',
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }

      const text = capture.text;
      if (!text.trim()) throw new Error('No AskUserQuestion captured — the skill never reached its first question.');
      const problems = auqMachineFormatProblems(capture.question);
      if (problems.length > 0) {
        throw new Error(`AskUserQuestion format: ${problems.join('; ')}\n--- captured AUQ ---\n${text}`);
      }

      const fmt = scoreAuqFormat(text);
      const g = await gradeAuqRecommendation(text);
      // eslint-disable-next-line no-console
      console.log(
        `[auq-format-gate] format=${fmt.present}/${fmt.total} substance=${g.substance} ` +
          `recPresent=${g.present} literalBecause=${g.hadLiteralBecause}`,
      );
      expect(g.present).toBe(true);
      if (g.substance < 4) {
        throw new Error(
          `Recommendation substance ${g.substance} < 4 (boilerplate/weak):\n--- captured AUQ ---\n${text}`,
        );
      }
    },
    CAPTURE_MS,
  );
});
