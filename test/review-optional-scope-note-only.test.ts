/**
 * Regression suite for reconciling nit vs informational AUTO-FIX vs advisory ASK:
 * optional nits and [ADVISORY] suggestions stay note-only from Pass 1 on (never
 * auto-edited, never interactive ASK, never blockers, never Pass-2 triggers),
 * while real defects (such as broken save/reopen roundtrip data loss) stay blocking
 * and all reviewer briefs remain byte-identical.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { evaluateBlockerGate, type CandidateFinding } from '../lib/review-precision';
import { sectionTexts } from '../lib/review-brief';
import {
  CONCRETE_HARM_BAR,
  isBlocking,
  isOptionalNitCategory,
  OPTIONAL_NIT_CATEGORIES,
  parseHunks,
  renderDeferredSection,
  scopeFindings,
  scopeLine,
  type ScopedFinding,
} from '../lib/review-scope';
import { cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

const ROOT = path.resolve(import.meta.dir, '..');
const tempDirs: string[] = [];
const repos: FixtureRepo[] = [];

function makeTempRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-opt-scope-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  while (repos.length) cleanup(repos.pop()!);
});

describe('optional nits and advisory suggestions stay note-only while real defects stay blocking', () => {
  const DIFF = [
    'diff --git a/src/store.ts b/src/store.ts',
    'index 1..2 100644',
    '--- a/src/store.ts',
    '+++ b/src/store.ts',
    '@@ -1,6 +1,10 @@',
    '+export function saveDraft(id: string, body: string): string {',
    '+  const tmp = body.trim();',
    '+  writeFile(id, "");',
    '+  return tmp;',
    '+}',
  ].join('\n');

  test('every optional nit category and in-diff advisory is note-only from Pass 1 on under frozen and diff-plus-blocking', () => {
    const diff = parseHunks(DIFF);
    for (const category of OPTIONAL_NIT_CATEGORIES) {
      expect(isOptionalNitCategory(category)).toBe(true);
      expect(isOptionalNitCategory(' ' + category.toUpperCase().replace('-', '_') + ' ')).toBe(true);
      const finding = {
        fingerprint: 'src/store.ts:2:' + category,
        path: 'src/store.ts',
        line: 2,
        severity: 'INFORMATIONAL',
        category,
        summary: 'Optional ' + category + ' preference',
        raised_by: 'core',
      };
      for (const policy of ['frozen', 'diff-plus-blocking'] as const) {
        const [scoped] = scopeFindings([finding], { policy, pass: 1, diffHunks: diff, rangeHunks: null });
        expect(scoped!.locus).toBe('diff');
        expect(scoped!.blocking).toBe(false);
        expect(scoped!.scope).toBe('note');
      }
      const [allScoped] = scopeFindings([finding], { policy: 'all', pass: 1, diffHunks: diff, rangeHunks: null });
      expect(allScoped!.scope).toBe('fix');
    }

    const advisory = {
      fingerprint: 'src/store.ts:2:simplification',
      path: 'src/store.ts',
      line: 2,
      severity: 'INFORMATIONAL',
      advisory: true,
      category: 'simplification',
      summary: 'Optional wrapper simplification',
      raised_by: 'simplification',
    };
    const [frozenAdv] = scopeFindings([advisory], { policy: 'frozen', pass: 1, diffHunks: diff, rangeHunks: null });
    expect(frozenAdv).toMatchObject({ locus: 'diff', kind: 'advisory', blocking: false, scope: 'note' });
  });

  test('real save/reopen data-loss roundtrip defect stays blocking and fixed even if paired with optional nits or a nit-like category', () => {
    const diff = parseHunks(DIFF);
    const findings = [
      {
        fingerprint: 'src/store.ts:3:data-loss',
        path: 'src/store.ts',
        line: 3,
        severity: 'CRITICAL',
        category: 'data-loss',
        summary: 'saveDraft writes empty string instead of body, losing saved draft on reopen',
        raised_by: 'core',
      },
      {
        fingerprint: 'src/store.ts:3:refactor',
        path: 'src/store.ts',
        line: 3,
        severity: 'CRITICAL',
        category: 'refactor',
        summary: 'Refactor dropped persistence write, losing draft payload',
        raised_by: 'core',
      },
      {
        fingerprint: 'src/store.ts:2:naming',
        path: 'src/store.ts',
        line: 2,
        severity: 'INFORMATIONAL',
        category: 'naming',
        summary: 'Rename tmp to trimmedBody for preference',
        raised_by: 'core',
      },
      {
        fingerprint: 'src/store.ts:1:simplification',
        path: 'src/store.ts',
        line: 1,
        severity: 'INFORMATIONAL',
        advisory: true,
        category: 'simplification',
        summary: 'Consider extracting saveDraft helper',
        raised_by: 'simplification',
      },
    ];

    const scoped = scopeFindings(findings, { policy: 'frozen', pass: 1, diffHunks: diff, rangeHunks: null });
    expect(scoped.map(f => [f.fingerprint, f.blocking, f.scope])).toEqual([
      ['src/store.ts:3:data-loss', true, 'fix'],
      ['src/store.ts:3:refactor', true, 'fix'],
      ['src/store.ts:2:naming', false, 'note'],
      ['src/store.ts:1:simplification', false, 'note'],
    ]);
    expect(scopeLine('frozen', 1, scoped)).toBe('REVIEW_SCOPE: policy=frozen pass=1 findings=4 fix=2 defer=0 note=2 blocking=2');
    expect(isBlocking(findings[0]!)).toBe(true);
    expect(isBlocking(findings[2]!)).toBe(false);
    expect(isBlocking(findings[3]!)).toBe(false);

    const rendered = renderDeferredSection([], scoped.filter(f => f.scope === 'note'));
    expect(rendered).toContain('## Review notes');
    expect(rendered).toContain('`src/store.ts:2` Rename tmp to trimmedBody for preference');
    expect(rendered).toContain('[ADVISORY] `src/store.ts:1` Consider extracting saveDraft helper');
    expect(rendered).not.toContain('saveDraft writes empty string');
  });

  test('paired blocker-gate behavior: optional preference rewrite is non-blocking while save/reopen data loss stays keep_blocking', () => {
    const repo = makeTempRepo({
      'src/store.ts': [
        'export function saveDraft(id: string, body: string, write: (k: string, v: string) => void): string {',
        '  const tmp = body.trim();',
        '  write(id, "");',
        '  return tmp;',
        '}',
      ].join('\n'),
      'src/reopen.ts': [
        'export function reopenDraft(id: string, read: (k: string) => string): string {',
        '  return read(id);',
        '}',
      ].join('\n'),
    });

    const realDataLoss: CandidateFinding = {
      path: 'src/store.ts',
      line: 3,
      secondaryPaths: [{ path: 'src/reopen.ts', line: 2 }],
      severity: 'CRITICAL',
      blocking: true,
      confidence: 10,
      category: 'data-loss',
      specialist: 'core',
      summary: 'saveDraft persists empty string instead of body, so reopenDraft returns empty content and loses the saved draft.',
      quote: 'write(id, "");',
      trigger: 'User saves a non-empty draft and reopens it via reopenDraft(id, read).',
      executionTrace: 'saveDraft trims body into tmp -> writes "" to store -> reopenDraft reads "" -> user draft lost.',
      callerGuardChecked: true,
      fix: 'Persist tmp (or body) instead of "".',
    };
    const optionalPreference: CandidateFinding = {
      path: 'src/store.ts',
      line: 2,
      severity: 'INFORMATIONAL',
      blocking: false,
      advisory: true,
      confidence: 8,
      category: 'style',
      specialist: 'simplification',
      summary: 'Style nit: prefer renaming tmp variable to trimmedBody for readability preference.',
      quote: 'const tmp = body.trim();',
      trigger: 'Reading saveDraft source.',
      executionTrace: 'No runtime failure; optional naming preference only.',
      callerGuardChecked: true,
    };

    const realDecision = evaluateBlockerGate(realDataLoss, { repoRoot: repo });
    expect(realDecision.action).toBe('keep_blocking');
    expect(realDecision.blocking).toBe(true);
    expect(realDecision.severity).toBe('CRITICAL');

    const optDecision = evaluateBlockerGate(optionalPreference, { repoRoot: repo });
    expect(optDecision.blocking).toBe(false);
    expect(optDecision.reasons).toContain('advisory_finding');
  });

  test('reconciled skill surfaces agree that optional nits and [ADVISORY] suggestions are note-only while Gate Integrity and test_stub keep ASK gates', () => {
    const checklist = fs.readFileSync(path.join(ROOT, 'review/checklist.md'), 'utf8');
    const fullWorkflow = fs.readFileSync(path.join(ROOT, 'review/sections/full-workflow.md'), 'utf8');
    const reviewArmy = fs.readFileSync(path.join(ROOT, 'review/sections/review-army.md'), 'utf8');
    const shipArmy = fs.readFileSync(path.join(ROOT, 'ship/sections/review-army.md'), 'utf8');
    const reviewSkill = fs.readFileSync(path.join(ROOT, 'review/SKILL.md'), 'utf8');

    expect(checklist).toContain('optional nits and `[ADVISORY]` suggestions stay note-only');
    expect(checklist).toContain('**Gate findings are ASK, never AUTO-FIX.**');
    expect(checklist).not.toContain('All findings get action via Fix-First Review');
    expect(checklist).not.toContain('Informational findings default toward AUTO-FIX');

    expect(fullWorkflow).toContain('note-only in Fix-First');
    expect(fullWorkflow).toContain('**Advisory & nit override:** After severity validation, `advisory:true` and optional nits are note-only.');
    expect(fullWorkflow).toContain('Structured approval does not waive advisory note-only bounds or `test_stub` ASK gates.');
    expect(fullWorkflow).not.toContain('ASK-only in Fix-First');
    expect(fullWorkflow).not.toContain('`advisory:true` is ASK-only');

    expect(reviewArmy).toContain('Show them separately as note-only');
    expect(reviewArmy).not.toContain('ASK-only');

    expect(shipArmy).toContain('Show them separately as note-only');
    expect(shipArmy).toContain('Never auto-edit or open an interactive ASK for `scope: note` items');
    expect(shipArmy).not.toContain('ASK-only');

    expect(reviewSkill).toContain('note-only/no edit/ASK');
    expect(reviewSkill).not.toContain('ASK-only');
  });

  test('concrete-harm bar renders inside all four existing reviewer briefs, lead judgment, checklist, and policy without adding a new form or dropping any seat', () => {
    const briefs = sectionTexts(ROOT);
    for (const seat of ['specialist', 'redTeam', 'native', 'outside'] as const) {
      expect(briefs[seat]).toContain(CONCRETE_HARM_BAR);
    }

    const checklist = fs.readFileSync(path.join(ROOT, 'review/checklist.md'), 'utf8');
    const fullWorkflow = fs.readFileSync(path.join(ROOT, 'review/sections/full-workflow.md'), 'utf8');
    const reviewArmy = fs.readFileSync(path.join(ROOT, 'review/sections/review-army.md'), 'utf8');
    const edgeCaseAudit = fs.readFileSync(path.join(ROOT, 'review/sections/edge-case-audit.md'), 'utf8');
    const shipArmy = fs.readFileSync(path.join(ROOT, 'ship/sections/review-army.md'), 'utf8');
    const shipAdversarial = fs.readFileSync(path.join(ROOT, 'ship/sections/adversarial.md'), 'utf8');
    const reviewPolicy = fs.readFileSync(path.join(ROOT, 'docs/review-policy.md'), 'utf8');

    expect(checklist.toLowerCase()).toContain(CONCRETE_HARM_BAR.toLowerCase());
    expect(reviewPolicy.replace(/\s+/g, ' ')).toContain(CONCRETE_HARM_BAR);
    for (const content of [fullWorkflow, reviewArmy, edgeCaseAudit, shipArmy, shipAdversarial]) {
      expect(content).toContain(CONCRETE_HARM_BAR);
    }
    // Verify Stage 4 lead judgment and light-reliability briefs carry the concrete-harm bar too
    expect(shipArmy.split(CONCRETE_HARM_BAR).length - 1).toBeGreaterThanOrEqual(4);
    expect(shipAdversarial.split(CONCRETE_HARM_BAR).length - 1).toBeGreaterThanOrEqual(4);
  });
});

describe.skipIf(process.platform === 'win32')('gstack-review-scope CLI note-only contract on Pass 1', () => {
  test('classify + render keeps in-diff optional nits and [ADVISORY] suggestions as note while fixing real defects', () => {
    const repo = makeFixtureRepo({ prefix: 'opt-scope-cli-' });
    repos.push(repo);
    const src = path.join(repo.work, 'src');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'store.ts'), 'export const save = (x: string) => x;\n');
    repo.git('add', '.');
    repo.git('commit', '-qm', 'seed');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-qb', 'feat');
    fs.writeFileSync(path.join(src, 'store.ts'), 'export const save = (x: string) => {\n  const tmp = x.trim();\n  return "";\n};\n');
    repo.git('commit', '-qam', 'update save');

    const findingsFile = path.join(repo.root, 'findings.json');
    fs.writeFileSync(findingsFile, JSON.stringify([
      { fingerprint: 'src/store.ts:3:data-loss', path: 'src/store.ts', line: 3, severity: 'CRITICAL', category: 'data-loss', summary: 'returns empty string instead of saved payload' },
      { fingerprint: 'src/store.ts:2:async-sync', path: 'src/store.ts', line: 2, severity: 'INFORMATIONAL', category: 'async-sync', summary: 'real in-diff informational defect' },
      { fingerprint: 'src/store.ts:2:naming', path: 'src/store.ts', line: 2, severity: 'INFORMATIONAL', category: 'naming', summary: 'optional rename preference' },
      { fingerprint: 'src/store.ts:1:simplification', path: 'src/store.ts', line: 1, severity: 'INFORMATIONAL', advisory: true, category: 'simplification', summary: 'optional inline refactor' },
    ]));

    const res = runBin(repo, 'gstack-review-scope', ['classify', '--base', 'main', '--pass', '1', '--findings', findingsFile, '--json']);
    expect(res.status, res.err).toBe(EXIT.ok);
    expect(res.err.trim()).toBe('REVIEW_SCOPE: policy=frozen pass=1 findings=4 fix=2 defer=0 note=2 blocking=1');
    const parsed = JSON.parse(res.out) as { findings: ScopedFinding[] };
    expect(parsed.findings.map(f => f.fingerprint + '=' + f.scope)).toEqual([
      'src/store.ts:3:data-loss=fix',
      'src/store.ts:2:async-sync=fix',
      'src/store.ts:2:naming=note',
      'src/store.ts:1:simplification=note',
    ]);

    const classifiedFile = path.join(repo.root, 'classified.json');
    const deferredFile = path.join(repo.root, 'deferred.json');
    fs.writeFileSync(classifiedFile, JSON.stringify(parsed.findings));
    const def = runBin(repo, 'gstack-review-scope', ['defer', '--findings', classifiedFile, '--out', deferredFile]);
    expect(def.status, def.err).toBe(EXIT.ok);
    const rendered = runBin(repo, 'gstack-review-scope', ['render', '--deferred', deferredFile, '--findings', classifiedFile]);
    expect(rendered.status, rendered.err).toBe(EXIT.ok);
    expect(rendered.out).toContain('## Review notes');
    expect(rendered.out).toContain('optional rename preference');
    expect(rendered.out).toContain('[ADVISORY]');
    expect(rendered.out).not.toContain('returns empty string');
  });
});
