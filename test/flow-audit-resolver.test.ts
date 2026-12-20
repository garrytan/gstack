/**
 * Value: protects=tightened 3-element selective handoff-disagreement advisory guidance across interactive and unattended engineering review, AutoPlan, /review, /test-audit, and QM edition; fails_when=any consumer skill drops the 3-element source trigger or read-only/local-display-cache exclusion, prototype keys bypass mode lookup, live gstack-review-precision select omits stateful guidance or leaks it onto non-stateful diffs, or unattended writePrompts drops the advisory guidance; why_new=contract and integration regression test suite for shared selective handoff advisory trigger; seam=none; no_claim=live LLM skip/trigger adherence and behavioral lift are not proven by unit tests
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { OUTSIDE_ROLE, writePrompts } from '../lib/autoplan-prompts';
import { FLOW_AUDIT_INLINE_GUIDANCE, FLOW_AUDIT_TRIGGER_RULE } from '../lib/flow-audit-trigger';
import { buildActiveReviewChecklist } from '../lib/review-precision';
import { generateFlowAudit, type FlowAuditMode } from '../scripts/resolvers/flow-audit';
import type { TemplateContext } from '../scripts/resolvers/types';

const ROOT = path.resolve(import.meta.dir, '..');
const readText = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const INTERNAL_CODE_LEAK = /\b(?:GST|GSTA|FOUN|ENGFLOW|GEVA|GBRA|FLOW|FACTS|COO)-?\d+\b/;

const DUMMY_CTX = {
  host: 'claude',
  skillName: 'plan-eng-review',
  paths: { binDir: '~/.claude/skills/gstack/bin' },
} as unknown as TemplateContext;

function runReviewPrecisionSelect(repoDir: string, diffBase: string) {
  return spawnSync(
    process.execPath,
    [...bunIsolationArgs(), path.join(ROOT, 'bin', 'gstack-review-precision'), 'select', '--repo', repoDir, '--diff-base', diffBase, '--markers'],
    { cwd: ROOT, encoding: 'utf8', timeout: 60_000 },
  );
}

function gitIn(cwd: string, args: string[]) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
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

  test('interactive and unattended engineering review skills render the tightened 3-element selective trigger', () => {
    const renderedConsumers = [
      'plan-eng-review/sections/review-sections.md',
      'plan-eng-review/sections/checklist.md',
      'autoplan/sections/eng-phase.md',
      'review/sections/full-workflow.md',
      'test-audit/SKILL.md',
      'qm/sandbox/skills/gstack-plan/SKILL.md',
    ];
    const triggerClause = FLOW_AUDIT_TRIGGER_RULE.charAt(0).toLowerCase() + FLOW_AUDIT_TRIGGER_RULE.slice(1);
    for (const rel of renderedConsumers) {
      const text = readText(rel);
      expect(text, `${rel}: missing 3-element source trigger rule`).toContain(triggerClause);
      expect(text, `${rel}: mid-sentence Before capitalization`).not.toContain(', Before drawing');
      expect(text, `${rel}: missing silent skip + ordinary inspection`).toMatch(/skip the diagram silently; ordinary inspection stays/i);
      expect(text, `${rel}: missing read-only/local-display-cache exclusion`).toMatch(/Read-only observations and local display caches alone do not qualify/i);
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
});

describe('Live interactive and unattended engineering review integration', () => {
  test('buildActiveReviewChecklist and live gstack-review-precision select emit advisory handoff guidance only on stateful diffs', () => {
    const stateful = buildActiveReviewChecklist({
      changedPaths: ['src/release-pipeline.ts'],
      highRiskTriggers: ['state-machine'],
      reviewMode: 'single-pass-inline',
    });
    const smItem = stateful.items.find((i) => i.id === 'state-machines');
    expect(smItem).toBeDefined();
    expect(smItem!.text).toContain(FLOW_AUDIT_INLINE_GUIDANCE);

    const statelessDocs = buildActiveReviewChecklist({
      changedPaths: ['docs/README.md'],
      highRiskTriggers: [],
      reviewMode: 'single-pass-inline',
    });
    expect(statelessDocs.items.find((i) => i.id === 'state-machines')).toBeUndefined();

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-audit-interactive-cli-'));
    try {
      gitIn(tmp, ['init', '-b', 'main']);
      fs.mkdirSync(path.join(tmp, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'lib', 'shadow.ts'), 'export function logLine(s: string) { return s; }\n');
      fs.writeFileSync(path.join(tmp, 'lib', 'render.ts'), 'export function setSize(w: number) { return w; }\n');
      gitIn(tmp, ['add', '.']);
      gitIn(tmp, ['commit', '-m', 'base']);
      const baseSha = gitIn(tmp, ['rev-parse', 'HEAD']);

      // Non-stateful shadow-log rotation edit omits state-machines and handoff guidance
      fs.writeFileSync(
        path.join(tmp, 'lib', 'shadow.ts'),
        'export function rotateShadowLog(lines: string[], max: number) { return lines.slice(-max); }\n',
      );
      const cliShadow = runReviewPrecisionSelect(tmp, baseSha);
      expect(cliShadow.status, cliShadow.stderr).toBe(0);
      expect(cliShadow.stdout).not.toContain('name all three from source');

      // Non-stateful viewport cache edit omits state-machines and handoff guidance
      gitIn(tmp, ['checkout', '--', '.']);
      fs.writeFileSync(
        path.join(tmp, 'lib', 'render.ts'),
        'let vp: string | null = null; export function setSize(w: number) { const next = w + "x720"; if (next === vp) return; vp = next; }\n',
      );
      const cliVp = runReviewPrecisionSelect(tmp, baseSha);
      expect(cliVp.status, cliVp.stderr).toBe(0);
      expect(cliVp.stdout).not.toContain('name all three from source');

      // Stateful retry/receipt workflow triggers state-machine and includes the self-gating 3-element advisory guidance
      gitIn(tmp, ['checkout', '--', '.']);
      fs.writeFileSync(
        path.join(tmp, 'lib', 'retry-receipt-workflow.ts'),
        'export type ReceiptStatus = "pending" | "retried" | "verified" | "cancelled";\nexport function transitionReceipt(order: { status: ReceiptStatus }) { if (order.status === "pending") { order.status = "retried"; } else if (order.status === "retried") { order.status = "verified"; } return order.status; }\n',
      );
      const cliStateful = runReviewPrecisionSelect(tmp, baseSha);
      expect(cliStateful.status, cliStateful.stderr).toBe(0);
      const statefulJson = JSON.parse(cliStateful.stdout.trim().split('\n').at(-1)!);
      expect(statefulJson.highRiskTriggers).toContain('state-machine');
      expect(cliStateful.stdout).toContain(FLOW_AUDIT_INLINE_GUIDANCE);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('unattended OUTSIDE_ROLE.eng and writePrompts carry the self-gating 3-element advisory guidance alongside ordinary inspection', () => {
    expect(OUTSIDE_ROLE.eng).toContain(FLOW_AUDIT_INLINE_GUIDANCE);
    expect(OUTSIDE_ROLE.eng).not.toMatch(INTERNAL_CODE_LEAK);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-audit-unattended-'));
    try {
      const snap = path.join(tmp, 'plan.md');
      fs.writeFileSync(snap, '# Implementation Plan\n\nUpdate review tooling.\n');
      const baseSnap = { nativePrompt: 'Native eng prompt\n', snapshotPath: snap, sha256: 'a'.repeat(64) };
      const outDir = path.join(tmp, 'large-lean');
      fs.mkdirSync(outDir, { recursive: true });
      const written = writePrompts({
        phase: 'eng',
        snapshot: baseSnap,
        outDir,
        priorConsensus: [],
        lean: {
          brief: '\nDRAFT CODE:\nThe diff below is cut at 100000 of 125000 bytes.\n~~~~diff\n+const x = 1;\n~~~~\n',
          receipt: '4. Lean run: DRAFT: ' + 'b'.repeat(64) + '\n',
        },
      });
      const outsideText = fs.readFileSync(written.outside, 'utf8');
      expect(outsideText).toContain(FLOW_AUDIT_INLINE_GUIDANCE);
      expect(outsideText).toContain('Architecture and coupling');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
