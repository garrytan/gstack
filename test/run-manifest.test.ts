/**
 * Immutable run-manifest and deterministic prompt_sha tests:
 *   - computePromptSha framing, sorting, 1-byte tamper sensitivity
 *   - buildRunManifest / validateRunManifest / verifyRunManifest strictness
 *   - gstack-ship-receipt write / manifest-hash / verify (including legacy receipts)
 *   - gstack-telemetry-log optional manifest fields & end-to-end join
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import {
  buildRunManifest,
  computeManifestSha,
  computePromptSha,
  validateRunManifest,
  verifyRunManifest,
  type RunManifest,
} from '../lib/run-manifest';
import { carryReceipt, extractReceipt, renderReceiptBlock, validateReceipt } from '../lib/ship-receipt';
import { cleanup, makeFixtureRepo, makePr, runBin, type FixtureRepo } from './helpers/restamp-fixture';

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

    // Flip 1 byte in SKILL.md
    fs.writeFileSync(skill, '# Ship Skill v2\n');
    const skillChanged = computePromptSha({ skillPath: skill, overlayPaths: [ov], rootDir: dir });
    expect(skillChanged.prompt_sha).not.toBe(baseline.prompt_sha);

    // Restore SKILL.md and flip 1 byte in overlay
    fs.writeFileSync(skill, origSkill);
    fs.writeFileSync(ov, 'active overlay contenT\n');
    const ovChanged = computePromptSha({ skillPath: skill, overlayPaths: [ov], rootDir: dir });
    expect(ovChanged.prompt_sha).not.toBe(baseline.prompt_sha);
    expect(ovChanged.prompt_sha).not.toBe(skillChanged.prompt_sha);

    // Restoring exact bytes reproduces exact baseline prompt_sha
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

    // Embedded frame-like bytes in a single file cannot collide with two files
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

describe('buildRunManifest, validateRunManifest, verifyRunManifest', () => {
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

  test('strict validation rejects invalid prompt_sha, base_sha, cost_usd, resolved_model, issue_id, pr, and unknown fields', () => {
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
    expect(() => buildRunManifest({ pr: 0 })).toThrow(/pr/);
    expect(() => buildRunManifest({ pr: 1.5 })).toThrow(/pr/);

    // Zero cost and -0 normalize cleanly
    const zero = buildRunManifest({ cost_usd: -0, issue_id: '#123' });
    expect(Object.is(zero.cost_usd, 0)).toBe(true);
    expect(validateRunManifest(zero).ok).toBe(true);

    // Direct validateRunManifest rejects untrimmed resolved_model and unknown fields
    const untrimmed: Record<string, unknown> = { resolved_model: ' claude-opus-5-5 ' };
    untrimmed.manifest_sha = computeManifestSha(untrimmed);
    expect(validateRunManifest(untrimmed).ok).toBe(false);

    const extra: Record<string, unknown> = { ...zero, extra_field: 'tamper' };
    expect(validateRunManifest(extra).ok).toBe(false);
  });

  test('detects 1-field tamper in run_manifest and 1-byte disk tamper via verifyRunManifest', () => {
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
    });

    // Clean check against disk
    const okDisk = verifyRunManifest(manifest, { skillPath: skill, overlayPaths: [ov], rootDir: dir });
    expect(okDisk.ok).toBe(true);
    expect(okDisk.mismatches).toEqual([]);
    expect(okDisk.computed_prompt_sha).toBe(prompt_sha);

    // Flip 1 field in run_manifest -> manifest_sha tamper detected
    const tamperedCost: RunManifest = { ...manifest, cost_usd: 0.43 };
    expect(validateRunManifest(tamperedCost).ok).toBe(false);
    const vTamper = verifyRunManifest(tamperedCost);
    expect(vTamper.ok).toBe(false);
    expect(vTamper.mismatches.some(m => m.field === 'manifest_sha')).toBe(true);

    // Flip 1 field (issue_id) -> manifest_sha tamper detected
    const tamperedIssue: RunManifest = { ...manifest, issue_id: 'ENG-102' };
    expect(verifyRunManifest(tamperedIssue).mismatches.some(m => m.field === 'manifest_sha')).toBe(true);

    // Flip 1 byte in overlay on disk -> prompt_sha mismatch detected
    fs.writeFileSync(ov, 'overlay body v2\n');
    const vDisk = verifyRunManifest(manifest, { skillPath: skill, overlayPaths: [ov], rootDir: dir });
    expect(vDisk.ok).toBe(false);
    expect(vDisk.mismatches.some(m => m.field === 'prompt_sha')).toBe(true);

    // Receipt validator also rejects tampered run_manifest and accepts legacy receipts without one
    const legacy = { schema_version: 1 as const, head: VALID_HEAD, base: 'main' };
    expect(validateReceipt(legacy)).toEqual([]);
    const withManifest = { ...legacy, run_manifest: manifest };
    expect(validateReceipt(withManifest)).toEqual([]);
    expect(validateReceipt({ ...legacy, run_manifest: tamperedCost }).length).toBeGreaterThan(0);

    // Carrying a receipt to a new head preserves run_manifest and its manifest_sha intact
    const carried = carryReceipt(
      withManifest,
      '3'.repeat(40),
      { from: VALID_HEAD, reason: 'base merge', product_patch_id: 'none', changed_paths: [], merge_commits: 1, range_diff: 'empty', covers: [], reruns: [] },
      { tree: '4'.repeat(40), productPatchId: 'none' },
    );
    expect((carried as any).run_manifest).toEqual(manifest);
    expect(validateReceipt(carried)).toEqual([]);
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

  test('gstack-ship-receipt manifest-hash computes deterministic prompt_sha with zero side effects', () => {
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
  });

  test('end-to-end join across gstack-telemetry-log and gstack-ship-receipt, tamper detection, and legacy verify', () => {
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
    const issueId = 'PROJ-777';
    const prNum = 42;
    const costUsd = 1.75;

    // 1. Log telemetry event with matching manifest fields
    const tel = runTelemetry(stateDir, [
      '--skill', 'ship',
      '--duration', '95',
      '--outcome', 'success',
      '--session-id', sessionId,
      '--prompt-sha', promptSha,
      '--resolved-model', resolvedModel,
      '--base-sha', baseSha,
      '--cost-usd', String(costUsd),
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
      '--cost-usd', String(costUsd),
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

    // 4. Assert exact join between telemetry JSONL event and ship receipt run_manifest
    const jsonl = fs.readFileSync(path.join(stateDir, 'analytics', 'skill-usage.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    const event = jsonl.find((e: any) => e.session_id === sessionId);
    expect(event).toBeDefined();

    const rm: RunManifest = receipt.run_manifest;
    expect(event.session_id).toBe(rm.session_id);
    expect(event.base_sha).toBe(rm.base_sha);
    expect(event.head).toBe(rm.head);
    expect(event.head).toBe(receipt.head);
    expect(event.pr).toBe(rm.pr);
    expect(event.pr).toBe(receipt.pr);
    expect(event.issue_id).toBe(rm.issue_id);
    expect(event.prompt_sha).toBe(rm.prompt_sha);
    expect(event.resolved_model).toBe(rm.resolved_model);
    expect(event.cost_usd).toBe(rm.cost_usd);

    // 5. Tamper 1 field in the written PR body -> verify and read both fail
    const tamperedBody = path.join(repo.root, 'pr-body-tampered.md');
    fs.writeFileSync(tamperedBody, fs.readFileSync(bodyFile, 'utf8').replace('"cost_usd": 1.75', '"cost_usd": 9.99'));
    const vTampered = runBin(repo, 'gstack-ship-receipt', ['verify', '--body', tamperedBody, '--json']);
    expect(vTampered.status).toBe(EXIT.fail);
    expect(JSON.parse(vTampered.out).mismatches.some((m: any) => m.field === 'manifest_sha')).toBe(true);
    expect(runBin(repo, 'gstack-ship-receipt', ['read', '--body', tamperedBody]).status).toBe(EXIT.fail);

    // 6. Tamper 1 byte in an overlay on disk -> verify with --skill-file catches prompt_sha drift
    fs.writeFileSync(overlay1, 'Overlay strict mode!\n');
    const vDrift = runBin(repo, 'gstack-ship-receipt', [
      'verify', '--body', bodyFile, '--skill-file', skillFile, '--overlay', overlay1, '--overlay', overlay2, '--json',
    ]);
    expect(vDrift.status).toBe(EXIT.fail);
    expect(JSON.parse(vDrift.out).mismatches.some((m: any) => m.field === 'prompt_sha')).toBe(true);

    // 7. Legacy receipt without run_manifest continues to pass verify and read cleanly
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

    // Hand-built historical receipt block without run_manifest also passes verify
    const ancientBody = path.join(repo.root, 'ancient-body.md');
    fs.writeFileSync(ancientBody, renderReceiptBlock({ schema_version: 1, pr: 7, head: headSha, base: 'main' }));
    const ancientVerify = runBin(repo, 'gstack-ship-receipt', ['verify', '--body', ancientBody, '--json']);
    expect(ancientVerify.status).toBe(EXIT.ok);
    expect(JSON.parse(ancientVerify.out)).toMatchObject({ ok: true, legacy: true });
    expect(extractReceipt(fs.readFileSync(ancientBody, 'utf8')).errors).toEqual([]);
  });

  test('gstack-telemetry-log omits manifest keys when absent and never exits non-zero on missing/bad manifest flags', () => {
    const stateDir = mkTmp('run-manifest-tel-compat-');

    // Legacy call: no manifest flags -> none of the manifest keys appear
    const base = runTelemetry(stateDir, ['--skill', 'qa', '--duration', '12', '--outcome', 'success', '--session-id', 'legacy-1']);
    expect(base.status).toBe(0);

    // Malformed values + dangling flag at end of argv -> exit 0, valid JSON, bad values omitted
    const bad = runTelemetry(stateDir, [
      '--skill', 'qa', '--outcome', 'success', '--session-id', 'bad-1',
      '--prompt-sha', 'not-a-sha',
      '--base-sha', 'short',
      '--cost-usd', '-5',
      '--issue-id', '../etc/passwd',
      '--pr', '0',
      '--head', 'zzzz',
      '--resolved-model',
    ]);
    expect(bad.status).toBe(0);

    const lines = fs.readFileSync(path.join(stateDir, 'analytics', 'skill-usage.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    expect(lines).toHaveLength(2);
    for (const row of lines) {
      for (const k of ['prompt_sha', 'resolved_model', 'base_sha', 'cost_usd', 'issue_id', 'pr', 'head']) {
        expect(k in row).toBe(false);
      }
    }
  });

  test('gstack-ship-receipt write refuses invalid manifest arguments and writes nothing', () => {
    const repo = mkRepo();
    makePr(repo, 'feat-bad-flags', { expects: '1.2.4.0' });
    const body = path.join(repo.root, 'body.md');
    fs.writeFileSync(body, 'original body\n');

    const badCases: string[][] = [
      ['--prompt-sha', 'short'],
      ['--base-sha', 'not-a-sha'],
      ['--cost-usd', '-1'],
      ['--cost-usd', 'NaN'],
      ['--resolved-model', '   '],
      ['--issue-id', '../bad'],
      ['--overlay', 'some.md'],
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
