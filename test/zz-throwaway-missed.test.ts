import { expect, test } from 'bun:test';

test('THROWAWAY: fails on purpose, the recorder should report this file as a miss', () => {
  expect(1).toBe(2);
});
