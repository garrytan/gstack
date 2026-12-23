/**
 * Zero-loss replay for the security-first order: money, gate, auth and secret findings
 * surface from the red team in Pass 1, before the outside voice, Round 2 and REVIEW_STOPPED,
 * and an older targeted manifest or ledger still reads.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';
import { branchRoundsPath } from '../lib/branch-review-rounds';
import type { Manifest } from '../lib/review-pass';
import { parseHunks, scopeFindings } from '../lib/review-scope';
import { evaluateReviewStages, laneOfReader } from '../lib/review-stages';
import { ROOT, bin, host, manifest, repo, runPass, spec } from './helpers/review-pass-harness';
import { olderTargetedRender } from './helpers/older-targeted-read';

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

describe('Pass-1 security ordering (zero-loss replay)', () => {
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

  // Value: protects=every sensitive class (secret, money, auth, gate) gets the red team in Pass 1, its brief matches the render CLI on
  //   the merge base, its blocking finding is merged before the outside voice starts, and Step 11 starts only the outside voice;
  //   fails_when=the red team waits for Step 11, drifts from the render CLI, runs twice, or a removed reader is dispatched;
  //   seam=gstack-review-dispatch pass + lib/capy-review-pass.js + verify
  test.skipIf(!POSIX)('deterministic zero-loss replay across secret, money, auth, gate and a plain control', async () => {
    const full = (tagged: string) => ['--depth-floor', 'full', '--gate-tagged', tagged];
    const cases: Array<{ name: string; setup: string; planFlags: string[]; risk?: string }> = [
      { name: 'secret', setup: `echo 'export const apiKeyName = "X";' > src/secrets.ts`, planFlags: full('0'), risk: 'secret' },
      { name: 'money', setup: "printf 'export const spendCapUsd = 25;\n' > src/billing.ts", planFlags: full('0'), risk: 'money' },
      { name: 'auth', setup: "mkdir -p src/auth && printf 'export function checkSession(token: string) { return token.length > 0; }\n' > src/auth/session.ts", planFlags: full('0'), risk: 'auth' },
      { name: 'gate', setup: "printf 'export const ok = true;\n' > src/gate-check.ts", planFlags: full('1') },
      { name: 'plain', setup: "printf 'export function add(x: number, y: number) { return x + y; }\n' > src/math.ts", planFlags: full('0') },
    ];

    for (const c of cases) {
      const { dir, env } = repo();
      cleanups.push(dir);
      sh(dir, env, `${c.setup} && git add -A && git commit -qm ${c.name}`);
      const mergeBase = sh(dir, env, 'git merge-base main HEAD').trim();
      const plan = JSON.parse(sh(dir, env, `gstack-review-plan --base main ${c.planFlags.join(' ')} --json`));
      if (c.risk) expect(plan.risk, c.name).toContain(c.risk);
      if (c.name === 'gate') expect(plan.class).toBe('gate');
      const out = path.join(dir, '.state/run/p1');
      const h = host(dir, env, {
        output: title => title.endsWith(' red-team')
          ? ['REVIEW_VERDICT: blocking=1', `[CRITICAL] [R-1] src/a.ts:1 — fail-open ${c.name} guard`, 'Blocks: yes'].join('\n')
          : 'REVIEW_VERDICT: blocking=0\n\nNO FINDINGS\nRecommendation: ship after the red team fix',
      });

      expect(await runPass(h, { base: 'main', out, pass: `p1-${c.name}`, planFlags: c.planFlags }), c.name).toContain('NEXT: judge (Phase 4)');
      const mfPath = path.join(out, 'pass-manifest.json');
      const m = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as Manifest;
      expect(m.readers.map(r => [r.role, r.stage, r.state]), c.name).toEqual([['red-team', 'red-team', 'collected'], ['outside-voice', 'voices', 'planned']]);
      expect(h.creates.map(x => x.title.split(' ').at(-1)), c.name).toEqual(['red-team']);

      const redTeam = m.readers[0]!;
      const cliOut = path.join(dir, `.state/cli-${c.name}`);
      const cli = bin(dir, env, ['render', '--role', 'red-team', '--base', 'main', '--diff-base', mergeBase, '--out', cliOut, '--stack', m.stack, '--test-fw', m.test_fw, ...(redTeam.exclude ? ['--exclude', redTeam.exclude] : [])]);
      expect(cli.status, cli.stdout + cli.stderr).toBe(0);
      expect(cli.stdout).toContain('sha256=' + redTeam.sha256);
      expect(fs.readFileSync(redTeam.file!, 'utf8')).toBe(fs.readFileSync(path.join(cliOut, 'red-team.prompt.md'), 'utf8'));

      const mergedLines = fs.readFileSync(m.merged, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
      expect(mergedLines.some((l: { reader?: string; raw?: string }) => l.reader === 'red-team' && String(l.raw).includes(`fail-open ${c.name} guard`))).toBe(true);

      const voicesOut = await runPass(h, { base: 'main', out, pass: `p1-${c.name}`, stage: 'voices', planFlags: c.planFlags, models: { 'outside-voice': { model_id: 'openai/gpt-6.3-astra', reasoning_mode: 'high' } } });
      expect(voicesOut, c.name).toContain('NEXT: judge the voices');
      expect(h.creates.map(x => x.title.split(' ').at(-1)), c.name).toEqual(['red-team', 'outside-voice']);

      const judged = path.join(out, 'judged.jsonl');
      fs.writeFileSync(judged, mergedLines.map((l: { id: string }) => JSON.stringify({ id: l.id, severity: 'CRITICAL', reason: 'verified blocker' }) + '\n').join(''));
      expect(bin(dir, env, ['judge', '--ledger', m.ledger, '--merged', m.merged, '--judged', judged]).status).toBe(0);
      const stagesOut = path.join(out, 'stages.json');
      const ver = bin(dir, env, ['verify', '--ledger', m.ledger, '--manifest', mfPath, '--stages-out', stagesOut, '--outside-voice-out', path.join(out, 'outside.json')]);
      expect(ver.status, ver.stdout + ver.stderr).toBe(0);
      expect(ver.stdout).not.toContain('TARGETED_RECORD');
      expect(ver.stdout).toContain('REVIEW_STAGES: complete=yes');
      expect(ver.stdout).toContain('VERIFY: clean');
      const stages = JSON.parse(fs.readFileSync(stagesOut, 'utf8')).stages as Array<{ reader: string }>;
      expect(stages.find(s => s.reader === 'red-team')).toMatchObject({ stage: 'red-team', mandatory: true, status: 'bound' });
    }
  }, 300_000);

  // Value: protects=a clean Pass 1 on a money change plans no more readers, and a fix to the money path gets both readers on the fix
  //   range; fails_when=an unchanged patch is read again, or an edited money path is not; seam=gstack-review-plan + gstack-review-dispatch pass
  test.skipIf(!POSIX)('Pass 2 reads nothing when the money change is unchanged and sends both readers after a money-path edit', () => {
    const { dir, env } = repo();
    cleanups.push(dir);
    sh(dir, env, "printf 'export const spendCapUsd = 25;\n' > src/billing.ts && git add -A && git commit -qm money-v1");
    const h1 = sh(dir, env, 'git rev-parse HEAD').trim();
    const same = JSON.parse(sh(dir, env, `gstack-review-plan --base main --gate-tagged 0 --pass 1 --last full --adversarial-ran --range-base ${h1} --json`));
    expect([same.next.step, same.dispatches]).toEqual(['done', []]);

    sh(dir, env, "printf 'export const spendCapUsd = 50;\n' > src/billing.ts && git add -A && git commit -qm money-fix");
    const p2Out = path.join(dir, '.state/run/p2');
    const p2 = bin(dir, env, ['pass', '--base', 'main', '--out', p2Out, '--pass', 'p2-money', '--', '--pass', '1', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--range-base', h1, '--gate-tagged', '0']);
    expect(p2.status, p2.stdout + p2.stderr).toBe(0);
    const m2 = JSON.parse(fs.readFileSync(path.join(p2Out, 'pass-manifest.json'), 'utf8')) as Manifest;
    expect(m2.readers.map(r => [r.role, r.stage])).toEqual([['red-team', 'red-team'], ['outside-voice', 'voices']]);
    expect(m2.plan_lines).toContain(`FIX_RANGE: runtime_lines=2 base=${h1}`);
  }, 180_000);

  // Value: protects=the review is incomplete until the red team is collected on a secret change, and an older ledger's uncollected
  //   targeted reader stays readable in the security lane without being waited for; fails_when=a missing red team reports
  //   complete=yes, or an unanswered targeted reader keeps the review open; seam=lib/review-stages.ts
  test.skipIf(!POSIX)('review-stages fails closed on an uncollected red team and does not wait for an older targeted reader', () => {
    expect(laneOfReader('targeted')).toBe('security');
    const { dir, env } = repo();
    cleanups.push(dir);
    sh(dir, env, `echo 'export const apiKeyName = "X";' > src/secrets.ts && git add -A && git commit -qm secret`);
    const mergeBase = sh(dir, env, 'git merge-base main HEAD').trim();
    const out = path.join(dir, '.state/run/p1');
    expect(bin(dir, env, ['pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--depth-floor', 'full', '--gate-tagged', '0']).status).toBe(0);
    const m = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8')) as Manifest;
    const report = evaluateReviewStages({ ledger: m.ledger, manifest: m, workdir: dir })!;
    expect(report.review_complete).toBe(false);
    expect(report.stages.find(s => s.reader === 'red-team')).toMatchObject({ stage: 'red-team', mandatory: true, status: 'incomplete' });

    olderTargetedRender(dir, out, 'secret', mergeBase, { pass: 'p1', stage: 'specialists' });
    const older: Manifest = { ...m, readers: [...m.readers, { ...m.readers[0]!, reader: 'targeted', role: 'targeted', stage: 'specialists', state: 'rendered' }] };
    const mixed = evaluateReviewStages({ ledger: m.ledger, manifest: older, workdir: dir })!;
    expect(mixed.review_complete).toBe(false);
    expect(mixed.incomplete.map(s => s.reader).sort()).toEqual(['outside-voice', 'red-team']);

    const vOut = path.join(dir, '.state/run/p1-voices');
    const pv = bin(dir, env, ['pass', '--base', 'main', '--out', vOut, '--pass', 'p1-voices', '--voices', '--', '--depth-floor', 'full', '--gate-tagged', '0']);
    expect(pv.status, pv.stdout + pv.stderr).toBe(0);
    const mv = JSON.parse(fs.readFileSync(path.join(vOut, 'pass-manifest.json'), 'utf8')) as Manifest;
    expect(mv.readers.map(r => r.reader)).toEqual(['outside-voice']);

    const replay = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/review-pins/replays/review-pass1-targeted-ordering.json'), 'utf8')) as { replay: string; justification: string };
    expect(replay.replay).toBe('review-pass1-targeted-ordering');
    expect(replay.justification).toMatch(/no-loss|re-score/);
  }, 180_000);

  // Value: protects=/ship's sections dispatch the red team in Step 9 and the outside voice through pass --voices in Step 11, and never
  //   tell the agent to run the targeted reader; fails_when=either dispatch line goes, or a targeted dispatch comes back;
  //   seam=ship/sections/{review-army,adversarial}.md; no_claim=the agent following them (prose)
  test('ship sections dispatch the red team in Step 9 and only the outside voice through pass --voices', () => {
    const flat = (f: string) => fs.readFileSync(path.join(ROOT, 'ship/sections', f), 'utf8').replace(/\s+/g, ' ');
    const reviewArmy = flat('review-army.md'), adversarial = flat('adversarial.md');
    expect(reviewArmy).toContain('Red Team (on `DISPATCH: red-team`)');
    expect(adversarial).toContain('run the outside voice only on its `DISPATCH: outside-voice` line');
    expect(adversarial).toContain('run `pass --voices`');
    for (const text of [reviewArmy, adversarial]) for (const gone of ['DISPATCH: targeted', '--role targeted', '--targeted-ran', '--targeted-out']) expect(text).not.toContain(gone);
  });

  // Value: protects=an older NEXT: targeted manifest resumed with --voices is refused, at and below the round cap, without recording
  //   a cap stop, so the corrected resume still runs; fails_when=pass --voices accepts it or writes a stop; seam=bin/gstack-review-dispatch pass
  test.skipIf(!POSIX)('gstack-review-dispatch pass refuses --voices on an older NEXT: targeted manifest and records no stop', () => {
    const { dir, env } = repo();
    cleanups.push(dir);
    sh(dir, env, "printf 'export const spendCapUsd = 100;\n' > src/billing.ts && git add -A && git commit -qm money");
    const h1 = sh(dir, env, 'git rev-parse HEAD').trim();
    const mergeBase = sh(dir, env, 'git merge-base main HEAD').trim();
    const out = path.join(dir, '.state/run/targ-ok'), mfPath = path.join(out, 'pass-manifest.json');
    fs.mkdirSync(out, { recursive: true });
    const brief = olderTargetedRender(dir, out, 'money', mergeBase, { pass: 'p2-t', stage: 'voices' });
    const older = manifest([{ role: 'targeted', name: 'targeted', effort: 'full', exclude: [] }], { pass: 'p2-t', out, ledger: brief.ledger, root: dir, diffBase: mergeBase, mergeBase, next: 'targeted', targetedClasses: ['money'] });
    Object.assign(older.readers[0]!, { state: 'rendered', file: brief.file, sha256: brief.sha256, bytes: brief.bytes });
    fs.writeFileSync(mfPath, JSON.stringify(older));

    const resume = (e: NodeJS.ProcessEnv, ...voices: string[]) => bin(dir, e, ['pass', '--base', 'main', '--out', out, '--pass', 'p2-t', ...voices]);
    const below = resume(env, '--voices');
    expect(below.status).toBe(2);
    expect(below.stderr).toContain('NEXT: targeted cannot run with --voices');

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
    fs.writeFileSync(rrFile, JSON.stringify({ v: 1, branch: rrBranch, slug: rrSlug, updated_at: new Date().toISOString(), rounds: [seedRound(1), seedRound(2)], stops: [] }, null, 2) + '\n');
    const atCap = resume(capEnv, '--voices');
    expect(atCap.status).toBe(2);
    expect(atCap.stderr).toContain('NEXT: targeted cannot run with --voices');
    expect((JSON.parse(fs.readFileSync(rrFile, 'utf8')) as { stops?: unknown[] }).stops ?? []).toHaveLength(0);
    const ok = resume(capEnv);
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    expect(ok.stdout).toContain('resumed');
  }, 120_000);
});
