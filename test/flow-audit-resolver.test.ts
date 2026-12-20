/**
 * Value: protects=single shared Flow Audit resolver rendering across interactive and unattended engineering review, simplification, test-audit, and QM edition, plus blind eval fixture integrity; fails_when=a consumer skill drops Level 0 no-op, the shared flow map, the three red flags, proof-gated path deletion, or QM sync, or any blind eval fixture breaks red-before/green-after; why_new=first contract test for shared Flow Audit resolver and rerunnable blind eval fixture harness; seam=none; no_claim=live LLM invocation quality is evaluated separately via scripts/eval-flow-audit.ts
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { OUTSIDE_ROLE } from '../lib/autoplan-prompts';
import { buildActiveReviewChecklist } from '../lib/review-precision';
import { FLOW_AUDIT_BLOCKS, FLOW_AUDIT_MODES, generateFlowAudit } from '../scripts/resolvers/flow-audit';
import type { TemplateContext } from '../scripts/resolvers/types';

const ROOT = path.resolve(import.meta.dir, '..');
const readText = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const INTERNAL_CODE_LEAK = /\b(?:GST|GSTA|FOUN|ENGFLOW|GEVA|GBRA|FLOW|FACTS|COO)-?\d+\b/;

const DUMMY_CTX = {
  host: 'claude',
  skillName: 'plan-eng-review',
  paths: { binDir: '~/.claude/skills/gstack/bin' },
} as unknown as TemplateContext;

describe('FLOW_AUDIT shared resolver contract', () => {
  test('every declared mode resolves cleanly and unknown modes throw', () => {
    for (const mode of FLOW_AUDIT_MODES) {
      const rendered = generateFlowAudit(DUMMY_CTX, [mode]);
      expect(rendered).toBe(FLOW_AUDIT_BLOCKS[mode]);
      expect(rendered).not.toMatch(INTERNAL_CODE_LEAK);
    }
    expect(generateFlowAudit(DUMMY_CTX)).toBe(FLOW_AUDIT_BLOCKS.plan);
    expect(() => generateFlowAudit(DUMMY_CTX, ['unknown-mode'])).toThrow(/Unknown FLOW_AUDIT mode/);
  });

  test('interactive and unattended engineering review skills render Level 0 no-op, shared flow map, 3 red flags, and proof-gated path deletion', () => {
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
      expect(text, `${rel}: missing stateless/trivial no-op gate`).toMatch(/stateless(?:\/| or )trivial/i);
      expect(text, `${rel}: missing normal code inspection pairing`).toMatch(/alongside normal (?:code|test-value) inspection/i);
      expect(text, `${rel}: missing conflicting owners red flag`).toMatch(/conflicting owners/i);
      expect(text, `${rel}: missing crash-boundary external effects red flag`).toMatch(/crash[- ]?(?:boundaries|ambiguous external effects)/i);
      expect(text, `${rel}: missing impossible\/stale states red flag`).toMatch(/impossible\/stale states/i);
      expect(text, `${rel}: missing proof-gated path deletion requirement`).toMatch(/before\/after/i);
      expect(text, `${rel}: missing executable check requirement`).toMatch(/executable check/i);
      expect(text, `${rel}: leaked internal code`).not.toMatch(INTERNAL_CODE_LEAK);
    }
  });

  test('QM edition stays synced with FLOW_AUDIT resolver blocks', () => {
    const qm = readText('qm/sandbox/skills/gstack-plan/SKILL.md');
    expect(qm).toContain(FLOW_AUDIT_BLOCKS['plan-arch']);
    expect(qm).toContain(FLOW_AUDIT_BLOCKS['plan-quality']);
    expect(qm).toContain(FLOW_AUDIT_BLOCKS.plan);
  });

  test('simplification specialist enforces proof-gated safe deletion without permitting unverified deletions', () => {
    const simp = readText('review/specialists/simplification.md');
    expect(simp).toContain('DIFF_LINES > 300');
    expect(simp).toMatch(/advisory.*true/i);
    expect(simp).toMatch(/full-repo writer check/i);
    expect(simp).toMatch(/safeguard/i);
    expect(simp).toMatch(/executable check/i);
    expect(simp).toMatch(/WITHOUT proof — NEVER deletion targets/);
    expect(simp).not.toMatch(INTERNAL_CODE_LEAK);
  });

  test('single-pass-inline ACTIVE_CHECKLIST delivers Flow Audit on stateful diffs and skips stateless/docs diffs (Level 0 no-op)', () => {
    const stateful = buildActiveReviewChecklist({
      changedPaths: ['src/release-pipeline.ts'],
      highRiskTriggers: ['state-machine'],
      reviewMode: 'single-pass-inline',
    });
    const smItem = stateful.items.find((i) => i.id === 'state-machines');
    expect(smItem).toBeDefined();
    expect(smItem!.text).toMatch(/alongside normal code inspection/i);
    expect(smItem!.text).toMatch(/conflicting owners/i);
    expect(smItem!.text).toMatch(/crash-ambiguous external effects/i);
    expect(smItem!.text).toMatch(/impossible\/stale states/i);
    expect(smItem!.text).toMatch(/before\/after/i);
    expect(smItem!.text).toMatch(/executable check/i);

    const statelessDocs = buildActiveReviewChecklist({
      changedPaths: ['docs/README.md'],
      highRiskTriggers: [],
      reviewMode: 'single-pass-inline',
    });
    expect(statelessDocs.items.find((i) => i.id === 'state-machines')).toBeUndefined();

    expect(OUTSIDE_ROLE.eng).toMatch(/alongside normal code inspection/i);
    expect(OUTSIDE_ROLE.eng).toMatch(/conflicting owners/i);
    expect(OUTSIDE_ROLE.eng).toMatch(/crash-ambiguous external effects/i);
    expect(OUTSIDE_ROLE.eng).toMatch(/impossible\/stale states/i);
  });

  test('blind held-out eval harness verifies red-before/green-after and safeguard mutant kill', () => {
    const run = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), 'run', 'scripts/eval-flow-audit.ts', 'verify'],
      { cwd: ROOT, encoding: 'utf8', timeout: 60_000 },
    );
    expect(run.status, run.stderr || run.stdout).toBe(0);
    for (const id of ['T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07', 'T08', 'T09', 'T10']) {
      expect(run.stdout).toContain(`PASS ${id} (`);
    }
    expect(run.stdout).toContain('PASS T03 safeguard-mutant (removed fenceToken check): KILLED');
  }, 60_000);
});
