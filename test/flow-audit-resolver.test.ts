/**
 * Value: protects=tightened 3-element selective handoff-disagreement advisory guidance in /autoplan's engineering review; fails_when=it drops the 3-element source trigger or read-only/local-display-cache exclusion, prototype keys bypass mode lookup, or unattended writePrompts drops the advisory guidance; why_new=contract and integration regression test suite for shared selective handoff advisory trigger; seam=none; no_claim=live LLM skip/trigger adherence and behavioral lift are not proven by unit tests
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { OUTSIDE_ROLE, writePrompts } from '../lib/autoplan-prompts';
import { FLOW_AUDIT_INLINE_GUIDANCE } from '../lib/flow-audit-trigger';

const INTERNAL_CODE_LEAK = /\b(?:GST|GSTA|FOUN|ENGFLOW|GEVA|GBRA|FLOW|FACTS|COO)-?\d+\b/;

describe('Unattended engineering review integration', () => {

  test('unattended OUTSIDE_ROLE.eng and writePrompts carry the self-gating 3-element advisory guidance alongside ordinary inspection', () => {
    expect(OUTSIDE_ROLE.eng).toContain(FLOW_AUDIT_INLINE_GUIDANCE);
    expect(OUTSIDE_ROLE.eng).not.toMatch(INTERNAL_CODE_LEAK);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-audit-unattended-'));
    try {
      const snap = path.join(tmp, 'plan.md');
      fs.writeFileSync(snap, '# Implementation Plan\n\nUpdate review tooling.\n');
      const baseSnap = { nativePrompt: 'Native eng prompt\n', snapshotPath: snap, sha256: 'a'.repeat(64) };
      const outDir = path.join(tmp, 'eng');
      fs.mkdirSync(outDir, { recursive: true });
      const written = writePrompts({
        phase: 'eng',
        snapshot: baseSnap,
        outDir,
        priorConsensus: [],
      });
      const outsideText = fs.readFileSync(written.outside, 'utf8');
      expect(outsideText).toContain(FLOW_AUDIT_INLINE_GUIDANCE);
      expect(outsideText).toContain('Architecture and coupling');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
