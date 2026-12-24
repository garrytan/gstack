/**
 * gstack-ship-budget calls --run|--record (GST-1585, GSTA-330 H1): a Capy /ship helper cannot read its own
 * transcript, so every helper reported CALLS: unavailable. The gstack-ship-* bins and the review pass loader
 * now append one row each to the state root's call log, and calls rebuilds the helper's calls from those rows
 * (no added call): phase programs, pass polls, section reads, and the keep-alives that fill the time between.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { countLoggedCalls, type CallRow } from '../lib/ship-call-log';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-call-log-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const at = (s: string) => `2026-11-06T${s}Z`;
const row = (t: string, bin: string, sub: string, ms = 200, extra: Partial<CallRow> = {}): CallRow => ({ v: 1, bin, sub, start: at(t), ms, exit: 0, ...extra });

describe('countLoggedCalls', () => {

  test('a program whose note comes more than 5 s after its last command is still one call', () => {
    const c = countLoggedCalls([row('11:00:00.000', 'gstack-ship-preflight', '', 1000), row('11:02:30.000', 'gstack-ship-budget', 'note', 200, { step: '5' })]);
    expect(c).toMatchObject({ calls: 1, phase: 1, other: 0 });
  });
});
