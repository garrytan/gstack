/**
 * Regression test for #5497: /gstack-ship Step 9 (and Step 11 / DRIVER) must document
 * the exact executable order that bin/gstack-review-dispatch and lib/branch-review-rounds.ts
 * accept:
 *   1. gstack-review-dispatch pass (creates pass-manifest.json)
 *   2. gstack-review-log --start <skill> (captures REVIEW_START / PASS_START)
 *   3. gstack-review-dispatch mark --manifest <pass-manifest.json> --log-start <key> --token <token>
 *   4. read diff / stage later stages (red-team, voices)
 * Taking --start before pass refuses with AMBIGUOUS_REVIEW_START; omitting mark --log-start
 * causes later stage calls on the same manifest to refuse with AMBIGUOUS_REVIEW_START.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { sectionTexts } from '../lib/review-brief';
import { between, compact, expectOrdered, expectTokens } from './helpers/prompt-structure';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN_DIR = path.join(ROOT, 'bin');
const IS_WIN = process.platform === 'win32';

const readRepo = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('/gstack-ship Step 9 & Step 11 dispatch-before-start ordering (#5497)', () => {
  // Value: protects=ship/sections/review-army.md, ship/sections/adversarial.md, ship/DRIVER.md,
  //   and Codex-rendered ship sections against regressing back to instructing --start before
  //   gstack-review-dispatch pass or omitting mark --log-start; fails_when=Step 9 item 2, Step 11,
  //   or DRIVER drops or reorders pass -> --start -> mark --log-start -> diff/stage;
  //   seam=ship/sections/{review-army,adversarial}.md(.tmpl) + ship/DRIVER.md(.tmpl)
  test('Step 9 Core checklist item 2 orders pass -> --start review -> mark --log-start -> git diff on Claude and Codex', () => {
    const claudeArmy = readRepo('ship/sections/review-army.md');
    const claudeItem2 = compact(between(claudeArmy, '### Core checklist', '2.5. **Gate scan.**'));

    expectOrdered(
      claudeItem2,
      [
        'gstack-ship-budget check',
        'gstack-review-dispatch pass --base <base> --out <dir> --pass <id>',
        'gstack-review-log --start review',
        'gstack-review-dispatch mark --manifest <dir>/pass-manifest.json --log-start pass:review --token "$REVIEW_START"',
        'run `git diff origin/<base>`',
      ],
      'ship/sections/review-army.md Step 9 item 2',
    );
    expectTokens(
      claudeItem2,
      [
        'AMBIGUOUS_REVIEW_START',
        'gstack-review-log --abort-start "$REVIEW_START"',
        'gstack-ship-budget release',
        '--reservation <id>',
      ],
      'ship/sections/review-army.md Step 9 item 2',
    );

    const claudeAdv = readRepo('ship/sections/adversarial.md');
    const claudeAdvIntro = compact(between(claudeAdv, /^/, '## Step 11: Adversarial review'));
    expectOrdered(
      claudeAdvIntro,
      [
        'gstack-ship-budget check',
        'gstack-ship-budget release',
        'run `pass --voices`',
        'BEFORE taking `--start adversarial-review`',
        'gstack-review-dispatch mark --manifest <pass-manifest.json> --log-start voices:adversarial-review --token <token>',
        'voices:adversarial-review#2',
        'voices:adversarial-review#3',
        'stage --stage voices',
        'AMBIGUOUS_REVIEW_START',
      ],
      'ship/sections/adversarial.md Step 11 lead instructions',
    );

    const budgetHandoff = compact(between(readRepo('ship/sections/budget-handoff.md'), '**Every boundary.**', '**verdict=stop.**'));
    expectOrdered(
      budgetHandoff,
      [
        'gstack-ship-budget check --run <id> --step 9 --next dispatch:specialist,red-team --reading "$READING"',
        'gstack-review-dispatch pass --base <base> --out "$PASS_DIR" --pass <id>',
        'gstack-review-log --start review --reservation "$RESERVATION_ID"',
        'gstack-review-dispatch mark --manifest "$PASS_DIR/pass-manifest.json" --log-start pass:review --token "$REVIEW_START"',
      ],
      'ship/sections/budget-handoff.md Every boundary',
    );
    expectOrdered(
      budgetHandoff,
      [
        '`check --step <n> --next dispatch:<roles>`',
        '`gstack-review-dispatch pass`',
        '`gstack-ship-budget release`',
        '`gstack-review-log --start <skill> --reservation <id>`',
        '`gstack-review-dispatch mark --manifest <dir>/pass-manifest.json --log-start <key> --token <token>`',
        'the reading `BEFORE`',
      ],
      'ship/sections/budget-handoff.md One program per review pass',
    );

    const driver = compact(between(readRepo('ship/DRIVER.md'), '**One program per pass.**', '## 1. Load: Step 0'));
    expectOrdered(
      driver,
      [
        '`gstack-review-dispatch pass`',
        '`gstack-review-log --start <skill>` once per row the step logs',
        '`mark --log-start`',
        '(3) `BEFORE`',
      ],
      'ship/DRIVER.md One program per pass',
    );

    // Verify Codex-host fresh render preserves the exact same ordering with rewritten paths.
    const tmpCodex = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-step9-codex-'));
    try {
      const gen = spawnSync(
        process.execPath,
        [...bunIsolationArgs(), 'run', 'scripts/gen-skill-docs.ts', '--host', 'codex', '--out-dir', tmpCodex],
        { cwd: ROOT, encoding: 'utf8', timeout: 120_000 },
      );
      expect(gen.status, gen.stderr).toBe(0);
      const codexArmy = fs.readFileSync(path.join(tmpCodex, '.agents/skills/gstack-ship/sections/review-army.md'), 'utf8');
      const codexItem2 = compact(between(codexArmy, '### Core checklist', '2.5. **Gate scan.**'));
      expectOrdered(
        codexItem2,
        [
          'gstack-ship-budget check',
          'gstack-review-dispatch pass --base <base> --out <dir> --pass <id>',
          'gstack-review-log --start review',
          'gstack-review-dispatch mark --manifest <dir>/pass-manifest.json --log-start pass:review --token "$REVIEW_START"',
          'run `git diff origin/<base>`',
        ],
        'codex ship/sections/review-army.md Step 9 item 2',
      );
      const codexAdv = fs.readFileSync(path.join(tmpCodex, '.agents/skills/gstack-ship/sections/adversarial.md'), 'utf8');
      expect(codexAdv).toContain('gstack-review-dispatch mark --manifest <pass-manifest.json> --log-start voices:adversarial-review --token <token>');
    } finally {
      fs.rmSync(tmpCodex, { recursive: true, force: true });
    }

    // Sanity check: reviewer brief cuts remain intact.
    const bodies = sectionTexts(ROOT);
    expect(Object.keys(bodies).sort()).toEqual(['fixtures', 'framing', 'native', 'outside', 'redTeam', 'specialist']);
  }, 120_000);
});

describe.skipIf(IS_WIN)('CLI contract backing Step 9 & Step 11 dispatch-before-start order (#5497)', () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
  });

  function setupFixtureRepo() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-5497-cli-'));
    roots.push(tmp);
    const stateRoot = path.join(tmp, 'state');
    const repo = path.join(tmp, 'repo');
    const origin = path.join(tmp, 'origin.git');
    const emptyGitConfig = path.join(tmp, 'gitconfig');
    fs.mkdirSync(stateRoot, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(emptyGitConfig, '');

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GSTACK_STATE_ROOT: stateRoot,
      GSTACK_NO_HOSTED_HISTORY: '1',
      GIT_CONFIG_GLOBAL: emptyGitConfig,
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const git = (cwd: string, args: string[]) => {
      const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 30_000 });
      expect(r.status, `git ${args.join(' ')} failed: ${r.stderr}`).toBe(0);
      return r.stdout.trim();
    };
    const runBin = (name: string, args: string[]) =>
      spawnSync(path.join(BIN_DIR, name), args, { cwd: repo, env, encoding: 'utf8', timeout: 60_000 });

    git(tmp, ['init', '--bare', '-q', origin]);
    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Fixture User']);
    git(repo, ['config', 'user.email', 'fixture@example.com']);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export const x = 1;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-qm', 'init']);
    git(repo, ['remote', 'add', 'origin', origin]);
    git(repo, ['push', '-q', '-u', 'origin', 'main']);
    git(repo, ['checkout', '-q', '-b', 'feat/order-check']);
    fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export const x = 2;\nexport function add(a: number, b: number) { return a + b; }\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-qm', 'feat: add helper']);

    return { tmp, stateRoot, repo, git, runBin };
  }

  // Value: protects=live bin/gstack-review-dispatch + bin/gstack-review-log contract matches the
  //   documented Step 9 & Step 11 sequence end to end; fails_when=taking --start before pass stops
  //   refusing, --abort-start fails to recover cleanly, or binding with mark --log-start fails to
  //   unblock subsequent stage calls; seam=bin/gstack-review-dispatch + bin/gstack-review-log +
  //   lib/branch-review-rounds.ts
  test('start-before-pass refuses AMBIGUOUS_REVIEW_START, --abort-start recovers, and pass -> start -> mark unblocks stage', () => {
    const { stateRoot, repo, git, runBin } = setupFixtureRepo();

    // 1. Negative control (#5497): taking --start review BEFORE pass refuses with AMBIGUOUS_REVIEW_START.
    const earlyStart = runBin('gstack-review-log', ['--start', 'review']);
    expect(earlyStart.status, earlyStart.stderr).toBe(0);
    const earlyToken = earlyStart.stdout.trim();
    expect(earlyToken).toMatch(/^[0-9a-f-]{36}$/i);

    const earlyOut = path.join(stateRoot, 'run-early', 'p1');
    const refusedPass = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', earlyOut, '--pass', 'p1', '--', '--gate-tagged', '0', '--depth-floor', 'full',
    ]);
    expect(refusedPass.status).toBe(3);
    expect(refusedPass.stdout + refusedPass.stderr).toContain('AMBIGUOUS_REVIEW_START');
    expect(fs.existsSync(path.join(earlyOut, 'pass-manifest.json'))).toBe(false);

    // 2. Clean zero-reader recovery via --abort-start (without consuming a round).
    const aborted = runBin('gstack-review-log', ['--abort-start', earlyToken]);
    expect(aborted.status, aborted.stderr).toBe(0);
    expect(aborted.stdout).toContain(`REVIEW_START_ABORTED: token=${earlyToken}`);
    expect(aborted.stdout).toContain('readers=0');

    // 3. Documented Step 9 order: pass FIRST (creates pass-manifest.json), THEN --start review.
    const passOut = path.join(stateRoot, 'run-ok', 'p1');
    const mfPath = path.join(passOut, 'pass-manifest.json');
    const okPass = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', passOut, '--pass', 'p1', '--', '--gate-tagged', '0', '--depth-floor', 'full',
    ]);
    expect(okPass.status, okPass.stderr).toBe(0);
    expect(okPass.stdout).toContain('REVIEW_PLAN:');
    expect(okPass.stdout).not.toContain('pr_rounds=1');
    expect(fs.existsSync(mfPath)).toBe(true);

    const step9Start = runBin('gstack-review-log', ['--start', 'review']);
    expect(step9Start.status, step9Start.stderr).toBe(0);
    const step9Token = step9Start.stdout.trim();

    // 4. Negative control for omitted mark --log-start: stage refuses with AMBIGUOUS_REVIEW_START.
    const unmarkedStage = runBin('gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'red-team']);
    expect(unmarkedStage.status).toBe(3);
    expect(unmarkedStage.stdout + unmarkedStage.stderr).toContain('AMBIGUOUS_REVIEW_START');

    // 5. Binding with mark --log-start pass:review clears the AMBIGUOUS_REVIEW_START gate.
    const markStep9 = runBin('gstack-review-dispatch', [
      'mark', '--manifest', mfPath, '--log-start', 'pass:review', '--token', step9Token,
    ]);
    expect(markStep9.status, markStep9.stderr).toBe(0);
    expect(markStep9.stdout).toContain(`LOG_START: pass:review token=${step9Token}`);

    const markedStage = runBin('gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'red-team']);
    expect(markedStage.stdout + markedStage.stderr).not.toContain('AMBIGUOUS_REVIEW_START');
    // Still fails only on specialist collection prerequisite, proving dispatch gate passed.
    expect(markedStage.status).toBe(1);
    expect(markedStage.stdout + markedStage.stderr).toContain('BRIEF_RENDER_FAILED');

    // 6. Finish Step 9 cleanly, then verify Step 11 voices ordering (unmarked refuses; marked succeeds).
    const shortHead = git(repo, ['rev-parse', '--short', 'HEAD']);
    const finishStep9 = runBin('gstack-review-log', [
      '--finish', step9Token,
      JSON.stringify({
        skill: 'review',
        timestamp: '2026-12-18T04:00:00Z',
        status: 'clean',
        issues_found: 0,
        critical: 0,
        informational: 0,
        quality_score: 10.0,
        specialists: { dispatched: true, findings: 0, critical: 0, informational: 0 },
        findings: [],
        commit: shortHead,
        via: 'ship',
        completed: true,
        converged: true,
        cycles: 0,
        pass: 1,
        review_scope: 'frozen',
        range_base: null,
      }),
    ]);
    expect(finishStep9.status, finishStep9.stderr).toBe(0);

    const voiceStart1 = runBin('gstack-review-log', ['--start', 'adversarial-review']);
    const voiceStart2 = runBin('gstack-review-log', ['--start', 'adversarial-review']);
    expect(voiceStart1.status, voiceStart1.stderr).toBe(0);
    expect(voiceStart2.status, voiceStart2.stderr).toBe(0);
    const vTok1 = voiceStart1.stdout.trim();
    const vTok2 = voiceStart2.stdout.trim();

    const unmarkedVoices = runBin('gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'voices']);
    expect(unmarkedVoices.status).toBe(3);
    expect(unmarkedVoices.stdout + unmarkedVoices.stderr).toContain('AMBIGUOUS_REVIEW_START');

    expect(runBin('gstack-review-dispatch', [
      'mark', '--manifest', mfPath, '--log-start', 'voices:adversarial-review', '--token', vTok1,
    ]).status).toBe(0);
    expect(runBin('gstack-review-dispatch', [
      'mark', '--manifest', mfPath, '--log-start', 'voices:adversarial-review#2', '--token', vTok2,
    ]).status).toBe(0);

    const markedVoices = runBin('gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'voices']);
    expect(markedVoices.status, markedVoices.stderr).toBe(0);
    expect(markedVoices.stdout).toContain('STAGE: voices rendered=2');
  }, 120_000);

  // Value: protects=standalone Step 11 pass --voices manifests obey the exact same dispatch-before-start
  //   and mark --log-start contract as reused Step 9 manifests; fails_when=taking --start adversarial-review
  //   before pass --voices stops refusing or standalone pass --voices -> --start -> mark fails to stage voices;
  //   seam=bin/gstack-review-dispatch (--voices) + bin/gstack-review-log
  test('standalone Step 11 pass --voices refuses early --start and stages voices after pass --voices -> --start -> mark', () => {
    // 1. Negative control: taking --start adversarial-review before pass --voices refuses AMBIGUOUS_REVIEW_START,
    //    zero-reader --abort-start recovers cleanly, and unsupported non-abortable skills still refuse.
    const bad = setupFixtureRepo();
    const earlyVoice = bad.runBin('gstack-review-log', ['--start', 'adversarial-review']);
    expect(earlyVoice.status, earlyVoice.stderr).toBe(0);
    const earlyVoiceToken = earlyVoice.stdout.trim();

    const earlyVoicesOut = path.join(bad.stateRoot, 'voices-early');
    const refusedVoicesPass = bad.runBin('gstack-review-dispatch', [
      'pass', '--voices', '--base', 'main', '--out', earlyVoicesOut, '--pass', 'p1-voices', '--', '--gate-tagged', '0', '--depth-floor', 'full',
    ]);
    expect(refusedVoicesPass.status).toBe(3);
    expect(refusedVoicesPass.stdout + refusedVoicesPass.stderr).toContain('AMBIGUOUS_REVIEW_START');
    expect(fs.existsSync(path.join(earlyVoicesOut, 'pass-manifest.json'))).toBe(false);

    const recoveredAbort = bad.runBin('gstack-review-log', ['--abort-start', earlyVoiceToken]);
    expect(recoveredAbort.status, recoveredAbort.stderr).toBe(0);
    expect(recoveredAbort.stdout).toContain('REVIEW_START_ABORTED:');

    const unblockedVoicesPass = bad.runBin('gstack-review-dispatch', [
      'pass', '--voices', '--base', 'main', '--out', earlyVoicesOut, '--pass', 'p1-voices', '--', '--gate-tagged', '0', '--depth-floor', 'full',
    ]);
    expect(unblockedVoicesPass.status, unblockedVoicesPass.stderr).toBe(0);
    expect(fs.existsSync(path.join(earlyVoicesOut, 'pass-manifest.json'))).toBe(true);

    // 2. Documented Step 11 standalone order: pass --voices -> --start adversarial-review -> mark --log-start -> stage.
    const ok = setupFixtureRepo();
    const voicesOut = path.join(ok.stateRoot, 'voices-ok');
    const voicesMf = path.join(voicesOut, 'pass-manifest.json');
    const okVoicesPass = ok.runBin('gstack-review-dispatch', [
      'pass', '--voices', '--base', 'main', '--out', voicesOut, '--pass', 'p1-voices', '--', '--gate-tagged', '0', '--depth-floor', 'full',
    ]);
    expect(okVoicesPass.status, okVoicesPass.stderr).toBe(0);
    expect(fs.existsSync(voicesMf)).toBe(true);

    const v1 = ok.runBin('gstack-review-log', ['--start', 'adversarial-review']);
    const v2 = ok.runBin('gstack-review-log', ['--start', 'adversarial-review']);
    expect(v1.status, v1.stderr).toBe(0);
    expect(v2.status, v2.stderr).toBe(0);

    const unmarked = ok.runBin('gstack-review-dispatch', ['stage', '--manifest', voicesMf, '--stage', 'voices']);
    expect(unmarked.status).toBe(3);
    expect(unmarked.stdout + unmarked.stderr).toContain('AMBIGUOUS_REVIEW_START');

    expect(ok.runBin('gstack-review-dispatch', [
      'mark', '--manifest', voicesMf, '--log-start', 'voices:adversarial-review', '--token', v1.stdout.trim(),
    ]).status).toBe(0);
    expect(ok.runBin('gstack-review-dispatch', [
      'mark', '--manifest', voicesMf, '--log-start', 'voices:adversarial-review#2', '--token', v2.stdout.trim(),
    ]).status).toBe(0);

    const staged = ok.runBin('gstack-review-dispatch', ['stage', '--manifest', voicesMf, '--stage', 'voices']);
    expect(staged.status, staged.stderr).toBe(0);
    expect(staged.stdout).toContain('STAGE: voices rendered=2');
  }, 120_000);
});
