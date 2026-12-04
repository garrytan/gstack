/**
 * operational_learnings config toggle (#5041): on | off, default on.
 *
 * When set to off:
 *  1. Runtime writes: bin/gstack-learnings-log skips operational and automatic
 *     (non-user-stated) writes cleanly (exit 0, no projects/<slug> dir or
 *     learnings.jsonl created) while keeping explicit /learn user-stated
 *     non-operational writes working; bin/gstack-codex-probe's hang logger
 *     writes nothing; bin/gstack-skill-start emits the operational-learnings-off
 *     instruction block.
 *  2. Generated docs: --operational-learnings=off omits
 *     "## Operational Self-Improvement", "## Capture Learnings"
 *     ({{LEARNINGS_LOG}}), calibration learning nudges, and plan-discrepancy
 *     learnings logging from generated skills and references/preamble-full.md.
 *  3. Persistence across setup and /gstack-upgrade: every installed-skill render
 *     passes --operational-learnings=off, ./setup serves the stripped Claude
 *     render (and removes it when switched back to on), and gstack-upgrade
 *     preserves operational_learnings: off and the stripped render.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runGeneration } from '../scripts/gen-skill-docs';
import { selectModules } from '../scripts/modules';
import { generateConfidenceCalibration } from '../scripts/resolvers/confidence';
import { generateLearningsLog } from '../scripts/resolvers/learnings';
import { generatePlanCompletionAuditReview } from '../scripts/resolvers/plan-gates';
import { generatePreamble } from '../scripts/resolvers/preamble';
import { generateCompletionStatus } from '../scripts/resolvers/preamble/generate-completion-status';
import { HOST_PATHS, type TemplateContext } from '../scripts/resolvers/types';
import { config, defaultRender, failableBun, fakeDetect, record, setup } from './helpers/claude-overlay-fixture';
import { ROOT as INSTALL_ROOT, cleanupFixtures, cleanupSeed, makeFixture, makeSource, put } from './helpers/install-fixture';
import { runBin } from './helpers/run-bin';
import { readSkillEffective } from './helpers/skill-startup';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN_CONFIG = path.join(ROOT, 'bin', 'gstack-config');
const BIN_LEARN_LOG = path.join(ROOT, 'bin', 'gstack-learnings-log');
const BIN_SKILL_START = path.join(ROOT, 'bin', 'gstack-skill-start');
const BIN_CODEX_PROBE = path.join(ROOT, 'bin', 'gstack-codex-probe');

const OP_HEADING = '## Operational Self-Improvement';
const CAPTURE_HEADING = '## Capture Learnings';

function makeCtx(operationalLearnings?: boolean, skillName = 'review'): TemplateContext {
  return {
    skillName,
    tmplPath: `${skillName}/SKILL.md.tmpl`,
    host: 'claude',
    paths: HOST_PATHS.claude,
    preambleTier: 3,
    operationalLearnings,
  };
}

describe('operational_learnings resolver unit checks', () => {
  test('default (undefined or true) emits Operational Self-Improvement byte-identically', () => {
    const undefOut = generateCompletionStatus(makeCtx(undefined));
    const trueOut = generateCompletionStatus(makeCtx(true));
    expect(undefOut).toBe(trueOut);
    expect(undefOut).toContain(OP_HEADING);
    expect(undefOut).toContain('gstack-learnings-log');
  });

  test('operationalLearnings=false omits Operational Self-Improvement while preserving completion, telemetry, and footer', () => {
    const offOut = generateCompletionStatus(makeCtx(false));
    expect(offOut).not.toContain(OP_HEADING);
    expect(offOut).not.toContain('gstack-learnings-log');
    expect(offOut).toContain('## Completion Status Protocol');
    expect(offOut).toContain('## Telemetry (run last)');
    expect(offOut).toContain('## Plan Status Footer');

    const fullPreambleOff = generatePreamble(makeCtx(false));
    expect(fullPreambleOff).not.toContain(OP_HEADING);
    expect(fullPreambleOff).toContain('## Telemetry (run last)');
  });

  test('operationalLearnings=false suppresses {{LEARNINGS_LOG}}, calibration learning nudge, and plan-discrepancy learnings logging', () => {
    expect(generateLearningsLog(makeCtx(true))).toContain(CAPTURE_HEADING);
    expect(generateLearningsLog(makeCtx(false))).toBe('');

    expect(generateConfidenceCalibration(makeCtx(true, 'review'))).toContain('Calibration learning');
    expect(generateConfidenceCalibration(makeCtx(false, 'review'))).not.toContain('Calibration learning');
    expect(generateConfidenceCalibration(makeCtx(true, 'plan-eng-review'))).toContain('Calibration learning');
    expect(generateConfidenceCalibration(makeCtx(false, 'plan-eng-review'))).not.toContain('Calibration learning');

    expect(generatePlanCompletionAuditReview(makeCtx(true, 'review'))).toContain('### Learnings Logging');
    expect(generatePlanCompletionAuditReview(makeCtx(false, 'review'))).not.toContain('### Learnings Logging');
  });
});

describe('gen-skill-docs --operational-learnings=off', () => {
  let tmp: string;
  let skills: string[];

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-op-learn-gen-'));
    const fullMod = selectModules({ loadout: 'full' });
    const on = await runGeneration({ host: 'claude', outputRoot: path.join(tmp, 'on'), contentLinkRoot: null });
    const off = await runGeneration({ host: 'claude', outputRoot: path.join(tmp, 'off'), contentLinkRoot: null, operationalLearnings: false });
    const fullOff = await runGeneration({ host: 'claude', outputRoot: path.join(tmp, 'full-off'), contentLinkRoot: null, modules: fullMod, operationalLearnings: false });
    expect(on.exitCode).toBe(0);
    expect(off.exitCode).toBe(0);
    expect(fullOff.exitCode).toBe(0);
    skills = on.artifacts.filter(a => a.kind === 'skill').map(a => a.relativePath);
  });

  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

  test('default output stays byte-identical to committed SKILL.md and references/preamble-full.md', () => {
    for (const rel of skills) expect(read(path.join(tmp, 'on'), rel), rel).toBe(read(ROOT, rel));
    expect(read(path.join(tmp, 'on'), 'references/preamble-full.md')).toBe(read(ROOT, 'references/preamble-full.md'));
  });

  test('operationalLearnings=false strips Operational Self-Improvement and Capture Learnings from full reference, full loadout, and sections', () => {
    const refOff = read(path.join(tmp, 'off'), 'references/preamble-full.md');
    expect(refOff).not.toContain(OP_HEADING);
    expect(refOff).not.toContain('gstack-learnings-log');
    expect(refOff).toContain('## Telemetry (run last)');

    const reviewWfOff = read(path.join(tmp, 'off'), 'review/sections/full-workflow.md');
    expect(reviewWfOff).not.toContain(CAPTURE_HEADING);
    expect(reviewWfOff).not.toContain('Calibration learning');
    expect(reviewWfOff).not.toContain('gstack-learnings-log');

    const reviewPlanOff = read(path.join(tmp, 'off'), 'review/sections/plan-completion.md');
    expect(reviewPlanOff).not.toContain('### Learnings Logging');
    expect(reviewPlanOff).not.toContain('gstack-learnings-log');

    const fullReviewEff = readSkillEffective(path.join(tmp, 'full-off', 'review/SKILL.md'));
    expect(fullReviewEff).not.toContain(OP_HEADING);
    expect(fullReviewEff).toContain('## Telemetry (run last)');
  });

  test('CLI flag --operational-learnings=off works and unknown value is refused', () => {
    const cli = (...args: string[]) => spawnSync('bun', ['run', 'scripts/gen-skill-docs.ts', '--host', 'claude', ...args], {
      cwd: ROOT, encoding: 'utf8', timeout: 120_000,
    });
    const out = path.join(tmp, 'cli');
    const ok = cli('--out-dir', out, '--operational-learnings=off');
    expect(ok.status, ok.stderr).toBe(0);
    expect(read(out, 'references/preamble-full.md')).not.toContain(OP_HEADING);
    const bad = cli('--out-dir', path.join(tmp, 'bad'), '--operational-learnings=maybe');
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain("Unknown operational learnings mode: maybe. Use 'on' or 'off'.");
  });
});

describe.skipIf(process.platform === 'win32')('gstack-config operational_learnings + runtime guards', () => {
  let tmpHome: string;
  let tmpCwd: string;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-op-learn-cfg-'));
    tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-op-learn-cwd-'));
  });

  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  function runCfg(args: string[], env: Record<string, string | undefined> = { GSTACK_SETUP_RUNNING: undefined }) {
    return runBin(BIN_CONFIG, args, { gstackHome: tmpHome, cwd: ROOT, trim: true, env });
  }

  function runLearnLog(payload: string) {
    return spawnSync(BIN_LEARN_LOG, [payload], {
      cwd: tmpCwd,
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, HOME: tmpHome, GSTACK_HOME: tmpHome, GSTACK_STATE_ROOT: tmpHome },
    });
  }

  test('defaults to on in get, defaults, and list; accepts off and on; unknown warns and stores on', () => {
    expect(runCfg(['get', 'operational_learnings']).stdout).toBe('on');
    expect(runCfg(['defaults']).stdout).toMatch(/operational_learnings:\s+on$/m);
    expect(runCfg(['list']).stdout).toMatch(/operational_learnings:\s+on \(default\)$/m);

    const setOff = runCfg(['set', 'operational_learnings', 'off']);
    expect(setOff.status).toBe(0);
    expect(setOff.stdout).toContain('operational_learnings=off');
    expect(setOff.stdout).toContain('./setup --refresh-registered');
    expect(runCfg(['get', 'operational_learnings']).stdout).toBe('off');
    expect(runCfg(['list']).stdout).toMatch(/operational_learnings:\s+off \(set\)$/m);

    const insideSetup = runCfg(['set', 'operational_learnings', 'off'], { GSTACK_SETUP_RUNNING: '1' });
    expect(insideSetup.status).toBe(0);
    expect(insideSetup.stdout).toBe('');

    const bad = runCfg(['set', 'operational_learnings', 'nope']);
    expect(bad.status).toBe(0);
    expect(bad.stderr).toContain("operational_learnings 'nope' not recognized. Valid values: on, off. Using on.");
    expect(runCfg(['get', 'operational_learnings']).stdout).toBe('on');

    const cfgFile = fs.readFileSync(path.join(tmpHome, 'config.yaml'), 'utf8');
    expect(cfgFile).toContain('# operational_learnings: on');
  });

  test('gstack-learnings-log respects operational_learnings=off without creating projects/ or learnings.jsonl', () => {
    expect(runCfg(['set', 'operational_learnings', 'off']).status).toBe(0);

    // 1. Operational + observed learning -> skipped, exit 0, zero filesystem writes
    const opObs = runLearnLog('{"skill":"qa","type":"operational","key":"k1","insight":"observed quirk","confidence":8,"source":"observed"}');
    expect(opObs.status, opObs.stderr).toBe(0);
    expect(opObs.stderr).toContain('operational_learnings=off');
    expect(fs.existsSync(path.join(tmpHome, 'projects'))).toBe(false);

    // 2. Non-operational + observed learning (automatic Capture Learnings) -> skipped
    const pitObs = runLearnLog('{"skill":"review","type":"pitfall","key":"k2","insight":"auto pitfall","confidence":8,"source":"observed"}');
    expect(pitObs.status, pitObs.stderr).toBe(0);
    expect(fs.existsSync(path.join(tmpHome, 'projects'))).toBe(false);

    // 3. Operational + user-stated -> still skipped because operational_learnings is off
    const opUser = runLearnLog('{"skill":"learn","type":"operational","key":"k3","insight":"op note","confidence":9,"source":"user-stated"}');
    expect(opUser.status, opUser.stderr).toBe(0);
    expect(fs.existsSync(path.join(tmpHome, 'projects'))).toBe(false);

    // 3b. Non-/learn skill logging a user-stated preference (e.g. /review Capture Learnings) -> skipped
    const reviewPref = runLearnLog('{"skill":"review","type":"preference","key":"k3b","insight":"auto review pref","confidence":10,"source":"user-stated"}');
    expect(reviewPref.status, reviewPref.stderr).toBe(0);
    expect(reviewPref.stderr).toContain('operational_learnings=off');
    expect(fs.existsSync(path.join(tmpHome, 'projects'))).toBe(false);

    // 4. Explicit /learn user-stated preference -> still allowed
    const userPref = runLearnLog('{"skill":"learn","type":"preference","key":"k4","insight":"prefer bun","confidence":10,"source":"user-stated"}');
    expect(userPref.status, userPref.stderr).toBe(0);
    const projects = fs.readdirSync(path.join(tmpHome, 'projects'));
    expect(projects.length).toBe(1);
    const lines = fs.readFileSync(path.join(tmpHome, 'projects', projects[0]!, 'learnings.jsonl'), 'utf8').trim().split('\n');
    expect(lines.length).toBe(1);
    expect(JSON.parse(lines[0]!).key).toBe('k4');

    // 5. Switching back to on allows operational writes again
    expect(runCfg(['set', 'operational_learnings', 'on']).status).toBe(0);
    const opOn = runLearnLog('{"skill":"qa","type":"operational","key":"k5","insight":"allowed now","confidence":8,"source":"observed"}');
    expect(opOn.status, opOn.stderr).toBe(0);
    const linesAfter = fs.readFileSync(path.join(tmpHome, 'projects', projects[0]!, 'learnings.jsonl'), 'utf8').trim().split('\n');
    expect(linesAfter.length).toBe(2);
    expect(JSON.parse(linesAfter[1]!).key).toBe('k5');
  });

  test('gstack-learnings-log and gstack-config normalize case/comments consistently and fail closed on invalid or unreadable config.yaml', () => {
    const cfgPath = path.join(tmpHome, 'config.yaml');
    // Hand-edited uppercase OFF normalizes consistently to off in both get and get --stored
    fs.writeFileSync(cfgPath, 'operational_learnings: OFF\n');
    expect(runCfg(['get', 'operational_learnings']).stdout).toBe('off');
    const storedOff = runCfg(['get', '--stored', 'operational_learnings']);
    expect(storedOff.status).toBe(0);
    expect(storedOff.stdout).toBe('off');
    const skippedUpper = runLearnLog('{"skill":"qa","type":"operational","key":"k-upper","insight":"blocked","confidence":8,"source":"observed"}');
    expect(skippedUpper.status, skippedUpper.stderr).toBe(0);
    expect(skippedUpper.stderr).toContain('operational_learnings=off');
    expect(fs.existsSync(path.join(tmpHome, 'projects'))).toBe(false);

    // Inline comment + mixed case On reads consistently as on in both get and get --stored
    fs.writeFileSync(cfgPath, 'operational_learnings: On # uncommented example\n');
    expect(runCfg(['get', 'operational_learnings']).stdout).toBe('on');
    const storedOn = runCfg(['get', '--stored', 'operational_learnings']);
    expect(storedOn.status).toBe(0);
    expect(storedOn.stdout).toBe('on');

    // Hand-edited false warns and fails closed to off in get, and skips in learnings-log
    fs.writeFileSync(cfgPath, 'operational_learnings: false\n');
    const getFalse = runCfg(['get', 'operational_learnings']);
    expect(getFalse.stdout).toBe('off');
    expect(getFalse.stderr).toContain("expected on or off");
    const skippedFalse = runLearnLog('{"skill":"review","type":"preference","key":"k-false","insight":"blocked","confidence":9,"source":"user-stated"}');
    expect(skippedFalse.status, skippedFalse.stderr).toBe(0);
    expect(skippedFalse.stderr).toContain('operational_learnings=unreadable');
    expect(fs.existsSync(path.join(tmpHome, 'projects'))).toBe(false);

    // Unreadable config.yaml fails closed (skipped on Windows or root where chmod 000 stays readable)
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      fs.writeFileSync(cfgPath, 'operational_learnings: off\n');
      fs.chmodSync(cfgPath, 0o000);
      try {
        const storedUnreadable = runCfg(['get', '--stored', 'operational_learnings']);
        expect(storedUnreadable.status).toBe(2);
        expect(storedUnreadable.stdout).toBe('unreadable');
        const skippedUnreadable = runLearnLog('{"skill":"qa","type":"operational","key":"k-unreadable","insight":"blocked","confidence":8,"source":"observed"}');
        expect(skippedUnreadable.status, skippedUnreadable.stderr).toBe(0);
        expect(skippedUnreadable.stderr).toContain('operational_learnings=unreadable');
        expect(fs.existsSync(path.join(tmpHome, 'projects'))).toBe(false);
      } finally {
        fs.chmodSync(cfgPath, 0o600);
      }
    }
  });

  test('gstack-codex-probe hang logger skips ~/.gstack writes when operational_learnings=off', () => {
    expect(runCfg(['set', 'operational_learnings', 'off']).status).toBe(0);
    const fakeInstall = path.join(tmpHome, '.claude', 'skills', 'gstack');
    fs.mkdirSync(path.join(fakeInstall, 'bin'), { recursive: true });
    for (const f of ['gstack-learnings-log', 'gstack-config', 'gstack-slug', 'gstack-state-root.sh', 'gstack-remote-identity.sh', 'gstack-lock.sh']) {
      fs.symlinkSync(path.join(ROOT, 'bin', f), path.join(fakeInstall, 'bin', f));
    }
    fs.symlinkSync(path.join(ROOT, 'lib'), path.join(fakeInstall, 'lib'));
    const r = spawnSync('bash', ['-c', `source "$1" && _gstack_codex_log_hang review 1024`, '_', BIN_CODEX_PROBE], {
      cwd: tmpCwd,
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, HOME: tmpHome, GSTACK_HOME: tmpHome, GSTACK_STATE_ROOT: tmpHome },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(path.join(tmpHome, 'projects'))).toBe(false);
  });

  test('gstack-skill-start emits operational-learnings-off block only when off', () => {
    const runStart = () => spawnSync(BIN_SKILL_START, ['--skill', 'review'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        HOME: tmpHome,
        GSTACK_HOME: tmpHome,
        GSTACK_STATE_ROOT: tmpHome,
        GSTACK_SESSION_KIND: 'interactive',
      },
    });
    expect(runCfg(['set', 'update_check', 'false']).status).toBe(0);
    const onOut = runStart();
    expect(onOut.status, onOut.stderr).toBe(0);
    expect(onOut.stdout).not.toContain('GSTACK_INSTRUCTION_BEGIN: operational-learnings-off');

    expect(runCfg(['set', 'operational_learnings', 'off']).status).toBe(0);
    const offOut = runStart();
    expect(offOut.status, offOut.stderr).toBe(0);
    expect(offOut.stdout).toContain('GSTACK_INSTRUCTION_BEGIN: operational-learnings-off');
    expect(offOut.stdout).toContain('OPERATIONAL_LEARNINGS is off');
  });

  test('every installed-skill render call site carries --operational-learnings=off', () => {
    const OP_ARG = '${_OP_LEARN_ARG:+"$_OP_LEARN_ARG"}';
    const GENERATOR = /(?:\bbun(?: --no-env-file --config=(?:\/dev\/null|"\$\{GSTACK_BUN_CONFIG:-\/dev\/null\}"))?|\bbun_cmd|_gstack_render_bun) run (?:gen:skill-docs(?::user)?|scripts\/gen-skill-docs\.ts) --[a-z]/;
    const renders = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n')
      .filter(line => GENERATOR.test(line) && !/^\s*(#|echo\b|log\b)/.test(line));
    for (const rel of ['setup', 'bin/gstack-render-claude.sh', 'bin/gstack-config', 'bin/gstack-relink']) {
      const lines = renders(rel);
      expect(lines.length, rel).toBeGreaterThanOrEqual(1);
      for (const line of lines) expect(line, `${rel}: ${line}`).toContain(OP_ARG);
    }
    const upgrade = fs.readFileSync(path.join(ROOT, 'bin/gstack-upgrade'), 'utf8');
    expect(upgrade).toContain('get operational_learnings');
    expect(upgrade).toContain('--operational-learnings=off');
  });

  test('standalone copied bin/ + lib/ fixtures from skill-e2e-bws and skill-e2e-learnings log operational learnings with no config.yaml', () => {
    const extractFixture = (relPath: string, anchor: string): { scripts: string[]; copiesLib: boolean } => {
      const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
      const idx = src.indexOf(anchor);
      expect(idx, `anchor ${anchor} in ${relPath}`).toBeGreaterThan(-1);
      const slice = src.slice(idx);
      const match = slice.match(/for\s*\(\s*const\s+script\s+of\s*\[([\s\S]*?)\]\s*\)/);
      expect(match, `bin script allowlist in ${relPath}`).not.toBeNull();
      return {
        scripts: [...match![1]!.matchAll(/['"]([^'"]+)['"]/g)].map(m => m[1]!),
        copiesLib: /fs\.cpSync\(path\.join\(ROOT,\s*['"]lib['"]\)/.test(slice),
      };
    };

    const payload = JSON.stringify({
      skill: 'qa',
      type: 'operational',
      key: 'esm-vm-modules-flag',
      insight: 'Pass --experimental-vm-modules when running ESM tests in this repo.',
      confidence: 8,
      source: 'observed',
    });

    const cases = [
      { relPath: 'test/skill-e2e-bws.test.ts', anchor: "testConcurrentIfSelected('operational-learning'", checkMissingConfig: true },
      { relPath: 'test/skill-e2e-learnings.test.ts', anchor: "describeIfSelected('Learnings E2E'", checkMissingConfig: false },
    ];

    for (const c of cases) {
      const { scripts, copiesLib } = extractFixture(c.relPath, c.anchor);
      expect(scripts, c.relPath).toContain('gstack-learnings-log');
      const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-op-learn-standalone-'));
      try {
        const gstackHome = path.join(fixtureDir, '.gstack-home');
        const git = (args: string[]) => spawnSync('git', args, { cwd: fixtureDir, encoding: 'utf8', timeout: 5000 });
        expect(git(['init', '-b', 'main']).status).toBe(0);
        expect(git(['config', 'user.email', 'test@test.com']).status).toBe(0);
        expect(git(['config', 'user.name', 'Test']).status).toBe(0);
        fs.writeFileSync(path.join(fixtureDir, 'app.ts'), 'console.log("hello");\n');
        expect(git(['add', '.']).status).toBe(0);
        expect(git(['commit', '-m', 'initial']).status).toBe(0);

        const binDir = path.join(fixtureDir, 'bin');
        fs.mkdirSync(binDir, { recursive: true });
        for (const script of scripts) {
          fs.copyFileSync(path.join(ROOT, 'bin', script), path.join(binDir, script));
          fs.chmodSync(path.join(binDir, script), 0o755);
        }
        if (copiesLib) {
          fs.cpSync(path.join(ROOT, 'lib'), path.join(fixtureDir, 'lib'), { recursive: true });
        }

        const env: NodeJS.ProcessEnv = { ...process.env, HOME: fixtureDir, GSTACK_HOME: gstackHome };
        delete env.GSTACK_STATE_ROOT;
        delete env.GSTACK_STATE_DIR;

        // No config.yaml exists yet: operational_learnings defaults to on, so the write must land.
        expect(fs.existsSync(path.join(gstackHome, 'config.yaml'))).toBe(false);
        const res = spawnSync(path.join(binDir, 'gstack-learnings-log'), [payload], {
          cwd: fixtureDir,
          encoding: 'utf8',
          timeout: 30_000,
          env,
        });
        expect(res.status, `${c.relPath}: ${res.stderr}`).toBe(0);
        expect(res.stderr, c.relPath).not.toContain('operational_learnings=unreadable');
        expect(res.stderr, c.relPath).not.toContain('skipped');

        const projectsDir = path.join(gstackHome, 'projects');
        expect(fs.existsSync(projectsDir), `${c.relPath} created projects dir`).toBe(true);
        const slugs = fs.readdirSync(projectsDir);
        expect(slugs.length, c.relPath).toBe(1);
        const raw = fs.readFileSync(path.join(projectsDir, slugs[0]!, 'learnings.jsonl'), 'utf8').trim();
        const entries = raw.split('\n').map(line => JSON.parse(line));
        expect(entries.some(e => e.type === 'operational' && e.key === 'esm-vm-modules-flag'), c.relPath).toBe(true);

        if (c.checkMissingConfig) {
          // Removing gstack-config beside gstack-learnings-log reproduces the fail-closed skip.
          fs.unlinkSync(path.join(binDir, 'gstack-config'));
          const missingHome = path.join(fixtureDir, '.gstack-home-missing-cfg');
          const missingEnv: NodeJS.ProcessEnv = { ...env, GSTACK_HOME: missingHome };
          const skipped = spawnSync(path.join(binDir, 'gstack-learnings-log'), [payload], {
            cwd: fixtureDir,
            encoding: 'utf8',
            timeout: 30_000,
            env: missingEnv,
          });
          expect(skipped.status, skipped.stderr).toBe(0);
          expect(skipped.stderr).toContain('operational_learnings=unreadable');
          expect(fs.existsSync(path.join(missingHome, 'projects'))).toBe(false);
        }
      } finally {
        fs.rmSync(fixtureDir, { recursive: true, force: true });
      }
    }
  });
});

test('every test/*.test.ts that hand-copies gstack-learnings-log into a temp binDir also copies gstack-config', () => {
  const testDir = path.join(ROOT, 'test');
  const checkedFiles = new Set<string>();
  const violations: string[] = [];

  for (const entry of fs.readdirSync(testDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.test.ts')) continue;
    const rel = `test/${entry.name}`;
    const src = fs.readFileSync(path.join(testDir, entry.name), 'utf8');
    if (!/(copyFileSync|symlinkSync)/.test(src)) continue;

    // Strip comments so prose notes about gstack-learnings-log never trigger false positives.
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

    // Pattern 1: an allowlist array literal containing gstack-learnings-log in a file that copies/symlinks bins.
    for (const m of code.matchAll(/\[[^\]]*['"](?:[^'"]*\/)?gstack-learnings-log['"][^\]]*\]/g)) {
      const items = [...m[0].matchAll(/['"]([^'"]+)['"]/g)].map(s => s[1]!);
      if (!items.some(item => /(?:^|\/)gstack-learnings-log$/.test(item))) continue;
      checkedFiles.add(rel);
      if (!items.some(item => /(?:^|\/)gstack-config$/.test(item))) {
        violations.push(`${rel}: allowlist copies gstack-learnings-log without gstack-config (${m[0].replace(/\s+/g, ' ')})`);
      }
    }

    // Pattern 2: a direct copyFileSync/symlinkSync call naming gstack-learnings-log.
    if (/(copyFileSync|symlinkSync)\([^\n]*['"](?:[^'"]*\/)?gstack-learnings-log['"]/.test(code)) {
      checkedFiles.add(rel);
      if (!/(copyFileSync|symlinkSync)\([^\n]*['"](?:[^'"]*\/)?gstack-config['"]/.test(code)) {
        violations.push(`${rel}: directly copies/symlinks gstack-learnings-log without copying/symlinking gstack-config`);
      }
    }
  }

  expect(checkedFiles.has('test/skill-e2e-bws.test.ts')).toBe(true);
  expect(checkedFiles.has('test/skill-e2e-learnings.test.ts')).toBe(true);
  expect(violations).toEqual([]);
});

describe.skipIf(process.platform === 'win32')('./setup with operational_learnings', () => {
  afterEach(cleanupFixtures);
  afterAll(cleanupSeed);

  test('off renders default install without Operational Self-Improvement / Capture Learnings and survives re-setup; on restores committed files', () => {
    const f = makeFixture();
    failableBun(f);
    const src = makeSource(f, path.join(f.home, '.claude/skills/gstack'));
    fakeDetect(src);

    expect(config(f, src, 'set', 'operational_learnings', 'off').status).toBe(0);
    const off = setup(f, src);
    expect(off.status, off.out).toBe(0);
    expect(off.out).toContain('and no operational learnings');
    expect(record(defaultRender(f))).toMatchObject({
      overlay: 'claude',
      source: 'default',
      gbrain: 'absent',
      render: 'user',
      operational_learnings: 'off',
    });
    const renderedReviewSkill = fs.readFileSync(path.join(defaultRender(f), 'review/SKILL.md'), 'utf8');
    const preambleMatch = renderedReviewSkill.match(/([^\s`"']+\/review\/sections\/preamble\.md)/);
    expect(preambleMatch, 'installed skill prints rendered preamble section path').not.toBeNull();
    const resolvedPreamble = preambleMatch![1]!.replace(/^~\//, f.home + '/');
    expect(resolvedPreamble).toBe(path.join(defaultRender(f), 'review/sections/preamble.md'));
    const renderedPreamble = fs.readFileSync(resolvedPreamble, 'utf8');
    const fullRefMatch = renderedPreamble.match(/Full:([^\s\n]+)/);
    expect(fullRefMatch, 'rendered preamble stub prints Full: preamble reference path').not.toBeNull();
    const resolvedFullRef = fullRefMatch![1]!.replace(/^~\//, f.home + '/');
    expect(resolvedFullRef).toBe(path.join(defaultRender(f), 'references/preamble-full.md'));
    const renderedRef = fs.readFileSync(resolvedFullRef, 'utf8');
    expect(renderedRef).not.toContain(OP_HEADING);
    const renderedReviewWf = fs.readFileSync(path.join(defaultRender(f), 'review/sections/full-workflow.md'), 'utf8');
    expect(renderedReviewWf).not.toContain(CAPTURE_HEADING);

    // Re-running ./setup (the path /gstack-upgrade invokes after fast-forwarding) keeps operational_learnings=off
    const rerun = setup(f, src);
    expect(rerun.status, rerun.out).toBe(0);
    expect(record(defaultRender(f))).toMatchObject({ operational_learnings: 'off', render: 'user' });
    expect(fs.readFileSync(path.join(defaultRender(f), 'references/preamble-full.md'), 'utf8')).not.toContain(OP_HEADING);

    // Switching back to on drops the render and serves the committed files again
    expect(config(f, src, 'set', 'operational_learnings', 'on').status).toBe(0);
    put(path.join(f.home, 'gbrain-mode'), 'fail');
    const on = setup(f, src);
    expect(on.status, on.out).toBe(0);
    expect(fs.existsSync(defaultRender(f))).toBe(false);
    expect(fs.existsSync(`${defaultRender(f)}.overlay`)).toBe(false);
    expect(fs.readFileSync(path.join(INSTALL_ROOT, 'references/preamble-full.md'), 'utf8')).toContain(OP_HEADING);
  }, 240_000);
});
