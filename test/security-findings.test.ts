/**
 * lib/security-findings.ts: isSecurityFinding and securityFingerprints must classify a
 * fingerprint the same way, so a ruled four-part finding prints redacted and a receipt
 * body carrying the redacted line passes (#5524).
 */
import { describe, expect, test } from 'bun:test';
import { isSecurityFinding, securityFingerprints } from '../lib/security-findings';

describe('isSecurityFinding', () => {
  test('a three-part path:line:category fingerprint reads its category', () => {
    expect(isSecurityFinding('docs/x.md:12:cross-cutting')).toBe(true);
    expect(isSecurityFinding('src/a.ts:3:notes')).toBe(false);
  });

  test('a four-part fingerprint is security class when a security category sits in it (#5524)', () => {
    expect(isSecurityFinding('docs/x.md:12:cross-cutting:outside-voice#1')).toBe(true);
    expect(isSecurityFinding('docs/x.md:12:secret:outside-voice#2')).toBe(true);
    expect(isSecurityFinding('docs/x.md:12:notes:outside-voice#1')).toBe(false);
  });

  test('a finding object classifies by category, specialist or fingerprint', () => {
    expect(isSecurityFinding({ fingerprint: 'docs/x.md:12:notes', category: 'red-team' })).toBe(true);
    expect(isSecurityFinding({ fingerprint: 'docs/x.md:12:notes', specialist: 'secret' })).toBe(true);
    expect(isSecurityFinding({ fingerprint: 'docs/x.md:12:notes', category: 'notes' })).toBe(false);
  });
});

describe('securityFingerprints', () => {
  test('finds the security fingerprint inside a four-part one', () => {
    expect(securityFingerprints('Ruled note: docs/x.md:12:cross-cutting:outside-voice#1 — kept.'))
      .toEqual(['docs/x.md:12:cross-cutting']);
  });

  test('ignores non-security categories and word continuations', () => {
    expect(securityFingerprints('see docs/x.md:12:notes and docs/x.md:12:cross-cutting-notes')).toEqual([]);
  });
});
