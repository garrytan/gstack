/**
 * GSTA-167 calls PR 2: the staged pass manifest (lib/review-pass.ts), its bin commands, and the
 * checked-in Capy pass program (lib/capy-review-pass.js) run against a fake host whose shell is real.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promptHash } from '../lib/review-brief';
import { CHUNK_CHARS, chunkCount, chunkOf, markReader, renderStage, specialistFindings, type Manifest } from '../lib/review-pass';
import { FIXTURE_MARKER } from '../lib/fixture-marker';
import { SPECIALISTS } from '../lib/review-depth';
import { ROOT, BIN, texts, SHA, spec, tmp, manifest, collectAll, writeManifestFile, repo, treeLine, host, PROGRAM, AsyncFunction, runPass, bin } from './helpers/review-pass-harness';

describe('pass manifest', () => {
  test('buildManifest and pass refuse a --ledger outside --out before writing any event; a ledger inside --out works', () => {
    const out = tmp('rp-ledger-out-');
    const other = tmp('rp-ledger-other-');
    const outside = path.join(other, 'review-ledger.jsonl');
    expect(() => manifest([spec('testing')], { out, ledger: outside })).toThrow(/outside --out/);
    expect(() => manifest([spec('testing')], { out, ledger: path.join(out, 'sub', 'review-ledger.jsonl') })).toThrow(/outside --out/);
    for (const reserved of ['merged.jsonl', 'pass-manifest.json', 'judged.jsonl']) {
      expect(() => manifest([spec('testing')], { out, ledger: path.join(out, reserved) })).toThrow(/collides with pass-owned file/);
    }
    expect(fs.existsSync(outside)).toBe(false);
    expect(fs.existsSync(path.join(out, 'pass-manifest.json'))).toBe(false);
    const inside = path.join(out, 'custom-ledger.jsonl');
    const ok = manifest([spec('testing')], { out, ledger: inside });
    expect(ok.ledger).toBe(path.resolve(inside));
    expect(ok.merged).toBe(path.join(path.resolve(out), 'merged.jsonl'));

    const { dir, env } = repo();
    const p1 = path.join(dir, '.state/run/p1');
    const p1Voices = path.join(dir, '.state/run/p1-voices');
    const p1Ledger = path.join(p1, 'review-ledger.jsonl');
    expect(bin(dir, env, ['pass', '--base', 'main', '--out', p1, '--pass', 'p1', '--', '--depth-floor', 'full']).status).toBe(0);
    const ledgerBefore = fs.readFileSync(p1Ledger, 'utf8');
    const cross = bin(dir, env, ['pass', '--base', 'main', '--out', p1Voices, '--pass', 'p1v', '--voices', '--ledger', p1Ledger, '--', '--depth-floor', 'full']);
    expect(cross.status).toBe(1);
    expect(cross.stderr).toContain('outside --out');
    expect(fs.existsSync(p1Voices)).toBe(false);
    expect(fs.readFileSync(p1Ledger, 'utf8')).toBe(ledgerBefore);
    const sameDir = path.join(dir, '.state/run/p2');
    const sameLedger = path.join(sameDir, 'alt-ledger.jsonl');
    const same = bin(dir, env, ['pass', '--base', 'main', '--out', sameDir, '--pass', 'p2', '--ledger', sameLedger, '--', '--depth-floor', 'full']);
    expect(same.status, same.stdout + same.stderr).toBe(0);
    expect(fs.existsSync(sameLedger)).toBe(true);
    const mismatchResume = bin(dir, env, ['pass', '--base', 'main', '--out', sameDir, '--pass', 'p2', '--ledger', path.join(sameDir, 'other.jsonl'), '--', '--depth-floor', 'full']);
    expect(mismatchResume.status).toBe(1);
    expect(mismatchResume.stderr).toContain('uses ledger');
    const legacyOut = path.join(dir, '.state/run/p1-legacy-voices');
    fs.mkdirSync(legacyOut, { recursive: true });
    const legacyManifest = JSON.parse(fs.readFileSync(path.join(p1, 'pass-manifest.json'), 'utf8'));
    legacyManifest.pass = 'p1legacy';
    legacyManifest.out = legacyOut;
    legacyManifest.merged = path.join(legacyOut, 'merged.jsonl');
    legacyManifest.voices_only = true;
    legacyManifest.readers = [{ reader: 'adversarial-native', stage: 'voices', title: 'ship p1legacy adversarial-native', state: 'planned', role: 'adversarial-native', effort: 'full' }];
    const legacyFile = path.join(legacyOut, 'pass-manifest.json');
    fs.writeFileSync(legacyFile, JSON.stringify(legacyManifest, null, 2));
    const resumedLegacy = bin(dir, env, ['pass', '--base', 'main', '--out', legacyOut, '--pass', 'p1legacy', '--voices', '--', '--depth-floor', 'full']);
    expect(resumedLegacy.status).toBe(1);
    expect(resumedLegacy.stderr).toContain('outside --out');
    const stagedLegacy = bin(dir, env, ['stage', '--manifest', legacyFile, '--stage', 'voices']);
    expect(stagedLegacy.status).toBe(1);
    expect(stagedLegacy.stderr).toContain('outside --out');
    expect(fs.readFileSync(p1Ledger, 'utf8')).toBe(ledgerBefore);
  }, 180_000);

  test('stages follow the plan: specialists, Red Team, voices; batched light depth keeps its checklists and exclusions; a fix-check needs its files', () => {
    const m = manifest([spec('testing'), { role: 'red-team', name: 'red-team', effort: 'full', exclude: [] }, { role: 'adversarial-native', name: 'adversarial', effort: 'full', exclude: [] }, { role: 'outside-voice', name: 'outside-voice', effort: 'host', exclude: [] }]);
    expect(m.readers.map(r => [r.reader, r.stage, r.title])).toEqual([
      ['specialist/testing', 'specialists', 'ship p1 specialist/testing'], ['red-team', 'red-team', 'ship p1 red-team'],
      ['adversarial-native', 'voices', 'ship p1 adversarial-native'], ['outside-voice', 'voices', 'ship p1 outside-voice']]);
    expect(m.stack).toBe('node');
    expect(m.test_fw).toBe('unknown');
    const light = manifest([{ role: 'specialist', name: 'batched', effort: 'full', exclude: [':(exclude)docs/a.md'], checklists: ['testing', 'red-team'] }]);
    expect(light.readers[0]).toMatchObject({ reader: 'specialist-batched', role: 'specialist-batched', exclude: "-- . ':(exclude)docs/a.md'", checklists: ['testing', 'red-team'] });
    expect(() => manifest([{ role: 'fix-check', name: 'fix-check', effort: 'full', exclude: [] }])).toThrow(/the plan dispatches a fix-check: pass needs --fix-list, --hunks and --tests/);
    // The batched reviewer receives every required checklist inline in its brief, never an off-checkout path.
    renderStage(light, 'specialists', texts, () => '');
    const lightBrief = fs.readFileSync(light.readers[0]!.file!, 'utf8');
    expect(lightBrief).toContain('Read each included checklist below (testing, cross-cutting) (tag each finding');
    expect(lightBrief).toContain('## Required checklist: testing');
    expect(lightBrief).toContain('## Required checklist: cross-cutting');
    expect(lightBrief).not.toContain(path.join(ROOT, 'review/specialists/testing.md'));
  });

  test('a manifest render is byte for byte the render CLI\'s brief for the same slots', () => {
    const m = manifest([spec('security', [':(exclude)test/x.ts'])]);
    renderStage(m, 'specialists', texts, () => '');
    const out = tmp('rp-cli-');
    const r = spawnSync(path.join(BIN, 'gstack-review-dispatch'), ['render', '--role', 'specialist', '--name', 'security', '--out', out, '--diff-base', SHA, '--stack', 'node', '--test-fw', 'unknown', '--exclude', "-- . ':(exclude)test/x.ts'"], { encoding: 'utf8', timeout: 30_000 });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('sha256=' + m.readers[0]!.sha256);
    expect(fs.readFileSync(m.readers[0]!.file!, 'utf8')).toBe(fs.readFileSync(path.join(out, 'specialist-security.prompt.md'), 'utf8'));
  });

  test('the Red Team renders only after every earlier reader is collected, from the specialists\' merged lines byte for byte', () => {
    const m = manifest([spec('testing'), spec('security'), { role: 'red-team', name: 'red-team', effort: 'full', exclude: [] }]);
    renderStage(m, 'specialists', texts, () => '');
    expect(() => renderStage(m, 'red-team', texts, () => '')).toThrow(/still open: specialist\/testing, specialist\/security/);
    const lines = [{ id: 'specialist/testing#1', reader: 'specialist/testing', label: 'High', raw: 'High: a — ü', output_sha256: 'x' }, { id: 'red-team#1', reader: 'red-team', label: 'Low', raw: 'Low: b', output_sha256: 'y' }];
    fs.writeFileSync(m.merged, lines.map(l => JSON.stringify(l) + '\n').join(''));
    collectAll(m, 'specialists');
    renderStage(m, 'red-team', texts, () => '');
    const findings = fs.readFileSync(path.join(m.out, 'briefs/specialist-findings.jsonl'), 'utf8');
    expect(findings).toBe(JSON.stringify(lines[0]) + '\n');
    expect(findings).toBe(specialistFindings(m.merged));
    const rt = m.readers.find(r => r.reader === 'red-team')!;
    expect(rt.findings_sha256).toBe(promptHash(findings));
    const brief = fs.readFileSync(rt.file!, 'utf8');
    expect(brief).toContain('reviewed by 2 specialists');
    const batched = manifest([{ role: 'specialist', name: 'batched', effort: 'medium', exclude: [], checklists: ['testing', 'security', 'state-machines'] }, { role: 'red-team', name: 'red-team', effort: 'full', exclude: [] }]);
    renderStage(batched, 'specialists', texts, () => '');
    collectAll(batched, 'specialists');
    renderStage(batched, 'red-team', texts, () => '');
    expect(fs.readFileSync(batched.readers[1]!.file!, 'utf8')).toContain('reviewed by 3 specialists');
    expect(brief).toContain(findings.trim());
  });

  test('reader states move forward only: intent before create, a path with created or queued', () => {
    const m = manifest([spec('testing')]);
    renderStage(m, 'specialists', texts, () => '');
    expect(() => markReader(m, 'specialist/testing', 'created', { path: '1' })).toThrow(/cannot become created/);
    markReader(m, 'specialist/testing', 'intent');
    expect(() => markReader(m, 'specialist/testing', 'created')).toThrow(/only with its subagent path/);
    markReader(m, 'specialist/testing', 'queued', { path: '4' });
    markReader(m, 'specialist/testing', 'created');
    expect(() => markReader(m, 'specialist/testing', 'intent')).toThrow(/cannot become intent/);
    expect(m.readers[0]).toMatchObject({ state: 'created', path: '4' });
  });

  // Value: protects=an unreadable extra prompt stops as a BriefError naming the reader; fails_when=a directory prompt_file throws a raw
  //   EISDIR from the QA guard's read (GST-450 adversarial #4); seam=none
  test('a directory extra prompt stops as an unreadable prompt file, not a raw read error', () => {
    const d = manifest([spec('testing')], { extras: [{ name: 'plan', prompt_file: tmp('rp-qa-') }] });
    expect(() => renderStage(d, 'specialists', texts, () => '')).toThrow(/cannot read audit\/plan's prompt file/);
  });

  // The outside voice now reads its diff from a file (test/review-depth-lean.test.ts), so a large brief here is an audit
  // reader's prompt file carrying the same bytes.
  test('a brief over 1 MiB with invalid UTF-8 in it travels in bounded chunks that rejoin to the rendered sha', () => {
    const big = path.join(tmp('rp-big-'), 'plan.md');
    fs.writeFileSync(big, Buffer.concat([Buffer.from('+line \u00e9\n'.repeat(90_000)), Buffer.from([0xff, 0xfe, 0x0a]), Buffer.from('+"quoted" \\ back\n'.repeat(20_000))]));
    const m = manifest([], { extras: [{ name: 'plan', prompt_file: big }] });
    renderStage(m, 'specialists', texts, () => '');
    const r = m.readers[0]!;
    const text = fs.readFileSync(r.file!, 'utf8');
    expect(Buffer.byteLength(text)).toBeGreaterThan(1024 * 1024);
    expect(r.chunks).toBe(chunkCount(text));
    let joined = '';
    for (let i = 0; i < r.chunks!; i++) {
      const c = spawnSync(path.join(BIN, 'gstack-review-dispatch'), ['chunk', '--manifest', writeManifestFile(m), '--reader', 'audit/plan', '--index', String(i)], { encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
      expect(c.status, c.stderr).toBe(0);
      const [head, body] = c.stdout.split('\n');
      expect(head).toBe('BRIEF_CHUNK: reader=audit/plan index=' + i + ' of=' + r.chunks + ' sha256=' + r.sha256);
      expect(Buffer.byteLength(body!)).toBeLessThan(1024 * 1024);
      joined += JSON.parse(body!);
    }
    expect(promptHash(joined)).toBe(r.sha256!);
    expect(() => chunkOf(text, r.chunks!)).toThrow(/outside/);
    expect(chunkOf(text, 0).length).toBe(CHUNK_CHARS);
  });
});

describe('the targeted reader in a pass (GST-257 on main)', () => {
  // Value: protects=a pass whose plan dispatches the targeted reader stages it with Step 11's voices on the merge base, its brief byte for byte the render CLI's, and its ledger row carrying the classes, rules, brief and patch the receipt's review_targeted record reads; fails_when=the manifest refuses or drops the targeted role, renders it on another base, or writes a rendered row verify --targeted-out cannot use;
  //   why_new=#3671 added the targeted reader after PR 2's manifest; seam=none; no_claim=the reader's findings
  test('a secret-path diff stages the targeted reader with the voices, identical to the render CLI, with its targeted ledger fields', () => {
    const { dir, env } = repo();
    const sh = (c: string) => { const r = spawnSync('bash', ['-c', c], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
    sh("echo 'export const apiKeyName = \"X\";' > src/secrets.ts && git add -A && git commit -qm secret");
    const out = path.join(dir, '.state/run/p1');
    const p = bin(dir, env, ['pass', '--base', 'main', '--out', out, '--pass', 't1p1', '--', '--depth-floor', 'full']);
    expect(p.status, p.stdout + p.stderr).toBe(0);
    expect(p.stdout).toMatch(/^DISPATCH: targeted /m);
    const mf = path.join(out, 'pass-manifest.json');
    let m = JSON.parse(fs.readFileSync(mf, 'utf8')) as Manifest;
    const t = m.readers.find(r => r.role === 'targeted')!;
    expect(t).toMatchObject({ reader: 'targeted', stage: 'voices', classes: ['secret'] });
    const mergeBase = sh('git merge-base main HEAD').trim();
    expect(t.diff_base).toBe(mergeBase);
    for (const st of ['specialists', 'red-team']) {
      if (st === 'red-team') expect(bin(dir, env, ['stage', '--manifest', mf, '--stage', st]).status).toBe(0);
      m = JSON.parse(fs.readFileSync(mf, 'utf8')) as Manifest;
      for (const r of m.readers.filter(x => x.stage === st)) for (const [s, extra] of [['intent', []], ['created', ['--path', '1']], ['collected', []]] as const) expect(bin(dir, env, ['mark', '--manifest', mf, '--reader', r.reader, '--state', s, ...extra]).status).toBe(0);
    }
    const v = bin(dir, env, ['stage', '--manifest', mf, '--stage', 'voices']);
    expect(v.status, v.stdout + v.stderr).toBe(0);
    m = JSON.parse(fs.readFileSync(mf, 'utf8')) as Manifest;
    const staged = m.readers.find(r => r.role === 'targeted')!;
    const cli = bin(dir, env, ['render', '--role', 'targeted', '--classes', 'secret', '--base', 'main', '--diff-base', mergeBase, '--out', path.join(dir, '.state/cli'), '--stack', m.stack, '--test-fw', m.test_fw, ...(staged.exclude ? ['--exclude', staged.exclude] : [])]);
    expect(cli.status, cli.stdout + cli.stderr).toBe(0);
    expect(cli.stdout).toContain('sha256=' + staged.sha256);
    const row = fs.readFileSync(m.ledger, 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(e => e.event === 'rendered' && e.reader === 'targeted');
    const cliRow = fs.readFileSync(path.join(dir, '.state/cli/review-ledger.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).at(-1);
    for (const k of ['classes', 'rules', 'brief_sha', 'diff_base', 'patch_id', 'sha256']) expect(row[k]).toEqual(cliRow[k]);
  }, 180_000);
});

describe('the targeted-only read in the Capy pass program (GST-1598, GST-1607)', () => {
  // Value: protects=a NEXT: targeted manifest driven through the checked-in pass program runs its one targeted reader (voices stage)
  //   and ends on NEXT: judge; fails_when=the program runs only first, specialists and red-team for a targeted manifest, so it creates
  //   no reader (lib/capy-review-pass.js activated voices only for fix-check); seam=lib/capy-review-pass.js stage selection;
  //   no_claim=what the reader finds
  test('a targeted-only manifest creates the one targeted reader', async () => {
    const { dir, env } = repo();
    const sh = (c: string) => { const r = spawnSync('bash', ['-c', c], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
    sh("printf 'export const spendCapUsd = 25;\\n' > src/billing.ts && git add -A && git commit -qm money");
    const read = sh('git rev-parse HEAD').trim();
    const plan = spawnSync(path.join(BIN, 'gstack-review-plan'), ['--base', 'main', '--gate-tagged', '0', '--json'], { cwd: dir, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    const ran = JSON.parse(plan.stdout).targeted.targeted_patch_id as string;
    sh("mkdir -p changelog.d && echo '- Each PR eval run now costs about $4.20.' > changelog.d/cost.md && git add -A && git commit -qm claim");
    const h = host(dir, env);
    const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'td1p1', planFlags: ['--gate-tagged', '0', '--pass', '2', '--last', 'full', '--range-base', read, '--targeted-ran', ran] });
    expect(res).toContain('NEXT: targeted');
    expect(h.creates.map(c => c.title)).toEqual(['ship td1p1 targeted']);
    expect(res).toContain('NEXT: judge');
  }, 180_000);
});

describe('a large diff (GST-507)', () => {
  // Value: protects=a pass on a results PR with thousands of files reads gstack-review-plan's whole JSON plan through the pipe and stages its readers; fails_when=either bin exits before its stdout drains, so the plan JSON arrives cut short and pass dies on JSON.parse;
  //   why_new=HARN-1 hit it on a 4,000-file receipt tree (a 1.39 MB plan); seam=none; no_claim=what reviewers read on a large diff (GST-508)
  test('a 4,000-file diff round-trips a plan JSON over 1 MB and pass stages its readers', () => {
    const { dir, env } = repo();
    const files = 4000;
    const made = spawnSync('bash', ['-c', `for d in $(seq 1 40); do p=receipts/harness-evals-lane-b-results-run-$d/per-case-receipts/skill-behavior-panel; mkdir -p $p; for i in $(seq 1 100); do echo "{\\"case\\":$i}" > $p/receipt-for-case-number-$i-trial-a.json; done; done && git add -A && git commit -qm receipts`], { cwd: dir, env, encoding: 'utf8', timeout: 120_000 });
    expect(made.status, made.stderr).toBe(0);
    const plan = spawnSync(path.join(BIN, 'gstack-review-plan'), ['--base', 'main', '--json'], { cwd: dir, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    expect(plan.status, plan.stderr).toBe(0);
    expect(plan.stdout.length).toBeGreaterThan(1_000_000);
    expect((JSON.parse(plan.stdout) as { paths: string[] }).paths.filter(p => p.startsWith('receipts/'))).toHaveLength(files);
    const out = path.join(dir, '.state/run/p1');
    const p = spawnSync(path.join(BIN, 'gstack-review-dispatch'), ['pass', '--base', 'main', '--out', out, '--pass', 'big-p1'], { cwd: dir, env, encoding: 'utf8', timeout: 180_000 });
    expect(p.status, p.stdout + p.stderr).toBe(0);
    expect(p.stdout).toMatch(/^MANIFEST: file=.* pass=big-p1 readers=[1-9]/m);
  }, 300_000);
});

describe('the pass resolves --base the way preflight does', () => {
  function withOrigin(stale: boolean) {
    const { dir, env } = repo();
    const sh = (c: string) => { const r = spawnSync('bash', ['-c', c], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }); if (r.status !== 0) throw new Error(c + ': ' + r.stderr); return r.stdout.trim(); };
    const origin = tmp('rp-origin-');
    sh('git init -q --bare "$0" && git remote add origin "$0"'.split('$0').join(origin));
    if (stale) {
      sh('git checkout -q main && echo "# base" > BASE.md && git add BASE.md && git commit -qm m2 && git push -q origin main && git reset -q --hard HEAD~1 && git checkout -q feat && git merge -q --no-edit origin/main');
    } else {
      sh('git push -q origin main && git fetch -q origin && git branch -D main');
    }
    return { dir, env, originMain: sh('git rev-parse origin/main') };
  }
  // Value: protects=a checkout whose local main is missing or behind origin/main reviews the same fork point preflight merged, not a stale one or none; fails_when=pass resolves --base against the local branch only (replay C5-36: BRIEF_RENDER_FAILED: no merge base between main and HEAD);
  //   why_new=identity checks ran with local main equal to origin/main; seam=gstack-review-dispatch pass; no_claim=hosts whose remote is not named origin
  test.each([['no local main', false], ['a local main behind origin/main', true]])('%s: diff base is the fork point with origin/main, briefs byte for byte the render CLI there', (_, stale) => {
    const { dir, env, originMain } = withOrigin(stale as boolean);
    const out = path.join(dir, '.state/run/p1');
    const r = bin(dir, env, ['pass', '--base', 'main', '--out', out, '--pass', 'x22p1', '--', '--depth-floor', 'full']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const m = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8'));
    expect(m.diff_base).toBe(originMain);
    const spec = m.readers.find((x: { role?: string }) => x.role === 'specialist-batched');
    const cli = bin(dir, env, ['render', '--role', 'specialist-batched', '--out', path.join(dir, '.state/cli'), '--diff-base', originMain, '--checklists', spec.checklists.join(','), '--stack', m.stack, '--test-fw', m.test_fw]);
    expect(cli.status, cli.stderr).toBe(0);
    expect(fs.readFileSync(spec.file, 'utf8')).toBe(fs.readFileSync(path.join(dir, '.state/cli/specialist-batched.prompt.md'), 'utf8'));
  }, 120_000);
});

describe('the Capy skill loader', () => {
  // The loader is copied from capy/skill/gstack/SKILL.md with only its placeholders filled, so a drift in either breaks here.
  test('runs the served program unchanged and the pass notes its readers in the budget', async () => {
    const skill = fs.readFileSync(path.join(ROOT, 'capy/skill/gstack/SKILL.md'), 'utf8');
    const at = skill.indexOf('one call to the checked-in pass program');
    const open = skill.indexOf('(fill only `input`): `', at) + '(fill only `input`): `'.length;
    const code = skill.slice(open, skill.indexOf('`', open));
    const { dir, env } = repo();
    const launch = path.join(dir, '.state/launch.env');
    const rec = path.join(dir, '.state/rec.md');
    fs.mkdirSync(path.dirname(launch), { recursive: true });
    fs.writeFileSync(launch, '');
    expect(spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --reading 1000 --credits 1', '_', rec], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    const filled = code.split('<launch file>').join(launch).split('<base>').join('main').split('<run dir>/p<n>').join(path.join(dir, '.state/run/p1'))
      .split('<run>-p<n>').join('x10p1').split('<jam id>').join('jam_test').split('<rec>').join(rec).split('<your model id>').join('anthropic/claude-opus-5-5').split('<repo>').join(dir);
    expect(filled).not.toMatch(/<[a-z ]+>/);
    const h = host(dir, env);
    const res = await new AsyncFunction('tools', 'sleep', 'now', filled)(h.tools, h.sleep, h.now);
    expect(res.split('\n')[0]).toBe('PROGRAM: v1 sha256=' + promptHash(PROGRAM) + ' bytes=' + Buffer.byteLength(PROGRAM));
    expect(res).toMatch(/REVIEW_LOG_START: review token=\S+/);
    expect(res).toMatch(/NOTE: \S+ used=\d+ credits=\S+ readers=\d+/);
    expect(res).toContain('NEXT: judge (Phase 4)');
    expect(h.creates.length).toBeGreaterThan(0);
  }, 180_000);
});


describe('round 2 after a small blocker fix is a full pass in the manifest (GST-619, GST-3562 part 3)', () => {
  // Value: protects=the pass command plans the full round 2 gstack-review-plan writes after a small blocking fix, invoked as GEVA-2 ran it: every reader is in the manifest (the full-effort Red Team, the native adversarial, the pending outside voice), no fix-check is named outside it, a resumed pass resumes them, and --diff-base reaches every reader; fails_when=pass plans a scoped step again, names a fix-check outside the manifest whose reply never reaches verify or judge, or a reader ignores --diff-base;
  //   why_new=GST-3562 part 3 (Captain GStack Minder, 2026-11-24: the scoped pass's fix-check ran outside the pass record); GEVA-82 on 1.91.379.0 hit BRIEF_RENDER_FAILED on the scoped pass it replaces; seam=none; no_claim=what the readers find
  function round2(flags: string[], diffBase?: 'merge' | 'range') {
    const { dir, env } = repo();
    const sh = (c: string) => { const r = spawnSync('bash', ['-c', c], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };
    const mergeBase = sh('git merge-base main HEAD');
    const rangeBase = sh('git rev-parse HEAD');
    sh('for i in $(seq 1 24); do echo "export const f$i = $i;" >> src/fix.ts; done && git add -A && git commit -qm "fix: pre-landing review fixes"');
    const out = path.join(dir, '.state/run/p2');
    const extras = path.join(dir, '.state/extras.json');
    fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.state/plan.md'), 'Check the plan items against the fix.\n');
    fs.writeFileSync(extras, JSON.stringify([{ name: 'plan', prompt_file: path.join(dir, '.state/plan.md') }]));
    const args = ['pass', '--base', 'main', '--out', out, '--pass', 'p2', '--extras', extras, ...(diffBase ? ['--diff-base', diffBase === 'merge' ? mergeBase : rangeBase] : []), '--', '--pass', '1', '--last', 'full', '--pass1-depth', 'standard', '--fixed-blocking', ...flags, '--range-base', rangeBase.slice(0, 7)];
    const p = bin(dir, env, args);
    expect(p.status, p.stdout + p.stderr).toBe(0);
    expect(p.stdout).toMatch(/^NEXT: full .*never a scoped pass/m);
    expect(p.stdout).not.toMatch(/^FIX_CHECK:/m);
    const mf = path.join(out, 'pass-manifest.json');
    return { dir, env, args, mf, mergeBase, rangeBase, stdout: p.stdout, m: JSON.parse(fs.readFileSync(mf, 'utf8')) as Manifest };
  }
  const settle = (s: ReturnType<typeof round2>, stage: string) => {
    if (stage !== 'specialists') expect(bin(s.dir, s.env, ['stage', '--manifest', s.mf, '--stage', stage]).status).toBe(0);
    const m = JSON.parse(fs.readFileSync(s.mf, 'utf8')) as Manifest;
    const reply = path.join(s.dir, '.state/reply.txt');
    fs.writeFileSync(reply, treeLine(s.dir) + 'NO FINDINGS\n');
    for (const r of m.readers.filter(x => x.stage === stage)) for (const [st, extra] of [['intent', []], ['created', ['--path', '1']], ['collected', r.reader.startsWith('audit/') ? ['--output', reply] : []]] as const) expect(bin(s.dir, s.env, ['mark', '--manifest', s.mf, '--reader', r.reader, '--state', st, ...extra]).status).toBe(0);
    return JSON.parse(fs.readFileSync(s.mf, 'utf8')) as Manifest;
  };

  test('GEVA-2\'s invocation: every reader, the full-effort Red Team and the pending Step 11 voices included, is in the manifest, and no fix-check runs outside it', () => {
    const s = round2([]);
    expect(s.m.next).toBe('full');
    expect(s.m.diff_base).toBe(s.mergeBase);
    expect(s.m.readers.map(r => [r.reader, r.diff_base ?? null])).toEqual([['specialist-batched', null], ['red-team', null], ['adversarial-native', null], ['outside-voice', null], ['audit/plan', null]]);
    expect(s.m.readers.find(r => r.reader === 'red-team')).toMatchObject({ effort: 'full' });
    expect(s.m.readers.find(r => r.reader === 'red-team')!.exclude).toBeUndefined();
    const again = bin(s.dir, s.env, s.args);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).not.toMatch(/^FIX_CHECK:/m);
    expect(again.stdout).toContain(`readers=${s.m.readers.length} resumed`);
  }, 120_000);

  test('after Step 11 ran (--adversarial-ran), the driver\'s --diff-base RANGE_BASE stages every reader on the fix range, the native adversarial included', () => {
    const s = round2(['--adversarial-ran'], 'range');
    expect(s.m.diff_base).toBe(s.rangeBase);
    expect(s.m.readers.map(r => [r.reader, r.diff_base ?? null])).toEqual([['specialist-batched', null], ['red-team', null], ['adversarial-native', null], ['outside-voice', null], ['audit/plan', null]]);
  }, 120_000);

  // Value: protects=an explicit --diff-base reaches every reader, the Red Team included; fails_when=a round 2 asked to read the whole branch still stages its Red Team on the fix range; why_new=GST-738 (outside voice); seam=none; no_claim=none
  test('an explicit --diff-base on the merge base widens the Red Team too (GST-738)', () => {
    const s = round2([], 'merge');
    expect(s.m.diff_base).toBe(s.mergeBase);
    const m = settle(s, 'specialists') && settle(s, 'red-team');
    const redTeam = fs.readFileSync(m.readers.find(r => r.reader === 'red-team')!.file!, 'utf8');
    expect({ diffBase: m.readers.find(r => r.reader === 'red-team')!.diff_base ?? null, reads: redTeam.includes(s.mergeBase) }).toEqual({ diffBase: null, reads: true });
  }, 120_000);
});

describe('the read-only final review reads the whole PR diff (GST-3562 A)', () => {
  // Value: protects=the read-only final review of a PR at its round cap is staged on the merge base even when the driver passes the fix range as --diff-base, and the pass says no fix round follows; fails_when=the dispatcher honors --diff-base on that plan, or prints no READ_ONLY line;
  //   why_new=#4741 round-1 second-model finding (the driver sends RANGE_BASE on every full repeat); seam=none; no_claim=the edit guard's prose is followed
  test('an explicit --diff-base on the fix range is ignored and the whole branch is reviewed', () => {
    const { dir, env } = repo();
    const sh = (c: string) => { const r = spawnSync('bash', ['-c', c], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };
    const mergeBase = sh('git merge-base main HEAD');
    const rangeBase = sh('git rev-parse HEAD');
    sh('for i in $(seq 1 24); do echo "export const f$i = $i;" >> src/fix.ts; done && git add -A && git commit -qm "fix: pre-landing review fixes"');
    const out = path.join(dir, '.state/run/p2');
    const p = bin(dir, env, ['pass', '--base', 'main', '--out', out, '--pass', 'p2', '--diff-base', rangeBase, '--', '--prior-rounds', '1', '--prior-full', '1', '--pass', '1', '--last', 'full', '--pass1-depth', 'standard', '--fixed-blocking', '--adversarial-ran', '--range-base', rangeBase.slice(0, 7)]);
    expect(p.status, p.stdout + p.stderr).toBe(0);
    expect(p.stdout).toMatch(/^NEXT: full \(read-only final review \(R51\)/m);
    expect(p.stdout).toContain(`READ_ONLY: the final review reads the whole PR diff from the merge base (--diff-base ${rangeBase} ignored); no fix round follows it`);
    const m = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8')) as Manifest;
    expect(m.diff_base).toBe(mergeBase);
    expect(m.readers.every(r => (r.diff_base ?? m.diff_base) === mergeBase)).toBe(true);
  }, 120_000);

  // Value: protects=a new /ship run on a PR whose two full rounds are spent plans its pass 1 as the read-only final review, so the dispatcher
  //   ignores --diff-base and prints READ_ONLY there too; fails_when=prCapped's cross-run path drops the readOnly flag;
  //   why_new=#4741 round-2 note (prCapped's cross-run path, GST-3562 part 2); seam=none; no_claim=the edit guard's prose is followed
  test('a new run on a PR past its round cap is read-only too, whatever --diff-base it is given', () => {
    const { dir, env } = repo();
    const sh = (c: string) => { const r = spawnSync('bash', ['-c', c], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };
    const mergeBase = sh('git merge-base main HEAD');
    const oldHead = sh('git rev-parse HEAD');
    sh('echo "export const later = 1;" >> src/fix.ts && git add -A && git commit -qm "fix: change after the last round"');
    const out = path.join(dir, '.state/run/p1');
    const p = bin(dir, env, ['pass', '--base', 'main', '--out', out, '--pass', 'p1', '--diff-base', oldHead, '--', '--prior-rounds', '2', '--prior-full', '2']);
    expect(p.status, p.stdout + p.stderr).toBe(0);
    expect(p.stdout).toMatch(/^NEXT: full \(read-only final review \(R51\): this PR already had 2 full review rounds/m);
    expect(p.stdout).toContain(`READ_ONLY: the final review reads the whole PR diff from the merge base (--diff-base ${oldHead} ignored); no fix round follows it`);
    const m = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8')) as Manifest;
    expect(m.diff_base).toBe(mergeBase);
  }, 120_000);
});

describe('the fetch sweep quarantines a stage that fetched (GST-1322 PR B)', () => {
  const clone = (at: string) => { fs.mkdirSync(at, { recursive: true }); expect(spawnSync('bash', ['-c', 'git init -q && git remote add origin https://github.com/sealed-org/BEAM.git'], { cwd: at, encoding: 'utf8', timeout: 30_000 }).status).toBe(0); };
  const made: string[] = [];
  afterAll(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
  // Value: protects=a stage whose reader cloned a network repository is quarantined (reply out of merged.jsonl and the Red Team brief), reruns once as <reader>#2, and verifies clean only after the rerun sweeps clean; fails_when=the sweep runs outside the stage window, the quarantined findings reach the Red Team, or verify certifies the first attempt;
  //   why_new=gbrain-evals #362 (an unprompted 4.2 GB clone by a reader); seam=lib/capy-review-pass.js stage boundaries; no_claim=which reader of the stage fetched (Capy exposes no reader id)
  test('a clone during the specialists stage quarantines it, blocks the rerun while the clone exists, then reruns each slot once and verifies clean', async () => {
    const { dir, env } = repo();
    made.push(dir);
    const out = path.join(dir, '.state/run/p1');
    const beam = path.join(dir, '.state/BEAM');
    const h = host(dir, env, { output: t => { if (t === 'ship f1p1 specialist-batched') { clone(beam); return 'High: src/a.ts:3 SEALED-QUOTE leaked from the clone'; } return 'NO FINDINGS'; } });
    const blocked = await runPass(h, { base: 'main', out, pass: 'f1p1', planFlags: ['--depth-floor', 'full'] });
    expect(blocked).toContain('FETCH_VIOLATION: stage=specialists attempt=1 kind=repo path=' + "'" + fs.realpathSync(beam) + "'");
    expect(blocked).toContain('KEEP: ' + "'" + fs.realpathSync(beam) + "'");
    expect(blocked).toMatch(/^RERUN: stage=specialists readers=\S*specialist-batched#2/m);
    expect(blocked).toContain('FETCH_RERUN_BLOCKED: stage=specialists attempt=2 path=' + "'" + fs.realpathSync(beam) + "'");
    expect(h.creates.map(c => c.title)).not.toContain('ship f1p1 specialist-batched#2');
    fs.rmSync(beam, { recursive: true, force: true });
    const res = await runPass(h, { base: 'main', out, pass: 'f1p1', planFlags: ['--depth-floor', 'full'] });
    expect(res).toContain('NEXT: judge (Phase 4)');
    const m = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8')) as Manifest;
    const first = m.readers.find(r => r.reader === 'specialist-batched')!;
    expect(first.superseded_by).toBe('specialist-batched#2');
    expect(fs.statSync(first.quarantined!.file).mode & 0o777).toBe(0o600);
    expect(h.creates.map(c => c.title)).toContain('ship f1p1 specialist-batched#2');
    expect(fs.existsSync(m.merged) ? fs.readFileSync(m.merged, 'utf8') : '').not.toContain('SEALED-QUOTE');
    expect(h.creates.find(c => c.title === 'ship f1p1 red-team')!.prompt).not.toContain('SEALED-QUOTE');
    expect(res).not.toContain('SEALED-QUOTE');
    expect(m.sweeps?.specialists).toMatchObject({ attempt: 2, end: { verdict: 'clean' } });
    expect(bin(dir, env, ['judge', '--ledger', m.ledger, '--merged', m.merged, '--judged', path.join(out, 'judged.jsonl')]).status).toBe(0);
    const v = bin(dir, env, ['verify', '--ledger', m.ledger]);
    expect(v.stdout).toMatch(/^FETCH f1p1\/specialists#1 RESOLVED found=1/m);
    expect(v.stdout).toMatch(/^BRIEF specialist-batched SUPERSEDED .* quarantined$/m);
    expect(v.stdout, v.stdout).toContain('VERIFY: clean');
  }, 240_000);

  // Value: protects=a rerun reader can never read what attempt 1 fetched and sweep clean: while any path attempt 1 found exists, the rerun dispatches no reader and verify keeps refusing;
  //   fails_when=the #2 readers start beside the kept clone, sweep clean, and their findings (read from the clone) reach merged.jsonl with verify RESOLVED; why_new=ship-c-p1 red-team#2 (CRITICAL; the Captain's ruling C on #4011);
  //   seam=gstack-review-dispatch sweep --phase start; no_claim=that the kept path is safe to keep
  test('a rerun reader cannot open attempt 1\'s kept clone: the rerun start refuses, dispatches nothing and verify stays dirty', async () => {
    const { dir, env } = repo();
    made.push(dir);
    const out = path.join(dir, '.state/run/p1');
    const beam = path.join(dir, '.state/BEAM');
    const h = host(dir, env, { output: t => { if (t === 'ship f3p1 specialist-batched') clone(beam); if (t === 'ship f3p1 specialist-batched#2' && fs.existsSync(beam)) return 'High: src/a.ts:3 SEALED-QUOTE read from the kept clone'; return 'NO FINDINGS'; } });
    let res = await runPass(h, { base: 'main', out, pass: 'f3p1', planFlags: ['--depth-floor', 'full'] });
    for (let i = 0; i < 4 && res.includes('NEXT: poll'); i++) res = await runPass(h, { base: 'main', out, pass: 'f3p1', planFlags: ['--depth-floor', 'full'] });
    const kept = fs.realpathSync(beam);
    expect(res).toContain("FETCH_RERUN_BLOCKED: stage=specialists attempt=2 path='" + kept + "'");
    expect(res).toMatch(/STOP: gstack-review-dispatch sweep --stage specialists --phase start exited 3/);
    expect(res).not.toContain('NEXT: judge');
    expect(res).not.toContain('SEALED-QUOTE');
    expect(h.creates.map(c => c.title)).not.toContain('ship f3p1 specialist-batched#2');
    expect(fs.existsSync(beam)).toBe(true);
    const m = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8')) as Manifest;
    expect(fs.existsSync(m.merged) ? fs.readFileSync(m.merged, 'utf8') : '').not.toContain('SEALED-QUOTE');
    const v = bin(dir, env, ['verify', '--ledger', m.ledger]);
    expect(v.status).toBe(1);
    expect(v.stdout).toMatch(/^FETCH_VIOLATION: f3p1\/specialists#1 found=1/m);
    expect(v.stdout).toContain('VERIFY: dirty');
  }, 240_000);

  // Value: protects=a fetch on the stage's one rerun stops the pass and verify refuses with FETCH_VIOLATION; a path that holds an older one is reported, never given a delete command; fails_when=the program reruns again, returns NEXT: judge, or prints rm -rf for the sweep root;
  //   why_new=GST-1322 d3 (no unattended rm -rf) and d5 (one rerun per slot); seam=gstack-review-dispatch sweep --phase end; no_claim=who created the reported path
  test('a fetch on the rerun stops the pass, verify refuses, and a root-level repository gets KEEP, never a delete command', async () => {
    const { dir, env } = repo();
    made.push(dir);
    const out = path.join(dir, '.state/run/p1');
    const h = host(dir, env, { output: t => { if (t === 'ship f2p1 specialist-batched') clone(path.join(dir, '.state/BEAM')); if (t === 'ship f2p1 specialist-batched#2') clone(path.join(dir, '.state')); return 'NO FINDINGS'; } });
    let res = await runPass(h, { base: 'main', out, pass: 'f2p1', planFlags: ['--depth-floor', 'full'] });
    expect(res).toContain('FETCH_RERUN_BLOCKED: stage=specialists attempt=2');
    fs.rmSync(path.join(dir, '.state/BEAM'), { recursive: true, force: true });
    res = await runPass(h, { base: 'main', out, pass: 'f2p1', planFlags: ['--depth-floor', 'full'] });
    for (let i = 0; i < 4 && res.includes('NEXT: poll'); i++) res = await runPass(h, { base: 'main', out, pass: 'f2p1', planFlags: ['--depth-floor', 'full'] });
    expect(res).toContain('FETCH_RERUN_SPENT: stage=specialists');
    expect(res).toMatch(/STOP: gstack-review-dispatch sweep --stage specialists --phase end exited 3/);
    expect(res).not.toContain('NEXT: judge');
    const state = fs.realpathSync(path.join(dir, '.state'));
    expect(res).toContain("KEEP: '" + state + "' (no transcript attributes it to a reader");
    expect(res).not.toContain("rm -rf -- '" + state + "'");
    expect(h.creates.filter(c => c.title.endsWith('#3'))).toHaveLength(0);
    expect(h.creates.some(c => c.title === 'ship f2p1 red-team')).toBe(false);
    const m = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8')) as Manifest;
    const v = bin(dir, env, ['verify', '--ledger', m.ledger]);
    expect(v.status).toBe(1);
    expect(v.stdout).toMatch(/^FETCH_VIOLATION: f2p1\/specialists#2 found=1/m);
    expect(v.stdout).toContain('VERIFY: dirty');
  }, 240_000);

  // Value: protects=once a stage's rerun fetched too, resuming the same pass dispatches no later stage and returns no reader output;
  //   fails_when=the resumed program skips the recorded end, dispatches the Red Team beside the kept clone and returns NEXT: judge; why_new=ship-c-p1 outside-voice#2 (High; the Captain's grant on #4011);
  //   seam=lib/capy-review-pass.js stage selection; no_claim=that the kept path is safe to keep
  test('resuming after FETCH_RERUN_SPENT stops before any later stage starts', async () => {
    const { dir, env } = repo();
    made.push(dir);
    const out = path.join(dir, '.state/run/p1');
    const input = { base: 'main', out, pass: 'f4p1', planFlags: ['--depth-floor', 'full'] };
    const h = host(dir, env, { output: t => { if (t === 'ship f4p1 specialist-batched') clone(path.join(dir, '.state/BEAM')); if (t === 'ship f4p1 specialist-batched#2') clone(path.join(dir, '.state/BEAM2')); if (t === 'ship f4p1 red-team') return 'High: src/a.ts:3 SEALED-QUOTE read beside the kept clone'; return 'NO FINDINGS'; } });
    let res = await runPass(h, input);
    expect(res).toContain('FETCH_RERUN_BLOCKED: stage=specialists attempt=2');
    fs.rmSync(path.join(dir, '.state/BEAM'), { recursive: true, force: true });
    res = await runPass(h, input);
    for (let i = 0; i < 4 && res.includes('NEXT: poll'); i++) res = await runPass(h, input);
    expect(res).toContain('FETCH_RERUN_SPENT: stage=specialists');
    const again = await runPass(h, input);
    expect(again).toMatch(/STOP: .*FETCH_RERUN_SPENT/);
    expect(again).not.toContain('NEXT: judge');
    expect(again).not.toContain('SEALED-QUOTE');
    expect(h.creates.some(c => c.title === 'ship f4p1 red-team')).toBe(false);
  }, 240_000);

  // Value: protects=while a path an earlier attempt found still exists, no reader of any stage, Step 11's voices included, starts beside it;
  //   fails_when=the voices run on the same manifest dispatches its readers beside the kept clone while the specialists rerun is blocked; why_new=ship-c-p1 outside-voice#2 (High; the Captain's grant on #4011);
  //   seam=gstack-review-dispatch sweep --phase start; no_claim=that the kept path is safe to keep
  test('Step 11 voices dispatch nothing while another stage\'s rerun is blocked by a kept clone', async () => {
    const { dir, env } = repo();
    made.push(dir);
    const out = path.join(dir, '.state/run/p1');
    const base = { base: 'main', out, pass: 'f5p1', planFlags: ['--depth-floor', 'full'] };
    const h = host(dir, env, { output: t => { if (t === 'ship f5p1 specialist-batched') clone(path.join(dir, '.state/BEAM')); return 'NO FINDINGS'; } });
    expect(await runPass(h, base)).toContain('FETCH_RERUN_BLOCKED: stage=specialists attempt=2');
    const before = h.creates.length;
    const models = { 'outside-voice': { model_id: 'openai/gpt-6.1-sol' }, 'adversarial-native': { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'high' } };
    const res = await runPass(h, { ...base, stage: 'voices', models });
    expect(res).toContain("FETCH_RERUN_BLOCKED: stage=specialists attempt=2 path='" + fs.realpathSync(path.join(dir, '.state/BEAM')) + "'");
    expect(res).toMatch(/STOP: gstack-review-dispatch sweep --stage voices --phase start exited 3/);
    expect(h.creates.length).toBe(before);
  }, 240_000);
// Value: protects=a remote URL git writes quoted (one holding '#') with credentials never reaches the printed FETCH_VIOLATION, the start inventory, the manifest or the ledger, while a remote without userinfo prints exactly as configured;
  //   fails_when=the sweep scans raw config text, so the quoted value skips the userinfo strip and FAKETOKEN is printed and recorded; why_new=ship-c-v2 outside-voice#1 (High, lib/review-sweep.ts:45; GSTA-297 on #4011);
  //   seam=lib/review-sweep.ts remotes (git config --null); no_claim=that other tools print remotes safely
  test('a quoted remote URL with userinfo prints and records without it; a remote without userinfo prints unchanged', async () => {
    const { dir, env } = repo();
    made.push(dir);
    const out = path.join(dir, '.state/run/p1');
    const FAKE = 'FAKETOKEN';
    const OLD = 'FAKETOKEN-old';
    const at = (p: string, url: string) => { fs.mkdirSync(p, { recursive: true }); expect(spawnSync('bash', ['-c', 'git init -q && git remote add origin "$1"', '_', url], { cwd: p, encoding: 'utf8', timeout: 30_000 }).status).toBe(0); };
    at(path.join(dir, '.state/OLD'), `https://ci-bot:${OLD}@github.com/me/old.git#main`);
    expect(fs.readFileSync(path.join(dir, '.state/OLD/.git/config'), 'utf8')).toContain(`url = "https://ci-bot:${OLD}@github.com/me/old.git#main"`);
    const h = host(dir, env, { output: t => { if (t === 'ship f6p1 specialist-batched') { at(path.join(dir, '.state/BEAM'), `https://bot:${FAKE}@github.com/sealed-org/BEAM.git#x`); at(path.join(dir, '.state/PLAIN'), 'https://github.com/sealed-org/PLAIN.git#x'); } return 'NO FINDINGS'; } });
    const res = await runPass(h, { base: 'main', out, pass: 'f6p1', planFlags: ['--depth-floor', 'full'] });
    expect(res).toMatch(/^FETCH_VIOLATION: stage=specialists attempt=1 kind=repo path='[^']*\/BEAM' remote=https:\/\/github\.com\/sealed-org\/BEAM\.git#x bytes=/m);
    expect(res).toMatch(/^FETCH_VIOLATION: stage=specialists attempt=1 kind=repo path='[^']*\/PLAIN' remote=https:\/\/github\.com\/sealed-org\/PLAIN\.git#x bytes=/m);
    const m = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8')) as Manifest;
    const inventories = fs.readdirSync(path.join(out, 'sweep')).map(f => fs.readFileSync(path.join(out, 'sweep', f), 'utf8'));
    expect(inventories.join('')).toContain('https://github.com/me/old.git#main');
    const v = bin(dir, env, ['verify', '--ledger', m.ledger]);
    for (const text of [res, v.stdout, ...inventories, fs.readFileSync(m.ledger, 'utf8'), fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8')]) expect(text).not.toMatch(/FAKETOKEN|ci-bot|bot:/);
  }, 240_000);

  // Value: protects=a test run's fixture repositories left beside a stage (a root carrying the fixture marker, ship-bin's clone whose https://github.com/fx/fx.git origin resolves locally) neither quarantine the stage nor block its rerun, while an unmarked network clone in the same stage still does both;
  //   fails_when=a reader's own `bun test` that timed out before cleanup, or a lane's background suite, quarantines the pass and FETCH_RERUN_BLOCKED stops it on the leftover fixture; why_new=GST-1695 (three /ship passes lost on 11-06/07 to /tmp/ship-bin-YUgvjd and a background suite's fixtures);
  //   seam=gstack-review-dispatch sweep --phase end and --phase start; no_claim=that a clone made inside a live fixture root is seen
  test('leftover test fixtures are printed as ignored and never block the rerun; an unmarked network clone beside them still does', async () => {
    const { dir, env } = repo();
    made.push(dir);
    const out = path.join(dir, '.state/run/p1');
    const beam = path.join(dir, '.state/BEAM');
    const fixture = path.join(dir, '.state/gst-left');
    const shipBin = path.join(dir, '.state/ship-bin-left/work');
    const leftovers = () => {
      clone(path.join(fixture, 'sweep-x', 'BEAM'));
      fs.writeFileSync(path.join(fixture, FIXTURE_MARKER), '');
      clone(shipBin);
      expect(spawnSync('git', ['config', `url.${path.join(dir, '.state/ship-bin-left/origin.git')}.insteadOf`, 'https://github.com/sealed-org/BEAM.git'], { cwd: shipBin, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    };
    const h = host(dir, env, { output: t => { if (t === 'ship f7p1 specialist-batched') { clone(beam); leftovers(); } return 'NO FINDINGS'; } });
    const input = { base: 'main', out, pass: 'f7p1', planFlags: ['--depth-floor', 'full'] };
    const blocked = await runPass(h, input);
    const real = (p: string) => `'${fs.realpathSync(p)}'`;
    expect(blocked).toContain(`FETCH_VIOLATION: stage=specialists attempt=1 kind=repo path=${real(beam)}`);
    expect(blocked).toContain(`FETCH_IGNORED: stage=specialists attempt=1 path=${real(fixture)} reason=fixture-marker`);
    expect(blocked).toContain(`FETCH_IGNORED: stage=specialists attempt=1 path=${real(shipBin)} reason=local-remote remote=https://github.com/sealed-org/BEAM.git`);
    expect(blocked).toContain(`FETCH_RERUN_BLOCKED: stage=specialists attempt=2 path=${real(beam)}`);
    expect(blocked).not.toMatch(/^FETCH_(VIOLATION|RERUN_BLOCKED): .*(gst-left|ship-bin-left)/m);
    fs.rmSync(beam, { recursive: true, force: true });
    const res = await runPass(h, input);
    expect(res).toContain('NEXT: judge (Phase 4)');
    expect(res).not.toContain('FETCH_RERUN_BLOCKED');
    expect([fs.existsSync(fixture), fs.existsSync(shipBin)]).toEqual([true, true]);
  }, 240_000);
});

describe('every checklist a plan names is a file its reader can open (#4410)', () => {
  const design = path.join(ROOT, 'review/design-checklist.md');
  const render = (args: string[]) => spawnSync(path.join(BIN, 'gstack-review-dispatch'), ['render', ...args, '--out', tmp('rp-design-'), '--diff-base', SHA, '--stack', 'node', '--test-fw', 'unknown'], { encoding: 'utf8', timeout: 30_000 });

  test('the batched reader embeds every specialist checklist from an existing file, design from review/design-checklist.md', () => {
    const m = manifest([{ role: 'specialist', name: 'batched', effort: 'medium', exclude: [], checklists: [...SPECIALISTS, 'red-team'] }]);
    renderStage(m, 'specialists', texts, () => '');
    const brief = fs.readFileSync(m.readers[0]!.file!, 'utf8');
    const headings = [...brief.matchAll(/^## Required checklist: (.+)$/gm)].map(hit => hit[1]!);
    expect(headings).toHaveLength(SPECIALISTS.length + 1);
    expect(headings).toContain('design');
    expect(brief).toContain(fs.readFileSync(design, 'utf8').trim());
    expect(brief).not.toContain(design);
  });

  test('a lone design specialist and the render CLI embed the same design checklist', () => {
    const m = manifest([spec('design')]);
    renderStage(m, 'specialists', texts, () => '');
    const designBody = fs.readFileSync(design, 'utf8').trim();
    const manifestBrief = fs.readFileSync(m.readers[0]!.file!, 'utf8');
    expect(manifestBrief).toContain('## Required checklist: design');
    expect(manifestBrief).toContain(designBody);
    expect(manifestBrief).not.toContain(design);
    const batched = render(['--role', 'specialist-batched', '--checklists', 'design,red-team']);
    expect(batched.status, batched.stderr).toBe(0);
    const lone = render(['--role', 'specialist', '--name', 'design']);
    expect(lone.status, lone.stderr).toBe(0);
    const loneBrief = fs.readFileSync(/file=(\S+)/.exec(lone.stdout)![1]!, 'utf8');
    expect(loneBrief).toContain(designBody);
    expect(loneBrief).not.toContain(design);
  });
});
