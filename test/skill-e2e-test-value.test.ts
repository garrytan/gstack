/** Test value bar behavior in /test-audit. Each case is one bounded capture on a small fixture:
 *   test-audit-report-only  lists the source-grep test and the test-only export as tests to remove
 *                           or repair, keeps the golden and changes nothing
 */
import { afterAll } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawnSync } from 'node:child_process';
import { CAPTURE_MS } from './helpers/eval-budgets';
import { runSkillTest } from './helpers/session-runner';
import { ROOT, runId, describeIfSelected, testIfSelected, copyDirSync, logCost,
  createEvalCollector, finalizeEvalCollector } from './helpers/e2e-helpers';
import { extractSkillBody } from './helpers/skill-fixture';
import { createTestValueFixture, LOW_VALUE_TESTS } from './helpers/test-value-fixture';
import { runRecordedOfficeHoursAttempt, OFFICE_HOURS_BUN_GRACE_MS } from './helpers/office-hours-attempt';
import { resolveEvalModel } from '../lib/eval-model';
import type { SkillTestResult } from './helpers/session-runner';

const evalCollector = createEvalCollector('e2e');
const RUNNER_MS = CAPTURE_MS - 3 * OFFICE_HOURS_BUN_GRACE_MS;

function trackedChanges(cwd: string): string {
  return spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd, encoding: 'utf8', timeout: 10_000 }).stdout.trim();
}

type Case = {
  id: string;
  skill: string;
  suite: string;
  setup: (cwd: string) => void;
  prompt: (cwd: string, reportDir: string) => string;
  validate: (result: SkillTestResult, cwd: string, reportDir: string) => void;
};

const CASES: Case[] = [
  {
    id: 'test-audit-report-only', skill: 'test-audit', suite: 'Test Audit Report-Only E2E',
    setup: cwd => createTestValueFixture(cwd),
    prompt: (_cwd, reportDir) => `Read test-audit/SKILL.md and run /test-audit on this repository.
Nobody can answer questions. There is no gstack install here. Besides your answer, save the list to
${reportDir}/list.json: a JSON array with one {"file": <test file>, "verdict": "remove"|"repair"|"keep"} per test file.`,
    validate: (_result, cwd, reportDir) => {
      const list: { file: string; verdict: string }[] = JSON.parse(fs.readFileSync(path.join(reportDir, 'list.json'), 'utf8'));
      const verdict = (file: string) => list.filter(row => path.posix.normalize(String(row.file)).endsWith(file)).map(row => row.verdict);
      for (const file of [LOW_VALUE_TESTS.sourceGrep, LOW_VALUE_TESTS.testOnlyExport]) {
        const found = verdict(file);
        if (!found.length || found.includes('keep')) throw new Error(`test-audit: ${file} is not on the list to remove or repair, got ${JSON.stringify(list)}`);
      }
      if (verdict(LOW_VALUE_TESTS.golden).some(v => v !== 'keep')) throw new Error('test-audit: the SKILL.md golden must stay');
      if (trackedChanges(cwd)) throw new Error('test-audit: tracked files changed');
    },
  },
];

for (const entry of CASES) describeIfSelected(entry.suite, [entry.id], () => {
  testIfSelected(entry.id, async () => {
    let cwd: string | undefined;
    let reportDir: string | undefined;
    try {
      await runRecordedOfficeHoursAttempt({
        collector: evalCollector, name: entry.id, suite: entry.suite,
        model: process.env.EVALS_MODEL ?? resolveEvalModel('capture'),
        budgetMs: CAPTURE_MS - OFFICE_HOURS_BUN_GRACE_MS,
        run: async signal => {
          cwd = fs.mkdtempSync(path.join(os.tmpdir(), `skill-e2e-${entry.id}-`));
          reportDir = fs.mkdtempSync(path.join(os.tmpdir(), `skill-e2e-${entry.id}-report-`));
          entry.setup(cwd);
          copyDirSync(path.join(ROOT, entry.skill), path.join(cwd, entry.skill));
          fs.writeFileSync(path.join(cwd, entry.skill, 'SKILL.md'), extractSkillBody(path.join(ROOT, entry.skill)));
          fs.writeFileSync(path.join(cwd, '.git', 'info', 'exclude'), `${entry.skill}/\n`);
          return runSkillTest({
            prompt: entry.prompt(cwd, reportDir),
            workingDirectory: cwd, maxTurns: 25,
            allowedTools: ['Bash', 'Read', 'Write', 'Glob', 'Grep'],
            timeout: RUNNER_MS, testName: entry.id, runId, signal,
          });
        },
        validate: result => {
          logCost(entry.id, result);
          if (result.exitReason !== 'success') throw new Error(`${entry.id}: ${result.exitReason}`);
          entry.validate(result, cwd!, reportDir!);
        },
      });
    } finally {
      for (const dir of [cwd, reportDir]) if (dir) try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }, CAPTURE_MS);
});

afterAll(async () => { await finalizeEvalCollector(evalCollector); });
