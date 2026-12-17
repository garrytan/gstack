import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ALL_HOST_CONFIGS } from '../hosts';
import {
  REVIEW_BODY_BYTE_BUDGET,
  REVIEW_EXCL_PREAMBLE_BYTE_BUDGET,
  REVIEW_SKILL_BYTE_BUDGET,
  REVIEW_SKILL_TOKEN_BUDGET,
} from '../lib/review-precision';
import { generateSharedPreambleFile } from '../scripts/resolvers/preamble-hoist';
import { generateCompletionStatus } from '../scripts/resolvers/preamble/generate-completion-status';
import {
  HOT_PATH_PREAMBLE_MAX_BYTES,
  generateHotPathPreambleStub,
} from '../scripts/resolvers/preamble/generate-hot-path-stub';
import { HOST_PATHS, type TemplateContext } from '../scripts/resolvers/types';

const ROOT = path.resolve(import.meta.dir, '..');

function extractSkillEndFence(markdown: string): string {
  for (const m of markdown.matchAll(/```bash\n([\s\S]*?)\n```/g)) {
    if (m[1].includes('gstack-skill-end')) return m[1];
  }
  return '';
}

function extractSkillEndFlags(fence: string): string[] {
  const joined = fence.replace(/\\\n\s*/g, ' ');
  const line = joined.split('\n').find(l => l.includes('gstack-skill-end')) ?? '';
  const idx = line.indexOf('gstack-skill-end');
  if (idx === -1) return [];
  const invocation = line.slice(idx);
  return [...invocation.matchAll(/--[a-z][a-z-]*/g)].map(m => m[0]).sort();
}

describe('hot-path preamble gstack-skill-end telemetry parity', () => {
  const fullCtx: TemplateContext = {
    skillName: 'review',
    tmplPath: 'review/SKILL.md.tmpl',
    host: 'claude',
    paths: HOST_PATHS.claude,
    preambleTier: 3,
  };
  const canonicalFence = extractSkillEndFence(generateCompletionStatus(fullCtx));
  const canonicalFlags = extractSkillEndFlags(canonicalFence);

  test('canonical generateCompletionStatus exposes all 11 telemetry flags and best-effort redirection', () => {
    expect(canonicalFlags).toEqual([
      '--checks',
      '--error-message',
      '--exit-reason',
      '--failed-step',
      '--invoked',
      '--model-family',
      '--outcome',
      '--session-id',
      '--skill',
      '--tel-start',
      '--used-browse',
    ]);
    expect(canonicalFence).toContain('2>/dev/null || true');
  });

  test('generateHotPathPreambleStub emits the exact same gstack-skill-end flags as generateCompletionStatus on every host', () => {
    for (const host of ALL_HOST_CONFIGS) {
      const ctx: TemplateContext = {
        skillName: 'review',
        tmplPath: 'review/SKILL.md.tmpl',
        host: host.name,
        paths: HOST_PATHS[host.name],
        preambleTier: 3,
        explicitModel: false,
      };
      const stub = generateHotPathPreambleStub(ctx);
      const fence = extractSkillEndFence(stub);
      expect(fence, host.name).not.toBe('');
      expect(extractSkillEndFlags(fence), host.name).toEqual(canonicalFlags);
      expect(fence, host.name).toContain('2>/dev/null || true');
      expect(fence, `${host.name} must not hardcode empty error flags`).toContain('--error-message "E" --failed-step "S"');
      const beforeFence = stub.slice(0, stub.indexOf('```bash')).trimEnd().split('\n').at(-1) ?? '';
      expect(beforeFence, `${host.name} must keep run-last cue before gstack-skill-end fence`).toMatch(/\blast\b/i);
      expect(beforeFence, `${host.name} must preserve PLAN MODE EXCEPTION marker for gstack-skill-end`).toContain(
        'PLAN MODE EXCEPTION',
      );
      expect(beforeFence, `${host.name} must document error/enum legend pointer`).toContain('E/S:err;RIFC:Full');
      expect(stub, `${host.name} must separate Ban: from Use: commands`).toContain(';Use:git config --get');
      expect(stub, `${host.name} must preserve Conductor prose+STOP rule`).toContain('CONDUCTOR_SESSION: true=prose+STOP');
      expect(stub, `${host.name} must preserve Full: preamble reference marker`).toMatch(/Full:[^\s\n]+references\/preamble-full\.md/);
      expect(Buffer.byteLength(stub, 'utf8'), host.name).toBeLessThanOrEqual(HOT_PATH_PREAMBLE_MAX_BYTES);
      expect(Buffer.byteLength(generateSharedPreambleFile(ctx), 'utf8'), host.name).toBeLessThanOrEqual(
        HOT_PATH_PREAMBLE_MAX_BYTES,
      );
    }
  });

  test('generateHotPathPreambleStub preserves literal AskUserQuestion contract tokens on every host', () => {
    const requiredAuqTokens = [
      'body:ELI10:',
      'Recommendation: X because <why>',
      '"Pros / cons:" (✅/❌)',
      'Net:',
      '"options differ in kind" if kind-based',
      'option label:(recommended)',
      'QUESTION_TUNING: true=`gstack-question-preference`,`<gstack-qid:id>`',
    ];
    const conductorProseStopRule = ['CONDUCTOR_SESSION', 'true=prose+STOP'].join(': ');
    for (const host of ALL_HOST_CONFIGS) {
      const ctx: TemplateContext = {
        skillName: 'plan-ceo-review',
        tmplPath: 'plan-ceo-review/SKILL.md.tmpl',
        host: host.name,
        paths: HOST_PATHS[host.name],
        preambleTier: 3,
        explicitModel: false,
      };
      const stub = generateHotPathPreambleStub(ctx);
      for (const token of requiredAuqTokens) {
        expect(stub, `${host.name} missing literal AUQ contract token ${token}`).toContain(token);
      }
      expect(stub, `${host.name} missing Conductor prose+STOP rule`).toContain(conductorProseStopRule);
    }
    const sharedPreamble = fs.readFileSync(path.join(ROOT, 'references', 'preamble.md'), 'utf8');
    for (const skill of ['plan-ceo-review', 'review']) {
      expect(fs.readFileSync(path.join(ROOT, skill, 'SKILL.md'), 'utf8')).toContain('references/preamble.md');
    }
    for (const token of requiredAuqTokens) {
      expect(sharedPreamble, `references/preamble.md missing literal AUQ token ${token}`).toContain(token);
    }
    expect(sharedPreamble, 'references/preamble.md missing Conductor prose+STOP rule').toContain(
      conductorProseStopRule,
    );
  });

  test('committed references/preamble.md and tier-1 browse/SKILL.md keep all telemetry flags within byte budgets', () => {
    const reviewPreamble = fs.readFileSync(path.join(ROOT, 'references', 'preamble.md'), 'utf8');
    expect(Buffer.byteLength(reviewPreamble, 'utf8')).toBeLessThanOrEqual(HOT_PATH_PREAMBLE_MAX_BYTES);
    const reviewFence = extractSkillEndFence(reviewPreamble);
    expect(extractSkillEndFlags(reviewFence)).toEqual(canonicalFlags);
    expect(reviewFence).toContain('2>/dev/null || true');

    const browseSkill = fs.readFileSync(path.join(ROOT, 'browse', 'SKILL.md'), 'utf8');
    const browseFence = extractSkillEndFence(browseSkill);
    expect(extractSkillEndFlags(browseFence)).toEqual(canonicalFlags);
    expect(browseFence).toContain('2>/dev/null || true');

    const reviewSkill = fs.readFileSync(path.join(ROOT, 'review', 'SKILL.md'), 'utf8');
    const preambleStart = reviewSkill.indexOf('## Shared preamble (load first)');
    const bodyStart = reviewSkill.indexOf('# Pre-Landing PR Review');
    expect(preambleStart).toBeGreaterThanOrEqual(0);
    expect(bodyStart).toBeGreaterThan(preambleStart);
    const totalBytes = Buffer.byteLength(reviewSkill, 'utf8');
    const preambleBytes = Buffer.byteLength(reviewSkill.slice(preambleStart, bodyStart), 'utf8');
    const exclPreambleBytes = totalBytes - preambleBytes;
    const coreBodyBytes = Buffer.byteLength(reviewSkill.slice(bodyStart), 'utf8');
    expect(exclPreambleBytes).toBeLessThanOrEqual(REVIEW_SKILL_BYTE_BUDGET);
    expect(exclPreambleBytes).toBeLessThanOrEqual(REVIEW_EXCL_PREAMBLE_BYTE_BUDGET);
    expect(coreBodyBytes).toBeLessThanOrEqual(REVIEW_BODY_BYTE_BUDGET);
    expect(Math.ceil(exclPreambleBytes / 4)).toBeLessThanOrEqual(REVIEW_SKILL_TOKEN_BUDGET);
  });
});
