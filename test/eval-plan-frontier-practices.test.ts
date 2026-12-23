/**
 * Contract checks for /eval-plan's active-category task-format, scoring,
 * infrastructure-noise, and Stage-0 transcript-audit checklist (Step 1d).
 *
 * Uses structural/token and meaning-level assertions (docs/test-value-bar.md)
 * across both the committed Claude SKILL.md and a live Codex host render so
 * wording can be refined without brittle sentence pins while any dropped
 * practice, missing cache-cooldown caveat, or missing active-only scope line
 * fails immediately.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { REASONING_OUTPUT_FLOOR } from '../lib/eval-plan';
import { between, compact, expectAbsent, expectMentions, expectOrdered, expectTokens } from './helpers/prompt-structure';

const ROOT = path.resolve(import.meta.dir, '..');
const SKILL_MD = path.join(ROOT, 'eval-plan', 'SKILL.md');
const SKILL_TMPL = path.join(ROOT, 'eval-plan', 'SKILL.md.tmpl');

const STEP_1D_TOKENS = [
  'tasks/<id>/{instruction.md,task.toml,environment/,solution/,planted-bug/,tests/}',
  'separate',
  'reward.json',
  'grading.json',
  'transcript.jsonl',
  'zero-cost',
  'Explicit',
  'Implicit',
  'Contextual/Noisy',
  'Negative Control',
  'should_trigger: false',
  'Outcome',
  'Process',
  'Style/Hygiene',
  'Efficiency',
  '3x',
  'infra_error',
  'model_failure',
  'CPU/RAM/UTC',
  'bare',
  'treatment',
  '5-minute',
  '310s',
  'pass@1',
  'pass^3',
  'submission_exists',
  'build_ok',
  'checks_passed/total',
  'overall_score',
  'fix B -> break A',
  '5–10',
  'timeoutMs >= 300s',
  REASONING_OUTPUT_FLOOR.toLocaleString('en-US'),
];

const STEP_1D_MEANING: string[][] = [
  ['active', 're-run', 'only'],
  ['retroactively', 'closed', 'historical'],
  ['closed', 'comparisons'],
  ['logging-only', 'new', 'preregistration'],
  ['never', 'mount', 'tests/', 'solution/', 'planted-bug/'],
  ['immutable', 'declared', 'deliverables', 'network-disabled', 'verifier'],
  ['offline', 'regrading'],
  ['guaranteed', 'floor', '3x', 'ceiling'],
  ['interleave', 'paired', 'same', 'window'],
  ['identical', 'prompt', 'prefix', 'concurrently', 'cache', 'scope', '5', 'minutes'],
  ['workspaces', 'prefixes', '310s', 'cooldown', 'usage', 'counters'],
  ['strict', 'binary', 'pass', '0%'],
  ['intermediate', 'verification', 'checkpoints', 'oscillation'],
  ['inspect', '5–10', 'stage-0', 'trajectories'],
  ['fewer', '5', 'ordinary', 'shortfall'],
  ['thinking', 'output', 'empty-200', 'runaway'],
  ['global-context', 'grounding', 'cropped'],
];

function assertStep1dContract(text: string, label: string): void {
  expectOrdered(text, [
    '## Step 0: Size the question',
    '## Boundaries',
    '## Step 1: Preregistration',
    '### Step 1b: Arms and their price',
    '### Step 1c: Candidate-side blinding',
    '### Step 1d: Active eval task format, scoring, and loop practices',
    '## Step 2: zero-cost stub-model dry run',
    '## Step 3: Check the judge and the cost',
    '## Step 4: Try a few cases, then run',
    '## Step 5: Results beside the no-gstack arm',
  ], label);

  const privateRun = compact(between(text, '## Step 0: Size the question', '## Step 1: Preregistration'));
  expectTokens(privateRun, [
    'No preregistration, pilot, halfway look or second approval', 'Try a few development cases first',
    'approved budget', 'Pin the model, reasoning effort and limits', 'same cases for every arm', 'Blind the grader',
  ], `${label} private experiment`);

  expectTokens(text, [
    'EVAL_STAGE0_UNPROVEN',
    'PREREG_INCOMPLETE',
    'EVAL_BUDGET_EXHAUSTED',
    'selftest',
    'aa-noise',
    'verify-grader',
    "O'Brien-Fleming",
    "A grader treats the agent's repo as hostile",
    'RESULTS: ok',
    'GSTACK_RESULT: skill=eval-plan status=gate_pending run=<outdir>',
  ], `${label} core gates`);

  const step1d = compact(between(
    text,
    '### Step 1d: Active eval task format, scoring, and loop practices',
    '## Step 2: zero-cost stub-model dry run',
  ));
  expectTokens(step1d, STEP_1D_TOKENS, `${label} Step 1d`);
  expectMentions(step1d, STEP_1D_MEANING, `${label} Step 1d`);
}

describe('/eval-plan Step 1d frontier eval practices', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-eval-plan-codex-'));
  afterAll(() => fs.rmSync(outDir, { recursive: true, force: true }));

  test('generated Claude eval-plan/SKILL.md carries all six practices, cache caveat, and active-only scope', () => {
    const skill = fs.readFileSync(SKILL_MD, 'utf8');
    assertStep1dContract(skill, 'claude eval-plan/SKILL.md');
  });

  test('generated Codex eval-plan SKILL.md carries the same Step 1d contract', () => {
    const render = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), 'run', 'scripts/gen-skill-docs.ts', '--host', 'codex', '--out-dir', outDir],
      { cwd: ROOT, encoding: 'utf8', timeout: 120_000 },
    );
    expect(render.status, `gen-skill-docs --host codex failed:\n${render.stderr}`).toBe(0);
    const codexSkill = fs.readFileSync(path.join(outDir, '.agents', 'skills', 'gstack-eval-plan', 'SKILL.md'), 'utf8');
    assertStep1dContract(codexSkill, 'codex gstack-eval-plan/SKILL.md');
  });

  test('eval-plan template and generated SKILL.md stay free of internal rule numbers', () => {
    for (const [name, file] of [['tmpl', SKILL_TMPL], ['generated', SKILL_MD]] as const) {
      const text = fs.readFileSync(file, 'utf8');
      expectAbsent(text, [/\bR\d{2,3}\b/], `eval-plan ${name}`);
    }
  });
});
