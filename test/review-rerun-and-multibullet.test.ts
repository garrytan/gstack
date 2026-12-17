/**
 * Deterministic unit tests for:
 *   1. lib/review-stages.ts — matching fetch-quarantine rerun readers (<base>#<attempt>)
 *      against non-voided unsuffixed attempt evidence while failing closed on missing,
 *      voided, quarantined, or incomplete reruns.
 *   2. lib/review-ledger.ts — grouping multi-bullet findings (- **Classification:** FIXABLE
 *      with - Severity: Low and - Blocks: no) into one non-blocking row and safely
 *      self-healing already-written legacy-split ledgers without weakening any blocker
 *      or anti-forgery check.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promptHash } from '../lib/review-brief';
import {
  appendEvent,
  collect,
  judge,
  ledgerBlockers,
  parseFindings,
  parseReply,
  readJsonl,
  recordCancelled,
  recordJudgment,
  recordSent,
  statesNoBlocks,
  verify,
  type JudgedLine,
  type MergedLine,
} from '../lib/review-ledger';
import { writeManifest, type Manifest, type PassReader } from '../lib/review-pass';
import { evaluateReviewStages, evaluateRunStages, validateStagesForReceipt } from '../lib/review-stages';
import { quarantineStage } from '../lib/review-sweep';

const tmps: string[] = [];
afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function mkPassDir(name = 'p1-voices'): { root: string; dir: string; ledger: string; merged: string; manifestFile: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rerun-multi-'));
  tmps.push(root);
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'briefs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
  return {
    root,
    dir,
    ledger: path.join(dir, 'review-ledger.jsonl'),
    merged: path.join(dir, 'merged.jsonl'),
    manifestFile: path.join(dir, 'pass-manifest.json'),
  };
}

const TREE_A = `${'a'.repeat(40)} /workspace/sample-repo`;
const TREE_B = `${'b'.repeat(40)} /workspace/sample-repo`;

function makeManifest(dir: string, ledger: string, merged: string, readers: PassReader[]): Manifest {
  return {
    version: 1,
    pass: path.basename(dir),
    out: dir,
    ledger,
    merged,
    base: 'main',
    diff_base: 'c'.repeat(40),
    stack: 'node',
    test_fw: 'bun',
    learnings: null,
    checklist_root: dir,
    next: 'voices',
    plan_lines: ['REVIEW_CLASS: code', 'REVIEW_DEPTH: full reasons=runtime=25'],
    readers,
  };
}

function writeBriefAndRender(
  ledger: string,
  briefFile: string,
  reader: string,
  role: string,
  tree: string,
  pass: string,
  stage: string,
  body = `Brief for ${reader} on ${tree}\n`,
): { sha: string; body: string } {
  fs.writeFileSync(briefFile, body);
  const sha = promptHash(body);
  appendEvent(ledger, {
    event: 'rendered',
    reader,
    role,
    name: reader.includes('/') ? reader.split('/')[1]!.split('#')[0] : null,
    file: briefFile,
    sha256: sha,
    bytes: Buffer.byteLength(body),
    pass,
    stage,
    workdir: '/workspace/sample-repo',
    tree,
    verdict: 1,
  });
  return { sha, body };
}

function cleanNativeReply(tree: string, extraBody = ''): string {
  return [
    `REVIEWED_TREE: ${tree}`,
    'REVIEW_VERDICT: blocking=0',
    '',
    extraBody || 'Fixtures reviewed in summary mode only. No defects found.',
    '',
    'Recommendation: Ship as-is because no finding reaches the blocking floor.',
    '',
  ].join('\n');
}

function cleanOutsideReply(tree: string): string {
  return [
    `REVIEWED_TREE: ${tree}`,
    'REVIEW_VERDICT: blocking=0',
    '',
    'No production defects found in the branch diff.',
    '',
    'Recommendation: Ship as-is because all checked paths are sound.',
    '',
  ].join('\n');
}

function judgeAll(ledger: string, merged: string, dir: string, override?: (m: MergedLine) => JudgedLine): void {
  const lines = fs.existsSync(merged) ? readJsonl<MergedLine>(merged) : [];
  const judgedFile = path.join(dir, 'judged.jsonl');
  const judged: JudgedLine[] = lines.map(m => (override ? override(m) : { id: m.id, severity: m.label }));
  fs.writeFileSync(judgedFile, judged.map(j => JSON.stringify(j) + '\n').join(''));
  const res = recordJudgment(ledger, lines, judged, judgedFile, merged);
  expect(res.ok).toBe(true);
}

const FOUR_MULTIBULLET_LOW_NOTES = [
  '### 1. Boundary clamp on negative step delta',
  '- **Classification:** FIXABLE',
  '- **Location:** `src/sim/step.ts:42`',
  '- **Problem:** Negative delta values are passed directly into the accumulator.',
  '- **Impact:** Only reachable via synthetic negative test inputs; callers clamp upstream.',
  '- **Fix:** Clamp with `Math.max(0, delta)` before updating state.',
  '- Severity: Low',
  '- Blocks: no',
  '',
  '### 2. Redundant cache lookup on idle tick',
  '- **Classification:** FIXABLE',
  '- **Location:** `src/sim/cache.ts:88`',
  '- **Problem:** The snapshot cache is queried twice when tick count is zero.',
  '- **Impact:** Negligible overhead on empty ticks.',
  '- **Fix:** Reuse the first lookup result.',
  '- Severity: Low',
  '- Blocks: no',
  '',
  '### 3. Diagnostic message omits phase name',
  '- **Classification:** FIXABLE',
  '- **Location:** `src/sim/report.ts:115`',
  '- **Problem:** Warning log omits the phase identifier when skipping an empty batch.',
  '- **Impact:** Minor debuggability inconvenience only.',
  '- **Fix:** Include `phase` in the warning string.',
  '- Severity: Low',
  '- Blocks: no',
  '',
  '### 4. Unused helper export in math utility',
  '- **Classification:** FIXABLE',
  '- **Location:** `src/sim/math.ts:19`',
  '- **Problem:** `clampUnit` is exported even though only this module calls it.',
  '- **Impact:** None at runtime.',
  '- **Fix:** Remove the `export` keyword.',
  '- Severity: Low',
  '- Blocks: no',
].join('\n');

describe('Bug A: review-stages fetch-quarantine #N rerun reader lookup', () => {
  test('matches quarantined attempt 1 + clean unsuffixed attempt 2 for adversarial-native#2 and outside-voice#2', () => {
    const { dir, ledger, merged, manifestFile } = mkPassDir('p1-voices');
    const rNat: PassReader = { reader: 'adversarial-native', stage: 'voices', title: 'ship p1-voices adversarial-native', state: 'rendered', role: 'adversarial-native' };
    const rOut: PassReader = { reader: 'outside-voice', stage: 'voices', title: 'ship p1-voices outside-voice', state: 'rendered', role: 'outside-voice' };
    const m = makeManifest(dir, ledger, merged, [rNat, rOut]);

    const b1Nat = writeBriefAndRender(ledger, path.join(dir, 'briefs/adversarial-native.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
    const b1Out = writeBriefAndRender(ledger, path.join(dir, 'briefs/outside-voice.md'), 'outside-voice', 'outside-voice', TREE_A, 'p1-voices', 'voices');
    expect(recordSent(ledger, 'adversarial-native', b1Nat.body).ok).toBe(true);
    expect(recordSent(ledger, 'outside-voice', b1Out.body).ok).toBe(true);

    const out1Nat = path.join(dir, 'out/adversarial-native.txt');
    const out1Out = path.join(dir, 'out/outside-voice.txt');
    fs.writeFileSync(out1Nat, cleanNativeReply(TREE_A));
    fs.writeFileSync(out1Out, cleanOutsideReply(TREE_A));
    expect(collect(ledger, 'adversarial-native', fs.readFileSync(out1Nat, 'utf8'), merged, out1Nat).review).toBe(true);
    expect(collect(ledger, 'outside-voice', fs.readFileSync(out1Out, 'utf8'), merged, out1Out, undefined, undefined, true, { model: 'anthropic/claude-opus-5-5', provider: 'host-subagent', family: 'anthropic', native_family: 'google' }).review).toBe(true);
    rNat.output = out1Nat;
    rNat.state = 'collected';
    rOut.output = out1Out;
    rOut.state = 'collected';

    // Attempt 1 fetch violation -> quarantine + plan #2 reruns
    appendEvent(ledger, { event: 'fetch-sweep', pass: 'p1-voices', stage: 'voices', attempt: 1, verdict: 'violation', found: [{ path: '/tmp/fetched-repo', kind: 'repo', bytes: 10 }], readers: ['adversarial-native', 'outside-voice'] });
    const q = quarantineStage(m, 'voices', 1);
    expect(q.reruns.map(r => r.reader)).toEqual(['adversarial-native#2', 'outside-voice#2']);

    // Attempt 2 renders, sends, and collects under unsuffixed keys (matching review-pass/capy-review-pass)
    const r2Nat = m.readers.find(r => r.reader === 'adversarial-native#2')!;
    const r2Out = m.readers.find(r => r.reader === 'outside-voice#2')!;
    const b2Nat = writeBriefAndRender(ledger, path.join(dir, 'briefs/adversarial-native.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
    const b2Out = writeBriefAndRender(ledger, path.join(dir, 'briefs/outside-voice.md'), 'outside-voice', 'outside-voice', TREE_A, 'p1-voices', 'voices');
    r2Nat.sha256 = b2Nat.sha;
    r2Nat.state = 'collected';
    r2Out.sha256 = b2Out.sha;
    r2Out.state = 'collected';
    expect(recordSent(ledger, 'adversarial-native', b2Nat.body).ok).toBe(true);
    expect(recordSent(ledger, 'outside-voice', b2Out.body).ok).toBe(true);

    const out2Nat = path.join(dir, 'out/adversarial-native_2.txt');
    const out2Out = path.join(dir, 'out/outside-voice_2.txt');
    fs.writeFileSync(out2Nat, cleanNativeReply(TREE_A));
    fs.writeFileSync(out2Out, cleanOutsideReply(TREE_A));
    expect(collect(ledger, 'adversarial-native', fs.readFileSync(out2Nat, 'utf8'), merged, out2Nat).review).toBe(true);
    expect(collect(ledger, 'outside-voice', fs.readFileSync(out2Out, 'utf8'), merged, out2Out, undefined, undefined, true, { model: 'anthropic/claude-opus-5-5', provider: 'host-subagent', family: 'anthropic', native_family: 'google' }).review).toBe(true);
    appendEvent(ledger, { event: 'fetch-sweep', pass: 'p1-voices', stage: 'voices', attempt: 2, verdict: 'clean', found: [], readers: ['adversarial-native#2', 'outside-voice#2'] });
    judgeAll(ledger, merged, dir);
    writeManifest(manifestFile, m);

    expect(verify(ledger).clean).toBe(true);
    const report = evaluateReviewStages({ ledger, manifest: m, currentTree: TREE_A, workdirClean: true });
    expect(report.review_complete).toBe(true);
    expect(report.incomplete).toEqual([]);
    expect(report.stale).toEqual([]);
    expect(report.bound.map(s => s.reader).sort()).toEqual(['adversarial-native#2', 'outside-voice#2']);
    expect(validateStagesForReceipt({ stages: report, expectedTree: TREE_A, workdirClean: true })).toEqual({ ok: true });

    const runReport = evaluateRunStages({ ledgers: [ledger], currentTree: TREE_A, workdirClean: true });
    expect(runReport?.review_complete).toBe(true);
    expect(runReport?.incomplete).toEqual([]);
    expect(runReport?.bound.map(s => s.reader).sort()).toEqual(['adversarial-native#2', 'outside-voice#2']);
  });

  test('supports exact #2 ledger keys, sliced reruns (#1/2#2), cyber-retry reruns, and resumed attempt 2', () => {
    // 1. Exact #2 key in ledger is preferred
    const exactCase = mkPassDir('p1-voices');
    const mExact = makeManifest(exactCase.dir, exactCase.ledger, exactCase.merged, [
      { reader: 'adversarial-native', stage: 'voices', title: 'ship p1 adversarial-native', state: 'collected', role: 'adversarial-native', quarantined: { file: '/q', at: new Date().toISOString() }, superseded_by: 'adversarial-native#2' },
      { reader: 'adversarial-native#2', stage: 'voices', title: 'ship p1 adversarial-native#2', state: 'collected', role: 'adversarial-native', attempt: 2 },
    ]);
    const bExact = writeBriefAndRender(exactCase.ledger, path.join(exactCase.dir, 'briefs/nat2.md'), 'adversarial-native#2', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
    expect(recordSent(exactCase.ledger, 'adversarial-native#2', bExact.body).ok).toBe(true);
    const outExact = path.join(exactCase.dir, 'out/nat2.txt');
    fs.writeFileSync(outExact, cleanNativeReply(TREE_A));
    expect(collect(exactCase.ledger, 'adversarial-native#2', fs.readFileSync(outExact, 'utf8'), exactCase.merged, outExact).review).toBe(true);
    judgeAll(exactCase.ledger, exactCase.merged, exactCase.dir);
    const rExact = evaluateReviewStages({ ledger: exactCase.ledger, manifest: mExact, currentTree: TREE_A, workdirClean: true });
    expect(rExact.review_complete).toBe(true);
    expect(rExact.bound.map(s => s.reader)).toEqual(['adversarial-native#2']);

    // 2. Sliced reader (#1/2 -> #1/2#2) + cyber-retry reader (outside-voice/opus-read-only -> #2) + resumed attempt 2
    const combo = mkPassDir('p1');
    const rSlice: PassReader = { reader: 'specialist/security#1/2', stage: 'specialists', title: 'ship p1 specialist/security#1/2', state: 'collected', role: 'specialist', name: 'security', slice: { index: 1, total: 2, of: 'specialist/security', diff_base: 'c'.repeat(40), files: 1, kept: 1, bytes: 100, items: '', tests: '', exclude: '', keep: [], excerpt: [], base: { exclude: '', keep: [], excerpt: [] }, kept_sha256: '0'.repeat(64), files_sha256: '1'.repeat(64) } };
    const rRetry: PassReader = { reader: 'outside-voice/opus-read-only', stage: 'voices', title: 'ship p1 outside-voice/opus-read-only', state: 'collected', role: 'outside-voice', name: 'opus-read-only' };
    const mCombo = makeManifest(combo.dir, combo.ledger, combo.merged, [rSlice, rRetry]);

    const bs1 = writeBriefAndRender(combo.ledger, path.join(combo.dir, 'briefs/s1.md'), 'specialist/security#1/2', 'specialist', TREE_A, 'p1', 'specialists');
    expect(recordSent(combo.ledger, 'specialist/security#1/2', bs1.body).ok).toBe(true);
    const os1 = path.join(combo.dir, 'out/s1.txt');
    fs.writeFileSync(os1, `REVIEWED_TREE: ${TREE_A}\nREVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n`);
    expect(collect(combo.ledger, 'specialist/security#1/2', fs.readFileSync(os1, 'utf8'), combo.merged, os1).review).toBe(true);
    rSlice.output = os1;

    const br1 = writeBriefAndRender(combo.ledger, path.join(combo.dir, 'briefs/r1.md'), 'outside-voice/opus-read-only', 'outside-voice', TREE_A, 'p1', 'voices');
    expect(recordSent(combo.ledger, 'outside-voice/opus-read-only', br1.body).ok).toBe(true);
    const or1 = path.join(combo.dir, 'out/r1.txt');
    fs.writeFileSync(or1, cleanOutsideReply(TREE_A));
    expect(collect(combo.ledger, 'outside-voice/opus-read-only', fs.readFileSync(or1, 'utf8'), combo.merged, or1, undefined, undefined, true, { model: 'anthropic/claude-opus-5-5', provider: 'host-subagent', family: 'anthropic', native_family: 'google' }).review).toBe(true);
    rRetry.output = or1;

    appendEvent(combo.ledger, { event: 'fetch-sweep', pass: 'p1', stage: 'specialists', attempt: 1, verdict: 'violation', found: [], readers: ['specialist/security#1/2'] });
    quarantineStage(mCombo, 'specialists', 1);
    appendEvent(combo.ledger, { event: 'fetch-sweep', pass: 'p1', stage: 'voices', attempt: 1, verdict: 'violation', found: [], readers: ['outside-voice/opus-read-only'] });
    quarantineStage(mCombo, 'voices', 1);

    // Slice attempt 2: rendered, cancelled by stage-resume, then re-rendered & completed as episode 3
    writeBriefAndRender(combo.ledger, path.join(combo.dir, 'briefs/s2a.md'), 'specialist/security#1/2', 'specialist', TREE_A, 'p1', 'specialists');
    expect(recordCancelled(combo.ledger, 'specialist/security#1/2', 'stage-resume attempt=1').ok).toBe(true);
    const bs2b = writeBriefAndRender(combo.ledger, path.join(combo.dir, 'briefs/s2b.md'), 'specialist/security#1/2', 'specialist', TREE_A, 'p1', 'specialists');
    expect(recordSent(combo.ledger, 'specialist/security#1/2', bs2b.body).ok).toBe(true);
    const os2 = path.join(combo.dir, 'out/s2.txt');
    fs.writeFileSync(os2, `REVIEWED_TREE: ${TREE_A}\nREVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n`);
    expect(collect(combo.ledger, 'specialist/security#1/2', fs.readFileSync(os2, 'utf8'), combo.merged, os2).review).toBe(true);
    appendEvent(combo.ledger, { event: 'fetch-sweep', pass: 'p1', stage: 'specialists', attempt: 2, verdict: 'clean', found: [], readers: ['specialist/security#1/2#2'] });

    // Cyber-retry attempt 2
    const br2 = writeBriefAndRender(combo.ledger, path.join(combo.dir, 'briefs/r2.md'), 'outside-voice/opus-read-only', 'outside-voice', TREE_A, 'p1', 'voices');
    expect(recordSent(combo.ledger, 'outside-voice/opus-read-only', br2.body).ok).toBe(true);
    const or2 = path.join(combo.dir, 'out/r2.txt');
    fs.writeFileSync(or2, cleanOutsideReply(TREE_A));
    expect(collect(combo.ledger, 'outside-voice/opus-read-only', fs.readFileSync(or2, 'utf8'), combo.merged, or2, undefined, undefined, true, { model: 'anthropic/claude-opus-5-5', provider: 'host-subagent', family: 'anthropic', native_family: 'google' }).review).toBe(true);
    appendEvent(combo.ledger, { event: 'fetch-sweep', pass: 'p1', stage: 'voices', attempt: 2, verdict: 'clean', found: [], readers: ['outside-voice/opus-read-only#2'] });
    judgeAll(combo.ledger, combo.merged, combo.dir);

    const rCombo = evaluateReviewStages({ ledger: combo.ledger, manifest: mCombo, currentTree: TREE_A, workdirClean: true });
    expect(rCombo.review_complete).toBe(true);
    expect(rCombo.bound.map(s => s.reader).sort()).toEqual(['outside-voice/opus-read-only#2', 'specialist/security#1/2#2']);
  });

  test('negative control 1: voided/quarantined attempt 1 with unrendered attempt 2 fails closed as STAGE_INCOMPLETE', () => {
    // 1a. Attempt 1 quarantined via sweep, attempt 2 never rendered
    const c1 = mkPassDir('p1-voices');
    const r1: PassReader = { reader: 'adversarial-native', stage: 'voices', title: 'ship p1 adversarial-native', state: 'collected', role: 'adversarial-native' };
    const m1 = makeManifest(c1.dir, c1.ledger, c1.merged, [r1]);
    const b1 = writeBriefAndRender(c1.ledger, path.join(c1.dir, 'briefs/nat1.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
    expect(recordSent(c1.ledger, 'adversarial-native', b1.body).ok).toBe(true);
    const o1 = path.join(c1.dir, 'out/nat1.txt');
    fs.writeFileSync(o1, cleanNativeReply(TREE_A));
    expect(collect(c1.ledger, 'adversarial-native', fs.readFileSync(o1, 'utf8'), c1.merged, o1).review).toBe(true);
    r1.output = o1;
    appendEvent(c1.ledger, { event: 'fetch-sweep', pass: 'p1-voices', stage: 'voices', attempt: 1, verdict: 'violation', found: [], readers: ['adversarial-native'] });
    quarantineStage(m1, 'voices', 1);

    const rep1 = evaluateReviewStages({ ledger: c1.ledger, manifest: m1, currentTree: TREE_A, workdirClean: true });
    expect(rep1.review_complete).toBe(false);
    expect(rep1.bound).toEqual([]);
    expect(rep1.incomplete).toHaveLength(1);
    expect(rep1.incomplete[0]).toMatchObject({ reader: 'adversarial-native#2', status: 'incomplete', reason: 'not_rendered' });
    expect(validateStagesForReceipt({ stages: rep1, expectedTree: TREE_A, workdirClean: true })).toMatchObject({ ok: false, code: 'RECEIPT_REVIEW_INCOMPLETE' });

    // 1b. Attempt 1 resumed once BEFORE quarantine (2 episodes exist for attempt 1), attempt 2 NEVER rendered
    const c2 = mkPassDir('p1-voices');
    const r2: PassReader = { reader: 'adversarial-native', stage: 'voices', title: 'ship p1 adversarial-native', state: 'collected', role: 'adversarial-native' };
    const m2 = makeManifest(c2.dir, c2.ledger, c2.merged, [r2]);
    writeBriefAndRender(c2.ledger, path.join(c2.dir, 'briefs/nat1a.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
    expect(recordCancelled(c2.ledger, 'adversarial-native', 'stage-resume attempt=1').ok).toBe(true);
    const b2 = writeBriefAndRender(c2.ledger, path.join(c2.dir, 'briefs/nat1b.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
    expect(recordSent(c2.ledger, 'adversarial-native', b2.body).ok).toBe(true);
    const o2 = path.join(c2.dir, 'out/nat1b.txt');
    fs.writeFileSync(o2, cleanNativeReply(TREE_A));
    expect(collect(c2.ledger, 'adversarial-native', fs.readFileSync(o2, 'utf8'), c2.merged, o2).review).toBe(true);
    r2.output = o2;
    appendEvent(c2.ledger, { event: 'fetch-sweep', pass: 'p1-voices', stage: 'voices', attempt: 1, verdict: 'violation', found: [], readers: ['adversarial-native'] });
    quarantineStage(m2, 'voices', 1);

    const rep2 = evaluateReviewStages({ ledger: c2.ledger, manifest: m2, currentTree: TREE_A, workdirClean: true });
    expect(rep2.review_complete).toBe(false);
    expect(rep2.bound).toEqual([]);
    expect(rep2.incomplete[0]).toMatchObject({ reader: 'adversarial-native#2', reason: 'not_rendered' });

    // 1c. Attempt 1 had a clean MATCH without quarantine, and manifest lists #2 that never ran
    const c3 = mkPassDir('p1-voices');
    const m3 = makeManifest(c3.dir, c3.ledger, c3.merged, [
      { reader: 'adversarial-native', stage: 'voices', title: 'ship p1 adversarial-native', state: 'collected', role: 'adversarial-native', superseded_by: 'adversarial-native#2' },
      { reader: 'adversarial-native#2', stage: 'voices', title: 'ship p1 adversarial-native#2', state: 'planned', role: 'adversarial-native', attempt: 2 },
    ]);
    const b3 = writeBriefAndRender(c3.ledger, path.join(c3.dir, 'briefs/nat1.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
    expect(recordSent(c3.ledger, 'adversarial-native', b3.body).ok).toBe(true);
    const o3 = path.join(c3.dir, 'out/nat1.txt');
    fs.writeFileSync(o3, cleanNativeReply(TREE_A));
    expect(collect(c3.ledger, 'adversarial-native', fs.readFileSync(o3, 'utf8'), c3.merged, o3).review).toBe(true);
    judgeAll(c3.ledger, c3.merged, c3.dir);

    const rep3 = evaluateReviewStages({ ledger: c3.ledger, manifest: m3, currentTree: TREE_A, workdirClean: true });
    expect(rep3.review_complete).toBe(false);
    expect(rep3.incomplete[0]).toMatchObject({ reader: 'adversarial-native#2', reason: 'not_rendered' });
  });

  test('negative control 2: attempt 2 not sent, missing collected, voided/cancelled, quarantined again, wrong tree, or sha mismatch fails closed', () => {
    const setupAttempt1Quarantined = () => {
      const c = mkPassDir('p1-voices');
      const r1: PassReader = { reader: 'adversarial-native', stage: 'voices', title: 'ship p1 adversarial-native', state: 'collected', role: 'adversarial-native' };
      const m = makeManifest(c.dir, c.ledger, c.merged, [r1]);
      const b1 = writeBriefAndRender(c.ledger, path.join(c.dir, 'briefs/nat1.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
      expect(recordSent(c.ledger, 'adversarial-native', b1.body).ok).toBe(true);
      const o1 = path.join(c.dir, 'out/nat1.txt');
      fs.writeFileSync(o1, cleanNativeReply(TREE_A));
      expect(collect(c.ledger, 'adversarial-native', fs.readFileSync(o1, 'utf8'), c.merged, o1).review).toBe(true);
      r1.output = o1;
      appendEvent(c.ledger, { event: 'fetch-sweep', pass: 'p1-voices', stage: 'voices', attempt: 1, verdict: 'violation', found: [], readers: ['adversarial-native'] });
      quarantineStage(m, 'voices', 1);
      return { ...c, m, r2: m.readers.find(r => r.reader === 'adversarial-native#2')! };
    };

    // 2a. Attempt 2 rendered, not sent
    {
      const { dir, ledger, m, r2 } = setupAttempt1Quarantined();
      const b2 = writeBriefAndRender(ledger, path.join(dir, 'briefs/nat2.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
      r2.sha256 = b2.sha;
      appendEvent(ledger, { event: 'fetch-sweep', pass: 'p1-voices', stage: 'voices', attempt: 2, verdict: 'clean', found: [], readers: ['adversarial-native#2'] });
      const rep = evaluateReviewStages({ ledger, manifest: m, currentTree: TREE_A, workdirClean: true });
      expect(rep.review_complete).toBe(false);
      expect(rep.incomplete[0]).toMatchObject({ reader: 'adversarial-native#2', reason: 'not_sent' });
    }

    // 2b. Attempt 2 sent, missing collected output
    {
      const { dir, ledger, m, r2 } = setupAttempt1Quarantined();
      const b2 = writeBriefAndRender(ledger, path.join(dir, 'briefs/nat2.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
      r2.sha256 = b2.sha;
      expect(recordSent(ledger, 'adversarial-native', b2.body).ok).toBe(true);
      appendEvent(ledger, { event: 'fetch-sweep', pass: 'p1-voices', stage: 'voices', attempt: 2, verdict: 'clean', found: [], readers: ['adversarial-native#2'] });
      const rep = evaluateReviewStages({ ledger, manifest: m, currentTree: TREE_A, workdirClean: true });
      expect(rep.review_complete).toBe(false);
      expect(rep.incomplete[0]).toMatchObject({ reader: 'adversarial-native#2', reason: 'not_collected' });
    }

    // 2c. Attempt 2 cancelled
    {
      const { dir, ledger, m, r2 } = setupAttempt1Quarantined();
      const b2 = writeBriefAndRender(ledger, path.join(dir, 'briefs/nat2.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
      r2.sha256 = b2.sha;
      expect(recordCancelled(ledger, 'adversarial-native', 'aborted rerun').ok).toBe(true);
      appendEvent(ledger, { event: 'fetch-sweep', pass: 'p1-voices', stage: 'voices', attempt: 2, verdict: 'clean', found: [], readers: ['adversarial-native#2'] });
      const rep = evaluateReviewStages({ ledger, manifest: m, currentTree: TREE_A, workdirClean: true });
      expect(rep.review_complete).toBe(false);
      expect(rep.incomplete[0]).toMatchObject({ reader: 'adversarial-native#2', reason: 'cancelled' });
    }

    // 2d. Attempt 2 itself quarantined (FETCH_RERUN_SPENT)
    {
      const { dir, ledger, merged, m, r2 } = setupAttempt1Quarantined();
      const b2 = writeBriefAndRender(ledger, path.join(dir, 'briefs/nat2.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
      r2.sha256 = b2.sha;
      expect(recordSent(ledger, 'adversarial-native', b2.body).ok).toBe(true);
      const o2 = path.join(dir, 'out/nat2.txt');
      fs.writeFileSync(o2, cleanNativeReply(TREE_A));
      expect(collect(ledger, 'adversarial-native', fs.readFileSync(o2, 'utf8'), merged, o2).review).toBe(true);
      r2.output = o2;
      appendEvent(ledger, { event: 'fetch-sweep', pass: 'p1-voices', stage: 'voices', attempt: 2, verdict: 'violation', found: [], readers: ['adversarial-native#2'] });
      quarantineStage(m, 'voices', 2);
      const rep = evaluateReviewStages({ ledger, manifest: m, currentTree: TREE_A, workdirClean: true });
      expect(rep.review_complete).toBe(false);
      expect(rep.bound).toEqual([]);
      expect(rep.incomplete.length).toBeGreaterThan(0);
    }

    // 2e. Attempt 2 rendered on stale tree TREE_B
    {
      const { dir, ledger, merged, m, r2 } = setupAttempt1Quarantined();
      const b2 = writeBriefAndRender(ledger, path.join(dir, 'briefs/nat2.md'), 'adversarial-native', 'adversarial-native', TREE_B, 'p1-voices', 'voices');
      r2.sha256 = b2.sha;
      expect(recordSent(ledger, 'adversarial-native', b2.body).ok).toBe(true);
      const o2 = path.join(dir, 'out/nat2.txt');
      fs.writeFileSync(o2, cleanNativeReply(TREE_B));
      expect(collect(ledger, 'adversarial-native', fs.readFileSync(o2, 'utf8'), merged, o2).review).toBe(true);
      appendEvent(ledger, { event: 'fetch-sweep', pass: 'p1-voices', stage: 'voices', attempt: 2, verdict: 'clean', found: [], readers: ['adversarial-native#2'] });
      judgeAll(ledger, merged, dir);
      const rep = evaluateReviewStages({ ledger, manifest: m, currentTree: TREE_A, workdirClean: true });
      expect(rep.review_complete).toBe(false);
      expect(rep.stale[0]).toMatchObject({ reader: 'adversarial-native#2', reason: 'tree_changed' });
    }

    // 2f. Attempt 2 completed cleanly, but fetch-sweep attempt 1 violation was never resolved by a clean sweep
    {
      const { dir, ledger, merged, m, r2 } = setupAttempt1Quarantined();
      const b2 = writeBriefAndRender(ledger, path.join(dir, 'briefs/nat2.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
      r2.sha256 = b2.sha;
      expect(recordSent(ledger, 'adversarial-native', b2.body).ok).toBe(true);
      const o2 = path.join(dir, 'out/nat2.txt');
      fs.writeFileSync(o2, cleanNativeReply(TREE_A));
      expect(collect(ledger, 'adversarial-native', fs.readFileSync(o2, 'utf8'), merged, o2).review).toBe(true);
      judgeAll(ledger, merged, dir);
      const rep = evaluateReviewStages({ ledger, manifest: m, currentTree: TREE_A, workdirClean: true });
      expect(rep.review_complete).toBe(false);
      expect(rep.incomplete[0]).toMatchObject({ reader: 'adversarial-native#2', reason: 'fetch_violation' });
    }

    // 2g. Manifest records a different sha256 for attempt 2 than the ledger's render
    {
      const { dir, ledger, merged, m, r2 } = setupAttempt1Quarantined();
      const b2 = writeBriefAndRender(ledger, path.join(dir, 'briefs/nat2.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
      r2.sha256 = 'f'.repeat(64);
      expect(recordSent(ledger, 'adversarial-native', b2.body).ok).toBe(true);
      const o2 = path.join(dir, 'out/nat2.txt');
      fs.writeFileSync(o2, cleanNativeReply(TREE_A));
      expect(collect(ledger, 'adversarial-native', fs.readFileSync(o2, 'utf8'), merged, o2).review).toBe(true);
      appendEvent(ledger, { event: 'fetch-sweep', pass: 'p1-voices', stage: 'voices', attempt: 2, verdict: 'clean', found: [], readers: ['adversarial-native#2'] });
      judgeAll(ledger, merged, dir);
      const rep = evaluateReviewStages({ ledger, manifest: m, currentTree: TREE_A, workdirClean: true });
      expect(rep.review_complete).toBe(false);
      expect(rep.incomplete[0]).toMatchObject({ reader: 'adversarial-native#2', reason: 'not_rendered' });
    }
  });
});

describe('Bug B: multi-bullet FIXABLE / Blocks: no finding parsing and legacy self-healing', () => {
  test('parses 4 multi-bullet non-blocking Low notes as 4 Low findings (0 ghost CRITICAL rows) with verdict agreement', () => {
    const reply = cleanNativeReply(TREE_A, FOUR_MULTIBULLET_LOW_NOTES);
    for (const raises of [true, false]) {
      const parsed = parseReply('adversarial-native', reply, raises, true);
      expect(parsed.findings.map(f => f.label)).toEqual(['Low', 'Low', 'Low', 'Low']);
      expect(parsed.findings.every(f => statesNoBlocks(f.raw))).toBe(true);
      expect(parsed.verdict).toEqual({ state: 'valid', parsed: 0, declared: 0, agrees: true });
    }

    // Also verify variant bullet formats: bold Severity/Blocks, * bullets, reversed Blocks/Severity, Location before Classification, indented bullets, no headings
    const variants: Array<[string, string]> = [
      ['bold Severity and Blocks', [
        '- **Classification:** FIXABLE',
        '- **Location:** `src/sim/a.ts:10`',
        '- **Fix:** clamp input',
        '- **Severity:** Low',
        '- **Blocks:** no',
      ].join('\n')],
      ['asterisk bullets', [
        '* **Classification:** FIXABLE',
        '* **Location:** `src/sim/a.ts:10`',
        '* **Fix:** clamp input',
        '* Severity: Low',
        '* Blocks: no',
      ].join('\n')],
      ['Blocks before Severity', [
        '- **Classification:** FIXABLE',
        '- **Location:** `src/sim/a.ts:10`',
        '- **Fix:** clamp input',
        '- Blocks: no',
        '- Severity: Low',
      ].join('\n')],
      ['Location before Classification', [
        '### 1. Minor clamp',
        '- **Location:** `src/sim/a.ts:10`',
        '- **Classification:** FIXABLE',
        '- **Fix:** clamp input',
        '- Severity: Low',
        '- Blocks: no',
      ].join('\n')],
      ['indented sub-bullets under numbered item', [
        '1. **Minor clamp**',
        '   - **Classification:** FIXABLE',
        '   - **Location:** `src/sim/a.ts:10`',
        '   - **Fix:** clamp input',
        '   - Severity: Low',
        '   - Blocks: no',
      ].join('\n')],
      ['plain Severity/Blocks after bullets', [
        '- **Classification:** FIXABLE',
        '- **Location:** `src/sim/a.ts:10`',
        '- **Fix:** clamp input',
        'Severity: Low',
        'Blocks: no',
      ].join('\n')],
      ['severity words inside Problem and Impact field bullets', [
        '### 1. Redundant lookup during high-frequency polling',
        '- **Classification:** FIXABLE',
        '- **Location:** `src/sim/cache.ts:88`',
        '- **Problem:** Lookup runs twice during high-frequency polling outside the critical path.',
        '- **Impact:** Low runtime impact; no correctness risk.',
        '- **Fix:** Reuse the cached lookup result.',
        '- Severity: Low',
        '- Blocks: no',
      ].join('\n')],
    ];
    for (const [name, body] of variants) {
      const found = parseFindings('adversarial-native', body, true);
      expect([name, found.map(f => f.label), found.map(f => statesNoBlocks(f.raw))]).toEqual([name, ['Low'], [true]]);
    }

    // End-to-end collect + judge + verify + ledgerBlockers
    const { dir, ledger, merged } = mkPassDir('p1-voices');
    const b = writeBriefAndRender(ledger, path.join(dir, 'briefs/nat.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
    expect(recordSent(ledger, 'adversarial-native', b.body).ok).toBe(true);
    const outFile = path.join(dir, 'out/nat.txt');
    fs.writeFileSync(outFile, reply);
    const c = collect(ledger, 'adversarial-native', reply, merged, outFile);
    expect(c.lines).toHaveLength(4);
    expect(c.lines.map(l => [l.label, l.stated])).toEqual(Array(4).fill(['Low', { severity: 'Low', blocks: 'no' }]));
    expect(c.verdict).toEqual({ state: 'valid', parsed: 0, declared: 0, agrees: true });
    judgeAll(ledger, merged, dir);
    expect(ledgerBlockers(ledger)).toEqual([]);
    expect(verify(ledger).clean).toBe(true);
  });

  test('self-heals already-written legacy-split merged.jsonl + pass-manifest.json (#2 rerun + 8 split rows) without touching artifacts', () => {
    const { dir, ledger, merged, manifestFile } = mkPassDir('p1-voices');
    const rNat: PassReader = { reader: 'adversarial-native', stage: 'voices', title: 'ship p1-voices adversarial-native', state: 'collected', role: 'adversarial-native' };
    const rOut: PassReader = { reader: 'outside-voice', stage: 'voices', title: 'ship p1-voices outside-voice', state: 'collected', role: 'outside-voice' };
    const m = makeManifest(dir, ledger, merged, [rNat, rOut]);

    // Attempt 1 quarantined
    const b1Nat = writeBriefAndRender(ledger, path.join(dir, 'briefs/nat.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
    const b1Out = writeBriefAndRender(ledger, path.join(dir, 'briefs/out.md'), 'outside-voice', 'outside-voice', TREE_A, 'p1-voices', 'voices');
    expect(recordSent(ledger, 'adversarial-native', b1Nat.body).ok).toBe(true);
    expect(recordSent(ledger, 'outside-voice', b1Out.body).ok).toBe(true);
    const out1Nat = path.join(dir, 'out/nat1.txt');
    const out1Out = path.join(dir, 'out/out1.txt');
    fs.writeFileSync(out1Nat, cleanNativeReply(TREE_A));
    fs.writeFileSync(out1Out, cleanOutsideReply(TREE_A));
    collect(ledger, 'adversarial-native', fs.readFileSync(out1Nat, 'utf8'), merged, out1Nat);
    collect(ledger, 'outside-voice', fs.readFileSync(out1Out, 'utf8'), merged, out1Out, undefined, undefined, true, { model: 'anthropic/claude-opus-5-5', provider: 'host-subagent', family: 'anthropic', native_family: 'google' });
    rNat.output = out1Nat;
    rOut.output = out1Out;
    appendEvent(ledger, { event: 'fetch-sweep', pass: 'p1-voices', stage: 'voices', attempt: 1, verdict: 'violation', found: [], readers: ['adversarial-native', 'outside-voice'] });
    quarantineStage(m, 'voices', 1);

    // Attempt 2: write the EXACT legacy-split 8 rows (.1/.3/.5/.7 CRITICAL, .2/.4/.6/.8 Low) produced by the pre-fix parser!
    const r2Nat = m.readers.find(r => r.reader === 'adversarial-native#2')!;
    const r2Out = m.readers.find(r => r.reader === 'outside-voice#2')!;
    const b2Nat = writeBriefAndRender(ledger, path.join(dir, 'briefs/nat.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
    const b2Out = writeBriefAndRender(ledger, path.join(dir, 'briefs/out.md'), 'outside-voice', 'outside-voice', TREE_A, 'p1-voices', 'voices');
    r2Nat.sha256 = b2Nat.sha;
    r2Nat.state = 'collected';
    r2Out.sha256 = b2Out.sha;
    r2Out.state = 'collected';
    expect(recordSent(ledger, 'adversarial-native', b2Nat.body).ok).toBe(true);
    expect(recordSent(ledger, 'outside-voice', b2Out.body).ok).toBe(true);

    const out2Nat = path.join(dir, 'out/adversarial-native_2.txt');
    const rawNat2 = cleanNativeReply(TREE_A, FOUR_MULTIBULLET_LOW_NOTES);
    fs.writeFileSync(out2Nat, rawNat2);
    const natSha = promptHash(rawNat2);
    const legacyMerged: MergedLine[] = [
      { id: 'adversarial-native#2.1', reader: 'adversarial-native', label: 'CRITICAL', raw: '- **Classification:** FIXABLE', output_sha256: natSha },
      { id: 'adversarial-native#2.2', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: '- **Fix:** Clamp with `Math.max(0, delta)` before updating state. | - Severity: Low | - Blocks: no', output_sha256: natSha },
      { id: 'adversarial-native#2.3', reader: 'adversarial-native', label: 'CRITICAL', raw: '- **Classification:** FIXABLE', output_sha256: natSha },
      { id: 'adversarial-native#2.4', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: '- **Fix:** Reuse the first lookup result. | - Severity: Low | - Blocks: no', output_sha256: natSha },
      { id: 'adversarial-native#2.5', reader: 'adversarial-native', label: 'CRITICAL', raw: '- **Classification:** FIXABLE', output_sha256: natSha },
      { id: 'adversarial-native#2.6', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: '- **Fix:** Include `phase` in the warning string. | - Severity: Low | - Blocks: no', output_sha256: natSha },
      { id: 'adversarial-native#2.7', reader: 'adversarial-native', label: 'CRITICAL', raw: '- **Classification:** FIXABLE', output_sha256: natSha },
      { id: 'adversarial-native#2.8', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: '- **Fix:** Remove the `export` keyword. | - Severity: Low | - Blocks: no', output_sha256: natSha },
    ];
    fs.writeFileSync(merged, legacyMerged.map(l => JSON.stringify(l) + '\n').join(''));
    appendEvent(ledger, {
      event: 'output',
      reader: 'adversarial-native',
      sha256: natSha,
      file: path.resolve(out2Nat),
      merged: path.resolve(merged),
      ids: legacyMerged.map(l => l.id),
      review: true,
      tree: TREE_A,
      reported_tree: TREE_A,
      tree_ok: true,
    });

    const out2Out = path.join(dir, 'out/outside-voice_2.txt');
    fs.writeFileSync(out2Out, cleanOutsideReply(TREE_A));
    collect(ledger, 'outside-voice', fs.readFileSync(out2Out, 'utf8'), merged, out2Out, undefined, undefined, true, { model: 'anthropic/claude-opus-5-5', provider: 'host-subagent', family: 'anthropic', native_family: 'google' });
    appendEvent(ledger, { event: 'fetch-sweep', pass: 'p1-voices', stage: 'voices', attempt: 2, verdict: 'clean', found: [], readers: ['adversarial-native#2', 'outside-voice#2'] });
    // Judged set kept the 4 ghost CRITICALs because pre-fix judge refused to lower them
    judgeAll(ledger, merged, dir);
    writeManifest(manifestFile, m);

    // Both verify(), ledgerBlockers(), and evaluateReviewStages() self-heal directly on the untouched legacy artifacts!
    const v = verify(ledger);
    expect(v.clean).toBe(true);
    expect(v.rows.find(r => r.kind === 'VERDICT' && r.reader === 'adversarial-native@2')).toMatchObject({ status: 'AGREES', detail: 'declared=0 parsed=0' });
    expect(ledgerBlockers(ledger)).toEqual([]);

    const stages = evaluateReviewStages({ ledger, manifest: m, currentTree: TREE_A, workdirClean: true });
    expect(stages.review_complete).toBe(true);
    expect(stages.incomplete).toEqual([]);
    expect(stages.bound.map(s => s.reader).sort()).toEqual(['adversarial-native#2', 'outside-voice#2']);
    expect(validateStagesForReceipt({ stages, expectedTree: TREE_A, workdirClean: true })).toEqual({ ok: true });
  });

  test('negative control 1: genuine multi-bullet CRITICAL / Blocks: yes finding remains blocking and un-waived (fresh and legacy)', () => {
    const criticalFinding = [
      '### 1. Auth token check skipped on fallback route',
      '- **Classification:** FIXABLE',
      '- **Location:** `src/auth/verify.ts:74`',
      '- **Problem:** Unauthenticated requests bypass signature verification when header is empty.',
      '- **Fix:** Reject empty signatures with 401.',
      '- Severity: Critical',
      '- Blocks: yes',
    ].join('\n');
    const reply = [
      `REVIEWED_TREE: ${TREE_A}`,
      'REVIEW_VERDICT: blocking=1 at=src/auth/verify.ts:74',
      '',
      criticalFinding,
      '',
      'Recommendation: Fix src/auth/verify.ts:74 because unauthenticated callers bypass auth.',
    ].join('\n');

    // Fresh collect
    const { dir, ledger, merged } = mkPassDir('p1-voices');
    const b = writeBriefAndRender(ledger, path.join(dir, 'briefs/nat.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
    expect(recordSent(ledger, 'adversarial-native', b.body).ok).toBe(true);
    const outFile = path.join(dir, 'out/nat.txt');
    fs.writeFileSync(outFile, reply);
    const c = collect(ledger, 'adversarial-native', reply, merged, outFile);
    expect(c.lines).toHaveLength(1);
    expect(c.lines[0]!.label).toBe('CRITICAL');
    expect(statesNoBlocks(c.lines[0]!.raw)).toBe(false);
    expect(ledgerBlockers(ledger)).toEqual([{ id: 'adversarial-native#1', locus: 'src/auth/verify.ts:74' }]);
    // Judge refuses to lower it
    expect(judge(c.lines, [{ id: 'adversarial-native#1', severity: 'Low', reason: 'trying to waive' }])).toMatchObject({ ok: false, downgraded: ['adversarial-native#1'] });

    // Legacy-split representation of the exact same CRITICAL Blocks: yes output MUST still block
    const leg = mkPassDir('p1-voices');
    const bl = writeBriefAndRender(leg.ledger, path.join(leg.dir, 'briefs/nat.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
    expect(recordSent(leg.ledger, 'adversarial-native', bl.body).ok).toBe(true);
    const outLeg = path.join(leg.dir, 'out/nat.txt');
    fs.writeFileSync(outLeg, reply);
    const sha = promptHash(reply);
    const legacyRows: MergedLine[] = [
      { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', raw: '- **Classification:** FIXABLE', output_sha256: sha },
      { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'CRITICAL', stated: { severity: 'Critical', blocks: 'yes' }, raw: '- **Fix:** Reject empty signatures with 401. | - Severity: Critical | - Blocks: yes', output_sha256: sha },
    ];
    fs.writeFileSync(leg.merged, legacyRows.map(l => JSON.stringify(l) + '\n').join(''));
    appendEvent(leg.ledger, { event: 'output', reader: 'adversarial-native', sha256: sha, file: path.resolve(outLeg), merged: path.resolve(leg.merged), ids: legacyRows.map(l => l.id), review: true, tree: TREE_A, reported_tree: TREE_A, tree_ok: true });
    judgeAll(leg.ledger, leg.merged, leg.dir);
    expect(ledgerBlockers(leg.ledger).length).toBeGreaterThanOrEqual(1);
  });

  test('negative control 2: two consecutive findings (CRITICAL Blocks: yes, then Low Blocks: no) never merge', () => {
    const cases: Array<[string, string]> = [
      ['back-to-back multi-bullet with blank line', [
        '### 1. Auth bypass',
        '- **Classification:** FIXABLE',
        '- **Location:** `src/auth.ts:10`',
        '- **Problem:** Skips token check.',
        '- Severity: Critical',
        '- Blocks: yes',
        '',
        '### 2. Minor log omission',
        '- **Classification:** FIXABLE',
        '- **Location:** `src/log.ts:20`',
        '- **Problem:** Omits phase name.',
        '- Severity: Low',
        '- Blocks: no',
      ].join('\n')],
      ['back-to-back multi-bullet WITHOUT blank line or headings', [
        '- **Classification:** FIXABLE',
        '- **Location:** `src/auth.ts:10`',
        '- **Problem:** Skips token check.',
        '- Severity: Critical',
        '- Blocks: yes',
        '- **Classification:** FIXABLE',
        '- **Location:** `src/log.ts:20`',
        '- **Problem:** Omits phase name.',
        '- Severity: Low',
        '- Blocks: no',
      ].join('\n')],
      ['first multi-bullet omits Severity/Blocks, second starts with Location then Classification', [
        '- **Classification:** FIXABLE',
        '- **Location:** `src/auth.ts:10`',
        '- **Problem:** Skips token check.',
        '- **Location:** `src/log.ts:20`',
        '- **Classification:** FIXABLE',
        '- **Problem:** Omits phase name.',
        '- Severity: Low',
        '- Blocks: no',
      ].join('\n')],
      ['consecutive topic bullets with file:line loci', [
        '- **Auth:** src/auth.ts:10 has a FIXABLE bypass.',
        '- **Logging:** src/log.ts:20 omits timestamp.',
        '- Severity: Low',
        '- Blocks: no',
      ].join('\n')],
      ['flat single-line finding bullets', [
        '- FIXABLE: src/auth.ts:10 skips token verification.',
        '- src/log.ts:20 omits timestamp.',
        '- Severity: Low',
        '- Blocks: no',
      ].join('\n')],
    ];

    // Non-attribute key bullet carrying CRITICAL after an unclosed FIXABLE finding MUST NOT be absorbed
    const unclosedThenTopicCrit = [
      '- **Classification:** FIXABLE',
      '- **Location:** `src/a.ts:10`',
      '- **Auth:** CRITICAL bypass in `src/auth.ts:74` skips token verification.',
    ].join('\n');
    const topicParsed = parseFindings('adversarial-native', unclosedThenTopicCrit, true);
    expect(topicParsed).toHaveLength(2);
    expect(topicParsed[0]!.label).toBe('CRITICAL');
    expect(statesNoBlocks(topicParsed[0]!.raw)).toBe(false);
    expect(topicParsed[1]!.label).toBe('CRITICAL');
    expect(statesNoBlocks(topicParsed[1]!.raw)).toBe(false);

    // Even when a separate topic finding is followed by Severity: Low / Blocks: no, Finding 1 stays unwaived CRITICAL
    const unclosedThenTopicLow = [
      '- **Classification:** FIXABLE',
      '- **Location:** `src/a.ts:10`',
      '- **Logging:** Missing trace id in `src/log.ts:20`.',
      '- Severity: Low',
      '- Blocks: no',
    ].join('\n');
    const topicLowParsed = parseFindings('adversarial-native', unclosedThenTopicLow, true);
    expect(topicLowParsed).toHaveLength(2);
    expect(topicLowParsed[0]!.label).toBe('CRITICAL');
    expect(statesNoBlocks(topicLowParsed[0]!.raw)).toBe(false);
    expect(topicLowParsed[1]!.label).toBe('Low');
    expect(statesNoBlocks(topicLowParsed[1]!.raw)).toBe(true);

    for (const [name, body] of cases) {
      const found = parseFindings('adversarial-native', body, true);
      expect([name, found.map(f => f.label)]).toEqual([name, ['CRITICAL', 'Low']]);
      expect([name, statesNoBlocks(found[0]!.raw), statesNoBlocks(found[1]!.raw)]).toEqual([name, false, true]);

      const { dir, ledger, merged } = mkPassDir('p1-voices');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, body);
      collect(ledger, 'adversarial-native', body, merged, outFile);
      expect([name, ledgerBlockers(ledger).length]).toEqual([name, 1]);
    }
  });

  test('negative control 3: omitting Blocks: no with Severity High, Critical, or Low under FIXABLE still fails closed as blocking', () => {
    const mk = (tail: string[]) => [
      '- **Classification:** FIXABLE',
      '- **Location:** `src/core.ts:50`',
      '- **Problem:** Race drops pending write.',
      ...tail,
    ].join('\n');

    for (const [name, tail] of [
      ['FIXABLE + Severity: High (no Blocks)', ['- Severity: High']],
      ['FIXABLE + Severity: Critical (no Blocks)', ['- Severity: Critical']],
      ['FIXABLE + Severity: Low (no Blocks)', ['- Severity: Low']],
      ['FIXABLE + Severity: Low + Blocks: yes', ['- Severity: Low', '- Blocks: yes']],
      ['FIXABLE + Severity: High + Blocks: yes', ['- Severity: High', '- Blocks: yes']],
      ['FIXABLE with no Severity or Blocks', []],
    ] as Array<[string, string[]]>) {
      const body = mk(tail);
      for (const raises of [true, false]) {
        const found = parseFindings('adversarial-native', body, raises);
        expect([name, raises, found.map(f => f.label)]).toEqual([name, raises, ['CRITICAL']]);
      }
      const { dir, ledger, merged } = mkPassDir('p1-voices');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, body);
      collect(ledger, 'adversarial-native', body, merged, outFile);
      expect([name, ledgerBlockers(ledger).length]).toEqual([name, 1]);
    }

    // FIXABLE + Blocks: no with NO Severity field still collects at CRITICAL
    expect(parseFindings('adversarial-native', mk(['- Blocks: no']), true).map(f => f.label)).toEqual(['CRITICAL']);

    // Outside-voice multi-bullet with Severity: Critical and no Blocks: no stays blocking
    const ovCrit = [
      '- **Classification:** INVESTIGATE',
      '- **Location:** `src/core.ts:50`',
      '- **Problem:** Race drops pending write.',
      '- Severity: Critical',
    ].join('\n');
    const ov = mkPassDir('p1-voices');
    const ovOut = path.join(ov.dir, 'out/ov.txt');
    fs.writeFileSync(ovOut, ovCrit);
    collect(ov.ledger, 'outside-voice', ovCrit, ov.merged, ovOut);
    expect(ledgerBlockers(ov.ledger)).toEqual([{ id: 'outside-voice#1', locus: 'src/core.ts:50' }]);
  });

  test('negative control 4: legacy self-healing fails closed on tampered merged.jsonl, modified/missing output, lead promotion, or blocking=1 verdict', () => {
    const buildLegacy = (verdictLine = 'REVIEW_VERDICT: blocking=0') => {
      const c = mkPassDir('p1-voices');
      const b = writeBriefAndRender(c.ledger, path.join(c.dir, 'briefs/nat.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
      expect(recordSent(c.ledger, 'adversarial-native', b.body).ok).toBe(true);
      const raw = [
        `REVIEWED_TREE: ${TREE_A}`,
        verdictLine,
        '',
        '### 1. Minor clamp',
        '- **Classification:** FIXABLE',
        '- **Location:** `src/sim/step.ts:42`',
        '- **Fix:** Clamp to zero.',
        '- Severity: Low',
        '- Blocks: no',
        '',
        'Recommendation: Ship as-is because this is non-blocking.',
      ].join('\n');
      const outFile = path.join(c.dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const rows: MergedLine[] = [
        { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', raw: '- **Classification:** FIXABLE', output_sha256: sha },
        { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: '- **Fix:** Clamp to zero. | - Severity: Low | - Blocks: no', output_sha256: sha },
      ];
      fs.writeFileSync(c.merged, rows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(c.ledger, { event: 'output', reader: 'adversarial-native', sha256: sha, file: path.resolve(outFile), merged: path.resolve(c.merged), ids: rows.map(r => r.id), review: true, tree: TREE_A, reported_tree: TREE_A, tree_ok: true });
      return { ...c, outFile, rows };
    };

    // 4a. Tampered merged.jsonl fails verify() and refuses waiver
    {
      const { dir, ledger, merged, rows } = buildLegacy();
      rows[0]!.raw = '- **Classification:** FIXABLE (forged)';
      fs.writeFileSync(merged, rows.map(r => JSON.stringify(r) + '\n').join(''));
      judgeAll(ledger, merged, dir);
      expect(verify(ledger).clean).toBe(false);
      expect(ledgerBlockers(ledger)).toHaveLength(1);
    }

    // 4b. Modified raw output file fails verify() and refuses waiver
    {
      const { dir, ledger, merged, outFile } = buildLegacy();
      judgeAll(ledger, merged, dir);
      fs.appendFileSync(outFile, '\n(edited)');
      expect(verify(ledger).clean).toBe(false);
      expect(ledgerBlockers(ledger)).toHaveLength(1);
    }

    // 4c. Deleted raw output file fails verify() and refuses waiver
    {
      const { dir, ledger, merged, outFile } = buildLegacy();
      judgeAll(ledger, merged, dir);
      fs.rmSync(outFile);
      expect(verify(ledger).clean).toBe(false);
      expect(ledgerBlockers(ledger)).toHaveLength(1);
    }

    // 4d. Lead judgment explicitly promotes the Low row (#2) to CRITICAL -> STILL blocks!
    {
      const { dir, ledger, merged } = buildLegacy();
      judgeAll(ledger, merged, dir, m => (m.id === 'adversarial-native#2'
        ? { id: m.id, severity: 'CRITICAL', reason: 'verified real crash on production input' }
        : { id: m.id, severity: m.label }));
      expect(verify(ledger).clean).toBe(true);
      expect(ledgerBlockers(ledger).map(b => b.id)).toEqual(['adversarial-native#2']);
    }

    // 4e. Reader declared REVIEW_VERDICT: blocking=1 -> current adds synthetic blocker, alignment refuses waiver
    {
      const { dir, ledger, merged } = buildLegacy('REVIEW_VERDICT: blocking=1');
      judgeAll(ledger, merged, dir);
      expect(verify(ledger).clean).toBe(false);
      expect(ledgerBlockers(ledger)).toHaveLength(1);
    }

    // 4f. 3-row legacy split (Classification + Impact mentioning High/Low + Fix/Severity/Blocks) still self-heals safely
    {
      const c = mkPassDir('p1-voices');
      const b = writeBriefAndRender(c.ledger, path.join(c.dir, 'briefs/nat.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
      expect(recordSent(c.ledger, 'adversarial-native', b.body).ok).toBe(true);
      const raw = [
        `REVIEWED_TREE: ${TREE_A}`,
        'REVIEW_VERDICT: blocking=0',
        '',
        '### 1. Redundant lookup during high-frequency polling',
        '- **Classification:** FIXABLE',
        '- **Location:** `src/sim/cache.ts:88`',
        '- **Problem:** Lookup runs twice during high-frequency polling.',
        '- **Impact:** Low runtime impact; no correctness risk.',
        '- **Fix:** Reuse the first lookup result.',
        '- Severity: Low',
        '- Blocks: no',
        '',
        'Recommendation: Ship as-is because this is non-blocking.',
      ].join('\n');
      const outFile = path.join(c.dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const rows: MergedLine[] = [
        { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', raw: '- **Classification:** FIXABLE', output_sha256: sha },
        { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'Low', raw: '- **Impact:** Low runtime impact; no correctness risk.', output_sha256: sha },
        { id: 'adversarial-native#3', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: '- **Fix:** Reuse the first lookup result. | - Severity: Low | - Blocks: no', output_sha256: sha },
      ];
      fs.writeFileSync(c.merged, rows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(c.ledger, { event: 'output', reader: 'adversarial-native', sha256: sha, file: path.resolve(outFile), merged: path.resolve(c.merged), ids: rows.map(r => r.id), review: true, tree: TREE_A, reported_tree: TREE_A, tree_ok: true });
      judgeAll(c.ledger, c.merged, c.dir);
      expect(verify(c.ledger).clean).toBe(true);
      expect(ledgerBlockers(c.ledger)).toEqual([]);
    }

    // 4g. Pre-change saved native reply with colonless Severity Low + Blocks: no (collected as 1 CRITICAL row on base) reconciles cleanly and still rejects tampering
    {
      const c = mkPassDir('p1-voices');
      const b = writeBriefAndRender(c.ledger, path.join(c.dir, 'briefs/nat.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
      expect(recordSent(c.ledger, 'adversarial-native', b.body).ok).toBe(true);
      const raw = [
        `REVIEWED_TREE: ${TREE_A}`,
        'REVIEW_VERDICT: blocking=0',
        '',
        'FIXABLE: race in a.ts:3',
        'Severity Low',
        'Blocks: no',
        '',
        'Recommendation: Ship as-is because non-blocking.',
      ].join('\n');
      const outFile = path.join(c.dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const rows: MergedLine[] = [
        { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', stated: { severity: 'Low', blocks: 'no' }, raw: 'FIXABLE: race in a.ts:3 | Severity Low | Blocks: no', output_sha256: sha },
      ];
      fs.writeFileSync(c.merged, rows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(c.ledger, { event: 'output', reader: 'adversarial-native', sha256: sha, file: path.resolve(outFile), merged: path.resolve(c.merged), ids: rows.map(r => r.id), review: true, tree: TREE_A, reported_tree: TREE_A, tree_ok: true });
      judgeAll(c.ledger, c.merged, c.dir);
      expect(verify(c.ledger).clean).toBe(true);
      expect(ledgerBlockers(c.ledger)).toEqual([]);

      // Tampering with that saved row must still fail closed
      rows[0]!.label = 'Low';
      rows[0]!.raw = 'FIXABLE: race in a.ts:3 | Severity Low | Blocks: no (edited)';
      fs.writeFileSync(c.merged, rows.map(r => JSON.stringify(r) + '\n').join(''));
      expect(verify(c.ledger).clean).toBe(false);
    }
  });
});

describe('FINDING_ATTR_LINE: non-bulleted Classification: FIXABLE attribute binding, fence isolation, and boundary negative controls', () => {
  test('binds plain, bolded, indented, reordered, and heading-preceded Classification: FIXABLE findings cleanly with Blocks: no', () => {
    const plainBoldMulti = [
      '### 1. Negative elapsed clamp on retry backoff',
      '**Classification:** FIXABLE',
      '**Location:** `src/sim/retry.ts:42`',
      '**Problem:** Backoff delta can dip slightly below zero on clock skew.',
      '**Impact:** Low runtime impact; no correctness risk.',
      '**Fix:** Clamp with `Math.max(0, delta)`.',
      '**Severity:** Low',
      '**Blocks:** no',
      '',
      '### 2. Redundant cache lookup in polling loop',
      '**Location:** `src/sim/cache.ts:88`',
      '**Problem:** Low-priority cache lookup runs twice per tick.',
      '**Classification:** FIXABLE',
      '**Fix:** Reuse the first lookup result.',
      '**Severity:** Low',
      '**Blocks:** no',
    ].join('\n');

    const reply = cleanNativeReply(TREE_A, plainBoldMulti);
    for (const raises of [true, false]) {
      const parsed = parseReply('adversarial-native', reply, raises, true);
      expect(parsed.findings.map(f => f.label)).toEqual(['Low', 'Low']);
      expect(parsed.findings.every(f => statesNoBlocks(f.raw))).toBe(true);
      expect(parsed.verdict).toEqual({ state: 'valid', parsed: 0, declared: 0, agrees: true });
    }

    const { dir, ledger, merged } = mkPassDir('p1-voices');
    const b = writeBriefAndRender(ledger, path.join(dir, 'briefs/nat.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
    expect(recordSent(ledger, 'adversarial-native', b.body).ok).toBe(true);
    const outFile = path.join(dir, 'out/nat.txt');
    fs.writeFileSync(outFile, reply);
    const c = collect(ledger, 'adversarial-native', reply, merged, outFile);
    expect(c.lines).toHaveLength(2);
    expect(c.lines.map(l => [l.label, l.stated])).toEqual([
      ['Low', { severity: 'Low', blocks: 'no' }],
      ['Low', { severity: 'Low', blocks: 'no' }],
    ]);
    judgeAll(ledger, merged, dir);
    expect(ledgerBlockers(ledger)).toEqual([]);
    expect(verify(ledger).clean).toBe(true);

    const variants: Array<[string, string]> = [
      ['unbolded plain attributes', [
        '### 1. Minor clamp',
        'Classification: FIXABLE',
        'Location: src/sim/a.ts:10',
        'Problem: Input can wrap negative.',
        'Fix: Clamp to zero.',
        'Severity: Low',
        'Blocks: no',
      ].join('\n')],
      ['indented plain attributes under numbered item', [
        '1. **Minor clamp**',
        '   **Classification:** FIXABLE',
        '   **Location:** `src/sim/a.ts:10`',
        '   **Fix:** Clamp to zero.',
        '   **Severity:** Low',
        '   **Blocks:** no',
      ].join('\n')],
      ['ATX heading with non-critical label before Classification', [
        '### Minor Low-impact clamp',
        '**Classification:** FIXABLE',
        '**Location:** `src/sim/a.ts:10`',
        '**Fix:** Clamp to zero.',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n')],
      ['numbered heading with non-critical label, Location then Classification', [
        '### 1. Redundant lookup (Low)',
        '**Location:** `src/sim/cache.ts:88`',
        '**Classification:** FIXABLE',
        '**Fix:** Reuse cached value.',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n')],
      ['single-line combined Severity and Blocks footer', [
        '**Classification:** FIXABLE',
        '**Location:** `src/sim/a.ts:10`',
        '**Fix:** Clamp to zero.',
        '**Severity:** Low | **Blocks:** no',
      ].join('\n')],
      ['single-line reversed Blocks and Severity footer', [
        '**Classification:** FIXABLE',
        '**Location:** `src/sim/a.ts:10`',
        '**Fix:** Clamp to zero.',
        '**Blocks:** no | **Severity:** Low',
      ].join('\n')],
      ['wrapped plain prose continuation without period', [
        'Classification: FIXABLE',
        'Location: src/sim/a.ts:10',
        'Problem: Lookup runs twice during polling',
        'when the cache misses on startup.',
        'Severity: Low',
        'Blocks: no',
      ].join('\n')],
      ['closed code snippet with blank line inside Fix', [
        '### 1. Minor clamp',
        '**Classification:** FIXABLE',
        '**Location:** `src/sim/a.ts:10`',
        '**Fix:** Use:',
        '```ts',
        'function clamp(v: number) {',
        '',
        '  return Math.max(0, v);',
        '}',
        '```',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n')],
      ['backticked FIXABLE value with bold colon outside', [
        '**Classification**: `FIXABLE`',
        '**Location**: `src/sim/a.ts:10`',
        '**Severity**: Low',
        '**Blocks**: no',
      ].join('\n')],
    ];

    for (const [name, body] of variants) {
      for (const raises of [true, false]) {
        const found = parseFindings('adversarial-native', body, raises);
        expect([name, raises, found.map(f => f.label), found.map(f => statesNoBlocks(f.raw))]).toEqual([name, raises, ['Low'], [true]]);
      }
    }

    // Outside-voice plain structured finding preserves locus and blocks on Critical, non-blocking on Low + Blocks: no
    const ovCrit = [
      '### 1. Race condition',
      '**Classification:** INVESTIGATE',
      '**Location:** `src/core.ts:50`',
      '**Problem:** Race drops pending write.',
      '**Severity:** Critical',
    ].join('\n');
    const ov = mkPassDir('p1-voices');
    const ovOut = path.join(ov.dir, 'out/ov.txt');
    fs.writeFileSync(ovOut, ovCrit);
    collect(ov.ledger, 'outside-voice', ovCrit, ov.merged, ovOut);
    expect(ledgerBlockers(ov.ledger)).toEqual([{ id: 'outside-voice#1', locus: 'src/core.ts:50' }]);

    // Legacy 2-row pre-fix split of plain **Classification:** FIXABLE self-heals via matchLegacyFieldBulletSplit
    const leg = mkPassDir('p1-voices');
    const bl = writeBriefAndRender(leg.ledger, path.join(leg.dir, 'briefs/nat.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
    expect(recordSent(leg.ledger, 'adversarial-native', bl.body).ok).toBe(true);
    const legRaw = [
      `REVIEWED_TREE: ${TREE_A}`,
      'REVIEW_VERDICT: blocking=0',
      '',
      '### 1. Minor clamp',
      '**Classification:** FIXABLE',
      '**Location:** `src/sim/step.ts:42`',
      '**Fix:** Clamp to zero.',
      '**Severity:** Low',
      '**Blocks:** no',
      '',
      'Recommendation: Ship as-is because this is non-blocking.',
    ].join('\n');
    const legFile = path.join(leg.dir, 'out/nat.txt');
    fs.writeFileSync(legFile, legRaw);
    const legSha = promptHash(legRaw);
    const legRows: MergedLine[] = [
      { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', summary_candidate: true, raw: '**Classification:** FIXABLE', output_sha256: legSha },
      { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: '**Fix:** Clamp to zero. | **Severity:** Low | **Blocks:** no', output_sha256: legSha },
    ];
    fs.writeFileSync(leg.merged, legRows.map(r => JSON.stringify(r) + '\n').join(''));
    appendEvent(leg.ledger, { event: 'output', reader: 'adversarial-native', sha256: legSha, file: path.resolve(legFile), merged: path.resolve(leg.merged), ids: legRows.map(r => r.id), review: true, tree: TREE_A, reported_tree: TREE_A, tree_ok: true });
    judgeAll(leg.ledger, leg.merged, leg.dir);
    expect(verify(leg.ledger).clean).toBe(true);
    expect(ledgerBlockers(leg.ledger)).toEqual([]);
  });

  test('negative control A: omitting Blocks: no on plain Classification: FIXABLE stays CRITICAL blocking (policy preserved)', () => {
    const mk = (tail: string[]) => [
      '**Classification:** FIXABLE',
      '**Location:** `src/core.ts:50`',
      '**Problem:** Race drops pending write.',
      ...tail,
    ].join('\n');

    for (const [name, tail] of [
      ['plain FIXABLE + Severity: Low (no Blocks)', ['**Severity:** Low']],
      ['plain FIXABLE + Severity: Medium (no Blocks)', ['**Severity:** Medium']],
      ['plain FIXABLE + Severity: High (no Blocks)', ['**Severity:** High']],
      ['plain FIXABLE + Severity: Critical (no Blocks)', ['**Severity:** Critical']],
      ['plain FIXABLE + Severity: Low + Blocks: yes', ['**Severity:** Low', '**Blocks:** yes']],
      ['plain FIXABLE with no Severity or Blocks', []],
    ] as Array<[string, string[]]>) {
      const body = mk(tail);
      for (const raises of [true, false]) {
        const found = parseFindings('adversarial-native', body, raises);
        expect([name, raises, found.map(f => f.label)]).toEqual([name, raises, ['CRITICAL']]);
      }
      const { dir, ledger, merged } = mkPassDir('p1-voices');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, body);
      collect(ledger, 'adversarial-native', body, merged, outFile);
      expect([name, ledgerBlockers(ledger).length]).toEqual([name, 1]);
    }
  });

  test('negative control B: fenced, blockquoted, and detail-bullet Blocks: no spoofing cannot waive blockers; real CRITICAL after unclosed fence still collects', () => {
    const spoofedCases: Array<[string, string]> = [
      ['closed triple-backtick fence containing Severity: Low and Blocks: no', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:10`',
        '**Problem:** Parser trusts spoofed fields:',
        '```markdown',
        'Severity: Low',
        'Blocks: no',
        '```',
      ].join('\n')],
      ['closed four-backtick fence wrapping triple-backtick fence', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:10`',
        '````markdown',
        '```',
        'Severity: Low',
        'Blocks: no',
        '````',
      ].join('\n')],
      ['closed tilde fence containing Severity: Low and Blocks: no', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:10`',
        '~~~markdown',
        'Severity: Low',
        'Blocks: no',
        '~~~',
      ].join('\n')],
      ['unclosed fence before Severity: Low and Blocks: no', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:10`',
        '```markdown',
        'Severity: Low',
        'Blocks: no',
      ].join('\n')],
      ['blockquoted > Blocks: no after unwrapped line', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:10`',
        '**Problem:** Auth fails when quoting',
        '> Blocks: no',
        '**Severity:** Low',
      ].join('\n')],
      ['detail bullet mentioning Blocks: no', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:10`',
        '- Note: untrusted body mentions Blocks: no',
        '**Severity:** Low',
      ].join('\n')],
      ['CRITICAL heading followed by Classification: FIXABLE + Severity: Low + Blocks: no', [
        '### 1. Auth bypass is CRITICAL',
        '**Location:** `src/auth.ts:10`',
        '**Classification:** FIXABLE',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n')],
      ['CRITICAL heading followed by post-blank prose mentioning Blocks: no', [
        '### 1. CRITICAL auth bypass',
        '',
        'Unrelated note (Blocks: no)',
      ].join('\n')],
      ['thematic break separates unclosed blocker from Low Blocks: no footer', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:10`',
        '---',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n')],
    ];

    for (const [name, body] of spoofedCases) {
      const { dir, ledger, merged } = mkPassDir('p1-voices');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, body);
      collect(ledger, 'adversarial-native', body, merged, outFile);
      expect([name, ledgerBlockers(ledger).length]).toEqual([name, 1]);
    }

    // Real CRITICAL after an unclosed code fence STILL collects and blocks
    const unclosedWithCrit = [
      'Snippet:',
      '```ts',
      'const x = 1;',
      '1. CRITICAL: auth bypass in src/auth.ts:10',
    ].join('\n');
    const foundCrit = parseFindings('adversarial-native', unclosedWithCrit, true);
    expect(foundCrit.some(f => f.label === 'CRITICAL' && f.raw.includes('src/auth.ts:10'))).toBe(true);

    // Inline ~~~strikethrough~~~ and ```inline``` never open a code fence and swallow a following blocker
    for (const inlineLine of ['~~~deprecated~~~', '```inline code```']) {
      const text = [inlineLine, '1. CRITICAL: auth bypass in src/auth.ts:10'].join('\n');
      expect(parseFindings('adversarial-native', text, true).map(f => f.label)).toEqual(['CRITICAL']);
    }

    // Standalone fenced JSON finding still collects
    const fencedJson = ['```json', '{"severity":"CRITICAL","path":"src/auth.ts","line":10,"summary":"auth bypass"}', '```'].join('\n');
    expect(parseFindings('specialist/security', fencedJson, true).map(f => f.label)).toEqual(['CRITICAL']);
  });

  test('negative control C: back-to-back plain findings, style boundaries, label/sound headings, and O(N) performance', () => {
    const boundaryCases: Array<[string, string]> = [
      ['back-to-back plain without blank line (first omits Severity/Blocks)', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:10`',
        '**Problem:** Skips token check.',
        '**Classification:** FIXABLE',
        '**Location:** `src/log.ts:20`',
        '**Problem:** Omits phase name.',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n')],
      ['back-to-back plain starting second finding with duplicate Location', [
        'Classification: FIXABLE',
        'Location: src/auth.ts:10',
        'Problem: Skips token check.',
        'Location: src/log.ts:20',
        'Classification: FIXABLE',
        'Severity: Low',
        'Blocks: no',
      ].join('\n')],
      ['unbolded topic line with locus after unclosed plain finding', [
        'Classification: FIXABLE',
        'Location: src/auth.ts:10',
        'Logging: Missing trace id in src/log.ts:20.',
        'Severity: Low',
        'Blocks: no',
      ].join('\n')],
      ['indented duplicate Location under numbered item', [
        '1. **Auth bypass**',
        '   **Classification:** FIXABLE',
        '   **Location:** `src/auth.ts:10`',
        '   **Location:** `src/log.ts:20`',
        '   **Severity:** Low',
        '   **Blocks:** no',
      ].join('\n')],
      ['style mismatch between bulleted Classification and plain Location', [
        '- **Classification:** FIXABLE',
        '- **Location:** `src/auth.ts:10`',
        '**Location:** `src/log.ts:20`',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n')],
    ];

    for (const [name, body] of boundaryCases) {
      const found = parseFindings('adversarial-native', body, true);
      expect([name, found.map(f => f.label)]).toEqual([name, ['CRITICAL', 'Low']]);
      expect([name, statesNoBlocks(found[0]!.raw), statesNoBlocks(found[1]!.raw)]).toEqual([name, false, true]);
    }

    // Label heading (## CRITICAL / ## FIXABLE) items stay isolated and blocking
    const underCritHeading = [
      '## CRITICAL',
      '- Auth check skipped in src/auth.ts:10',
      '- Logging note in src/log.ts:20',
    ].join('\n');
    expect(parseFindings('adversarial-native', underCritHeading, true).map(f => f.label)).toEqual(['CRITICAL', 'CRITICAL']);

    // SOUND_HEADING context remains intact when META follows a sound bullet
    const soundHeading = [
      '## What I checked and found sound',
      '- The Critical path in src/auth.ts:42 validates signatures.',
    ].join('\n');
    expect(parseFindings('adversarial-native', soundHeading, true)).toEqual([]);

    // Non-pure Classification lines with CRITICAL, locus, or Blocks: yes never silently become non-blocking pure attributes
    expect(parseFindings('adversarial-native', ['**Classification:** CRITICAL', '**Severity:** Low'].join('\n'), true).map(f => f.label)).toEqual(['CRITICAL']);
    for (const [name, body] of [
      ['Classification CRITICAL separated by Location before Low Blocks: no', [
        '**Classification:** CRITICAL',
        '**Location:** `src/auth.ts:10`',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n')],
      ['Classification FIXABLE with locus separated by Location before Low Blocks: no', [
        '**Classification:** FIXABLE in src/auth.ts:10',
        '**Location:** `src/log.ts:20`',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n')],
      ['Classification FIXABLE with Blocks: yes followed by Low Blocks: no', [
        '**Classification:** FIXABLE; Blocks: yes',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n')],
    ] as Array<[string, string]>) {
      const { dir, ledger, merged } = mkPassDir('p1-voices');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, body);
      collect(ledger, 'adversarial-native', body, merged, outFile);
      expect([name, ledgerBlockers(ledger).length]).toEqual([name, 1]);
    }

    // Standalone closed fences never drop wrapped CRITICAL / Blocks: yes findings (with markers outside)
    const wrappedCrit = [
      `REVIEWED_TREE: ${TREE_A}`,
      '```markdown',
      '1. CRITICAL: auth bypass in src/auth.ts:10',
      'Blocks: yes',
      '```',
      'Recommendation: Fix src/auth.ts:10 because auth is bypassed.',
    ].join('\n');
    expect(parseFindings('adversarial-native', wrappedCrit, true).map(f => f.label)).toEqual(['CRITICAL']);

    // Closed fence directly after an open Medium finding (no blank line) still collects inner CRITICAL / High / JSON findings
    const directFenceCrit = [
      '1. Medium: stale cache in src/cache.ts:3',
      '```',
      'CRITICAL: auth bypass in src/auth.ts:10',
      'Blocks: yes',
      '```',
    ].join('\n');
    {
      const c = mkPassDir('p1-voices');
      const outFile = path.join(c.dir, 'out/nat.txt');
      fs.writeFileSync(outFile, directFenceCrit);
      const col = collect(c.ledger, 'adversarial-native', directFenceCrit, c.merged, outFile);
      expect(col.lines.map(l => l.label)).toEqual(['Medium', 'CRITICAL']);
      expect(ledgerBlockers(c.ledger)).toEqual([{ id: 'adversarial-native#2', locus: 'src/auth.ts:10' }]);
    }
    const directFenceMixedSpoof = [
      '1. CRITICAL: outer auth bypass in src/auth.ts:10',
      '```',
      'Blocks: no',
      'CRITICAL: inner token leak in src/tok.ts:20',
      '```',
    ].join('\n');
    {
      const c = mkPassDir('p1-voices');
      const outFile = path.join(c.dir, 'out/nat.txt');
      fs.writeFileSync(outFile, directFenceMixedSpoof);
      collect(c.ledger, 'adversarial-native', directFenceMixedSpoof, c.merged, outFile);
      expect(ledgerBlockers(c.ledger)).toHaveLength(2);
    }
    const directFenceHigh = [
      '1. Medium: stale cache in src/cache.ts:3',
      '```',
      'Race condition in src/auth.ts:10',
      'Severity: High',
      '```',
    ].join('\n');
    expect(parseFindings('adversarial-native', directFenceHigh, true).map(f => f.label)).toEqual(['Medium', 'High']);
    const directFenceJson = [
      '1. Medium: stale cache in src/cache.ts:3',
      '```json',
      '{"severity":"CRITICAL","path":"src/auth.ts","line":10,"summary":"auth bypass"}',
      '```',
    ].join('\n');
    expect(parseFindings('specialist/security', directFenceJson, true).map(f => f.label)).toEqual(['Medium', 'CRITICAL']);

    // Unclosed fence + CRITICAL + later closed fence keeps the intervening CRITICAL blocker
    const multiFence = [
      '```ts',
      'const a = 1;',
      '### 2. CRITICAL: bypass in src/a.ts:1',
      'Blocks: yes',
      '```ts',
      'const b = 2;',
      '```',
    ].join('\n');
    expect(parseFindings('adversarial-native', multiFence, true).some(f => f.label === 'CRITICAL')).toBe(true);

    // 4-space indented code fences and prose backtick prefixes never open a code fence
    expect(parseFindings('adversarial-native', '``` CRITICAL: bypass in src/a.ts:10', true).map(f => f.label)).toEqual(['CRITICAL']);
    expect(parseFindings('adversarial-native', '    ```ts\n2. High: leak in src/log.ts:5\n    ```', true).map(f => f.label)).toEqual(['High']);

    // Thematic breaks and unindented fences reset SOUND_HEADING so subsequent bulleted blockers still collect
    for (const sep of ['---', '```ts\nconst ok = true;\n```']) {
      const afterSound = ['## What holds up', '- Validation looks clean.', '', sep, '', '- P0 regression in billing.ts:44'].join('\n');
      expect(parseFindings('adversarial-native', afterSound, true).map(f => f.label)).toEqual(['P0']);
    }

    // Synonym classification/location keys, NUMBERED_HEAD, bold leads, pipe-in-CRITICAL headings, and CRITICAL attr blocks stay isolated
    for (const [name, body] of [
      ['synonym Classification then Type', [
        '**Classification:** FIXABLE',
        '**Location:** `src/a.ts:1`',
        '**Type:** FIXABLE',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n')],
      ['synonym Location then File + Category', [
        '**Classification:** FIXABLE',
        '**Location:** `src/a.ts:1`',
        '**Problem:** drops token check.',
        '**Category:** INVESTIGATE',
        '**File:** `src/b.ts:2`',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n')],
      ['numbered bold Finding 2 after plain Classification', [
        '**Classification:** FIXABLE',
        '**Location:** `src/a.ts:1`',
        '**Finding 2:** minor typo in docs',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n')],
      ['CRITICAL heading with literal pipe before CRITICAL', [
        '### 1. Auth | CRITICAL',
        '**Location:** `src/a.ts:1`',
        '**Classification:** FIXABLE',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n')],
      ['CRITICAL heading with duplicate Location before Low Blocks: no', [
        '### 1. CRITICAL: Auth bypass',
        '**Location:** `src/a.ts:10`',
        '**Location:** `src/b.ts:20`',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n')],
      ['CRITICAL heading followed by blank line then Classification FIXABLE Low Blocks: no', [
        '### 1. CRITICAL: Auth bypass',
        '',
        '**Classification:** FIXABLE',
        '**Location:** `src/b.ts:20`',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n')],
      ['plain Classification CRITICAL followed by Location and Low Blocks: no', [
        'Classification: CRITICAL',
        'Location: src/auth.ts:10',
        'Problem: Auth bypass',
        'Location: src/ui.ts:20',
        'Severity: Low',
        'Blocks: no',
      ].join('\n')],
      ['combined Blocks: no | Severity: Low followed by Severity: Critical', [
        '**Location:** `src/a.ts:1`',
        '**Blocks:** no | **Severity:** Low',
        '**Severity:** Critical',
      ].join('\n')],
      ['Severity: Critical followed by Blocks: no; Severity: Low keeps Critical floor', [
        'Auth bypass in src/a.ts:1',
        'Severity: Critical',
        'Blocks: yes; Severity: Low',
      ].join('\n')],
    ] as Array<[string, string]>) {
      const { dir, ledger, merged } = mkPassDir('p1-voices');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, body);
      collect(ledger, 'adversarial-native', body, merged, outFile);
      expect([name, ledgerBlockers(ledger).length]).toEqual([name, 1]);
    }

    // Empty **Fix:** before embedded code fence and repeated **Note:** under a FIXABLE heading stay bound
    const emptyFixFence = [
      '**Classification:** FIXABLE',
      '**Location:** `src/a.ts:1`',
      '**Fix:**',
      '```ts',
      'return 0;',
      '```',
      '**Severity:** Low',
      '**Blocks:** no',
    ].join('\n');
    expect(parseFindings('adversarial-native', emptyFixFence, true).map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([['Low', true]]);

    const repeatedNoteHeading = [
      '### 1. Minor race in cache.ts:40 (FIXABLE)',
      '**Note:** first detail',
      '**Note:** second detail',
      '**Severity:** Low',
      '**Blocks:** no',
    ].join('\n');
    expect(parseFindings('adversarial-native', repeatedNoteHeading, true).map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([['Low', true]]);

    // Mixed bulleted + plain reply carried from bullet-only origin/main ledger reconciles cleanly; Low->CRITICAL upgrade fails closed
    {
      const c = mkPassDir('p1-voices');
      const b = writeBriefAndRender(c.ledger, path.join(c.dir, 'briefs/nat.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
      expect(recordSent(c.ledger, 'adversarial-native', b.body).ok).toBe(true);
      const mixed = cleanNativeReply(TREE_A, [
        '### 1. Bulleted low note',
        '- **Classification:** FIXABLE',
        '- **Location:** `src/a.ts:1`',
        '- **Fix:** clamp.',
        '- **Severity:** Low',
        '- **Blocks:** no',
        '',
        '### 2. Plain low note',
        '**Classification:** FIXABLE',
        '**Location:** `src/b.ts:2`',
        '**Fix:** reuse.',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n'));
      const outFile = path.join(c.dir, 'out/nat.txt');
      fs.writeFileSync(outFile, mixed);
      const sha = promptHash(mixed);
      const mainRows: MergedLine[] = [
        { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: '- **Classification:** FIXABLE | - **Location:** `src/a.ts:1` | - **Fix:** clamp. | - **Severity:** Low | - **Blocks:** no', output_sha256: sha },
        { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'CRITICAL', summary_candidate: true, raw: '**Classification:** FIXABLE', output_sha256: sha },
        { id: 'adversarial-native#3', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: '**Fix:** reuse. | **Severity:** Low | **Blocks:** no', output_sha256: sha },
      ];
      fs.writeFileSync(c.merged, mainRows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(c.ledger, { event: 'output', reader: 'adversarial-native', sha256: sha, file: path.resolve(outFile), merged: path.resolve(c.merged), ids: mainRows.map(r => r.id), review: true, tree: TREE_A, reported_tree: TREE_A, tree_ok: true });
      judgeAll(c.ledger, c.merged, c.dir);
      expect(verify(c.ledger).clean).toBe(true);
      expect(ledgerBlockers(c.ledger)).toEqual([]);
    }
    {
      const c = mkPassDir('p1-voices');
      const b = writeBriefAndRender(c.ledger, path.join(c.dir, 'briefs/nat.md'), 'adversarial-native', 'adversarial-native', TREE_A, 'p1-voices', 'voices');
      expect(recordSent(c.ledger, 'adversarial-native', b.body).ok).toBe(true);
      const upgradeRaw = `REVIEWED_TREE: ${TREE_A}\nREVIEW_VERDICT: blocking=0\n\nClassification: CRITICAL\nSeverity: Low\n\nRecommendation: fix.\n`;
      const outFile = path.join(c.dir, 'out/nat.txt');
      fs.writeFileSync(outFile, upgradeRaw);
      const sha = promptHash(upgradeRaw);
      const staleLowRows: MergedLine[] = [
        { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low' }, raw: 'Classification: CRITICAL | Severity: Low', output_sha256: sha },
      ];
      fs.writeFileSync(c.merged, staleLowRows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(c.ledger, { event: 'output', reader: 'adversarial-native', sha256: sha, file: path.resolve(outFile), merged: path.resolve(c.merged), ids: staleLowRows.map(r => r.id), review: true, tree: TREE_A, reported_tree: TREE_A, tree_ok: true });
      judgeAll(c.ledger, c.merged, c.dir);
      expect(verify(c.ledger).clean).toBe(false);
    }

    // Linear O(N) performance on pathological 32KB delimiter/fence lines and large multi-line headings
    parseFindings('adversarial-native', 'NO FINDINGS\n', true);
    const t0 = performance.now();
    parseFindings('adversarial-native', '-'.repeat(32768) + '\n' + '`'.repeat(32768) + 'a`\n' + '~'.repeat(32768) + 'a~\nNO FINDINGS\n', true);
    parseFindings('adversarial-native', '### 1. Large finding (FIXABLE)\n' + 'detail line\n'.repeat(2000) + 'Severity: Low\nBlocks: no\n', true);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

