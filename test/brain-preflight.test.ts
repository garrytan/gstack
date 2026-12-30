/**
 * Brain-aware planning resolver tests (T4 / T19).
 *
 * Verifies the two resolvers in scripts/resolvers/gbrain.ts:
 *   - generateBrainPreflight — fires for preflight skills, empty for others
 *   - generateBrainCacheRefresh — same gating
 *
 * Gate-tier, free, pure import + render.
 */

import { describe, test, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import {
  generateBrainPreflight,
  generateBrainCacheRefresh,
} from '../scripts/resolvers/gbrain';
import { SKILL_DIGEST_SUBSETS } from '../scripts/brain-cache-spec';
import { HOST_PATHS } from '../scripts/resolvers/types';
import type { TemplateContext } from '../scripts/resolvers/types';

function buildCtx(skillName: string): TemplateContext {
  return {
    skillName,
    tmplPath: `/tmp/${skillName}/SKILL.md.tmpl`,
    host: 'claude',
    paths: HOST_PATHS.claude,
  };
}

describe('generateBrainPreflight', () => {
  test('emits content for every registered preflight skill', () => {
    for (const skill of Object.keys(SKILL_DIGEST_SUBSETS)) {
      const out = generateBrainPreflight(buildCtx(skill));
      expect(out.length).toBeGreaterThan(0);
      expect(out).toContain('## Brain Context');
      expect(out).toContain('gstack-brain-cache get');
      // The summary can hold personal page titles, so it is printed and never written where other accounts can read it.
      expect(out).not.toContain('/tmp/');
    }
  });

  test('emits empty string for non-preflight skills (no behavior)', () => {
    const nonPlanning = ['ship', 'qa', 'investigate', 'retro', 'design-review'];
    for (const skill of nonPlanning) {
      expect(generateBrainPreflight(buildCtx(skill))).toBe('');
    }
  });

  test('includes per-skill subset entities (office-hours loads 5 digests)', () => {
    const out = generateBrainPreflight(buildCtx('office-hours'));
    // office-hours loads: product, goals, user-profile, recent-decisions, salience
    expect(out).toContain('product');
    expect(out).toContain('goals');
    expect(out).toContain('user-profile');
    expect(out).toContain('recent-decisions');
    expect(out).toContain('salience');
  });

  test('plan-design-review loads only its own subset (3 digests)', () => {
    const out = generateBrainPreflight(buildCtx('plan-design-review'));
    expect(out).toContain('product');
    expect(out).toContain('gstack-brain-cache get brand');
    expect(out).toContain('recent-decisions');
    expect(out).not.toContain('gstack-brain-cache get goals');
    expect(out).not.toContain('gstack-brain-cache get developer-persona');
  });

  test('user-profile is loaded WITHOUT --project flag (cross-project)', () => {
    const out = generateBrainPreflight(buildCtx('office-hours'));
    const userProfileLine = out.split('\n').find((l) => l.includes('user-profile')) || '';
    // user-profile is cross-project; the get call should NOT have --project
    // (the only --project mentions on that line are inside the comment, not in the get call)
    const getLine = out.split('\n').find((l) => l.includes('gstack-brain-cache get user-profile')) || '';
    expect(getLine).not.toContain('--project');
  });

  test('per-project entities are loaded WITH --project "$SLUG"', () => {
    const out = generateBrainPreflight(buildCtx('plan-design-review'));
    expect(out).toContain('--project "$SLUG"');
  });
});

describe('generateBrainCacheRefresh', () => {
  test('emits refresh hook for preflight skills', () => {
    const out = generateBrainCacheRefresh(buildCtx('plan-design-review'));
    expect(out).toContain('Background Refresh');
    expect(out).toContain('gstack-brain-cache refresh');
  });

  test('empty for non-preflight skills', () => {
    expect(generateBrainCacheRefresh(buildCtx('ship'))).toBe('');
  });

  test('uses background backgrounding (does not block user)', () => {
    const out = generateBrainCacheRefresh(buildCtx('plan-design-review'));
    // Background refresh fires the cache refresh in a detached process
    expect(out).toContain('&');
  });
});

describe('resolver registration in index.ts', () => {
  test('BRAIN_PREFLIGHT placeholder is registered', async () => {
    const { RESOLVERS } = await import('../scripts/resolvers/index');
    expect(RESOLVERS.BRAIN_PREFLIGHT).toBeDefined();
    expect(typeof RESOLVERS.BRAIN_PREFLIGHT).toBe('function');
  });

  test('BRAIN_CACHE_REFRESH placeholder is registered', async () => {
    const { RESOLVERS } = await import('../scripts/resolvers/index');
    expect(RESOLVERS.BRAIN_CACHE_REFRESH).toBeDefined();
  });
});

test('the removed calibration write-back is only named by its one notice', () => {
  // Value: protects=no skill tells the agent to write predictions to gbrain behind a switch nothing sets;
  //   fails_when=a template or script outside the notice names the switch again; seam=none
  const root = path.join(import.meta.dir, '..');
  const hits = execFileSync('git', ['grep', '-l', '-E', 'BRAIN_CALIBRATION_WRITEBACK|BRAIN_WRITE_BACK|takes_add', '--', '*.tmpl', 'SKILL.md', '*/SKILL.md', '*/sections/*.md', 'bin', 'lib', 'scripts', 'crew'],
    {cwd: root, encoding: 'utf8', timeout: 30_000}).split('\n').filter(Boolean);
  expect(hits).toEqual(['bin/gstack-skill-start']);
});
