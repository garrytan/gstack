/**
 * Deterministic zero-loss replay and regression tests for:
 *   1. Pass-1 promotion of the targeted security reader (stage: 'specialists')
 *      so money/gate/auth/secret findings surface in parallel with specialist-batched
 *      before Round 2 and before PR_ROUND_CAP, while keeping NEXT: targeted and
 *      standalone --voices passes in stage: 'voices'.
 *   2. Opt-in Phase-2 early Draft PR push in ship/DRIVER.md and ship/sections/tests.md
 *      for repos with GitHub Actions without requiring Greptile or ship_lanes_from,
 *      while keeping default behavior strictly backward-compatible when unconfigured.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';
import { buildManifest, type Manifest } from '../lib/review-pass';
import { evaluateReviewStages, laneOfReader } from '../lib/review-stages';
import { BIN, ROOT, SHA, bin, host, manifest, repo, runPass, spec, tmp } from './helpers/review-pass-harness';

const POSIX = process.platform !== 'win32';
const cleanups: string[] = [];
afterAll(() => {
  for (const d of cleanups) fs.rmSync(d, { recursive: true, force: true });
});

function sh(dir: string, env: NodeJS.ProcessEnv, cmd: string): string {
  const r = spawnSync('bash', ['-c', cmd], { cwd: dir, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${cmd} exited ${r.status}: ${r.stdout}${r.stderr}`);
  return r.stdout;
}

describe('Pass-1 targeted security ordering (zero-loss replay)', () => {
  // Value: protects=buildManifest places targeted in specialists for normal Pass 1/Pass 2 runs while preserving voices for NEXT: targeted (isGenuineTargetedManifest) and standalone --voices; fails_when=targeted stays stuck in voices on Pass 1 or breaks non-round NEXT: targeted admission; seam=lib/review-pass.ts buildManifest
  test('buildManifest maps targeted to specialists on full/scoped/fix-check passes and keeps voices for NEXT: targeted and --voices', () => {
    const dispatches = [
      spec('testing'),
      { role: 'red-team' as const, name: 'red-team', effort: 'full' as const, exclude: [] },
      { role: 'adversarial-native' as const, name: 'adversarial', effort: 'full' as const, exclude: [] },
      { role: 'outside-voice' as const, name: 'outside-voice', effort: 'host' as const, exclude: [] },
      { role: 'targeted' as const, name: 'targeted', effort: 'full' as const, exclude: [] },
    ];
    const mergeBase = 'b'.repeat(40);

    const fullPass = manifest(dispatches, { next: 'full', targetedClasses: ['auth', 'secret'], mergeBase });
    expect(fullPass.readers.find(r => r.role === 'targeted')).toMatchObject({
      reader: 'targeted',
      stage: 'specialists',
      classes: ['auth', 'secret'],
      diff_base: mergeBase,
    });
    expect(fullPass.readers.find(r => r.role === 'adversarial-native')?.stage).toBe('voices');
    expect(fullPass.readers.find(r => r.role === 'outside-voice')?.stage).toBe('voices');

    const targetedOnly = manifest(
      [{ role: 'targeted', name: 'targeted', effort: 'full', exclude: [] }],
      { next: 'targeted', targetedClasses: ['money'], mergeBase },
    );
    expect(targetedOnly.readers).toHaveLength(1);
    expect(targetedOnly.readers[0]).toMatchObject({
      reader: 'targeted',
      stage: 'voices',
      classes: ['money'],
      diff_base: mergeBase,
    });

    // Step 11 pass --voices skips targeted (already ran in Pass 1 specialists) so p1-voices never duplicates targeted.
    const voicesOnly = manifest(dispatches, { next: 'voices', voices: true, targetedClasses: ['gate'], mergeBase });
    expect(voicesOnly.readers.map(r => [r.reader, r.stage])).toEqual([
      ['adversarial-native', 'voices'],
      ['outside-voice', 'voices'],
    ]);
  });

  // Value: protects=every targeted class (secret, money, auth, gate) dispatches targeted in Pass 1 in parallel with specialist-batched, renders byte-identical to render CLI on mergeBase, catches blocking targeted findings in Pass 1 before Round 2, avoids duplicate targeted dispatch in Step 11, and keeps clean diffs free of spurious targeted readers; fails_when=targeted waits for Step 11, drifts from render CLI bytes, duplicates in voices, or triggers on non-targeted code; seam=gstack-review-dispatch pass + lib/capy-review-pass.js + verify
  test.skipIf(!POSIX)('deterministic zero-loss replay across secret, money, auth, gate and clean control', async () => {
    const cases: Array<{ name: string; setup: string; planFlags: string[]; expectedClasses: string[] }> = [
      {
        name: 'secret',
        setup: `echo 'export const apiKeyName = "X";' > src/secrets.ts && git add -A && git commit -qm secret`,
        planFlags: ['--depth-floor', 'full', '--gate-tagged', '0'],
        expectedClasses: ['secret'],
      },
      {
        name: 'money',
        setup: "printf 'export const spendCapUsd = 25;\n' > src/billing.ts && git add -A && git commit -qm money",
        planFlags: ['--depth-floor', 'full', '--gate-tagged', '0'],
        expectedClasses: ['money'],
      },
      {
        name: 'auth',
        setup: "mkdir -p src/auth && printf 'export function checkSession(token: string) { return token.length > 0; }\n' > src/auth/session.ts && git add -A && git commit -qm auth",
        planFlags: ['--depth-floor', 'full', '--gate-tagged', '0'],
        expectedClasses: ['auth'],
      },
      {
        name: 'gate',
        setup: "printf 'export const ok = true;\n' > src/gate-check.ts && git add -A && git commit -qm gate",
        planFlags: ['--depth-floor', 'full', '--gate-tagged', '1'],
        expectedClasses: ['gate'],
      },
    ];

    for (const c of cases) {
      const { dir, env } = repo();
      cleanups.push(dir);
      sh(dir, env, c.setup);
      const mergeBase = sh(dir, env, 'git merge-base main HEAD').trim();
      const out = path.join(dir, '.state/run/p1');

      const h = host(dir, env, {
        output: title => {
          if (title.endsWith(' targeted')) {
            return [
              'REVIEW_VERDICT: blocking=1',
              `[CRITICAL] [T-1] src/a.ts:1 — fail-open ${c.name} guard`,
              'Blocks: yes',
            ].join('\n');
          }
          if (title.endsWith(' outside-voice')) {
            return 'REVIEW_VERDICT: blocking=0\n\nNO FINDINGS\nRecommendation: ship after Pass 1 targeted fix';
          }
          return 'REVIEW_VERDICT: blocking=0\n\nNO FINDINGS';
        },
      });

      const p1Out = await runPass(h, {
        base: 'main',
        out,
        pass: `p1-${c.name}`,
        planFlags: c.planFlags,
      });
      expect(p1Out, c.name).toContain('NEXT: judge (Phase 4)');

      const mfPath = path.join(out, 'pass-manifest.json');
      const m = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as Manifest;
      const targetedReader = m.readers.find(r => r.role === 'targeted')!;
      expect(targetedReader, c.name).toBeDefined();
      expect(targetedReader.stage).toBe('specialists');
      expect(targetedReader.classes).toEqual(c.expectedClasses);
      expect(targetedReader.diff_base).toBe(mergeBase);
      expect(targetedReader.state).toBe('collected');

      // Parallel Pass 1 wave: specialist-batched and targeted both dispatch before red-team.
      const pass1Titles = h.creates.map(x => x.title);
      const specIdx = pass1Titles.findIndex(t => t.includes('specialist-batched'));
      const targIdx = pass1Titles.findIndex(t => t.endsWith(' targeted'));
      const rtIdx = pass1Titles.findIndex(t => t.endsWith(' red-team'));
      expect(specIdx, c.name).toBeGreaterThanOrEqual(0);
      expect(targIdx, c.name).toBeGreaterThanOrEqual(0);
      expect(rtIdx, c.name).toBeGreaterThan(specIdx);
      expect(rtIdx, c.name).toBeGreaterThan(targIdx);

      // Zero prompt loss: Pass-1 targeted brief is byte-identical to render CLI on mergeBase.
      const cliOut = path.join(dir, `.state/cli-${c.name}`);
      const cli = bin(dir, env, [
        'render', '--role', 'targeted', '--classes', c.expectedClasses.join(','),
        '--base', 'main', '--diff-base', mergeBase, '--out', cliOut,
        '--stack', m.stack, '--test-fw', m.test_fw,
        ...(targetedReader.exclude ? ['--exclude', targetedReader.exclude] : []),
      ]);
      expect(cli.status, cli.stdout + cli.stderr).toBe(0);
      expect(cli.stdout).toContain('sha256=' + targetedReader.sha256);
      expect(fs.readFileSync(targetedReader.file!, 'utf8')).toBe(
        fs.readFileSync(path.join(cliOut, 'targeted.prompt.md'), 'utf8'),
      );

      // Blocking targeted finding reached Pass 1 merged.jsonl BEFORE Round 2.
      const mergedLines = fs.readFileSync(m.merged, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
      expect(mergedLines.some((l: { reader?: string; raw?: string }) => l.reader === 'targeted' && String(l.raw).includes(`fail-open ${c.name} guard`))).toBe(true);

      // Step 11 (voices) on the same manifest dispatches ONLY adversarial-native + outside-voice (no duplicate targeted).
      const beforeVoicesCount = h.creates.length;
      const voicesOut = await runPass(h, {
        base: 'main',
        out,
        pass: `p1-${c.name}`,
        stage: 'voices',
        models: { 'outside-voice': { model_id: 'openai/gpt-6.2-sol', reasoning_mode: 'medium' } },
        planFlags: c.planFlags,
      });
      expect(voicesOut, c.name).toContain('NEXT: judge the voices');
      const voiceTitles = h.creates.slice(beforeVoicesCount).map(x => x.title);
      expect(voiceTitles.some(t => t.endsWith(' targeted'))).toBe(false);
      expect(voiceTitles.some(t => t.endsWith(' adversarial-native'))).toBe(true);
      expect(voiceTitles.some(t => t.endsWith(' outside-voice'))).toBe(true);

      // Judge + verify on the single pass ledger binds targeted, outside-voice, and all review stages cleanly.
      const judged = path.join(out, 'judged.jsonl');
      const decisions = mergedLines.map((l: { id: string }) => ({ id: l.id, severity: 'CRITICAL', reason: 'verified targeted blocker' }));
      fs.writeFileSync(judged, decisions.map(d => JSON.stringify(d) + '\n').join(''));
      expect(bin(dir, env, ['judge', '--ledger', m.ledger, '--merged', m.merged, '--judged', judged]).status).toBe(0);

      const stagesOut = path.join(out, 'stages.json');
      const targetedOut = path.join(out, 'targeted.json');
      const outsideOut = path.join(out, 'outside.json');
      const ver = bin(dir, env, [
        'verify', '--ledger', m.ledger, '--manifest', mfPath,
        '--stages-out', stagesOut, '--targeted-out', targetedOut, '--outside-voice-out', outsideOut,
      ]);
      expect(ver.status, ver.stdout + ver.stderr).toBe(0);
      expect(ver.stdout).toContain(`TARGETED_RECORD: classes=${c.expectedClasses.join(',')} status=done findings=1`);
      expect(ver.stdout).toContain('REVIEW_STAGES: complete=yes');
      expect(ver.stdout).toContain('VERIFY: clean');
      const stagesJson = JSON.parse(fs.readFileSync(stagesOut, 'utf8'));
      const targetedStage = stagesJson.stages.find((s: { reader: string }) => s.reader === 'targeted');
      expect(targetedStage).toMatchObject({ reader: 'targeted', stage: 'specialists', lane: 'security', mandatory: true, status: 'bound' });
    }

    // Negative control: clean non-targeted code diff dispatches zero targeted readers.
    const clean = repo();
    cleanups.push(clean.dir);
    sh(clean.dir, clean.env, "printf 'export function add(x: number, y: number) { return x + y; }\n' > src/math.ts && git add -A && git commit -qm clean");
    const cleanOut = path.join(clean.dir, '.state/run/p1');
    const cleanPass = bin(clean.dir, clean.env, ['pass', '--base', 'main', '--out', cleanOut, '--pass', 'p1-clean', '--', '--depth-floor', 'full', '--gate-tagged', '0']);
    expect(cleanPass.status, cleanPass.stdout + cleanPass.stderr).toBe(0);
    const cleanMf = JSON.parse(fs.readFileSync(path.join(cleanOut, 'pass-manifest.json'), 'utf8')) as Manifest;
    expect(cleanMf.readers.some(r => r.role === 'targeted')).toBe(false);
  }, 300_000);

  // Value: protects=Pass 2 skips targeted when --targeted-ran matches an unchanged targeted patch and re-runs targeted in specialists when a fix modifies targeted paths; fails_when=Pass 2 duplicates targeted on an unchanged patch or skips targeted after a targeted edit; seam=gstack-review-plan + gstack-review-dispatch pass
  test.skipIf(!POSIX)('Pass 2 skips targeted when --targeted-ran matches and re-runs targeted in specialists after a targeted-path edit', () => {
    const { dir, env } = repo();
    cleanups.push(dir);
    sh(dir, env, "printf 'export const spendCapUsd = 25;\n' > src/billing.ts && git add -A && git commit -qm money-v1");
    const h1 = sh(dir, env, 'git rev-parse HEAD').trim();
    const mergeBase = sh(dir, env, 'git merge-base main HEAD').trim();
    const plan1 = spawnSync(path.join(BIN, 'gstack-review-plan'), ['--base', 'main', '--gate-tagged', '0', '--json'], { cwd: dir, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    expect(plan1.status, plan1.stderr).toBe(0);
    const patch1 = JSON.parse(plan1.stdout).targeted.targeted_patch_id as string;

    // With matching --targeted-ran on unchanged targeted patch, plan skips targeted.
    const planSame = spawnSync(path.join(BIN, 'gstack-review-plan'), ['--base', 'main', '--gate-tagged', '0', '--targeted-ran', patch1, '--json'], { cwd: dir, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    expect(planSame.status, planSame.stderr).toBe(0);
    const parsedSame = JSON.parse(planSame.stdout);
    expect(parsedSame.dispatches.some((d: { role: string }) => d.role === 'targeted')).toBe(false);
    expect(parsedSame.skipped.some((s: string) => s.includes('targeted'))).toBe(true);

    // After a fix edits the targeted path, Pass 2 re-runs targeted in stage: 'specialists' on mergeBase.
    sh(dir, env, "printf 'export const spendCapUsd = 50;\n' > src/billing.ts && git add -A && git commit -qm money-fix");
    const p2Out = path.join(dir, '.state/run/p2');
    const p2 = bin(dir, env, [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2-money',
      '--', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1, '--targeted-ran', patch1, '--gate-tagged', '0',
    ]);
    expect(p2.status, p2.stdout + p2.stderr).toBe(0);
    const m2 = JSON.parse(fs.readFileSync(path.join(p2Out, 'pass-manifest.json'), 'utf8')) as Manifest;
    const t2 = m2.readers.find(r => r.role === 'targeted');
    expect(t2).toMatchObject({ reader: 'targeted', stage: 'specialists', classes: ['money'], diff_base: mergeBase, state: 'rendered' });
  }, 180_000);

  // Value: protects=evaluateReviewStages keeps targeted in mandatory security lane, fails closed when targeted is uncollected, defaults stageOfRole to specialists, and preserves voices for NEXT: targeted manifests; fails_when=missing targeted reports complete=yes or lane drops out of security; seam=lib/review-stages.ts
  test.skipIf(!POSIX)('review-stages keeps targeted mandatory in security lane and fails closed when uncollected', () => {
    expect(laneOfReader('targeted')).toBe('security');

    const { dir, env } = repo();
    cleanups.push(dir);
    sh(dir, env, `echo 'export const apiKeyName = "X";' > src/secrets.ts && git add -A && git commit -qm secret`);
    const out = path.join(dir, '.state/run/p1');
    expect(bin(dir, env, ['pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--depth-floor', 'full', '--gate-tagged', '0']).status).toBe(0);
    const mfPath = path.join(out, 'pass-manifest.json');
    const m = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as Manifest;

    // Before targeted is collected, evaluateReviewStages must fail closed with targeted incomplete in security/specialists.
    const report = evaluateReviewStages({ ledger: m.ledger, manifest: m, workdir: dir });
    expect(report.review_complete).toBe(false);
    const targ = report.stages.find(s => s.reader === 'targeted');
    expect(targ).toMatchObject({ reader: 'targeted', stage: 'specialists', lane: 'security', mandatory: true, status: 'incomplete' });

    // Without a manifest and with a synthetic ledger lacking render.stage, stageOfRole fallback reports specialists.
    const synthDir = tmp('rp-stages-fallback-');
    cleanups.push(synthDir);
    const synthLedger = path.join(synthDir, 'review-ledger.jsonl');
    const tree = `${sh(dir, env, 'git rev-parse HEAD^{tree}').trim()} ${fs.realpathSync(dir)}`;
    fs.writeFileSync(synthLedger, JSON.stringify({ event: 'rendered', reader: 'targeted', role: 'targeted', file: '/tmp/t.md', sha256: 'a'.repeat(64), bytes: 10, pass: 'p1', tree }) + '\n');
    const fallbackReport = evaluateReviewStages({ ledger: synthLedger, manifest: null, workdir: dir });
    expect(fallbackReport.stages.find(s => s.reader === 'targeted')).toMatchObject({
      reader: 'targeted',
      stage: 'specialists',
      lane: 'security',
      mandatory: true,
      status: 'incomplete',
    });

    // Separate Step 11 pass --voices on a fresh --out must NOT duplicate targeted and must NOT clobber p1's targeted.json when --targeted-out is omitted on the voices-only ledger.
    const vOut = path.join(dir, '.state/run/p1-voices');
    const pv = bin(dir, env, ['pass', '--base', 'main', '--out', vOut, '--pass', 'p1-voices', '--voices', '--', '--depth-floor', 'full', '--gate-tagged', '0']);
    expect(pv.status, pv.stdout + pv.stderr).toBe(0);
    const mv = JSON.parse(fs.readFileSync(path.join(vOut, 'pass-manifest.json'), 'utf8')) as Manifest;
    expect(mv.readers.some(r => r.role === 'targeted')).toBe(false);
    expect(mv.readers.map(r => r.reader).sort()).toEqual(['adversarial-native', 'outside-voice']);

    // Replay fixture record exists and satisfies the no-loss replay contract.
    const replayPath = path.join(ROOT, 'test/fixtures/review-pins/replays/review-pass1-targeted-ordering.json');
    expect(fs.existsSync(replayPath)).toBe(true);
    const replay = JSON.parse(fs.readFileSync(replayPath, 'utf8')) as { replay: string; justification: string };
    expect(replay.replay).toBe('review-pass1-targeted-ordering');
    expect(replay.justification).toMatch(/no-loss|re-score/);
  }, 180_000);
});

describe('Opt-in Phase-2 early Draft PR push for GitHub Actions overlap', () => {
  // Value: protects=ship/DRIVER.md (<=12 KB) and ship/sections/tests.md document opt-in Phase-2 early Draft PR push without requiring Greptile or ship_lanes_from while keeping default behavior strictly off when unconfigured; fails_when=the opt-in prose is missing, DRIVER.md exceeds 12 KB, or unconfigured repos default to early push; seam=ship/DRIVER.md + ship/sections/tests.md + bin/gstack-config
  test('ship/DRIVER.md and ship/sections/tests.md document opt-in early Draft PR and preserve default-off backward compatibility', () => {
    const driver = fs.readFileSync(path.join(ROOT, 'ship/DRIVER.md'), 'utf8');
    const driverFlat = driver.replace(/\s+/g, ' ');
    const testsSection = fs.readFileSync(path.join(ROOT, 'ship/sections/tests.md'), 'utf8');
    const testsFlat = testsSection.replace(/\s+/g, ' ');

    const prBody = fs.readFileSync(path.join(ROOT, 'ship/sections/pr-body.md'), 'utf8').replace(/\s+/g, ' ');
    const skillMd = fs.readFileSync(path.join(ROOT, 'ship/SKILL.md'), 'utf8').replace(/\s+/g, ' ');
    const adversarial = fs.readFileSync(path.join(ROOT, 'ship/sections/adversarial.md'), 'utf8').replace(/\s+/g, ' ');
    const handoff = fs.readFileSync(path.join(ROOT, 'ship/sections/handoff.md'), 'utf8').replace(/\s+/g, ' ');

    expect(Buffer.byteLength(driver)).toBeLessThanOrEqual(12 * 1024);
    expect(driverFlat).toContain('ship_early_draft_pr');
    expect(driverFlat).toContain('GSTACK_EARLY_DRAFT_PR=1');
    expect(driverFlat).toContain('.github/workflows/');
    expect(driverFlat).toContain('sections/tests.md#early-draft-pr');
    expect(driverFlat).toContain('UNATTENDED_SHIP');
    expect(driverFlat).toContain('--no-pr');
    expect(driverFlat).toContain('Step 6.5 runs only if `gstack-greptile-early detect` finds Greptile.');

    expect(testsSection).toContain('<a id="early-draft-pr"></a>');
    expect(testsFlat).toContain('gstack-config set ship_early_draft_pr true');
    expect(testsFlat).toContain('GSTACK_EARLY_DRAFT_PR=1');
    expect(testsFlat).toContain('.github/workflows/');
    expect(testsFlat).toContain('without requiring Greptile or `ship_lanes_from`');
    expect(testsFlat).toContain('gstack-ship-release push --branch <branch> --early');
    expect(testsFlat).toContain('gstack-post pr-create --base <base> --draft --title-file <f> --body-file <f>');
    expect(testsFlat).not.toContain('or the host PR tool in draft mode');
    expect(testsFlat).toContain('UNATTENDED_SHIP:');
    expect(testsFlat).toContain('--no-pr');
    expect(testsFlat).toContain('public repos');
    expect(testsFlat).toContain('EARLY_PR');
    expect(testsFlat).toContain('EARLY_PR_OPENED_AT');
    expect(testsFlat).toContain('default off');
    expect(testsFlat).toMatch(/unconfigured[^.]*unchanged/i);

    expect(prBody).toContain('Step 5 (early draft PR) or Step 6.5 opened this PR as an early draft');
    expect(skillMd).toContain('Step 5 early draft PR');
    expect(adversarial).toContain("Pass 1's `specialists` stage");
    expect(adversarial).toContain('verify --targeted-out .gstack/tmp/targeted.json');
    expect(handoff).toContain('Pass 1 or Step 11 saved `.gstack/tmp/targeted.json`');
  });

  // Value: protects=bin/gstack-config registers ship_early_draft_pr with boolean validation, default false (exit 0), list/defaults inclusion, and clean unset; fails_when=gstack-config exits 1 on get, accepts invalid non-booleans, defaults to true, or omits the key from list/defaults; seam=bin/gstack-config
  test.skipIf(!POSIX)('gstack-config ship_early_draft_pr is a registered boolean defaulting to false with strict validation', () => {
    const stateRoot = tmp('rp-early-draft-cfg-');
    cleanups.push(stateRoot);
    const cfgEnv = { ...process.env, GSTACK_STATE_ROOT: stateRoot };
    const cfg = (...args: string[]) => spawnSync(path.join(BIN, 'gstack-config'), args, { cwd: ROOT, env: cfgEnv, encoding: 'utf8', timeout: 30_000 });

    const before = cfg('get', 'ship_early_draft_pr');
    expect(before.status, before.stderr).toBe(0);
    expect(before.stdout.trim()).toBe('false');

    const bad = cfg('set', 'ship_early_draft_pr', 'yes');
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain("ship_early_draft_pr 'yes' not recognized");
    expect(cfg('get', 'ship_early_draft_pr').stdout.trim()).toBe('false');

    const setRes = cfg('set', 'ship_early_draft_pr', 'true');
    expect(setRes.status, setRes.stderr).toBe(0);
    expect(setRes.stderr.trim()).toBe('');
    expect(cfg('get', 'ship_early_draft_pr').stdout.trim()).toBe('true');

    for (const sub of ['list', 'defaults']) {
      const out = cfg(sub);
      expect(out.status, out.stderr).toBe(0);
      expect(out.stdout).toMatch(/ship_early_draft_pr:/);
    }

    const unsetRes = cfg('unset', 'ship_early_draft_pr');
    expect(unsetRes.status, unsetRes.stderr).toBe(0);
    const afterUnset = cfg('get', 'ship_early_draft_pr');
    expect(afterUnset.status, afterUnset.stderr).toBe(0);
    expect(afterUnset.stdout.trim()).toBe('false');
  });
});
