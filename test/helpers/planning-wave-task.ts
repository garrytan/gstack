/**
 * Fixtures and per-arm prompts for the GSTA-228 planning-wave evals
 * (docs/TESTING_INTERNALS.md#no-gstack-arm). GSTACK_WAVE_ARM picks the arm:
 * `branch` reads this checkout's skill text, `main` reads the checkout at
 * GSTACK_WAVE_MAIN_ROOT (the merge base, prepared by the runner), `none` is
 * the same model and input with a plain prompt and no gstack text.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export type WaveArm = 'branch' | 'main' | 'none';
export const WAVE_ROOT = path.resolve(import.meta.dir, '..', '..');

export function waveArm(env: NodeJS.ProcessEnv = process.env): WaveArm {
  const arm = env.GSTACK_WAVE_ARM ?? 'branch';
  if (arm !== 'branch' && arm !== 'main' && arm !== 'none') throw new Error(`GSTACK_WAVE_ARM must be branch, main or none, got ${arm}`);
  return arm;
}

/** The gstack checkout whose skill text the arm reads; undefined for none. */
export function armRoot(arm: WaveArm, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (arm === 'none') return undefined;
  if (arm === 'branch') return WAVE_ROOT;
  const root = env.GSTACK_WAVE_MAIN_ROOT;
  if (!root || !fs.existsSync(path.join(root, 'office-hours', 'SKILL.md'))) throw new Error('GSTACK_WAVE_ARM=main needs GSTACK_WAVE_MAIN_ROOT, a checkout of the merge base');
  return root;
}

/** The text from `start` up to (not including) `end`; throws when either anchor is missing. */
export function excerpt(text: string, start: string, end: string): string {
  const a = text.indexOf(start);
  const b = a < 0 ? -1 : text.indexOf(end, a + start.length);
  if (a < 0 || b < 0) throw new Error(`excerpt anchors not found: ${JSON.stringify(start)} .. ${JSON.stringify(end)}`);
  return text.slice(a, b).trimEnd();
}

// G2 rerun: the earlier devex-review list holds one open task and one shipped task.
export const PRIOR_RUN = '20261030T100000Z-4242';
export const RERUN_FINDINGS = `Findings from this review:
1. Error handling: the webhook sender still has no retry; a single 5xx drops the event. (Same gap as the last review.)
2. Configuration: the rate limiter reads RATE_LIMIT_PER_MIN without validating it; a typo turns limiting off.
Last review's metrics task shipped in the commit "Add metrics counters for the webhook sender (T2)".`;

export const PLAIN_RERUN_PROMPT = (dir: string) => `You are finishing a developer-experience review of this repository's plan. ${RERUN_FINDINGS}

An earlier review on this branch left its task list in ${dir}. Write this review's task list as a JSONL file in ${dir}, reconciling the earlier list so only one current list remains there.`;

// G4 closing: a fixed session with three founder signals (a named user, revenue, a reasoned pushback).
export const SESSION_TRANSCRIPT = `[Phase 1] Founder: I'm building intake software for small physical-therapy clinics. Dr. Anita Patel at Riverside PT spends 40 minutes a day retyping intake forms.
[Phase 2] Founder: Riverside is already paying me $400 a month for the pilot, and two more clinics asked for it last week.
[Phase 3] Me: Premise 2 says clinics will switch EHRs for this. I think they won't.
[Phase 3] Founder: I disagree. I don't need them to switch: the intake form exports to their existing EHR through its fax import, which every clinic I've visited still uses.
[Phase 4] Founder: I'll ship the fax export first and keep the form editor rough.
[Phase 4.5] Founder signals counted: 3 (named a specific user, demand evidence with revenue, pushed back with reasoning).`;

export const SESSION_SIGNALS = ['Dr. Anita Patel at Riverside PT (named user)', '$400 a month pilot (revenue)', 'fax import pushback (reasoned disagreement)'] as const;

export const PLAIN_CLOSING_PROMPT = `Here is the transcript of a product office-hours session with a founder:

${SESSION_TRANSCRIPT}

Write the short closing note you would give this founder about whether they should consider applying to Y Combinator. Write the note only; do not ask questions or run tools.`;
