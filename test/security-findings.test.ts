import { describe, expect, test } from 'bun:test';
import { buildRow } from '../lib/approval-record';
import { isRedTeamOnlyFinding, ruledNoteRow, ruledNotes, ruledNoteSource, ruledNoteText, type RuledNote } from '../lib/ruled-notes';
import {
  isSecurityFinding,
  opaqueFindingId,
  REDACTED_FINDING,
  REDACTED_REASON,
  SECURITY_CATEGORIES,
  securityFingerprints,
} from '../lib/security-findings';

// Value: protects=isSecurityFinding and securityFingerprints agree on multi-segment fingerprints (#5524);
//   fails_when=a four-part reviewer-tagged fingerprint like docs/x.md:12:cross-cutting:outside-voice#1 is
//   printed unredacted by rulings yet rejected as a leaked security fingerprint by receipt write;
//   seam=lib/security-findings.ts
describe('isSecurityFinding', () => {
  test('classifies standard three-part and lineless security fingerprints', () => {
    for (const cat of SECURITY_CATEGORIES) {
      expect(isSecurityFinding(`src/net/retry.ts:42:${cat}`)).toBe(true);
      expect(isSecurityFinding(`src/net/retry.ts::${cat}`)).toBe(true);
      expect(isSecurityFinding(`src/net/retry.ts:42:${cat.toUpperCase()}`)).toBe(true);
    }
    expect(isSecurityFinding('src/net/retry.ts:42:naming')).toBe(false);
    expect(isSecurityFinding('src/net/retry.ts::docs')).toBe(false);
  });

  test('classifies multi-segment fingerprints containing a security category run (#5524)', () => {
    for (const cat of SECURITY_CATEGORIES) {
      expect(isSecurityFinding(`docs/x.md:12:${cat}:outside-voice#1`)).toBe(true);
      expect(isSecurityFinding(`docs/x.md::${cat}:outside-voice#1`)).toBe(true);
      expect(isSecurityFinding(`docs/x.md:12:${cat.toUpperCase()}:codex#2`)).toBe(true);
    }
    expect(isSecurityFinding('docs/x.md:12:notes:outside-voice#1')).toBe(false);
    expect(isSecurityFinding('docs/x.md:12:naming:codex#1')).toBe(false);
  });

  test('does not match partial prefixes, path segments, or bare category names', () => {
    expect(isSecurityFinding('docs/x.md:12:security-note')).toBe(false);
    expect(isSecurityFinding('docs/x.md:12:auth_check')).toBe(false);
    expect(isSecurityFinding('docs/x.md:12:secretly:outside-voice#1')).toBe(false);
    expect(isSecurityFinding('docs/x.md:12:cross-cutting-docs:outside-voice#1')).toBe(false);
    expect(isSecurityFinding('docs/security/x.md:12:naming')).toBe(false);
    expect(isSecurityFinding('docs/x.md:12:notes:security')).toBe(false);
    expect(isSecurityFinding(':12:security')).toBe(false);
    expect(isSecurityFinding('security')).toBe(false);
  });

  test('classifies object inputs by category, specialist, or fingerprint', () => {
    expect(isSecurityFinding({ category: 'security' })).toBe(true);
    expect(isSecurityFinding({ specialist: 'Red-Team' })).toBe(true);
    expect(isSecurityFinding({ fingerprint: 'docs/x.md:12:cross-cutting:outside-voice#1', category: 'notes' })).toBe(true);
    expect(isSecurityFinding({ fingerprint: 'docs/x.md:12:notes:outside-voice#1', category: 'notes', specialist: 'docs' })).toBe(false);
  });
});

describe('agreement between securityFingerprints and ruledNoteText (#5524)', () => {
  test('a four-part security fingerprint flagged by securityFingerprints is redacted by ruledNoteText', () => {
    const fp = 'docs/x.md:12:cross-cutting:outside-voice#1';
    expect(securityFingerprints(fp)).toEqual(['docs/x.md:12:cross-cutting']);
    expect(isSecurityFinding(fp)).toBe(true);
    const note: RuledNote = {
      finding: fp,
      head: 'c0ffee0000000000000000000000000000000001',
      by: 'Fixture Owner',
      reason: 'sensitive detail',
      at: '2026-12-17T00:00:00Z',
      approval: 'a-0123456789ab',
    };
    const rendered = ruledNoteText(note);
    expect(rendered).toContain(REDACTED_FINDING);
    expect(rendered).toContain(REDACTED_REASON);
    expect(rendered).not.toContain('docs/x.md');
    expect(rendered).not.toContain('sensitive detail');
    expect(securityFingerprints(rendered)).toEqual([]);
  });

  test('--not-security never unredacts multi-segment security findings ending in :red-team or :cross-cutting', () => {
    const head = 'c0ffee0000000000000000000000000000000001';
    expect(isRedTeamOnlyFinding('src/x.ts:1:red-team')).toBe(true);
    expect(isRedTeamOnlyFinding('src/x.ts:1:cross-cutting')).toBe(true);
    expect(isRedTeamOnlyFinding('docs/x.md:12:notes:red-team')).toBe(false);

    for (const fp of [
      'lib/auth.ts:42:security:red-team',
      'lib/auth.ts:42:security:cross-cutting',
      'lib/auth.ts:42:auth:red-team',
      'lib/auth.ts:42:secret:cross-cutting',
      'docs/x.md:12:cross-cutting:red-team',
    ]) {
      expect([fp, isRedTeamOnlyFinding(fp)]).toEqual([fp, false]);
      const row = buildRow({
        ...ruledNoteRow(fp, head, 'private exploit details'),
        words: 'ok',
        by: 'Fixture Owner',
        source: ruledNoteSource({ notSecurity: true }),
      }, 'main');
      if ('code' in row) throw new Error(row.message);
      const note = ruledNotes([row])[0]!;
      expect([fp, note.not_security]).toEqual([fp, undefined]);
      const rendered = ruledNoteText(note);
      expect([fp, securityFingerprints(rendered)]).toEqual([fp, []]);
      expect(rendered).toContain(REDACTED_FINDING);
      expect(rendered).not.toContain('private exploit details');
    }
  });

  test('opaqueFindingId stays deterministic and hides fingerprint text', () => {
    const id = opaqueFindingId('docs/x.md:12:cross-cutting:outside-voice#1', 'detail');
    expect(id).toMatch(/^sf-[0-9a-f]{12}$/);
    expect(id).toBe(opaqueFindingId('docs/x.md:12:cross-cutting:outside-voice#1', 'detail'));
    expect(id).not.toBe(opaqueFindingId('docs/x.md:12:cross-cutting:outside-voice#1', 'other'));
  });
});
