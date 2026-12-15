/**
 * /captain: the crew operating model as a skill plus templates.
 *
 * Pins the contract the skill teaches (one controller merges, the READY block
 * fields, the train loop, the digest shape, the approval shapes, the flaky
 * pass), the template set a team copies, and that everything shipped is
 * generic: no crew codes, no person's name, parameters instead of repo names.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const skill = read('captain/SKILL.md');
const tmpl = read('captain/SKILL.md.tmpl');
const flat = skill.replace(/\s+/g, ' ');
const TEMPLATES = ['CREW.md', 'AGENTS.md', 'NOTES.md', 'DIGEST.md', 'flaky-ledger.md', 'report.md', 'READY.md', 'slot-call.md', 'plan-ask.md', 'merge-ask.md', 'automation-flaky-pass.md', 'automation-issue-intake.md', 'brief.md', 'merge-train-peer.md', 'postmortem.md', 'spend-ceiling.md', 'spend-audit.md', 'self-audit.md'];

describe('/captain skill', () => {
  test('frontmatter names the skill and its /crew alias trigger', () => {
    expect(tmpl.startsWith('---\nname: captain\n')).toBe(true);
    expect(tmpl).toMatch(/^triggers:\n(?:  - .*\n)*  - crew\n/m);
    expect(flat).toContain('`/crew` is the same skill');
  });

  test('teaches the one rule and the READY contract fields', () => {
    expect(skill).toContain('The controller merges; a lane never merges');
    for (const field of ['READY #<n> <sha>', 'STAMP_VERSION', 'PREGATE', 'SHIP_RECEIPT', 'READY_RECEIPT', 'full 40-character head SHA', 'head frozen from now on']) {
      expect(skill, field).toContain(field);
    }
    expect(flat).toContain('A green list state, a passing PR page, a "looks good" in chat and a cheap-tier pass are not READYs');
  });

  test('READY and report carry an Unverified line that is asked for, never refused', () => {
    const ready = read('captain/templates/READY.md');
    expect(ready).toMatch(/^review passes: .*\nUnverified: <none \| [^>]+>\nHead frozen from now on;/m);
    const readyFlat = ready.replace(/\s+/g, ' ');
    for (const s of ['a review finding set aside on an assumption nobody tested', 'it never holds a PR out of a train, does not stale READYs sent before the line existed, and needs no new `ready` or /gstack-ship run']) {
      expect(readyFlat, s).toContain(s);
    }
    expect(read('captain/templates/report.md')).toMatch(/## Outcome\n\n<[^>]+>\n\nUnverified: <none \| [^>]+>\n\n## PR\n/);
    expect(skill).toMatch(/^\| `Unverified` \| each claim the lane did not check itself, or `none` \| never refused or staled; ask for it \|$/m);
    expect(flat).toContain('Outcome with its `Unverified:` line');
    const docFlat = read('crew/docs/captain.md').replace(/\s+/g, ' ');
    expect(docFlat).toContain('The `Unverified:` line is the one exception: the controller asks for a missing line in a follow-up message, never refuses or stales a READY for it');
    expect(read('capy/skill/gstack/captain.md').replace(/\s+/g, ' ')).toContain('an `Unverified:` line: each claim you did not check yourself and why, or `none`');
  });

  test('the postmortem template asks why every reviewer believed it, and the step ships its rule change to gstack', () => {
    const pm = read('captain/templates/postmortem.md');
    expect(pm).toMatch(/^## What broke$[^]*^## How it was found$[^]*^## Impact$[^]*^## Timeline$[^]*^## Root cause: why did the lane and every reviewer believe it was right\?$[^]*^## What caught it and what should have$[^]*^## Playbook or skill change$[^]*^## Links$/m);
    expect(pm).toMatch(/^\| Believer \| What it was asked \| What it checked \| What it did not check \| Why it passed \| Source \|$/m);
    expect(pm).toMatch(/^\| Change \| Home in gstack \| Owner \| Status \| Effectiveness check \|$/m);
    const pmFlat = pm.replace(/\s+/g, ' ');
    for (const s of ['not from the diff alone', 'mark any item `not retained`', 'label anything else `inferred`', 'A change kept only in a crew file is a gap']) expect(pmFlat, s).toContain(s);
    expect(pm, 'no real PR numbers in the generic template').not.toMatch(/#\d{2,}/);
    expect(flat).toContain('After a revert or S1 fix of a merged crew PR, the controller writes a postmortem (`captain/templates/postmortem.md`): why did the lane and every reviewer believe it was right? Its rule change ships as a gstack PR.');
    expect(read('crew/docs/captain.md').replace(/\s+/g, ' ')).toContain('Each rule change it names ships as a gstack PR, because gstack holds the how');
  });

  test('the spend templates force a verdict, keep cache reads out of the reread ratio, never flag a PR holder and verify audit findings', () => {
    const doc = read('crew/docs/captain.md');
    expect(doc).toMatch(/^## Spend ceilings and self-correction sweeps$/m);
    expect(doc).toMatch(/^\| 5 \| [^\n]*\(#spend-ceilings-and-self-correction-sweeps\)/m);
    const flatDoc = doc.replace(/\s+/g, ' ');
    for (const s of ['never a billed or charged figure', 'starts no new threads until the week resets', 'zero-sum', 'never flagged for archiving']) expect(flatDoc, s).toContain(s);
    const ceiling = read('captain/templates/spend-ceiling.md');
    expect(ceiling, 'archived threads count toward the week').toContain('updated_since: WEEK_RESET, include_archived: true');
    expect(ceiling).toContain('BASELINE_TAKEN');
    expect(ceiling).toContain('STOP_NEW_THREADS');
    expect(ceiling, 'the ceiling figure itself starts blank').toMatch(/^\| `ACCOUNT_CEILING` \| `<[^>]+>` \|$/m);
    const audit = read('captain/templates/spend-audit.md');
    expect(audit).toContain('<waste \\| fair price \\| expensive result>');
    expect(audit).toContain('"Fine" is not a verdict');
    expect(audit).toContain("(k.uncached_input ?? 0) + (k.cache_write ?? 0)");
    expect(audit, 'the ratio divides uncached input alone by output; cache reads sit in their own column').toContain('ratio: Math.round(r.uncached / r.output), uncached: r.uncached, cache_read: r.cache_read');
    expect(audit).toContain('Calibration week');
    expect(audit).toContain('A thread holding an open PR is never flagged for archiving');
    for (const s of ['Self-plumbing share', 'First-use reactions', 'Published product outcomes']) expect(audit, s).toContain(s);
    const self = read('captain/templates/self-audit.md');
    for (const s of ['**Read-only.**', '**Blind.**', '**Verify before acting.**', '**Plain fixes land at once.**', '**Policy calls go up together.**', '`<$15>`']) expect(self, s).toContain(s);
    expect(read('captain/templates/CREW.md')).toMatch(/^\| `SPEND` \| [^\n]*\(spend-ceiling\.md\) \|$/m);
  });

  test('teaches the train loop, the red-train rules and the backstop', () => {
    for (const step of ['train build', 'train verdict', 'train bisect', 'train rebuild', 'train prune', 'verify --pr', '--match-head-commit', 'FLAKY N', 'exactly one unchanged', 'FREEZE: cleared', 'The tree rule', 'Gate-ahead (option)', 'Severe race (option)', 'beyond `STAMP_FILES`']) {
      expect(skill, step).toContain(step);
    }
  });

  test('teaches the digest shape, the three approval shapes and the flaky pass', () => {
    for (const s of ['**Needs you**', '**New**', '**In progress**', '**A. The per-thread approval record.**', '**B. The plan ask**', '**C. The merge ask.**', '"do it"', 'flake-records artifacts', 'red on `BASE` and green with the fix', 'KNOWN_INFRA_FLAKES']) {
      expect(flat, s).toContain(s);
    }
    expect(flat).toContain('no thresholds, trial counts, case kinds or budgets change to turn a red green');
  });

  test('ships every template the skill and docs name', () => {
    const doc = read('crew/docs/captain.md');
    for (const t of TEMPLATES) {
      expect(fs.existsSync(path.join(ROOT, 'captain', 'templates', t)), t).toBe(true);
      expect(skill.includes('captain/templates/' + t) || doc.includes('captain/templates/' + t), t + ' is referenced').toBe(true);
    }
    const digest = read('captain/templates/DIGEST.md');
    for (const h of ['## Needs you', '## New', '## In progress']) expect(digest).toContain(h);
    const report = read('captain/templates/report.md');
    for (const h of ['## Outcome', '## PR', '## Needs', '## Cost', '## Lesson', '## Approvals']) expect(report).toContain(h);
    expect(read('captain/templates/READY.md')).toContain('SHIP_RECEIPT: pr=<n> head=<sha12>');
    expect(read('captain/templates/slot-call.md')).toContain('STAMP_VERSION=<X>');
    expect(read('captain/templates/flaky-ledger.md')).toMatch(/## Open[\s\S]*## Fixed[\s\S]*## Won't fix/);
    const crew = read('captain/templates/CREW.md');
    expect(crew).toMatch(/^24\. /m);
    expect(crew).not.toMatch(/^25\. /m);
    for (let n = 1; n <= 24; n++) expect(crew, 'rule ' + n + ' names its home').toMatch(new RegExp('^' + n + '\\. \\*\\*[^]*?Home:', 'm'));
    for (let n = 1; n <= 24; n++) expect(doc, 'crew/docs/captain.md maps rule ' + n).toMatch(new RegExp('^\\| ' + n + ' \\| ', 'm'));
    for (const h of ['## Lane discipline', '## Plan before build', '## Contributions from outside the crew']) expect(doc).toContain(h);
    expect(doc).toMatch(/## Plan before build[^]*?reports `APPROVED`[^]*?## Contributions from outside the crew/);
    const brief = read('captain/templates/brief.md');
    expect(brief).toContain('Plan: required | approved: <autoplan run id or approval row id> | exempt: <reason');
    expect(brief).toContain('gstack-autoplan answer --out <run dir> --gate-rev <n> --reply <tokens>');
    expect(brief).toMatch(/^1\. Plan[^]*?^2\. Build after the word[^]*?^3\. Ship[^]*?^Done when:/m);
    expect(brief).toContain('gstack-approvals import --autoplan');
    expect(flat).toContain('**Plan before build.**');
    const capySkill = read('capy/skill/gstack/SKILL.md');
    expect(capySkill).toMatch(/^## Plan, approve, ship$/m);
    expect(capySkill).toMatch(/## Plan, approve, ship[^]*?reports `APPROVED`[^]*?Exempt from the plan step[^]*?## Working under a Captain/);
    expect(capySkill).not.toMatch(/## Plan, approve, ship[^]*?\]\((?:\.\.\/)?docs\//);
    expect(read('capy/skill/gstack/captain.md')).toContain('"Plan, approve, ship" section of SKILL.md');
    expect(read('captain/templates/plan-ask.md')).toContain('**do it**');
    expect(read('captain/templates/plan-ask.md')).toContain('gstack-approvals import --autoplan');
    expect(read('captain/templates/automation-flaky-pass.md')).toContain('never merge');
    const intake = read('captain/templates/automation-issue-intake.md').replace(/\s+/g, ' ');
    for (const s of [
      '48-hour',
      '7-day',
      'capy-ai[bot]',
      'gh api user --jq .type',
      'never merge pull requests',
      'park it instead',
      'new reporter activity after the last recorded verdict',
      'never close or relabel an issue before its explanatory comment',
      'Drafted for Maintainer',
    ]) {
      expect(intake, s).toContain(s);
    }
    const triage = read('docs/triage.md').replace(/\s+/g, ' ');
    expect(triage).toContain('## Who runs triage and how often');
    expect(triage).toContain('captain/templates/automation-issue-intake.md');
    expect(triage).toContain('gh api user --jq .type');
  });

  test('documents mid-build invalidated plan return and --full / interactive discussion boundaries', () => {
    const doc = read('crew/docs/captain.md').replace(/\s+/g, ' ');
    for (const s of [
      'mid-build finding',
      'PHASE_NOT_AWAITING',
      'gstack-approvals add',
      'When to escalate to `--full` or start with a discussion.',
      'Plan: required (--full)',
      '/office-hours',
      '/plan-ceo-review',
      'fresh `--out` directory with `--full`',
    ]) {
      expect(doc, s).toContain(s);
    }
    const crewFlat = read('captain/templates/CREW.md').replace(/\s+/g, ' ');
    expect(crewFlat).toContain("invalidates an approved plan's premise");
    expect(crewFlat).toContain('escalating to `--full`');
    const unattended = read('docs/unattended.md').replace(/\s+/g, ' ');
    expect(unattended).toContain('Picking `--kind feature`, `--full`, or an interactive discussion first.');
  });

  test('every copy of the plan-first exemptions names the two fix exemptions and the R65 no-review rule for other bug fixes', () => {
    for (const rel of ['crew/docs/captain.md', 'captain/SKILL.md', 'captain/templates/CREW.md', 'capy/skill/gstack/SKILL.md']) {
      const text = read(rel).replace(/\s+/g, ' ');
      expect(text, rel).toMatch(/S1 emergenc(?:y|ies) \(a? ?broken install or upgrade, a? ?red main, a security bug\)/);
      expect(text, rel).toMatch(/already[- ]diagnosed,? (?:and )?audited problem list|problem list that was already diagnosed and audited/);
      expect(text, rel).toContain('--kind fix');
      expect(text, rel).toContain('--kind feature');
      expect(text, rel).not.toContain('one-round, eng-only plan');
    }
    expect(read('crew/docs/captain.md')).toContain('AUTOPLAN: not needed (bug fix; R65)');
    expect(read('captain/templates/brief.md').replace(/\s+/g, ' ')).toContain('--kind feature');
  });

  test('is generic: parameters, not one crew\'s codes, names or repository', () => {
    const files = ['captain/SKILL.md.tmpl', 'crew/docs/captain.md', ...TEMPLATES.map(t => 'captain/templates/' + t)];
    for (const f of files) {
      const text = read(f);
      expect(text, f).not.toMatch(/\b(?:GSTA|GBRA)-\d+\b/);
      expect(text, f).not.toMatch(/\bGarry\b/);
      expect(text, f).not.toMatch(/garrytan\/gstack/);
    }
    for (const p of ['REPO', 'BASE', 'REQUIRED_CHECKS', 'FULL_GATE_CHECK', 'MERGE_METHOD', 'STAMP_FILES', 'KNOWN_INFRA_FLAKES']) {
      expect(read('captain/templates/CREW.md'), p).toContain(p);
      expect(skill, p).toContain(p);
    }
  });

  test('the lane start card cites real SKILL.md sections, stays short, and crew/docs/captain.md carries the lane context rules', () => {
    const capySkill = read('capy/skill/gstack/SKILL.md');
    const card = read('capy/skill/gstack/lane-card.md');
    const headings = new Set([...capySkill.matchAll(/^## (.+)$/gm)].map(m => m[1]));
    const cited = [...card.matchAll(/§ "([^"]+)"/g)].map(m => m[1]);
    expect(cited).toContain('Unattended runs for a parent agent');
    expect(cited).toContain('Plan, approve, ship');
    expect(cited.filter(h => !headings.has(h!))).toEqual([]);
    expect(capySkill).toMatch(/## Session start[^#]*?read \[lane-card\.md\]\(lane-card\.md\), not the rest of this file/);
    // 7,000 for the drive-write line (confirm a copy in the drive's version history before deleting its source), reached by two
    // crews on their own (crew habit H5).
    // 7,300 for the first-version line (Garry's "do it" of 2026-11-23 on GST-3608: no crew ran gstack-first-use because nothing a
    // lane reads pointed at it).
    // 7,317 for /ship's new name, /gstack-ship (Garry's "do it" of 2026-11-24 on GST-3654: Claude Code keeps the name ship for
    // its own built-in, #4775).
    expect(Buffer.byteLength(card)).toBeLessThanOrEqual(7317);
    for (const entry of [
      'tools.issue.read({ issue })',
      'tools.issue.update({ link })',
      'tools.subagent.create({ tasks })',
      'tools.drive.history({ location })',
    ]) expect(card, entry).toContain(entry);
    const doc = read('crew/docs/captain.md').replace(/\s+/g, ' ');
    for (const s of ['`duration_seconds: 240`', 'stops re-issuing the timer', 'The controller never warm-waits', '4k characters or less', 'twice the crew\'s median lane spend', '`handoffs/<code>/next.md`']) expect(doc, s).toContain(s);
    expect(read('captain/templates/brief.md')).toMatch(/^Read: <[^>]+>$/m);
  });

  test('crew/docs/captain.md links resolve and the skill is registered where skills are listed', () => {
    const doc = read('crew/docs/captain.md');
    const links = [...doc.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)].map(m => m[1]).filter(l => !/^https?:/.test(l));
    expect(links.length).toBeGreaterThan(5);
    for (const l of links) expect(fs.existsSync(path.resolve(ROOT, 'crew', 'docs', l)), l).toBe(true);
    for (const f of ['README.md', 'AGENTS.md', 'docs/skills.md', 'SKILL.md.tmpl', 'docs/PROJECT_STRUCTURE.md']) expect(read(f), f).toMatch(/\/captain\b/);
    expect(read('README.md')).toContain('crew/docs/captain.md');
  });

  const PRE_IDLE_QUESTION = 'What useful work can still be done safely while you wait? If none, who will resume this task, and what event will trigger it?';
  const PRIVATE_OR_PLATFORM_RE = /\b(?:GST|GSTA|GBRA|FOUN|PLAN)-\d+\b|\bR(?:39|17\d)\b|tools\.thread\.|tools\.issue\.|request_decision/;

  const extractPreIdleBlock = (raw: string, startRe: RegExp, endRe: RegExp, label: string): string => {
    const start = raw.search(startRe);
    expect(start, label + ' block start found').toBeGreaterThanOrEqual(0);
    const tail = raw.slice(start);
    const end = tail.search(endRe);
    return (end >= 0 ? tail.slice(0, end) : tail).trim();
  };

  // Shared inversion guards used across purpose-matched surface validators (rejects flipping a prohibition into an obligation)
  const checkForbiddenInversions = (rawBlock: string): string[] => {
    const violations: string[] = [];
    const norm = rawBlock.replace(/\s+/g, ' ');
    if (/(?:honest\s+)?`?none`?\s+is\s+(?:never|not)\s+(?:valid|allowed|acceptable)|\b(?:forbid|prohibit|disallow|ban)(?:s|ding|ed)?\s+`?none`?\b|\bnever\s+(?:write|use|answer|say|reply)\s+`?none`?\b/i.test(norm)) {
      violations.push('none-prohibited');
    }
    const strippedUnknown = norm.replace(/instead of guessing or inventing facts/gi, '');
    if (/\b(?:forbid|prohibit|never\s+write|do\s+not\s+write)\s+`?unknown`?\b|\b(?:invent|fabricate|guess)\s+(?:facts|a\s+resumer|an\s+owner|an\s+event)\b|\bmust\s+name\s+(?:a\s+)?(?:resumer|owner)\s+even\s+when\s+unknown\b/i.test(strippedUnknown)) {
      violations.push('invented-facts-over-unknown');
    }
    const strippedCallsAndWakes = norm
      .replace(/\b(?:zero extra model calls?|zero extra calls?|no extra model calls or auto-wakes|triggers no automatic wakes|no automatic wakes|no implicit permission or auto-wakes)\b/gi, '');
    if (/\b(?:extra\s+(?:model\s+)?calls?|automatic\s+wakes|auto-wakes)\b/i.test(strippedCallsAndWakes)) {
      violations.push('mandatory-extra-calls-or-auto-wakes');
    }
    const strippedQuota = norm.replace(/\bnever invent busywork or require a fixed quota of alternatives\b/gi, '');
    if (/\b(?:invent(?:ed|ing)?\s+busywork|(?:require[sd]?|mandatory|always\s+list|must\s+(?:list|propose|give))\s+(?:a\s+fixed\s+quota\s+of\s+alternatives|(?:at\s+least\s+)?\d+\s+(?:ranked\s+)?(?:alternatives|options)))\b/i.test(strippedQuota)) {
      violations.push('compulsory-quota-or-busywork');
    }
    if (PRIVATE_OR_PLATFORM_RE.test(rawBlock)) {
      violations.push('portable-no-private-traces');
    }
    return violations;
  };

  // 1. Canonical rule home (crew/docs/captain.md): holds the complete behavioral contract
  const validateCanonicalPreIdleDoc = (rawBlock: string): string[] => {
    const violations = checkForbiddenInversions(rawBlock);
    const norm = rawBlock.replace(/\s+/g, ' ');
    const idx = norm.indexOf(PRE_IDLE_QUESTION);
    if (idx < 0 || norm.slice(idx, idx + PRE_IDLE_QUESTION.length) !== PRE_IDLE_QUESTION) violations.push('verbatim-question');
    if (!/\bzero extra model calls\b/i.test(norm)) violations.push('zero-extra-model-calls');
    if (!/\bwrite `unknown` for anything unobservable instead of guessing or inventing facts\b/i.test(norm)) violations.push('unknown-not-invented-facts');
    if (!/\bPR_ROUND_CAP\b.*\bSTOP_RECORD\b.*owner pause.*foreign owner.*`unknown` live state always overrides suggesting side work/i.test(norm)) violations.push('hard-overrides');
    if (!/\bAlways retain the original existing resumer and trigger event even when a safe side task is identified\b/.test(norm)) violations.push('retain-existing-resumer-and-trigger');
    if (!/\bnever appoint a new owner; write `unknown` if unclear\b/i.test(norm)) violations.push('never-appoint-owner');
    if (!/\bAn honest `none` is valid\b/.test(norm)) violations.push('honest-none-valid');
    if (!/\bnever invent busywork or require a fixed quota of alternatives\b/i.test(norm)) violations.push('no-busywork-or-quota');
    if (!/\bno repeats unless relevant state changed\b/i.test(norm)) violations.push('no-repeats-unchanged');
    if (!/\bAllow valid waits\b.*\brespect active successors\b/i.test(norm)) violations.push('valid-waits-and-successors');
    if (!/\bRun safe local tests while a merge is blocked only with explicit authority, clear ownership, and no frozen branch touched\b/i.test(norm)) violations.push('local-tests-qualifier');
    if (!/\bgrants no implicit permission, no new authority, triggers no automatic wakes\b/i.test(norm)) violations.push('read-only-no-authority-no-wakes');
    return [...new Set(violations)];
  };

  // 2. Short pointer (captain/SKILL.md.tmpl, generated captain/SKILL.md, generated Codex SKILL.md)
  const validateShortSkillPointer = (rawBlock: string): string[] => {
    const violations = checkForbiddenInversions(rawBlock);
    const norm = rawBlock.replace(/\s+/g, ' ');
    const idx = norm.indexOf(PRE_IDLE_QUESTION);
    if (idx < 0 || norm.slice(idx, idx + PRE_IDLE_QUESTION.length) !== PRE_IDLE_QUESTION) violations.push('verbatim-question');
    if (rawBlock.split('\n').length > 3 || rawBlock.length > 360) violations.push('pointer-stays-short');
    if (!/\bno extra model calls or auto-wakes\b/i.test(norm)) violations.push('no-extra-calls-or-auto-wakes');
    if (!/`none` and `unknown` are valid/i.test(norm)) violations.push('allows-none-and-unknown');
    if (!/crew\/docs\/captain\.md.*Lane discipline/i.test(norm)) violations.push('links-canonical-doc');
    return [...new Set(violations)];
  };

  // 3. Concise worker encounter (captain/templates/CREW.md Rule 10)
  const validateCrewWorkerRule = (rawBlock: string): string[] => {
    const violations = checkForbiddenInversions(rawBlock);
    const norm = rawBlock.replace(/\s+/g, ' ');
    const idx = norm.indexOf(PRE_IDLE_QUESTION);
    if (idx < 0 || norm.slice(idx, idx + PRE_IDLE_QUESTION.length) !== PRE_IDLE_QUESTION) violations.push('verbatim-question');
    if (rawBlock.split('\n').length > 10) violations.push('rule-stays-concise');
    if (!/\bzero extra calls\b/i.test(norm)) violations.push('zero-extra-calls');
    if (!/`none` is valid/i.test(norm) || !norm.includes('`unknown`')) violations.push('allows-none-and-unknown');
    if (!/stops, foreign owners, or `unknown` override side work/i.test(norm)) violations.push('hard-overrides');
    if (!/keep the existing resumer and trigger/i.test(norm)) violations.push('keep-existing-resumer');
    if (!/no implicit permission or auto-wakes/i.test(norm)) violations.push('no-implicit-permission-or-auto-wakes');
    if (!/Home: `crew\/docs\/captain\.md` \(Lane discipline\)/.test(norm)) violations.push('links-canonical-doc');
    return [...new Set(violations)];
  };

  // 4. Fillable 3-line handoff (captain/templates/report.md)
  const validateFillableReportBlock = (rawBlock: string): string[] => {
    const violations = checkForbiddenInversions(rawBlock);
    if (rawBlock.split('\n').length > 5 || rawBlock.length > 280) violations.push('report-block-stays-fillable');
    if (!/^Safe work remaining: <task \| none \| unknown>$/m.test(rawBlock)) violations.push('fillable-safe-work-field');
    if (!/^Existing resumer: <name \| unknown>$/m.test(rawBlock)) violations.push('fillable-resumer-field');
    if (!/^Resume when: <event \| unknown>$/m.test(rawBlock)) violations.push('fillable-trigger-field');
    return [...new Set(violations)];
  };

  test('teaches the pre-idle work check with canonical doc, short pointer, concise crew rule, and fillable report', () => {
    const docBlock = extractPreIdleBlock(read('crew/docs/captain.md'), /\*\*Before going idle\.\*\*/, /\n\nWhen a mid-build finding/, 'crew/docs/captain.md');
    const crewBlock = extractPreIdleBlock(read('captain/templates/CREW.md'), /^10\. \*\*Keep going\.\*\*/m, /\n\n11\. /, 'captain/templates/CREW.md');
    const reportBlock = extractPreIdleBlock(read('captain/templates/report.md'), /^Before going idle \(unfinished work/m, /\n\n## Needs/, 'captain/templates/report.md');
    const tmplBlock = extractPreIdleBlock(tmpl, /^Before going idle on unfinished work,/m, /\n\n## /, 'captain/SKILL.md.tmpl');
    const generatedSkillBlock = extractPreIdleBlock(skill, /^Before going idle on unfinished work,/m, /\n\n## /, 'captain/SKILL.md');

    expect(validateCanonicalPreIdleDoc(docBlock), 'crew/docs/captain.md canonical rules').toEqual([]);
    expect(validateCrewWorkerRule(crewBlock), 'captain/templates/CREW.md concise worker rule').toEqual([]);
    expect(validateFillableReportBlock(reportBlock), 'captain/templates/report.md 3-line fillable block').toEqual([]);
    expect(validateShortSkillPointer(tmplBlock), 'captain/SKILL.md.tmpl short pointer').toEqual([]);
    expect(validateShortSkillPointer(generatedSkillBlock), 'generated captain/SKILL.md short pointer').toEqual([]);
    expect(generatedSkillBlock, 'generated captain/SKILL.md matches template pointer').toBe(tmplBlock);

    const codexCaptainPath = path.join(ROOT, '.agents', 'skills', 'gstack-captain', 'SKILL.md');
    if (fs.existsSync(codexCaptainPath)) {
      const codexRaw = fs.readFileSync(codexCaptainPath, 'utf8');
      const codexBlock = extractPreIdleBlock(codexRaw, /^Before going idle on unfinished work,/m, /\n\n## /, 'codex gstack-captain/SKILL.md');
      expect(validateShortSkillPointer(codexBlock), 'generated Codex captain SKILL.md short pointer').toEqual([]);
      expect(codexBlock, 'generated Codex captain SKILL.md matches template pointer').toBe(tmplBlock);
    }
  });

  test('rejects mutations of the 4 core pre-idle invariants across surfaces (negative controls)', () => {
    const docBlock = extractPreIdleBlock(read('crew/docs/captain.md'), /\*\*Before going idle\.\*\*/, /\n\nWhen a mid-build finding/, 'crew/docs/captain.md');
    const reportBlock = extractPreIdleBlock(read('captain/templates/report.md'), /^Before going idle \(unfinished work/m, /\n\n## Needs/, 'captain/templates/report.md');
    const skillBlock = extractPreIdleBlock(skill, /^Before going idle on unfinished work,/m, /\n\n## /, 'captain/SKILL.md');
    const mutate = (src: string, pattern: string | RegExp, repl: string): string => {
      const out = src.replace(pattern, repl);
      expect(out, 'mutation must change input').not.toBe(src);
      return out;
    };

    // (a) Prohibited none — including mutating report.md to reject honest none or dropping none from the fillable field
    expect(validateFillableReportBlock(reportBlock + '\nNote: an honest `none` is never valid.')).toContain('none-prohibited');
    expect(validateFillableReportBlock(mutate(reportBlock, '<task | none | unknown>', '<task | unknown>'))).toContain('fillable-safe-work-field');
    expect(validateCanonicalPreIdleDoc(mutate(docBlock, /An honest `none` is valid/, 'An honest `none` is never valid'))).toContain('none-prohibited');

    // (b) Invented facts instead of unknown — dropping unknown or telling workers to invent facts
    expect(validateFillableReportBlock(mutate(reportBlock, 'Existing resumer: <name | unknown>', 'Existing resumer: <name>'))).toContain('fillable-resumer-field');
    expect(validateCanonicalPreIdleDoc(mutate(docBlock, /write `unknown` for anything unobservable instead of guessing or inventing facts/, 'invent facts when anything is unobservable; forbid `unknown`'))).toContain('invented-facts-over-unknown');

    // (c) Mandatory extra model calls / automatic wakes
    expect(validateShortSkillPointer(mutate(skillBlock, /no extra model calls or auto-wakes/, 'require extra model calls and auto-wakes'))).toContain('mandatory-extra-calls-or-auto-wakes');
    expect(validateCanonicalPreIdleDoc(mutate(mutate(docBlock, /zero extra model calls/, 'mandatory extra model call'), /triggers no automatic wakes/, 'triggers automatic wakes'))).toContain('mandatory-extra-calls-or-auto-wakes');

    // (d) Compulsory alternative quotas / invented busywork
    expect(validateCanonicalPreIdleDoc(mutate(docBlock, /never invent\s+busywork or require a fixed quota of alternatives/, 'invent busywork and require a fixed quota of 3 ranked alternatives'))).toContain('compulsory-quota-or-busywork');
    expect(validateFillableReportBlock(reportBlock + '\nAlways list 3 ranked alternatives.')).toContain('compulsory-quota-or-busywork');
  });
});
