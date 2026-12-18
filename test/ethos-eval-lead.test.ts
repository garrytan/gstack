/**
 * Structural regression guard for ETHOS.md Principle 12 (A Failed Evaluation Is
 * an Engineering Lead), its agents-digest entry, zero hot-path preamble bloat,
 * and conflicting failure-path prose replacements across Claude and Codex.
 *
 * Evidence scope (dated 2026-12-17): These free automated regression tests
 * verify representation, conflicting-prose removal, and prompt-budget
 * invariants — NOT live agent behavioral compliance (paid live behavioral evals
 * are deferred).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { DIGEST_BYTE_BUDGET, DIGEST_RELPATH, generateAgentsDigest } from '../scripts/gen-agents-digest';
import {
  generateHotPathPreambleStub,
  HOT_PATH_PREAMBLE_MAX_BYTES,
} from '../scripts/resolvers/preamble/generate-hot-path-stub';
import { HOST_PATHS, type TemplateContext } from '../scripts/resolvers/types';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const flat = (s: string) => s.replace(/\s+/g, ' ');

const CANONICAL_PRINCIPLE_12 =
  'A failed evaluation is an engineering lead. Be relentless about the goal and flexible about the approach. ' +
  'When an eval or test fails, separate whether this version can ship from whether the goal is worth pursuing. ' +
  'Preserve the original failure. Fix the cause. Verify the result. Never weaken a check to manufacture success. ' +
  'Never ship unverified work. Explicit human decisions remain binding.';

const RESOLVER_CTX: TemplateContext = {
  skillName: 'review',
  tmplPath: 'review/SKILL.md.tmpl',
  benefitsFrom: [],
  host: 'claude',
  paths: HOST_PATHS.claude,
  preambleTier: 2,
};

let renderedCodexDir = '';

beforeAll(() => {
  renderedCodexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-ethos-p12-codex-'));
  const gen = spawnSync(
    'bun',
    [...bunIsolationArgs(), 'run', 'scripts/gen-skill-docs.ts', '--host', 'codex', '--out-dir', renderedCodexDir],
    { cwd: ROOT, encoding: 'utf8', timeout: 120_000 },
  );
  if (gen.status !== 0) {
    throw new Error(`gen-skill-docs --host codex failed: ${gen.stderr || gen.stdout}`);
  }
});

afterAll(() => {
  if (renderedCodexDir) fs.rmSync(renderedCodexDir, { recursive: true, force: true });
});

const readCodex = (rel: string) =>
  fs.readFileSync(path.join(renderedCodexDir, rel), 'utf8').replace(/\r\n/g, '\n');

describe('Principle 12: A Failed Evaluation Is an Engineering Lead', () => {
  test('ETHOS.md defines Principle 12 with verbatim canonical wording, scope discipline, and preserved Principle 5 attribution', () => {
    const ethos = read('ETHOS.md');
    const normalized = flat(ethos);

    expect(ethos).toContain('## 12. A Failed Evaluation Is an Engineering Lead');
    expect(normalized).toContain(CANONICAL_PRINCIPLE_12);
    expect(normalized).toContain(
      'the implementation, the evaluator or test itself, your assumption, or missing or truncated evidence',
    );
    expect(normalized).toContain(
      'not automatic abandonment and not uncontrolled scope expansion into unrelated work.',
    );
    expect(normalized).toContain(
      'A Failed Evaluation Is an Engineering Lead says: **separate whether this version can ship from whether the goal is worth pursuing',
    );
    expect(ethos).toContain('## 5. Attack the Premise');
    expect(normalized).toContain("Principles 5 through 8 (Attack the Premise");
  });

  test('agents-digest carries Principle 12 within the 2,048-byte budget', () => {
    const { content, bytes } = generateAgentsDigest({ root: ROOT });
    const committed = read(DIGEST_RELPATH);

    expect(committed).toBe(content);
    expect(bytes).toBeLessThanOrEqual(DIGEST_BYTE_BUDGET);
    expect(content).toContain('**Failed Eval = Lead**');
    expect(content).toContain('disciplined on scope');
    expect(content).toContain('never weaken checks or override user holds');
  });

  test('hot-path preamble stub and qa skeleton keep zero bloat and strict budgets', () => {
    const stub = generateHotPathPreambleStub(RESOLVER_CTX);
    expect(Buffer.byteLength(stub, 'utf8')).toBeLessThanOrEqual(HOT_PATH_PREAMBLE_MAX_BYTES);
    expect(stub).not.toContain('engineering lead');

    const qaClaude = read('qa/SKILL.md');
    expect(Buffer.byteLength(qaClaude, 'utf8')).toBeLessThanOrEqual(10_500);
    expect(qaClaude).not.toContain('fail → 1 retry, else revert.');
    expect(qaClaude).toContain('Rerun regression/probe/happy path; fail → diagnose; churn→revert.');
    expect(qaClaude).toContain('### 8f. Self-Regulation');

    const qaCodex = readCodex('.agents/skills/gstack-qa/SKILL.md');
    expect(qaCodex).not.toContain('fail → 1 retry, else revert.');
    expect(qaCodex).toContain('Rerun regression/probe/happy path; fail → diagnose; churn→revert.');

    for (const [label, text] of [
      ['qa fix-loop claude', read('qa/sections/fix-loop-and-report.md')],
      ['qa fix-loop codex', readCodex('.agents/skills/gstack-qa/sections/fix-loop-and-report.md')],
    ] as const) {
      const n = flat(text);
      expect(n, label).toContain('### Re-test & Failure-as-Lead Rule (8c)');
      expect(n, label).toContain('failing check/test count fails to shrink, or the same root cause recurs after testing its premise');
      expect(n, label).toContain('never override an explicit user hold');
    }
  });

  test('completion status and test failure triage replace automatic abandonment and casual skip wording', () => {
    for (const [label, text] of [
      ['preamble-full claude', read('references/preamble-full.md')],
      ['preamble-full codex', readCodex('.agents/skills/gstack/references/preamble-full.md')],
    ] as const) {
      expect(text, label).not.toContain('Escalate after 3 failed attempts');
      expect(text, label).toContain('treat it as an engineering lead');
      expect(text, label).toContain('failing count fails to shrink, or the same root cause recurs after testing the premise');
      expect(text, label).toContain('never override a user hold');
    }

    for (const [label, text] of [
      ['ship tests tmpl', read('ship/sections/tests.md.tmpl')],
      ['ship tests claude', read('ship/sections/tests.md')],
      ['ship tests codex', readCodex('.agents/skills/gstack-ship/sections/tests.md')],
    ] as const) {
      expect(text, label).not.toContain('rerun once; park if a second run still fails');
      expect(text, label).not.toContain('fixed, TODOed, assigned, skipped,');
      expect(text, label).toContain('TODOed, assigned, or explicitly waived in T3/T4, **STOP and park**');
      expect(text, label).toContain('failing scenario or violation count fails to shrink, or the same root cause recurs after testing its premise');
      expect(text, label).toContain('treat the failure as an engineering lead');
      expect(text, label).toContain('explicit user hold');
    }

    for (const [label, text] of [
      ['ship tests claude', read('ship/sections/tests.md')],
      ['ship tests codex', readCodex('.agents/skills/gstack-ship/sections/tests.md')],
    ] as const) {
      expect(text, label).toContain('### Step T2: Handle in-branch failures');
      expect(text, label).toContain('### Step T3: Handle pre-existing failures');
      expect(text, label).not.toContain('**STOP.** These are your failures.');
      expect(text, label).not.toContain('Skip — ship anyway');
      expect(text, label).not.toContain('Skip — I know about this, ship anyway');
      expect(text, label).not.toContain('finish` still requires green lanes or verified `--base-red');
      expect(text, label).toContain('Separate whether this version can ship from whether the goal is worth pursuing');
      expect(text, label).toContain('re-run focused checks and the full Step 5 lanes until green (staging and committing only the verified fix files when ready)');
      expect(text, label).toContain('**STOP and park** before Step 6');
      expect(text, label).toContain('failing test count fails to shrink, or the same root cause recurs after testing its premise');
      expect(text, label).toContain('Explicitly waive this verified pre-existing failure');
      expect(text, label).toContain('gstack-ship-release finish` requires green/FRESH lanes');
      expect(text, label).toContain('gstack-base-red classify --pause');
    }
  });

  test('ship measure, build-check, review full-workflow, codex, eval-plan, and policy docs remove conflicting failure-path prose', () => {
    for (const [label, text] of [
      ['ship measure tmpl', read('ship/sections/measure.md.tmpl')],
      ['ship measure claude', read('ship/sections/measure.md')],
      ['ship measure codex', readCodex('.agents/skills/gstack-ship/sections/measure.md')],
    ] as const) {
      const n = flat(text);
      expect(n, label).toContain('missing or truncated evidence');
      expect(n, label).toContain('false assumption');
      expect(n, label).toContain('Preserve the original failure record');
      expect(n, label).toContain('never override an explicit user hold');
    }

    for (const [label, text] of [
      ['build-check tmpl', read('build-check/SKILL.md.tmpl')],
      ['build-check claude', read('build-check/SKILL.md')],
      ['build-check codex', readCodex('.agents/skills/gstack-build-check/SKILL.md')],
    ] as const) {
      const n = flat(text);
      expect(n, label).not.toContain('`FAIL`: fix the code under test.');
      expect(n, label).not.toContain('Stop after 5 runs');
      expect(n, label).toContain('Never weaken, skip, delete or edit a test');
      expect(n, label).toContain('failing check/error count stops shrinking, or the same root cause recurs after testing its premise');
      expect(n, label).toContain('treat the failure as an engineering lead');
      expect(n, label).toContain('Never override an explicit user hold.');
    }

    for (const [label, text] of [
      ['review full-workflow tmpl', read('review/sections/full-workflow.md.tmpl')],
      ['review full-workflow claude', read('review/sections/full-workflow.md')],
      ['review full-workflow codex', readCodex('.agents/skills/gstack-review/sections/full-workflow.md')],
    ] as const) {
      const n = flat(text);
      expect(n, label).toContain('Treat recurring defects as an engineering lead');
      expect(n, label).toContain('separate whether this version can ship from whether the goal is worth pursuing');
      expect(n, label).toContain('explicit user hold');
    }

    for (const rel of [
      'codex/SKILL.md.tmpl',
      'codex/SKILL.md',
      'codex/sections/review-mode.md.tmpl',
      'codex/sections/review-mode.md',
      'codex/sections/consult-mode.md.tmpl',
      'codex/sections/consult-mode.md',
      'codex/sections/challenge-mode.md.tmpl',
      'codex/sections/challenge-mode.md',
    ]) {
      const text = read(rel);
      expect(text, rel).not.toContain('Try re-running.');
      expect(text, rel).not.toContain('Try again or use a smaller scope.');
      expect(text, rel).toContain('Check prompt size and ~/.codex/logs/ first');
    }

    for (const [label, text] of [
      ['eval-plan tmpl', read('eval-plan/SKILL.md.tmpl')],
      ['eval-plan claude', read('eval-plan/SKILL.md')],
      ['eval-plan codex', readCodex('.agents/skills/gstack-eval-plan/SKILL.md')],
    ] as const) {
      const n = flat(text);
      expect(n, label).not.toContain('Stop without asking approval if the pilot missed a bar');
      expect(n, label).toContain('Stop without asking full-run approval on `status=budget_exhausted`, `worst_case_overrun > 0`, or `verdict=exceeds`');
      expect(n, label).toContain('release unstarted attempts (keeping settled records and artifacts intact and never reusing `--out`)');
      expect(n, label).toContain('re-pilot into a fresh `--out <new-outdir>`');
      expect(n, label).not.toContain('(new preregistration if bars or arms change)');
      expect(n, label).toContain('tasks/fixtures, decoys, scoring/grader, or stop rules change — never lower a bar to manufacture a pass');
      expect(n, label).toContain('Before calling `pilot start` again');
      expect(n, label).toContain('cumulative `worst_case` (`spent + reserved + unknown`) across all prior pilots');
      expect(n, label).toContain('cumulative prior pilot worst_case + next pilot dry-run estimated reservation');
      expect(n, label).toContain('exceed the preregistered `<=10%` per-arm pilot share');
      expect(n, label).toContain('treat it as an engineering lead');
    }

    const reviewPolicy = flat(read('docs/review-policy.md'));
    expect(reviewPolicy).not.toContain('Two rounds is the hard cap:');
    expect(reviewPolicy).toContain('Two rounds is the cap** under `review_cap_mode=fixed2` opt-out');

    const shipPolicy = flat(read('docs/ship-policy.md'));
    expect(shipPolicy).not.toContain('Step 9.4 and Step 11 both stop at two cumulative rounds across every scope');
    expect(shipPolicy).toContain('Convergence-gated rounds by default; two rounds is the cap under `fixed2` opt-out');

    const skillsDoc = flat(read('docs/skills.md'));
    expect(skillsDoc).not.toContain('It stops after five runs or when the same failure comes back twice');
    expect(skillsDoc).toContain('failing check/error count stops shrinking, or the same root cause recurs after testing its premise');
    expect(skillsDoc).not.toContain('rather than a subagent, two review rounds,');
    expect(skillsDoc).toContain('check convergence state before stopping a converging loop');
    expect(skillsDoc).toContain('convergence-gated review loops');
  });
});
