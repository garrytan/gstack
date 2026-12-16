/**
 * Structural regression guard for ETHOS.md Principle 11 ("Move fast where you
 * can recover"), the single shared reversibility resolver, its wiring into
 * /plan-eng-review, /review, and /gstack-ship skeletons and decision sections
 * (Claude + Codex), and shared AskUserQuestion / owner-card guidance.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { RESOLVERS } from '../scripts/resolvers/index';
import { generateAskUserFormat } from '../scripts/resolvers/preamble/generate-ask-user-format';
import {
  RECOVERABLE_SPEED_CARD_GUIDANCE,
  RECOVERABLE_SPEED_CARD_SELF_CHECK,
  RECOVERABLE_SPEED_COMPACT,
  RECOVERABLE_SPEED_PRINCIPLE,
  generateRecoverableSpeed,
} from '../scripts/resolvers/reversibility';
import { HOST_PATHS, type TemplateContext } from '../scripts/resolvers/types';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const flat = (s: string) => s.replace(/\s+/g, ' ');

describe('Principle 11: Move fast where you can recover', () => {
  let renderedCodexDir = '';

  beforeAll(() => {
    renderedCodexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-p11-codex-'));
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

  test('ETHOS.md defines Principle 11 with all core substance and updates How They Work Together', () => {
    const ethos = read('ETHOS.md');
    const ethosFlat = flat(ethos);

    expect(ethos).toContain('## 11. Move Fast Where You Can Recover');
    expect(ethosFlat).toContain('Can you undo the harm to the user, not just revert the code?');
    expect(ethosFlat).toContain('bounded, detectable, genuinely reversible behavior bugs');
    expect(ethosFlat).toContain('Catastrophic data loss, privacy exposure, and security harm');
    expect(ethosFlat).toContain('cannot unpublish a leaked document');
    expect(ethosFlat).toContain('recover erased history');
    expect(ethosFlat).toContain('Unknown reversibility is not evidence.');
    expect(ethosFlat).toContain('Unproven is not reversible.');
    expect(ethosFlat).toContain('plain English');
    expect(ethosFlat).toContain('no internal jargon or acronyms');
    expect(ethosFlat).toContain('adds no new gate');
    expect(ethosFlat).toContain('Move Fast Where You Can Recover says:');
  });

  test('single shared resolver is registered and drives compact, role-specific, and owner-card guidance', () => {
    expect(RESOLVERS.RECOVERABLE_SPEED).toBe(generateRecoverableSpeed);

    const ctx: TemplateContext = {
      skillName: 'review',
      tmplPath: 'review/SKILL.md.tmpl',
      host: 'claude',
      paths: HOST_PATHS.claude,
      preambleTier: 2,
    };
    expect(generateRecoverableSpeed(ctx, ['compact'])).toBe(RECOVERABLE_SPEED_COMPACT);
    expect(RECOVERABLE_SPEED_COMPACT).toContain(RECOVERABLE_SPEED_PRINCIPLE);

    for (const role of ['plan', 'review', 'ship'] as const) {
      const rendered = generateRecoverableSpeed(ctx, [role]);
      expect(rendered, role).toContain(RECOVERABLE_SPEED_PRINCIPLE);
      expect(rendered, role).toContain('can you undo the harm to the user, not just revert the code?');
      expect(rendered, role).toContain('unproven != reversible');
      expect(rendered, role).toContain('no internal jargon or acronyms');
      expect(rendered, role).toContain('no new gate and no skipping required approvals');
    }

    for (const skillName of ['plan-eng-review', 'review', 'ship', 'gstack-full-preamble-reference']) {
      const auq = generateAskUserFormat({ ...ctx, skillName });
      expect(auq, skillName).toContain(RECOVERABLE_SPEED_CARD_GUIDANCE);
      expect(auq, skillName).toContain(RECOVERABLE_SPEED_CARD_SELF_CHECK);
    }

    const fullRef = read('references/preamble-full.md');
    expect(fullRef).toContain(RECOVERABLE_SPEED_CARD_GUIDANCE);
    expect(fullRef).toContain(RECOVERABLE_SPEED_CARD_SELF_CHECK);
  });

  test('/plan-eng-review, /review, and /gstack-ship carry the named principle in SKILL.md and full guidance in decision sections on Claude and Codex', () => {
    const skeletons = [
      { label: 'plan-eng-review (claude)', text: read('plan-eng-review/SKILL.md') },
      { label: 'plan-eng-review (codex)', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-plan-eng-review/SKILL.md'), 'utf8') },
      { label: 'review (claude)', text: read('review/SKILL.md') },
      { label: 'review (codex)', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-review/SKILL.md'), 'utf8') },
      { label: 'ship (claude)', text: read('ship/SKILL.md') },
      { label: 'ship (codex)', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-ship/SKILL.md'), 'utf8') },
    ];
    for (const { label, text } of skeletons) {
      expect(text, `${label}: missing named principle in SKILL.md`).toContain(RECOVERABLE_SPEED_COMPACT);
    }

    const sections = [
      { label: 'plan-eng-review section (claude)', text: read('plan-eng-review/sections/review-sections.md'), roleLine: 'In engineering review:' },
      { label: 'plan-eng-review section (codex)', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-plan-eng-review/sections/review-sections.md'), 'utf8'), roleLine: 'In engineering review:' },
      { label: 'review section (claude)', text: read('review/sections/full-workflow.md'), roleLine: 'In pre-landing review:' },
      { label: 'review section (codex)', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-review/sections/full-workflow.md'), 'utf8'), roleLine: 'In pre-landing review:' },
      { label: 'ship section (claude)', text: read('ship/sections/preflight.md'), roleLine: 'In shipping:' },
      { label: 'ship section (codex)', text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-ship/sections/preflight.md'), 'utf8'), roleLine: 'In shipping:' },
    ];
    for (const { label, text, roleLine } of sections) {
      expect(text, `${label}: missing principle`).toContain(RECOVERABLE_SPEED_PRINCIPLE);
      expect(text, `${label}: missing core question`).toContain('can you undo the harm to the user, not just revert the code?');
      expect(text, `${label}: missing epistemic rule`).toContain('unproven != reversible');
      expect(text, `${label}: missing irreversible harm example`).toContain('cannot unpublish a document or recover erased history');
      expect(text, `${label}: missing controls-intact clause`).toContain('no new gate and no skipping required approvals');
      expect(text, `${label}: missing role guidance`).toContain(roleLine);
    }
  });

  test('public prose stays free of internal tracker IDs and private organization references', () => {
    const publicFiles = [
      'ETHOS.md',
      'scripts/resolvers/reversibility.ts',
      'plan-eng-review/SKILL.md.tmpl',
      'plan-eng-review/sections/review-sections.md.tmpl',
      'review/SKILL.md.tmpl',
      'review/sections/full-workflow.md.tmpl',
      'ship/SKILL.md.tmpl',
      'ship/sections/preflight.md.tmpl',
    ];
    const forbidden = /\b(?:ETHOS|BACKTEST|GSTA|GEVA|GST)-\d+\b/;
    for (const rel of publicFiles) {
      expect(read(rel), rel).not.toMatch(forbidden);
    }
  });
});
