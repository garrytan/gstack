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
  rank, statesNoBlocks,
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

  test('negative control 3: omitting Blocks: no with High, Critical, Blocks: yes, unrated FIXABLE, or lead FIXABLE: still fails closed as blocking while Classification: FIXABLE + Low stays Low', () => {
    const mk = (tail: string[]) => [
      '- **Classification:** FIXABLE',
      '- **Location:** `src/core.ts:50`',
      '- **Problem:** Race drops pending write.',
      ...tail,
    ].join('\n');

    for (const [name, tail] of [
      ['FIXABLE + Severity: High (no Blocks)', ['- Severity: High']],
      ['FIXABLE + Severity: Critical (no Blocks)', ['- Severity: Critical']],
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

    // Classification: FIXABLE attribute paired with Severity: Low (without Blocks: yes) stays Low instead of phantom CRITICAL
    for (const raises of [true, false]) {
      expect(parseFindings('adversarial-native', mk(['- Severity: Low']), raises).map(f => f.label)).toEqual(['Low']);
    }
    const lowDir = mkPassDir('p1-voices');
    const lowOut = path.join(lowDir.dir, 'out/nat-low.txt');
    fs.writeFileSync(lowOut, mk(['- Severity: Low']));
    collect(lowDir.ledger, 'adversarial-native', mk(['- Severity: Low']), lowDir.merged, lowOut);
    expect(ledgerBlockers(lowDir.ledger)).toEqual([]);

    // Lead FIXABLE: + Severity: Low (no Blocks: no) still fails closed as CRITICAL
    const leadLow = 'FIXABLE: race drops pending write in src/core.ts:50\nSeverity: Low';
    for (const raises of [true, false]) {
      expect(parseFindings('adversarial-native', leadLow, raises).map(f => f.label)).toEqual(['CRITICAL']);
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

const CLASS_ATTR_WORKDIR = (() => {
  const p = path.resolve('/workspace/sample-repo');
  try { return fs.realpathSync(p); } catch { return p; }
})();
const CLASS_ATTR_TREE = `${'a'.repeat(40)} ${CLASS_ATTR_WORKDIR}`;

function collectAndVerifyClassAttr(reader: string, output: string, raises = true) {
  const c = mkPassDir('p1-class-attr');
  const briefFile = path.join(c.dir, 'briefs/brief.md');
  const outFile = path.join(c.dir, 'out/reply.txt');
  const brief = `Review brief for ${reader} on ${CLASS_ATTR_TREE}\n`;
  fs.writeFileSync(briefFile, brief);
  appendEvent(c.ledger, {
    event: 'rendered',
    reader,
    role: reader.split(/[/#]/)[0],
    file: briefFile,
    sha256: promptHash(brief),
    bytes: Buffer.byteLength(brief),
    pass: 'p1',
    stage: 'voices',
    workdir: CLASS_ATTR_WORKDIR,
    tree: CLASS_ATTR_TREE,
    verdict: 1,
  });
  expect(recordSent(c.ledger, reader, brief).ok).toBe(true);
  fs.writeFileSync(outFile, output);
  const collected = collect(c.ledger, reader, output, c.merged, outFile, undefined, undefined, raises);
  const lines = fs.existsSync(c.merged) ? readJsonl<MergedLine>(c.merged) : [];
  const judgedFile = path.join(c.dir, 'judged.jsonl');
  const judged: JudgedLine[] = lines.map(m => ({ id: m.id, severity: m.label }));
  fs.writeFileSync(judgedFile, judged.map(j => JSON.stringify(j) + '\n').join(''));
  expect(recordJudgment(c.ledger, lines, judged, judgedFile, c.merged).ok).toBe(true);
  return {
    collected,
    lines,
    blockers: ledgerBlockers(c.ledger),
    verified: verify(c.ledger),
  };
}

/**
 * Historical parser failure fixture 1: native adversarial review listing Medium and Low
 * findings with non-bulleted "**Classification:** FIXABLE" lines after Location/Problem
 * attributes and blank lines. Previously, each "**Classification:** FIXABLE" line split
 * off into a standalone phantom CRITICAL blocker or promoted Medium/Low to CRITICAL.
 */
const HISTORICAL_NON_BULLET_MED_LOW_REPLY = [
  `REVIEWED_TREE: ${CLASS_ATTR_TREE}`,
  'REVIEW_VERDICT: blocking=0',
  '',
  '### 1. [Medium] Retry jitter can clamp to zero on clock skew',
  '',
  '**Location:** `src/net/retry.ts:48`',
  '**Problem:** Backoff jitter subtracts elapsed monotonic delta without guarding against zero.',
  '**Impact:** Causes an immediate retry once per skew event; retry budget still bounds attempts.',
  '**Fix:** Clamp computed delay with `Math.max(minDelayMs, delay)`.',
  '**Classification:** FIXABLE',
  '',
  '### 2. Redundant header normalization in response logger',
  '',
  '**Severity:** Low',
  '**Location:** `src/http/logger.ts:112`',
  '**Problem:** Header keys are lowercased twice before formatting the debug line.',
  '**Classification:** FIXABLE',
  '',
  '### 3. Empty-batch diagnostic omits worker id',
  '',
  '**Classification:** FIXABLE',
  '',
  '**Location:** `src/jobs/worker.ts:73`',
  '',
  '**Problem:** Warning message leaves out `workerId` when the batch array is empty.',
  '',
  '**Severity:** Low',
  '',
  'Recommendation: Ship as-is because none of the three findings reaches the blocking floor.',
].join('\n');

/**
 * Historical parser failure fixture 2: mixed severity review with one real CRITICAL
 * blocker alongside Medium and Low notes that carry bulleted and reordered
 * "**Classification:** FIXABLE" attributes (without repeating Blocks: no).
 */
const HISTORICAL_MIXED_BLOCKER_AND_NOTES_REPLY = [
  `REVIEWED_TREE: ${CLASS_ATTR_TREE}`,
  'REVIEW_VERDICT: blocking=1 at=src/auth/session.ts:64',
  '',
  '### 1. Session refresh skips signature check when cookie suffix is empty',
  '- **Location:** `src/auth/session.ts:64`',
  '- **Problem:** Split on "." in `src/auth/session.ts:64` accepts an empty trailing segment and bypasses HMAC verification.',
  '- **Severity:** Critical',
  '- **Classification:** FIXABLE',
  '',
  '### 2. Stale metric label on timeout retry',
  '- **Classification:** FIXABLE',
  '- **Location:** `src/metrics/counters.ts:29`',
  '- **Problem:** Timeout retries increment the generic error counter instead of timeout_retry.',
  '- **Severity:** Medium',
  '',
  '### 3. Verbose debug line logs normalized options object',
  '- **Location:** `src/cli/options.ts:15`',
  '- **Severity:** Low',
  '- **Classification:** FIXABLE',
  '',
  'Recommendation: Fix src/auth/session.ts:64 before merging; findings 2 and 3 are non-blocking.',
].join('\n');

describe('CLASSIFICATION_ATTR binding and Medium/Low non-inflation', () => {
  test('historical non-bullet Medium/Low fixture collects 3 non-blocking findings with 0 phantom CRITICALs and verdict agreement', () => {
    for (const raises of [true, false]) {
      const parsed = parseReply('adversarial-native', HISTORICAL_NON_BULLET_MED_LOW_REPLY, raises, true);
      expect(parsed.findings.map(f => f.label)).toEqual(['Medium', 'Low', 'Low']);
      expect(parsed.verdict).toEqual({ state: 'valid', parsed: 0, declared: 0, agrees: true });
      expect(parsed.findings.every(f => f.raw.includes('**Classification:** FIXABLE'))).toBe(true);
    }

    const res = collectAndVerifyClassAttr('adversarial-native', HISTORICAL_NON_BULLET_MED_LOW_REPLY, true);
    expect(res.lines.map(l => l.label)).toEqual(['Medium', 'Low', 'Low']);
    expect(res.blockers).toEqual([]);
    expect(res.verified.clean).toBe(true);
  });

  test('historical mixed fixture keeps the real CRITICAL blocker while keeping Medium/Low Classification: FIXABLE rows non-blocking', () => {
    for (const raises of [true, false]) {
      const parsed = parseReply('adversarial-native', HISTORICAL_MIXED_BLOCKER_AND_NOTES_REPLY, raises, true);
      expect(parsed.findings.map(f => f.label.toUpperCase())).toEqual(['CRITICAL', 'MEDIUM', 'LOW']);
      expect(parsed.findings.slice(1).map(f => f.label)).toEqual(['Medium', 'Low']);
      expect(parsed.verdict).toEqual({ state: 'valid', parsed: 1, declared: 1, agrees: true });
    }

    const res = collectAndVerifyClassAttr('adversarial-native', HISTORICAL_MIXED_BLOCKER_AND_NOTES_REPLY, true);
    expect(res.lines.map(l => l.label)).toEqual(['Critical', 'Medium', 'Low']);
    expect(res.blockers).toEqual([{ id: 'adversarial-native#1', locus: 'src/auth/session.ts:64' }]);
    expect(res.verified.clean).toBe(true);
  });

  test('legacy pre-PR non-bullet ledger with heading + Classification: FIXABLE reconciles cleanly and still rejects tampering', () => {
    const c = mkPassDir('p1-legacy-nonbullet');
    const briefFile = path.join(c.dir, 'briefs/nat.md');
    const outFile = path.join(c.dir, 'out/nat.txt');
    const brief = `Review brief for adversarial-native on ${CLASS_ATTR_TREE}\n`;
    fs.writeFileSync(briefFile, brief);
    appendEvent(c.ledger, {
      event: 'rendered',
      reader: 'adversarial-native',
      role: 'adversarial-native',
      file: briefFile,
      sha256: promptHash(brief),
      bytes: Buffer.byteLength(brief),
      pass: 'p1',
      stage: 'voices',
      workdir: CLASS_ATTR_WORKDIR,
      tree: CLASS_ATTR_TREE,
      verdict: 1,
    });
    expect(recordSent(c.ledger, 'adversarial-native', brief).ok).toBe(true);
    fs.writeFileSync(outFile, HISTORICAL_NON_BULLET_MED_LOW_REPLY);
    const sha = promptHash(HISTORICAL_NON_BULLET_MED_LOW_REPLY);
    // Exact pre-grouping rows that groupFieldBullets=false emitted for HISTORICAL_NON_BULLET_MED_LOW_REPLY
    const legacyRows: MergedLine[] = [
      {
        id: 'adversarial-native#1',
        reader: 'adversarial-native',
        label: 'Medium',
        raw: '### 1. [Medium] Retry jitter can clamp to zero on clock skew | **Location:** `src/net/retry.ts:48` | **Problem:** Backoff jitter subtracts elapsed monotonic delta without guarding against zero. | **Impact:** Causes an immediate retry once per skew event; retry budget still bounds attempts. | **Fix:** Clamp computed delay with `Math.max(minDelayMs, delay)`.',
        output_sha256: sha,
      },
      { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'CRITICAL', summary_candidate: true, raw: '**Classification:** FIXABLE', output_sha256: sha },
      { id: 'adversarial-native#3', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low' }, raw: '### 2. Redundant header normalization in response logger | **Severity:** Low', output_sha256: sha },
      { id: 'adversarial-native#4', reader: 'adversarial-native', label: 'CRITICAL', summary_candidate: true, raw: '**Classification:** FIXABLE', output_sha256: sha },
      { id: 'adversarial-native#5', reader: 'adversarial-native', label: 'CRITICAL', summary_candidate: true, raw: '**Classification:** FIXABLE', output_sha256: sha },
      {
        id: 'adversarial-native#6',
        reader: 'adversarial-native',
        label: 'Low',
        stated: { severity: 'Low' },
        raw: '**Problem:** Warning message leaves out `workerId` when the batch array is empty. | **Severity:** Low',
        output_sha256: sha,
      },
    ];
    fs.writeFileSync(c.merged, legacyRows.map(r => JSON.stringify(r) + '\n').join(''));
    appendEvent(c.ledger, {
      event: 'output',
      reader: 'adversarial-native',
      sha256: sha,
      file: path.resolve(outFile),
      merged: path.resolve(c.merged),
      ids: legacyRows.map(r => r.id),
      review: true,
      tree: CLASS_ATTR_TREE,
      reported_tree: CLASS_ATTR_TREE,
      tree_ok: true,
    });
    judgeAll(c.ledger, c.merged, c.dir);
    expect(verify(c.ledger).clean).toBe(true);
    expect(ledgerBlockers(c.ledger)).toEqual([]);

    // Tampering with a legacy row still fails closed
    legacyRows[4]!.raw = '**Classification:** FIXABLE (edited)';
    fs.writeFileSync(c.merged, legacyRows.map(r => JSON.stringify(r) + '\n').join(''));
    expect(verify(c.ledger).clean).toBe(false);
  });

  test.each([
    ['numbered heading Medium + trailing Classification: FIXABLE', [
      '### 1. Boundary clamp (Medium)',
      '**Location:** `src/sim/step.ts:42`',
      '**Classification:** FIXABLE',
    ], 'Medium'],
    ['bold lead Low + blank line + Classification: FIXABLE', [
      '1. **Low** — `src/sim/step.ts:42`: Redundant clamp check.',
      '',
      '**Classification:** FIXABLE',
    ], 'Low'],
    ['bulleted Classification: FIXABLE before Severity: Medium (no Blocks)', [
      '### 1. Redundant lookup',
      '- **Classification:** FIXABLE',
      '- **Location:** `src/cache.ts:12`',
      '- **Problem:** Looks up key twice on empty batch.',
      '- **Severity:** Medium',
    ], 'Medium'],
    ['bulleted Severity: Low before Classification: FIXABLE', [
      '### 1. Redundant lookup',
      '- **Severity:** Low',
      '- **Location:** `src/cache.ts:12`',
      '- **Problem:** Looks up key twice on empty batch.',
      '- **Classification:** FIXABLE',
    ], 'Low'],
    ['reordered Classification: FIXABLE between Location and Severity with blank lines', [
      '### 1. Redundant lookup',
      '',
      '**Location:** `src/cache.ts:12`',
      '',
      '**Classification:** FIXABLE',
      '',
      '**Severity:** Medium',
    ], 'Medium'],
    ['Severity: Medium + blank line + Location + blank line + Classification: FIXABLE', [
      '### 1. Redundant lookup',
      '',
      '**Severity:** Medium',
      '',
      '**Location:** `src/cache.ts:12`',
      '',
      '**Classification:** FIXABLE',
    ], 'Medium'],
    ['unnumbered bold heading Medium + Location + Classification: FIXABLE', [
      '**Redundant lookup in `src/cache.ts:12` — Medium**',
      '',
      '**Location:** `src/cache.ts:12`',
      '**Classification:** FIXABLE',
    ], 'Medium'],
    ['backticked FIXABLE and Category/Class/Disposition aliases', [
      '### 1. Minor warning',
      '- **Location:** `src/log.ts:8`',
      '- **Severity:** Low',
      '- **Disposition:** `FIXABLE`',
    ], 'Low'],
    ['Classification: INVESTIGATE binds without splitting into a second row', [
      '### 1. [Medium] Unclear timeout constant',
      '**Location:** `src/net.ts:21`',
      '**Classification:** INVESTIGATE',
    ], 'Medium'],
    ['colon outside bold (**Classification**: FIXABLE) with trailing period', [
      '### 1. [Low] Redundant copy',
      '**Classification**: FIXABLE.',
    ], 'Low'],
    ['Medium LABEL_HEADING with bulleted Classification: FIXABLE + Location keeps one Medium row', [
      '## Medium',
      '- **Classification:** FIXABLE',
      '- **Location:** `src/cache.ts:12`',
    ], 'Medium'],
    ['Severity: High + Classification: FIXABLE + Blocks: no stays High in either order (Classification first)', [
      '- **Classification:** FIXABLE',
      '- **Location:** `src/parse.ts:19`',
      '- **Severity:** High',
      '- **Blocks:** no',
    ], 'High'],
    ['Severity: High + Classification: FIXABLE + Blocks: no stays High in either order (Severity first)', [
      '- **Severity:** High',
      '- **Location:** `src/parse.ts:19`',
      '- **Classification:** FIXABLE',
      '- **Blocks:** no',
    ], 'High'],
    ['High LABEL_HEADING + bulleted Classification: FIXABLE + Severity: Low + Blocks: no keeps High', [
      '## High',
      '- **Classification:** FIXABLE',
      '- **Severity:** Low',
      '- **Blocks:** no',
    ], 'High'],
    ['inline (FIXABLE) heading + Classification: FIXABLE + Severity: Low + Blocks: no lowers to Low (GST-1031 ruling A)', [
      '### 1. Queue race in src/queue.ts:31 (FIXABLE)',
      '**Classification:** FIXABLE',
      '**Severity:** Low',
      '**Blocks:** no',
    ], 'Low'],
    ['namesOnly heading + Classification: FIXABLE + explicit Severity: Low stays Low', [
      '### 1. The HIGH write path skips lock in src/pay.ts:88',
      '**Classification:** FIXABLE',
      '**Severity:** Low',
    ], 'Low'],
    ['Classification: INVESTIGATE before Location and Severity stays one Medium row', [
      '### 1. Unclear retry timeout',
      '**Classification:** INVESTIGATE',
      '**Location:** `src/net.ts:21`',
      '**Severity:** Medium',
    ], 'Medium'],
    ['bulleted Classification: FIXABLE + Fix mentioning helper file stays one Low row', [
      '- **Classification:** FIXABLE',
      '- **Location:** `src/cache.ts:10`',
      '- **Fix:** Also trim key in `src/cache-helper.ts:22`.',
      '- **Severity:** Low',
    ], 'Low'],
  ])('positive case: %s', (_name, lines, expected) => {
    const body = (lines as string[]).join('\n');
    for (const raises of [true, false]) {
      const found = parseFindings('adversarial-native', body, raises);
      expect(found.map(f => f.label)).toEqual([expected]);
    }
  });

  test('non-native readers bind Classification: FIXABLE / INVESTIGATE without splitting or escalating High to CRITICAL', () => {
    const body = [
      '### 1. Minor copy drift',
      '- **Location:** `src/ui.ts:14`',
      '- **Severity:** Low',
      '- **Classification:** FIXABLE',
      '',
      '### 2. Retry policy question',
      '- **Location:** `src/net.ts:44`',
      '- **Severity:** Medium',
      '- **Classification:** INVESTIGATE',
      '',
      '### 3. [High] Missing cache invalidation in src/cache.ts:10',
      '**Classification:** FIXABLE',
      '**Severity:** High',
      '',
      '### 4. [High] Stale token TTL in src/auth.ts:22',
      '**Classification:** FIXABLE',
      '**Severity:** High',
      '**Blocks:** no',
      '',
      '### 5. Duplicate lookup before severity line',
      '**Classification:** FIXABLE',
      '**Location:** `src/cache.ts:12`',
      '**Severity:** Low',
    ].join('\n');
    for (const reader of ['outside-voice', 'red-team', 'fix-check', 'specialist/testing']) {
      for (const raises of [true, false]) {
        expect(parseFindings(reader, body, raises).map(f => f.label)).toEqual(['Low', 'Medium', 'High', 'High', 'Low']);
      }
    }
  });

  test('CLASSIFICATION_ATTR regex and multi-line lookahead run in linear time', () => {
    const line = `**Classification:** ${'*'.repeat(50_000)}!`;
    const t0 = performance.now();
    expect(parseFindings('adversarial-native', line, true)).toEqual([]);
    // gstack-timing-ok: ReDoS linear-time scaling contract bound on 50KB pathological input
    expect(performance.now() - t0).toBeLessThan(2000);

    const many = Array.from({ length: 1000 }, (_, i) => [
      `${i + 1}. **Low** — \`src/f${i}.ts:10\`: Minor note ${i}.`,
      '**Classification:** FIXABLE',
    ].join('\n')).join('\n');
    const t1 = performance.now();
    const parsed = parseFindings('adversarial-native', many, true);
    expect(parsed.length).toBe(1000);
    expect(parsed.every(f => f.label === 'Low')).toBe(true);
    // gstack-timing-ok: O(N) lookahead scaling contract bound on 1,000-finding document
    expect(performance.now() - t1).toBeLessThan(2000);
  });
});

describe('fail-closed negative controls for CLASSIFICATION_ATTR', () => {
  test.each([
    ['real CRITICAL heading + Classification: FIXABLE', [
      '### 1. CRITICAL: skips auth check in src/auth.ts:10',
      '**Classification:** FIXABLE',
    ]],
    ['explicit CRITICAL suffix heading + Classification: FIXABLE + Severity: Low keeps CRITICAL floor', [
      '### 1. Auth bypass (CRITICAL)',
      '**Classification:** FIXABLE',
      '**Severity:** Low',
    ]],
    ['explicit P0 suffix heading + Classification: FIXABLE + Severity: Low keeps P0 floor', [
      '### 1. Auth bypass (P0)',
      '**Classification:** FIXABLE',
      '**Severity:** Low',
    ]],
    ['Critical LABEL_HEADING + bulleted Classification: FIXABLE + Severity: Low keeps Critical floor', [
      '## Critical',
      '- **Classification:** FIXABLE',
      '- **Severity:** Low',
    ]],
    ['High LABEL_HEADING + bulleted Classification: FIXABLE + Severity: Low without Blocks: no stays CRITICAL', [
      '## High',
      '- **Classification:** FIXABLE',
      '- **Severity:** Low',
    ]],
    ['FIXABLE LABEL_HEADING + bulleted Classification: FIXABLE + Severity: Low without Blocks: no stays CRITICAL', [
      '## FIXABLE',
      '- **Classification:** FIXABLE',
      '- **Severity:** Low',
    ]],
    ['Severity: Critical + Classification: FIXABLE (Severity first)', [
      '### 1. Skips auth check',
      '**Location:** `src/auth.ts:10`',
      '**Severity:** Critical',
      '**Classification:** FIXABLE',
    ]],
    ['Classification: FIXABLE + Severity: Critical (Classification first)', [
      '### 1. Skips auth check',
      '**Classification:** FIXABLE',
      '**Location:** `src/auth.ts:10`',
      '**Severity:** Critical',
    ]],
    ['Medium + Blocks: yes + Classification: FIXABLE', [
      '### 1. Cache poisoning in src/cache.ts:10',
      '**Severity:** Medium',
      '**Blocks:** yes',
      '**Classification:** FIXABLE',
    ]],
    ['Classification: FIXABLE + Severity: Low + Blocks: yes', [
      '### 1. Cache poisoning in src/cache.ts:10',
      '**Classification:** FIXABLE',
      '**Severity:** Low',
      '**Blocks:** yes',
    ]],
    ['Classification: FIXABLE + Blocks: yes + Severity: Low', [
      '### 1. Cache poisoning in src/cache.ts:10',
      '**Classification:** FIXABLE',
      '**Blocks:** yes',
      '**Severity:** Low',
    ]],
    ['unrated standalone Classification: FIXABLE', [
      '### 1. Missing lock around balance write in src/pay.ts:88',
      '**Classification:** FIXABLE',
    ]],
    ['unrated bulleted Classification: FIXABLE with Location only', [
      '- **Classification:** FIXABLE',
      '- **Location:** `src/pay.ts:88`',
      '- **Problem:** Missing lock around balance write.',
    ]],
    ['lead FIXABLE: + Severity: Low without Blocks: no', [
      'FIXABLE: race condition in src/queue.ts:31',
      'Severity: Low',
    ]],
    ['heading with inline (FIXABLE) + Classification: FIXABLE + Severity: Medium without Blocks: no', [
      '### 1. Queue race in src/queue.ts:31 (FIXABLE)',
      '**Classification:** FIXABLE',
      '**Severity:** Medium',
    ]],
    ['High heading + Classification: FIXABLE without Blocks: no', [
      '### 1. [High] Unchecked null pointer in src/parse.ts:19',
      '**Classification:** FIXABLE',
    ]],
    ['High heading + closingSummary denial + Classification: FIXABLE + Severity: High stays CRITICAL on both classes', [
      '### 1. [High] Auth bypass in src/auth.ts:10',
      'I found no CRITICAL issues.',
      '**Classification:** FIXABLE',
      '**Severity:** High',
    ]],
    ['Severity: High + Classification: FIXABLE without Blocks: no (Severity first)', [
      '### 1. Unchecked null pointer',
      '- **Severity:** High',
      '- **Location:** `src/parse.ts:19`',
      '- **Classification:** FIXABLE',
    ]],
    ['Classification: FIXABLE + Severity: High without Blocks: no (Classification first)', [
      '### 1. Unchecked null pointer',
      '- **Classification:** FIXABLE',
      '- **Location:** `src/parse.ts:19`',
      '- **Severity:** High',
    ]],
    ['Low heading + Classification: FIXABLE upgraded by Severity: High without Blocks: no', [
      '### 1. [Low] Unchecked null pointer in src/parse.ts:19',
      '**Classification:** FIXABLE',
      '**Severity:** High',
    ]],
    ['Low heading + Classification: FIXABLE upgraded by Impact: High without Blocks: no preserves gate monotonicity', [
      '### 1. [Low] Cache lookup',
      '**Classification:** FIXABLE',
      '**Impact:** High — drops pending writes in src/cache.ts:12',
    ]],
    ['Low heading + Classification: FIXABLE upgraded by multi-label Severity: Low/High preserves gate monotonicity', [
      '### 1. [Low] Cache lookup in src/cache.ts:12',
      '**Classification:** FIXABLE',
      '**Severity:** Low/High',
    ]],
    ['Low heading + Classification: FIXABLE upgraded by prose Severity: High preserves gate monotonicity', [
      '### 1. [Low] Unchecked null pointer in src/parse.ts:19',
      '**Classification:** FIXABLE',
      'This crashes the daemon on startup. Severity: High.',
    ]],
    ['namesOnly heading ("the HIGH write path") + unrated Classification: FIXABLE blocks on both classes', [
      '### 1. The HIGH write path skips lock in src/pay.ts:88',
      '**Classification:** FIXABLE',
    ]],
    ['closingSummary prose heading + unrated Classification: FIXABLE blocks on both classes', [
      '### 1. Lock skipped on debit; no CRITICAL findings.',
      '**Classification:** FIXABLE',
    ]],
    ['closingSummary prose line (syntheticInfo) + unrated Classification: FIXABLE blocks on both classes', [
      'Lock skipped on debit; no CRITICAL findings.',
      '**Classification:** FIXABLE',
    ]],
    ['single-line pipe Classification: FIXABLE | Severity: High stays CRITICAL on both classes', [
      '**Classification:** FIXABLE | Severity: High',
    ]],
    ['table row with | **Classification:** FIXABLE | Severity: High | stays CRITICAL on both classes', [
      '| **Classification:** FIXABLE | Severity: High |',
    ]],
    ['lowercase Classification: fixable under unrated heading does not consume classified slot before real Classification: FIXABLE', [
      '### 1. Missing lock around balance write in src/pay.ts:88',
      '**Classification:** fixable',
      '**Classification:** FIXABLE',
    ]],
    ['Classification line with extra CRITICAL prose does not match CLASSIFICATION_ATTR', [
      '### 1. [Low] Minor note',
      '**Classification:** FIXABLE — CRITICAL auth bypass in src/auth.ts:10',
    ]],
  ])('stays blocking CRITICAL on both classes: %s', (_name, lines) => {
    const body = (lines as string[]).join('\n');
    for (const raises of [true, false]) {
      const found = parseFindings('adversarial-native', body, raises);
      const blocking = found.filter(f => (f.label.toUpperCase() === 'CRITICAL' || f.label.toUpperCase() === 'P0') && !statesNoBlocks(f.raw));
      expect(blocking.length).toBeGreaterThanOrEqual(1);
      const res = collectAndVerifyClassAttr('adversarial-native', `REVIEWED_TREE: ${CLASS_ATTR_TREE}\nREVIEW_VERDICT: blocking=1\n\n${body}\n`, raises);
      expect(res.collected.verdict?.agrees).toBe(true);
      expect(res.lines.every(l => !l.id.includes('#v'))).toBe(true);
      expect(res.verified.clean).toBe(true);
      expect(res.blockers.length).toBeGreaterThanOrEqual(1);
      expect(judge(res.lines, res.lines.map(l => ({ id: l.id, severity: 'Low', reason: 'attempting downgrade' }))).ok).toBe(false);
    }
  });

  test('separate findings never merge across headings, blank lines, list-style breaks, or repeated/synonym Location attributes', () => {
    const cases: Array<[string, string, string[]]> = [
      ['Low finding followed by blank line + plain prose + unrated Classification: FIXABLE', [
        '1. **Low** — `src/log.ts:5`: Minor formatting note.',
        '',
        'The auth middleware skips signature verification on fallback routes.',
        '**Classification:** FIXABLE',
      ].join('\n'), ['Low', 'CRITICAL']],
      ['Low numbered item followed by blank line + bulleted unrated Classification: FIXABLE finding', [
        '1. **Low** — `src/log.ts:5`: Minor note.',
        '',
        '- **Classification:** FIXABLE',
        '- **Location:** `src/auth.ts:40`',
        '- **Problem:** Auth middleware skips signature verification.',
      ].join('\n'), ['Low', 'CRITICAL']],
      ['Medium heading + Location followed by blank line + second Location + unrated Classification: FIXABLE', [
        '### 1. [Medium] Minor note',
        '**Location:** `src/a.ts:1`',
        '',
        '**Location:** `src/auth.ts:40`',
        '**Problem:** Auth middleware skips signature verification.',
        '**Classification:** FIXABLE',
      ].join('\n'), ['Medium', 'CRITICAL']],
      ['Location before Severity: Low followed by blank line + second Location + unrated Classification: FIXABLE', [
        '### 1. Minor note',
        '**Location:** `src/log.ts:5`',
        '**Severity:** Low',
        '',
        '**Location:** `src/auth.ts:40`',
        '**Problem:** Auth middleware skips signature verification.',
        '**Classification:** FIXABLE',
      ].join('\n'), ['Low', 'CRITICAL']],
      ['bulleted unrated Classification: FIXABLE followed by blank line + bulleted Issue + Severity: Low', [
        '- **Classification:** FIXABLE',
        '- **Location:** `src/auth.ts:10`',
        '- **Problem:** Auth bypass skips HMAC check.',
        '',
        '- **Issue:** Missing trace id in `src/log.ts:20`.',
        '- **Severity:** Low',
      ].join('\n'), ['CRITICAL', 'Low']],
      ['blank-separated Location + Classification: FIXABLE followed by second Location + Severity: Low', [
        '**Location:** `src/auth.ts:10`',
        '',
        '**Classification:** FIXABLE',
        '',
        '**Location:** `src/log.ts:20`',
        '**Severity:** Low',
      ].join('\n'), ['CRITICAL', 'Low']],
      ['blank-separated File + Disposition: FIXABLE followed by Location + Severity: Low', [
        '**File:** `src/auth.ts:10`',
        '',
        '**Disposition:** FIXABLE',
        '',
        '**Location:** `src/log.ts:20`',
        '**Severity:** Low',
      ].join('\n'), ['CRITICAL', 'Low']],
      ['Medium finding followed by numbered finding + unrated Classification: FIXABLE', [
        '1. **Medium** — `src/log.ts:5`: Minor formatting note.',
        '',
        '2. Auth middleware skips signature check in `src/auth.ts:40`.',
        '**Classification:** FIXABLE',
      ].join('\n'), ['Medium', 'CRITICAL']],
      ['two non-bulleted findings separated by repeated Location attribute (first unrated, second Low)', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:10`',
        '**Problem:** Skips token verification.',
        '**Location:** `src/log.ts:20`',
        '**Classification:** FIXABLE',
        '**Problem:** Omits phase tag.',
        '**Severity:** Low',
      ].join('\n'), ['CRITICAL', 'Low']],
      ['table row followed by Classification: FIXABLE never binds into table row', [
        '| Medium | minor warning in src/log.ts:5 |',
        '**Classification:** FIXABLE',
      ].join('\n'), ['Medium', 'CRITICAL']],
      ['heading with locus followed by blank line + Problem + distinct Location + unrated Classification: FIXABLE', [
        '### 1. [Medium] Note in src/a.ts:1',
        '',
        '**Problem:** Auth bypass.',
        '**Location:** src/auth.ts:40',
        '**Classification:** FIXABLE',
      ].join('\n'), ['Medium', 'CRITICAL']],
      ['heading with extensionless bin/*:line followed by File with distinct bin/*:line + unrated Classification: FIXABLE', [
        '### 1. [Medium] Minor note in bin/gstack-ship:12',
        '**File:** bin/gstack-review:40',
        '**Classification:** FIXABLE',
      ].join('\n'), ['Medium', 'CRITICAL']],
      ['contiguous bulleted unrated Classification: FIXABLE followed by synonym Path/Issue + Severity: Low never downgrades', [
        '- **Classification:** FIXABLE',
        '- **Location:** src/auth.ts:10',
        '- **Problem:** Auth bypass.',
        '- **Path:** src/log.ts:20',
        '- **Issue:** Minor note.',
        '- **Severity:** Low',
      ].join('\n'), ['CRITICAL', 'Low']],
      ['JSON finding followed by Classification: FIXABLE never corrupts JSON raw line', [
        '{"severity":"INFORMATIONAL","path":"src/log.ts","line":5,"summary":"minor warning"}',
        '**Classification:** FIXABLE',
      ].join('\n'), ['INFORMATIONAL', 'CRITICAL']],
    ];

    for (const [name, body, expected] of cases) {
      const found = parseFindings('adversarial-native', body, true);
      expect([name, found.map(f => f.label)]).toEqual([name, expected]);
      if (body.startsWith('{')) {
        expect(() => JSON.parse(found[0]!.raw)).not.toThrow();
      }
    }
  });

  test('non-native explicit CRITICAL count sentence under a High heading keeps CRITICAL floor on Classification + Severity: High', () => {
    const body = [
      '### 1. [High] Auth bypass in src/auth.ts:10',
      '',
      'I found one CRITICAL issue.',
      '**Classification:** INVESTIGATE',
      '**Severity:** High',
    ].join('\n');
    expect(parseFindings('specialist/security', body, true).map(f => f.label)).toEqual(['CRITICAL']);
  });

  test('Pass 1 regression matrix: boundaries, SOUND_HEADING, LABEL_HEADING, same-file refs, Trigger/Observed, plain attrs, and locus preservation', () => {
    const cases: Array<[string, string, string[]]> = [
      ['numbered Low item + blank line + Problem + Classification: FIXABLE splits cleanly', [
        '1. **Low** — `src/log.ts:5`: Minor formatting note.',
        '',
        '**Problem:** Auth middleware skips HMAC check.',
        '**Classification:** FIXABLE',
      ].join('\n'), ['Low', 'CRITICAL']],
      ['closed Blocks: no finding + blank line + Classification: FIXABLE + Problem splits cleanly', [
        '### 1. Minor note',
        '**Severity:** Low',
        '**Blocks:** no',
        '',
        '**Classification:** FIXABLE',
        '**Problem:** Auth middleware skips HMAC check in `src/auth.ts:40`.',
      ].join('\n'), ['Low', 'CRITICAL']],
      ['closed Severity: Low + Location + blank line + Classification: FIXABLE + new Location splits via lookahead', [
        '### 1. Minor note',
        '**Location:** `src/a.ts:1`',
        '**Severity:** Low',
        '',
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:40`',
        '**Problem:** Auth bypass.',
      ].join('\n'), ['Low', 'CRITICAL']],
      ['unlocated Medium heading + Problem + blank line + Location + Classification: FIXABLE splits cleanly', [
        '### 1. [Medium] Minor note',
        '**Problem:** Typos in debug log.',
        '',
        '**Location:** `src/auth.ts:50`',
        '**Classification:** FIXABLE',
      ].join('\n'), ['Medium', 'CRITICAL']],
      ['heading with bulleted Severity/Location + blank line + bulleted Classification: FIXABLE splits cleanly', [
        '### 1. Minor note',
        '- **Severity:** Low',
        '- **Location:** `src/log.ts:5`',
        '',
        '- **Classification:** FIXABLE',
        '- **Location:** `src/auth.ts:40`',
      ].join('\n'), ['Low', 'CRITICAL']],
      ['Low heading + blank line + Location + Classification: FIXABLE + Severity: High promotes via bound current', [
        '### 1. [Low] Null check',
        '',
        '**Location:** `src/parse.ts:19`',
        '**Classification:** FIXABLE',
        '**Severity:** High',
      ].join('\n'), ['CRITICAL']],
      ['unrated Classification: FIXABLE + Location + Problem + blank line + Impact with different file + Severity: Low splits cleanly', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:10`',
        '**Problem:** Auth bypass.',
        '',
        '**Impact:** Minor note in `src/log.ts:20`.',
        '**Severity:** Low',
      ].join('\n'), ['CRITICAL', 'Low']],
      ['unrated Classification: FIXABLE + Location + Problem + blank line + Blocks: no never neutralizes prior finding', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:10`',
        '**Problem:** Auth bypass.',
        '',
        '**Blocks:** no',
      ].join('\n'), ['CRITICAL']],
      ['standalone lowercase Classification: fixable emits no phantom CRITICAL (case-sensitive value)', '**Classification:** fixable', []],
      ['SOUND_HEADING suppresses bulleted Classification: FIXABLE', [
        '## What Looks Sound',
        '- **Classification:** FIXABLE',
        '- Clean separation of concerns.',
      ].join('\n'), []],
      ['LABEL_HEADING preserves un-keyed top-level bullet after Classification: FIXABLE', [
        '## Critical',
        '- **Classification:** FIXABLE',
        '- Unhandled panic in parser loop',
      ].join('\n'), ['Critical', 'Critical']],
      ['same-file different-line reference in Problem stays bound to Medium heading', [
        '### 1. [Medium] Retry clamp in `src/net/retry.ts:48`',
        '**Problem:** Helper in `src/net/retry.ts:72` returns negative jitter.',
        '**Classification:** FIXABLE',
      ].join('\n'), ['Medium']],
      ['unified ATTR_LINE_KEYS splits repeated Trigger/Observed attributes', [
        '**Trigger:** Empty cookie header in `src/auth.ts:10`',
        '**Classification:** FIXABLE',
        '**Trigger:** Trailing slash in `src/log.ts:20`',
        '**Observed:** Duplicate debug line.',
        '**Severity:** Low',
      ].join('\n'), ['CRITICAL', 'Low']],
      ['contiguous unbolded plain attributes split cleanly on repeated Location and preserve first locus', [
        'Location: src/auth.ts:10',
        'Problem: Auth bypass skips HMAC verification.',
        'Classification: FIXABLE',
        'Location: src/log.ts:20',
        'Problem: Minor debug log note.',
        'Severity: Low',
      ].join('\n'), ['CRITICAL', 'Low']],
    ];

    for (const [name, body, expected] of cases) {
      const found = parseFindings('adversarial-native', body, true);
      expect([name, found.map(f => f.label)]).toEqual([name, expected]);
    }

    // Verify blank-separated unemittedHead does not leak prior finding text into second finding's raw
    const leaked = parseFindings('adversarial-native', [
      '1. **Low** — `src/log.ts:5`: Minor note.',
      '',
      '**Classification:** FIXABLE',
      '**Location:** `src/auth.ts:40`',
    ].join('\n'), true);
    expect(leaked.map(f => f.label)).toEqual(['Low', 'CRITICAL']);
    expect(leaked[1]!.raw).not.toContain('src/log.ts:5');

    // Verify plain unbolded Location + Problem + Classification keeps locus for ledgerBlockers
    const plainRes = collectAndVerifyClassAttr('adversarial-native', [
      `REVIEWED_TREE: ${CLASS_ATTR_TREE}`,
      'REVIEW_VERDICT: blocking=1 at=src/auth.ts:10',
      '',
      'Location: src/auth.ts:10',
      'Problem: Auth bypass skips HMAC verification.',
      'Classification: FIXABLE',
      'Location: src/log.ts:20',
      'Problem: Minor debug log note.',
      'Severity: Low',
    ].join('\n'), true);
    expect(plainRes.lines.map(l => l.label)).toEqual(['CRITICAL', 'Low']);
    expect(plainRes.blockers).toEqual([{ id: 'adversarial-native#1', locus: 'src/auth.ts:10' }]);
    expect(plainRes.verified.clean).toBe(true);

    // Verify Severity before Location preserves Location in raw for REVIEW_VERDICT at= and ledgerBlockers
    const sevFirstRes = collectAndVerifyClassAttr('adversarial-native', [
      `REVIEWED_TREE: ${CLASS_ATTR_TREE}`,
      'REVIEW_VERDICT: blocking=1 at=src/auth.ts:40',
      '',
      '### 1. Auth bypass',
      '**Severity:** Critical',
      '**Location:** `src/auth.ts:40`',
      '**Classification:** FIXABLE',
    ].join('\n'), true);
    expect(sevFirstRes.lines.map(l => l.label)).toEqual(['Critical']);
    expect(sevFirstRes.blockers).toEqual([{ id: 'adversarial-native#1', locus: 'src/auth.ts:40' }]);
    expect(sevFirstRes.verified.clean).toBe(true);

    // Verify CRITICAL lead + Classification: FIXABLE + Severity: Medium + Blocks: no preserves CRITICAL label (matching main META semantics)
    const critLead = parseFindings('adversarial-native', [
      'CRITICAL: Auth bypass in `src/auth.ts:10`',
      '**Classification:** FIXABLE',
      '**Severity:** Medium',
      '**Blocks:** no',
    ].join('\n'), true);
    expect(critLead.map(f => f.label)).toEqual(['CRITICAL']);

    // Verify blank-separated Blocks: no stays blocking in ledgerBlockers
    const blocksNoSepRes = collectAndVerifyClassAttr('adversarial-native', [
      `REVIEWED_TREE: ${CLASS_ATTR_TREE}`,
      'REVIEW_VERDICT: blocking=1 at=src/auth.ts:10',
      '',
      '**Classification:** FIXABLE',
      '**Location:** `src/auth.ts:10`',
      '**Problem:** Auth bypass.',
      '',
      '**Blocks:** no',
    ].join('\n'), true);
    expect(blocksNoSepRes.blockers).toEqual([{ id: 'adversarial-native#1', locus: 'src/auth.ts:10' }]);
    expect(blocksNoSepRes.verified.clean).toBe(true);
  });

  test('grouped-v1 (main@d5d6f97) ledger reconciles cleanly, preserves judge-confirmed CRITICAL with reason, and fails closed on tampering', () => {
    const reply = [
      `REVIEWED_TREE: ${CLASS_ATTR_TREE}`,
      'REVIEW_VERDICT: blocking=0',
      '',
      '### 1. [Medium] Retry jitter can clamp to zero on clock skew',
      '**Location:** `src/net/retry.ts:48`',
      '**Problem:** Backoff jitter subtracts elapsed monotonic delta without guarding against zero.',
      '**Classification:** FIXABLE',
      '',
      '### 2. Redundant header normalization in response logger',
      '- **Classification:** FIXABLE',
      '- **Location:** `src/http/logger.ts:112`',
      '- **Problem:** Header keys are lowercased twice before formatting the debug line.',
      '- **Severity:** Low',
    ].join('\n');
    const sha = promptHash(reply);
    // Exact rows emitted by main@d5d6f97 (grouped-v1: bullet grouping active, CLASSIFICATION_ATTR absent)
    const groupedV1Rows: MergedLine[] = [
      {
        id: 'adversarial-native#1',
        reader: 'adversarial-native',
        label: 'Medium',
        raw: '### 1. [Medium] Retry jitter can clamp to zero on clock skew | **Location:** `src/net/retry.ts:48` | **Problem:** Backoff jitter subtracts elapsed monotonic delta without guarding against zero.',
        output_sha256: sha,
      },
      {
        id: 'adversarial-native#2',
        reader: 'adversarial-native',
        label: 'CRITICAL',
        summary_candidate: true,
        raw: '**Classification:** FIXABLE',
        output_sha256: sha,
      },
      {
        id: 'adversarial-native#3',
        reader: 'adversarial-native',
        label: 'CRITICAL',
        stated: { severity: 'Low' },
        raw: '- **Classification:** FIXABLE | - **Location:** `src/http/logger.ts:112` | - **Problem:** Header keys are lowercased twice before formatting the debug line. | - **Severity:** Low',
        output_sha256: sha,
      },
    ];

    const setupLedger = (name: string) => {
      const c = mkPassDir(name);
      const briefFile = path.join(c.dir, 'briefs/nat.md');
      const outFile = path.join(c.dir, 'out/nat.txt');
      const brief = `Review brief for adversarial-native on ${CLASS_ATTR_TREE}\n`;
      fs.writeFileSync(briefFile, brief);
      appendEvent(c.ledger, {
        event: 'rendered',
        reader: 'adversarial-native',
        role: 'adversarial-native',
        file: briefFile,
        sha256: promptHash(brief),
        bytes: Buffer.byteLength(brief),
        pass: 'p1',
        stage: 'voices',
        workdir: CLASS_ATTR_WORKDIR,
        tree: CLASS_ATTR_TREE,
        verdict: 1,
      });
      expect(recordSent(c.ledger, 'adversarial-native', brief).ok).toBe(true);
      fs.writeFileSync(outFile, reply);
      fs.writeFileSync(c.merged, groupedV1Rows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(c.ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(c.merged),
        ids: groupedV1Rows.map(r => r.id),
        review: true,
        tree: CLASS_ATTR_TREE,
        reported_tree: CLASS_ATTR_TREE,
        tree_ok: true,
      });
      return c;
    };

    // 1. Reconciles grouped-v1 rows cleanly (both split non-bullet row and same-raw label-downgraded bullet row)
    const c1 = setupLedger('p1-grouped-v1-reconcile');
    judgeAll(c1.ledger, c1.merged, c1.dir);
    expect(verify(c1.ledger).clean).toBe(true);
    expect(ledgerBlockers(c1.ledger)).toEqual([]);

    // 2. Explicit judge confirmation of CRITICAL with written reason is never waived by ghost reconciliation
    const c2 = setupLedger('p1-grouped-v1-judge-confirmed');
    const judgedFile = path.join(c2.dir, 'judged.jsonl');
    const judged: JudgedLine[] = [
      { id: 'adversarial-native#1', severity: 'Medium' },
      { id: 'adversarial-native#2', severity: 'CRITICAL' },
      { id: 'adversarial-native#3', severity: 'CRITICAL', reason: 'confirmed blocking leak on logger path' },
    ];
    fs.writeFileSync(judgedFile, judged.map(j => JSON.stringify(j) + '\n').join(''));
    expect(recordJudgment(c2.ledger, groupedV1Rows, judged, judgedFile, c2.merged).ok).toBe(true);
    expect(verify(c2.ledger).clean).toBe(true);
    expect(ledgerBlockers(c2.ledger)).toEqual([{ id: 'adversarial-native#3', locus: 'src/http/logger.ts:112' }]);

    // 3. Tampering with a grouped-v1 row fails closed
    const tampered = groupedV1Rows.map(r => ({ ...r }));
    tampered[2]!.raw += ' (edited)';
    fs.writeFileSync(c1.merged, tampered.map(r => JSON.stringify(r) + '\n').join(''));
    expect(verify(c1.ledger).clean).toBe(false);
  });

  test('Pass 2 regression matrix: sound-section parity, cross-finding absorption, META post-gap, unemittedHead, fresh Location, and explicitCrit', () => {
    const cases: Array<[string, string, string, string[]]> = [
      ['sound section with Severity: none + bulleted CRITICAL stays empty (matches main)', 'adversarial-native', [
        '## What I checked and found sound',
        'Severity: none',
        '- token refresh: CRITICAL path covered by test/x.test.ts:4',
      ].join('\n'), []],
      ['Medium finding + unattached different-file prose + Classification: FIXABLE preserves CRITICAL blocker', 'adversarial-native', [
        '**Medium:** Retry jitter can go negative in src/net/retry.ts:48',
        'Separately, src/auth/session.ts:22 never rotates the session cookie after login',
        '**Classification:** FIXABLE',
      ].join('\n'), ['Medium', 'CRITICAL']],
      ['closed Severity: Low + blank + blank-separated Classification: FIXABLE / Location / Problem splits cleanly', 'adversarial-native', [
        '### 1. Minor note',
        '**Location:** `src/a.ts:1`',
        '**Severity:** Low',
        '',
        '**Classification:** FIXABLE',
        '',
        '**Location:** `src/auth.ts:40`',
        '',
        '**Problem:** Auth bypass.',
      ].join('\n'), ['Low', 'CRITICAL']],
      ['contiguous unindented bullet Classification: FIXABLE after numbered Low item splits cleanly', 'adversarial-native', [
        '1. **Low** — `src/auth.ts:5`: Minor note.',
        '- **Classification:** FIXABLE',
        '- **Location:** `src/auth.ts:40`',
        '- **Problem:** Auth bypass.',
      ].join('\n'), ['Low', 'CRITICAL']],
      ['inline Low finding + blank + Classification: FIXABLE + same-file different-line Location splits cleanly', 'adversarial-native', [
        '**Minor nit in `src/auth.ts:10` (Low):** Extra log line.',
        '',
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:95`',
        '**Problem:** Auth middleware skips HMAC check.',
      ].join('\n'), ['Low', 'CRITICAL']],
      ['closed Severity: Low + blank + same-file different-line Location + Problem + Classification: FIXABLE splits cleanly', 'adversarial-native', [
        '### 1. Minor clamp in `src/auth.ts:12`',
        '**Severity:** Low',
        '',
        '**Location:** `src/auth.ts:88`',
        '**Problem:** Skips HMAC verification.',
        '**Classification:** FIXABLE',
      ].join('\n'), ['Low', 'CRITICAL']],
      ['unlocated Severity: Low + blank + Location + Problem + Classification: FIXABLE splits cleanly', 'adversarial-native', [
        '**1. Minor nit in admin handler**',
        'Severity: Low',
        '',
        '**Location:** `src/b.ts:20`',
        '**Problem:** Unauthenticated RCE.',
        '**Classification:** FIXABLE',
      ].join('\n'), ['Low', 'CRITICAL']],
      ['bold Location + bold Problem + Classification: FIXABLE preserves locus and splits blank-separated different-file Impact + Severity: Low', 'adversarial-native', [
        '**Location:** `src/auth.ts:10`',
        '**Problem:** Auth bypass.',
        '**Classification:** FIXABLE',
        '',
        '**Impact:** Minor note in `src/log.ts:20`.',
        '**Severity:** Low',
      ].join('\n'), ['CRITICAL', 'Low']],
      ['bulleted Location + Problem + Classification: FIXABLE preserves locus and splits different-file Low', 'adversarial-native', [
        '- **Location:** `src/auth.ts:10`',
        '- **Problem:** Auth bypass.',
        '- **Classification:** FIXABLE',
        '- **Bug:** Minor typo in `src/log.ts:20`.',
        '- **Severity:** Low',
      ].join('\n'), ['CRITICAL', 'Low']],
      ['unrated Classification: FIXABLE + blank + Severity: Low + other-file Location never downgrades Finding 1', 'adversarial-native', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:10`',
        '**Problem:** Auth bypass.',
        '',
        '**Severity:** Low',
        '**Location:** `src/other.ts:20`',
        '**Problem:** Minor typo.',
      ].join('\n'), ['CRITICAL', 'Low']],
      ['unrated Classification: FIXABLE + blank + Blocks: no + Severity: Low keeps CRITICAL blocker', 'adversarial-native', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:10`',
        '**Problem:** Auth bypass.',
        '',
        '**Blocks:** no',
        '**Severity:** Low',
      ].join('\n'), ['CRITICAL', 'Low']],
      ['Classification: FIXABLE + Problem + blank + Location + Severity: Low splits via postGapLocAfterProblem', 'adversarial-native', [
        'Classification: FIXABLE',
        'Problem: Unauthenticated admin access.',
        '',
        'Location: `src/b.ts:20`',
        'Severity: Low',
      ].join('\n'), ['CRITICAL', 'Low']],
      ['unrated Classification: FIXABLE + prose line with locus + blank + other-file Location + Severity: Low splits cleanly', 'adversarial-native', [
        'Classification: FIXABLE',
        'Auth bypass in `src/a.ts:10`.',
        '',
        'Location: `src/other.ts:99`',
        'Problem: Minor typo.',
        'Severity: Low',
      ].join('\n'), ['CRITICAL', 'Low']],
      ['numbered Low heading + blank + different-file bold finding + Classification: FIXABLE splits cleanly', 'adversarial-native', [
        '**1. Minor nit (Low) in `src/a.ts:10`**',
        '',
        '**Auth bypass in `src/b.ts:99`:** Missing signature check.',
        'Classification: FIXABLE',
      ].join('\n'), ['Low', 'CRITICAL']],
      ['earlier prose containing Blocks: no never leaks into unrated Classification: FIXABLE across blank line', 'adversarial-native', [
        'Checked auth middleware (Blocks: no on logging changes).',
        '',
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:10`',
        '**Problem:** Skips token check.',
      ].join('\n'), ['CRITICAL']],
      ['non-label heading mentioning another file never splits following Low Classification: FIXABLE finding', 'adversarial-native', [
        '## Summary of src/a.ts:10',
        '',
        '**Classification:** FIXABLE',
        '**Location:** `src/b.ts:20`',
        '**Severity:** Low',
      ].join('\n'), ['Low']],
      ['Problem line naming both CRITICAL and FIXABLE keeps CRITICAL floor against Severity: Low on non-native reader', 'outside-voice', [
        '- **Classification:** INVESTIGATE',
        '- **Location:** `src/auth.ts:10`',
        '- **Problem:** CRITICAL auth bypass (FIXABLE by checking HMAC).',
        '- **Severity:** Low',
      ].join('\n'), ['CRITICAL']],
      ['Classification: FIXABLE + Severity: High + Problem + Blocks: no keeps non-blocking High', 'adversarial-native', [
        '**Classification:** FIXABLE',
        '**Location:** `src/a.ts:10`',
        '**Severity:** High',
        '**Problem:** Non-blocking design concern.',
        '**Blocks:** no',
      ].join('\n'), ['High']],
      ['Critical section heading + Classification: FIXABLE splits cross-file bullet into two rows', 'adversarial-native', [
        '## CRITICAL',
        '- **Classification:** FIXABLE',
        '- **Location:** `src/a.ts:10`',
        '- **Problem:** First bug.',
        '- **Bug:** Second bug in `src/b.ts:20`.',
      ].join('\n'), ['CRITICAL', 'CRITICAL']],
      ['High heading + Classification: INVESTIGATE + Severity: Low on non-native keeps High', 'specialist-batched', [
        '1. **Auth race** (`src/a.ts:10`) — High',
        '**Classification:** INVESTIGATE',
        '- **Severity:** Low',
      ].join('\n'), ['High']],
      ['unlabeled numbered item + bulleted Classification: FIXABLE splits different-file Location + Severity: Low', 'adversarial-native', [
        '1. **Auth bypass** (`src/a.ts:10`)',
        '- **Classification:** FIXABLE',
        '- **Location:** `src/b.ts:20`',
        '- **Severity:** Low',
      ].join('\n'), ['CRITICAL', 'Low']],
      ['unlabeled locus heading + Classification: FIXABLE splits post-gap different-file Location + Severity: Low', 'adversarial-native', [
        '### Finding 1 (`src/a.ts:10`)',
        '**Classification:** FIXABLE',
        '',
        '**Location:** `src/b.ts:20`',
        '**Severity:** Low',
      ].join('\n'), ['CRITICAL', 'Low']],
      ['non-Classification Critical line followed by Severity: Critical preserves exact main label', 'outside-voice', [
        'NO FINDINGS',
        'const CRITICAL = 1;',
        '- **Severity:** Critical',
      ].join('\n'), ['Critical']],
    ];

    for (const [name, reader, body, expected] of cases) {
      const found = parseFindings(reader, body, true);
      expect([name, found.map(f => f.label)]).toEqual([name, expected]);
    }

    // Verify earlier prose with Blocks: no does NOT flip statesNoBlocks on unrated Classification: FIXABLE
    const noLeak = parseFindings('adversarial-native', [
      'Checked auth middleware (Blocks: no on logging changes).',
      '',
      '**Classification:** FIXABLE',
      '**Location:** `src/auth.ts:10`',
    ].join('\n'), true);
    expect(statesNoBlocks(noLeak[0]!.raw)).toBe(false);

    // Verify Location carrying Blocks: no after unlocated CRITICAL never attaches Blocks: no to CRITICAL
    const locBlocksNo = collectAndVerifyClassAttr('adversarial-native', [
      `REVIEWED_TREE: ${CLASS_ATTR_TREE}`,
      'REVIEW_VERDICT: blocking=1',
      '',
      '### 1. CRITICAL: Unauthenticated endpoint',
      '**Location:** `src/b.ts:20` — unrelated helper (Blocks: no)',
      '**Classification:** FIXABLE',
    ].join('\n'), true);
    expect(statesNoBlocks(locBlocksNo.lines[0]!.raw)).toBe(false);
    expect(locBlocksNo.lines.every(l => !l.id.includes('#v'))).toBe(true);
    expect(locBlocksNo.blockers.some(b => b.id === 'adversarial-native#1')).toBe(true);
    const locBlocksNoZero = collectAndVerifyClassAttr('adversarial-native', [
      `REVIEWED_TREE: ${CLASS_ATTR_TREE}`,
      'REVIEW_VERDICT: blocking=0',
      '',
      '### 1. CRITICAL: Unauthenticated endpoint',
      '**Location:** `src/b.ts:20` — unrelated helper (Blocks: no)',
      '**Classification:** FIXABLE',
    ].join('\n'), true);
    expect(statesNoBlocks(locBlocksNoZero.lines[0]!.raw)).toBe(false);
    expect(locBlocksNoZero.lines.every(l => !l.id.includes('#v'))).toBe(true);
    expect(locBlocksNoZero.blockers.some(b => b.id === 'adversarial-native#1')).toBe(true);
  });

  test('Pass 2 ledger reconciliation controls: Blocks: no with reason, duplicate_of into ghost, non-dismissible tamper rejection, and 2-segment / mid-finding grouped-v1 layouts', () => {
    // 1. Non-ghost CRITICAL with Blocks: no stays non-blocking when judged.jsonl carries a reason (GST-1031)
    const cBlocksNo = mkPassDir('p2-non-ghost-blocks-no-reason');
    const bf1 = path.join(cBlocksNo.dir, 'briefs/nat.md');
    const of1 = path.join(cBlocksNo.dir, 'out/nat.txt');
    const brief1 = `Review brief for adversarial-native on ${CLASS_ATTR_TREE}\n`;
    fs.writeFileSync(bf1, brief1);
    appendEvent(cBlocksNo.ledger, { event: 'rendered', reader: 'adversarial-native', role: 'adversarial-native', file: bf1, sha256: promptHash(brief1), bytes: Buffer.byteLength(brief1), pass: 'p1', stage: 'voices', workdir: CLASS_ATTR_WORKDIR, tree: CLASS_ATTR_TREE, verdict: 1 });
    expect(recordSent(cBlocksNo.ledger, 'adversarial-native', brief1).ok).toBe(true);
    const replyBlocksNo = `REVIEWED_TREE: ${CLASS_ATTR_TREE}\nREVIEW_VERDICT: blocking=0\n\n1. **Style note (src/foo.ts:10).** CRITICAL wording. Blocks: no.\n`;
    fs.writeFileSync(of1, replyBlocksNo);
    const col1 = collect(cBlocksNo.ledger, 'adversarial-native', replyBlocksNo, cBlocksNo.merged, of1, undefined, undefined, true);
    const rows1 = readJsonl<MergedLine>(cBlocksNo.merged);
    const jf1 = path.join(cBlocksNo.dir, 'judged.jsonl');
    const judged1: JudgedLine[] = [{ id: rows1[0]!.id, severity: rows1[0]!.label, reason: 'kept at collected severity; reviewer stated Blocks: no' }];
    fs.writeFileSync(jf1, judged1.map(j => JSON.stringify(j) + '\n').join(''));
    expect(recordJudgment(cBlocksNo.ledger, rows1, judged1, jf1, cBlocksNo.merged).ok).toBe(true);
    expect(col1.verdict?.agrees).toBe(true);
    expect(verify(cBlocksNo.ledger).clean).toBe(true);
    expect(ledgerBlockers(cBlocksNo.ledger)).toEqual([]);

    // 2. merged.jsonl-only rewrite to dismissible grouped-v1 summary_candidate cannot hide an anchored CRITICAL
    const cTamper = mkPassDir('p2-tamper-dismissible');
    const bf2 = path.join(cTamper.dir, 'briefs/nat.md');
    const of2 = path.join(cTamper.dir, 'out/nat.txt');
    fs.writeFileSync(bf2, brief1);
    appendEvent(cTamper.ledger, { event: 'rendered', reader: 'adversarial-native', role: 'adversarial-native', file: bf2, sha256: promptHash(brief1), bytes: Buffer.byteLength(brief1), pass: 'p1', stage: 'voices', workdir: CLASS_ATTR_WORKDIR, tree: CLASS_ATTR_TREE, verdict: 1 });
    expect(recordSent(cTamper.ledger, 'adversarial-native', brief1).ok).toBe(true);
    const replyAnchored = `REVIEWED_TREE: ${CLASS_ATTR_TREE}\nREVIEW_VERDICT: blocking=0\n\n1. Auth bypass in \`src/auth.ts:40\`.\n**Classification:** FIXABLE\n`;
    fs.writeFileSync(of2, replyAnchored);
    collect(cTamper.ledger, 'adversarial-native', replyAnchored, cTamper.merged, of2, undefined, undefined, true);
    const forgedRow: MergedLine = { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', summary_candidate: true, raw: '**Classification:** FIXABLE', output_sha256: promptHash(replyAnchored) };
    fs.writeFileSync(cTamper.merged, JSON.stringify(forgedRow) + '\n');
    const jf2 = path.join(cTamper.dir, 'judged.jsonl');
    const judged2: JudgedLine[] = [{ id: 'adversarial-native#1', severity: 'Low', reason: 'trying to dismiss anchored blocker' }];
    fs.writeFileSync(jf2, judged2.map(j => JSON.stringify(j) + '\n').join(''));
    expect(recordJudgment(cTamper.ledger, [forgedRow], judged2, jf2, cTamper.merged).ok).toBe(true);
    expect(verify(cTamper.ledger).clean).toBe(false);

    // 3. Real CRITICAL blocker folded via duplicate_of into a reconciled ghost row stays blocking
    const cFold = mkPassDir('p2-duplicate-into-ghost');
    const bf3a = path.join(cFold.dir, 'briefs/nat.md');
    const bf3b = path.join(cFold.dir, 'briefs/rt.md');
    const of3a = path.join(cFold.dir, 'out/nat.txt');
    const of3b = path.join(cFold.dir, 'out/rt.txt');
    const briefRt = `Review brief for red-team on ${CLASS_ATTR_TREE}\n`;
    fs.writeFileSync(bf3a, brief1);
    fs.writeFileSync(bf3b, briefRt);
    appendEvent(cFold.ledger, { event: 'rendered', reader: 'adversarial-native', role: 'adversarial-native', file: bf3a, sha256: promptHash(brief1), bytes: Buffer.byteLength(brief1), pass: 'p1', stage: 'voices', workdir: CLASS_ATTR_WORKDIR, tree: CLASS_ATTR_TREE, verdict: 1 });
    appendEvent(cFold.ledger, { event: 'rendered', reader: 'red-team', role: 'red-team', file: bf3b, sha256: promptHash(briefRt), bytes: Buffer.byteLength(briefRt), pass: 'p1', stage: 'red-team', workdir: CLASS_ATTR_WORKDIR, tree: CLASS_ATTR_TREE, verdict: 1 });
    expect(recordSent(cFold.ledger, 'adversarial-native', brief1).ok).toBe(true);
    expect(recordSent(cFold.ledger, 'red-team', briefRt).ok).toBe(true);
    const natGhostReply = `REVIEWED_TREE: ${CLASS_ATTR_TREE}\nREVIEW_VERDICT: blocking=0\n\n### 1. [Medium] Minor note\n**Location:** \`src/net.ts:10\`\n**Classification:** FIXABLE\n`;
    const rtBlockerReply = `REVIEWED_TREE: ${CLASS_ATTR_TREE}\nREVIEW_VERDICT: blocking=1 at=src/auth.ts:99\n\nCRITICAL: Auth bypass in src/auth.ts:99. Blocks: yes\n`;
    fs.writeFileSync(of3a, natGhostReply);
    fs.writeFileSync(of3b, rtBlockerReply);
    const sha3a = promptHash(natGhostReply);
    const sha3b = promptHash(rtBlockerReply);
    const foldRows: MergedLine[] = [
      { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'Medium', raw: '### 1. [Medium] Minor note | **Location:** `src/net.ts:10`', output_sha256: sha3a },
      { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'CRITICAL', summary_candidate: true, raw: '**Classification:** FIXABLE', output_sha256: sha3a },
      { id: 'red-team#1', reader: 'red-team', label: 'CRITICAL', raw: 'CRITICAL: Auth bypass in src/auth.ts:99. Blocks: yes', output_sha256: sha3b },
    ];
    fs.writeFileSync(cFold.merged, foldRows.map(r => JSON.stringify(r) + '\n').join(''));
    appendEvent(cFold.ledger, { event: 'output', reader: 'adversarial-native', sha256: sha3a, file: path.resolve(of3a), merged: path.resolve(cFold.merged), ids: ['adversarial-native#1', 'adversarial-native#2'], review: true, tree: CLASS_ATTR_TREE, reported_tree: CLASS_ATTR_TREE, tree_ok: true });
    appendEvent(cFold.ledger, { event: 'output', reader: 'red-team', sha256: sha3b, file: path.resolve(of3b), merged: path.resolve(cFold.merged), ids: ['red-team#1'], review: true, tree: CLASS_ATTR_TREE, reported_tree: CLASS_ATTR_TREE, tree_ok: true });
    const jf3 = path.join(cFold.dir, 'judged.jsonl');
    const judged3: JudgedLine[] = [
      { id: 'adversarial-native#1', severity: 'Medium' },
      { id: 'adversarial-native#2', severity: 'CRITICAL' },
      { id: 'red-team#1', severity: 'CRITICAL', duplicate_of: 'adversarial-native#2' },
    ];
    fs.writeFileSync(jf3, judged3.map(j => JSON.stringify(j) + '\n').join(''));
    expect(recordJudgment(cFold.ledger, foldRows, judged3, jf3, cFold.merged).ok).toBe(true);
    expect(verify(cFold.ledger).clean).toBe(true);
    expect(ledgerBlockers(cFold.ledger)).toEqual([{ id: 'adversarial-native#2', locus: 'src/auth.ts:99' }]);

    // 4. Historical grouped-v1 ledgers with 2-segment unemittedHead and mid-finding Location reconcile cleanly
    const multiSegReply = [
      `REVIEWED_TREE: ${CLASS_ATTR_TREE}`,
      'REVIEW_VERDICT: blocking=0',
      '',
      'Location: src/a.ts:10',
      'Problem: Redundant trim.',
      'Classification: FIXABLE',
      'Severity: Low',
      '',
      'Classification: FIXABLE',
      'Location: src/b.ts:20',
      'Severity: Medium',
    ].join('\n');
    const sha4 = promptHash(multiSegReply);
    const multiSegRows: MergedLine[] = [
      { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', stated: { severity: 'Low' }, raw: 'Classification: FIXABLE | Severity: Low', output_sha256: sha4 },
      { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'CRITICAL', stated: { severity: 'Medium' }, raw: 'Classification: FIXABLE | Severity: Medium', output_sha256: sha4 },
    ];
    const cMulti = mkPassDir('p2-grouped-v1-multi-seg');
    const bf4 = path.join(cMulti.dir, 'briefs/nat.md');
    const of4 = path.join(cMulti.dir, 'out/nat.txt');
    fs.writeFileSync(bf4, brief1);
    appendEvent(cMulti.ledger, { event: 'rendered', reader: 'adversarial-native', role: 'adversarial-native', file: bf4, sha256: promptHash(brief1), bytes: Buffer.byteLength(brief1), pass: 'p1', stage: 'voices', workdir: CLASS_ATTR_WORKDIR, tree: CLASS_ATTR_TREE, verdict: 1 });
    expect(recordSent(cMulti.ledger, 'adversarial-native', brief1).ok).toBe(true);
    fs.writeFileSync(of4, multiSegReply);
    fs.writeFileSync(cMulti.merged, multiSegRows.map(r => JSON.stringify(r) + '\n').join(''));
    appendEvent(cMulti.ledger, { event: 'output', reader: 'adversarial-native', sha256: sha4, file: path.resolve(of4), merged: path.resolve(cMulti.merged), ids: ['adversarial-native#1', 'adversarial-native#2'], review: true, tree: CLASS_ATTR_TREE, reported_tree: CLASS_ATTR_TREE, tree_ok: true });
    judgeAll(cMulti.ledger, cMulti.merged, cMulti.dir);
    expect(verify(cMulti.ledger).clean).toBe(true);
    expect(ledgerBlockers(cMulti.ledger)).toEqual([]);
  });

  test('Pass 3 regression matrix: rated prose guard, post-gap Blocks: no, explicitCrit precision, anchored headings, cross-file body keys, and adjacent inline Blocks: no', () => {
    // 1. Post-gap Blocks: no never neutralizes explicit CRITICAL or High + Classification blockers
    const critPostGap = parseFindings('adversarial-native', [
      '### 1. CRITICAL: Auth bypass in `src/auth.ts:10`',
      '**Classification:** FIXABLE',
      '',
      '**Blocks:** no',
      '**Location:** `src/log.ts:20`',
      '**Severity:** Low',
    ].join('\n'), true);
    expect(critPostGap[0]!.label).toBe('CRITICAL');
    expect(statesNoBlocks(critPostGap[0]!.raw)).toBe(false);

    const highPostGap = parseFindings('adversarial-native', [
      '### 1. Auth bypass in `src/auth.ts:10`',
      '**Classification:** FIXABLE',
      '**Severity:** High',
      '',
      '**Blocks:** no',
      '**Location:** `src/log.ts:20`',
      '**Severity:** Low',
    ].join('\n'), true);
    expect(highPostGap[0]!.label).toBe('CRITICAL');
    expect(statesNoBlocks(highPostGap[0]!.raw)).toBe(false);

    // 2. Denied bold-led Impact bullet and GST-976 P0 body mention do not set explicitCrit
    expect(parseFindings('adversarial-native', [
      '### 1. Minor cleanup',
      '- **Classification:** FIXABLE',
      '- **Location:** `src/sim/retry.ts:42`.',
      '- **Impact:** Minor note. No CRITICAL issues.',
      '- **Severity:** Low',
      '- **Blocks:** no',
    ].join('\n'), true).map(f => f.label)).toEqual(['Low']);

    expect(parseFindings('outside-voice', [
      '### 1. Minor cleanup',
      '- **Classification:** INVESTIGATE',
      '- **Location:** `src/sim/retry.ts:42`',
      '- **Problem:** Helper touches the P0 pilot branch logging format.',
      '- **Severity:** Low',
    ].join('\n'), true).map(f => f.label)).toEqual(['Low']);

    // 3. Classification inside SOUND_HEADING or fenced code block does not activate classAttrMode or split cross-file prose
    const soundAndLead = parseFindings('adversarial-native', [
      '## What Looks Sound',
      '- **Classification:** FIXABLE',
      '',
      '### 1. Real finding',
      'FIXABLE: race in `src/a.ts:10`',
      'The helper in `src/b.ts:20` drops writes.',
      'Severity: Low',
      'Blocks: no',
    ].join('\n'), true);
    expect(soundAndLead.map(f => f.label)).toEqual(['Low']);
    expect(statesNoBlocks(soundAndLead[0]!.raw)).toBe(true);

    const fencedAndLead = parseFindings('adversarial-native', [
      '```markdown',
      '**Classification:** FIXABLE',
      '```',
      'FIXABLE: race in `src/a.ts:10`',
      'The helper in `src/b.ts:20` drops writes.',
      'Severity: Low',
      'Blocks: no',
    ].join('\n'), true);
    expect(fencedAndLead.some(f => f.label === 'Low' && statesNoBlocks(f.raw))).toBe(true);

    // 4. Numbered heading + bulleted unrated Classification stays anchored (not summary_candidate) and isolated from post-gap bullets
    const verdictAnchored = parseReply('adversarial-native', [
      'REVIEW_VERDICT: blocking=0',
      '### 1. Missing auth check in `src/auth.ts:10`',
      '- **Classification:** FIXABLE',
      '- **Problem:** Admin endpoint skips JWT verification.',
    ].join('\n'), true, true);
    expect(verdictAnchored.findings[0]!.label).toBe('CRITICAL');
    expect(verdictAnchored.findings[0]!.summary).toBeUndefined();

    const postGapBullet = parseFindings('adversarial-native', [
      '### 1. Auth bypass in `src/auth.ts:10`',
      '- **Classification:** FIXABLE',
      '- **Problem:** Admin route skips token verification.',
      '',
      '- **Notes:** Minor cosmetic nit elsewhere.',
      '- **Severity:** Low',
      '- **Blocks:** no',
    ].join('\n'), true);
    expect(postGapBullet[0]!.label).toBe('CRITICAL');
    expect(statesNoBlocks(postGapBullet[0]!.raw)).toBe(false);

    const headingPostGapBullet = parseFindings('adversarial-native', [
      '### 1. CRITICAL: Auth bypass in `src/auth.ts:10`',
      '**Classification:** FIXABLE',
      '',
      '- **Notes:** Minor cosmetic nit.',
      '- **Severity:** Low',
      '- **Blocks:** no',
    ].join('\n'), true);
    expect(headingPostGapBullet[0]!.label).toBe('CRITICAL');
    expect(statesNoBlocks(headingPostGapBullet[0]!.raw)).toBe(false);

    // 5. Incidental Low-level / Low-traffic / Medium-sized prose before unrated Classification stays CRITICAL
    expect(parseFindings('adversarial-native', [
      '### 1. Low-level memory corruption in `src/buf.ts:10`',
      '**Classification:** FIXABLE',
    ].join('\n'), true).map(f => f.label)).toEqual(['CRITICAL']);

    expect(parseFindings('adversarial-native', [
      '### 1. Auth token leaked in `src/auth.ts:10`',
      'The endpoint exposes credentials on the Low-traffic admin fallback path.',
      '**Classification:** FIXABLE',
    ].join('\n'), true).map(f => f.label)).toEqual(['CRITICAL']);

    // 6. Unled High latency prose and parenthetical P0 on Severity: Low do not inflate to CRITICAL
    expect(parseFindings('adversarial-native', [
      '### 1. High latency in `src/cache.ts:10`',
      '**Classification:** FIXABLE',
      '**Severity:** Low',
    ].join('\n'), true).map(f => f.label)).toEqual(['Low']);

    expect(parseFindings('adversarial-native', [
      '### 1. Minor cleanup in `src/sim/retry.ts:42`',
      '**Severity:** Low (unrelated to P0 pilot)',
      '**Classification:** FIXABLE',
    ].join('\n'), true).map(f => f.label)).toEqual(['Low']);

    // 7. Same-file diff-line Location, Fix-before-Location, and cross-file Problem/Impact stay 1 finding
    expect(parseFindings('adversarial-native', [
      '### 1. Missing lock',
      '- **Classification:** FIXABLE',
      '- **Problem:** Caller at `src/cache.ts:10` bypasses the guard.',
      '- **Location:** `src/cache.ts:42`',
      '- **Severity:** Low',
      '- **Blocks:** no',
    ].join('\n'), true).map(f => f.label)).toEqual(['Low']);

    expect(parseFindings('adversarial-native', [
      '### 1. Missing validation',
      '- **Classification:** FIXABLE',
      '- **Fix:** Add guard matching `src/validator.ts:12` and update `src/api.ts:42`.',
      '- **Location:** `src/api.ts:42`',
      '- **Severity:** Medium',
    ].join('\n'), true).map(f => f.label)).toEqual(['Medium']);

    expect(parseFindings('adversarial-native', [
      '- **Classification:** FIXABLE',
      '- **Location:** `src/auth.ts:10`',
      '- **Problem:** Caller at `src/caller.ts:4` skips guard.',
      '- **Impact:** Breaks `src/ui.ts:9` rendering.',
      '- **Severity:** Low',
    ].join('\n'), true).map(f => f.label)).toEqual(['Low']);

    // 8. Bulleted Location+High+Classification+Impact+Blocks:no, post-gap bulleted Severity, and Critical+Blocks:yes+Location
    const bulletImpact = parseFindings('adversarial-native', [
      '### 1. Cache bug',
      '- **Location:** `src/a.ts:10`',
      '- **Severity:** High',
      '- **Classification:** FIXABLE',
      '- **Impact:** Cold path only.',
      '- **Blocks:** no',
    ].join('\n'), true);
    expect(bulletImpact.map(f => f.label)).toEqual(['High']);
    expect(statesNoBlocks(bulletImpact[0]!.raw)).toBe(true);

    expect(parseFindings('adversarial-native', [
      '- **Classification:** FIXABLE',
      '',
      '- **Severity:** Low',
      '- **Blocks:** no',
    ].join('\n'), true).map(f => f.label)).toEqual(['Low']);

    expect(parseFindings('adversarial-native', [
      '### 1. Auth bypass',
      '**Classification:** FIXABLE',
      '**Blocks:** yes',
      '**Location:** `src/auth.ts:10`',
      '**Severity:** Critical',
    ].join('\n'), true)).toHaveLength(1);

    // 9. Trailing blank line before self-contained Finding 2, and prior unemitted heading not stolen across blank line
    expect(parseFindings('adversarial-native', [
      '### 1. Memory leak in `src/cache.ts:10`',
      '**Severity:** Medium',
      '',
      '**Classification:** FIXABLE',
      '',
      '**Location:** `src/b.ts:20`',
      '**Problem:** Second issue.',
      '**Severity:** High',
    ].join('\n'), true).map(f => f.label)).toEqual(['Medium', 'High']);

    const priorUnemitted = parseFindings('adversarial-native', [
      '### 1. Checked `src/a.ts:10` — looks fine.',
      '',
      '**Classification:** FIXABLE',
      '**Location:** `src/b.ts:20`',
      '**Severity:** High',
    ].join('\n'), true);
    expect(priorUnemitted).toHaveLength(1);
    expect(priorUnemitted[0]!.label).toBe('CRITICAL');
    expect(priorUnemitted[0]!.raw).toContain('src/b.ts:20');

    // 10. Adjacent inline Severity: Low + Blocks: no never swallows following Classification + Severity: Critical
    const adjBlocksNo = parseFindings('adversarial-native', [
      '1. Minor formatting note in `src/a.ts:10`. Severity: Low. Blocks: no.',
      '**Classification:** FIXABLE',
      '**Problem:** Unauthenticated endpoint in `src/b.ts:20`.',
      '**Severity:** Critical',
    ].join('\n'), true);
    expect(adjBlocksNo.map(f => f.label)).toEqual(['Low', 'CRITICAL']);
    expect(statesNoBlocks(adjBlocksNo[1]!.raw)).toBe(false);

    // 11. Non-META Blocks: no note never leaks into subsequent Severity: Critical, and Location+Problem+Severity preserves Location
    const noHeadLeak = parseFindings('adversarial-native', [
      'Checked formatting (Blocks: no on comments).',
      '**Severity:** Critical',
      '**Classification:** FIXABLE',
    ].join('\n'), true);
    expect(noHeadLeak[0]!.label).toBe('Critical');
    expect(statesNoBlocks(noHeadLeak[0]!.raw)).toBe(false);

    const locPreserved = parseFindings('adversarial-native', [
      '**Location:** `src/auth.ts:10`',
      '**Problem:** Auth check skipped.',
      '**Severity:** Low',
      '**Classification:** FIXABLE',
    ].join('\n'), true);
    expect(locPreserved).toHaveLength(1);
    expect(locPreserved[0]!.label).toBe('Low');
    expect(locPreserved[0]!.raw).toContain('src/auth.ts:10');

    // 12. Extensionless bin/ heading locus preserved before Classification: FIXABLE
    const binHeading = parseFindings('adversarial-native', [
      '### 1. Missing lock in `bin/gstack-ship-receipt:42`',
      '**Classification:** FIXABLE',
    ].join('\n'), true);
    expect(binHeading).toHaveLength(1);
    expect(binHeading[0]!.label).toBe('CRITICAL');
    expect(binHeading[0]!.raw).toContain('bin/gstack-ship-receipt:42');
  });

  test('Pass 4 regression matrix: rank-0 INVESTIGATE tags, same-file loci, bulletAttrs isolation, cross-finding Blocks: no, post-Severity attrs, fences, and trailing-Classification reconciliation', () => {
    // 1. Rank-0 INVESTIGATE tags/headings never mark an incidental Low-level phrase as explicitly rated
    expect(parseFindings('adversarial-native', '### 1. Low-level bug (INVESTIGATE) in `src/a.ts:10`\n**Classification:** FIXABLE', true).map(f => f.label)).toEqual(['CRITICAL']);
    expect(parseFindings('adversarial-native', '## INVESTIGATE\n- Low-level bug in `src/a.ts:10`\n- **Classification:** FIXABLE', true).map(f => f.label)).toEqual(['CRITICAL']);
    expect(parseFindings('adversarial-native', '### 1. Low-level bug — INVESTIGATE\n**Classification:** FIXABLE', true).map(f => f.label)).toEqual(['CRITICAL']);
    expect(parseFindings('adversarial-native', 'INVESTIGATE: Low-level bug in `src/a.ts:10`\n**Classification:** FIXABLE', true).map(f => f.label)).toEqual(['CRITICAL']);

    // 2. Open heading rejects post-gap numbered different-file finding and post-gap plain prose before Classification
    expect(parseFindings('adversarial-native', [
      '### 1. [Low] Nit in `src/a.ts:10`',
      '**Problem:** Minor.',
      '',
      '2. Auth bypass in `src/auth.ts:95`.',
      '**Classification:** FIXABLE',
    ].join('\n'), true).map(f => f.label)).toEqual(['Low', 'CRITICAL']);
    expect(parseFindings('adversarial-native', [
      '### 1. [Low] Nit in `src/a.ts:10`',
      '**Problem:** Minor.',
      '',
      'The session token is never invalidated on logout.',
      '**Classification:** FIXABLE',
    ].join('\n'), true).map(f => f.label)).toEqual(['Low', 'CRITICAL']);

    // 3. Bulleted & non-bulleted Impact: High and inline Severity: High escalate Classification: FIXABLE to CRITICAL
    expect(parseFindings('adversarial-native', [
      '### 1. [Low] Cache',
      '- **Classification:** FIXABLE',
      '- **Impact:** High — drops writes in `src/cache.ts:12`',
    ].join('\n'), true).map(f => f.label)).toEqual(['CRITICAL']);
    expect(parseFindings('adversarial-native', [
      '## Medium',
      '',
      '1. Cache lookup in `src/cache.ts:10`',
      '**Classification:** FIXABLE',
      '**Impact:** High — drops writes in `src/cache.ts:10`',
    ].join('\n'), true).map(f => f.label)).toEqual(['CRITICAL']);
    expect(parseFindings('adversarial-native', [
      '**Medium:** Cache lookup in `src/cache.ts:10`',
      '**Classification:** FIXABLE',
      '**Impact:** Drops writes on restart; Severity: High.',
    ].join('\n'), true).map(f => f.label)).toEqual(['CRITICAL']);
    expect(parseFindings('adversarial-native', [
      '- [Low] Cache lookup in `src/cache.ts:10`',
      '- **Classification:** FIXABLE',
      '- **Impact:** Drops writes on restart; Severity: High.',
    ].join('\n'), true).map(f => f.label)).toEqual(['CRITICAL']);

    // 4. Body attributes and different-file prose preserve locus and never swallow a second Classification: FIXABLE
    expect(parseFindings('adversarial-native', [
      '### 1. Nit in `src/a.ts:10`',
      '**Impact:** Minor.',
      '**Severity:** Low',
      '',
      '**Location:** `src/auth.ts:40`',
      '**Classification:** FIXABLE',
    ].join('\n'), true).map(f => f.label)).toEqual(['Low', 'CRITICAL']);
    expect(parseFindings('adversarial-native', [
      '**Medium:** Nit in `src/a.ts:10`',
      'Separately, `src/auth.ts:22` skips rotation.',
      '**Impact:** Session fixation.',
      '**Classification:** FIXABLE',
    ].join('\n'), true).map(f => f.label)).toEqual(['Medium', 'CRITICAL']);

    // 5. Rejected bullet head never poisons bulletAttrs; numbered item with plain attrs binds post-gap plain Severity: Low
    expect(parseFindings('adversarial-native', [
      '- Unrelated bullet in `src/a.ts:10`',
      '**Classification:** FIXABLE',
      '**Location:** `src/auth.ts:50`',
      '**Problem:** Unauthenticated RCE.',
      '',
      '- **Severity:** Low',
    ].join('\n'), true).map(f => f.label)).toEqual(['CRITICAL', 'Low']);
    expect(parseFindings('adversarial-native', [
      '1. Missing null check in `src/a.ts:10`',
      '**Classification:** FIXABLE',
      '',
      '**Severity:** Low',
    ].join('\n'), true).map(f => f.label)).toEqual(['Low']);

    // 6. Same-file different-line Location never merges into preceding Low/Medium finding
    expect(parseFindings('adversarial-native', [
      '**Medium:** Redundant log in `src/auth.ts:10`',
      '',
      '**Location:** `src/auth.ts:95`',
      '**Problem:** Missing auth check.',
      '**Classification:** FIXABLE',
    ].join('\n'), true).map(f => f.label)).toEqual(['Medium', 'CRITICAL']);
    expect(parseFindings('adversarial-native', [
      '### 1. [Low] Nit in `src/auth.ts:10`',
      '**Problem:** Minor.',
      '',
      '**Location:** `src/auth.ts:95`',
      '**Impact:** Unauthenticated admin access.',
      '**Classification:** FIXABLE',
    ].join('\n'), true).map(f => f.label)).toEqual(['Low', 'CRITICAL']);
    expect(parseFindings('adversarial-native', [
      '- [Low] Nit in `src/auth.ts:10`',
      '- **Classification:** FIXABLE',
      '- **Location:** `src/auth.ts:95`',
      '- **Problem:** Unauthenticated admin access.',
    ].join('\n'), true).map(f => f.label)).toEqual(['Low', 'CRITICAL']);

    // 7. Post-gap Classification leading High/numbered finding never binds backward to Low
    expect(parseFindings('adversarial-native', [
      '### 1. [Low] Cache nit in `src/a.ts:10`',
      '',
      '**Classification:** FIXABLE',
      '**High:** Auth bypass in `src/auth.ts:50`',
    ].join('\n'), true).some(f => f.label === 'CRITICAL')).toBe(true);
    expect(parseFindings('adversarial-native', [
      '### 1. [Low] Cache nit in `src/a.ts:10`',
      '',
      '**Classification:** FIXABLE',
      '2. Auth bypass in `src/auth.ts:50`',
    ].join('\n'), true).map(f => f.label)).toEqual(['Low', 'CRITICAL']);

    // 8. Indented post-gap different-file Location under numbered Low item breaks before Classification: FIXABLE
    expect(parseFindings('adversarial-native', [
      '1. [Low] Nit in `src/a.ts:10`',
      '   - **Problem:** Minor.',
      '',
      '   - **Location:** `src/auth.ts:50`',
      '   - **Problem:** Auth bypass.',
      '   - **Classification:** FIXABLE',
    ].join('\n'), true).map(f => f.label)).toEqual(['Low', 'CRITICAL']);

    // 9. Post-gap Severity finding never inherits stale head/locus from Finding 1
    const staleCrit = parseFindings('adversarial-native', [
      '### 1. [Low] Cache nit in `src/a.ts:10`',
      '**Classification:** FIXABLE',
      '',
      '**Severity:** CRITICAL',
      '**Location:** `src/auth.ts:50`',
      '**Problem:** Auth bypass.',
    ].join('\n'), true);
    expect(staleCrit).toHaveLength(2);
    expect(staleCrit[1]!.raw).not.toContain('src/a.ts:10');
    expect(staleCrit[1]!.raw).toContain('src/auth.ts:50');
    expect(parseFindings('adversarial-native', [
      '### 1. [Low] Cache nit in `src/a.ts:10`',
      '**Classification:** FIXABLE',
      '',
      '**Severity:** Medium',
      '**Location:** `src/auth.ts:50`',
      '**Classification:** FIXABLE',
    ].join('\n'), true).map(f => f.label)).toEqual(['Low', 'Medium']);

    // 10. Cross-finding Blocks: no hijacking never suppresses CRITICAL/High blockers (live)
    const hijackInline = parseFindings('adversarial-native', [
      '- **Classification:** FIXABLE',
      '- **Problem:** Command injection in `src/exec.ts:42`',
      '- **Severity:** Critical',
      '- **Summary:** Minor formatting issue in `src/ui.ts:10`',
      '- **Blocks:** no',
      '- **Severity:** Low',
    ].join('\n'), true);
    expect(hijackInline.some(f => (rank(f.label) ?? 0) >= 4 && !statesNoBlocks(f.raw))).toBe(true);
    expect(statesNoBlocks(hijackInline[0]!.raw)).toBe(false);
    const hijackMixedStyle = parseFindings('adversarial-native', [
      '### 1. CRITICAL: Auth bypass in `src/auth.ts:10`',
      '**Classification:** FIXABLE',
      '- **Summary:** Minor nit in `src/ui.ts:10`',
      '- **Blocks:** no',
      '- **Severity:** Low',
    ].join('\n'), true);
    expect(hijackMixedStyle.some(f => (rank(f.label) ?? 0) >= 4 && !statesNoBlocks(f.raw))).toBe(true);
    expect(statesNoBlocks(hijackMixedStyle[0]!.raw)).toBe(false);

    // 11. Post-Severity body attribute preserves defect description and file:line locus
    const postSevBody = parseFindings('adversarial-native', [
      '- **Classification:** FIXABLE',
      '- **Severity:** Medium',
      '- **Problem:** Missing auth check in `src/auth.ts:42`',
      '- **Blocks:** yes',
    ].join('\n'), true);
    expect(postSevBody).toHaveLength(1);
    expect(postSevBody[0]!.label).toBe('CRITICAL');
    expect(postSevBody[0]!.raw).toContain('src/auth.ts:42');
    expect(postSevBody[0]!.raw).toContain('Missing auth check');

    // 12. Outdented sibling bullet under ## Medium, post-blank explicit CRITICAL under heading, bold Classification, inline triple-backtick fence, plain prose after Severity: Low
    expect(parseFindings('adversarial-native', [
      '## Medium',
      '- First finding in `src/net.ts:15`',
      '  - **Classification:** FIXABLE',
      '- Second finding in `src/retry.ts:40`',
    ].join('\n'), true).map(f => f.label)).toEqual(['Medium', 'Medium']);
    expect(parseFindings('adversarial-native', [
      '### 1. Auth check in `src/auth.ts:10`',
      '**Classification:** FIXABLE',
      '',
      '**CRITICAL:** Token bypasses verification.',
      '**Severity:** Low',
    ].join('\n'), true).some(f => (rank(f.label) ?? 0) >= 4)).toBe(true);
    expect(parseFindings('adversarial-native', '### 1. [Low] Nit in `src/a.ts:10`\n**Classification: FIXABLE**', true).map(f => f.label)).toEqual(['Low']);
    expect(parseFindings('adversarial-native', '```foo```\n### 1. [Low] Nit in `src/a.ts:10`\n**Classification:** FIXABLE', true).map(f => f.label)).toEqual(['Low']);
    const unratedProseAfterLow = parseFindings('adversarial-native', [
      'lib/a.ts:10 — minor style',
      'Severity: Low',
      'The session token is never invalidated on logout.',
      'Classification: FIXABLE',
    ].join('\n'), true);
    expect(unratedProseAfterLow.map(f => f.label)).toEqual(['Low', 'CRITICAL']);
    expect(unratedProseAfterLow[1]!.raw).toContain('session token');

    // 13. Heading-rated post-gap Blocks: no binds on [High] (0 blockers) while CRITICAL and unrated stay blocking
    const headingRatedPostGap = parseFindings('adversarial-native', [
      '### 1. [High] Retry policy in `src/net.ts:10`',
      '**Classification:** FIXABLE',
      '',
      '**Blocks:** no',
    ].join('\n'), true);
    expect(headingRatedPostGap).toHaveLength(1);
    expect(statesNoBlocks(headingRatedPostGap[0]!.raw)).toBe(true);
    const critHeadingPostGap = parseFindings('adversarial-native', [
      '### 1. CRITICAL: Auth bypass in `src/auth.ts:10`',
      '**Classification:** FIXABLE',
      '',
      '**Blocks:** no',
    ].join('\n'), true);
    expect(critHeadingPostGap.some(f => (rank(f.label) ?? 0) >= 4 && !statesNoBlocks(f.raw))).toBe(true);

    // 14. Legacy grouped-v1 reconciliation: Severity: Low + Blocks: no before trailing Classification: FIXABLE reconciles cleanly (0 blockers)
    const cTrail = mkPassDir('p4-legacy-trailing-class-after-blocks-no');
    const bfTrail = path.join(cTrail.dir, 'briefs/nat.md');
    const ofTrail = path.join(cTrail.dir, 'out/nat.txt');
    const briefTrail = `Review brief for adversarial-native on ${CLASS_ATTR_TREE}\n`;
    fs.writeFileSync(bfTrail, briefTrail);
    appendEvent(cTrail.ledger, { event: 'rendered', reader: 'adversarial-native', role: 'adversarial-native', file: bfTrail, sha256: promptHash(briefTrail), bytes: Buffer.byteLength(briefTrail), pass: 'p1', stage: 'voices', workdir: CLASS_ATTR_WORKDIR, tree: CLASS_ATTR_TREE, verdict: 1 });
    expect(recordSent(cTrail.ledger, 'adversarial-native', briefTrail).ok).toBe(true);
    const trailReply = [
      `REVIEWED_TREE: ${CLASS_ATTR_TREE}`,
      'REVIEW_VERDICT: blocking=0',
      '',
      '### 1. Minor nit in `src/a.ts:10`',
      '- **Severity:** Low',
      '- **Blocks:** no',
      '- **Classification:** FIXABLE',
    ].join('\n');
    fs.writeFileSync(ofTrail, trailReply);
    const shaTrail = promptHash(trailReply);
    const legacyTrailRows: MergedLine[] = [
      { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: '### 1. Minor nit in `src/a.ts:10` | - **Severity:** Low | - **Blocks:** no', output_sha256: shaTrail },
      { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'CRITICAL', raw: '- **Classification:** FIXABLE', output_sha256: shaTrail },
    ];
    fs.writeFileSync(cTrail.merged, legacyTrailRows.map(r => JSON.stringify(r) + '\n').join(''));
    appendEvent(cTrail.ledger, { event: 'output', reader: 'adversarial-native', sha256: shaTrail, file: path.resolve(ofTrail), merged: path.resolve(cTrail.merged), ids: legacyTrailRows.map(r => r.id), review: true, tree: CLASS_ATTR_TREE, reported_tree: CLASS_ATTR_TREE, tree_ok: true });
    judgeAll(cTrail.ledger, cTrail.merged, cTrail.dir);
    expect(verify(cTrail.ledger).clean).toBe(true);
    expect(ledgerBlockers(cTrail.ledger)).toEqual([]);
  });
});
