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
import { outsideVoicePreflight } from '../scripts/resolvers/outside-voice';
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
