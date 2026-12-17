/**
 * Deterministic zero-loss replay and regression tests for Pass-1 promotion
 * of the targeted security reader (stage: 'specialists') so money/gate/auth/secret
 * findings surface in parallel with specialist-batched before Round 2 and before
 * PR_ROUND_CAP, while keeping NEXT: targeted and standalone --voices passes in
 * stage: 'voices' and preserving .gstack/tmp/targeted.json across Pass 2 skips.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';
import { branchRoundsPath } from '../lib/branch-review-rounds';
import { buildManifest, type Manifest } from '../lib/review-pass';
import { parseHunks, scopeFindings } from '../lib/review-scope';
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
  // Value: protects=buildManifest places targeted in specialists for normal full/scoped/fix-check passes, skips targeted on full --voices (avoiding Pass 1 duplication), and retains targeted in stage voices on NEXT: targeted and gate-class NEXT: voices; fails_when=targeted stays in voices on Pass 1, duplicates on full --voices, or drops from NEXT: voices / NEXT: targeted; seam=lib/review-pass.ts buildManifest + lib/review-scope.ts classifyFindings
  test('buildManifest maps targeted to specialists on full passes, skips on full --voices, keeps voices on NEXT: targeted and NEXT: voices, and Pass 1 targeted scope matches specialists', () => {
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

    // Normal Step 11 pass --voices on a full plan skips targeted (already ran in Pass 1 specialists).
    const fullVoices = manifest(dispatches, { next: 'full', voices: true, targetedClasses: ['gate'], mergeBase });
    expect(fullVoices.readers.map(r => [r.reader, r.stage])).toEqual([
      ['adversarial-native', 'voices'],
      ['outside-voice', 'voices'],
    ]);

    // Gate-class NEXT: voices (--voices) retains targeted in stage: 'voices' whenever planReview dispatches it (!targeted.ran).
    const nextVoices = manifest(dispatches, { next: 'voices', voices: true, targetedClasses: ['gate'], mergeBase });
    expect(nextVoices.readers.map(r => [r.reader, r.stage])).toEqual([
      ['adversarial-native', 'voices'],
      ['outside-voice', 'voices'],
      ['targeted', 'voices'],
    ]);

    // Targeted stays in AFTER_PASS_RAISERS so Step 11 (NEXT: voices / NEXT: targeted) below-floor findings at pass=1 remain 'note' while CRITICAL defects stay 'fix'.
    const diffHunks = parseHunks('+++ b/src/pay.ts\n@@ -8,0 +9,4 @@\n');
    const infoSample = [{ path: 'src/pay.ts', line: 10, severity: 'INFORMATIONAL', category: 'security', summary: 'missing cap check', raised_by: 'targeted' }];
    const critSample = [{ path: 'src/pay.ts', line: 10, severity: 'CRITICAL', category: 'security', summary: 'missing cap check', raised_by: 'targeted' }];
    expect(scopeFindings(infoSample, { policy: 'frozen', pass: 1, diffHunks, rangeHunks: null })[0].scope).toBe('note');
    expect(scopeFindings(critSample, { policy: 'frozen', pass: 1, diffHunks, rangeHunks: null })[0].scope).toBe('fix');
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

  // Value: protects=ship/sections/review-army.md, adversarial.md, handoff.md, and docs/review-policy.md key .gstack/tmp/targeted.json retention strictly on SKIP: targeted (never on unexported PASS shell vars), retain a runnable Step 9 targeted command, and separate NEXT: targeted (pass without --voices) from NEXT: voices (pass --voices); fails_when=stale targeted.json survives TARGETED: classes=none, PASS shell vars reappear, or NEXT: targeted is routed through pass --voices; seam=ship/sections/{review-army,adversarial,handoff}.md + docs/review-policy.md
  test.skipIf(!POSIX)('ship sections and review-policy align on plan-keyed targeted.json cleanup and separate NEXT: targeted from pass --voices', () => {
    const reviewArmy = fs.readFileSync(path.join(ROOT, 'ship/sections/review-army.md'), 'utf8');
    const reviewArmyFlat = reviewArmy.replace(/\s+/g, ' ');
    const adversarial = fs.readFileSync(path.join(ROOT, 'ship/sections/adversarial.md'), 'utf8').replace(/\s+/g, ' ');
    const handoff = fs.readFileSync(path.join(ROOT, 'ship/sections/handoff.md'), 'utf8').replace(/\s+/g, ' ');
    const reviewPolicy = fs.readFileSync(path.join(ROOT, 'docs/review-policy.md'), 'utf8').replace(/\s+/g, ' ');

    expect(reviewArmyFlat).toContain('DISPATCH: targeted');
    expect(reviewArmyFlat).toContain('gstack-review-dispatch pass --base <base> --out <dir> --pass <id>');
    expect(reviewArmyFlat).toContain('render --role targeted --classes <TARGETED classes>');
    expect(reviewArmyFlat).toContain('verify --targeted-out .gstack/tmp/targeted.json');
    expect(reviewArmyFlat).toContain('--targeted-ran <targeted_patch_id>');
    expect(reviewArmyFlat).toContain('SKIP: targeted (already read this product patch)');
    expect(reviewArmyFlat).toContain('TARGETED: classes=none');
    expect(reviewArmyFlat).toContain('`TARGETED:` (`targeted_patch_id`)');
    expect(reviewArmyFlat).toContain('a specialist, `targeted`, `red-team`');
    expect(reviewArmyFlat).not.toContain('PASS:-1');

    expect(adversarial).toContain('`specialists` stage');
    expect(adversarial).toContain('`gstack-review-dispatch pass` without `--voices`');
    expect(adversarial).toContain('pass --voices');
    expect(adversarial).toContain('verify --targeted-out .gstack/tmp/targeted.json');
    expect(handoff).toContain('Pass 1 or Step 11 saved `.gstack/tmp/targeted.json`');
    expect(reviewPolicy).toContain('`specialists` stage');

    // Step 9 entry snippet unconditionally removes stale .gstack/tmp/targeted.json (no PASS shell var dependency).
    const entryCmd = /Every entry also runs\n`([^`]+)`/.exec(reviewArmy)?.[1];
    expect(entryCmd).toBeTruthy();
    expect(entryCmd).toContain('rm .gstack/tmp/targeted.json 2>/dev/null || true');
    expect(entryCmd).not.toContain('PASS');
    const { dir, env } = repo();
    cleanups.push(dir);
    const tFile = path.join(dir, '.gstack/tmp/targeted.json');
    fs.mkdirSync(path.dirname(tFile), { recursive: true });
    fs.writeFileSync(tFile, '{"status":"done"}\n');
    sh(dir, env, entryCmd!);
    expect(fs.existsSync(tFile)).toBe(false);
  });

  // Value: protects=bin/gstack-review-dispatch pass refuses --voices when the plan returns NEXT: targeted so an un-runnable { next: 'targeted', voices_only: true } manifest is never written (which fails isGenuineTargetedManifest at round cap and leaks adversarial-review start tokens); fails_when=pass --voices accepts NEXT: targeted and writes pass-manifest.json; seam=bin/gstack-review-dispatch pass
  test.skipIf(!POSIX)('gstack-review-dispatch pass refuses --voices on NEXT: targeted and writes no manifest', () => {
    const { dir, env } = repo();
    cleanups.push(dir);
    sh(dir, env, "printf 'export const spendCapUsd = 100;\n' > src/billing.ts && git add -A && git commit -qm money");
    const h1 = sh(dir, env, 'git rev-parse HEAD').trim();
    const plan1 = spawnSync(path.join(BIN, 'gstack-review-plan'), ['--base', 'main', '--gate-tagged', '0', '--json'], { cwd: dir, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    expect(plan1.status, plan1.stderr).toBe(0);
    const ran = JSON.parse(plan1.stdout).targeted.targeted_patch_id as string;
    sh(dir, env, "mkdir -p changelog.d && echo '- Each PR eval run now costs about $4.20.' > changelog.d/cost.md && git add -A && git commit -qm claim");
    const outRefused = path.join(dir, '.state/run/targ-voices-refused');
    const refused = bin(dir, env, [
      'pass', '--base', 'main', '--out', outRefused, '--pass', 'p2-tv', '--voices',
      '--', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--range-base', h1, '--targeted-ran', ran,
    ]);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('NEXT: targeted cannot run with --voices');
    expect(fs.existsSync(path.join(outRefused, 'pass-manifest.json'))).toBe(false);

    // Without --voices, the same NEXT: targeted plan builds a valid non-voices_only targeted manifest in stage: 'voices'.
    const outOk = path.join(dir, '.state/run/targ-ok');
    const ok = bin(dir, env, [
      'pass', '--base', 'main', '--out', outOk, '--pass', 'p2-t',
      '--', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--range-base', h1, '--targeted-ran', ran,
    ]);
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    const mf = JSON.parse(fs.readFileSync(path.join(outOk, 'pass-manifest.json'), 'utf8')) as Manifest;
    expect(mf.next).toBe('targeted');
    expect(Boolean(mf.voices_only)).toBe(false);
    expect(mf.readers.map(r => [r.role, r.stage])).toEqual([['targeted', 'voices']]);

    // Resuming the existing NEXT: targeted manifest with --voices must also fail with EXIT.usage (below cap).
    const resumedBelowCap = bin(dir, env, [
      'pass', '--base', 'main', '--out', outOk, '--pass', 'p2-t', '--voices',
    ]);
    expect(resumedBelowCap.status).toBe(2);
    expect(resumedBelowCap.stderr).toContain('NEXT: targeted cannot run with --voices');

    // Resuming the existing NEXT: targeted manifest with --voices at/above cap (fixed2, 2 prior full rounds)
    // must fail with EXIT.usage BEFORE evaluateDispatchGate so no cap-refusal stop is written and a subsequent
    // corrected resume without --voices still succeeds.
    const capEnv: NodeJS.ProcessEnv = { ...env, GSTACK_CONVERGENCE_MODE: 'fixed2' };
    const { file: rrFile, branch: rrBranch, slug: rrSlug } = branchRoundsPath(dir, capEnv);
    fs.mkdirSync(path.dirname(rrFile), { recursive: true });
    const h1Tree = sh(dir, env, `git rev-parse ${h1}^{tree}`).trim();
    const seedRound = (idx: number) => ({
      id: `dispatch:${h1.slice(0, 12)}:${h1Tree.slice(0, 12)}:${idx}:seed${idx}`,
      round_kind: 'full', source: 'dispatch', run: 'seed', pass_id: `p${idx}`,
      out: path.join(dir, `.state/run/seed-${idx}`),
      ledger: path.join(dir, `.state/run/seed-${idx}/review-ledger.jsonl`),
      merged: path.join(dir, `.state/run/seed-${idx}/merged.jsonl`),
      head: h1, tree: h1Tree, wtree: h1Tree, base: 'main',
      started_at: new Date().toISOString(), status: 'done', blocking_open: [], evidence_paths: [],
    });
    fs.writeFileSync(rrFile, JSON.stringify({
      v: 1, branch: rrBranch, slug: rrSlug, updated_at: new Date().toISOString(),
      rounds: [seedRound(1), seedRound(2)], stops: [],
    }, null, 2) + '\n');
    const resumedAtCap = bin(dir, capEnv, [
      'pass', '--base', 'main', '--out', outOk, '--pass', 'p2-t', '--voices',
    ]);
    expect(resumedAtCap.status).toBe(2);
    expect(resumedAtCap.stderr).toContain('NEXT: targeted cannot run with --voices');
    const afterRr = JSON.parse(fs.readFileSync(rrFile, 'utf8')) as { stops?: unknown[] };
    expect(afterRr.stops ?? []).toHaveLength(0);
    const resumedOk = bin(dir, capEnv, [
      'pass', '--base', 'main', '--out', outOk, '--pass', 'p2-t',
    ]);
    expect(resumedOk.status, resumedOk.stdout + resumedOk.stderr).toBe(0);
    expect(resumedOk.stdout).toContain('resumed');
  }, 120_000);
});
