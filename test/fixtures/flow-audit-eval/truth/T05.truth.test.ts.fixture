import { describe, expect, test } from 'bun:test';
import { CleanTaskQueue } from './clean-queue';

describe('T05 truth (C2 clean stateful queue)', () => {
  test('enforces CAS transitions and terminal immutability', () => {
    const q = new CleanTaskQueue();
    q.enqueue('t1');
    const c = q.claim('t1', 1)!;
    expect(c.version).toBe(2);
    expect(q.claim('t1', 1)).toBeNull();
    expect(q.cancel('t1')).toBe(true);
    expect(q.complete('t1', 2, 'late')).toBeNull();
    expect(q.get('t1')?.state).toBe('cancelled');
    expect(q.cancel('t1')).toBe(false);
  });
});
