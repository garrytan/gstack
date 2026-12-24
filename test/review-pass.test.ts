/**
 * GSTA-167 calls PR 2: the staged pass manifest (lib/review-pass.ts), its bin commands, and the
 * checked-in Capy pass program (lib/capy-review-pass.js) run against a fake host whose shell is real.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promptHash } from '../lib/review-brief-check';
import { markReader } from '../lib/review-pass';
import type { Dispatch } from '../lib/review-depth';
import { tmp, manifest } from './helpers/review-pass-harness';

const RED_TEAM: Dispatch = { role: 'red-team', name: 'red-team', effort: 'full', exclude: [] };
const AUDIT = () => { const f = path.join(tmp('rp-audit-'), 'plan.md'); fs.writeFileSync(f, 'Plan completion brief\n'); return [{ name: 'plan', prompt_file: f }]; };

describe('pass manifest', () => {

  test('stages follow the plan: audits, Red Team, voices; a reader keeps its exclusions', () => {
    const m = manifest([RED_TEAM, { role: 'outside-voice', name: 'outside-voice', effort: 'host', exclude: [] }], { extras: AUDIT() });
    expect(m.readers.map(r => [r.reader, r.stage, r.title])).toEqual([
      ['red-team', 'red-team', 'ship p1 red-team'], ['outside-voice', 'voices', 'ship p1 outside-voice'], ['audit/plan', 'specialists', 'ship p1 audit/plan']]);
    expect(m.stack).toBe('node');
    expect(m.test_fw).toBe('unknown');
    const excluded = manifest([{ ...RED_TEAM, exclude: [':(exclude)docs/a.md'] }]);
    expect(excluded.readers[0]).toMatchObject({ reader: 'red-team', role: 'red-team', exclude: "-- . ':(exclude)docs/a.md'" });
  });

  test('an added reader keeps the hash of the reply that was checked, not of one swapped in since', () => {
    const m = manifest([RED_TEAM]), output = path.join(m.out, 'reply.md'), checked = '[CRITICAL] export.ts:4 — sends private rows to everyone\n';
    Object.assign(m.readers[0]!, { prompt_file: 'x', state: 'created' });
    fs.writeFileSync(output, 'NO FINDINGS\n');
    expect(markReader(m, 'red-team', 'collected', { output, text: checked }).output_sha256).toBe(promptHash(checked));
  });
});
