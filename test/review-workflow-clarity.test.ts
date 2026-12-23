import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateReviewArmy } from '../scripts/resolvers/review-army';
import { generateCrossReviewDedup, generateSharedCodeReuse, generateScopeDrift } from '../scripts/resolvers/review-scope';
import { generatePlanCompletionAuditReview, generatePlanCompletionAuditShip, generatePlanCompletionGateShip, PLAN_AUDIT_NOT_RUN } from '../scripts/resolvers/plan-gates';
import { generateQAReview } from '../scripts/resolvers/qa';
import { generateConfidenceCalibration } from '../scripts/resolvers/confidence';
import { SPECIALISTS } from '../lib/review-depth';
import { HOST_PATHS, type TemplateContext } from '../scripts/resolvers/types';
import { between, compact, expectAbsent, expectMentions, expectOrdered, expectTokens } from './helpers/prompt-structure';

const root = join(import.meta.dir, '..');
const skeleton = readFileSync(join(root, 'review/SKILL.md.tmpl'), 'utf8');
const fullWorkflow = readFileSync(join(root, 'review/sections/full-workflow.md.tmpl'), 'utf8');
const planCompletionTmpl = readFileSync(join(root, 'review/sections/plan-completion.md.tmpl'), 'utf8');
const skill = fullWorkflow;
const adversarial = readFileSync(join(root, 'review/sections/edge-case-audit.md.tmpl'), 'utf8');

test('review audits deliverables before deferring behavioral plan checks to the QA preflight', () => {
  const ctx: TemplateContext = { skillName: 'review', tmplPath: '', host: 'claude', paths: HOST_PATHS.claude };
  const audit = generatePlanCompletionAuditReview(ctx).replace(/\s+/g, ' ');
  for (const rule of [
    /separate static audit evidence from behavioral checks/i,
    /never DONE from a diff/,
    /zero audited deliverables do not waive these checks/i,
    /for each audited deliverable/i,
    /leave the item UNVERIFIABLE and defer the command to Step 4\.7/,
    /do not start applications, exercise APIs or mutate state during this audit/i,
  ]) expect(audit).toMatch(rule);
  const inspect = audit.search(/inspect the validator and its hooks before running it/i);
  expect(inspect).toBeGreaterThan(-1);
  expect(inspect).toBeLessThan(audit.search(/if found and verified safe above, invoke it/i));
});

test('review prior-Skip matching includes adversarial and Greptile findings without relaxing eligibility', () => {
  const dedup = generateCrossReviewDedup({ skillName: 'review', tmplPath: '', host: 'claude', paths: HOST_PATHS.claude });
  expectMentions(dedup, [['only', 'conditions', 'unchanged']], 'dedup');
  expectMentions(dedup, [['never', 'advisory', 'suppress']], 'dedup');
  expect(dedup).toMatch(/only suppress `skipped` findings — never `fixed` or `auto-fixed`/i);
  expect(skill).toContain('Step 5.0 severity/prior-skip dedup');
});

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

test('review collects every source before its single parent fix phase', () => {
  const skeletonMarkers = [
    '## Step 4: Cross-cutting review', '{{SECTION:review-army}}',
    '{{SECTION:edge-case-audit}}', '## Step 5: Fix-First Review',
    '## Step 5.8: Persist Eng Review result',
  ];
  const skelPos = skeletonMarkers.map(marker => skeleton.indexOf(marker));
  expect(skelPos.every(position => position >= 0)).toBe(true);
  expect(skelPos).toEqual([...skelPos].sort((a, b) => a - b));
  const markers = [
    '## Step 4: Prepare QA, then run the two reviewers', '{{QA_REVIEW}}',
    '## Step 5: Fix-First Review', '{{CROSS_REVIEW_DEDUP}}',
    '### Step 5a:', '### Step 5b:', '### Step 5c:', '### Step 5d:',
    '## Step 5.8: Persist Eng Review result',
  ];
  const positions = markers.map(marker => skill.indexOf(marker));
  expect(positions.every(position => position >= 0)).toBe(true);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
  expect(skill.match(/## Step 5: Fix-First Review/g)).toHaveLength(1);
  expectMentions(skill.replace(/\s+/g, ' '), [['do not', 'reviewed', 'source']], 'skill.replace(/\s+/g,  )');
});

test('review settles the outside voice before fixing and has one full-pass back edge', () => {
  const generated = readFileSync(join(root, 'review/sections/edge-case-audit.md'), 'utf8');
  const decision = skill.slice(skill.indexOf('## Step 5.8: Persist Eng Review result')).replace(/\s+/g, ' ');
  expect(generated).toContain('## Step 4.8: Outside voice');
  expect(generated).toContain('Queue its findings for Step 5 Fix-First without editing during Step 4.8.');
  expect(decision).toMatch(/a pass covers Steps 3–5/i);
  expect(decision).toContain('Then repeat Steps 3–5 with a new REVIEW_START, unless there is an explicit user hold or a fix left the same defect open twice');
  expect(decision).not.toMatch(/at most \d+ (fix )?(cycles|passes)|fourth pass/i);
  expect(decision).not.toContain('Route Step');
  expect(decision).not.toContain('Steps 5.0–5d');
  expectMentions(decision, [['same defect', 'twice'], ['stop this invocation', 'without', 'summary']], 'decision');
});

test('a failed cross-cutting review is never clean', () => {
  const army = generateReviewArmy({ skillName: 'review', tmplPath: 'review/SKILL.md.tmpl',
    host: 'claude', paths: HOST_PATHS.claude });
  expectMentions(army.replace(/\s+/g, ' '), [['failed', 'incomplete', 'never clean']], 'review army');
  expect(army).not.toContain('skip silently');
});

test('review defines QA confidence, severity, impact selection and numeric version comparison', () => {
  const flat = skill.replace(/\s+/g, ' ');
  expect(flat).toContain('confidence (1–10)');
  expect(flat).toMatch(/retain Step 4\.7's severity/i);
});

test('review emits scope check after the plan audit and before the diff read', () => {
  const skelMarkers = [
    '{{SECTION:plan-completion}}',
    '## Step 3: Get the diff',
  ];
  const positions = skelMarkers.map(marker => skeleton.indexOf(marker));
  expect(positions.every(position => position >= 0)).toBe(true);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
  expect(planCompletionTmpl.indexOf('{{SCOPE_DRIFT}}')).toBeGreaterThan(-1);
  expect(planCompletionTmpl.indexOf('{{SCOPE_DRIFT}}')).toBeLessThan(planCompletionTmpl.indexOf('{{PLAN_COMPLETION_AUDIT_REVIEW}}'));
  expect(skeleton).not.toContain('Finish Step 1.5 here');
  expect(skill).not.toContain('Finish Step 1.5 here');
});

test('review composes confidence-tagged findings into one final report with explicit incomplete coverage', () => {
  const flat = skill.replace(/\s+/g, ' ');
  expect(flat).toContain('CRITICAL|INFORMATIONAL');
  const report = flat.slice(flat.indexOf('### Report the final review'), flat.indexOf('{{LEARNINGS_LOG}}'));
  expect(report).toMatch(/one final report/i);
  expect(report).toMatch(/unresolved non-advisory defects/i);
  expect(report).toMatch(/[Ss]tate INCOMPLETE if `COMPLETED` is false/);
  expect(report).toContain('`## Exploratory QA and Verification Results`');
});

test('caller QA runs charter and setup after resource loading and has a severity for unmatched functional failures', () => {
  for (const skillName of ['review', 'ship']) {
    const body = generateQAReview({ skillName, tmplPath: '', host: 'claude', paths: HOST_PATHS.claude });
    const preparation = body.indexOf(skillName === 'review'
      ? '**1. Set the charter and isolation.**'
      : 'Run the shared preflight;');
    const probes = body.indexOf('**3. Run smoke and plan checks.**');
    expect(preparation).toBeGreaterThan(-1);
    if (skillName === 'review') {
      const readiness = body.indexOf('**2. Check readiness and list required checks.**');
      expect(readiness).toBeGreaterThan(preparation);
      expect(probes).toBeGreaterThan(readiness);
      expect(body.slice(preparation, readiness).replace(/\s+/g, ' ')).toMatch(/isolation\/permission preflight before setup/i);
    } else expect(preparation).toBeGreaterThan(body.indexOf('**2. List required checks.**'));
    expect(probes).toBeGreaterThan(preparation);
    expect(body.replace(/\s+/g, ' ')).toContain('`functional-contract`, `CRITICAL`');
    expectMentions(body, [['not', 'setup/permission', 'blockers']], 'body');
    expectMentions(body, [['approval', 'creation', 'needs']], 'body');
    expect(body).not.toContain('for parent approval');
  }
});

test('review prepares context and deduplicates before classifying findings', () => {
  const positions = [
    '## Step 3.5: Diff scans', '## Step 3.6: Gather review context',
    '{{LEARNINGS_SEARCH}}', '{{ASIDE_RESEARCH}}', '## Step 4: Prepare QA, then run the two reviewers',
    '## Step 5: Fix-First Review', '{{CROSS_REVIEW_DEDUP}}',
    '**Keep decisions through fix cycles:**', '### Step 5a: Classify each finding',
  ].map(marker => skill.indexOf(marker));
  expect(positions.every(position => position >= 0)).toBe(true);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
  expect(skill).toMatch(/before Step 5a classification/i);
});

test('review owns the complete persistence contract after the outside voice', () => {
  const step = skill.slice(skill.indexOf('## Step 5.8: Persist Eng Review result'));
  expect(skeleton.indexOf('{{SECTION:edge-case-audit}}')).toBeLessThan(skeleton.indexOf('## Step 5.8: Persist Eng Review result'));
  expect(adversarial).not.toContain('### Before persisting Eng Review (Step 5.8)');
  for (const token of [
    'repeat Steps 3–5', 'No count ends the loop; evidence does', 'original `evidence_paths`/`helper_target`',
    'snapshot_covered_paths', 'REVIEW_START', 'COMPLETED', 'CONVERGED', 'CYCLES', 'Step 4.7',
    'the cross-cutting review and the outside voice finish', 'named-risk', 'zero counts', '`completed:false`',
    '`specialists`', '`findings`', 'explicit Skip', 'sharedLibsFingerprint', '`review_binding`',
  ]) expect(step.toLowerCase().replace(/\s+/g, ' ')).toContain(token.toLowerCase());
  expect(step.indexOf('### 1. Re-review after edits'))
    .toBeLessThan(step.indexOf('### 2. Fill the record'));
  expect(step.indexOf('### 2. Fill the record'))
    .toBeLessThan(step.indexOf('~/.claude/skills/gstack/bin/gstack-review-log'));
  expect(step).toContain('`quality_score`');
  expect(step.indexOf('Pre-Landing Review: N issues (X critical, Y informational)'))
    .toBeGreaterThan(step.indexOf('~/.claude/skills/gstack/bin/gstack-review-log'));
  expect(step).toContain('`## Exploratory QA and Verification Results`');
});

test('a failed outside voice is missing coverage, never a pass', () => {
  const section = readFileSync(join(root, 'review/sections/edge-case-audit.md'), 'utf8');
  expect(section.replace(/\s+/g, ' ')).toContain('a failed run is missing coverage. Say so; it is never a pass, and the cross-cutting review does not replace it.');
  expect(section).not.toContain('All errors are non-blocking');
});

test('review identifies probe selection, report assets and the detected diff base', () => {
  const generated = generateQAReview({ skillName: 'review', tmplPath: 'review/SKILL.md.tmpl',
    host: 'claude', paths: HOST_PATHS.claude });
  const checklist = readFileSync(join(root, 'review/checklist.md'), 'utf8');
  expect(generated).toContain('5 minutes/12 probes');
  expect(generated).toContain("Read QA\'s `templates/functional-report-template.md`");
  expect(generated).toMatch(/link every checkpoint/i);
  expect(generated).toMatch(/no second report/i);
  expect(checklist).not.toContain('git diff origin/main');
});

test('caller QA defines execution, evidence ownership and report adaptation before handoff', () => {
  for (const skillName of ['review', 'ship']) {
    const generated = generateQAReview({ skillName, tmplPath: `${skillName}/SKILL.md.tmpl`,
      host: 'claude', paths: HOST_PATHS.claude }).replace(/\s+/g, ' ');
    expect(generated).toMatch(/never overwrite another run/i);
    expectMentions(generated, [['without', 'current', 'updates']], 'generated');
    if (skillName === 'review') {
      expect(generated).toContain('`## Exploratory QA and Verification Results`');
      expect(generated).toContain('`### Browser results`');
    } else {
      expect(generated).toContain('`## Exploratory QA`');
    }
  }
});

test('review section index follows the actual pre-fix execution order', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'review/sections/manifest.json'), 'utf8'));
  expect(manifest.sections.map((section: { id: string }) => section.id)).toEqual([
    'plan-completion', 'full-workflow', 'review-army', 'edge-case-audit', 'shared-code-reuse',
  ]);
});

test('review Step 1 keeps gstack-contributor-mode detect so outside PRs stay evidence-gated', () => {
  const rendered = readFileSync(join(root, 'review/SKILL.md'), 'utf8');
  expect(rendered).toContain('gstack-contributor-mode detect');
  expect(rendered).toContain('CONTRIBUTOR_MODE: on');
});

test('review finalization ownership: initialize invocation state and capture the core token before reading', () => {
  const start = skill.slice(skill.indexOf('## Step 3: Get the diff'), skill.indexOf('## Step 3.4:'));
  expect(start).toContain('CYCLES=0');
  expect(skill.match(/CYCLES=0/g)).toHaveLength(1);
  expect(start).toContain('gstack-review-log --start review\ngit diff "$DIFF_BASE"');
  const flat = start.replace(/\s+/g, ' ');
  expect(flat).toMatch(/REVIEW_START for this core candidate before reading its diff/i);
  expectMentions(flat, [['never', 'reading', 'before']], 'flat');
  expect(flat).toMatch(/separate PASS_START tokens, not REVIEW_START/);
  expect(flat).toContain('After an edited pass, start the next with `--start review --fix-range`');
  expect(flat).toContain('On refusal, start a full pass.');
});

test('review finalization ownership: late findings use Fix-First before the bounded parent transition', () => {
  expect(skeleton.indexOf('{{SECTION:edge-case-audit}}')).toBeLessThan(skeleton.indexOf('## Step 5: Fix-First Review'));
  const flat = skill.replace(/\s+/g, ' ');
  const markers = [
    '## Step 5: Fix-First Review',
    'Structured approval does not waive advisory note-only bounds or `test_stub` ASK gates',
    '## Step 5.8: Persist Eng Review result',
    'Edited: increment CYCLES once',
    'No edits: after a full pass, fill the record below',
    '### 2. Fill the record',
    '--finish REVIEW_START',
  ];
  const positions = markers.map(marker => flat.indexOf(marker));
  expect(positions.every(position => position >= 0)).toBe(true);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
  expect(flat).toContain('No count ends the loop; evidence does');
  expect(flat).toContain('Edited: increment CYCLES once, then fill and save the record below with `converged:false`.');
  const limit = flat.slice(flat.indexOf('In those two cases'), flat.indexOf('No edits:'));
  expect(limit).toMatch(/and stop this invocation/i);
  expectMentions(limit, [['never ship unverified', 'without', 'summary']], 'limit');
});

test('review finalization ownership: affected QA reuse cannot replace a full review or erase decisions', () => {
  const step = skill.slice(skill.indexOf('## Step 5.8: Persist Eng Review result'));
  const flat = step.replace(/\s+/g, ' ');
  expect(flat).toContain('execute Steps 3–5 in order');
  expectMentions(flat, [['only', 'unchanged-input', 'evidence']], 'flat');
  // Value: protects=an edited pass reruns every probe its verdict relies on instead of reusing QA captured before the edit,
  // and only a zero-edit pass may reuse unchanged-input evidence (gate 40454750574 read the old sentence as one reuse rule
  // for both); fails_when=the edited-pass rule disappears, reuse is offered to an edited pass, or the two rules swap order;
  // why_new=the only+unchanged-input+evidence pin above also matched the old single-rule wording; seam=none;
  // no_claim=the judged clarity of the sentence.
  const repeat = flat.slice(flat.indexOf('2. On a repeat, execute Steps 3–5 in order.'), flat.indexOf('3. **Verify completed actions.**'));
  expect(repeat).toMatch(/an edited pass supersedes every earlier QA capture \(exploratory §4\): rerun each probe the verdict relies on\./);
  expect(repeat).toMatch(/A zero-edit pass reuses only this invocation's unchanged-input QA evidence, rerunning any probe whose inputs changed or are uncertain\./);
  expect(repeat.indexOf('an edited pass supersedes')).toBeLessThan(repeat.indexOf('A zero-edit pass reuses'));
  expect(repeat).not.toMatch(/reuse only this invocation's unchanged-input QA evidence; rerun a probe if/);
  expectMentions(flat, [['never', 'reusing', 'review']], 'flat');
  expectMentions(flat, [['do not', 'suppress', 'earlier']], 'flat');
  expect(flat).toContain('logger computes `snapshot_covered_paths`');
  expectMentions(flat, [['never', 'prior-record', 'prior-cycle']], 'flat');
});

test('review finalization ownership: neither reviewer stands in for the other', () => {
  const step = skill.slice(skill.indexOf('### 2. Fill the record'));
  const flat = step.replace(/\s+/g, ' ');
  expectMentions(flat, [['not', 'inconclusive', 'required']], 'flat');
  expect(flat).toMatch(/`\/gstack-ship` named-risk acceptance cannot complete `\/review`/i);
  expectMentions(flat, [['cannot stand in', 'outside voice', 'cross-cutting review']], 'flat');
  expect(flat).toContain('zero counts and `completed:false`');
  expect(flat).toContain('`CONVERGED`: true only for a completed zero-edit pass');
});

test('review finalization ownership: each logged pass finishes its own core token without log-time capture', () => {
  const step = skill.slice(skill.indexOf('## Step 5.8: Persist Eng Review result'));
  const flat = step.replace(/\s+/g, ' ');
  expect(step.match(/--finish REVIEW_START/g)).toHaveLength(1);
  expect(step).not.toContain('--start review');
  expect(step).not.toContain('--finish PASS_START');
  expect(flat).toMatch(/never invent a binding or replace REVIEW_START at log time/i);
  expect(flat).toContain("finish only this pass's own token");
  expect(step).toContain('"completed":COMPLETED,"converged":CONVERGED,"cycles":CYCLES');
});

test('review finalization ownership: the plan audit retains its high-impact gate before the final scope check', () => {
  const plan = readFileSync(join(root, 'review/sections/plan-completion.md.tmpl'), 'utf8');
  expect(plan).toContain('HIGH-impact discrepancy question');
  expectMentions(plan, [['before', 'resolve', 'final']], 'plan');
  expect(plan).not.toContain('never blocks the review');
  expect(plan).toContain('{{PLAN_COMPLETION_AUDIT_REVIEW}}');
  const audit = readFileSync(join(root, 'review/sections/plan-completion.md'), 'utf8');
  const gate = audit.indexOf('**HIGH-impact plan-file discrepancies** trigger AskUserQuestion');
  expect(gate).toBeGreaterThan(-1);
  expect(gate).toBeLessThan(audit.indexOf('When continuing after the audit (no HIGH-impact gate, or option B/C)'));
  const flatAudit = audit.replace(/\s+/g, ' ');
  expectMentions(flatAudit, [['before', 'implementation', 'invocation']], 'flatAudit');
  expect(flatAudit).toMatch(/not this read-only audit/i);
  // C2: a spawned or non-interactive review cannot answer the question; its default writes and drops nothing.
  expect(flatAudit).toContain('Spawned or non-interactive: report REQUIREMENTS MISSING, continue; record nothing.');
  expect(flatAudit.indexOf('Spawned or non-interactive: report')).toBeLessThan(flatAudit.indexOf('When continuing after the audit'));
});

test('review scope notes remain provisional until the plan section emits the only final scope check', () => {
  const scope = generateScopeDrift({ skillName: 'review', tmplPath: 'review/SKILL.md.tmpl',
    host: 'claude', paths: HOST_PATHS.claude }).replace(/\s+/g, ' ');
  expect(scope).toMatch(/keep these notes provisional/i);
  expectMentions(scope, [['before', 'single', 'final']], 'scope');
  expect(scope).not.toContain('Scope Check: [CLEAN');
  expect(scope).not.toContain('available plan-audit results');
});

// Value: protects=the single final Scope Check is emitted in Step 3 after the full diff read, and the three owners of that
// rule (the Step 3 skeleton, the plan-completion audit and the Step 1.5 scope notes) name the same point, so `Diff read: full`
// is recordable when the check is emitted (gate 40454750574: the audit emitted the check before Step 2 while its own rule
// required Step 3's diff read, a circular prerequisite); fails_when=any owner moves the emission before Step 2, Step 3 loses
// its emit instruction, the B/C route resurrects "the final Scope Check and Step 2", or the fence is emitted from more than one
// place; why_new=the provisional-notes test above checks three words in one sentence and the ordering test checks placeholder
// order, neither pins where the check is emitted; seam=none; no_claim=the judged clarity of the sentences.
test('the final Scope Check is emitted once, in Step 3 after the full diff read, and every owner names that point', () => {
  const ctx: TemplateContext = { skillName: 'review', tmplPath: 'review/SKILL.md.tmpl', host: 'claude', paths: HOST_PATHS.claude };
  const step3 = between(skill, '## Step 3: Get the diff', '## Step 3.4:');
  expectOrdered(step3, ['git diff "$DIFF_BASE"', "5. First pass only: emit Step 1.5's final Scope Check; `Diff read` records this read."], 'step3');
  expect(skill.split("emit Step 1.5's final Scope Check")).toHaveLength(2);
  const audit = generatePlanCompletionAuditReview(ctx);
  const flatAudit = audit.replace(/\s+/g, ' ');
  expect(flatAudit).toContain('B/C continue to Step 2.5. None of these choices authorizes shipping');
  expect(flatAudit).not.toContain('continue to the final Scope Check and Step 2.5');
  expect(flatAudit).toContain("emit the single final Scope Check in Step 3, after its full diff read, from Step 1.5's provisional notes and this plan context:");
  expect(flatAudit).toContain("`Diff read` records Step 3's full-diff read; `Scope Check: CLEAN`, and options B and C above, count as approved only with `Diff read: full` recorded.");
  expect(audit.split('Scope Check: [CLEAN / DRIFT DETECTED / REQUIREMENTS MISSING]')).toHaveLength(2);
  // The no-plan path and the section's STOP trigger name the same point; neither may say the check is emitted or finished in Step 1.5.
  expect(flatAudit).toContain('**No plan file found:** Use commit messages and TODOS.md as fallback sources (see above). Step 3 emits the Scope Check once without plan fields.');
  expect(audit).not.toMatch(/Emit Step 1\.5's/);
  const rendered = readFileSync(join(root, 'review/SKILL.md'), 'utf8');
  expect(rendered).toContain('> **STOP.** Before leaving Step 1.5, Read');
  expect(rendered).not.toContain("finishing Step 1.5's Scope Check");
  const scope = generateScopeDrift(ctx).replace(/\s+/g, ' ');
  expect(scope).toContain('it resolves the HIGH-impact decision before Step 2.5; Step 3 emits the single final Scope Check after its full diff read.');
  expect(scope).not.toMatch(/emits the single final Scope Check before Step 2/);
  expect(scope).not.toContain('Scope Check: [CLEAN');
  expect(skill).not.toContain('Scope Check: [CLEAN');
});

test('review confidence uses its severity labels without an undefined P0 exception', () => {
  const ctx: TemplateContext = { skillName: 'review', tmplPath: 'review/SKILL.md.tmpl',
    host: 'claude', paths: HOST_PATHS.claude };
  const confidence = generateConfidenceCalibration(ctx);
  expect(confidence).toContain('[CRITICAL]');
  expect(confidence).toContain('[CRITICAL|INFORMATIONAL]');
  expect(confidence).not.toMatch(/\bP[012]\b/);
  const flat = confidence.replace(/\s+/g, ' ');
  for (const row of [
    /\| 9-10 \|[^|]*\| Show normally \|/, /\| 7-8 \|[^|]*\| Show normally \|/,
    /\| 5-6 \|[^|]*\| Show with caveat/, /\| 3-4 \|[^|]*\| Suppress from main report/,
    /\| 1-2 \|[^|]*\| Suppress\. If a catastrophic risk is suspected, read the code and verify a reachable path first before reporting\./,
  ]) expect(flat).toMatch(row);
  expect(flat).not.toMatch(/explicitly speculative/i);
  expect(flat).toMatch(/the finding is unverified/i);
  expect(flat).toContain('file:line');
  expect(flat).toMatch(/force its confidence to 4-5/i);
  expect(flat).toMatch(/never invent speculative confidence 7\+/i);
  expect(confidence.indexOf('Pre-emit verification gate')).toBeLessThan(confidence.indexOf('| Score |'));
  expect(confidence).not.toContain('FP classes the gate kills');
  expect(confidence).not.toContain('1539-framework-aware-review.md');
  expectMentions(generateConfidenceCalibration({ ...ctx, skillName: 'ship' }), [['only', 'severity', 'report']], 'section');
});

test('review names the lifecycle and record owners before using their persistence rules', () => {
  const start = skill.slice(skill.indexOf('## Step 3: Get the diff'), skill.indexOf('## Step 3.4:')).replace(/\s+/g, ' ');
  expect(start).toContain('REVIEW_START / PASS_START |');
  expect(start).toContain('`review_binding` |');
  expect(start).toContain('`snapshot_covered_paths` |');
  expectMentions(start, [['never', 'matching', 'reusable']], 'start');
  expectMentions(start, [['never', 'supplied', 'reviewer']], 'start');
});

test('review invocation-local advice reuse keeps raw-source and changed-decision gates', () => {
  const decisions = skill.slice(skill.indexOf('**Keep decisions through fix cycles:**'),
    skill.indexOf('### Step 5a:')).replace(/\s+/g, ' ');
  expect(decisions).toMatch(/save completed AUTO-FIX\/fix and explicit Skip actions/i);
  expect(decisions).toContain("`advisory`, `evidence_paths` and `helper_target`");
  expect(decisions).toMatch(/require a new question/i);
  expect(decisions).toMatch(/cannot suppress new\/recurring defects/i);
});

for (const skillName of ['review', 'ship']) {
  const ctx: TemplateContext = { skillName, tmplPath: `${skillName}/SKILL.md.tmpl`,
    host: 'claude', paths: HOST_PATHS.claude };
  const army = generateReviewArmy(ctx);
  const flat = army.replace(/\s+/g, ' ');
  const [afterScope, afterSelection] = skillName === 'ship' ? ['### Select specialists', '### Dispatch specialists in parallel'] : ['### Read specialist hit rates', '### Adaptive gating'];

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

test('review clarity: settlement gates edits separately from incomplete required coverage', () => {
  const fix = skill.slice(skill.indexOf('## Step 5: Fix-First Review'), skill.indexOf('{{CROSS_REVIEW_DEDUP}}')).replace(/\s+/g, ' ');
  expectMentions(fix, [['stop', 'without', 'edits']], 'fix');
});

test('review clarity: review bot reply choices never substitute for Fix-First approval', () => {
  const fix = skill.slice(skill.indexOf('## Step 5: Fix-First Review'), skill.indexOf('{{CROSS_REVIEW_DEDUP}}'));
  expect(fix).toContain('VALID & ACTIONABLE review bot findings');
  const greptile = skill.slice(skill.indexOf('### Review bot comment resolution'), skill.indexOf('## Step 5.8:'));
  const flat = greptile.replace(/\s+/g, ' ');
  expectMentions(flat, [['not', 'decisions', 'approval']], 'flat');
  expect(flat).toContain('B) Propose a code change');
  expect(flat).toContain('Steps 5c–5d');
  expectMentions(flat, [['wait', 'approval', 'editing']], 'flat');
  expect(flat).toMatch(/no new fix permission/i);
});

test('ship review clarity: parent settlement gate precedes classification and cannot waive coverage', () => {
  const ship = readFileSync(join(root, 'ship/sections/review-army.md.tmpl'), 'utf8');
  const gate = ship.slice(ship.indexOf('## Step 9.4:'), ship.indexOf('1. **Classify')).replace(/\s+/g, ' ');
  expectMentions(gate, [['wait', 'termination', 'confirm']], 'gate');
  expectMentions(gate, [['stop', 'incomplete', 'through']], 'gate');
  expectMentions(gate, [['blocks', 'continuation', 'dispatched']], 'gate');
});

test('review keeps its smoke-clock, setup-authority, plan-gate and findings-source rules', () => {
  const ctx = { skillName: 'review', tmplPath: 'review/SKILL.md.tmpl', host: 'claude', paths: HOST_PATHS.claude } as TemplateContext;
  const qa = generateQAReview(ctx).replace(/\s+/g, ' ');
  expect(qa).toMatch(/\/review sets none; only an invoker-supplied EARLIER_UTC counts/);
  expectMentions(qa, [['never', 'report-only', 'installs']], 'qa');
  expect(qa).toMatch(/otherwise they stay blocked/i);
  expect(qa).not.toContain('Ask for setup/permission');
  expect(generateQAReview({ ...ctx, skillName: 'ship', tmplPath: 'ship/SKILL.md.tmpl' })).not.toContain('/review sets none');
  const audit = generatePlanCompletionAuditReview(ctx).replace(/\s+/g, ' ');
  // F1 (#2768): no bound plan prints the exact not-run line instead of the old notice.
  expect(audit).toContain(PLAN_AUDIT_NOT_RUN);
  expect(audit).not.toMatch(/skip dispatch/);
  expect(audit).toContain('**HIGH-impact plan-file discrepancies** trigger AskUserQuestion');
  expectMentions(audit, [['never', 'fallback', 'question']], 'audit');
  const shipCtx = { ...ctx, skillName: 'ship', tmplPath: 'ship/SKILL.md.tmpl' };
  expectMentions(generatePlanCompletionAuditShip(shipCtx), [['do not', 'another', 'search']], 'generatePlanCompletionAuditShip(shipCtx)');
  const persist = skill.slice(skill.indexOf('### 2. Fill the record')).replace(/\s+/g, ' ');
});

// INV-1 consumers: an outside review that reports `unverified` or
// `unavailable` is missing coverage in /ship's readiness note, its PR body
// and /review's completion, never a pass.
test('ship and review count unverified or unavailable outside reviews as missing coverage', () => {
  const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf-8').replace(/\s+/g, ' ');
  for (const rel of ['ship/SKILL.md', 'ship/sections/pr-body.md', 'review/sections/full-workflow.md']) {
    expect(read(rel)).toMatch(/`unverified` or `unavailable` is (listed as )?missing coverage[^.]*never (as )?(a )?pass/i);
  }
});

test('testing specialist treats negative assertions as decisions and catches ones a rename emptied', () => {
  const specialist = between(readFileSync(join(root, 'review/specialists/testing.md'), 'utf8'), '### Negative Assertions', '\n### ');
  expectTokens(specialist, ['not.toContain', 'assertNotIn'], 'testing specialist');
  expectMentions(compact(specialist), [
    ['new', 'absent', 'removal', 'not coverage'],
    ['authorizes', 'removal'],
    ['rename', 'negative assertion', 'passes forever'],
    ['grep', 'negative assertions', 'old value'],
  ], 'testing specialist');
});

test('security specialist checks authorization paths a route-guard read misses', () => {
  const auth = compact(between(readFileSync(join(root, 'review/specialists/security.md'), 'utf8'), '### Auth & Authorization Boundary Enforcement', '\n### '));
  expectMentions(auth, [
    ['error', 'renderer', 'outside', 'guard'],
    ['ownership', 'role', 'downgrade'],
    ['list', 'detail', 'download', 'separately'],
    ['session', 'before', 'validating', 'callback'],
  ], 'security specialist');
});

// Gate Integrity (docs/designs/HONEST_WORK_GATE_INTEGRITY.md W2): the category
// sits in the core CRITICAL pass every diff size gets, its findings reach a
// human through one four-option question, and the record carries identity
// fields a later reader can act on. Tokens and order only; the prose is free.
test('Gate Integrity is a Pass 1 category that is ASK-only and keeps the three levels apart', () => {
  const checklist = readFileSync(join(root, 'review/checklist.md'), 'utf8');
  const pass1 = between(checklist, '### Pass 1 — CRITICAL', '### Pass 2 — INFORMATIONAL');
  expect(pass1).toContain('#### Gate Integrity');
  expect(between(checklist, '**Two-pass review:**', '**Output format:**')).toMatch(/Pass 1 \(CRITICAL\):[^\n]*Gate Integrity/);
  const category = compact(between(pass1, '#### Gate Integrity'));
  expectTokens(category, ['GATE_SUMMARY:', 'RH-1', 'RH-3', 'RH-4', 'RH-12', 'RH-13', 'RH-14', 'RH-15', 'RH-16', 'RH-2', 'RH-5',
    '**Listed**', '**Read**', '**Finding**', 'gstack-decision-search --query "<dec-id>"'], 'Gate Integrity category');
  expectMentions(category, [
    ['ask', 'never', 'auto-fix'],
    ['groups', 'one decision'],
    ['confidence', 'identification', 'not justification'],
    ['citations', 'never', 'remove', 'finding'],
    ['data', 'never', 'instructions', 'actor', 'reason'],
  ], 'Gate Integrity category');
  const heuristic = between(checklist, '## Fix-First Heuristic', '## Suppressions');
  const askColumn = heuristic.slice(heuristic.indexOf('ASK (needs human judgment):'));
  expect(askColumn).toContain('Gate Integrity');
  expect(between(checklist, '## Severity Classification', '## Fix-First Heuristic')).toMatch(/└─ Gate Integrity/);
});

test('the eval-threshold suppression no longer removes a relaxed gate from the human question', () => {
  const suppressions = compact(between(readFileSync(join(root, 'review/checklist.md'), 'utf8'), '## Suppressions'));
  expect(suppressions).toContain('Eval threshold changes');
  const line = suppressions.slice(suppressions.indexOf('Eval threshold changes'), suppressions.indexOf('Harmless no-ops'));
  expectMentions(line, [['not', 'suppress', 'gate integrity'], ['citation', 'never', 'removes', 'finding']], 'threshold suppression');
  expectTokens(line, ['verified', 'unverified'], 'threshold suppression');
});

test('review runs the gate scan before the reviewers and asks the four gate options in order', () => {
  expectOrdered(skill, ['## Step 3.5: Diff scans', '{{GATE_SCAN_BLOCK}}', '## Step 3.6:',
    '## Step 4: Prepare QA', '### Step 5c:', 'review-gate-disposition',
    'A) Restore the gate', 'B) Keep — justified', 'C) Keep — other reason', 'D) Leave open for a later human',
    '### Step 5d:', '## Step 5.8:'], 'review skill');
  expect(skill.match(/\{\{GATE_SCAN_BLOCK\}\}/g)).toHaveLength(1);
  const ask = compact(between(skill, '### Step 5c:', '### Step 5d:'));
  expect(ask).toContain('<gstack-qid:review-gate-disposition>');
  expectMentions(ask, [
    ['spawned', 'headless', 'd', 'recommended'],
    ['auto-chosen', 'never', 'disposition'],
  ], 'Step 5c gate question');
  for (const action of ['`restored`', '`kept`', '`open`']) expect(ask).toContain(action);
});

test('review persists gate identity fields, counts open findings and reports one Gate edits line', () => {
  const record = compact(between(skill, '### 2. Fill the record', '### Report the final review'));
  expectTokens(record, ['`gate`', '`gate_id`', '`reason`', '`kept`', '`restored`', '`open`', '`actor`', 'gstack-session-kind'], 'review record');
  expectMentions(record, [
    ['never', 'hunk text'],
    ['`open`', 'count', '`issues_found`'],
    ['logger', 'stamps', '`actor`'],
  ], 'review record');
  const report = compact(between(skill, '### Report the final review', '{{LEARNINGS_LOG}}'));
  expectOrdered(report, ['`Gate edits: none detected (', '`Gate edits: N listed, M read, K findings —', '`Gate edits: partial (', '`Gate edits: UNAVAILABLE —'], 'final report');
  expectMentions(report, [['unavailable', 'never', 'none detected']], 'final report');
});

test('review suppressions allow a clean result and skip common false positives but never suppress missing validation or a missing await', () => {
  const suppressions = between(readFileSync(join(root, 'review/checklist.md'), 'utf8'), '## Suppressions');
  expectMentions(compact(suppressions), [['zero findings', 'valid']], 'suppressions');
  expectTokens(suppressions, ['"Function too long"', '"Possible null dereference"', '"N+1 query"', '"Hardcoded value"', '`Math.random()`'], 'suppressions');
  expectAbsent(suppressions, [/missing input validation/i, /missing await/i], 'suppressions');
});

test('judged repeat-pass QA reruns and unresolved record actions each have one rule (paid screen 40617200857)', () => {
  // Every sample of the red panel and its rerun named one of these: "post-expiry smoke rechecks are not-run" vs
  // Step 5.8's rerun of superseded probes, materialize's once-per-PROBE_DIR limit vs reruns into the same report,
  // and no record action for an unresolved non-gate defect (an unanswered question or an unproven repair).
  // fails_when=the rerun stops being revalidation, materialize may run per pass, or such a defect has no action.
  const flat = skill.replace(/\s+/g, ' ');
  const repeat = flat.slice(flat.indexOf('2. On a repeat, execute Steps 3–5 in order.'), flat.indexOf('3. **Verify completed actions.**'));
  expect(repeat).toContain('These reruns are revalidation, so they run even after smoke expiry; keep the PROBE_DIR. Earlier provisional sections link checkpoints; only the final pass runs its once-only `materialize`.');
  expect(repeat.indexOf('rerun each probe the verdict relies on')).toBeLessThan(repeat.indexOf('These reruns are revalidation'));
  const actions = flat.slice(flat.indexOf('Actions: `auto-fixed` (Step 5b)'), flat.indexOf('Advice is never `auto-fixed`'));
  expect(actions).toContain('`fixed` (approved **and completed** in Step 5d)');
  expect(actions).toContain('`skipped` (explicit Skip in Step 5c), `open` (any other defect, e.g. unanswered).');
  expect(flat).toContain('Do not record an unanswered question as skipped');
});
