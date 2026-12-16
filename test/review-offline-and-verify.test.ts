/**
 * Regression guards for /review offline Codex short-circuit, single-shell preflight,
 * inline gstack-review-log finish example, and pre-clean 4-class verification guard.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { checkContract, lookupContract, parseTranscript, type Contract } from '../lib/skill-contract';
import { codexPreflight } from '../scripts/resolvers/constants';
import { generateModelOverlay, readOverlay } from '../scripts/resolvers/model-overlay';
import { extractRemoteHost, parsePreflightHost, resolveBaseBranchMergeBase } from '../lib/review-precision';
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
      expect(doc, label).toContain('skip `STOP` reads;use Step 1 `ACTIVE_CHECKLIST`,Step 3(diff),Step 4(review,focus hints)');
      expect(doc, label).toContain('gstack-review-precision gate --repo . [--read-only] --format text');
      expect(doc, label).toContain(`gstack-review-log '{"skill":"review","status":"<clean|issues_found>","critical":<N>,"findings":[...],"completed":<B>,"converged":<B>}' --finish <tok>`);
      expect(doc, label).toContain('--findings');
      expect(doc, label).toContain('`clean` iff 0 defects+`completed:true`');
      expect(doc, label).not.toContain('"status":"clean","critical":0,"completed":true,"converged":true');
      // Unconditional contributor-mode detection precedes the default inline branch
      expect(doc.indexOf('gstack-contributor-mode detect'), label).toBeLessThan(doc.indexOf('**Default inline**'));
      // Read-only vs Interactive split and complete confidence rubric stay explicit
      expect(doc, label).toContain('Read-only: report/stop. Interactive: Step 4.7/Step 4.8');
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
    const reviewPreamble = fs.readFileSync(path.join(geminiOut, '.gemini-cli', 'skills', 'gstack', 'references', 'preamble.md'), 'utf8');
    const browseSkill = fs.readFileSync(path.join(geminiOut, '.gemini-cli', 'skills', 'gstack-browse', 'SKILL.md'), 'utf8');

    for (const [label, doc] of [['gstack/references/preamble.md', reviewPreamble], ['gstack-browse/SKILL.md', browseSkill]] as const) {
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

  test('Gemini review SKILL.md and core sections contain zero $(...) or <(...) shell substitutions across default and install-root renders', () => {
    for (const [label, outRoot] of [['default', geminiOut], ['install-root', geminiInstallRootOut]] as const) {
      const reviewDir = path.join(outRoot, '.gemini-cli', 'skills', 'gstack-review');
      const skillMd = fs.readFileSync(path.join(reviewDir, 'SKILL.md'), 'utf8');
      const edgeCase = fs.readFileSync(path.join(reviewDir, 'sections', 'edge-case-audit.md'), 'utf8');
      const sharedReuse = fs.readFileSync(path.join(reviewDir, 'sections', 'shared-code-reuse.md'), 'utf8');
      const preamble = fs.readFileSync(path.join(outRoot, '.gemini-cli', 'skills', 'gstack', 'references', 'preamble.md'), 'utf8');
      const shipSkillMd = fs.readFileSync(path.join(outRoot, '.gemini-cli', 'skills', 'gstack-ship', 'SKILL.md'), 'utf8');

      // Every Gemini tier-2+ skill shares the single canonical gstack/references/preamble.md
      expect(skillMd, `${label}: review missing canonical preamble pointer`).toContain('../gstack/references/preamble.md');
      expect(shipSkillMd, `${label}: ship missing canonical preamble pointer`).toContain('../gstack/references/preamble.md');

      for (const [name, text] of [
        ['SKILL.md', skillMd],
        ['sections/edge-case-audit.md', edgeCase],
        ['sections/shared-code-reuse.md', sharedReuse],
      ] as const) {
        expect(text, `${label} ${name}: unexpected $(...) command substitution`).not.toMatch(/\$\(/);
        expect(text, `${label} ${name}: unexpected <(...) process substitution`).not.toMatch(/<\(/);
      }

      // Check executable bash fences in preamble.md (prose line mentions $(...) as a banned pattern).
      const preambleFences = [...preamble.matchAll(/```bash\n([\s\S]*?)\n```/g)].map(m => m[1]!);
      expect(preambleFences.length, `${label}: preamble bash fences`).toBeGreaterThan(0);
      for (const fence of preambleFences) {
        expect(fence, `${label}: preamble bash fence uses $(...)`).not.toMatch(/\$\(/);
      }

      const expectedPrefix = label === 'install-root' ? '/opt/gstack/bin/gstack-review-precision' : '~/.gemini/skills/gstack/bin/gstack-review-precision';
      expect(skillMd, label).toContain(`${expectedPrefix} base-refresh <base>`);
      expect(skillMd, label).toContain('gstack-review-precision select --base <base> --markers');
      expect(skillMd, label).toContain('next shell call `gstack-gate-diff <DIFF_BASE>` using Step 1.2\'s printed `DIFF_BASE`');
      expect(skillMd, label).toContain('gstack-review-precision gate --repo . [--read-only] --format text --base <base>');
      expect(edgeCase, label).toContain('gstack-review-precision" select --base <base> --markers');
      expect(edgeCase, label).toContain('if [ -x "$GSTACK_BIN/gstack-codex-probe" ]; then "$GSTACK_BIN/gstack-codex-probe" preflight --native-review; else "$GSTACK_BIN/gstack-review-precision" preflight --host gemini; fi');
      expect(edgeCase, label).toContain('DIFF_LINES >= 200');
      expect(edgeCase, label).toContain('DIFF_LINES < 200');
      expect(edgeCase, label).not.toContain('DIFF_TOTAL');
      expect(edgeCase, label).toContain('git diff <DIFF_BASE> -- .');
      expect(edgeCase, label).toContain('git diff --stat <DIFF_BASE> --');
      expect(edgeCase, label).not.toContain('"$DIFF_BASE"');
      expect(edgeCase, label).toContain('git merge-base origin/<base> HEAD or git merge-base <base> HEAD first to get <DIFF_BASE>, then git diff <DIFF_BASE>');
      expect(edgeCase, label).toContain('git diff --name-status <DIFF_BASE>');
      expect(edgeCase, label).not.toContain('gstack-review-precision base-refresh');
      expect(edgeCase, label).not.toContain('_OUTSIDE_TMP=');
    }
  });

  test('inline mode gates Step 4.5/4.8 STOP, avoids triple finding repetition, forbids duplicate unavailable rows, and routes through Step 2 checklist across all hosts', () => {
    const claudeSkill = fs.readFileSync(path.join(ROOT, 'review', 'SKILL.md'), 'utf8');
    const claudeAudit = fs.readFileSync(path.join(ROOT, 'review', 'sections', 'edge-case-audit.md'), 'utf8');
    const geminiSkill = fs.readFileSync(path.join(geminiOut, '.gemini-cli', 'skills', 'gstack-review', 'SKILL.md'), 'utf8');
    const geminiAudit = fs.readFileSync(path.join(geminiOut, '.gemini-cli', 'skills', 'gstack-review', 'sections', 'edge-case-audit.md'), 'utf8');

    for (const [label, doc] of [['claude', claudeSkill], ['gemini', geminiSkill]] as const) {
      expect(doc, label).toContain('skip `STOP` reads;use Step 1 `ACTIVE_CHECKLIST`,Step 3(diff),Step 4(review,focus hints)');
      expect(doc, label).toContain('`EDGE-CASE AUDIT (inline):`(net-new)');
      expect(doc, label).toContain('inline:skip unless ready/unverified/fail');
      expect(doc, label).toContain('> **STOP.** Before 4.8 non-inline, Read');
      expect(doc, label).toContain('keep 4.7 smoke');
    }
    for (const [label, audit] of [['claude', claudeAudit], ['gemini', geminiAudit]] as const) {
      expect(audit, label).toContain('present ONLY net-new findings not already reported under `Pre-Landing Review:`');
      expect(audit, label).toContain('do NOT append a second unstarted `status: "unavailable"` row');
      expect(audit, label).toContain('In single-source inline mode (no outside pass completed), skip `EDGE-CASE AUDIT SYNTHESIS` completely');
      expect(audit, label).toContain('### Cross-model synthesis');
    }
  });
});

describe('substitution-free CLI helpers: base-refresh, --base, outside-voice --show without --out, and review-log defaults', () => {
  function initRepo(name: string): { root: string; repo: string; upstream: string } {
    const root = fs.mkdtempSync(path.join(TEMP, name));
    const git = (cwd: string, args: string[]) => {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000 });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
      return r.stdout.trim();
    };
    const upstream = path.join(root, 'upstream');
    git(root, ['init', '-q', '-b', 'main', upstream]);
    git(upstream, ['config', 'user.email', 'test@example.com']);
    git(upstream, ['config', 'user.name', 'Test User']);
    git(upstream, ['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(upstream, 'src.ts'), 'export const v = 1;\n', 'utf8');
    git(upstream, ['add', '.']);
    git(upstream, ['commit', '-qm', 'base']);

    const repo = path.join(root, 'repo');
    git(root, ['clone', '-q', upstream, repo]);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    git(repo, ['checkout', '-qb', 'feature']);
    fs.writeFileSync(path.join(repo, 'src.ts'), 'export const v = 2;\nexport const w = 3;\n', 'utf8');
    git(repo, ['commit', '-qam', 'change']);
    return { root, repo, upstream };
  }

  test('gstack-review-precision base-refresh handles fresh, stale, offline, no-origin, egress isolation, and bad-arg paths', () => {
    const { root, repo } = initRepo('base-refresh-');
    const state = makeCleanState();
    const runPrec = (args: string[], extraEnv: Record<string, string> = {}, cwd = repo) =>
      spawnSync(process.execPath, [...bunIsolationArgs(), PRECISION_BIN, ...args], {
        cwd,
        env: cleanEnv({ HOME: state, GSTACK_STATE_ROOT: state, GSTACK_OFFLINE: '0', ...extraEnv }),
        encoding: 'utf8',
        timeout: 20_000,
      });

    // Fresh fetch against real local origin writes receipt into isolated state root
    const fresh = runPrec(['base-refresh', 'main']);
    expect(fresh.status, fresh.stderr).toBe(0);
    expect(fresh.stdout).toContain('BASE_REFRESH: fresh');
    expect(fresh.stdout).toMatch(/DIFF_BASE: [0-9a-f]{40}/);
    expect(fresh.stdout).toMatch(/src\.ts \| 3 \+\+-/);
    const egressFile = path.join(state, 'security', 'egress.jsonl');
    expect(fs.existsSync(egressFile)).toBe(true);
    expect(fs.readFileSync(egressFile, 'utf8')).toContain('"sink":"review-base-refresh"');

    // Offline GSTACK_OFFLINE=1 reports stale without failing or writing a new receipt
    const offlineState = makeCleanState();
    const offline = runPrec(['base-refresh', 'main'], { HOME: offlineState, GSTACK_STATE_ROOT: offlineState, GSTACK_OFFLINE: '1' });
    expect(offline.status, offline.stderr).toBe(0);
    expect(offline.stdout).toMatch(/BASE_REFRESH: stale [0-9a-f]{7,}/);
    expect(offline.stdout).toMatch(/DIFF_BASE: [0-9a-f]{40}/);
    expect(fs.existsSync(path.join(offlineState, 'security', 'egress.jsonl'))).toBe(false);

    // Broken origin remote falls back to stale cleanly
    spawnSync('git', ['remote', 'set-url', 'origin', path.join(root, 'missing-remote')], { cwd: repo, encoding: 'utf8', timeout: 10_000 });
    const stale = runPrec(['base-refresh', 'main']);
    expect(stale.status, stale.stderr).toBe(0);
    expect(stale.stdout).toMatch(/BASE_REFRESH: stale [0-9a-f]{7,}/);
    expect(stale.stdout).toMatch(/DIFF_BASE: [0-9a-f]{40}/);

    // No-origin repo falls back to local branch ref
    const localOnly = path.join(root, 'local-only');
    spawnSync('git', ['init', '-q', '-b', 'main', localOnly], { cwd: root, encoding: 'utf8', timeout: 10_000 });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: localOnly, encoding: 'utf8', timeout: 10_000 });
    spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: localOnly, encoding: 'utf8', timeout: 10_000 });
    spawnSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: localOnly, encoding: 'utf8', timeout: 10_000 });
    fs.writeFileSync(path.join(localOnly, 'a.ts'), 'export const a = 1;\n', 'utf8');
    spawnSync('git', ['add', '.'], { cwd: localOnly, encoding: 'utf8', timeout: 10_000 });
    spawnSync('git', ['commit', '-qm', 'init'], { cwd: localOnly, encoding: 'utf8', timeout: 10_000 });
    spawnSync('git', ['checkout', '-qb', 'feat'], { cwd: localOnly, encoding: 'utf8', timeout: 10_000 });
    fs.writeFileSync(path.join(localOnly, 'a.ts'), 'export const a = 2;\n', 'utf8');
    spawnSync('git', ['commit', '-qam', 'edit'], { cwd: localOnly, encoding: 'utf8', timeout: 10_000 });
    const noOrigin = runPrec(['base-refresh', 'main', '--repo', localOnly], {}, root);
    expect(noOrigin.status, noOrigin.stderr).toBe(0);
    expect(noOrigin.stdout).toMatch(/BASE_REFRESH: stale [0-9a-f]{7,}/);
    expect(noOrigin.stdout).toMatch(/a\.ts \| 2 \+-/);

    // Missing, duplicate, flag-like, or glob base exits 2
    expect(runPrec(['base-refresh']).status).toBe(2);
    expect(runPrec(['base-refresh', 'main', '--base', 'dev']).status).toBe(2);
    expect(runPrec(['base-refresh', '--evil']).status).toBe(2);
    expect(runPrec(['base-refresh', '*']).status).toBe(2);

    // Symbolic origin/HEAD resolves to the remote default branch before fetching
    const { repo: symRepo } = initRepo('base-refresh-sym-');
    const symSet = spawnSync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], {
      cwd: symRepo,
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(symSet.status, symSet.stderr).toBe(0);
    const symFresh = runPrec(['base-refresh', 'origin/HEAD'], {}, symRepo);
    expect(symFresh.status, symFresh.stderr).toBe(0);
    expect(symFresh.stdout).toContain('BASE_REFRESH: fresh');

    // Single-branch feature clone: base-refresh fetches into refs/remotes/origin/main
    const { root: sbRoot, upstream: sbUp } = initRepo('base-refresh-single-');
    spawnSync('git', ['checkout', '-qb', 'feature'], { cwd: sbUp, encoding: 'utf8', timeout: 10_000 });
    fs.writeFileSync(path.join(sbUp, 'feat.ts'), 'export const f = 1;\n', 'utf8');
    spawnSync('git', ['add', '.'], { cwd: sbUp, encoding: 'utf8', timeout: 10_000 });
    spawnSync('git', ['commit', '-qm', 'feat'], { cwd: sbUp, encoding: 'utf8', timeout: 10_000 });
    const sbClone = path.join(sbRoot, 'single-clone');
    const cl = spawnSync('git', ['clone', '-q', '--single-branch', '--branch', 'feature', sbUp, sbClone], { cwd: sbRoot, encoding: 'utf8', timeout: 10_000 });
    expect(cl.status, cl.stderr).toBe(0);
    const sbFresh = runPrec(['base-refresh', 'main'], {}, sbClone);
    expect(sbFresh.status, sbFresh.stderr).toBe(0);
    expect(sbFresh.stdout).toContain('BASE_REFRESH: fresh');
    expect(sbFresh.stdout).toMatch(/feat\.ts \| 1 \+/);

    // Colliding tag named origin/main must not shadow refs/remotes/origin/main
    const { repo: tagRepo } = initRepo('base-refresh-tag-');
    const originMainSha = spawnSync('git', ['rev-parse', 'refs/remotes/origin/main'], { cwd: tagRepo, encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    const headSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: tagRepo, encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    spawnSync('git', ['tag', 'origin/main', headSha], { cwd: tagRepo, encoding: 'utf8', timeout: 10_000 });
    const tagResolved = resolveBaseBranchMergeBase(tagRepo, 'main', cleanEnv({ HOME: state, GSTACK_STATE_ROOT: state }));
    expect(tagResolved.baseRef).toBe('refs/remotes/origin/main');
    expect(tagResolved.mergeBaseSha).toBe(originMainSha);

    // Credentials containing @ or unencoded delimiters (/, \, ?, #), SCP colons before @,
    // valid /@org repo paths, IPv6 hosts, remote helpers, and Windows drive paths
    const { repo: credRepo } = initRepo('base-refresh-cred-');
    const httpsPrefix = 'https:' + '//';
    const sshPrefix = 'ssh:' + '//';
    const exHost = 'git.example.com';
    const credCases: Array<{ url: string; expectedHost: string; forbidden?: string[] }> = [
      // Valid credentialed URLs and IPv6 hosts
      { url: [httpsPrefix, 'u', ':', 'p@ssword_val', '@127.0.0.1:1/org/repo.git'].join(''), expectedHost: '127.0.0.1', forbidden: ['ssword_val'] },
      { url: [httpsPrefix, 'u@example.org', ':', 'tok_val', '@', exHost, '/org/repo.git'].join(''), expectedHost: exHost, forbidden: ['tok_val'] },
      { url: [httpsPrefix, 'u', ':', 'p@ss', '@[::1]:8443/org/repo.git'].join(''), expectedHost: '[::1]', forbidden: ['p@ss'] },
      // Valid /@org repo paths MUST stay attributed to their real host (never 'local')
      { url: [httpsPrefix, exHost, '/@myorg/myrepo.git'].join(''), expectedHost: exHost },
      { url: [httpsPrefix, exHost, ':8443/@myorg/myrepo.git'].join(''), expectedHost: exHost },
      { url: [httpsPrefix, '[2001:db8::1]:8443/@myorg/myrepo.git'].join(''), expectedHost: '[2001:db8::1]' },
      { url: [sshPrefix, 'git', '@', exHost, '/@myorg/myrepo.git'].join(''), expectedHost: exHost },
      { url: ['git', '@', exHost, ':org/repo.git'].join(''), expectedHost: exHost },
      { url: ['git', '@', exHost, ':@myorg/myrepo.git'].join(''), expectedHost: exHost },
      { url: 'git@[2001:db8::1]:org/repo.git', expectedHost: '[2001:db8::1]' },
      // Remote helpers & Windows drive-relative paths (fd:: tested in extractRemoteHost unit test since git-remote-fd blocks on invalid FDs)
      { url: ['git::', httpsPrefix, exHost, '/org/repo.git'].join(''), expectedHost: exHost },
      { url: ['ext::ssh -i key git', '@', exHost].join(''), expectedHost: 'local', forbidden: [exHost] },
      { url: 'C:repo/path', expectedHost: 'local' },
      // Adversarial malformed credential-userinfo vectors MUST log 'local' and NEVER leak fragments
      { url: [httpsPrefix, 'u', ':', '8443/slashval', '@git.example.com/org/repo.git'].join(''), expectedHost: 'local', forbidden: ['8443', 'slashval'] },
      { url: [httpsPrefix, 'u', ':', 'pwfrag/slashval', '@git.example.com/org/repo.git'].join(''), expectedHost: 'local', forbidden: ['pwfrag', 'slashval'] },
      { url: [httpsPrefix, 'u', ':', 'p@secret_mid/secret_end', '@git.example.com/o/r.git'].join(''), expectedHost: 'local', forbidden: ['secret_mid', 'secret_end'] },
      { url: [httpsPrefix, 'u', ':', 'p@secret_mid', '\\', 'secret_end', '@git.example.com/o/r.git'].join(''), expectedHost: 'local', forbidden: ['secret_mid', 'secret_end'] },
      { url: [httpsPrefix, 'u', ':', 'p@secret_mid/', '@git.example.com/o/r.git'].join(''), expectedHost: 'local', forbidden: ['secret_mid'] },
      { url: [httpsPrefix, 'tok_user', ':', '443/secret_end', '@git.example.com/o/r.git'].join(''), expectedHost: 'local', forbidden: ['tok_user', 'secret_end'] },
      { url: [httpsPrefix, 'alice', ':', '443/secret_end', '@git.example.com/o/r.git'].join(''), expectedHost: 'local', forbidden: ['alice', 'secret_end'] },
      { url: [httpsPrefix, 'alice', ':', '8443/a/b', '@git.example.com/o/r.git'].join(''), expectedHost: 'local', forbidden: ['alice'] },
      { url: [httpsPrefix, 'alice', ':', '8443?q', '@git.example.com/o/r.git'].join(''), expectedHost: 'local', forbidden: ['alice'] },
      { url: [httpsPrefix, 'alice', ':', '8443#f', '@git.example.com/o/r.git'].join(''), expectedHost: 'local', forbidden: ['alice'] },
      { url: [httpsPrefix, 'alice', ':', '/x', '@git.example.com/o/r.git'].join(''), expectedHost: 'local', forbidden: ['alice'] },
      { url: [httpsPrefix, 'tok_prefix', '/tok_rest', '@git.example.com/o/r.git'].join(''), expectedHost: 'local', forbidden: ['tok_prefix', 'tok_rest'] },
      { url: [httpsPrefix, 'alice', '/tok_rest', '@git.example.com/o/r.git'].join(''), expectedHost: 'local', forbidden: ['alice', 'tok_rest'] },
      { url: [httpsPrefix, 'alice', '\\', 'tok_rest', '@git.example.com/o/r.git'].join(''), expectedHost: 'local', forbidden: ['alice', 'tok_rest'] },
      { url: [httpsPrefix, 'alice', '?tok_rest', '@git.example.com/o/r.git'].join(''), expectedHost: 'local', forbidden: ['alice', 'tok_rest'] },
      { url: [httpsPrefix, 'alice', '#tok_rest', '@git.example.com/o/r.git'].join(''), expectedHost: 'local', forbidden: ['alice', 'tok_rest'] },
      { url: [httpsPrefix, 'alice', ':', '99999/secret_end', '@git.example.com/o/r.git'].join(''), expectedHost: 'local', forbidden: ['alice', 'secret_end'] },
      { url: [httpsPrefix, 'alice', '/@git.example.com/o/r.git'].join(''), expectedHost: 'local', forbidden: ['alice'] },
      { url: ['u', ':', 'p@scp_frag:rest', '@git.example.com:o/r.git'].join(''), expectedHost: 'local', forbidden: ['scp_frag'] },
      { url: ['alice', ':', 'p@scp_frag:rest', '@git.example.com:o/r.git'].join(''), expectedHost: 'local', forbidden: ['alice', 'scp_frag'] },
      { url: ['alice', ':', 'p@git.example.com:o/r.git'].join(''), expectedHost: 'local', forbidden: ['alice'] },
      { url: [httpsPrefix, 'secret.user:443/@', exHost, '/o/r.git'].join(''), expectedHost: 'local', forbidden: ['secret.user'] },
      { url: [httpsPrefix, 'secret.part/@', exHost, '/org/repo.git'].join(''), expectedHost: 'local', forbidden: ['secret.part'] },
      { url: [httpsPrefix, String(0x7f000001), '/@', exHost, '/o/r.git'].join(''), expectedHost: 'local', forbidden: ['127.0.0.1', String(0x7f000001)] },
      { url: [httpsPrefix, '/secret.user:/@', exHost, '/o/r.git'].join(''), expectedHost: 'local', forbidden: ['secret.user'] },
      { url: ['secret.user:pass/@', exHost, '/o/r.git'].join(''), expectedHost: 'local', forbidden: ['secret.user'] },
      // Dot-segment collapse (.. / %2e%2e / \..\), mixed-case non-special schemes, empty port without @, single-label SCP, and localhost controls
      { url: [httpsPrefix, 'secret.user/pw@', exHost, '/../o/r.git'].join(''), expectedHost: 'local', forbidden: ['secret.user'] },
      { url: [httpsPrefix, 'secret.user/@', exHost, '/%2e%2e/o/r.git'].join(''), expectedHost: 'local', forbidden: ['secret.user'] },
      { url: [httpsPrefix, 'secret.user:443/pw@secret/../@myorg/myrepo.git'].join(''), expectedHost: 'local', forbidden: ['secret.user'] },
      { url: [sshPrefix, 'secret.user/@', exHost, '/../o/r.git'].join(''), expectedHost: 'local', forbidden: ['secret.user'] },
      { url: [httpsPrefix, 'secret.user/@', exHost, '\\..\\o\\r.git'].join(''), expectedHost: 'local', forbidden: ['secret.user'] },
      { url: [sshPrefix, 'git', '@', 'Git.Example.Com/@myorg/myrepo.git'].join(''), expectedHost: exHost },
      { url: ['git://GIT.EXAMPLE.COM/@myorg/myrepo.git'].join(''), expectedHost: exHost },
      { url: [sshPrefix, 'LOCALHOST/@myorg/myrepo.git'].join(''), expectedHost: 'localhost' },
      { url: [httpsPrefix, exHost, ':/org/repo.git'].join(''), expectedHost: exHost },
      { url: 'mysecret:@myorg/myrepo.git', expectedHost: 'local', forbidden: ['mysecret'] },
      { url: 'localhost:@myorg/myrepo.git', expectedHost: 'localhost' },
    ];
    for (const c of credCases) {
      const cState = makeCleanState();
      spawnSync('git', ['remote', 'set-url', 'origin', c.url], { cwd: credRepo, encoding: 'utf8', timeout: 10_000 });
      // Fetch fails fast against local blocked proxy/ssh (falls back to stale), while egress receipt records sanitized host only
      const cRes = runPrec(
        ['base-refresh', 'main'],
        {
          HOME: cState,
          GSTACK_STATE_ROOT: cState,
          XDG_CONFIG_HOME: cState,
          GSTACK_OFFLINE: '0',
          GIT_SSH_COMMAND: 'false',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: IS_WIN32 ? 'NUL' : '/dev/null',
          HTTP_PROXY: 'http://127.0.0.1:1',
          HTTPS_PROXY: 'http://127.0.0.1:1',
          ALL_PROXY: 'http://127.0.0.1:1',
          http_proxy: 'http://127.0.0.1:1',
          https_proxy: 'http://127.0.0.1:1',
          all_proxy: 'http://127.0.0.1:1',
          NO_PROXY: '',
          no_proxy: '',
        },
        credRepo,
      );
      expect(cRes.status, cRes.stderr).toBe(0);
      const raw = fs.readFileSync(path.join(cState, 'security', 'egress.jsonl'), 'utf8');
      expect(raw, c.url).toContain(`"host":"${c.expectedHost}"`);
      for (const frag of c.forbidden ?? []) expect(raw, c.url).not.toContain(frag);
    }

    // Fail-open receipt write: when <state>/security is blocked by a file, base-refresh warns on stderr and still succeeds
    const { repo: foRepo } = initRepo('base-refresh-failopen-');
    const foState = makeCleanState();
    fs.writeFileSync(path.join(foState, 'security'), 'not-a-dir', 'utf8');
    const foRes = runPrec(['base-refresh', 'main'], { HOME: foState, GSTACK_STATE_ROOT: foState, GSTACK_OFFLINE: '0' }, foRepo);
    expect(foRes.status, foRes.stderr).toBe(0);
    expect(foRes.stdout).toContain('BASE_REFRESH: fresh');
    expect(foRes.stderr).toContain('egress receipt could not be written');

    // Non-origin remote ref (upstream/main) skips origin fetch and resolves refs/remotes/upstream/main; origin/main fetches origin
    const { repo: upRepo, upstream: upOrigin } = initRepo('base-refresh-upstream-');
    spawnSync('git', ['remote', 'add', 'upstream', upOrigin], { cwd: upRepo, encoding: 'utf8', timeout: 10_000 });
    spawnSync('git', ['fetch', '-q', 'upstream'], { cwd: upRepo, encoding: 'utf8', timeout: 10_000 });
    const upState = makeCleanState();
    const upRes = runPrec(['base-refresh', 'upstream/main'], { HOME: upState, GSTACK_STATE_ROOT: upState, GSTACK_OFFLINE: '0' }, upRepo);
    expect(upRes.status, upRes.stderr).toBe(0);
    expect(upRes.stdout).toMatch(/BASE_REFRESH: stale [0-9a-f]{7,}/);
    expect(fs.existsSync(path.join(upState, 'security', 'egress.jsonl'))).toBe(false);
    expect(resolveBaseBranchMergeBase(upRepo, 'upstream/main', cleanEnv({ HOME: upState, GSTACK_STATE_ROOT: upState })).baseRef).toBe('refs/remotes/upstream/main');
    const originMainRes = runPrec(['base-refresh', 'origin/main'], { HOME: upState, GSTACK_STATE_ROOT: upState, GSTACK_OFFLINE: '0' }, upRepo);
    expect(originMainRes.status, originMainRes.stderr).toBe(0);
    expect(originMainRes.stdout).toContain('BASE_REFRESH: fresh');
  }, 60_000);

  test('extractRemoteHost sanitizes malformed credential userinfo while preserving /@org paths, IPv6, helpers, and SCP hosts', () => {
    const httpsPrefix = 'https:' + '//';
    const sshPrefix = 'ssh:' + '//';
    const exHost = 'git.example.com';
    const cases: Array<[string, string]> = [
      // Valid hosts, /@org paths, IPv6, helpers, and SCP
      [[httpsPrefix, exHost, '/org/repo.git'].join(''), exHost],
      [[httpsPrefix, exHost, '/@myorg/myrepo.git'].join(''), exHost],
      [[httpsPrefix, exHost, ':8443/@myorg/myrepo.git'].join(''), exHost],
      [[httpsPrefix, '[2001:db8::1]:8443/@myorg/myrepo.git'].join(''), '[2001:db8::1]'],
      [[httpsPrefix, exHost, '/org/@sub/repo.git'].join(''), exHost],
      [[sshPrefix, 'git', '@', exHost, '/@myorg/myrepo.git'].join(''), exHost],
      [[httpsPrefix, 'u', ':', 'p@ssword_val', '@127.0.0.1:1/org/repo.git'].join(''), '127.0.0.1'],
      [[httpsPrefix, 'u', ':', 'p%2Fsecret', '@', exHost, '/o/r.git'].join(''), exHost],
      [[httpsPrefix, 'u', ':', 'p@ss', '@[::1]:8443/org/repo.git'].join(''), '[::1]'],
      [['git', '@', exHost, ':org/repo.git'].join(''), exHost],
      [['git', '@', exHost, ':@myorg/myrepo.git'].join(''), exHost],
      [['git', '@', exHost, ':org/@myorg/myrepo.git'].join(''), exHost],
      ['git@[2001:db8::1]:@myorg/myrepo.git', '[2001:db8::1]'],
      [['git::', httpsPrefix, exHost, '/o/r.git'].join(''), exHost],
      [['gcrypt::git', '@', exHost, ':o/r.git'].join(''), exHost],
      // Local, file://, Windows drive paths, and command helpers
      ['', 'local'],
      ['/srv/git/repo.git', 'local'],
      ['./repo.git', 'local'],
      ['~/repo.git', 'local'],
      ['file:///srv/git/repo.git', 'local'],
      ['C:repo/path', 'local'],
      ['C:\\repo\\path', 'local'],
      ['C:/repo/path', 'local'],
      [['ext::ssh -i key git', '@', exHost].join(''), 'local'],
      [['git::ext::ssh -i key git', '@', exHost].join(''), 'local'],
      ['fd::17,18/repo', 'local'],
      // Malformed credential-userinfo leak vectors (must always be 'local')
      [[httpsPrefix, 'u', ':', 'p@secret_mid/secret_end', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'u', ':', 'p', '@', 'secret.mid/secret_end', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'u', ':', 'p', '@', 'secret.mid/', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'u', ':', 'p@secret_mid', '\\', 'secret_end', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[sshPrefix, 'u', ':', 'p@secret_mid', '\\', 'secret_end', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'u', ':', 'p@secret_mid?q', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'u', ':', 'p@secret_mid#f', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'tok_user', ':', '443/secret_end', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'alice', ':', '443/secret_end', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'alice', ':', '8443/a/b', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'alice', ':', '8443?q', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'alice', ':', '8443#f', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'alice', ':', '/x', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'alice.example', ':', '/@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'alice.example', ':', '8443/@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'u', '@', 'secret.mid/@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'tok_prefix', '/tok_rest', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'alice', '/tok_rest', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'alice', '\\', 'tok_rest', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'alice', '?tok_rest', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'alice', '#tok_rest', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'alice', ':', '99999/secret_end', '@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'alice', '/@', exHost, '/o/r.git'].join(''), 'local'],
      [['git::', httpsPrefix, 'tok_prefix', '/tok_rest', '@', exHost, '/o/r.git'].join(''), 'local'],
      [['u', ':', 'p@scp_frag:rest', '@', exHost, ':o/r.git'].join(''), 'local'],
      [['alice', ':', 'p@scp_frag:rest', '@', exHost, ':o/r.git'].join(''), 'local'],
      [['alice', ':', 'p', '@', exHost, ':o/r.git'].join(''), 'local'],
      [['alice', ':@', exHost, ':o/r.git'].join(''), 'local'],
      [['alice', ':', 'p/rest', '@', exHost, ':o/r.git'].join(''), 'local'],
      [['alice', ':', 'p@[2001:db8::1]:o/r.git'].join(''), 'local'],
      // Default scheme ports (:443/:80/:21/:00443), integer/hex/octal IPv4 normalization,
      // dotted credential prefixes before /@host, control chars, extra leading slashes after '://',
      // and scheme-less SCP user:@host/path / user:pass/@host/path (with valid /@org preserved)
      [[httpsPrefix, exHost, ':443/@myorg/myrepo.git'].join(''), exHost],
      [[httpsPrefix, 'secret.user:443/@', exHost, '/o/r.git'].join(''), 'local'],
      [['http:' + '//', 'secret.user:80/@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'secret.user:00443/@', exHost, '/o/r.git'].join(''), 'local'],
      [['ftp:' + '//', 'secret.user:21/@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'secret.user:443/@localhost/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'secret.user:443/@[::1]/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'secret.part/@', exHost, '/org/repo.git'].join(''), 'local'],
      [[httpsPrefix, String(0x7f000001), '/@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, '0xdeadbeef/@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, String(0x7f000001), '/@myorg/myrepo.git'].join(''), 'local'],
      [[httpsPrefix, '0xdeadbeef/@myorg/myrepo.git'].join(''), 'local'],
      [[httpsPrefix, '12.34/@myorg/myrepo.git'].join(''), 'local'],
      [[httpsPrefix, '0177.0.0.1/@myorg/myrepo.git'].join(''), 'local'],
      [[httpsPrefix, 'secret.user\t:443/@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'secret.user\n/@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, '/secret.user:/@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, '//secret.user:/@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, '/secret.user:443/@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, '/user', '@', 'secret.token/@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, '/secret.user:', '@', 'secret.pass/@', exHost, '/o/r.git'].join(''), 'local'],
      [['http:' + '//', '/secret.user:/@', exHost, '/o/r.git'].join(''), 'local'],
      [['ftp:' + '//', '/secret.user:/@', exHost, '/o/r.git'].join(''), 'local'],
      [['ws:' + '//', '/secret.user:/@', exHost, '/o/r.git'].join(''), 'local'],
      [['wss:' + '//', '/secret.user:/@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, '/', String(0x7f000001), '/@', exHost, '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, '\\secret.user/@', exHost, '/o/r.git'].join(''), 'local'],
      [['secret.user:@', exHost, '/o/r.git'].join(''), 'local'],
      [['secret.user:pass/@', exHost, '/o/r.git'].join(''), 'local'],
      [['mysecret:@', exHost, '/o/r.git'].join(''), 'local'],
      [['mysecret:pass/@', exHost, '/o/r.git'].join(''), 'local'],
      [['u', '@', 'secret.user:@', exHost, '/o/r.git'].join(''), 'local'],
      [['u', '@', 'secret.user:pass/@', exHost, '/o/r.git'].join(''), 'local'],
      [['secret.user:pass/@localhost/o/r.git'].join(''), 'local'],
      [[exHost, ':@myorg/myrepo.git'].join(''), exHost],
      [[exHost, ':/@myorg/myrepo.git'].join(''), exHost],
      // Dot-segment collapse (.., ., %2e, %2E, \..\) in raw remainder and SCP paths
      [[httpsPrefix, 'secret.user/pw@', exHost, '/../o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'secret.user/@', exHost, '/%2e%2e/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'secret.user:443/pw@secret/../@myorg/myrepo.git'].join(''), 'local'],
      [[sshPrefix, 'secret.user/@', exHost, '/../o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'secret.user/@', exHost, '\\..\\o\\r.git'].join(''), 'local'],
      [[httpsPrefix, exHost, '/@myorg/../o/r.git'].join(''), 'local'],
      [[httpsPrefix, exHost, '/@myorg/./o/r.git'].join(''), 'local'],
      [[httpsPrefix, exHost, '/@myorg/%2e%2e/o/r.git'].join(''), 'local'],
      [[httpsPrefix, exHost, '/@myorg/%2E/o/r.git'].join(''), 'local'],
      [[httpsPrefix, exHost, '/a/%2e%2e/@myorg/o/r.git'].join(''), 'local'],
      [[httpsPrefix, exHost, '/a/%2E/@myorg/o/r.git'].join(''), 'local'],
      [[httpsPrefix, exHost, '/@myorg/..'].join(''), 'local'],
      [[httpsPrefix, exHost, '/@myorg/.'].join(''), 'local'],
      [[exHost, ':@myorg/../o/r.git'].join(''), 'local'],
      [[exHost, ':@myorg/%2e%2e/o/r.git'].join(''), 'local'],
      // Mixed-case hosts across all schemes and SCP lowercase consistently
      [[sshPrefix, 'git', '@', 'Git.Example.Com/@myorg/myrepo.git'].join(''), exHost],
      [[sshPrefix, 'git', '@', 'Git.Example.Com/org/repo.git'].join(''), exHost],
      ['git://GIT.EXAMPLE.COM/org/repo.git', exHost],
      ['git://GIT.EXAMPLE.COM/@myorg/myrepo.git', exHost],
      [[sshPrefix, 'LOCALHOST/@myorg/myrepo.git'].join(''), 'localhost'],
      [[httpsPrefix, 'Git.Example.Com/@myorg/myrepo.git'].join(''), exHost],
      [[httpsPrefix, '[2001:DB8::1]:8443/@myorg/myrepo.git'].join(''), '[2001:db8::1]'],
      [['git', '@', 'Git.Example.Com:org/repo.git'].join(''), exHost],
      [['git', '@', 'Git.Example.Com:@myorg/myrepo.git'].join(''), exHost],
      [['git', '@', 'LOCALHOST:@myorg/myrepo.git'].join(''), 'localhost'],
      // Empty trailing port allowed ONLY when remainder has no '@'
      [[httpsPrefix, exHost, ':/org/repo.git'].join(''), exHost],
      [[httpsPrefix, '[::1]:/org/repo.git'].join(''), '[::1]'],
      [[httpsPrefix, exHost, ':/@myorg/myrepo.git'].join(''), 'local'],
      [[httpsPrefix, '[::1]:/@myorg/myrepo.git'].join(''), 'local'],
      // Port bounds & malformed host/port
      [[httpsPrefix, exHost, ':65535/org/repo.git'].join(''), exHost],
      [[httpsPrefix, exHost, ':65536/org/repo.git'].join(''), 'local'],
      [[httpsPrefix, exHost, '::/org/repo.git'].join(''), 'local'],
      [[httpsPrefix, exHost, ':abc/org/repo.git'].join(''), 'local'],
      [[httpsPrefix, '0x7f.0.0.1/@myorg/myrepo.git'].join(''), 'local'],
      [[httpsPrefix, '127.0x1/@myorg/myrepo.git'].join(''), 'local'],
      [[httpsPrefix, '256.0.0.1/@myorg/myrepo.git'].join(''), 'local'],
      [[httpsPrefix, '127.0.0.1/@myorg/myrepo.git'].join(''), '127.0.0.1'],
      [[httpsPrefix, '127.0.0.1:8443/@myorg/myrepo.git'].join(''), '127.0.0.1'],
      [[httpsPrefix, '[::ffff:127.0.0.1]:8443/@myorg/myrepo.git'].join(''), '[::ffff:127.0.0.1]'],
      [[httpsPrefix, '[::ffff:0177.0.0.1]/@myorg/myrepo.git'].join(''), 'local'],
      [[httpsPrefix, '[deadbeef]/@myorg/myrepo.git'].join(''), 'local'],
      [[httpsPrefix, '[cafe:babe]/@myorg/myrepo.git'].join(''), 'local'],
      [[httpsPrefix, '[1::2::3]/@myorg/myrepo.git'].join(''), 'local'],
      [[httpsPrefix, '[:::]/@myorg/myrepo.git'].join(''), 'local'],
      // Single-label SCP & localhost controls, default-port :80, and numeric @-org rejection
      ['mysecret:@myorg/myrepo.git', 'local'],
      ['mysecret:pass/@myorg/myrepo.git', 'local'],
      ['localhost:@myorg/myrepo.git', 'localhost'],
      [[httpsPrefix, 'localhost/@myorg/myrepo.git'].join(''), 'localhost'],
      [['http:' + '//', exHost, ':80/@myorg/myrepo.git'].join(''), exHost],
      [[httpsPrefix, 'secret.user:443/@', String(0x7f000001), '/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'secret.user:443/@0x7f000001/o/r.git'].join(''), 'local'],
      [[httpsPrefix, 'u', '@', 'v', '@', 'secret.mid/@myorg/myrepo.git'].join(''), 'local'],
      [[httpsPrefix, ''].join(''), 'local'],
      ['git@[cafe:babe]:org/repo.git', 'local'],
      ['git@0177.0.0.1:@myorg/myrepo.git', 'local'],
    ];
    for (const [url, expected] of cases) {
      expect(extractRemoteHost(url), url).toBe(expected);
    }
  });

  test('gstack-review-precision select --base and gate --base resolve merge-base, route origin/HEAD safely, and reject conflict with --diff-base', () => {
    const { repo, upstream } = initRepo('base-flag-');
    const state = makeCleanState();
    const runPrec = (args: string[], input?: string, cwd = repo, extraEnv: Record<string, string> = {}) =>
      spawnSync(process.execPath, [...bunIsolationArgs(), PRECISION_BIN, ...args], {
        cwd,
        env: cleanEnv({ HOME: state, GSTACK_STATE_ROOT: state, ...extraEnv }),
        input,
        encoding: 'utf8',
        timeout: 20_000,
      });

    const sel = runPrec(['select', '--base', 'main', '--markers']);
    expect(sel.status, sel.stderr).toBe(0);
    expect(sel.stdout).toContain('DIFF_LINES: 3');
    expect(sel.stdout).toContain('CHANGED_PATHS: src.ts');

    // Commit an untouched file on upstream/main and merge into feature so gate --base proves real diff-locus enforcement
    fs.writeFileSync(path.join(upstream, 'untouched.ts'), 'export const untouched = 1;\n', 'utf8');
    spawnSync('git', ['add', 'untouched.ts'], { cwd: upstream, encoding: 'utf8', timeout: 10_000 });
    spawnSync('git', ['commit', '-qm', 'add untouched on main'], { cwd: upstream, encoding: 'utf8', timeout: 10_000 });
    spawnSync('git', ['fetch', '-q', 'origin', 'main'], { cwd: repo, encoding: 'utf8', timeout: 10_000 });
    spawnSync('git', ['merge', '-q', '--no-edit', 'origin/main'], { cwd: repo, encoding: 'utf8', timeout: 10_000 });

    const gate = runPrec(['gate', '--repo', repo, '--format', 'text', '--base', 'main'], 'NO FINDINGS\n');
    expect(gate.status, gate.stderr).toBe(0);
    expect(gate.stdout).toContain('Pre-Landing Review: No issues found.');

    const gatePayload = [
      JSON.stringify({
        severity: 'CRITICAL',
        confidence: 9,
        path: 'src.ts',
        line: 2,
        category: 'correctness',
        summary: 'In-diff exported constant w breaks caller contract',
        quote: 'export const w = 3;',
        trigger: 'caller imports w',
        executionTrace: 'src.ts:2 exports 3 instead of 2 and fails caller assertion',
        caller_guard_checked: true,
      }),
      JSON.stringify({
        severity: 'CRITICAL',
        confidence: 9,
        path: 'untouched.ts',
        line: 1,
        category: 'correctness',
        summary: 'Pre-existing issue on untouched file outside branch diff',
        quote: 'export const untouched = 1;',
        trigger: 'always',
        executionTrace: 'untouched.ts:1 returns 1 before this branch',
        caller_guard_checked: true,
      }),
    ].join('\n') + '\n';
    const gateScoped = runPrec(['gate', '--repo', repo, '--format', 'json', '--base', 'main'], gatePayload);
    expect(gateScoped.status, gateScoped.stderr).toBe(0);
    const parsedGate = JSON.parse(gateScoped.stdout);
    expect(parsedGate.acceptedBlockers.map((b: { path: string }) => b.path)).toEqual(['src.ts']);
    expect(parsedGate.nonBlocking.some((n: { path: string; downgradeReasons?: string[] }) => n.path === 'untouched.ts' && (n.downgradeReasons ?? []).includes('outside_diff_preexisting'))).toBe(true);

    expect(runPrec(['select', '--base', 'main', '--diff-base', 'HEAD']).status).toBe(2);
    expect(runPrec(['gate', '--repo', repo, '--base', 'main', '--diff-base', 'HEAD'], 'NO FINDINGS\n').status).toBe(2);

    const badGate = runPrec(['gate', '--repo', repo, '--format', 'text', '--base', 'no-such-branch'], 'NO FINDINGS\n');
    expect(badGate.status, badGate.stderr).toBe(0);
    expect(badGate.stderr).toContain('diff-locus scoping failed open');
    expect(badGate.stdout).toContain('Pre-Landing Review: No issues found.');

    const badSelect = runPrec(['select', '--base', 'no-such-branch']);
    expect(badSelect.status).toBe(2);
    expect(badSelect.stderr).toContain('Unresolvable base branch');

    expect(() => resolveBaseBranchMergeBase(repo, 'a b')).toThrow(/Invalid base branch/);
    expect(() => resolveBaseBranchMergeBase(repo, '-x')).toThrow(/Invalid base branch/);
  });

  test('resolveBaseBranchMergeBase and base-refresh route origin/HEAD safely across select/gate/append-diff and distinguish hex/numeric branch names from commit SHAs', () => {
    const { root, upstream } = initRepo('base-refresh-edges-');
    const state = makeCleanState();
    // Create branches with @ and hex/numeric names (20261213, cafebabe)
    spawnSync('git', ['branch', 'release@2026', 'main'], { cwd: upstream, encoding: 'utf8', timeout: 10_000 });
    spawnSync('git', ['branch', '20261213', 'main'], { cwd: upstream, encoding: 'utf8', timeout: 10_000 });
    spawnSync('git', ['branch', 'cafebabe', 'main'], { cwd: upstream, encoding: 'utf8', timeout: 10_000 });
    spawnSync('git', ['checkout', '-qb', 'feature'], { cwd: upstream, encoding: 'utf8', timeout: 10_000 });
    fs.writeFileSync(path.join(upstream, 'pr.ts'), 'export const prChange = 1;\n', 'utf8');
    spawnSync('git', ['add', '.'], { cwd: upstream, encoding: 'utf8', timeout: 10_000 });
    spawnSync('git', ['commit', '-qm', 'pr change'], { cwd: upstream, encoding: 'utf8', timeout: 10_000 });

    const prClone = path.join(root, 'pr-clone');
    const cl = spawnSync('git', ['clone', '-q', '--branch', 'feature', upstream, prClone], { cwd: root, encoding: 'utf8', timeout: 10_000 });
    expect(cl.status, cl.stderr).toBe(0);
    // Point origin/HEAD at the checked-out PR branch itself
    spawnSync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/feature'], { cwd: prClone, encoding: 'utf8', timeout: 10_000 });

    const runPrec = (args: string[], extraEnv: Record<string, string> = {}, cwd = prClone, input?: string) =>
      spawnSync(process.execPath, [...bunIsolationArgs(), PRECISION_BIN, ...args], {
        cwd,
        env: cleanEnv({ HOME: state, GSTACK_STATE_ROOT: state, GSTACK_OFFLINE: '0', ...extraEnv }),
        input,
        encoding: 'utf8',
        timeout: 20_000,
      });

    // base-refresh, select --base, and resolveBaseBranchMergeBase all resolve origin/main instead of self-comparing
    const resolved = runPrec(['base-refresh', 'origin/HEAD'], { GSTACK_OFFLINE: '1' });
    expect(resolved.status, resolved.stderr).toBe(0);
    expect(resolved.stdout).toMatch(/pr\.ts \| 1 \+/);

    const selOriginHead = runPrec(['select', '--base', 'origin/HEAD', '--markers'], { GSTACK_OFFLINE: '1' });
    expect(selOriginHead.status, selOriginHead.stderr).toBe(0);
    expect(selOriginHead.stdout).toContain('CHANGED_PATHS: pr.ts');
    expect(selOriginHead.stdout).toContain('DIFF_LINES: 1');

    const gateOriginHead = runPrec(['gate', '--repo', prClone, '--format', 'text', '--base', 'origin/HEAD'], { GSTACK_OFFLINE: '1' }, prClone, 'NO FINDINGS\n');
    expect(gateOriginHead.status, gateOriginHead.stderr).toBe(0);
    expect(gateOriginHead.stderr).not.toContain('failed open');

    // Branch name containing @ is accepted; bare @ and @{ are rejected
    const atBranch = runPrec(['base-refresh', 'release@2026']);
    expect(atBranch.status, atBranch.stderr).toBe(0);
    expect(atBranch.stdout).toContain('BASE_REFRESH: fresh');
    expect(runPrec(['base-refresh', '@']).status).toBe(2);
    expect(runPrec(['base-refresh', 'main@{0}']).status).toBe(2);

    // Numeric/hex branch names (e.g. 20261213, cafebabe) resolve and fetch as branches, NOT commit SHAs
    const numBranch = runPrec(['base-refresh', '20261213']);
    expect(numBranch.status, numBranch.stderr).toBe(0);
    expect(numBranch.stdout).toContain('BASE_REFRESH: fresh');
    expect(numBranch.stdout).toMatch(/pr\.ts \| 1 \+/);

    // Remote-only hex branch name in a single-branch clone (not present locally) is fetched as a branch
    const singleHexClone = path.join(root, 'single-hex-clone');
    const clHex = spawnSync('git', ['clone', '-q', '--single-branch', '--branch', 'feature', upstream, singleHexClone], { cwd: root, encoding: 'utf8', timeout: 10_000 });
    expect(clHex.status, clHex.stderr).toBe(0);
    const hexRemoteOnly = runPrec(['base-refresh', 'cafebabe'], {}, singleHexClone);
    expect(hexRemoteOnly.status, hexRemoteOnly.stderr).toBe(0);
    expect(hexRemoteOnly.stdout).toContain('BASE_REFRESH: fresh');
    expect(hexRemoteOnly.stdout).toMatch(/pr\.ts \| 1 \+/);
    expect(resolveBaseBranchMergeBase(singleHexClone, 'cafebabe', cleanEnv({ HOME: state, GSTACK_STATE_ROOT: state })).baseRef).toBe('refs/remotes/origin/cafebabe');

    // Passing base-refresh's resolved <DIFF_BASE> SHA to bin/gstack-gate-diff succeeds on both origin/HEAD and remote-only cafebabe
    const gateDiffBin = path.join(ROOT, 'bin', 'gstack-gate-diff');
    const hexMbMatch = /^DIFF_BASE: ([0-9a-f]{40})$/m.exec(hexRemoteOnly.stdout);
    expect(hexMbMatch).not.toBeNull();
    const gdHex = spawnSync(process.execPath, [...bunIsolationArgs(), gateDiffBin, hexMbMatch![1]!], {
      cwd: singleHexClone,
      env: cleanEnv({ HOME: state, GSTACK_STATE_ROOT: state }),
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(gdHex.status, gdHex.stderr).toBe(0);
    expect(gdHex.stdout).toContain('GATE_SUMMARY:');
    const ohMbMatch = /^DIFF_BASE: ([0-9a-f]{40})$/m.exec(resolved.stdout);
    expect(ohMbMatch).not.toBeNull();
    const gdOh = spawnSync(process.execPath, [...bunIsolationArgs(), gateDiffBin, ohMbMatch![1]!], {
      cwd: prClone,
      env: cleanEnv({ HOME: state, GSTACK_STATE_ROOT: state }),
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(gdOh.status, gdOh.stderr).toBe(0);
    expect(gdOh.stdout).toContain('GATE_SUMMARY:');

    // Explicit branch self-comparison: passing feature while on feature ahead of origin/main triggers baseContainsHead
    const explicitSelfRefresh = runPrec(['base-refresh', 'feature'], { GSTACK_OFFLINE: '1' });
    expect(explicitSelfRefresh.status).toBe(2);
    expect(explicitSelfRefresh.stderr).toContain('the real base is main');
    const explicitSelfSelect = runPrec(['select', '--base', 'feature', '--markers'], { GSTACK_OFFLINE: '1' });
    expect(explicitSelfSelect.status).toBe(2);
    expect(explicitSelfSelect.stderr).toContain('the real base is main');

    // Explicit 40-char commit SHA resolves directly without attempting a network fetch or writing an egress receipt
    const shaState = makeCleanState();
    const mainSha = spawnSync('git', ['rev-parse', 'refs/remotes/origin/main'], { cwd: prClone, encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    const shaRes = runPrec(['base-refresh', mainSha], { HOME: shaState, GSTACK_STATE_ROOT: shaState });
    expect(shaRes.status, shaRes.stderr).toBe(0);
    expect(shaRes.stdout).toContain('BASE_REFRESH: fresh');
    expect(shaRes.stdout).toContain(`DIFF_BASE: ${mainSha}`);
    expect(fs.existsSync(path.join(shaState, 'security', 'egress.jsonl'))).toBe(false);

    // When origin/HEAD points at PR branch and NO other default base exists, both base-refresh and select --base refuse self-comparison
    spawnSync('git', ['update-ref', '-d', 'refs/remotes/origin/main'], { cwd: prClone, encoding: 'utf8', timeout: 10_000 });
    spawnSync('git', ['update-ref', '-d', 'refs/remotes/origin/release@2026'], { cwd: prClone, encoding: 'utf8', timeout: 10_000 });
    spawnSync('git', ['update-ref', '-d', 'refs/remotes/origin/20261213'], { cwd: prClone, encoding: 'utf8', timeout: 10_000 });
    spawnSync('git', ['update-ref', '-d', 'refs/remotes/origin/cafebabe'], { cwd: prClone, encoding: 'utf8', timeout: 10_000 });
    const refused = runPrec(['base-refresh', 'origin/HEAD'], { GSTACK_OFFLINE: '1' });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('names the checked-out branch');
    const refusedSel = runPrec(['select', '--base', 'origin/HEAD', '--markers'], { GSTACK_OFFLINE: '1' });
    expect(refusedSel.status).toBe(2);
    expect(refusedSel.stderr).toContain('names the checked-out branch');
  }, 30_000);

  test.skipIf(IS_WIN32)('rendered Gemini runtime-root prelude and skill-start walk to .git boundary with -O ownership check and work under both bash and POSIX /bin/sh', () => {
    const gemRender = fs.mkdtempSync(path.join(TEMP, 'gem-fence-render-'));
    const genRes = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), path.join(ROOT, 'scripts', 'gen-skill-docs.ts'), '--host', 'gemini', '--out-dir', gemRender],
      { cwd: ROOT, encoding: 'utf8', timeout: 60_000 },
    );
    expect(genRes.status, genRes.stderr).toBe(0);
    const renderedSkill = fs.readFileSync(path.join(gemRender, '.gemini-cli', 'skills', 'gstack-review', 'SKILL.md'), 'utf8');
    const renderedEdge = fs.readFileSync(path.join(gemRender, '.gemini-cli', 'skills', 'gstack-review', 'sections', 'edge-case-audit.md'), 'utf8');

    const startFence = /\`\`\`bash\n([\s\S]*?gstack-skill-start[\s\S]*?)\n\`\`\`/.exec(renderedSkill)?.[1] ?? '';
    const startLookup = startFence.split('\n').filter((l) => !l.includes('gstack-skill-start')).join('\n');
    const edgeFence = /\`\`\`bash\n([\s\S]*?GSTACK_BIN=\$GSTACK_ROOT\/bin[\s\S]*?)\n\`\`\`/.exec(renderedEdge)?.[1] ?? '';
    const prelude = edgeFence.split('\n').slice(0, 2).join('\n');

    expect(startLookup).toContain('[ -O "$_r/.git" ]');
    expect(startLookup).toContain('[ -O "$_r/$_d" ]');
    expect(prelude).toContain('[ -O "$_r/.git" ]');
    expect(prelude).toContain('[ -O "$_r/$_d" ]');
    expect(prelude).not.toContain('$(');
    expect(startLookup).not.toContain('$(');
    expect(startLookup).not.toContain('[[');
    expect(Buffer.byteLength(prelude + '\n')).toBeLessThanOrEqual(PRELUDE_BYTE_BUDGET);

    const work = fs.mkdtempSync(path.join(TEMP, 'gem-subdir-'));
    const home = path.join(work, 'home');
    const globalRoot = path.join(home, '.gemini', 'skills', 'gstack');
    const shared = path.join(work, 'shared space');
    const plantedRoot = path.join(shared, '.gemini', 'skills', 'gstack');
    const repo = path.join(shared, 'my repo');
    const nested = path.join(repo, 'packages', 'app');
    const localRoot = path.join(repo, '.gemini', 'skills', 'gstack');
    fs.mkdirSync(path.join(globalRoot, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(globalRoot, 'lib'), { recursive: true });
    // Plant a decoy ancestor install outside the repo (including symlinked bin -> globalRoot/bin + separate lib)
    fs.mkdirSync(path.join(plantedRoot, 'lib'), { recursive: true });
    fs.symlinkSync(path.join(globalRoot, 'bin'), path.join(plantedRoot, 'bin'));
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });

    for (const shell of ['bash', '/bin/sh'] as const) {
      // Repo without local install stops at .git, ignores planted parent install, and falls back to $HOME
      const rGlobal = spawnSync(shell, ['-uc', `${prelude}\necho "ROOT=$GSTACK_ROOT"`], {
        cwd: nested,
        env: { PATH: '/usr/bin:/bin', HOME: home },
        encoding: 'utf8',
        timeout: 5_000,
      });
      expect(rGlobal.status, `${shell}: ${rGlobal.stderr}`).toBe(0);
      expect(rGlobal.stdout.trim(), shell).toBe(`ROOT=${globalRoot}`);

      const rStartGlobal = spawnSync(shell, ['-uc', `${startLookup}\necho "ROOT=$GSTACK_ROOT"`], {
        cwd: nested,
        env: { PATH: '/usr/bin:/bin', HOME: home },
        encoding: 'utf8',
        timeout: 5_000,
      });
      expect(rStartGlobal.status, `${shell}: ${rStartGlobal.stderr}`).toBe(0);
      expect(rStartGlobal.stdout.trim(), shell).toBe(`ROOT=${globalRoot}`);
    }

    // Repo WITH local install resolves repo-local from nested subdirectory (including paths with spaces)
    fs.mkdirSync(path.join(localRoot, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(localRoot, 'lib'), { recursive: true });
    for (const shell of ['bash', '/bin/sh'] as const) {
      const rLocal = spawnSync(shell, ['-uc', `${prelude}\necho "ROOT=$GSTACK_ROOT"`], {
        cwd: nested,
        env: { PATH: '/usr/bin:/bin', HOME: home },
        encoding: 'utf8',
        timeout: 5_000,
      });
      expect(rLocal.status, `${shell}: ${rLocal.stderr}`).toBe(0);
      expect(rLocal.stdout.trim(), shell).toBe(`ROOT=${localRoot}`);

      const rStartLocal = spawnSync(shell, ['-uc', `${startLookup}\necho "ROOT=$GSTACK_ROOT"`], {
        cwd: nested,
        env: { PATH: '/usr/bin:/bin', HOME: home },
        encoding: 'utf8',
        timeout: 5_000,
      });
      expect(rStartLocal.status, `${shell}: ${rStartLocal.stderr}`).toBe(0);
      expect(rStartLocal.stdout.trim(), shell).toBe(`ROOT=${localRoot}`);
    }

    // Runtime -O ownership denial: when .git is owned by another user (e.g. symlink to root-owned /usr),
    // both prelude and startLookup reject the repo-local install and fall back to $HOME under bash and /bin/sh
    if (typeof process.getuid === 'function' && process.getuid() !== 0 && fs.existsSync('/usr') && fs.statSync('/usr').uid === 0) {
      const foreignRepo = path.join(shared, 'foreign-repo');
      const foreignNested = path.join(foreignRepo, 'sub');
      const foreignLocal = path.join(foreignRepo, '.gemini', 'skills', 'gstack');
      fs.mkdirSync(foreignNested, { recursive: true });
      fs.mkdirSync(path.join(foreignLocal, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(foreignLocal, 'lib'), { recursive: true });
      fs.symlinkSync('/usr', path.join(foreignRepo, '.git'));
      for (const shell of ['bash', '/bin/sh'] as const) {
        const rForeign = spawnSync(shell, ['-uc', `${prelude}\necho "ROOT=$GSTACK_ROOT"`], {
          cwd: foreignNested,
          env: { PATH: '/usr/bin:/bin', HOME: home },
          encoding: 'utf8',
          timeout: 5_000,
        });
        expect(rForeign.status, `${shell}: ${rForeign.stderr}`).toBe(0);
        expect(rForeign.stdout.trim(), `${shell} foreign .git`).toBe(`ROOT=${globalRoot}`);

        const rForeignStart = spawnSync(shell, ['-uc', `${startLookup}\necho "ROOT=$GSTACK_ROOT"`], {
          cwd: foreignNested,
          env: { PATH: '/usr/bin:/bin', HOME: home },
          encoding: 'utf8',
          timeout: 5_000,
        });
        expect(rForeignStart.status, `${shell}: ${rForeignStart.stderr}`).toBe(0);
        expect(rForeignStart.stdout.trim(), `${shell} foreign start .git`).toBe(`ROOT=${globalRoot}`);
      }
    }

    // Outside any git repo with no global install fails with 'gstack: no install found' (ignoring planted ancestor)
    const emptyHome = path.join(work, 'empty-home');
    const outsideDir = path.join(shared, 'non-repo');
    fs.mkdirSync(emptyHome, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    for (const shell of ['bash', '/bin/sh'] as const) {
      const rMissing = spawnSync(shell, ['-uc', `${prelude}\necho "ROOT=$GSTACK_ROOT"`], {
        cwd: outsideDir,
        env: { PATH: '/usr/bin:/bin', HOME: emptyHome },
        encoding: 'utf8',
        timeout: 5_000,
      });
      expect(rMissing.status, shell).not.toBe(0);
      expect(rMissing.stderr, shell).toContain('gstack: no install found');
    }
  });

  test.skipIf(IS_WIN32)('gstack-outside-voice --show works without --out and cleans up its private temp dir', () => {
    const work = fs.mkdtempSync(path.join(TEMP, 'ov-show-'));
    const scratchTmp = path.join(work, 'tmp');
    const fakeBin = path.join(work, 'bin');
    const state = makeCleanState();
    fs.mkdirSync(scratchTmp, { recursive: true });
    fs.mkdirSync(fakeBin, { recursive: true });
    const promptPath = path.join(work, 'prompt.md');
    fs.writeFileSync(promptPath, 'Review this diff.\n', 'utf8');
    fs.writeFileSync(
      path.join(fakeBin, 'codex'),
      '#!/usr/bin/env bash\nwhile [ "$#" -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; *) shift ;; esac; done\nprintf "No concrete bugs found.\nRecommendation: approve because the diff is clean.\nVERDICT: CLEAN\n" > "$out"\n',
      { mode: 0o755 },
    );
    const ovBin = path.join(ROOT, 'bin', 'gstack-outside-voice');
    const res = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), ovBin, 'run', '--runner', 'codex-cli', '--pass', 'edge-case', '--gate', 'review', '--show', '--prompt', promptPath],
      {
        cwd: work,
        env: cleanEnv({
          PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          TMPDIR: scratchTmp,
          HOME: state,
          GSTACK_STATE_ROOT: state,
          GSTACK_CODEX_NO_SANDBOX: '1',
        }),
        encoding: 'utf8',
        timeout: 20_000,
      },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('OUTSIDE_STATUS: completed');
    expect(res.stdout).toContain('VERDICT: CLEAN');
    expect(fs.readdirSync(scratchTmp).filter(n => n.startsWith('gstack-outside-'))).toEqual([]);

    // Omitting both --out and --show still fails with exit 2
    const bad = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), ovBin, 'run', '--runner', 'codex-cli', '--pass', 'edge-case', '--gate', 'review', '--prompt', promptPath],
      { cwd: work, env: cleanEnv({ HOME: state, GSTACK_STATE_ROOT: state }), encoding: 'utf8', timeout: 10_000 },
    );
    expect(bad.status).toBe(2);

    // --show --json without --out is rejected so JSON never returns a deleted temp path
    const badJson = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), ovBin, 'run', '--runner', 'codex-cli', '--pass', 'edge-case', '--gate', 'review', '--show', '--json', '--prompt', promptPath],
      { cwd: work, env: cleanEnv({ HOME: state, GSTACK_STATE_ROOT: state }), encoding: 'utf8', timeout: 10_000 },
    );
    expect(badJson.status).toBe(2);
    expect(badJson.stderr).toContain('--json needs --out');

    // Explicit empty, trailing, flag-like, or equals-style --out must fail exit 2 even when --show is set
    for (const badOutArgs of [
      ['run', '--runner', 'codex-cli', '--pass', 'edge-case', '--gate', 'review', '--show', '--prompt', promptPath, '--out', ''],
      ['run', '--runner', 'codex-cli', '--pass', 'edge-case', '--gate', 'review', '--show', '--prompt', promptPath, '--out'],
      ['run', '--runner', 'codex-cli', '--pass', 'edge-case', '--gate', 'review', '--out', '--show', '--prompt', promptPath],
      ['run', '--runner', 'codex-cli', '--pass', 'edge-case', '--gate', 'review', '--show', '--prompt', promptPath, '--out='],
    ]) {
      const rBadOut = spawnSync(process.execPath, [...bunIsolationArgs(), ovBin, ...badOutArgs], {
        cwd: work,
        env: cleanEnv({ PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`, HOME: state, GSTACK_STATE_ROOT: state }),
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(rBadOut.status, badOutArgs.join(' ')).toBe(2);
      expect(rBadOut.stderr, badOutArgs.join(' ')).toContain('--out needs a file path');
    }
  });

  test.skipIf(IS_WIN32)('gstack-review-log auto-fills UTC timestamp and short commit when omitted in a git repo', () => {
    const { repo } = initRepo('revlog-defaults-');
    const state = fs.mkdtempSync(path.join(TEMP, 'revlog-state-'));
    const reviewLogBin = path.join(ROOT, 'bin', 'gstack-review-log');
    const logEnv = cleanEnv({ HOME: state, GSTACK_STATE_ROOT: state, GSTACK_SESSION_KIND: 'unattended' });
    const runLog = (args: string[], cwd = repo) =>
      spawnSync('bash', [reviewLogBin, ...args], { cwd, env: logEnv, encoding: 'utf8', timeout: 15_000 });

    const beforeMs = Date.now();
    const tok = runLog(['--start', 'edge-case-audit']);
    expect(tok.status, tok.stderr).toBe(0);
    const fin = runLog([
      '{"skill":"edge-case-audit","status":"clean","source":"in-host","completed":true,"converged":true}',
      '--finish',
      tok.stdout.trim(),
    ]);
    expect(fin.status, fin.stderr).toBe(0);

    const projectsDir = path.join(state, 'projects');
    const slugDir = fs.readdirSync(projectsDir)[0]!;
    const rows = fs.readFileSync(path.join(projectsDir, slugDir, 'feature-reviews.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    expect(rows).toHaveLength(1);
    const expectedShort = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    expect(rows[0].timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(rows[0].timestamp)).toBeGreaterThanOrEqual(beforeMs);
    expect(rows[0].commit).toBe(expectedShort);
    expect(rows[0].review_binding.state).toBe('verified');

    // Invoking bin/gstack-review-log through a symlinked bin dir with a decoy sibling lib/ must resolve the real repo lib via pwd -P
    const decoy = fs.mkdtempSync(path.join(TEMP, 'revlog-symlink-'));
    fs.mkdirSync(path.join(decoy, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(decoy, 'lib', 'review-evidence.ts'), 'throw new Error("DECOY LIB LOADED");\n', 'utf8');
    fs.symlinkSync(path.join(ROOT, 'bin'), path.join(decoy, 'bin'));
    const symTok = spawnSync('bash', [path.join(decoy, 'bin', 'gstack-review-log'), '--start', 'review'], {
      cwd: repo,
      env: logEnv,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(symTok.status, symTok.stderr).toBe(0);
    const symFin = spawnSync('bash', [
      path.join(decoy, 'bin', 'gstack-review-log'),
      '{"skill":"review","status":"clean","completed":true,"converged":true}',
      '--finish',
      symTok.stdout.trim(),
    ], {
      cwd: repo,
      env: logEnv,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(symFin.status, symFin.stderr).toBe(0);
    expect(symFin.stderr).not.toContain('DECOY LIB LOADED');
  });

  test.skipIf(IS_WIN32)('gstack-outside-voice --append-diff resolves origin/<base>, origin/HEAD, and explicit revisions safely', () => {
    const { root, upstream } = initRepo('ov-append-origin-');
    const state = makeCleanState();
    spawnSync('git', ['checkout', '-qb', 'feature'], { cwd: upstream, encoding: 'utf8', timeout: 10_000 });
    fs.writeFileSync(path.join(upstream, 'feat.ts'), 'export const onlyOnFeature = 1;\n', 'utf8');
    spawnSync('git', ['add', '.'], { cwd: upstream, encoding: 'utf8', timeout: 10_000 });
    spawnSync('git', ['commit', '-qm', 'feat'], { cwd: upstream, encoding: 'utf8', timeout: 10_000 });

    const singleClone = path.join(root, 'single-clone');
    const cl = spawnSync('git', ['clone', '-q', '--single-branch', '--branch', 'feature', upstream, singleClone], {
      cwd: root,
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(cl.status, cl.stderr).toBe(0);
    const refreshed = spawnSync(process.execPath, [...bunIsolationArgs(), PRECISION_BIN, 'base-refresh', 'main'], {
      cwd: singleClone,
      env: cleanEnv({ HOME: state, GSTACK_STATE_ROOT: state, GSTACK_OFFLINE: '0' }),
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(refreshed.status, refreshed.stderr).toBe(0);

    const fakeBin = path.join(root, 'bin');
    const scratchTmp = path.join(root, 'tmp');
    const sinkPath = path.join(root, 'prompt-sent.txt');
    const promptPath = path.join(root, 'prompt.md');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(scratchTmp, { recursive: true });
    fs.writeFileSync(promptPath, 'Structured review prompt.\n', 'utf8');
    fs.writeFileSync(
      path.join(fakeBin, 'codex'),
      '#!/usr/bin/env bash\ncat > "$PROMPT_SINK"\nwhile [ "$#" -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; *) shift ;; esac; done\nprintf "No issues.\nVERDICT: CLEAN\n" > "$out"\n',
      { mode: 0o755 },
    );

    const ovBin = path.join(ROOT, 'bin', 'gstack-outside-voice');
    const runOv = (appendBase: string, extraEnv: Record<string, string> = {}) =>
      spawnSync(
        process.execPath,
        [...bunIsolationArgs(), ovBin, 'run', '--runner', 'codex-cli', '--pass', 'structured', '--gate', 'structured', '--show', '--append-diff', appendBase, '--prompt', promptPath],
        {
          cwd: singleClone,
          env: cleanEnv({
            PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
            TMPDIR: scratchTmp,
            HOME: state,
            GSTACK_STATE_ROOT: state,
            GSTACK_CODEX_NO_SANDBOX: '1',
            PROMPT_SINK: sinkPath,
            ...extraEnv,
          }),
          encoding: 'utf8',
          timeout: 20_000,
        },
      );

    const res = runOv('main');
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('OUTSIDE_STATUS: completed');
    expect(fs.readFileSync(sinkPath, 'utf8')).toContain('+export const onlyOnFeature = 1;');
    expect(fs.readdirSync(scratchTmp).filter(n => n.startsWith('gstack-outside-'))).toEqual([]);

    // origin/HEAD pointing at checked-out PR branch resolves origin/main instead of self-comparing
    spawnSync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/feature'], { cwd: singleClone, encoding: 'utf8', timeout: 10_000 });
    const ohRes = runOv('origin/HEAD', { GSTACK_OFFLINE: '1' });
    expect(ohRes.status, ohRes.stderr).toBe(0);
    expect(fs.readFileSync(sinkPath, 'utf8')).toContain('+export const onlyOnFeature = 1;');

    // Explicit Git revisions (HEAD, HEAD~1, commit SHA) must NOT resolve through refs/remotes/origin/HEAD
    const headSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: singleClone, encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    const parentSha = spawnSync('git', ['rev-parse', 'HEAD~1'], { cwd: singleClone, encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    spawnSync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], { cwd: singleClone, encoding: 'utf8', timeout: 10_000 });
    expect(resolveBaseBranchMergeBase(singleClone, 'HEAD').mergeBaseSha).toBe(headSha);
    expect(resolveBaseBranchMergeBase(singleClone, 'HEAD~1').mergeBaseSha).toBe(parentSha);
    expect(resolveBaseBranchMergeBase(singleClone, parentSha).mergeBaseSha).toBe(parentSha);

    const headRes = runOv('HEAD');
    expect(headRes.status, headRes.stderr).toBe(0);
    expect(fs.readFileSync(sinkPath, 'utf8')).not.toContain('+export const onlyOnFeature = 1;');
  });

  test.skipIf(IS_WIN32)('gstack-outside-voice --show without --out leaves no temp dir after SIGTERM or SIGINT during active run', async () => {
    const ovBin = path.join(ROOT, 'bin', 'gstack-outside-voice');
    for (const sig of ['SIGTERM', 'SIGINT'] as const) {
      const work = fs.mkdtempSync(path.join(TEMP, `ov-sig-${sig.toLowerCase()}-`));
      const scratchTmp = path.join(work, 'tmp');
      const fakeBin = path.join(work, 'bin');
      const readyFile = path.join(work, 'ready');
      const promptPath = path.join(work, 'prompt.md');
      const state = makeCleanState();
      fs.mkdirSync(scratchTmp, { recursive: true });
      fs.mkdirSync(fakeBin, { recursive: true });
      fs.writeFileSync(promptPath, 'Review this diff.\n', 'utf8');
      fs.writeFileSync(
        path.join(fakeBin, 'codex'),
        `#!/usr/bin/env bash\ntouch "${readyFile}"\nexec sleep 30\n`,
        { mode: 0o755 },
      );

      const child = spawn(
        process.execPath,
        [...bunIsolationArgs(), ovBin, 'run', '--runner', 'codex-cli', '--pass', 'edge-case', '--gate', 'review', '--show', '--prompt', promptPath],
        {
          cwd: work,
          env: cleanEnv({
            PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
            TMPDIR: scratchTmp,
            HOME: state,
            GSTACK_STATE_ROOT: state,
            GSTACK_CODEX_NO_SANDBOX: '1',
          }),
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      let stdout = '';
      child.stdout?.on('data', (d) => { stdout += String(d); });

      const deadline = Date.now() + 10_000;
      while (!fs.existsSync(readyFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(fs.existsSync(readyFile)).toBe(true);
      child.kill(sig);

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`timed out waiting after ${sig}`)); }, 10_000);
        child.once('exit', (code) => { clearTimeout(timer); resolve(code); });
      });
      expect(exitCode).not.toBe(0);
      expect(stdout).toContain('OUTSIDE_STATUS: cancelled');
      expect(fs.readdirSync(scratchTmp).filter(n => n.startsWith('gstack-outside-'))).toEqual([]);
    }
  }, 30_000);
});
