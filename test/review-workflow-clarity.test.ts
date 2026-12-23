import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateReviewArmy } from '../scripts/resolvers/review-army';
import { generateCrossReviewDedup, generateSharedCodeReuse } from '../scripts/resolvers/review-scope';
import { generatePlanCompletionAuditShip } from '../scripts/resolvers/plan-gates';
import { generateConfidenceCalibration } from '../scripts/resolvers/confidence';
import { HOST_PATHS, type TemplateContext } from '../scripts/resolvers/types';
import { expectMentions, expectOrdered } from './helpers/prompt-structure';

const root = join(import.meta.dir, '..');

test('Review audit and prior-Skip clarifications do not route Ship through Review steps', () => {
  for (const host of Object.keys(HOST_PATHS) as TemplateContext['host'][]) {
    const ctx: TemplateContext = { skillName: 'ship', tmplPath: '', host, paths: HOST_PATHS[host] };
    const audit = generatePlanCompletionAuditShip(ctx);
    expect(audit).toContain('Step 8.1/9');
    expect(audit).not.toContain('Step 4.7');
    const dedup = generateCrossReviewDedup(ctx);
    expect(dedup).toContain('Step 9.3: Cross-review finding dedup');
    expect(dedup).not.toContain('Step 5.0');
    expect(dedup).not.toContain('For every combined finding');
  }
});

test('a failed cross-cutting review is never clean', () => {
  const army = generateReviewArmy({ skillName: 'review', tmplPath: 'review/SKILL.md.tmpl',
    host: 'claude', paths: HOST_PATHS.claude });
  expectMentions(army.replace(/\s+/g, ' '), [['failed', 'incomplete', 'never clean']], 'review army');
  expect(army).not.toContain('skip silently');
});

test('a failed outside voice is missing coverage, never a pass', () => {
  const section = readFileSync(join(root, 'review/sections/edge-case-audit.md'), 'utf8');
  expect(section.replace(/\s+/g, ' ')).toContain('a failed run is missing coverage. Say so; it is never a pass, and nothing else replaces it.');
  expect(section).not.toContain('All errors are non-blocking');
});

test('plan-eng-review confidence uses its severity labels without an undefined P0 exception', () => {
  const ctx: TemplateContext = { skillName: 'plan-eng-review', tmplPath: 'plan-eng-review/SKILL.md.tmpl',
    host: 'claude', paths: HOST_PATHS.claude };
  const confidence = generateConfidenceCalibration(ctx);
  expect(confidence).toContain('[CRITICAL]');
  expect(confidence).toContain('[CRITICAL|INFORMATIONAL]');
  expect(confidence).not.toMatch(/\bP[012]\b/);
  const flat = confidence.replace(/\s+/g, ' ');
  for (const row of [
    /\| 9-10 \|[^|]*\| Show normally \|/, /\| 7-8 \|[^|]*\| Show normally \|/,
    /\| 5-6 \|[^|]*\| Show with caveat/, /\| 3-4 \|[^|]*\| Suppress from main report/,
    /\| 1-2 \|[^|]*\| Suppress\. If a catastrophic risk is suspected, read the code and verify a reachable path first before reporting\b/,
  ]) expect(flat).toMatch(row);
  expect(flat).not.toMatch(/explicitly speculative/i);
  expect(flat).toMatch(/the finding is unverified/i);
  expect(flat).toContain('file:line');
  expect(flat).toMatch(/force its confidence to 4-5/i);
  expect(flat).toMatch(/never invent speculative confidence 7\+/i);
  expect(confidence).toContain('Pre-emit verification gate');
  expect(confidence).not.toContain('FP classes the gate kills');
  expect(confidence).not.toContain('1539-framework-aware-review.md');
  expectMentions(generateConfidenceCalibration({ ...ctx, skillName: 'ship' }), [['only', 'severity', 'report']], 'section');
});

for (const skillName of ['review', 'ship']) {
  const ctx: TemplateContext = { skillName, tmplPath: `${skillName}/SKILL.md.tmpl`,
    host: 'claude', paths: HOST_PATHS.claude };
  const army = generateReviewArmy(ctx);
  const flat = army.replace(/\s+/g, ' ');

  test(`${skillName} clarity: a failed reviewer never certifies coverage`, () => {
    expectMentions(flat, [['confirm', 'stopped', 'without editing']], 'flat');
    expectMentions(flat, [['timeout', 'does not', 'stopped']], 'flat');
    expectMentions(flat, [['failed', 'incomplete', 'never clean', 'no other reviewer']], 'flat');
  });

  test(`${skillName} clarity: the merge validates a finding, its severity and its source before scoring`, () => {
    expectOrdered(army, ['1. **Parse.**', '2. **Read the code behind each finding**', '3. **Severity.**', '4. **Merge**', '`quality_score`'], `${skillName} merge`);
    expect(flat).toContain('drop `advisory`, keep CRITICAL');
    expect(flat).toMatch(/never lower a severity/i);
    expect(flat).toMatch(/never merge a defect with advice/i);
    for (const filter of [/no call site or input that reaches it/i, /documents otherwise/i, /another design with no failing case/i, /only naming and style/i]) expect(flat).toMatch(filter);
    expect(flat).toContain('max(0, 10 - (critical * 2 + informational * 0.5))');
  });

  test(`${skillName} clarity: shared-code reuse gives executable decisions and retains checker safeguards`, () => {
    const reuse = generateSharedCodeReuse(ctx).replace(/\s+/g, ' ');
    const markers = ['1. **Read the evidence.**', '2. **Run the checker.**',
      '3. **Act on its result.**', '4. **Persist through the logger.**'];
    const positions = markers.map(marker => reuse.indexOf(marker));
    expect(positions.every(position => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    for (const token of ['--check-shared-libs REVIEW_START', "<<'GSTACK_SHARED_LIBS_REUSE_JSON'", 'literal JSON on stdin',
      '`reusable: true`', 'sharedLibsFingerprint', 'explicit Skip', 'logger-versioned `snapshot_covered_paths`',
      'canReuseSharedLibsAdvisory']) expect(reuse).toContain(token);
    for (const rule of [/false, command failure or unreadable output[^.]*never suppression/i,
      /do not supply your own snapshot, prior record or coverage/i, /unknown evidence fails closed/i,
      /real defects retain normal Fix-First handling/i]) expect(reuse).toMatch(rule);
  });
}

test('ship review clarity: parent settlement gate precedes classification and cannot waive coverage', () => {
  const ship = readFileSync(join(root, 'ship/sections/review-army.md.tmpl'), 'utf8');
  const gate = ship.slice(ship.indexOf('## Step 9.4:'), ship.indexOf('1. **Classify')).replace(/\s+/g, ' ');
  expectMentions(gate, [['wait', 'termination', 'confirm']], 'gate');
  expectMentions(gate, [['stop', 'incomplete', 'through']], 'gate');
  expectMentions(gate, [['blocks', 'continuation', 'dispatched']], 'gate');
});

// INV-1 consumers: an outside review that reports `unverified` or
// `unavailable` is missing coverage in /ship's readiness note and its PR body,
// never a pass.
test('ship counts unverified or unavailable outside reviews as missing coverage', () => {
  const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf-8').replace(/\s+/g, ' ');
  for (const rel of ['ship/sections/preflight.md', 'ship/sections/pr-body.md']) {
    expect(read(rel)).toMatch(/`unverified` or `unavailable` is (listed as )?missing coverage[^.]*never (as )?(a )?pass/i);
  }
});
