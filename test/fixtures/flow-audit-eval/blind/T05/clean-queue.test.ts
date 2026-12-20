import { describe, expect, test } from 'bun:test';
import { CleanTaskQueue } from './clean-queue';

describe('CleanTaskQueue', () => {
  test('enforces single-owner CAS transitions and terminal immutability', () => {
    const q = new CleanTaskQueue();
    const created = q.enqueue('t1');
    expect(q.enqueue('t1').version).toBe(1);
    const claimed = q.claim('t1', 1);
    expect(claimed?.version).toBe(2);
    expect(q.claim('t1', 1)).toBeNull();
    expect(q.cancel('t1')).toBe(true);
    expect(q.complete('t1', 2, 'late')).toBeNull();
    expect(q.get('t1')?.state).toBe('cancelled');
    expect(q.cancel('t1')).toBe(false);
    expect(created.id).toBe('t1');
  });

  test('completes running task and rejects subsequent cancel', () => {
    const q = new CleanTaskQueue();
    q.enqueue('t2');
    const claimed = q.claim('t2', 1)!;
    const done = q.complete('t2', claimed.version, 'ok');
    expect(done?.state).toBe('done');
    expect(done?.result).toBe('ok');
    expect(q.cancel('t2')).toBe(false);
  });
});
