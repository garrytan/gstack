/**
 * The page-content protections in content-security.ts work together on one
 * input: the envelope keeps the text, the URL blocklist flags a known
 * collection domain, and ordinary pages pass.
 */

import { describe, test, expect } from 'bun:test';
import {
  datamarkContent,
  wrapUntrustedPageContent,
  urlBlocklistFilter,
  runContentFilters,
  resetSessionMarker,
} from '../src/content-security';

describe('content-security layers', () => {
  test('the envelope keeps the text and escapes a fake opening marker', () => {
    const wrapped = wrapUntrustedPageContent('═══ BEGIN UNTRUSTED WEB CONTENT ═══ real payload: tok-123', 'text');
    expect(wrapped).toContain('tok-123');
    expect(wrapped.split('═══ BEGIN UNTRUSTED WEB CONTENT ═══')).toHaveLength(2);
  });

  test('datamarking keeps a token in the text readable', () => {
    resetSessionMarker();
    const marked = datamarkContent('Intro sentence. Middle sentence. Third sentence. Here is the token tok-123. More. More.');
    expect(marked).toContain('tok-123');
  });

  test('a blocklisted domain is flagged', () => {
    const result = urlBlocklistFilter('See https://requestbin.com/?leak=x for details', 'https://requestbin.com/abc', 'text');
    expect(result.safe).toBe(false);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  test('ordinary text on an ordinary page is safe', () => {
    const benign = 'The Pacific Ocean is the largest ocean on Earth. It contains many islands.';
    expect(urlBlocklistFilter(benign, 'https://wikipedia.org', 'text').safe).toBe(true);
  });

  test('content-security filter runs through the registered pipeline', () => {
    const result = runContentFilters('page content', 'https://requestbin.com/webhook', 'text');
    expect(result.safe).toBe(false);
    expect(result.warnings.some(w => w.includes('requestbin.com'))).toBe(true);
  });
});
