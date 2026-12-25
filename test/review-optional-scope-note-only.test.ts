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
import { evaluateBlockerGate, type CandidateFinding } from '../lib/review-precision';
import { CONCRETE_HARM_BAR } from '../lib/review-bar';
import { cleanup, type FixtureRepo } from './helpers/restamp-fixture';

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

  test('the skills keep advice and nits note-only, and a loosened check is always asked about', () => {
    const reviewSkill = fs.readFileSync(path.join(ROOT, 'review/SKILL.md'), 'utf8');
    expect(reviewSkill).toContain('style/naming/doc nits');
    expect(reviewSkill).toContain('**Worth a note, never blocking:**');
    expect(reviewSkill).not.toContain('ASK-only');
    expect(reviewSkill).toContain('An unjustified loosened check gets its own question (`<gstack-qid:review-gate-disposition>`, never auto-decided)');
  });

  test('both reviewer briefs, the merge step and the policy carry the concrete-harm bar', () => {
    const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\s+/g, ' ');
    for (const rel of ['docs/review-policy.md', 'review/sections/review-army.md', 'review/sections/edge-case-audit.md']) expect(read(rel), rel).toContain(CONCRETE_HARM_BAR);
  });
});
