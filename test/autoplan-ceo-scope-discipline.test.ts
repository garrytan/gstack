/**
 * Regression guard for role-separated scope discipline across /autoplan and /plan-ceo-review:
 *   1. Expansive CEO exploration remains intact (premise challenge, multi-year thinking,
 *      bigger outcomes, priority setting, integration stewardship, capability preservation).
 *   2. Cheapness/file-count auto-expansion triggers (<1d, <5 files, 3-5 files),
 *      the mandatory >=5 extras quota, and automatic/unsolicited TODOS.md writes are gone.
 *   3. Execution and auto-acceptance stay bounded to the named user outcome, required
 *      invariants, and necessary deep root fixes/safeguards — preferring the smallest
 *      sufficient change (test existing behavior first; reuse working paths or repair a
 *      broken existing path rather than duplicating it) and surfacing optional extras
 *      without building, blocking, or writing unsolicited TODOs.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const flat = (s: string) => s.replace(/\s+/g, ' ');

const GUIDING_LINE =
  'Be expansive when deciding what to build. Be precise when executing the decision. ' +
  'Fix everything necessary to deliver the agreed outcome, including defects introduced along the way. ' +
  'Leave unrelated improvements alone.';

let renderedCodexDir = '';

beforeAll(() => {
  renderedCodexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-scope-discipline-codex-'));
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

function variants(tmplRel: string, claudeRel: string, codexRel: string) {
  return [
    { label: 'template', text: flat(read(tmplRel)) },
    { label: 'claude', text: flat(read(claudeRel)) },
    {
      label: 'codex',
      text: flat(fs.readFileSync(path.join(renderedCodexDir, codexRel), 'utf8').replace(/\r\n/g, '\n')),
    },
  ];
}

// Value: protects=role-separated scope discipline across /autoplan and /plan-ceo-review on
//   template, Claude, and Codex outputs; fails_when=<1d/<5 files auto-expansion, forced 5-extras
//   quota, or unsolicited TODOS.md auto-writes return, or expansive CEO exploration is dropped;
//   seam=real template + gen-skill-docs outputs
describe('role-separated scope discipline in /autoplan and /plan-ceo-review', () => {
  test('autoplan/SKILL.md removes <1d and <5 files auto-expansion triggers and embeds guiding principle', () => {
    for (const { label, text } of variants(
      'autoplan/SKILL.md.tmpl',
      'autoplan/SKILL.md',
      '.agents/skills/gstack-autoplan/SKILL.md',
    )) {
      expect(text, `${label}: missing guiding principle`).toContain(GUIDING_LINE);
      expect(text, `${label}: legacy <1d trigger still present`).not.toContain('<1d');
      expect(text, `${label}: legacy <5 files trigger still present`).not.toContain('<5 files');
      expect(text, `${label}: legacy Boil lakes trigger still present`).not.toContain('Boil lakes');
      expect(text, `${label}: legacy 3-5 files scope trigger still present`).not.toMatch(/borderline scope \(3[-–]5 files\)/i);
      expect(text, `${label}: P2 must scope fixes to agreed outcome without unsolicited extras`).toMatch(
        /2\. \*\*Scoped fixes\*\* \(deliver agreed outcome \+ root fixes; no unsolicited extras\/TODOs\)/,
      );
      expect(text, `${label}: Taste must surface optional extras without auto-adding or writing TODOs`).toMatch(
        /optional extras \(surface without auto-adding or writing TODOs\)/i,
      );
    }
  });

  test('autoplan/sections/ceo-phase.md preserves expansive CEO exploration while banning <1d auto-approval and unsolicited TODOS.md writes', () => {
    for (const { label, text } of variants(
      'autoplan/sections/ceo-phase.md.tmpl',
      'autoplan/sections/ceo-phase.md',
      '.agents/skills/gstack-autoplan/sections/ceo-phase.md',
    )) {
      // (a) Expansive CEO exploration & capability preservation intact
      expect(text, `${label}: missing SELECTIVE EXPANSION mode`).toContain('Mode selection: SELECTIVE EXPANSION');
      expect(text, `${label}: missing guiding principle`).toContain(GUIDING_LINE);
      expect(text, `${label}: missing expansive CEO exploration clauses`).toMatch(
        /challenge premises, think years ahead, identify bigger outcomes, set priorities, assign bounded work, supervise, and protect the product through integration/i,
      );
      expect(text, `${label}: missing capability preservation guard`).toMatch(
        /Never drop or shrink requested user capabilities in the name of simplicity/i,
      );

      // (b) Auto-expansion on <1d / 3-5 files and automatic TODOS.md deferral are gone
      expect(text, `${label}: legacy <1d auto-approval still present`).not.toContain('<1d');
      expect(text, `${label}: legacy auto-defer to TODOS.md still present`).not.toMatch(/Outside\s*→\s*defer to TODOS\.md/i);
      expect(text, `${label}: legacy 3-5 files trigger still present`).not.toMatch(/Borderline \(3[-–]5 files\)/i);

      // (c) Bounded auto-acceptance, smallest sufficient change, reuse/repair, no unsolicited TODOs
      expect(text, `${label}: missing bounded auto-acceptance rule`).toMatch(
        /auto-acceptance strictly bounded to the named user outcome, required invariants, and necessary deep root fixes\/safeguards/i,
      );
      expect(text, `${label}: missing smallest sufficient change & reuse/repair rule`).toMatch(
        /smallest sufficient change.*test existing behavior first, reuse working paths, or repair a broken existing path rather than duplicating it/i,
      );
      expect(text, `${label}: missing ban on cheapness/proximity auto-approval and unsolicited TODOs`).toMatch(
        /never auto-approve adjacent features or write unsolicited `?TODOS\.md`?\/backlog entries/i,
      );
    }
  });

  test('autoplan eng-phase and gate-and-completion forbid auto-writing unsolicited TODOS.md entries and enforce execution precision', () => {
    for (const { label, text } of variants(
      'autoplan/sections/eng-phase.md.tmpl',
      'autoplan/sections/eng-phase.md',
      '.agents/skills/gstack-autoplan/sections/eng-phase.md',
    )) {
      expect(text, `${label}: legacy TODOS.md auto-write still present`).not.toMatch(/deferred scope expansions.*auto-write/i);
      expect(text, `${label}: missing explicit-approval-only TODOS.md guard`).toMatch(
        /never auto-write unsolicited TODOS\.md entries/i,
      );
      expect(text, `${label}: missing execution precision and real-path verification rule`).toMatch(
        /fix everything necessary to deliver the agreed outcome, including defects introduced along the way, and leave unrelated improvements alone/i,
      );
      expect(text, `${label}: missing test-existing-behavior-first discipline`).toMatch(
        /test existing behavior first.*reuse working paths or repair a broken existing path rather than duplicating it/i,
      );
    }

    for (const { label, text } of variants(
      'autoplan/sections/gate-and-completion.md.tmpl',
      'autoplan/sections/gate-and-completion.md',
      '.agents/skills/gstack-autoplan/sections/gate-and-completion.md',
    )) {
      expect(text, `${label}: legacy auto-deferred TODOS placeholder still present`).not.toContain('Items auto-deferred with reasons');
      expect(text, `${label}: missing explicitly-approved-only TODOS guidance`).toMatch(
        /Explicitly approved deferrals only/i,
      );
    }
  });

  test('plan-ceo-review/sections/review-sections.md keeps expansive CEO exploration while removing forced >=5 extras floor and automatic TODOS.md writes', () => {
    for (const { label, text } of variants(
      'plan-ceo-review/sections/review-sections.md.tmpl',
      'plan-ceo-review/sections/review-sections.md',
      '.agents/skills/gstack-plan-ceo-review/sections/review-sections.md',
    )) {
      // (a) Expansive CEO exploration & guiding principle preserved
      expect(text, `${label}: missing guiding principle`).toContain(GUIDING_LINE);
      expect(text, `${label}: missing SCOPE EXPANSION mode`).toContain('**For SCOPE EXPANSION:**');
      expect(text, `${label}: missing 10x check`).toContain('**10x check:**');
      expect(text, `${label}: missing Platonic ideal`).toContain('**Platonic ideal:**');
      expect(text, `${label}: missing expansive CEO exploration clauses`).toMatch(
        /challenge premises, think years ahead, identify bigger outcomes, set priorities, assign bounded work, supervise, and protect the product through integration/i,
      );
      expect(text, `${label}: missing capability preservation guard`).toMatch(
        /never drop or shrink requested user capabilities in the name of simplicity/i,
      );

      // (b) Forced >=5 adjacent 30-minute extras floor & automatic TODOS.md writes removed
      expect(text, `${label}: legacy forced-5 extras quota still present`).not.toMatch(/List at least 5 adjacent/i);
      expect(text, `${label}: legacy 30-minute delight quota still present`).not.toMatch(/at least 5 adjacent 30-minute/i);
      expect(text, `${label}: missing quality/value-based zero-quota delight scan rule`).toMatch(
        /ONLY when genuinely high-value for the user's goal.*zero padding to hit a numeric quota/i,
      );
      expect(text, `${label}: missing ban on unsolicited TODOS.md writes`).toMatch(
        /Never write unsolicited TODOS\.md entries automatically/i,
      );

      // (c) Workers stay bounded to named outcome + invariants + deep root fixes, smallest sufficient change
      expect(text, `${label}: missing bounded worker scope rule`).toMatch(
        /workers accept only the named user outcome, required invariants, and necessary deep root fixes\/safeguards/i,
      );
      expect(text, `${label}: missing smallest sufficient change & reuse/repair rule in HOLD SCOPE`).toMatch(
        /smallest sufficient change for the named user outcome.*test existing behavior first: reuse working paths or repair a broken existing path rather than duplicating it/i,
      );
    }
  });
});
