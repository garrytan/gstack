/**
 * Contract guard for the minimal 3-question structured advisory control in
 * ship/sections/review-army.md(.tmpl) and review/references/blocker-gate.md.
 *
 * Ensures the three independent advisory questions, all preserved structured
 * output fields, the explicit non-autonomous advisory boundary, byte-reduction
 * ceilings, and cut reviewer brief-body integrity remain intact.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { sectionTexts } from '../lib/review-brief';

const ROOT = path.resolve(import.meta.dir, '..');
const REVIEW_ARMY_TMPL = path.join(ROOT, 'ship/sections/review-army.md.tmpl');
const REVIEW_ARMY_RENDERED = path.join(ROOT, 'ship/sections/review-army.md');
const BLOCKER_GATE = path.join(ROOT, 'review/references/blocker-gate.md');
const BRIEF_BODY_PINS_DIR = path.join(ROOT, 'test/fixtures/review-pins/brief-bodies');

const SURFACES = [
  ['ship/sections/review-army.md.tmpl', REVIEW_ARMY_TMPL],
  ['ship/sections/review-army.md', REVIEW_ARMY_RENDERED],
  ['review/references/blocker-gate.md', BLOCKER_GATE],
] as const;

const REQUIRED_DECISION_ENUMS = [
  'continue_repair',
  'schedule_broad_panel',
  'release_authority',
  '"yes" | "no" | "abstain"',
  '"authorize_ship" | "hold" | "block_unsafe" | "abstain"',
];

const REQUIRED_STRUCTURED_FIELDS = [
  'concrete_next_action',
  'smallest_discriminating_test',
  'defect_origin_assessment',
  'evidence_changed_summary',
  'uncertainty_or_missing_evidence',
  'stop_or_escalate_reason',
  'predominantly_newly_discovered_preexisting',
  'predominantly_fix_induced_or_reopened',
  'mixed_with_net_progress',
  'unchanged_stalled_loop',
  'zero_open_defects',
  'insufficient_evidence',
];

const REQUIRED_ADVISORY_LOCK = [
  'Strictly advisory:',
  'NO autonomous ship authority',
  'NO autonomous stop authority',
  'explicit human holds remain binding',
];

const REMOVED_BLOAT_CLAUSES = [
  'Three words cover every finding:',
  '## Banned False-Blocker Classes',
  'round or fix-check grants',
];

describe('minimal 3-question structured advisory review-continuation contract', () => {
  // Value: protects=the minimal 3-question advisory contract across ship/sections/review-army.md(.tmpl) and
  //   review/references/blocker-gate.md; fails_when=any of the three separated questions, structured output fields,
  //   or the explicit strictly-advisory non-autonomous boundary is dropped or collapsed; seam=ship/sections/review-army.md.tmpl,
  //   review/references/blocker-gate.md
  test.each(SURFACES)('%s defines the 3 independent questions, preserved structured fields, and strictly-advisory lock', (label, filePath) => {
    const text = fs.readFileSync(filePath, 'utf8');
    expect(text, label).toContain('Continue targeted repair?');
    expect(text, label).toContain('Commission another broad review?');
    expect(text, label).toContain('Safe AND authorized to ship?');
    expect(text, label).toMatch(/NEVER collapse .*three independent questions into one decision/i);

    for (const token of REQUIRED_DECISION_ENUMS) {
      expect(text, `${label}: missing ${token}`).toContain(token);
    }
    for (const field of REQUIRED_STRUCTURED_FIELDS) {
      expect(text, `${label}: missing field ${field}`).toContain(field);
    }
    for (const clause of REQUIRED_ADVISORY_LOCK) {
      expect(text, `${label}: missing advisory lock clause ${clause}`).toContain(clause);
    }
    expect(text, `${label}: must keep independent exact-head checks and CI binding`).toMatch(/independent exact-head checks,\s*CI/i);
  });

  // Value: protects=the net byte reduction and deletion of redundant judgment prose on touched templates and references;
  //   fails_when=deleted bloat returns or either source file regrows to or past its pre-cleanup baseline size;
  //   seam=ship/sections/review-army.md.tmpl, review/references/blocker-gate.md
  test('extra judgment prose stays removed and both source files stay strictly smaller than baseline', () => {
    const tmpl = fs.readFileSync(REVIEW_ARMY_TMPL, 'utf8');
    const blocker = fs.readFileSync(BLOCKER_GATE, 'utf8');

    for (const removed of REMOVED_BLOAT_CLAUSES) {
      expect(tmpl).not.toContain(removed);
      expect(blocker).not.toContain(removed);
    }

    const tmplBytes = Buffer.byteLength(tmpl, 'utf8');
    const blockerBytes = Buffer.byteLength(blocker, 'utf8');
    expect(tmplBytes).toBeLessThan(21_504);
    expect(blockerBytes).toBeLessThan(7_551);
    expect(tmplBytes + blockerBytes).toBeLessThan(29_055 - 4_000);
  });

  // Value: protects=all cut reviewer brief bodies from accidental mutation while tightening parent orchestration prose;
  //   fails_when=sectionTexts(ROOT) drifts from the pinned brief-bodies hashes; seam=lib/review-brief.ts sectionTexts
  test('all reviewer brief bodies cut by lib/review-brief.ts stay byte-identical to pinned hashes', () => {
    const actual = Object.fromEntries(
      Object.entries(sectionTexts(ROOT)).map(([k, v]) => [k, createHash('sha256').update(v).digest('hex')]),
    );
    const expected: Record<string, string> = {};
    for (const file of fs.readdirSync(BRIEF_BODY_PINS_DIR).filter(f => f.endsWith('.json')).sort()) {
      const parsed = JSON.parse(fs.readFileSync(path.join(BRIEF_BODY_PINS_DIR, file), 'utf8')) as { sha: string };
      expected[file.slice(0, -'.json'.length)] = parsed.sha;
    }
    expect(actual).toEqual(expected);
  });
});
