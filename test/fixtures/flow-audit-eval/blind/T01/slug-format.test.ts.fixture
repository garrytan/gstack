import { describe, expect, test } from 'bun:test';
import { formatSlug } from './slug-format';

describe('formatSlug', () => {
  test('normalizes accents, punctuation, and case', () => {
    expect(formatSlug('Café & Crème — 2026!')).toBe('cafe-creme-2026');
  });
  test('uses fallback on empty or symbol-only input', () => {
    expect(formatSlug('   !!!   ', { fallback: 'untitled' })).toBe('untitled');
  });
  test('truncates cleanly without trailing hyphens', () => {
    expect(formatSlug('hello world example', { maxLength: 6 })).toBe('hello');
  });
  test('rejects non-positive maxLength', () => {
    expect(() => formatSlug('abc', { maxLength: 0 })).toThrow(RangeError);
  });
});
