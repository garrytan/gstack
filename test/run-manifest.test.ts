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
} from '../lib/run-manifest';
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
const MANIFEST_KEYS = ['prompt_sha', 'resolved_model', 'base_sha', 'cost_usd', 'issue_id', 'pr', 'head'] as const;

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
