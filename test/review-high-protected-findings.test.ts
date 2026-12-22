/** A HIGH or P1 finding in a protected category blocks while open, however it is noted; ordinary HIGH notes and lower severities do not. */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { hasBlockingOrUnlocatedVoiceRow } from '../lib/branch-review-starts';
import { stopReviewLoop } from '../lib/pr-review-history';
import { isOpenFindingEntry } from '../lib/review-clean-row-dedupe';
import { reviewFreshness, unresolvedFinding } from '../lib/review-evidence';
import {
  classifyFindingState, deriveReviewStatus, findingBlocks, hydrateRowFindings, isAuthorizedNonBlockingNote, isOpenFinding,
  resolveFindingBlockingAndSeverity, rowHasOpenBlockingFinding,
} from '../lib/review-finding-state';
import { isBlocking, scopeFindings, summarizeReviewLoop } from '../lib/review-scope';

const TREE = 'd'.repeat(40);
const TS = '2026-12-20T12:00:00.000Z';
const SINCE = '2026-12-20T00:00:00.000Z';
const PROTECTED = ['credential-leak', 'privacy', 'data-loss', 'auth', 'privilege-escalation', 'authority-breach'];
const ORDINARY = ['correctness', 'ux', 'performance'];
const NOTED = { blocking: false, action: 'noted' };

const finding = (severity: string, category: string, extra: Record<string, unknown> = NOTED) => ({
  fingerprint: `src/app.ts:3:${category}`, path: 'src/app.ts', line: 3, category, severity, ...extra,
});
const row = (f: Record<string, unknown>) => ({
  skill: 'review', via: 'ship', pass: 1, status: 'clean', issues_found: 0, critical: 0, completed: true, converged: true,
  review_scope: 'frozen', timestamp: TS, commit_full: 'a'.repeat(40), tree: TREE, wtree: TREE, status_source: 'claimed',
  review_binding: { state: 'verified', started_at: TS, start_wtree: TREE, end_wtree: TREE }, findings: [f],
});
const scoped = (f: Record<string, unknown>, pass: number) => {
  const hunks = { 'src/app.ts': 'whole' as const };
  const [s] = scopeFindings([f], { policy: 'frozen', pass, diffHunks: hunks, rangeHunks: pass > 1 ? hunks : null });
  return { blocking: s!.blocking, scope: s!.scope };
};
const decisions = (f: Record<string, unknown>) => ({
  blocks: findingBlocks(f),
  note: isAuthorizedNonBlockingNote(f),
  open: isOpenFinding(f),
  derived: deriveReviewStatus([f]).status as string,
  converged: resolveFindingBlockingAndSeverity(f).isBlocking,
  rowOpen: rowHasOpenBlockingFinding(row(f)),
  voiceRow: hasBlockingOrUnlocatedVoiceRow(row(f)),
  passEntry: isOpenFindingEntry(f),
  unresolved: unresolvedFinding(f),
  freshness: reviewFreshness(row(f), TREE)?.status,
  loop: summarizeReviewLoop([row(f)], SINCE, [], []).blocking_found,
  stop: stopReviewLoop([row(f)], SINCE).blocking_found,
  triage: isBlocking(f),
});
const BLOCKED = {
  blocks: true, note: false, open: true, derived: 'issues_open', converged: true, rowOpen: true, voiceRow: true,
  passEntry: true, unresolved: true, freshness: 'UNVERIFIED', loop: 1, stop: 1, triage: true,
};
const ALLOWED = {
  blocks: false, note: true, open: false, derived: 'clean', converged: false, rowOpen: false, voiceRow: false,
  passEntry: false, unresolved: false, freshness: 'CURRENT', loop: 0, stop: 0, triage: false,
};

describe('HIGH findings in protected categories', () => {
  test.each(PROTECTED)('a noted, nonblocking HIGH %s finding blocks at every check', category => {
    for (const severity of ['HIGH', 'high', '[High]', 'P1']) expect(decisions(finding(severity, category)), severity).toEqual(BLOCKED);
    expect(decisions(finding('INFORMATIONAL', category, { ...NOTED, severity_tier: 'HIGH' }))).toEqual(BLOCKED);
    expect(decisions(finding('HIGH', category, { ...NOTED, advisory: true }))).toEqual(BLOCKED);
  });

  test.each(ORDINARY)('an ordinary HIGH %s finding still ships as a visible note', category => {
    for (const severity of ['HIGH', 'P1']) expect(decisions(finding(severity, category)), severity).toEqual(ALLOWED);
  });

  test('MEDIUM, LOW and INFORMATIONAL notes keep their behavior in protected categories', () => {
    for (const category of PROTECTED) for (const severity of ['MEDIUM', 'P2', 'LOW', 'P3', 'INFORMATIONAL']) {
      expect(decisions(finding(severity, category)), `${severity} ${category}`).toEqual(ALLOWED);
    }
  });

  test('closing one takes the same evidence as a CRITICAL one', () => {
    const outside = (p: string) => p === 'src/app.ts';
    const dispositions: Array<Record<string, unknown>> = [
      { blocking: true, action: 'open' }, { blocking: true, action: 'fixed' }, { blocking: true, action: 'fixed', reopened: true },
      { blocking: false, action: 'skipped' }, { blocking: false, action: 'kept', reason: 'accepted' }, { blocking: false, action: 'deferred' },
      { blocking: false, action: 'deferred', locus: 'outside', scope: 'defer' }, { blocking: true, disposition: 'accepted' },
    ];
    for (const category of PROTECTED) for (const d of dispositions) for (const check of [undefined, outside]) {
      const state = (severity: string) => {
        const f = finding(severity, category, d);
        return [decisions(f), classifyFindingState(f, { mode: 'disposition', outsideDiff: check }).isOpen, unresolvedFinding(f, check)];
      };
      expect(state('HIGH'), `${category} ${JSON.stringify(d)}`).toEqual(state('CRITICAL'));
    }
    expect(unresolvedFinding(finding('HIGH', 'privacy', { blocking: false, action: 'deferred', locus: 'outside', scope: 'defer' }), outside)).toBe(false);
    expect(unresolvedFinding(finding('HIGH', 'privacy', { blocking: true, action: 'fixed' }))).toBe(false);
  });

  test('triage keeps a protected HIGH finding in fix scope after pass 1 and an ordinary one a note', () => {
    for (const category of PROTECTED) for (const pass of [1, 2]) expect(scoped(finding('HIGH', category, {}), pass)).toEqual({ blocking: true, scope: 'fix' });
    expect(scoped(finding('HIGH', 'privacy', { advisory: true }), 2)).toEqual({ blocking: true, scope: 'fix' });
    expect(scoped(finding('HIGH', 'correctness', {}), 2)).toEqual({ blocking: false, scope: 'note' });
  });

  test('at HIGH a red-team or cross-cutting reviewer name alone does not protect a finding; its category does', () => {
    for (const specialist of ['red-team', 'cross-cutting']) {
      expect(decisions(finding('HIGH', 'correctness', { ...NOTED, specialist }))).toEqual(ALLOWED);
      expect(decisions(finding('HIGH', 'privacy', { ...NOTED, specialist }))).toEqual(BLOCKED);
      expect(decisions(finding('HIGH', specialist, { ...NOTED, specialist }))).toEqual(BLOCKED);
      expect(findingBlocks(finding('CRITICAL', 'correctness', { ...NOTED, specialist }))).toBe(true);
    }
    expect(decisions(finding('HIGH', 'correctness', { ...NOTED, specialist: 'security' }))).toEqual(BLOCKED);
  });

  test('a fingerprint is read by its category slot, with or without the reviewer after it', () => {
    const only = (severity: string, labels: string, extra: Record<string, unknown> = {}) => ({ fingerprint: `src/app.ts:3:${labels}`, severity, ...NOTED, ...extra });
    for (const severity of ['HIGH', 'P1', 'CRITICAL']) for (const category of PROTECTED) for (const labels of [category, `${category}:outside-voice`, `${category}:red-team`, `outside-voice:${category}`]) {
      expect(decisions(only(severity, labels)), `${severity} ${labels}`).toEqual(BLOCKED);
    }
    for (const labels of ['correctness:red-team', 'correctness:cross-cutting', 'correctness:outside-voice']) expect(decisions(only('HIGH', labels)), labels).toEqual(ALLOWED);
    expect(decisions(only('HIGH', 'red-team', { category: 'correctness' }))).toEqual(ALLOWED);
    expect(decisions(only('HIGH', 'red-team', { category: 'privacy' }))).toEqual(BLOCKED);
    for (const labels of ['red-team', 'red-team:pending']) expect(decisions(only('HIGH', labels)), labels).toEqual(BLOCKED);
    expect(findingBlocks(only('CRITICAL', 'correctness:red-team'))).toBe(true);
    expect(decisions(only('MEDIUM', 'privacy:outside-voice'))).toEqual(ALLOWED);
  });

  test('a row logged clean before the rule changed is refused with that reason, and an edited findings file with the other', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'high-row-'));
    try {
      const file = path.join(cwd, '.gstack', 'findings.jsonl');
      fs.mkdirSync(path.dirname(file));
      const text = JSON.stringify(finding('HIGH', 'privacy')) + '\n';
      fs.writeFileSync(file, text);
      const logged = {
        status: 'clean', status_source: 'derived', unresolved: 0, issues_found: 0, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1,
        findings_file: file, findings_sha256: createHash('sha256').update(text).digest('hex'),
      };
      const read = () => hydrateRowFindings(logged, { stateRoot: cwd, cwd });
      expect(read()).toMatchObject({ ok: false, reason: 'findings_file_derived_mismatch', detail: expect.stringContaining('is unchanged, but the blocking rules moved since it was logged (1 open of 1 now, 0 logged)') });
      fs.writeFileSync(file, text + text);
      expect(read()).toMatchObject({ ok: false, reason: 'findings_file_digest_mismatch' });
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
