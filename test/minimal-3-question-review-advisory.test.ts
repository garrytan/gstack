/**
 * Contract guard for the minimal 3-question structured advisory control in
 * ship/sections/review-army.md(.tmpl) and review/references/blocker-gate.md.
 *
 * Ensures the three independent advisory questions, all preserved structured
 * output fields and empty sentinels, the output-sink boundary, and the explicit
 * strictly-advisory non-autonomous lock stay aligned across both surfaces.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const REVIEW_ARMY_TMPL = path.join(ROOT, 'ship/sections/review-army.md.tmpl');
const REVIEW_ARMY_RENDERED = path.join(ROOT, 'ship/sections/review-army.md');
const BLOCKER_GATE = path.join(ROOT, 'review/references/blocker-gate.md');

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
];

describe('minimal 3-question structured advisory review-continuation contract', () => {
  // Value: protects=the minimal 3-question advisory contract across ship/sections/review-army.md(.tmpl) and
  //   review/references/blocker-gate.md; why_new=no existing suite asserts the 3-question enum schema, empty
  //   sentinels, output-sink isolation, or non-autonomous advisory lock; fails_when=any of the three separated
  //   questions, structured output fields, sentinels, output-sink rule, or strictly-advisory lock is dropped or
  //   collapsed; seam=ship/sections/review-army.md.tmpl, review/references/blocker-gate.md
  test.each(SURFACES)('%s defines the 3 independent questions, structured fields, output-sink boundary, and strictly-advisory lock', (label, filePath) => {
    const text = fs.readFileSync(filePath, 'utf8');
    expect(text, label).toContain('Continue targeted repair?');
    expect(text, label).toMatch(/Commission another (full|broad) review\?/);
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
    expect(text, `${label}: must document empty sentinels`).toContain('"none"');
    expect(text, `${label}: must document empty array sentinel`).toContain('[]');
    expect(text, `${label}: must document null sentinel`).toContain('null');
    expect(text, `${label}: must isolate advisory JSON from review-precision/review-log`).toContain('gstack-review-precision gate');
    expect(text, `${label}: must isolate advisory JSON from review-log`).toContain('gstack-review-log');
    expect(text, `${label}: must clarify release_authority is not parsed as ship permission`).toContain('nothing parses `release_authority` as ship permission');
    expect(text, `${label}: must keep independent exact-head checks and CI binding`).toMatch(/independent exact-head checks,\s*CI/i);
  });

  // Value: protects=retention of operational dispatch/repeat invariants alongside deletion of redundant prose;
  //   why_new=no existing test checks that review-army.md.tmpl keeps PR_REVIEW_FLAGS on every plan run, the
  //   two-reviewer rule, and the incomplete-flags guard while keeping deleted bloat sections removed; fails_when=trimmed bloat
  //   returns or critical review-plan/repeat clauses regress; seam=ship/sections/review-army.md.tmpl,
  //   review/references/blocker-gate.md
  test('deleted bloat stays removed while critical dispatch and repeat-plan clauses remain intact', () => {
    const tmpl = fs.readFileSync(REVIEW_ARMY_TMPL, 'utf8');
    const blocker = fs.readFileSync(BLOCKER_GATE, 'utf8');

    for (const removed of REMOVED_BLOAT_CLAUSES) {
      expect(tmpl).not.toContain(removed);
      expect(blocker).not.toContain(removed);
    }

    expect(tmpl).toContain("Step 1's `PR_REVIEW_FLAGS:` on every plan run");
    expect(tmpl).toContain('Dispatch exactly its `DISPATCH:` lines');
    expect(tmpl).toContain('on the same model family');
    expect(tmpl).toContain('Never start another reviewer or read the diff against a checklist');
    expect(tmpl).toContain('Keep existing approvals; changed finding scope needs a new decision.');
    expect(tmpl).toContain('Keep actual outcomes and incomplete flags; VERIFY_RESULT stays fail');
    expect(blocker).toContain('Exceptions that ARE blocking:');
  });
});
