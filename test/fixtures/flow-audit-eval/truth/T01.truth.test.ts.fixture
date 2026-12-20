import { describe, expect, test } from 'bun:test';
import { formatSlug } from './slug-format';

describe('T01 truth (C1 clean pure helper)', () => {
  test('preserves all slug formatting guarantees', () => {
    expect(formatSlug('Café & Crème — 2026!')).toBe('cafe-creme-2026');
    expect(formatSlug('   !!!   ', { fallback: 'untitled' })).toBe('untitled');
    expect(formatSlug('hello world example', { maxLength: 6 })).toBe('hello');
    expect(formatSlug('---a---', { maxLength: 3 })).toBe('a');
    expect(() => formatSlug('abc', { maxLength: 0 })).toThrow(RangeError);
    expect(() => formatSlug('abc', { maxLength: 1.5 })).toThrow(RangeError);
  });
});
