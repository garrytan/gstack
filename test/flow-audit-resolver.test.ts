/**
 * Value: protects=tightened 3-element selective handoff-disagreement advisory guidance across interactive and unattended engineering review, AutoPlan, /test-audit, and QM edition; fails_when=any consumer skill drops the 3-element source trigger or read-only/local-display-cache exclusion, prototype keys bypass mode lookup, or unattended writePrompts drops the advisory guidance; why_new=contract and integration regression test suite for shared selective handoff advisory trigger; seam=none; no_claim=live LLM skip/trigger adherence and behavioral lift are not proven by unit tests
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { OUTSIDE_ROLE, writePrompts } from '../lib/autoplan-prompts';
import { FLOW_AUDIT_INLINE_GUIDANCE, FLOW_AUDIT_TRIGGER_RULE } from '../lib/flow-audit-trigger';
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

describe('FLOW_AUDIT shared resolver contract', () => {
  test('explicit modes resolve cleanly and unknown or prototype-key modes throw', () => {
    const modes: FlowAuditMode[] = ['plan-arch', 'plan-quality', 'plan', 'plan-checklist', 'test-audit'];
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

describe('Unattended engineering review integration', () => {

  test('unattended OUTSIDE_ROLE.eng and writePrompts carry the self-gating 3-element advisory guidance alongside ordinary inspection', () => {
    expect(OUTSIDE_ROLE.eng).toContain(FLOW_AUDIT_INLINE_GUIDANCE);
    expect(OUTSIDE_ROLE.eng).not.toMatch(INTERNAL_CODE_LEAK);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-audit-unattended-'));
    try {
      const snap = path.join(tmp, 'plan.md');
      fs.writeFileSync(snap, '# Implementation Plan\n\nUpdate review tooling.\n');
      const baseSnap = { nativePrompt: 'Native eng prompt\n', snapshotPath: snap, sha256: 'a'.repeat(64) };
      const outDir = path.join(tmp, 'eng');
      fs.mkdirSync(outDir, { recursive: true });
      const written = writePrompts({
        phase: 'eng',
        snapshot: baseSnap,
        outDir,
        priorConsensus: [],
      });
      const outsideText = fs.readFileSync(written.outside, 'utf8');
      expect(outsideText).toContain(FLOW_AUDIT_INLINE_GUIDANCE);
      expect(outsideText).toContain('Architecture and coupling');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
