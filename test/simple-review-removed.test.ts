/**
 * Value: protects=an old call to the removed gstack-simple-review says what to use instead and is never read as a passed review;
 *   fails_when=it prints nothing, points nowhere, or exits 0; seam=none
 */
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';

test('every old command gets one plain line and the could-not-run code', () => {
  const bin = path.join(import.meta.dir, '..', 'bin', 'gstack-simple-review');
  for (const args of [[], ['plan', '--family', 'gpt'], ['status', '--public'], ['ship', '--repo', 'o/r', '--pr', '1']]) {
    const r = spawnSync('bash', [bin, ...args], { encoding: 'utf8', timeout: 30_000 });
    expect([r.status, r.stdout, r.stderr.trim().split('\n').length]).toEqual([2, '', 1]);
    expect(r.stderr).toMatch(/removed.*nothing was reviewed.*\/review.*\/gstack-ship/);
  }
});
