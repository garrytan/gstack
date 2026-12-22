/**
 * #5743: an outside review that writes the severity after a finding id in its
 * heading — `### F1 — High · title`, `F1 (High): …`, `1. F1 — High — …` — was
 * classified `unverified` (REASON: untagged_review) although every finding
 * carried a severity, so the calling skill treated the run as missing outside
 * coverage. The fixtures mirror the issue's repro.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import type { OutsideGate } from '../lib/outside-review-result';

const ROOT = path.resolve(import.meta.dir, '..');
const LIB = path.join(ROOT, 'lib', 'outside-review-result.ts');
const FIX = path.join(ROOT, 'test', 'fixtures', 'outside-review-severity', 'codex-5743');
const cli = (gate: OutsideGate, name: string) =>
  spawnSync(process.execPath, [LIB, '--verdict', '--label', 'Codex outside review', gate, path.join(FIX, name)], { encoding: 'utf8', timeout: 10000 });

describe('#5743 severity after a finding id in the heading', () => {
  for (const [name, status, stdout] of [
    ['id-dash-high.txt', 3, 'VERDICT: findings\nFINDINGS: P1\n'],
    ['id-paren-high.txt', 3, 'VERDICT: findings\nFINDINGS: P1\n'],
    ['numbered-id-dash.txt', 3, 'VERDICT: findings\nFINDINGS: P1\n'],
  ] as const) {
    test(`${name}: exit ${status}`, () => {
      const r = cli('execution', name);
      expect([r.status, r.stdout]).toEqual([status, stdout]);
    });
  }
});
