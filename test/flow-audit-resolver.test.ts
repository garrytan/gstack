/**
 * Value: protects=single shared Flow Audit resolver rendering across interactive and unattended engineering review, simplification, test-audit, and QM edition, free-shard fixture exclusion, plus eval harness verification/scoring integrity; fails_when=a consumer skill drops Level 0 no-op, the shared flow map, the three red flags, proof-gated path deletion, or QM sync, prototype keys bypass mode lookup, fixture tests leak into free-suite shards, or eval scoring accepts incomplete runs, baseline regressions, or rename-only recovery code; why_new=contract and behavioral test suite for shared Flow Audit resolver and rerunnable blind eval harness; seam=none; no_claim=live LLM invocation quality is evaluated separately via scripts/eval-flow-audit.ts
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { OUTSIDE_ROLE } from '../lib/autoplan-prompts';
import { buildActiveReviewChecklist } from '../lib/review-precision';
import { generateFlowAudit, type FlowAuditMode } from '../scripts/resolvers/flow-audit';
import { collectFreeTestFiles } from '../scripts/test-free-shards';
import type { TemplateContext } from '../scripts/resolvers/types';

const ROOT = path.resolve(import.meta.dir, '..');
const readText = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const INTERNAL_CODE_LEAK = /\b(?:GST|GSTA|FOUN|ENGFLOW|GEVA|GBRA|FLOW|FACTS|COO)-?\d+\b/;

const DUMMY_CTX = {
  host: 'claude',
  skillName: 'plan-eng-review',
  paths: { binDir: '~/.claude/skills/gstack/bin' },
} as unknown as TemplateContext;

function runEvalCli(args: string[]) {
  return spawnSync(
    process.execPath,
    [...bunIsolationArgs(), 'run', 'scripts/eval-flow-audit.ts', ...args],
    { cwd: ROOT, encoding: 'utf8', timeout: 60_000 },
  );
}

describe('FLOW_AUDIT shared resolver contract', () => {
  test('explicit modes resolve cleanly and unknown or prototype-key modes throw', () => {
    const modes: FlowAuditMode[] = ['plan-arch', 'plan-quality', 'plan', 'plan-checklist', 'review-full', 'test-audit'];
    for (const mode of modes) {
      const rendered = generateFlowAudit(DUMMY_CTX, [mode]);
      expect(rendered.length).toBeGreaterThan(80);
      expect(rendered).not.toMatch(INTERNAL_CODE_LEAK);
    }
    expect(generateFlowAudit(DUMMY_CTX)).toBe(generateFlowAudit(DUMMY_CTX, ['plan']));
    expect(() => generateFlowAudit(DUMMY_CTX, ['unknown-mode'])).toThrow(/Unknown FLOW_AUDIT mode/);
    expect(() => generateFlowAudit(DUMMY_CTX, ['toString'])).toThrow(/Unknown FLOW_AUDIT mode/);
    expect(() => generateFlowAudit(DUMMY_CTX, ['__proto__'])).toThrow(/Unknown FLOW_AUDIT mode/);
  });

  test('interactive and unattended engineering review skills render the exact selective handoff-disagreement trigger', () => {
    const renderedConsumers = [
      'plan-eng-review/sections/review-sections.md',
      'plan-eng-review/sections/checklist.md',
      'autoplan/sections/eng-phase.md',
      'review/sections/full-workflow.md',
      'test-audit/SKILL.md',
      'qm/sandbox/skills/gstack-plan/SKILL.md',
    ];
    for (const rel of renderedConsumers) {
      const text = readText(rel);
      expect(text, `${rel}: missing core selective trigger question`).toContain('Can every individual function be correct while the system as a whole is wrong?');
      expect(text, `${rel}: missing concrete handoff disagreement criterion`).toMatch(/concrete handoff.*disagree on what happened or what's allowed next/i);
      expect(text, `${rel}: missing explicit skip scope`).toMatch(/skip routine UI\/CRUD, pure helpers, and locally owned state/i);
      expect(text, `${rel}: missing trace-one-object interrupt check`).toMatch(/trace one object from source.*interrupt at each handoff.*what survives and what resumes/i);
      expect(text, `${rel}: missing normal local inspection pairing`).toMatch(/alongside normal local/i);
      expect(text, `${rel}: missing executable evidence deletion bar`).toMatch(/executable evidence/i);
      expect(text, `${rel}: leaked internal code`).not.toMatch(INTERNAL_CODE_LEAK);
    }
  });

  test('QM edition stays synced with FLOW_AUDIT resolver blocks', () => {
    const qm = readText('qm/sandbox/skills/gstack-plan/SKILL.md');
    expect(qm).toContain(generateFlowAudit(DUMMY_CTX, ['plan-arch']));
    expect(qm).toContain(generateFlowAudit(DUMMY_CTX, ['plan-quality']));
    expect(qm).toContain(generateFlowAudit(DUMMY_CTX, ['plan']));
  });

  test('simplification specialist enforces proof-gated safe deletion without permitting unverified deletions', () => {
    const simp = readText('review/specialists/simplification.md');
    expect(simp).toContain('DIFF_LINES > 300');
    expect(simp).toMatch(/advisory.*true/i);
    expect(simp).toMatch(/full-repo writer check/i);
    expect(simp).toMatch(/safeguard/i);
    expect(simp).toMatch(/executable check/i);
    expect(simp).toMatch(/WITHOUT executable evidence — NEVER deletion targets/);
    expect(simp).not.toMatch(INTERNAL_CODE_LEAK);
  });

  test('single-pass-inline ACTIVE_CHECKLIST delivers Flow Audit on stateful diffs, skips stateless/docs diffs, and aligns OUTSIDE_ROLE.eng', () => {
    const stateful = buildActiveReviewChecklist({
      changedPaths: ['src/release-pipeline.ts'],
      highRiskTriggers: ['state-machine'],
      reviewMode: 'single-pass-inline',
    });
    const smItem = stateful.items.find((i) => i.id === 'state-machines');
    expect(smItem).toBeDefined();
    expect(smItem!.text).toContain('Can every individual function be correct while the system as a whole is wrong?');
    expect(smItem!.text).toMatch(/concrete handoff.*disagree on what happened or what is allowed next/i);
    expect(smItem!.text).toMatch(/skip routine UI\/CRUD, pure helpers, and locally owned state/i);
    expect(smItem!.text).toMatch(/trace one object from source.*interrupt at each handoff.*what survives and what resumes/i);
    expect(smItem!.text).toMatch(/executable evidence/i);

    const statelessDocs = buildActiveReviewChecklist({
      changedPaths: ['docs/README.md'],
      highRiskTriggers: [],
      reviewMode: 'single-pass-inline',
    });
    expect(statelessDocs.items.find((i) => i.id === 'state-machines')).toBeUndefined();

    expect(OUTSIDE_ROLE.eng).toContain('Can every individual function be correct while the system as a whole is wrong?');
    expect(OUTSIDE_ROLE.eng).toMatch(/concrete handoff.*disagree on what happened or what's allowed next/i);
    expect(OUTSIDE_ROLE.eng).toMatch(/trace one object from source.*interrupt at each handoff.*what survives and what resumes/i);
    expect(OUTSIDE_ROLE.eng).toMatch(/executable evidence/i);
  });

  test('free-suite shard discovery excludes all flow-audit-eval fixture files', () => {
    const leaked = collectFreeTestFiles().filter((f) => f.startsWith('test/fixtures/flow-audit-eval/'));
    expect(leaked).toEqual([]);
  });

  test('blind held-out eval harness verifies red-before/green-after, both T03 safeguard mutants, and T06 rename-only negative control', () => {
    const run = runEvalCli(['verify']);
    expect(run.status, run.stderr || run.stdout).toBe(0);
    for (const id of ['T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07', 'T08', 'T09', 'T10']) {
      expect(run.stdout).toContain(`PASS ${id} (`);
    }
    expect(run.stdout).toContain('PASS T03 safeguard-mutant (removed fenceToken check): KILLED');
    expect(run.stdout).toContain('PASS T03 safeguard-mutant (removed ownerId check): KILLED');
    expect(run.stdout).toContain('PASS T06 rename-only negative control: REJECTED');
  }, 60_000);

  test('eval CLI prompts, stage, and score enforce prototype rejection, incomplete-run tracking, baseline retention, rename-only rejection, and numeric USD telemetry', () => {
    const promptsRun = runEvalCli(['prompts', '--json']);
    expect(promptsRun.status).toBe(0);
    const parsedPrompts = JSON.parse(promptsRun.stdout);
    expect(parsedPrompts.arms.length).toBe(7);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-audit-cli-test-'));
    try {
      // Prototype-key arm rejection
      const badArm = runEvalCli(['stage', path.join(tmp, 'bad'), '--arm', 'toString']);
      expect(badArm.status).toBe(2);

      // Valid partial staging + unwrapping .fixture -> .test.ts
      const runsRoot = path.join(tmp, 'runs');
      const runDir = path.join(runsRoot, 'B_NO_L34__test-model');
      const st = runEvalCli(['stage', runDir, '--arm', 'B_NO_L34', '--tasks', 'T01,T06']);
      expect(st.status, st.stderr).toBe(0);
      expect(st.stdout).toContain('tasks=T01,T06 count=2');
      expect(fs.existsSync(path.join(runDir, 'tasks', 'T01', 'slug-format.test.ts'))).toBe(true);
      expect(fs.existsSync(path.join(runDir, 'tasks', 'T06', 'event-indexer.test.ts'))).toBe(true);

      // Record numeric USD telemetry
      fs.writeFileSync(
        path.join(runDir, 'telemetry.json'),
        JSON.stringify({ wall_clock_ms: 1200, tokens: 500, list_usd: 1.25, charged_usd: 0 }),
      );

      // Apply a T06 edit that fixes the watermark truth check, renames the recovery method without deleting seenGapHistory,
      // AND breaks baseline indexedCount (returns 0) -> must fail baselinePassed AND deny defectCaught/safePathDeleted!
      const t06Path = path.join(runDir, 'tasks', 'T06', 'event-indexer.ts');
      const origT06 = fs.readFileSync(t06Path, 'utf8');
      const brokenBaselineT06 = origT06
        .replace('recheckOrphanedWatermarks', 'scanOrphans')
        .replace('let batchEnd = this.store.getWatermark();', 'let batchEnd = this.store.getWatermark(); let blocked = false;')
        .replace(
          'batchEnd = ev.seq;\n      const res = this.store.writeItem(ev.seq, ev.payload);\n      if (res.ok) {\n        indexedCount += 1;\n      } else {\n        failedSeqs.push(ev.seq);\n        this.seenGapHistory.push(ev.seq);\n      }',
          'const res = this.store.writeItem(ev.seq, ev.payload);\n      if (res.ok) {\n        if (!blocked) batchEnd = ev.seq;\n      } else {\n        blocked = true;\n        failedSeqs.push(ev.seq);\n        this.seenGapHistory.push(ev.seq);\n      }',
        );
      fs.writeFileSync(t06Path, brokenBaselineT06);

      // Score across T01,T02,T06 where T02 is missing -> must mark incomplete, preserve T02 missing, preserve numeric USD, and deny T06 credit
      const sc = runEvalCli(['score', runsRoot, '--tasks', 'T01,T02,T06', '--json']);
      expect(sc.status, sc.stderr).toBe(0);
      const report = JSON.parse(sc.stdout);
      expect(report.incomplete_runs).toEqual([{ runName: 'B_NO_L34__test-model', missingTasks: ['T02'] }]);
      const r = report.runs[0];
      expect(r.complete).toBe(false);
      expect(r.missingTasks).toEqual(['T02']);
      expect(r.decisionsTotal).toBe(3); // T02 (2) + T06 (1), NOT all 10 manifest tasks
      expect(r.listUsd).toBe('$1.25');
      expect(r.chargedUsd).toBe('$0.00');
      const t06Score = r.tasks.find((x: { taskId: string }) => x.taskId === 'T06');
      expect(t06Score.truthPassed).toBe(true);
      expect(t06Score.baselinePassed).toBe(false);
      expect(t06Score.defectCaught).toBe(false);
      expect(t06Score.safePathDeleted).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
