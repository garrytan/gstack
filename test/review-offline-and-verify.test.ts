/**
 * Regression guards for /review offline Codex short-circuit, single-shell preflight,
 * inline gstack-review-log finish example, and pre-clean 4-class verification guard.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { checkContract, lookupContract, parseTranscript, type Contract } from '../lib/skill-contract';
import { codexPreflight } from '../scripts/resolvers/constants';
import { generateModelOverlay, readOverlay } from '../scripts/resolvers/model-overlay';
import { parsePreflightHost } from '../lib/review-precision';
import { GEMINI_REVIEW_LOCAL_REFS } from '../scripts/gen-skill-docs';
import { generateReviewInlineOutsidePreflight, outsideVoicePreflight } from '../scripts/resolvers/outside-voice';
import { HOT_PATH_GEMINI_OVERLAY_MAX_BYTES, HOT_PATH_PREAMBLE_MAX_BYTES, shouldAppendHotPathOverlay } from '../scripts/resolvers/preamble/generate-hot-path-stub';
import { PRELUDE_BYTE_BUDGET } from '../scripts/resolvers/runtime-root';
import { HOST_PATHS, type TemplateContext } from '../scripts/resolvers/types';
import { result, say, slash, tool } from './helpers/skill-contract-fixture';

const ROOT = path.resolve(import.meta.dir, '..');
const IS_WIN32 = process.platform === 'win32';
const PROBE_BIN = path.join(ROOT, 'bin', 'gstack-codex-probe');
const PRECISION_BIN = path.join(ROOT, 'bin', 'gstack-review-precision');
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-review-offline-'));
afterAll(() => fs.rmSync(TEMP, { recursive: true, force: true }));

function makeCleanState(config = 'codex_reviews: enabled\ntelemetry: community\n'): string {
  const dir = fs.mkdtempSync(path.join(TEMP, 'state-'));
  fs.writeFileSync(path.join(dir, 'config.yaml'), config, 'utf8');
  return dir;
}

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GSTACK_NO_VOICE: '',
    CODEX_MODE: '',
    CLAUDECODE: '',
    CODEX_THREAD_ID: '',
    CODEX_SANDBOX: '',
    GSTACK_ACTIVE_HOST: '',
    GSTACK_OFFLINE: '',
    _TEL: 'community',
    GSTACK_HOME: '',
    GSTACK_STATE_DIR: '',
    CLAUDE_PLUGIN_DATA: '',
    ...extra,
  };
}

describe('GSTACK_OFFLINE=1 short-circuits Codex preflight to CODEX_MODE: offline', () => {
  test.skipIf(IS_WIN32)('bin/gstack-codex-probe preflight emits CODEX_MODE: offline without calling codex or logging codex_auth_failed', () => {
    const state = makeCleanState();
    const fakeBin = fs.mkdtempSync(path.join(TEMP, 'fakebin-'));
    const codexMarker = path.join(state, 'codex-called');
    fs.writeFileSync(
      path.join(fakeBin, 'codex'),
      `#!/usr/bin/env bash\ntouch "${codexMarker}"\nexit 1\n`,
      { mode: 0o755 },
    );

    const run = (extra: Record<string, string>) =>
      spawnSync(PROBE_BIN, ['preflight', '--native-review'], {
        cwd: ROOT,
        env: cleanEnv({
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
          HOME: state,
          CODEX_HOME: path.join(state, '.codex-empty'),
          OPENAI_API_KEY: '',
          CODEX_API_KEY: '',
          GSTACK_STATE_ROOT: state,
          ...extra,
        }),
        encoding: 'utf8',
        timeout: 15_000,
      });

    for (const offlineVal of ['1', 'true', 'TRUE', 'yes', ' 1 ', '\n1\n', 'false\ntrue']) {
      const offline = run({ GSTACK_OFFLINE: offlineVal });
      expect(offline.status, offlineVal).toBe(0);
      expect(offline.stdout.trim(), offlineVal).toBe('CODEX_MODE: offline');
    }
    expect(fs.existsSync(codexMarker)).toBe(false);
    const analyticsPath = path.join(state, 'analytics', 'skill-usage.jsonl');
    const offlineTelemetry = fs.existsSync(analyticsPath) ? fs.readFileSync(analyticsPath, 'utf8') : '';
    expect(offlineTelemetry).not.toContain('codex_auth_failed');
    expect(offlineTelemetry).not.toContain('codex_cli_missing');

    // Opt-out and own-harness checks still take precedence over GSTACK_OFFLINE
    expect(run({ GSTACK_OFFLINE: '1', GSTACK_NO_VOICE: '1' }).stdout.trim()).toBe('CODEX_MODE: disabled');
    expect(run({ GSTACK_OFFLINE: '1', CODEX_THREAD_ID: 'tid-1' }).stdout.trim()).toBe('CODEX_MODE: under_codex');

    // Positive control: explicit falsy values stay online, probe auth, and record codex_auth_failed telemetry
    for (const onlineVal of ['0', 'false', 'off', 'no', '  ', '\nfalse\n', '\n\t0\r\n', '\n  \n']) {
      const online = run({ GSTACK_OFFLINE: onlineVal });
      expect(online.status, onlineVal).toBe(0);
      expect(online.stdout.trim(), onlineVal).toBe('CODEX_MODE: not_authed');
    }
    expect(fs.existsSync(analyticsPath)).toBe(true);
    expect(fs.readFileSync(analyticsPath, 'utf8')).toContain('codex_auth_failed');
  });

  test('bin/gstack-review-precision preflight emits CODEX_MODE: offline on Claude and Codex hosts', () => {
    const state = makeCleanState();
    const run = (host: 'claude' | 'codex', extra: Record<string, string>) =>
      spawnSync(process.execPath, [...bunIsolationArgs(), PRECISION_BIN, 'preflight', '--host', host], {
        cwd: ROOT,
        env: cleanEnv({
          HOME: state,
          GSTACK_STATE_ROOT: state,
          ...extra,
        }),
        encoding: 'utf8',
        timeout: 15_000,
      });

    const claudeOffline = run('claude', { GSTACK_OFFLINE: '1' });
    expect(claudeOffline.status).toBe(0);
    expect(claudeOffline.stdout.trim()).toBe('CODEX_MODE: offline');

    const codexOffline = run('codex', { GSTACK_OFFLINE: '1' });
    expect(codexOffline.status).toBe(0);
    expect(codexOffline.stdout.trim()).toBe('CODEX_MODE: offline');

    // Opt-out and own-harness checks still take precedence
    expect(run('claude', { GSTACK_OFFLINE: '1', GSTACK_NO_VOICE: '1' }).stdout.trim()).toBe('CODEX_MODE: disabled');
    expect(run('claude', { GSTACK_OFFLINE: '1', CODEX_THREAD_ID: 'tid-1' }).stdout.trim()).toBe('CODEX_MODE: under_codex');
    expect(run('codex', { GSTACK_OFFLINE: '1', CLAUDECODE: '1' }).stdout.trim()).toBe('CODEX_MODE: under_current_harness');

    // Online value does not emit offline
    expect(run('claude', { GSTACK_OFFLINE: '0' }).stdout.trim()).not.toBe('CODEX_MODE: offline');
  });

  test.skipIf(IS_WIN32)('rendered codexPreflight and outsideVoicePreflight bash blocks emit CODEX_MODE: offline without calling check-auth or log-event', () => {
    const fakeHome = fs.mkdtempSync(path.join(TEMP, 'preflight-home-'));
    const binDir = path.join(fakeHome, '.claude', 'skills', 'gstack', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const probeLog = path.join(fakeHome, 'probe-calls.log');
    fs.writeFileSync(
      path.join(binDir, 'gstack-config'),
      '#!/usr/bin/env bash\necho enabled\n',
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(binDir, 'gstack-codex-probe'),
      `#!/usr/bin/env bash\necho "$*" >> "${probeLog}"\nexit 1\n`,
      { mode: 0o755 },
    );

    const rendered = codexPreflight({ disabledBehavior: 'codex-only', nativePassName: 'edge-case audit' });
    const start = rendered.indexOf('```bash') + '```bash'.length;
    const end = rendered.indexOf('```', start);
    const bashBlock = rendered.slice(start, end);

    const syntaxCheck = spawnSync('bash', ['-n', '-c', bashBlock], { encoding: 'utf8', timeout: 5_000 });
    expect(syntaxCheck.status).toBe(0);

    for (const offlineVal of ['1', 'true', 'yes', ' 1 ', '\n1\n', 'false\ntrue']) {
      const res = spawnSync('bash', ['-c', `set +e\n${bashBlock}`], {
        cwd: ROOT,
        env: cleanEnv({
          PATH: '/usr/bin:/bin',
          HOME: fakeHome,
          GSTACK_OFFLINE: offlineVal,
        }),
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(res.stdout, JSON.stringify(offlineVal)).toContain('CODEX_MODE: offline');
    }
    // Explicit env opt-outs take precedence over GSTACK_OFFLINE in rendered codexPreflight
    for (const optOut of [{ GSTACK_NO_VOICE: '1' }, { GSTACK_NO_VOICE: ' true ' }, { CODEX_MODE: 'disabled' }] as Array<Record<string, string>>) {
      const res = spawnSync('bash', ['-c', `set +e\n${bashBlock}`], {
        cwd: ROOT,
        env: cleanEnv({ PATH: '/usr/bin:/bin', HOME: fakeHome, GSTACK_OFFLINE: '1', ...optOut }),
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(res.stdout, JSON.stringify(optOut)).toContain('CODEX_MODE: disabled');
    }
    expect(fs.existsSync(probeLog)).toBe(false);
    // Multiline falsy values stay online (matching isOfflineEnv and bin/gstack-codex-probe)
    for (const onlineVal of ['0', 'false', '\nfalse\n', '\n\t0\r\n', '\n  \n']) {
      const res = spawnSync('bash', ['-c', `set +e\n${bashBlock}`], {
        cwd: ROOT,
        env: cleanEnv({
          PATH: '/usr/bin:/bin',
          HOME: fakeHome,
          GSTACK_OFFLINE: onlineVal,
        }),
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(res.stdout, JSON.stringify(onlineVal)).not.toContain('CODEX_MODE: offline');
    }

    // Codex-host outsideVoicePreflight (including plan-review and opt-in callers) honors normalized GSTACK_OFFLINE
    const codexSkillDir = path.join(fakeHome, '.codex', 'skills', 'gstack');
    fs.mkdirSync(path.join(codexSkillDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(codexSkillDir, 'bin', 'gstack-config'), '#!/usr/bin/env bash\necho enabled\n', { mode: 0o755 });
    for (const opts of [
      { disabledBehavior: 'codex-only' as const, nativePassName: 'edge-case audit' },
      { disabledBehavior: 'skip-all' as const, role: 'plan-review' as const },
      { disabledBehavior: 'opt-in' as const },
    ]) {
      const codexCtx: TemplateContext = {
        host: 'codex',
        skillName: opts.role ? 'autoplan' : 'review',
        tmplPath: opts.role ? 'autoplan/SKILL.md.tmpl' : 'review/SKILL.md.tmpl',
        paths: HOST_PATHS.codex,
      };
      const codexOv = outsideVoicePreflight(codexCtx, opts);
      const ovFence = codexOv.match(/```bash\n([\s\S]*?)\n```/)?.[1];
      expect(ovFence).toBeDefined();
      expect(spawnSync('bash', ['-n', '-c', ovFence!], { encoding: 'utf8', timeout: 5_000 }).status).toBe(0);
      for (const offlineVal of ['1', 'true', 'yes', ' 1 ', '\n1\n', 'false\ntrue']) {
        const out = spawnSync('bash', ['-c', ovFence!], {
          cwd: ROOT,
          env: cleanEnv({
            PATH: '/usr/bin:/bin',
            HOME: fakeHome,
            CODEX_HOME: path.join(fakeHome, '.codex'),
            GSTACK_ACTIVE_HOST: 'codex',
            CODEX_THREAD_ID: 'tid-1',
            GSTACK_OFFLINE: offlineVal,
          }),
          encoding: 'utf8',
          timeout: 10_000,
        });
        expect(out.stdout, `${opts.disabledBehavior}/${JSON.stringify(offlineVal)}`).toContain('CODEX_MODE: offline');
      }
      // Explicit env opt-outs take precedence over GSTACK_OFFLINE (even when stored codex_reviews is enabled)
      for (const optOut of [{ GSTACK_NO_VOICE: '1' }, { GSTACK_NO_VOICE: '\nTRUE\n' }, { CODEX_MODE: 'disabled' }] as Array<Record<string, string>>) {
        const out = spawnSync('bash', ['-c', ovFence!], {
          cwd: ROOT,
          env: cleanEnv({
            PATH: '/usr/bin:/bin',
            HOME: fakeHome,
            CODEX_HOME: path.join(fakeHome, '.codex'),
            GSTACK_ACTIVE_HOST: 'codex',
            CODEX_THREAD_ID: 'tid-1',
            GSTACK_OFFLINE: '1',
            ...optOut,
          }),
          encoding: 'utf8',
          timeout: 10_000,
        });
        expect(out.stdout, `${opts.disabledBehavior}/${JSON.stringify(optOut)}`).toContain('CODEX_MODE: disabled');
      }
      for (const onlineVal of ['0', 'false', '\nfalse\n', '\n  \n']) {
        const out = spawnSync('bash', ['-c', ovFence!], {
          cwd: ROOT,
          env: cleanEnv({
            PATH: '/usr/bin:/bin',
            HOME: fakeHome,
            CODEX_HOME: path.join(fakeHome, '.codex'),
            GSTACK_ACTIVE_HOST: 'codex',
            CODEX_THREAD_ID: 'tid-1',
            GSTACK_OFFLINE: onlineVal,
          }),
          encoding: 'utf8',
          timeout: 10_000,
        });
        expect(out.stdout, `${opts.disabledBehavior}/${JSON.stringify(onlineVal)}`).not.toContain('CODEX_MODE: offline');
      }
    }
  });

  test('skill-contract outside-voice check accepts CODEX_MODE: offline from real rendered preflight and rejects spoofed echo', () => {
    const skillFile = path.join(ROOT, 'review', 'SKILL.md');
    const found = lookupContract('review', path.dirname(skillFile), skillFile);
    if (!('contract' in found)) throw new Error(found.error);
    const contract: Contract = found.contract;

    const base = [
      slash('review'),
      say('EDGE-CASE AUDIT (inline): NO FINDINGS'),
    ];
    const report = say('Pre-Landing Review: 0 issues (0 critical, 0 informational)\nGate edits: none detected (0 listed)\nSTATUS: DONE');
    const check = (events: string[]) =>
      Object.fromEntries(checkContract(parseTranscript(events.join('\n')), 'review', contract).items.map(i => [i.id, i.status]));

    const probeRun = [
      tool('p1', 'Bash', { command: '~/.claude/skills/gstack/bin/gstack-codex-probe preflight --native-review' }),
      result('p1', 'CODEX_MODE: offline\n'),
    ];
    expect(check([...base, ...probeRun, report])['outside-voice']).toBe('met');

    // Use the actual rendered edge-case-audit.md preflight fence (syntactically valid bash)
    const auditDoc = fs.readFileSync(path.join(ROOT, 'review', 'sections', 'edge-case-audit.md'), 'utf8');
    const renderedFence = [...auditDoc.matchAll(/```bash\n([\s\S]*?)\n```/g)]
      .map(m => m[1]!)
      .find(block => block.includes('_CODEX_PROBE=') && block.includes('_CODEX_MODE="offline"'));
    expect(renderedFence).toBeDefined();
    if (!IS_WIN32) {
      expect(spawnSync('bash', ['-n', '-c', renderedFence!], { encoding: 'utf8', timeout: 5_000 }).status).toBe(0);
    }
    const sectionBlock = [
      tool('p2', 'Bash', { command: renderedFence! }),
      result('p2', 'CODEX_MODE: offline\n'),
    ];
    expect(check([...base, ...sectionBlock, report])['outside-voice']).toBe('met');

    // Negative control: bare echo without probe never satisfies outside-voice
    const spoofed = [
      tool('p3', 'Bash', { command: 'echo "CODEX_MODE: offline"' }),
      result('p3', 'CODEX_MODE: offline\n'),
    ];
    expect(check([...base, ...spoofed, report])['outside-voice']).toBe('missing');
  });
});

describe('generated /review docs, checklist, and Gemini overlay carry pre-clean 4-class verification and single-shell preflight', () => {
  const codexOut = fs.mkdtempSync(path.join(TEMP, 'codex-render-'));
  const gen = spawnSync(
    process.execPath,
    [...bunIsolationArgs(), path.join(ROOT, 'scripts', 'gen-skill-docs.ts'), '--host', 'codex', '--out-dir', codexOut],
    { cwd: ROOT, encoding: 'utf8', timeout: 60_000 },
  );
  if (gen.status !== 0) {
    throw new Error(`gen-skill-docs --host codex failed: ${gen.stderr || gen.stdout}`);
  }

  const claudeSkill = fs.readFileSync(path.join(ROOT, 'review', 'SKILL.md'), 'utf8');
  const codexSkill = fs.readFileSync(path.join(codexOut, '.agents', 'skills', 'gstack-review', 'SKILL.md'), 'utf8');
  const claudeAudit = fs.readFileSync(path.join(ROOT, 'review', 'sections', 'edge-case-audit.md'), 'utf8');
  const codexAudit = fs.readFileSync(path.join(codexOut, '.agents', 'skills', 'gstack-review', 'sections', 'edge-case-audit.md'), 'utf8');
  const checklist = fs.readFileSync(path.join(ROOT, 'review', 'checklist.md'), 'utf8');

  test('Claude and Codex review/SKILL.md carry 4-class pre-clean guard, single-shell preflight, and inline gstack-review-log finish example', () => {
    for (const [label, doc] of [['claude', claudeSkill], ['codex', codexSkill]] as const) {
      expect(doc, label).toContain('Before `status: clean` (0 findings):');
      expect(doc, label).toContain('Ellipsis');
      expect(doc, label).toContain('Symbol');
      expect(doc, label).toContain('process.env');
      expect(doc, label).toContain('default kwargs');
      expect(doc, label).toContain('call order before throws/returns');
      expect(doc, label).toContain('widened guards');
      expect(doc, label).toContain('concrete bugs only');
      expect(doc, label).toContain('1 shell call before reading diff/code');
      expect(doc, label).toContain('skip `STOP` reads; then run Step 3 (diff), Step 4 (review, focus hints)');
      expect(doc, label).toContain('gstack-review-precision gate --repo . [--read-only] --format text');
      expect(doc, label).toContain(`gstack-review-log '{"skill":"review","status":"<clean|issues_found>","critical":<N>,"findings":[...],"completed":<B>,"converged":<B>}' --finish <tok>`);
      expect(doc, label).toContain('--findings');
      expect(doc, label).toContain('`clean` iff 0 defects+`completed:true`');
      expect(doc, label).not.toContain('"status":"clean","critical":0,"completed":true,"converged":true');
      // Unconditional contributor-mode detection precedes the default inline branch
      expect(doc.indexOf('gstack-contributor-mode detect'), label).toBeLessThan(doc.indexOf('**Default inline**'));
      // Read-only vs Interactive split and complete confidence rubric stay explicit
      expect(doc, label).toContain('Read-only: report/stop. Interactive: 4.7–4.8');
      expect(doc, label).toContain('5-6 med');
      expect(doc, label).toContain('path:line - bug');
    }
  });

  test('Claude and Codex review/sections/edge-case-audit.md carry normalized GSTACK_OFFLINE -> CODEX_MODE: offline before check-auth', () => {
    expect(claudeAudit).toContain('GSTACK_OFFLINE:-');
    expect(claudeAudit).toContain('_CODEX_MODE="offline"');
    expect(claudeAudit).toContain('`offline`');
    expect(claudeAudit.indexOf('GSTACK_OFFLINE:-')).toBeLessThan(claudeAudit.indexOf('command -v codex'));
    expect(claudeAudit.indexOf('GSTACK_OFFLINE:-')).toBeLessThan(claudeAudit.indexOf('check-auth'));
    expect(codexAudit).toContain('GSTACK_OFFLINE:-');
    expect(codexAudit).toContain("CODEX_MODE: offline");
  });

  test('review/checklist.md carries all four pre-clean regression classes with non-speculative precision guard', () => {
    expect(checklist).toContain('Sentinel & edge types');
    expect(checklist).toContain('Ellipsis');
    expect(checklist).toContain('Side-effect & monkeypatch contracts');
    expect(checklist).toContain('process.env');
    expect(checklist).toContain('Call-ordering invariants');
    expect(checklist).toContain('Unintended guard-clause broadening');
    expect(checklist).toContain('never pad with speculative nits');
    expect(checklist).toContain('`status: clean` is right once these checks pass');
  });

  test('model-overlays/gemini.md scopes 3-line conciseness to routine replies and forbids rubber-stamping /review', () => {
    const raw = readOverlay('gemini');
    const resolved = generateModelOverlay({
      skillName: 'review',
      tmplPath: 'review/SKILL.md.tmpl',
      host: 'gemini',
      paths: HOST_PATHS.gemini,
      model: 'gemini',
    });
    for (const [label, text] of [['raw', raw], ['resolved', resolved]] as const) {
      expect(text, label).toContain('routine replies');
      expect(text, label).toContain('/review');
      expect(text, label).toContain('findings: 0');
      expect(text, label).toContain('edge cases and caller contracts');
    }
  });
});

describe('Gemini CLI review local references, default hot-path overlay, preflight host, and inline edge-case binding', () => {
  const geminiOut = fs.mkdtempSync(path.join(TEMP, 'gemini-render-'));
  const geminiGen = spawnSync(
    process.execPath,
    [...bunIsolationArgs(), path.join(ROOT, 'scripts', 'gen-skill-docs.ts'), '--host', 'gemini', '--out-dir', geminiOut],
    { cwd: ROOT, encoding: 'utf8', timeout: 60_000 },
  );
  if (geminiGen.status !== 0) {
    throw new Error(`gen-skill-docs --host gemini failed: ${geminiGen.stderr || geminiGen.stdout}`);
  }

  const geminiInstallRootOut = fs.mkdtempSync(path.join(TEMP, 'gemini-install-root-'));
  const geminiInstallGen = spawnSync(
    process.execPath,
    [...bunIsolationArgs(), path.join(ROOT, 'scripts', 'gen-skill-docs.ts'), '--host', 'gemini', '--install-root', '/opt/gstack', '--out-dir', geminiInstallRootOut],
    { cwd: ROOT, encoding: 'utf8', timeout: 60_000 },
  );
  if (geminiInstallGen.status !== 0) {
    throw new Error(`gen-skill-docs --host gemini --install-root failed: ${geminiInstallGen.stderr || geminiInstallGen.stdout}`);
  }

  test('Gemini gstack-review emits skill-local references/checklist.md and sibling refs with zero out-of-skill escapes', () => {
    for (const [label, outRoot] of [['default', geminiOut], ['install-root', geminiInstallRootOut]] as const) {
      const reviewDir = path.join(outRoot, '.gemini-cli', 'skills', 'gstack-review');
      const skillMd = fs.readFileSync(path.join(reviewDir, 'SKILL.md'), 'utf8');
      const secondaryFlows = fs.readFileSync(path.join(reviewDir, 'references', 'secondary-flows.md'), 'utf8');
      const checklistRef = fs.readFileSync(path.join(reviewDir, 'references', 'checklist.md'), 'utf8');

      for (const file of ['blocker-gate.md', 'secondary-flows.md', 'specialist-dispatch.md', ...GEMINI_REVIEW_LOCAL_REFS]) {
        expect(fs.existsSync(path.join(reviewDir, 'references', file)), `${label}: missing references/${file}`).toBe(true);
      }

      expect(skillMd, label).toContain('Read `references/checklist.md`');
      expect(skillMd, label).toContain('`references/greptile-triage.md`');
      expect(skillMd, label).not.toContain('~/.gemini/skills/gstack/review/checklist.md');
      expect(skillMd, label).not.toContain('/opt/gstack/review/checklist.md');
      expect(skillMd, label).not.toContain('~/.gemini/skills/gstack/review/greptile-triage.md');
      expect(skillMd, label).not.toContain('/opt/gstack/review/greptile-triage.md');

      expect(checklistRef, label).toContain('Sentinel & edge types');
      expect(checklistRef, label).toContain('`references/gate-integrity.md`');
      expect(checklistRef, label).not.toContain('~/.claude/skills/gstack');

      for (const file of GEMINI_REVIEW_LOCAL_REFS) {
        expect(secondaryFlows, `${label}: ${file}`).toContain(`\`references/${file}\``);
        expect(secondaryFlows, `${label}: ${file}`).not.toContain(`\`review/${file}\``);
      }
      expect(secondaryFlows, label).toContain('`sections/full-workflow.md`');
      expect(secondaryFlows, label).not.toContain('`review/sections/');
    }

    // Other hosts keep their original checklist path intact
    const claudeSkill = fs.readFileSync(path.join(ROOT, 'review', 'SKILL.md'), 'utf8');
    expect(claudeSkill).toContain('Read `~/.claude/skills/gstack/review/checklist.md`');
  });

  test('default --host gemini without --model emits model-overlays/gemini.md on the hot path within budget', () => {
    const reviewPreamble = fs.readFileSync(path.join(geminiOut, '.gemini-cli', 'skills', 'gstack-review', 'sections', 'preamble.md'), 'utf8');
    const browseSkill = fs.readFileSync(path.join(geminiOut, '.gemini-cli', 'skills', 'gstack-browse', 'SKILL.md'), 'utf8');

    for (const [label, doc] of [['gstack-review/sections/preamble.md', reviewPreamble], ['gstack-browse/SKILL.md', browseSkill]] as const) {
      expect(doc, label).toContain('## Model-Specific Behavioral Patch (gemini)');
      expect(doc, label).toContain('never overrides `/review` verification depth');
      expect(doc, label).toContain('`findings: 0` without checking edge cases and caller contracts');
    }
    expect(Buffer.byteLength(reviewPreamble, 'utf8')).toBeLessThanOrEqual(
      HOT_PATH_PREAMBLE_MAX_BYTES + PRELUDE_BYTE_BUDGET + HOT_PATH_GEMINI_OVERLAY_MAX_BYTES,
    );

    expect(shouldAppendHotPathOverlay({ skillName: 'review', tmplPath: 'review/SKILL.md.tmpl', host: 'gemini', paths: HOST_PATHS.gemini, model: 'gemini', explicitModel: false })).toBe(true);
    expect(shouldAppendHotPathOverlay({ skillName: 'review', tmplPath: 'review/SKILL.md.tmpl', host: 'codex', paths: HOST_PATHS.codex, model: 'gpt', explicitModel: false })).toBe(false);
    expect(shouldAppendHotPathOverlay({ skillName: 'review', tmplPath: 'review/SKILL.md.tmpl', host: 'claude', paths: HOST_PATHS.claude, model: 'claude', explicitModel: false })).toBe(false);
  });

  test('outside-voice.ts emits --host gemini on Gemini and gstack-review-precision preflight --host gemini exits 0', () => {
    expect(parsePreflightHost('gemini')).toBe('gemini');
    expect(parsePreflightHost('claude')).toBe('claude');
    expect(parsePreflightHost('codex')).toBe('codex');
    expect(parsePreflightHost('bogus')).toBeNull();

    const geminiPreflight = generateReviewInlineOutsidePreflight({
      skillName: 'review',
      tmplPath: 'review/SKILL.md.tmpl',
      host: 'gemini',
      paths: HOST_PATHS.gemini,
    });
    expect(geminiPreflight).toContain('gstack-review-precision preflight --host gemini');
    expect(geminiPreflight).not.toContain('--host claude');

    const geminiSkill = fs.readFileSync(path.join(geminiOut, '.gemini-cli', 'skills', 'gstack-review', 'SKILL.md'), 'utf8');
    expect(geminiSkill).toContain('gstack-review-precision preflight --host gemini');
    expect(geminiSkill).not.toContain('gstack-review-precision preflight --host claude');

    const state = makeCleanState();
    const run = (args: string[], extra: Record<string, string>) =>
      spawnSync(process.execPath, [...bunIsolationArgs(), PRECISION_BIN, 'preflight', ...args], {
        cwd: ROOT,
        env: cleanEnv({ HOME: state, GSTACK_STATE_ROOT: state, ...extra }),
        encoding: 'utf8',
        timeout: 15_000,
      });

    const offlineRes = run(['--host', 'gemini'], { GSTACK_OFFLINE: '1', GSTACK_ACTIVE_HOST: 'gemini' });
    expect(offlineRes.status).toBe(0);
    expect(offlineRes.stdout.trim()).toBe('CODEX_MODE: offline');

    const eqRes = run(['--host=gemini'], { GSTACK_OFFLINE: '1' });
    expect(eqRes.status).toBe(0);
    expect(eqRes.stdout.trim()).toBe('CODEX_MODE: offline');

    const disabledRes = run(['--host', 'gemini'], { GSTACK_NO_VOICE: '1' });
    expect(disabledRes.status).toBe(0);
    expect(disabledRes.stdout.trim()).toBe('CODEX_MODE: disabled');

    const underCodexRes = run(['--host', 'gemini'], { GSTACK_ACTIVE_HOST: 'codex' });
    expect(underCodexRes.status).toBe(0);
    expect(underCodexRes.stdout.trim()).toBe('CODEX_MODE: under_codex');

    const missingCliRes = run(['--host', 'gemini'], { PATH: state, GSTACK_ACTIVE_HOST: 'gemini' });
    expect(missingCliRes.status).toBe(0);
    expect(missingCliRes.stdout.trim()).toBe('CODEX_MODE: not_installed');

    const invalidRes = run(['--host', 'invalid-host'], {});
    expect(invalidRes.status).toBe(2);
  });

  test.skipIf(IS_WIN32)('inline /review instructs separate --start/--finish + completed/converged for edge-case-audit and binds verified', () => {
    const claudeSkill = fs.readFileSync(path.join(ROOT, 'review', 'SKILL.md'), 'utf8');
    const geminiSkill = fs.readFileSync(path.join(geminiOut, '.gemini-cli', 'skills', 'gstack-review', 'SKILL.md'), 'utf8');
    for (const [label, doc] of [['claude', claudeSkill], ['gemini', geminiSkill]] as const) {
      expect(doc, label).toContain('`gstack-review-log --start review` & `--start edge-case-audit`');
      expect(doc, label).toContain('`edge-case-audit`: same+`"source":"in-host"`+own `--finish`');
    }

    const repo = fs.mkdtempSync(path.join(TEMP, 's4-repo-'));
    const state = fs.mkdtempSync(path.join(TEMP, 's4-state-'));
    const git = (args: string[]) => {
      const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 10_000 });
      if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
    };
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const x = 1;\n', 'utf8');
    git(['add', 'app.ts']);
    git(['commit', '-q', '-m', 'init']);
    git(['checkout', '-q', '-b', 'feat']);
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const x = 2;\n', 'utf8');
    git(['commit', '-qam', 'change']);

    const reviewLogBin = path.join(ROOT, 'bin', 'gstack-review-log');
    const logEnv = cleanEnv({ HOME: state, GSTACK_STATE_ROOT: state, GSTACK_SESSION_KIND: 'unattended' });
    const runLog = (args: string[]) =>
      spawnSync('bash', [reviewLogBin, ...args], { cwd: repo, env: logEnv, encoding: 'utf8', timeout: 15_000 });

    const rStart = runLog(['--start', 'review']);
    const eStart = runLog(['--start', 'edge-case-audit']);
    const eStart2 = runLog(['--start', 'edge-case-audit']);
    expect(rStart.status).toBe(0);
    expect(eStart.status).toBe(0);
    expect(eStart2.status).toBe(0);

    const rFinish = runLog(['{"skill":"review","status":"clean","critical":0,"findings":[],"completed":true,"converged":true}', '--finish', rStart.stdout.trim()]);
    const eFinishOk = runLog(['{"skill":"edge-case-audit","status":"clean","source":"in-host","critical":0,"findings":[],"completed":true,"converged":true}', '--finish', eStart.stdout.trim()]);
    const eFinishIncomplete = runLog(['{"skill":"edge-case-audit","status":"clean","source":"in-host"}', '--finish', eStart2.stdout.trim()]);
    const eFinishUncaptured = runLog(['{"skill":"edge-case-audit","status":"clean","source":"in-host","completed":true,"converged":true}']);
    expect(rFinish.status).toBe(0);
    expect(eFinishOk.status).toBe(0);
    expect(eFinishIncomplete.status).toBe(0);
    expect(eFinishUncaptured.status).toBe(0);

    const projectsDir = path.join(state, 'projects');
    const slugDir = fs.readdirSync(projectsDir)[0]!;
    const rows = fs.readFileSync(path.join(projectsDir, slugDir, 'feat-reviews.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    expect(rows).toHaveLength(4);
    expect(rows[0].skill).toBe('review');
    expect(rows[0].review_binding.state).toBe('verified');
    expect(rows[1].skill).toBe('edge-case-audit');
    expect(rows[1].review_binding.state).toBe('verified');
    expect(rows[2].review_binding.state).toBe('incomplete');
    expect(rows[3].review_binding.state).toBe('uncaptured');
  }, 30_000);
});
