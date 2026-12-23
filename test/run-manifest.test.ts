/**
 * Immutable run-manifest and deterministic prompt_sha tests:
 *   - computePromptSha framing, sorting, 1-byte tamper sensitivity
 *   - buildRunManifest / validateRunManifest / verifyRunManifest / receipt binding
 *   - gstack-ship-receipt write / manifest-hash / verify (including legacy receipts & missing operands)
 *   - gstack-telemetry-log strictly anonymous skill-usage.jsonl + local-only 0600 run-manifests.jsonl sidecar & 3-way join
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import {
  appendTelemetryRunManifest,
  buildRunManifest,
  buildTelemetryRunManifestRecord,
  computeManifestSha,
  computePromptSha,
  findMissingFlagOperands,
  parseCostUsd,
  validateRunManifest,
  verifyReceiptManifestBinding,
  verifyRunManifest,
  type RunManifest,
} from '../lib/run-manifest';
import { carryReceipt, extractReceipt, renderReceiptBlock, validateReceipt } from '../lib/ship-receipt';
import { cleanup, ghShim, makeFixtureRepo, makePr, runBin, type FixtureRepo } from './helpers/restamp-fixture';
import { LISTED_REVIEW } from './helpers/recorded-review-fixture';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');

const dirs: string[] = [];
const repos: FixtureRepo[] = [];

function mkTmp(prefix = 'run-manifest-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function mkRepo(): FixtureRepo {
  const r = makeFixtureRepo({ prefix: 'run-manifest-repo-' });
  repos.push(r);
  return r;
}

afterEach(() => {
  while (repos.length) cleanup(repos.pop()!);
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

setDefaultTimeout(30_000);

const VALID_SHA256 = 'a'.repeat(64);
const VALID_BASE = '1'.repeat(40);
const VALID_HEAD = '2'.repeat(40);
const OTHER_HEAD = '9'.repeat(40);
const MANIFEST_KEYS = ['prompt_sha', 'resolved_model', 'base_sha', 'cost_usd', 'issue_id', 'pr', 'head'] as const;

describe('computePromptSha', () => {
  test('hashes SKILL.md + sorted overlays deterministically and is invariant to overlay arg order', () => {
    const dir = mkTmp();
    const skill = path.join(dir, 'SKILL.md');
    const ovDir = path.join(dir, 'overlays');
    fs.mkdirSync(ovDir, { recursive: true });
    const ovA = path.join(ovDir, 'a-strict.md');
    const ovB = path.join(ovDir, 'b-review.md');
    fs.writeFileSync(skill, '# Ship Skill\nRun checks carefully.\n');
    fs.writeFileSync(ovA, 'Overlay A rules.\n');
    fs.writeFileSync(ovB, 'Overlay B rules.\n');

    const r1 = computePromptSha({ skillPath: skill, overlayPaths: [ovB, ovA], rootDir: dir });
    const r2 = computePromptSha({ skillPath: skill, overlayPaths: [ovA, ovB], rootDir: dir });
    const r3 = computePromptSha({ skillPath: skill, overlayPaths: [ovA, ovB, ovA, skill], rootDir: dir });

    expect(r1.prompt_sha).toMatch(/^[0-9a-f]{64}$/);
    expect(r1.prompt_sha).toBe(r2.prompt_sha);
    expect(r1.prompt_sha).toBe(r3.prompt_sha);
    expect(r1.inputs.map(i => i.path)).toEqual(['SKILL.md', 'overlays/a-strict.md', 'overlays/b-review.md']);
    expect(r1.inputs[0]!.bytes).toBe(Buffer.byteLength('# Ship Skill\nRun checks carefully.\n'));
    expect(r1.inputs[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test('1-byte edit to SKILL.md or any active overlay changes prompt_sha deterministically', () => {
    const dir = mkTmp();
    const skill = path.join(dir, 'SKILL.md');
    const ov = path.join(dir, 'overlay.md');
    const origSkill = '# Ship Skill v1\n';
    const origOv = 'active overlay content\n';
    fs.writeFileSync(skill, origSkill);
    fs.writeFileSync(ov, origOv);

    const baseline = computePromptSha({ skillPath: skill, overlayPaths: [ov], rootDir: dir });

    fs.writeFileSync(skill, '# Ship Skill v2\n');
    const skillChanged = computePromptSha({ skillPath: skill, overlayPaths: [ov], rootDir: dir });
    expect(skillChanged.prompt_sha).not.toBe(baseline.prompt_sha);

    fs.writeFileSync(skill, origSkill);
    fs.writeFileSync(ov, 'active overlay contenT\n');
    const ovChanged = computePromptSha({ skillPath: skill, overlayPaths: [ov], rootDir: dir });
    expect(ovChanged.prompt_sha).not.toBe(baseline.prompt_sha);
    expect(ovChanged.prompt_sha).not.toBe(skillChanged.prompt_sha);

    fs.writeFileSync(ov, origOv);
    const restored = computePromptSha({ skillPath: skill, overlayPaths: [ov], rootDir: dir });
    expect(restored.prompt_sha).toBe(baseline.prompt_sha);
  });

  test('length- and null-prefixed framing prevents boundary collisions across files', () => {
    const d1 = mkTmp();
    const d2 = mkTmp();
    fs.writeFileSync(path.join(d1, 'SKILL.md'), 'abc');
    fs.writeFileSync(path.join(d1, 'ov.md'), 'def');
    fs.writeFileSync(path.join(d2, 'SKILL.md'), 'ab');
    fs.writeFileSync(path.join(d2, 'ov.md'), 'cdef');

    const h1 = computePromptSha({ skillPath: 'SKILL.md', overlayPaths: ['ov.md'], rootDir: d1 });
    const h2 = computePromptSha({ skillPath: 'SKILL.md', overlayPaths: ['ov.md'], rootDir: d2 });
    expect(h1.prompt_sha).not.toBe(h2.prompt_sha);

    const d3 = mkTmp();
    fs.writeFileSync(path.join(d3, 'SKILL.md'), 'abc\x00v1\x00overlay\x00ov.md\x003\x00def');
    const h3 = computePromptSha({ skillPath: 'SKILL.md', rootDir: d3 });
    expect(h3.prompt_sha).not.toBe(h1.prompt_sha);
  });

  test('rejects missing files and directories', () => {
    const dir = mkTmp();
    expect(() => computePromptSha({ skillPath: path.join(dir, 'missing.md') })).toThrow(/unreadable/);
    expect(() => computePromptSha({ skillPath: dir })).toThrow(/regular file/);
  });
});

describe('buildRunManifest, validateRunManifest, verifyRunManifest, and receipt binding', () => {
  test('builds a frozen deterministic manifest and validates cleanly', () => {
    const m1 = buildRunManifest({
      prompt_sha: VALID_SHA256,
      resolved_model: 'google/gemini-4-neon',
      base_sha: VALID_BASE,
      cost_usd: 1.25,
      issue_id: 'PROJ-42',
      session_id: 'sess-001',
      pr: 99,
      head: VALID_HEAD,
    });
    const m2 = buildRunManifest({
      head: VALID_HEAD,
      pr: 99,
      session_id: 'sess-001',
      issue_id: 'PROJ-42',
      cost_usd: 1.25,
      base_sha: VALID_BASE,
      resolved_model: '  google/gemini-4-neon  ',
      prompt_sha: VALID_SHA256,
    });

    expect(Object.isFrozen(m1)).toBe(true);
    expect(m1.manifest_sha).toMatch(/^[0-9a-f]{64}$/);
    expect(m1.manifest_sha).toBe(m2.manifest_sha);
    expect(m1.resolved_model).toBe('google/gemini-4-neon');
    expect(validateRunManifest(m1)).toEqual({ ok: true, errors: [] });
    expect(verifyRunManifest(m1).ok).toBe(true);
  });

  test('strict validation rejects invalid fields, multiline values, and parses shared cost_usd forms', () => {
    expect(() => buildRunManifest({})).toThrow(/at least one manifest field/);
    expect(() => buildRunManifest({ prompt_sha: 'abc123' })).toThrow(/prompt_sha/);
    expect(() => buildRunManifest({ prompt_sha: 'A'.repeat(64) })).toThrow(/prompt_sha/);
    expect(() => buildRunManifest({ base_sha: 'short' })).toThrow(/base_sha/);
    expect(() => buildRunManifest({ base_sha: 'b'.repeat(64) })).toThrow(/base_sha/);
    expect(() => buildRunManifest({ cost_usd: -0.01 })).toThrow(/cost_usd/);
    expect(() => buildRunManifest({ cost_usd: Number.NaN })).toThrow(/cost_usd/);
    expect(() => buildRunManifest({ cost_usd: Number.POSITIVE_INFINITY })).toThrow(/cost_usd/);
    expect(() => buildRunManifest({ resolved_model: '' })).toThrow(/resolved_model/);
    expect(() => buildRunManifest({ resolved_model: '   ' })).toThrow(/resolved_model/);
    expect(() => buildRunManifest({ issue_id: '' })).toThrow(/issue_id/);
    expect(() => buildRunManifest({ issue_id: '../etc/passwd' })).toThrow(/issue_id/);
    expect(() => buildRunManifest({ issue_id: 'PROJ-1; rm -rf /' })).toThrow(/issue_id/);
    expect(() => buildRunManifest({ issue_id: 'PROJ-1\nPROJ-2' })).toThrow(/issue_id/);
    expect(() => buildRunManifest({ pr: 0 })).toThrow(/pr/);
    expect(() => buildRunManifest({ pr: 1.5 })).toThrow(/pr/);

    expect(parseCostUsd('1e-6')).toBe(1e-6);
    expect(parseCostUsd('0')).toBe(0);
    expect(parseCostUsd('1\n2')).toBeUndefined();
    expect(parseCostUsd('-1')).toBeUndefined();
    expect(parseCostUsd('0x10')).toBeUndefined();

    expect(findMissingFlagOperands(['--skill-file', 'a.md', '--expected'], ['--skill-file', '--expected'])).toEqual(['--expected']);
    expect(findMissingFlagOperands(['--expected', '--json'], ['--expected'])).toEqual(['--expected']);
    expect(findMissingFlagOperands(['--cost-usd', '-1'], ['--cost-usd'])).toEqual([]);

    const zero = buildRunManifest({ cost_usd: -0, issue_id: '#123' });
    expect(Object.is(zero.cost_usd, 0)).toBe(true);
    expect(validateRunManifest(zero).ok).toBe(true);

    const untrimmed: Record<string, unknown> = { resolved_model: ' claude-opus-5-5 ' };
    untrimmed.manifest_sha = computeManifestSha(untrimmed);
    expect(validateRunManifest(untrimmed).ok).toBe(false);

    const extra: Record<string, unknown> = { ...zero, extra_field: 'tamper' };
    expect(validateRunManifest(extra).ok).toBe(false);

    // Telemetry sidecar builder accepts valid scientific notation & quoted/Unicode model, drops multiline bad fields
    const rec = buildTelemetryRunManifestRecord({
      ts: '2026-12-11T00:00:00Z',
      skill: 'ship',
      session_id: 'sess-u1',
      cost_usd: '1e-6',
      resolved_model: 'provider/"quoted"-\u03b1',
      issue_id: 'PROJ-1\n{"evil":1}',
    });
    expect(rec).not.toBeNull();
    expect(rec!.cost_usd).toBe(1e-6);
    expect(rec!.resolved_model).toBe('provider/"quoted"-\u03b1');
    expect(rec!.issue_id).toBeUndefined();
  });

  test('detects single-field manifest edits, 1-byte disk drift, and receipt PR/head mismatch while preserving carries', () => {
    const dir = mkTmp();
    const skill = path.join(dir, 'SKILL.md');
    const ov = path.join(dir, 'ov.md');
    fs.writeFileSync(skill, 'skill body v1\n');
    fs.writeFileSync(ov, 'overlay body v1\n');

    const { prompt_sha } = computePromptSha({ skillPath: skill, overlayPaths: [ov], rootDir: dir });
    const manifest = buildRunManifest({
      prompt_sha,
      resolved_model: 'google/gemini-4-neon',
      base_sha: VALID_BASE,
      cost_usd: 0.42,
      issue_id: 'ENG-101',
      session_id: 'sess-tamper-1',
      pr: 42,
      head: VALID_HEAD,
    });

    const okDisk = verifyRunManifest(manifest, { skillPath: skill, overlayPaths: [ov], rootDir: dir });
    expect(okDisk.ok).toBe(true);
    expect(okDisk.mismatches).toEqual([]);
    expect(okDisk.computed_prompt_sha).toBe(prompt_sha);

    const tamperedCost: RunManifest = { ...manifest, cost_usd: 0.43 };
    expect(validateRunManifest(tamperedCost).ok).toBe(false);
    expect(verifyRunManifest(tamperedCost).mismatches.some(m => m.field === 'manifest_sha')).toBe(true);

    const tamperedIssue: RunManifest = { ...manifest, issue_id: 'ENG-102' };
    expect(verifyRunManifest(tamperedIssue).mismatches.some(m => m.field === 'manifest_sha')).toBe(true);

    fs.writeFileSync(ov, 'overlay body v2\n');
    const vDisk = verifyRunManifest(manifest, { skillPath: skill, overlayPaths: [ov], rootDir: dir });
    expect(vDisk.ok).toBe(false);
    expect(vDisk.mismatches.some(m => m.field === 'prompt_sha')).toBe(true);

    const legacy = { schema_version: 1 as const, pr: 42, head: VALID_HEAD, base: 'main' };
    expect(validateReceipt(legacy)).toEqual([]);
    const withManifest = { ...legacy, run_manifest: manifest };
    expect(validateReceipt(withManifest)).toEqual([]);
    expect(validateReceipt({ ...legacy, run_manifest: tamperedCost }).length).toBeGreaterThan(0);

    // Intact manifest copied from another PR or another head is rejected
    const wrongPrReceipt = { schema_version: 1 as const, pr: 99, head: VALID_HEAD, base: 'main', run_manifest: manifest };
    expect(verifyReceiptManifestBinding(wrongPrReceipt).some(m => m.field === 'pr')).toBe(true);
    expect(validateReceipt(wrongPrReceipt).length).toBeGreaterThan(0);

    const wrongHeadReceipt = { schema_version: 1 as const, pr: 42, head: OTHER_HEAD, base: 'main', run_manifest: manifest };
    expect(verifyReceiptManifestBinding(wrongHeadReceipt).some(m => m.field === 'head')).toBe(true);
    expect(validateReceipt(wrongHeadReceipt).length).toBeGreaterThan(0);

    // Carrying a receipt to a new head preserves run_manifest (bound to carry.from) and still validates
    const carried = carryReceipt(
      withManifest,
      '3'.repeat(40),
      { from: VALID_HEAD, reason: 'base merge', product_patch_id: 'none', changed_paths: [], merge_commits: 1, range_diff: 'empty', covers: [], reruns: [] },
      { tree: '4'.repeat(40), productPatchId: 'none' },
    );
    expect((carried as any).run_manifest).toEqual(manifest);
    expect(validateReceipt(carried)).toEqual([]);

    // Carried receipt with an unrelated manifest head is still rejected
    const foreignManifest = buildRunManifest({ prompt_sha, pr: 42, head: OTHER_HEAD });
    expect(validateReceipt({ ...carried, run_manifest: foreignManifest }).length).toBeGreaterThan(0);
  });
});

describe.skipIf(process.platform === 'win32')('CLI & end-to-end telemetry + ship-receipt join', () => {
  function runTelemetry(stateDir: string, args: string[]) {
    const fakeBin = path.join(stateDir, 'fake-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(path.join(fakeBin, 'curl'), '#!/bin/sh\nprintf 200\n', { mode: 0o755 });
    const env = {
      ...process.env,
      HOME: path.join(stateDir, 'home'),
      GSTACK_HOME: stateDir,
      GSTACK_STATE_ROOT: stateDir,
      GSTACK_STATE_DIR: stateDir,
      GSTACK_DIR: ROOT,
      GSTACK_SUPABASE_URL: 'https://telemetry.fixture.invalid',
      GSTACK_SUPABASE_ANON_KEY: 'fixture',
      GSTACK_TEST_BLOCK_LIVE_TELEMETRY: '1',
      PATH: `${fakeBin}:${process.env.PATH}`,
    };
    fs.mkdirSync(env.HOME, { recursive: true });
    const cfg = spawnSync(path.join(BIN, 'gstack-config'), ['set', 'telemetry', 'anonymous'], {
      cwd: stateDir,
      env,
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(cfg.status).toBe(0);
    return spawnSync(path.join(BIN, 'gstack-telemetry-log'), args, {
      cwd: stateDir,
      env,
      encoding: 'utf8',
      timeout: 20_000,
    });
  }

  test('gstack-ship-receipt manifest-hash computes deterministic prompt_sha with zero side effects and rejects missing operands', () => {
    const repo = mkRepo();
    const skill = path.join(repo.root, 'SKILL.md');
    const ov = path.join(repo.root, 'ov.md');
    fs.writeFileSync(skill, '# Test Skill\n');
    fs.writeFileSync(ov, 'overlay line\n');

    const statusBefore = repo.git('status', '--porcelain');
    const h = runBin(repo, 'gstack-ship-receipt', ['manifest-hash', '--skill-file', skill, '--overlay', ov, '--json']);
    expect(h.status).toBe(EXIT.ok);
    const parsed = JSON.parse(h.out);
    expect(parsed.ok).toBe(true);
    expect(parsed.prompt_sha).toBe(computePromptSha({ skillPath: skill, overlayPaths: [ov] }).prompt_sha);
    expect(repo.git('status', '--porcelain')).toBe(statusBefore);

    const mismatch = runBin(repo, 'gstack-ship-receipt', [
      'manifest-hash', '--skill-file', skill, '--overlay', ov, '--expected', '0'.repeat(64), '--json',
    ]);
    expect(mismatch.status).toBe(EXIT.fail);
    expect(JSON.parse(mismatch.out).ok).toBe(false);

    // Trailing options with missing operands fail with usage instead of silently weakening checks
    expect(runBin(repo, 'gstack-ship-receipt', ['manifest-hash', '--skill-file', skill, '--expected']).status).toBe(EXIT.usage);
    expect(runBin(repo, 'gstack-ship-receipt', ['manifest-hash', '--skill-file', skill, '--expected', '--json']).status).toBe(EXIT.usage);
    expect(runBin(repo, 'gstack-ship-receipt', ['manifest-hash', '--skill-file', skill, '--overlay']).status).toBe(EXIT.usage);
  });

  test('end-to-end 3-way join (anonymous skill-usage.jsonl + local 0600 run-manifests.jsonl + ship-receipt), tamper & binding checks, and legacy verify', () => {
    const repo = mkRepo();
    const stateDir = mkTmp('run-manifest-tel-');
    const baseSha = repo.git('rev-parse', 'main');
    makePr(repo, 'feat-join', { expects: '1.2.4.0' });
    const headSha = repo.git('rev-parse', 'HEAD');

    const skillDir = path.join(repo.root, 'prompt-bundle');
    fs.mkdirSync(skillDir, { recursive: true });
    const skillFile = path.join(skillDir, 'SKILL.md');
    const overlay1 = path.join(skillDir, 'strict.md');
    const overlay2 = path.join(skillDir, 'audit.md');
    fs.writeFileSync(skillFile, '# Ship Workflow\nDeterministic manifest check.\n');
    fs.writeFileSync(overlay1, 'Overlay strict mode.\n');
    fs.writeFileSync(overlay2, 'Overlay audit rules.\n');

    const hashCmd = runBin(repo, 'gstack-ship-receipt', [
      'manifest-hash', '--skill-file', skillFile, '--overlay', overlay2, '--overlay', overlay1,
    ]);
    expect(hashCmd.status).toBe(EXIT.ok);
    const promptSha = hashCmd.out.trim();
    expect(promptSha).toMatch(/^[0-9a-f]{64}$/);

    const sessionId = 'sess-e2e-42';
    const resolvedModel = 'google/gemini-4-neon';
    const issueId = 'org/private-repo#777';
    const prNum = 42;
    const costUsd = '1e-6';

    // 1. Log telemetry event with matching manifest fields (including repo-qualified issue_id and scientific cost)
    const tel = runTelemetry(stateDir, [
      '--skill', 'ship',
      '--duration', '95',
      '--outcome', 'success',
      '--session-id', sessionId,
      '--prompt-sha', promptSha,
      '--resolved-model', resolvedModel,
      '--base-sha', baseSha,
      '--cost-usd', costUsd,
      '--issue-id', issueId,
      '--pr', String(prNum),
      '--head', headSha,
    ]);
    expect(tel.status).toBe(0);

    // 2. Write ship receipt with matching manifest flags + intact --spend-usd
    const bodyFile = path.join(repo.root, 'pr-body.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nEnd-to-end manifest join.\n');
    const w = runBin(repo, 'gstack-ship-receipt', [
      'write',
      '--pr', String(prNum),
      '--base', 'main',
      '--version', '1.2.4.0',
      '--session-kind', 'unattended',
      '--spend-usd', '0.99',
      '--skill-file', skillFile,
      '--overlay', overlay1,
      '--overlay', overlay2,
      '--resolved-model', resolvedModel,
      '--base-sha', baseSha,
      '--cost-usd', costUsd,
      '--issue-id', issueId,
      '--session-id', sessionId,
      '--body', bodyFile,
      '--json',
    ]);
    expect(w.status).toBe(EXIT.ok);

    // 3. Verify receipt via read, gstack-artifact, and gstack-ship-receipt verify (with disk check)
    const r = runBin(repo, 'gstack-ship-receipt', ['read', '--body', bodyFile, '--json']);
    expect(r.status).toBe(EXIT.ok);
    const receipt = JSON.parse(r.out);
    expect(receipt.spend_usd).toBe(0.99);
    expect(receipt.run_manifest).toBeDefined();

    const receiptJsonFile = path.join(repo.root, 'receipt.json');
    fs.writeFileSync(receiptJsonFile, JSON.stringify(receipt));
    expect(runBin(repo, 'gstack-artifact', ['validate', receiptJsonFile, '--as', 'ship-receipt']).status).toBe(EXIT.ok);

    const v = runBin(repo, 'gstack-ship-receipt', [
      'verify', '--body', bodyFile, '--skill-file', skillFile, '--overlay', overlay2, '--overlay', overlay1, '--json',
    ]);
    expect(v.status).toBe(EXIT.ok);
    const verified = JSON.parse(v.out);
    expect(verified.ok).toBe(true);
    expect(verified.legacy).toBe(false);
    expect(verified.computed_prompt_sha).toBe(promptSha);

    // Missing operand on verify --skill-file fails with usage rather than skipping disk verification
    expect(runBin(repo, 'gstack-ship-receipt', ['verify', '--body', bodyFile, '--skill-file']).status).toBe(EXIT.usage);
    expect(runBin(repo, 'gstack-ship-receipt', ['verify', '--body', bodyFile, '--skill-file', '--json']).status).toBe(EXIT.usage);

    // verify --pr checks live headRefOid and PR binding (passes on match, fails on wrong PR, stale head, or unbound receipt)
    const prBodyText = fs.readFileSync(bodyFile, 'utf8');
    const okPrEnv = ghShim(repo, { 42: { body: prBodyText, headRefOid: headSha } });
    expect(runBin(repo, 'gstack-ship-receipt', ['verify', '--pr', '42', '--json'], okPrEnv).status).toBe(EXIT.ok);

    const stalePrEnv = ghShim(repo, { 42: { body: prBodyText, headRefOid: OTHER_HEAD } });
    const vStalePr = runBin(repo, 'gstack-ship-receipt', ['verify', '--pr', '42', '--json'], stalePrEnv);
    expect(vStalePr.status).toBe(EXIT.fail);
    expect(JSON.parse(vStalePr.out).mismatches.some((m: any) => m.field === 'head')).toBe(true);

    const wrongPrEnv = ghShim(repo, { 99: { body: prBodyText, headRefOid: headSha } });
    const vWrongPr = runBin(repo, 'gstack-ship-receipt', ['verify', '--pr', '99', '--json'], wrongPrEnv);
    expect(vWrongPr.status).toBe(EXIT.fail);
    expect(JSON.parse(vWrongPr.out).mismatches.some((m: any) => m.field === 'pr')).toBe(true);

    // Unbound receipt (written without --pr) fails verify --pr
    const unboundBody = path.join(repo.root, 'unbound-body.md');
    fs.writeFileSync(unboundBody, '## Summary\n\nUnbound.\n');
    const wUnbound = runBin(repo, 'gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.2.4.0', '--session-kind', 'unattended',
      '--head', 'HEAD', '--resolved-model', resolvedModel, '--body', unboundBody, '--json',
    ]);
    expect(wUnbound.status).toBe(EXIT.ok);
    const unboundParsed = JSON.parse(wUnbound.out);
    expect(unboundParsed.head).toBe(headSha);
    expect(unboundParsed.run_manifest.head).toBe(headSha);

    const unboundPrEnv = ghShim(repo, { 42: { body: fs.readFileSync(unboundBody, 'utf8'), headRefOid: headSha } });
    const vUnboundPr = runBin(repo, 'gstack-ship-receipt', ['verify', '--pr', '42', '--json'], unboundPrEnv);
    expect(vUnboundPr.status).toBe(EXIT.fail);
    expect(JSON.parse(vUnboundPr.out).mismatches.some((m: any) => m.field === 'pr')).toBe(true);

    // 4. Negative-control privacy check: NONE of the 7 manifest fields appear in skill-usage.jsonl
    const usageLines = fs.readFileSync(path.join(stateDir, 'analytics', 'skill-usage.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    const usageEvent = usageLines.find((e: any) => e.session_id === sessionId);
    expect(usageEvent).toBeDefined();
    for (const k of MANIFEST_KEYS) {
      expect(k in usageEvent).toBe(false);
    }

    // 5. Local-only sidecar run-manifests.jsonl exists with strict 0600 permissions and joins cleanly 3 ways
    const manifestSidecarPath = path.join(stateDir, 'analytics', 'run-manifests.jsonl');
    expect(fs.existsSync(manifestSidecarPath)).toBe(true);
    expect(fs.statSync(manifestSidecarPath).mode % 0o1000).toBe(0o600);

    const manifestRows = fs.readFileSync(manifestSidecarPath, 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    const sidecar = manifestRows.find((e: any) => e.session_id === sessionId);
    expect(sidecar).toBeDefined();

    const rm: RunManifest = receipt.run_manifest;
    expect(usageEvent.session_id).toBe(sidecar.session_id);
    expect(sidecar.session_id).toBe(rm.session_id);
    expect(sidecar.base_sha).toBe(rm.base_sha);
    expect(sidecar.head).toBe(rm.head);
    expect(sidecar.head).toBe(receipt.head);
    expect(sidecar.pr).toBe(rm.pr);
    expect(sidecar.pr).toBe(receipt.pr);
    expect(sidecar.issue_id).toBe(rm.issue_id);
    expect(sidecar.prompt_sha).toBe(rm.prompt_sha);
    expect(sidecar.resolved_model).toBe(rm.resolved_model);
    expect(sidecar.cost_usd).toBe(rm.cost_usd);
    expect(sidecar.cost_usd).toBe(1e-6);
    expect(sidecar.manifest_sha).toBe(rm.manifest_sha);

    // 6. Tamper 1 field inside run_manifest -> manifest_sha mismatch; tamper top-level receipt.pr -> pr binding mismatch
    const tamperedBody = path.join(repo.root, 'pr-body-tampered.md');
    fs.writeFileSync(tamperedBody, fs.readFileSync(bodyFile, 'utf8').replace(issueId, 'org/private-repo#778'));
    const vTampered = runBin(repo, 'gstack-ship-receipt', ['verify', '--body', tamperedBody, '--json']);
    expect(vTampered.status).toBe(EXIT.fail);
    expect(JSON.parse(vTampered.out).mismatches.some((m: any) => m.field === 'manifest_sha')).toBe(true);
    expect(runBin(repo, 'gstack-ship-receipt', ['read', '--body', tamperedBody]).status).toBe(EXIT.fail);

    const mismatchedPrBody = path.join(repo.root, 'pr-body-wrong-pr.md');
    fs.writeFileSync(mismatchedPrBody, fs.readFileSync(bodyFile, 'utf8').replace('"pr": 42', '"pr": 43'));
    const vPrMismatch = runBin(repo, 'gstack-ship-receipt', ['verify', '--body', mismatchedPrBody, '--json']);
    expect(vPrMismatch.status).toBe(EXIT.fail);
    expect(JSON.parse(vPrMismatch.out).mismatches.some((m: any) => m.field === 'pr')).toBe(true);

    // 7. Tamper 1 byte in an overlay on disk -> verify with --skill-file catches prompt_sha drift
    fs.writeFileSync(overlay1, 'Overlay strict mode!\n');
    const vDrift = runBin(repo, 'gstack-ship-receipt', [
      'verify', '--body', bodyFile, '--skill-file', skillFile, '--overlay', overlay1, '--overlay', overlay2, '--json',
    ]);
    expect(vDrift.status).toBe(EXIT.fail);
    expect(JSON.parse(vDrift.out).mismatches.some((m: any) => m.field === 'prompt_sha')).toBe(true);

    // 8. Legacy receipt without run_manifest continues to pass verify and read cleanly
    const legacyBody = path.join(repo.root, 'legacy-body.md');
    fs.writeFileSync(legacyBody, '## Summary\n\nLegacy PR.\n');
    const legacyWrite = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '41', '--base', 'main', '--version', '1.2.4.0', '--session-kind', 'interactive', '--body', legacyBody, '--json',
    ]);
    expect(legacyWrite.status).toBe(EXIT.ok);
    expect('run_manifest' in JSON.parse(legacyWrite.out)).toBe(false);

    const legacyVerify = runBin(repo, 'gstack-ship-receipt', ['verify', '--body', legacyBody, '--json']);
    expect(legacyVerify.status).toBe(EXIT.ok);
    expect(JSON.parse(legacyVerify.out)).toMatchObject({ ok: true, legacy: true, mismatches: [] });

    const ancientBody = path.join(repo.root, 'ancient-body.md');
    fs.writeFileSync(ancientBody, renderReceiptBlock({ schema_version: 1, pr: 7, head: headSha, base: 'main', reviews: [LISTED_REVIEW] }));
    const ancientVerify = runBin(repo, 'gstack-ship-receipt', ['verify', '--body', ancientBody, '--json']);
    expect(ancientVerify.status).toBe(EXIT.ok);
    expect(JSON.parse(ancientVerify.out)).toMatchObject({ ok: true, legacy: true });
    expect(extractReceipt(fs.readFileSync(ancientBody, 'utf8')).errors).toEqual([]);
  });

  test('gstack-telemetry-log keeps skill-usage.jsonl clean, rejects multiline/malformed manifest args, and preserves quoted/Unicode models', () => {
    const stateDir = mkTmp('run-manifest-tel-compat-');

    // Legacy call: no manifest flags -> no sidecar created, none of the manifest keys in skill-usage.jsonl
    const base = runTelemetry(stateDir, ['--skill', 'qa', '--duration', '12', '--outcome', 'success', '--session-id', 'legacy-1']);
    expect(base.status).toBe(0);
    expect(fs.existsSync(path.join(stateDir, 'analytics', 'run-manifests.jsonl'))).toBe(false);

    // Multiline & malformed manifest values + dangling flag -> exit 0, no split JSONL lines, no bogus sidecar
    const bad = runTelemetry(stateDir, [
      '--skill', 'qa', '--outcome', 'success', '--session-id', 'bad-1',
      '--prompt-sha', 'not-a-sha',
      '--base-sha', 'short',
      '--cost-usd', '1\n{"forged":true}',
      '--issue-id', 'PROJ-1\nPROJ-2',
      '--pr', '0',
      '--head', 'zzzz',
      '--resolved-model',
    ]);
    expect(bad.status).toBe(0);
    expect(fs.existsSync(path.join(stateDir, 'analytics', 'run-manifests.jsonl'))).toBe(false);

    // Quoted + multi-byte UTF-8 model string (180 multi-byte chars) serializes intact without corruption
    const unicodeModel = 'org/"model"-' + '\u03b1'.repeat(180);
    const uni = runTelemetry(stateDir, [
      '--skill', 'qa', '--outcome', 'success', '--session-id', 'uni-1',
      '--resolved-model', unicodeModel,
      '--cost-usd', '2.5e-4',
    ]);
    expect(uni.status).toBe(0);

    const usageLines = fs.readFileSync(path.join(stateDir, 'analytics', 'skill-usage.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    expect(usageLines).toHaveLength(3);
    for (const row of usageLines) {
      for (const k of MANIFEST_KEYS) expect(k in row).toBe(false);
    }

    const sidecarLines = fs.readFileSync(path.join(stateDir, 'analytics', 'run-manifests.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    expect(sidecarLines).toHaveLength(1);
    expect(sidecarLines[0].resolved_model).toBe(unicodeModel);
    expect(sidecarLines[0].cost_usd).toBe(0.00025);
    expect(sidecarLines[0].session_id).toBe('uni-1');

    // appendTelemetryRunManifest refuses symlinks, tightens 0644 -> 0600 before writing, and never throws
    const secDir = mkTmp('run-manifest-sec-');
    const targetFile = path.join(secDir, 'target.txt');
    const linkPath = path.join(secDir, 'run-manifests.jsonl');
    fs.writeFileSync(targetFile, 'untouched\n', { mode: 0o644 });
    fs.symlinkSync(targetFile, linkPath);
    expect(appendTelemetryRunManifest(linkPath, { ts: '2026-12-11T00:00:00Z', skill: 'ship', resolved_model: 'm1' })).toBe(false);
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('untouched\n');

    const looseFile = path.join(secDir, 'loose.jsonl');
    fs.writeFileSync(looseFile, '', { mode: 0o644 });
    expect(appendTelemetryRunManifest(looseFile, { ts: '2026-12-11T00:00:00Z', skill: 'ship', resolved_model: 'm1' })).toBe(true);
    expect(fs.statSync(looseFile).mode % 0o1000).toBe(0o600);

    // Directory path as file -> returns false without throwing
    expect(appendTelemetryRunManifest(secDir, { ts: '2026-12-11T00:00:00Z', skill: 'ship', resolved_model: 'm1' })).toBe(false);
  });

  test('gstack-ship-receipt write refuses invalid manifest arguments and missing operands without modifying body', () => {
    const repo = mkRepo();
    makePr(repo, 'feat-bad-flags', { expects: '1.2.4.0' });
    const body = path.join(repo.root, 'body.md');
    fs.writeFileSync(body, 'original body\n');

    const badCases: string[][] = [
      ['--prompt-sha', 'short'],
      ['--base-sha', 'not-a-sha'],
      ['--cost-usd', '-1'],
      ['--cost-usd', 'NaN'],
      ['--cost-usd', '1\n2'],
      ['--resolved-model', '   '],
      ['--issue-id', '../bad'],
      ['--issue-id', 'PROJ-1\nPROJ-2'],
      ['--overlay', 'some.md'],
      ['--cost-usd'],
      ['--prompt-sha', '--json'],
    ];
    for (const extra of badCases) {
      const r = runBin(repo, 'gstack-ship-receipt', [
        'write', '--pr', '12', '--base', 'main', '--version', '1.2.4.0', '--session-kind', 'unattended', '--body', body, ...extra,
      ]);
      expect(r.status).not.toBe(EXIT.ok);
    }
    expect(fs.readFileSync(body, 'utf8')).toBe('original body\n');
  });
});
