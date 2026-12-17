/**
 * Deterministic unit tests for pass-directory matching in lib/review-stages.ts.
 *
 * Value: protects=latestPassGroup superseding and pass-group pairing across both pN / pN-voices
 * and pass-pN / pass-pN-voices layouts, preservation of non-pass directories alongside the active
 * pass group, and accurate isPassDir carry attribution (pass_from_tree) in evaluateFromSources;
 * fails_when=older pass-p1/pass-p2 directories leak stale stages past a newer p3 pass, pass-pN
 * fails to group with pass-pN-voices, a non-pass directory is dropped as a pass directory, or a
 * pass-pN / pass-pN-voices carry is misclassified as non-pass;
 * why_new=unifies pass-directory matching under PASS_DIR_RE across latestPassGroup and isPassDir;
 * seam=lib/review-stages.ts;
 * no_claim=live subagent execution or git CLI directory discovery (tested with deterministic
 * pass-manifest and ledger fixtures only).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promptHash } from '../lib/review-brief';
import { appendEvent, collect, recordJudgment, recordSent } from '../lib/review-ledger';
import { writeManifest, type Manifest, type PassReader } from '../lib/review-pass';
import { evaluateRunStages, type StageTreeCarryChecker } from '../lib/review-stages';

const tmps: string[] = [];
afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const TREE_1 = `${'1'.repeat(40)} /workspace/sample-repo`;
const TREE_2 = `${'2'.repeat(40)} /workspace/sample-repo`;
const TREE_3 = `${'3'.repeat(40)} /workspace/sample-repo`;

interface ReaderFixtureSpec {
  reader: string;
  role: NonNullable<PassReader['role']>;
  stage: 'specialists' | 'red-team' | 'voices';
  tree: string;
  complete?: boolean;
}

function cleanReply(role: string, tree: string): string {
  const header = `REVIEWED_TREE: ${tree}\nREVIEW_VERDICT: blocking=0`;
  if (role === 'adversarial-native' || role === 'outside-voice') {
    return `${header}\n\nNo defects found in the branch diff.\n\nRecommendation: Ship as-is.`;
  }
  return `${header}\n\nNO FINDINGS`;
}

function mkRunRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-pass-dir-'));
  tmps.push(root);
  return root;
}

/**
 * Create a concrete historical pass directory layout (<root>/<dirName>) containing
 * pass-manifest.json, briefs/, out/, merged.jsonl, judged.jsonl, and review-ledger.jsonl.
 */
function createPassDirFixture(
  root: string,
  dirName: string,
  readers: readonly ReaderFixtureSpec[],
): { dir: string; ledger: string } {
  const dir = path.join(root, dirName);
  fs.mkdirSync(path.join(dir, 'briefs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
  const ledger = path.join(dir, 'review-ledger.jsonl');
  const merged = path.join(dir, 'merged.jsonl');
  const manifestFile = path.join(dir, 'pass-manifest.json');

  const manifestReaders: PassReader[] = readers.map(spec => ({
    reader: spec.reader,
    stage: spec.stage,
    title: `ship ${dirName} ${spec.reader}`,
    state: spec.complete === false ? 'rendered' : 'collected',
    role: spec.role,
    ...(spec.reader.includes('/') ? { name: spec.reader.split('/')[1] } : {}),
  }));

  const manifest: Manifest = {
    version: 1,
    pass: dirName,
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
    readers: manifestReaders,
  };
  writeManifest(manifestFile, manifest);

  let anyCollected = false;
  for (const spec of readers) {
    const safeName = spec.reader.replace(/[^a-z0-9_-]+/gi, '_');
    const briefFile = path.join(dir, 'briefs', `${safeName}.md`);
    const briefBody = `Review brief for ${spec.reader} in ${dirName} on ${spec.tree}\n`;
    fs.writeFileSync(briefFile, briefBody);
    appendEvent(ledger, {
      event: 'rendered',
      reader: spec.reader,
      role: spec.role,
      name: spec.reader.includes('/') ? spec.reader.split('/')[1] : null,
      file: briefFile,
      sha256: promptHash(briefBody),
      bytes: Buffer.byteLength(briefBody),
      pass: dirName,
      stage: spec.stage,
      workdir: '/workspace/sample-repo',
      tree: spec.tree,
      verdict: 1,
    });

    if (spec.complete !== false) {
      const sent = recordSent(ledger, spec.reader, briefBody);
      expect(sent.ok).toBe(true);
      const reply = cleanReply(spec.role, spec.tree);
      const outFile = path.join(dir, 'out', `${safeName}.txt`);
      fs.writeFileSync(outFile, reply);
      const collected = collect(
        ledger,
        spec.reader,
        reply,
        merged,
        outFile,
        undefined,
        { ok: true, expected: spec.tree, reported: spec.tree, moved: false },
        true,
        spec.role === 'outside-voice'
          ? { model: 'anthropic/claude-opus-5-5', family: 'anthropic', provider: 'host-subagent', native_model: 'google/gemini-4-neon', native_family: 'google' }
          : undefined,
      );
      expect(collected.review).toBe(true);
      anyCollected = true;
    }
  }

  if (anyCollected) {
    const judgedFile = path.join(dir, 'judged.jsonl');
    fs.writeFileSync(judgedFile, '');
    const judged = recordJudgment(ledger, [], [], judgedFile, merged);
    expect(judged.ok).toBe(true);
  }

  return { dir, ledger };
}

describe('review-stages PASS_DIR_RE directory matching', () => {
  test('newer p3 pass supersedes older pass-p1, pass-p1-voices, pass-p2, and pass-p2-voices directories', () => {
    const root = mkRunRoot();
    const passP1 = createPassDirFixture(root, 'pass-p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_1 },
    ]);
    const passP1Voices = createPassDirFixture(root, 'pass-p1-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_1 },
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', tree: TREE_1 },
    ]);
    const passP2 = createPassDirFixture(root, 'pass-p2', [
      { reader: 'specialist/correctness', role: 'specialist', stage: 'specialists', tree: TREE_2 },
    ]);
    const passP2Voices = createPassDirFixture(root, 'pass-p2-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_2 },
    ]);
    const p3 = createPassDirFixture(root, 'p3', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_3 },
    ]);
    const p3Voices = createPassDirFixture(root, 'p3-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_3 },
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', tree: TREE_3 },
    ]);

    const report = evaluateRunStages({
      ledgers: [
        passP1.ledger,
        passP1Voices.ledger,
        passP2.ledger,
        passP2Voices.ledger,
        p3.ledger,
        p3Voices.ledger,
      ],
      currentTree: TREE_3,
      workdirClean: true,
    });

    expect(report).not.toBeNull();
    expect(report!.review_complete).toBe(true);
    expect(report!.stale).toEqual([]);
    expect(report!.incomplete).toEqual([]);
    expect(report!.bound.map(s => s.reader).sort()).toEqual([
      'adversarial-native',
      'outside-voice',
      'specialist-batched',
    ]);
    expect(report!.bound.every(s => s.tree === TREE_3)).toBe(true);
  });

  test('newer pass-p3 and pass-p3-voices supersede older p1 and p2-voices directories', () => {
    const root = mkRunRoot();
    const p1 = createPassDirFixture(root, 'p1', [
      { reader: 'specialist/testing', role: 'specialist', stage: 'specialists', tree: TREE_1 },
    ]);
    const p2Voices = createPassDirFixture(root, 'p2-voices', [
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', tree: TREE_2 },
    ]);
    const passP3 = createPassDirFixture(root, 'pass-p3', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_3 },
    ]);
    const passP3Voices = createPassDirFixture(root, 'pass-p3-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_3 },
    ]);

    const report = evaluateRunStages({
      ledgers: [p1.ledger, p2Voices.ledger, passP3.ledger, passP3Voices.ledger],
      currentTree: TREE_3,
      workdirClean: true,
    });

    expect(report).not.toBeNull();
    expect(report!.review_complete).toBe(true);
    expect(report!.stale).toEqual([]);
    expect(report!.incomplete).toEqual([]);
    expect(report!.bound.map(s => s.reader).sort()).toEqual([
      'adversarial-native',
      'specialist-batched',
    ]);
  });

  test('pass-pN groups cleanly with pass-pN-voices and preserves incomplete voice gating while superseding older passes', () => {
    const root = mkRunRoot();
    const passP1 = createPassDirFixture(root, 'pass-p1', [
      { reader: 'specialist/correctness', role: 'specialist', stage: 'specialists', tree: TREE_1 },
    ]);
    const passP2 = createPassDirFixture(root, 'pass-p2', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const passP2VoicesComplete = createPassDirFixture(root, 'pass-p2-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_2 },
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', tree: TREE_2 },
    ]);

    const completeReport = evaluateRunStages({
      ledgers: [passP1.ledger, passP2.ledger, passP2VoicesComplete.ledger],
      currentTree: TREE_2,
      workdirClean: true,
    });
    expect(completeReport).not.toBeNull();
    expect(completeReport!.review_complete).toBe(true);
    expect(completeReport!.stale).toEqual([]);
    expect(completeReport!.incomplete).toEqual([]);
    expect(completeReport!.bound.map(s => s.reader).sort()).toEqual([
      'adversarial-native',
      'outside-voice',
      'specialist-batched',
    ]);

    // Negative check: an incomplete reader in pass-p2-voices stays in the active pass-2 group
    // and blocks completion while older stale pass-p1 remains superseded.
    const root2 = mkRunRoot();
    const oldP1 = createPassDirFixture(root2, 'pass-p1', [
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_1 },
    ]);
    const activeP2 = createPassDirFixture(root2, 'pass-p2', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const activeP2Voices = createPassDirFixture(root2, 'pass-p2-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_2 },
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', tree: TREE_2, complete: false },
    ]);

    const incompleteReport = evaluateRunStages({
      ledgers: [oldP1.ledger, activeP2.ledger, activeP2Voices.ledger],
      currentTree: TREE_2,
      workdirClean: true,
    });
    expect(incompleteReport).not.toBeNull();
    expect(incompleteReport!.review_complete).toBe(false);
    expect(incompleteReport!.stale).toEqual([]);
    expect(incompleteReport!.incomplete.map(s => s.reader)).toEqual(['outside-voice']);
    expect(incompleteReport!.bound.map(s => s.reader).sort()).toEqual([
      'adversarial-native',
      'specialist-batched',
    ]);

    // Mixed naming with the same pass number (pass-p2 + p2-voices) groups together as pass 2.
    const root3 = mkRunRoot();
    const mixedOld = createPassDirFixture(root3, 'pass-p1', [
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_1 },
    ]);
    const mixedP2 = createPassDirFixture(root3, 'pass-p2', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const mixedP2Voices = createPassDirFixture(root3, 'p2-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_2 },
    ]);
    const mixedReport = evaluateRunStages({
      ledgers: [mixedOld.ledger, mixedP2.ledger, mixedP2Voices.ledger],
      currentTree: TREE_2,
      workdirClean: true,
    });
    expect(mixedReport).not.toBeNull();
    expect(mixedReport!.review_complete).toBe(true);
    expect(mixedReport!.stale).toEqual([]);
    expect(mixedReport!.bound.map(s => s.reader).sort()).toEqual([
      'adversarial-native',
      'specialist-batched',
    ]);
  });

  test('non-pass directories and near-miss directory names stay active and are never superseded', () => {
    const root = mkRunRoot();
    const oldPass = createPassDirFixture(root, 'pass-p1', [
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_1 },
    ]);
    const activePass = createPassDirFixture(root, 'p3', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_3 },
    ]);
    // Concrete non-pass and near-miss directory names that must NOT match PASS_DIR_RE.
    const targeted = createPassDirFixture(root, 'targeted', [
      { reader: 'targeted/auth', role: 'targeted', stage: 'voices', tree: TREE_3 },
    ]);
    const nearMissExtra = createPassDirFixture(root, 'pass-p1-extra', [
      { reader: 'specialist/data', role: 'specialist', stage: 'specialists', tree: TREE_3 },
    ]);
    const nearMissNoDigits = createPassDirFixture(root, 'pass-p', [
      { reader: 'specialist/perf', role: 'specialist', stage: 'specialists', tree: TREE_3 },
    ]);
    const nearMissNoP = createPassDirFixture(root, 'pass-1', [
      { reader: 'specialist/docs', role: 'specialist', stage: 'specialists', tree: TREE_3 },
    ]);
    const nearMissPrefix = createPassDirFixture(root, 'myp1', [
      { reader: 'specialist/testing', role: 'specialist', stage: 'specialists', tree: TREE_3 },
    ]);

    const boundReport = evaluateRunStages({
      ledgers: [
        oldPass.ledger,
        activePass.ledger,
        targeted.ledger,
        nearMissExtra.ledger,
        nearMissNoDigits.ledger,
        nearMissNoP.ledger,
        nearMissPrefix.ledger,
      ],
      currentTree: TREE_3,
      workdirClean: true,
    });

    expect(boundReport).not.toBeNull();
    expect(boundReport!.review_complete).toBe(true);
    expect(boundReport!.stale).toEqual([]);
    expect(boundReport!.bound.map(s => s.reader).sort()).toEqual([
      'specialist-batched',
      'specialist/data',
      'specialist/docs',
      'specialist/perf',
      'specialist/testing',
      'targeted/auth',
    ]);

    // Negative check: a stale non-pass directory stays active even beside a newer p3 pass,
    // failing closed instead of being silently dropped.
    const rootStale = mkRunRoot();
    const p3Fresh = createPassDirFixture(rootStale, 'p3', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_3 },
    ]);
    const staleCustom = createPassDirFixture(rootStale, 'custom-review', [
      { reader: 'targeted/security', role: 'targeted', stage: 'voices', tree: TREE_1 },
    ]);
    const staleNearMiss = createPassDirFixture(rootStale, 'pass-p1-extra', [
      { reader: 'specialist/correctness', role: 'specialist', stage: 'specialists', tree: TREE_1 },
    ]);

    const staleReport = evaluateRunStages({
      ledgers: [p3Fresh.ledger, staleCustom.ledger, staleNearMiss.ledger],
      currentTree: TREE_3,
      workdirClean: true,
    });

    expect(staleReport).not.toBeNull();
    expect(staleReport!.review_complete).toBe(false);
    expect(staleReport!.stale.map(s => s.reader).sort()).toEqual([
      'specialist/correctness',
      'targeted/security',
    ]);
    expect(staleReport!.bound.map(s => s.reader)).toEqual(['specialist-batched']);
  });

  test('isPassDir classifies pass-pN and pass-pN-voices as pass directories for carry pass_from_tree attribution while excluding non-pass directories', () => {
    const allowCarry: StageTreeCarryChecker = ({ recordedTree, expectedTree }) =>
      recordedTree === expectedTree ? { ok: true, mode: 'exact' } : { ok: true, mode: 'base_merge' };

    // Case 1: pass-p2 is carried from TREE_1 while non-pass targeted/ is exact on TREE_2.
    // Because pass-p2 matches PASS_DIR_RE (isPassDir=true) and targeted does not, targeted must
    // NOT mark passHasExact=true, so carried.pass_from_tree records TREE_1.
    const root1 = mkRunRoot();
    const passP2Carried = createPassDirFixture(root1, 'pass-p2', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
    ]);
    const targetedExact1 = createPassDirFixture(root1, 'targeted', [
      { reader: 'targeted/auth', role: 'targeted', stage: 'voices', tree: TREE_2 },
    ]);
    const report1 = evaluateRunStages({
      ledgers: [passP2Carried.ledger, targetedExact1.ledger],
      currentTree: TREE_2,
      workdirClean: true,
      carryCheck: allowCarry,
      base: 'main',
    });
    expect(report1).not.toBeNull();
    expect(report1!.review_complete).toBe(true);
    expect(report1!.carried).toEqual({
      from_tree: TREE_1,
      mode: 'base_merge',
      pass_from_tree: TREE_1,
    });

    // Case 2: pass-p2-voices is carried from TREE_1 while non-pass targeted/ is exact on TREE_2.
    const root2 = mkRunRoot();
    const passP2VoicesCarried = createPassDirFixture(root2, 'pass-p2-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_1 },
    ]);
    const targetedExact2 = createPassDirFixture(root2, 'targeted', [
      { reader: 'targeted/auth', role: 'targeted', stage: 'voices', tree: TREE_2 },
    ]);
    const report2 = evaluateRunStages({
      ledgers: [passP2VoicesCarried.ledger, targetedExact2.ledger],
      currentTree: TREE_2,
      workdirClean: true,
      carryCheck: allowCarry,
      base: 'main',
    });
    expect(report2).not.toBeNull();
    expect(report2!.review_complete).toBe(true);
    expect(report2!.carried).toEqual({
      from_tree: TREE_1,
      mode: 'base_merge',
      pass_from_tree: TREE_1,
    });

    // Case 3: pass-p2 is exact on TREE_2 while non-pass targeted/ is carried from TREE_1.
    // passHasExact becomes true for pass-p2, so carried omits pass_from_tree.
    const root3 = mkRunRoot();
    const passP2Exact = createPassDirFixture(root3, 'pass-p2', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const targetedCarried = createPassDirFixture(root3, 'targeted', [
      { reader: 'targeted/auth', role: 'targeted', stage: 'voices', tree: TREE_1 },
    ]);
    const report3 = evaluateRunStages({
      ledgers: [passP2Exact.ledger, targetedCarried.ledger],
      currentTree: TREE_2,
      workdirClean: true,
      carryCheck: allowCarry,
      base: 'main',
    });
    expect(report3).not.toBeNull();
    expect(report3!.review_complete).toBe(true);
    expect(report3!.carried).toEqual({
      from_tree: TREE_1,
      mode: 'base_merge',
    });
    expect(report3!.carried?.pass_from_tree).toBeUndefined();

    // Case 4: near-miss non-pass dir (pass-p2-extra) is exact on TREE_2 while p2 is carried from TREE_1.
    // pass-p2-extra must NOT count as a pass dir, so pass_from_tree stays TREE_1.
    const root4 = mkRunRoot();
    const p2Carried = createPassDirFixture(root4, 'p2', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
    ]);
    const nearMissExact = createPassDirFixture(root4, 'pass-p2-extra', [
      { reader: 'specialist/correctness', role: 'specialist', stage: 'specialists', tree: TREE_2 },
    ]);
    const report4 = evaluateRunStages({
      ledgers: [p2Carried.ledger, nearMissExact.ledger],
      currentTree: TREE_2,
      workdirClean: true,
      carryCheck: allowCarry,
      base: 'main',
    });
    expect(report4).not.toBeNull();
    expect(report4!.review_complete).toBe(true);
    expect(report4!.carried).toEqual({
      from_tree: TREE_1,
      mode: 'base_merge',
      pass_from_tree: TREE_1,
    });
  });

  test('numeric pass comparison supersedes pass-p9 with pass-p10 and ignores renderless higher-numbered directories', () => {
    const root = mkRunRoot();
    const passP9 = createPassDirFixture(root, 'pass-p9', [
      { reader: 'specialist/correctness', role: 'specialist', stage: 'specialists', tree: TREE_1 },
    ]);
    const passP10 = createPassDirFixture(root, 'pass-p10', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const passP10Voices = createPassDirFixture(root, 'pass-p10-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_2 },
    ]);
    // A higher-numbered pass-p11 directory with no rendered events must not supersede pass-p10.
    const emptyP11Dir = path.join(root, 'pass-p11');
    fs.mkdirSync(emptyP11Dir, { recursive: true });
    const emptyP11Ledger = path.join(emptyP11Dir, 'review-ledger.jsonl');
    appendEvent(emptyP11Ledger, { event: 'program', detail: 'no rendered brief yet' });

    const report = evaluateRunStages({
      ledgers: [passP9.ledger, passP10.ledger, passP10Voices.ledger, emptyP11Ledger],
      currentTree: TREE_2,
      workdirClean: true,
    });

    expect(report).not.toBeNull();
    expect(report!.review_complete).toBe(true);
    expect(report!.stale).toEqual([]);
    expect(report!.incomplete).toEqual([]);
    expect(report!.bound.map(s => s.reader).sort()).toEqual([
      'adversarial-native',
      'specialist-batched',
    ]);
  });
});
