/**
 * Zero-loss replay for the security-first order: money, gate, auth and secret findings
 * surface from the red team in Pass 1, before the outside voice, Round 2 and REVIEW_STOPPED,
 * and an older targeted manifest or ledger still reads.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseHunks, scopeFindings } from '../lib/review-scope';
import { ROOT, manifest, spec } from './helpers/review-pass-harness';
const cleanups: string[] = [];
afterAll(() => {
  for (const d of cleanups) fs.rmSync(d, { recursive: true, force: true });
});

describe('Pass-1 security ordering (zero-loss replay)', () => {
  // Value: protects=buildManifest places targeted in specialists for normal full/scoped/fix-check passes, skips targeted on full --voices (avoiding Pass 1 duplication), and retains targeted in stage voices on NEXT: targeted and gate-class NEXT: voices; fails_when=targeted stays in voices on Pass 1, duplicates on full --voices, or drops from NEXT: voices / NEXT: targeted; seam=lib/review-pass.ts buildManifest + lib/review-scope.ts classifyFindings
  test('buildManifest maps targeted to specialists on full passes, skips on full --voices, keeps voices on NEXT: targeted and NEXT: voices, and Pass 1 targeted scope matches specialists', () => {
    const dispatches = [
      spec('testing'),
      { role: 'red-team' as const, name: 'red-team', effort: 'full' as const, exclude: [] },
      { role: 'adversarial-native' as const, name: 'adversarial', effort: 'full' as const, exclude: [] },
      { role: 'outside-voice' as const, name: 'outside-voice', effort: 'host' as const, exclude: [] },
      { role: 'targeted' as const, name: 'targeted', effort: 'full' as const, exclude: [] },
    ];
    const mergeBase = 'b'.repeat(40);

    const fullPass = manifest(dispatches, { next: 'full', targetedClasses: ['auth', 'secret'], mergeBase });
    expect(fullPass.readers.find(r => r.role === 'targeted')).toMatchObject({
      reader: 'targeted',
      stage: 'specialists',
      classes: ['auth', 'secret'],
      diff_base: mergeBase,
    });
    expect(fullPass.readers.find(r => r.role === 'adversarial-native')?.stage).toBe('voices');
    expect(fullPass.readers.find(r => r.role === 'outside-voice')?.stage).toBe('voices');

    const targetedOnly = manifest(
      [{ role: 'targeted', name: 'targeted', effort: 'full', exclude: [] }],
      { next: 'targeted', targetedClasses: ['money'], mergeBase },
    );
    expect(targetedOnly.readers).toHaveLength(1);
    expect(targetedOnly.readers[0]).toMatchObject({
      reader: 'targeted',
      stage: 'voices',
      classes: ['money'],
      diff_base: mergeBase,
    });

    // Normal Step 11 pass --voices on a full plan skips targeted (already ran in Pass 1 specialists).
    const fullVoices = manifest(dispatches, { next: 'full', voices: true, targetedClasses: ['gate'], mergeBase });
    expect(fullVoices.readers.map(r => [r.reader, r.stage])).toEqual([
      ['adversarial-native', 'voices'],
      ['outside-voice', 'voices'],
    ]);

    // Gate-class NEXT: voices (--voices) retains targeted in stage: 'voices' whenever planReview dispatches it (!targeted.ran).
    const nextVoices = manifest(dispatches, { next: 'voices', voices: true, targetedClasses: ['gate'], mergeBase });
    expect(nextVoices.readers.map(r => [r.reader, r.stage])).toEqual([
      ['adversarial-native', 'voices'],
      ['outside-voice', 'voices'],
      ['targeted', 'voices'],
    ]);

    // Targeted stays in AFTER_PASS_RAISERS so Step 11 (NEXT: voices / NEXT: targeted) below-floor findings at pass=1 remain 'note' while CRITICAL defects stay 'fix'.
    const diffHunks = parseHunks('+++ b/src/pay.ts\n@@ -8,0 +9,4 @@\n');
    const infoSample = [{ path: 'src/pay.ts', line: 10, severity: 'INFORMATIONAL', category: 'security', summary: 'missing cap check', raised_by: 'targeted' }];
    const critSample = [{ path: 'src/pay.ts', line: 10, severity: 'CRITICAL', category: 'security', summary: 'missing cap check', raised_by: 'targeted' }];
    expect(scopeFindings(infoSample, { policy: 'frozen', pass: 1, diffHunks, rangeHunks: null })[0].scope).toBe('note');
    expect(scopeFindings(critSample, { policy: 'frozen', pass: 1, diffHunks, rangeHunks: null })[0].scope).toBe('fix');
  });

  // Value: protects=/ship's sections dispatch the red team in Step 9 and the outside voice through pass --voices in Step 11, and never
  //   tell the agent to run the targeted reader; fails_when=either dispatch line goes, or a targeted dispatch comes back;
  //   seam=ship/sections/{review-army,adversarial}.md; no_claim=the agent following them (prose)
  test('ship sections dispatch the red team in Step 9 and only the outside voice through pass --voices', () => {
    const flat = (f: string) => fs.readFileSync(path.join(ROOT, 'ship/sections', f), 'utf8').replace(/\s+/g, ' ');
    const reviewArmy = flat('review-army.md'), adversarial = flat('adversarial.md');
    expect(reviewArmy).toContain('Red Team (on `DISPATCH: red-team`)');
    expect(adversarial).toContain('run the outside voice only on its `DISPATCH: outside-voice` line');
    expect(adversarial).toContain('run `pass --voices`');
    for (const text of [reviewArmy, adversarial]) for (const gone of ['DISPATCH: targeted', '--role targeted', '--targeted-ran', '--targeted-out']) expect(text).not.toContain(gone);
  });
});
