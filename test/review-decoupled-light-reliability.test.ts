/**
 * Independent synthetic acceptance suite for decoupled exact-tree review stages and
 * zero-risk light reliability review routing.
 *
 * Value: protects=tightened security risk classification, hash-locked zero-risk light reliability
 * briefs across panel and lean modes, full security brief preservation on risk/gate/doc-secret
 * diffs, decoupled exact-tree functional binding with fail-closed incomplete/stale verification,
 * single-stage resume without re-running bound stages, and refusal of substitute receipts;
 * fails_when=a security-relevant pattern routes to light-reliability, a light-reliability brief
 * contains offensive/vulnerability-discovery framing, an incomplete mandatory security stage
 * produces VERIFY: clean or writes a receipt, or a tree edit keeps stale functional credit;
 * why_new=decoupled exact-tree stages and light reliability split; seam=lib/review-risk.ts,
 * lib/review-depth.ts, lib/review-brief.ts, lib/review-pass.ts, lib/review-stages.ts,
 * bin/gstack-review-plan, bin/gstack-review-dispatch, bin/gstack-review-scope, bin/gstack-ship-receipt;
 * no_claim=live provider safety-filter behavior (tested with deterministic synthetic fixtures only).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';
import { EXIT } from '../lib/headless-artifacts';
import { classifyDiff, planReview, scanNumbers, type PlanInput } from '../lib/review-depth';
import { isLightReliabilityScope, matchRisk } from '../lib/review-risk';
import { promptHash } from '../lib/review-brief-check';
import { BriefError, checkoutTree, renderBrief, sectionTexts, sectionTextsAll, sectionTextsWithLight } from '../lib/review-brief';
import { checklistFile, readManifest } from '../lib/review-pass';
import { evaluateReviewStages, evaluateRunStages } from '../lib/review-stages';
import { withRecordedReview } from './helpers/recorded-review-fixture';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
const tmps: string[] = [];

afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function sh(cwd: string, env: Record<string, string>, cmd: string): string {
  const r = spawnSync('bash', ['-c', cmd], { cwd, env, encoding: 'utf8', timeout: 60_000 });
  if (r.status !== 0) throw new Error('sh failed (' + r.status + '): ' + cmd + '\n' + r.stdout + '\n' + r.stderr);
  return r.stdout.trim();
}

function runBin(cwd: string, env: Record<string, string>, name: string, args: string[]) {
  return withRecordedReview({ env: env }, name, args, {}, cwd, () => spawnSync(path.join(BIN, name), args, { cwd, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 }));
}

function makeFixtureRepo(files: Record<string, string>, branchFiles: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-decoupled-'));
  tmps.push(dir);
  const stateDir = path.join(dir, '.gstack-state');
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    GSTACK_STATE_ROOT: stateDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  sh(dir, env, 'git init -q -b main && git config user.name Test && git config user.email test@example.com');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  sh(dir, env, 'git add -A && git commit -qm base');
  sh(dir, env, 'git checkout -qb feat/test-branch');
  for (const [rel, body] of Object.entries(branchFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  sh(dir, env, 'git add -A && git commit -qm feature');
  return { dir, env, stateDir };
}

function cleanReplyFor(role: string, tree: string): string {
  const header = 'REVIEWED_TREE: ' + tree + '\nREVIEW_VERDICT: blocking=0';
  if (role === 'adversarial-native' || role === 'outside-voice') {
    return header + '\n\nNo issues found after reading the branch diff.\n\nRecommendation: approve';
  }
  return header + '\n\nNO FINDINGS';
}

function completeReader(
  dir: string,
  env: Record<string, string>,
  ledger: string,
  merged: string,
  briefFile: string,
  role: string,
  name: string | undefined,
  tree: string,
): void {
  const sent = runBin(dir, env, 'gstack-review-dispatch', [
    'sent', '--ledger', ledger, '--role', role, ...(name ? ['--name', name] : []), '--sent', briefFile,
  ]);
  expect(sent.status, sent.stdout + sent.stderr).toBe(EXIT.ok);
  const outFile = path.join(path.dirname(ledger), 'out-' + role + '-' + (name ?? 'default') + '.txt');
  fs.writeFileSync(outFile, cleanReplyFor(role, tree));
  const collect = runBin(dir, env, 'gstack-review-dispatch', [
    'collect', '--ledger', ledger, '--role', role, ...(name ? ['--name', name] : []), '--output', outFile, '--merged', merged,
  ]);
  expect(collect.status, collect.stdout + collect.stderr).toBe(EXIT.ok);
}

/** Render one stage of a pass and return its reader. */
function stageReader(dir: string, env: Record<string, string>, manifest: string, stage: 'red-team' | 'voices') {
  const r = runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', manifest, '--stage', stage]);
  expect(r.status, r.stdout + r.stderr).toBe(EXIT.ok);
  return readManifest(manifest).readers.find(x => x.stage === stage)!;
}

const BANNED_LIGHT_FRAMING = [
  /\bred[- ]team\b/i,
  /\badversarial\b/i,
  /\bexploit(?:s|able|ation)?\b/i,
  /\bvulnerabilit(?:y|ies)\b/i,
  /\bauthorization[- ]gap\b/i,
  /\bpenetration\b/i,
  /\battack(?:er|s| surface)?\b/i,
  /\bdefensive-security\b/i,
  /\bsecurity[- ]audit\b/i,
];

describe('1. Zero-risk light reliability review (panel and lean modes)', () => {
  test('CAD-style geometry + YAML config + regression test diff plans light with both readers and verifies end-to-end', () => {
    const { dir, env } = makeFixtureRepo(
      {
        'config/tolerances.yaml': 'linear_mm: 0.05\nangular_deg: 0.1\n',
        'src/cad/extrude.ts': 'export function extrudeHeight(h: number): number { return Math.max(0, h); }\n',
        'test/cad-extrude.test.ts': 'export const baseOk = true;\n',
      },
      {
        'config/tolerances.yaml': 'linear_mm: 0.02\nangular_deg: 0.05\nmin_wall_mm: 1.2\n',
        'src/cad/extrude.ts': [
          'export interface ExtrudeSpec { height: number; bevel: number; }',
          'export function extrudeProfile(spec: ExtrudeSpec): number {',
          '  if (!Number.isFinite(spec.height) || spec.height <= 0) throw new RangeError("height must be positive");',
          '  const clampedBevel = Math.min(Math.max(spec.bevel, 0), spec.height / 2);',
          '  return spec.height - clampedBevel;',
          '}',
        ].join('\n') + '\n',
        'test/cad-extrude.test.ts': 'export const extrudeTested = true;\n',
      },
    );

    const plan = runBin(dir, env, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']);
    expect(plan.status, plan.stdout + plan.stderr).toBe(EXIT.ok);
    const parsed = JSON.parse(plan.stdout);
    expect(parsed.class).toBe('code');
    expect(parsed.depth).toBe('light');
    expect(parsed.risk).toEqual([]);
    expect(parsed.dispatches.map((d: any) => d.role)).toEqual(['red-team', 'outside-voice']);

    const out = path.join(dir, '.state/run/p1');
    const pass = runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--gate-tagged', '0']);
    expect(pass.status, pass.stdout + pass.stderr).toBe(EXIT.ok);
    const mfPath = path.join(out, 'pass-manifest.json');
    const stageRed = runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'red-team']);
    expect(stageRed.status, stageRed.stdout + stageRed.stderr).toBe(EXIT.ok);
    const stageVoices = runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'voices']);
    expect(stageVoices.status, stageVoices.stdout + stageVoices.stderr).toBe(EXIT.ok);

    const m = readManifest(mfPath);
    const tree = checkoutTree(dir)!;
    const ledger = m.ledger;
    const merged = m.merged;
    for (const r of m.readers) {
      completeReader(dir, env, ledger, merged, r.file!, r.role!, r.name, tree);
    }

    const judged = path.join(out, 'judged.jsonl');
    const judge = runBin(dir, env, 'gstack-review-dispatch', ['judge', '--ledger', ledger, '--merged', merged, '--judged', judged]);
    expect(judge.status, judge.stdout + judge.stderr).toBe(EXIT.ok);

    const stagesOut = path.join(out, 'stages.json');
    const verifyRes = runBin(dir, env, 'gstack-review-dispatch', ['verify', '--ledger', ledger, '--manifest', mfPath, '--stages-out', stagesOut]);
    expect(verifyRes.status, verifyRes.stdout + verifyRes.stderr).toBe(EXIT.ok);
    expect(verifyRes.stdout).toContain('REVIEW_STAGES: complete=yes');
    expect(verifyRes.stdout).toContain('VERIFY: clean');

    const sections = sectionTextsWithLight(ROOT);
    const outsideBrief = renderBrief('outside-voice', {
      diff_base: 'a'.repeat(40),
      diff: '+export const bevel = 0.5;',
      light_reliability: '1',
    }, sections);
    for (const banned of BANNED_LIGHT_FRAMING) {
      expect(outsideBrief, 'light outside-voice brief matched ' + banned).not.toMatch(banned);
    }

    const head = sh(dir, env, 'git rev-parse HEAD');
    const receiptOut = path.join(dir, '.state/receipt.json');
    const write = runBin(dir, env, 'gstack-ship-receipt', [
      'write', '--pr', '101', '--head', head, '--base', 'main', '--version', '1.0.0',
      '--review-stages', '@' + stagesOut, '--review-ledger', ledger, '--review-manifest', mfPath,
      '--out', receiptOut,
    ]);
    expect(write.status, write.stdout + write.stderr).toBe(EXIT.ok);
    expect(write.stderr).toContain('SHIP_RECEIPT:');
    expect(fs.existsSync(receiptOut)).toBe(true);
  }, 30_000);

  test('fail-closed guards reject light-reliability on security checklists, red-team, targeted, or targeted classes', () => {
    const sections = sectionTextsWithLight(ROOT);
    const sha = 'a'.repeat(40);
    expect(() => checklistFile(ROOT, 'security', { lightReliability: true })).toThrow(BriefError);
    expect(() => checklistFile(ROOT, 'red-team', { lightReliability: true })).toThrow(BriefError);
    expect(() => checklistFile(ROOT, 'cross-cutting', { lightReliability: true })).toThrow(BriefError);
    expect(() => renderBrief('red-team', { diff_base: sha, checklist: path.join(ROOT, 'review/specialists/cross-cutting.md'), specialists: '1', light_reliability: '1' }, sections)).toThrow(BriefError);
    expect(() => renderBrief('targeted', { diff_base: sha, checklist: path.join(ROOT, 'review/specialists/targeted.md'), brief: 'x', classes: 'auth', light_reliability: '1' }, sections)).toThrow(BriefError);
    expect(() => renderBrief('specialist', { name: 'security', diff_base: sha, checklist: path.join(ROOT, 'review/specialists/security.md'), light_reliability: '1' }, sections)).toThrow(BriefError);
    expect(() => renderBrief('specialist-batched', { diff_base: sha, checklists: path.join(ROOT, 'review/specialists/security.md'), light_reliability: '1' }, sections)).toThrow(BriefError);
    expect(() => renderBrief('adversarial-native', { diff_base: sha, classes: 'auth', checklist: path.join(ROOT, 'review/specialists/targeted.md'), brief: 'x', light_reliability: '1' }, sections)).toThrow(BriefError);
    expect(isLightReliabilityScope({ reviewClass: 'code', depth: 'light', risk: ['security'] })).toBe(false);
    expect(isLightReliabilityScope({ reviewClass: 'gate', depth: 'light', risk: [] })).toBe(false);
    expect(isLightReliabilityScope({ reviewClass: 'docs', depth: 'light', risk: [] })).toBe(false);
    expect(isLightReliabilityScope({ reviewClass: 'code', depth: 'full', risk: [] })).toBe(false);
    expect(isLightReliabilityScope({ reviewClass: 'code', depth: 'light', stepDepth: 'standard', risk: [] })).toBe(false);
    expect(isLightReliabilityScope({ reviewClass: 'code', depth: 'light', risk: [], errors: [{ code: 'scope_error' }] })).toBe(false);
  });
});

describe('2. Tightened security risk classification keeps depth=full and 100% security briefs unchanged', () => {
  const cases: Array<[string, string, string]> = [
    ['HTTP server handler', 'src/server.ts', 'const srv = http.createServer((req, res) => res.end("ok"));'],
    ['Express route handler', 'src/routes/items.ts', 'router.post("/items", async (req, res) => res.json({ ok: true }));'],
    ['TCP/WebSocket listener', 'src/net/daemon.ts', 'const sock = net.createServer(conn => conn.end());'],
    ['Auth/JWT verification', 'src/verify.ts', 'const claims = jwt.verify(header, publicKey);'],
    ['Permission check', 'src/access.ts', 'if (!hasPermission(actor, "write")) return 403;'],
    ['Crypto operation', 'src/hash.ts', 'const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);'],
    ['Subprocess execution', 'src/runner.ts', 'const out = spawnSync("git", ["status"], { timeout: 5000 });'],
    ['SQL query execution', 'src/repo.ts', 'const rows = await db.query("SELECT id FROM orders WHERE id = $1", [id]);'],
    ['Deserialization boundary', 'src/import.py', 'obj = pickle.loads(payload)'],
    ['Path traversal / fs boundary', 'src/files.ts', 'const data = fs.readFileSync(path.resolve(baseDir, inputName), "utf8");'],
    ['Hardcoded Authorization header in code', 'src/client.ts', 'headers["Authorization"] = "' + ['Bearer', 'example_placeholder_01'].join(' ') + '";'],
    ['Hardcoded Authorization header in config', 'config/service.yaml', 'header: "Authorization: ' + ['Bearer', 'example_placeholder_01'].join(' ') + '"'],
  ];

  test.each(cases)('%s escalates deterministically to risk:security and depth=full with security briefs unchanged', (_label, filePath, line) => {
    const hits = matchRisk({ codePaths: [filePath], added: { [filePath]: [line] }, removed: {}, scopeAuth: false });
    expect(hits.has('security'), 'expected security hit for ' + filePath + ': ' + line).toBe(true);

    const input: PlanInput = {
      paths: [filePath],
      added: { [filePath]: [line] },
      removed: {},
      scope: { SCOPE_STATE_MACHINE: 'false' },
      gateTagged: 0,
      diffLines: 15,
      history: { fullPasses: 0, last: 'none' },
      numbers: scanNumbers({}),
    };
    const panel = planReview(input);
    expect(panel.depth).toBe('full');
    expect(panel.risk).toContain('security');
    expect(panel.dispatches.some(d => d.brief_profile === 'light-reliability')).toBe(false);
    expect(panel.dispatches.map(d => d.role)).toEqual(['red-team', 'outside-voice']);

    const lean = planReview({
      ...input,
      shape: { panel: 'off', readerModel: 'lane', platform: 'off', head: 'b'.repeat(40), platformReview: null },
    });
    expect(lean.depth).toBe('full');
    expect(lean.dispatches.map(d => [d.role, d.brief_profile])).toEqual([['red-team', undefined], ['outside-voice', undefined]]);
  });

  test('auth/permission path token escalates even when scopeAuth is false', () => {
    const hits = matchRisk({ codePaths: ['src/auth/guard.ts'], added: { 'src/auth/guard.ts': ['export const ok = true;'] }, removed: {}, scopeAuth: false });
    expect(hits.has('security')).toBe(true);
  });

  test('sectionTexts() preserves all 6 defensive-security full-depth prompts unchanged', () => {
    const full = sectionTexts(ROOT);
    expect(Object.keys(full)).toEqual(['specialist', 'framing', 'fixtures', 'redTeam', 'native', 'outside']);
    expect(full.outside).toContain('defensive-security');
    expect(full.framing).toContain('defensive-security');
  });
});

describe('3. Decoupled exact-tree review stages and single-stage resume on depth=full diffs', () => {
  test('one reader binds on exact tree while the other is incomplete; receipt refuses; tree edit invalidates credit; single-stage resume completes without re-running the bound reader', () => {
    const { dir, env } = makeFixtureRepo(
      {
        'src/server.ts': 'export const port = 3000;\n',
        'src/calc.ts': 'export const add = (a: number, b: number) => a + b;\n',
      },
      {
        'src/server.ts': 'import http from "node:http";\nexport const srv = http.createServer((_q, res) => res.end("ok"));\n',
        'src/calc.ts': 'export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n',
      },
    );

    const out = path.join(dir, '.state/run/p1');
    const pass = runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--gate-tagged', '0']);
    expect(pass.status, pass.stdout + pass.stderr).toBe(EXIT.ok);
    const mfPath = path.join(out, 'pass-manifest.json');
    const m0 = readManifest(mfPath);
    const ledger = m0.ledger;
    const merged = m0.merged;
    const tree1 = checkoutTree(dir)!;
    const head1 = sh(dir, env, 'git rev-parse HEAD');

    const spec = stageReader(dir, env, mfPath, 'red-team');
    completeReader(dir, env, ledger, merged, spec.file!, spec.role!, spec.name, tree1);
    expect(runBin(dir, env, 'gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', spec.reader, '--state', 'intent']).status).toBe(EXIT.ok);
    expect(runBin(dir, env, 'gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', spec.reader, '--state', 'created', '--path', '2']).status).toBe(EXIT.ok);
    expect(runBin(dir, env, 'gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', spec.reader, '--state', 'collected']).status).toBe(EXIT.ok);

    const statusIncomplete = runBin(dir, env, 'gstack-review-dispatch', ['stage-status', '--manifest', mfPath, '--json']);
    expect(statusIncomplete.status).toBe(EXIT.fail);
    const report1 = JSON.parse(statusIncomplete.stdout);
    expect(report1.review_complete).toBe(false);
    expect(report1.tree).toBe(tree1);
    expect(report1.bound.map((s: any) => s.reader)).toEqual(['red-team']);
    expect(report1.incomplete.map((s: any) => s.reader)).toEqual(['outside-voice']);
    for (const s of report1.incomplete) {
      expect(s.owner).toBeTruthy();
      expect(s.action).toContain('gstack-review-dispatch resume');
    }

    const stages1 = path.join(out, 'stages-incomplete.json');
    const ver1 = runBin(dir, env, 'gstack-review-dispatch', ['verify', '--ledger', ledger, '--manifest', mfPath, '--stages-out', stages1]);
    expect(ver1.status).toBe(EXIT.fail);
    expect(ver1.stdout).toContain('REVIEW_STAGES: complete=no');
    expect(ver1.stdout).toContain('STAGE_BOUND: reader=red-team');
    expect(ver1.stdout).toContain('STAGE_INCOMPLETE: reader=outside-voice');
    expect(ver1.stdout).toContain('REVIEW_UNBLOCK:');
    expect(ver1.stdout).toContain('VERIFY: dirty');

    const refusedOut = path.join(dir, '.state/refused-receipt.json');
    const w1 = runBin(dir, env, 'gstack-ship-receipt', [
      'write', '--pr', '102', '--head', head1, '--base', 'main', '--version', '1.0.0',
      '--review-stages', '@' + stages1, '--out', refusedOut,
    ]);
    expect(w1.status).toBe(EXIT.refused);
    expect(w1.stderr).toContain('RECEIPT_REVIEW_INCOMPLETE');
    expect(fs.existsSync(refusedOut)).toBe(false);

    const w2 = runBin(dir, env, 'gstack-ship-receipt', [
      'write', '--pr', '102', '--head', head1, '--base', 'main', '--version', '1.0.0',
      '--review-ledger', ledger, '--review-manifest', mfPath, '--out', refusedOut,
    ]);
    expect(w2.status).toBe(EXIT.refused);
    expect(w2.stderr).toContain('RECEIPT_REVIEW_INCOMPLETE');
    expect(fs.existsSync(refusedOut)).toBe(false);

    const wLoop = runBin(dir, env, 'gstack-ship-receipt', [
      'write', '--pr', '102', '--head', head1, '--base', 'main', '--version', '1.0.0',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, review_complete: false, incomplete_stages: [{ reader: 'outside-voice', lane: 'security', reason: 'not_rendered', owner: 'lane', action: 'resume' }] }),
      '--out', refusedOut,
    ]);
    expect(wLoop.status).toBe(EXIT.refused);
    expect(wLoop.stderr).toContain('RECEIPT_REVIEW_INCOMPLETE');
    expect(fs.existsSync(refusedOut)).toBe(false);

    fs.appendFileSync(path.join(dir, 'src/calc.ts'), 'export const mul = (a: number, b: number) => a * b;\n');
    const dirtyReport = evaluateReviewStages({ ledger, manifest: readManifest(mfPath), workdir: dir });
    expect(dirtyReport.workdir_clean).toBe(false);
    expect(dirtyReport.bound).toEqual([]);
    expect(dirtyReport.stale.some(s => s.reader === 'red-team' && s.reason === 'dirty_working_tree')).toBe(true);
    const dirtyResume = runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', 'outside-voice']);
    expect(dirtyResume.status).toBe(EXIT.refused);
    expect(dirtyResume.stderr).toContain('STAGE_RESUME_STALE_TREE');

    sh(dir, env, 'git checkout -- src/calc.ts');

    const renderedBefore = fs.readFileSync(ledger, 'utf8').split('\n').filter(l => l.includes('"event":"rendered"') && l.includes('"reader":"red-team"')).length;
    expect(renderedBefore).toBe(1);

    for (const readerName of ['outside-voice']) {
      const resumed = runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', readerName]);
      expect(resumed.status, resumed.stdout + resumed.stderr).toBe(EXIT.ok);
      expect(resumed.stdout).toContain('STAGE_RESUME: reader=' + readerName);
      expect(resumed.stdout).toContain('preserved=red-team');
      const mNow = readManifest(mfPath);
      const target = mNow.readers.find(r => r.reader === readerName)!;
      expect(fs.readFileSync(target.file!, 'utf8')).toContain('defensive-security');
      completeReader(dir, env, ledger, merged, target.file!, target.role!, target.name, tree1);
    }

    const renderedAfter = fs.readFileSync(ledger, 'utf8').split('\n').filter(l => l.includes('"event":"rendered"') && l.includes('"reader":"red-team"')).length;
    expect(renderedAfter).toBe(1);

    const judged = path.join(out, 'judged.jsonl');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['judge', '--ledger', ledger, '--merged', merged, '--judged', judged]).status).toBe(EXIT.ok);
    const stagesComplete = path.join(out, 'stages-complete.json');
    const ver2 = runBin(dir, env, 'gstack-review-dispatch', ['verify', '--ledger', ledger, '--manifest', mfPath, '--stages-out', stagesComplete]);
    expect(ver2.status, ver2.stdout + ver2.stderr).toBe(EXIT.ok);
    expect(ver2.stdout).toContain('REVIEW_STAGES: complete=yes');
    expect(ver2.stdout).toContain('VERIFY: clean');

    const okOut = path.join(dir, '.state/ok-receipt.json');
    const wOk = runBin(dir, env, 'gstack-ship-receipt', [
      'write', '--pr', '102', '--head', head1, '--base', 'main', '--version', '1.0.0',
      '--review-stages', '@' + stagesComplete, '--review-ledger', ledger, '--review-manifest', mfPath,
      '--out', okOut,
    ]);
    expect(wOk.status, wOk.stdout + wOk.stderr).toBe(EXIT.ok);
    expect(fs.existsSync(okOut)).toBe(true);

    fs.appendFileSync(path.join(dir, 'src/calc.ts'), 'export const div = (a: number, b: number) => a / b;\n');
    sh(dir, env, 'git add -A && git commit -qm postedit');
    const head2 = sh(dir, env, 'git rev-parse HEAD');
    const tree2 = checkoutTree(dir)!;
    expect(tree2).not.toBe(tree1);

    const staleStatus = runBin(dir, env, 'gstack-review-dispatch', ['stage-status', '--manifest', mfPath, '--json']);
    expect(staleStatus.status).toBe(EXIT.fail);
    const staleJson = JSON.parse(staleStatus.stdout);
    expect(staleJson.review_complete).toBe(false);
    expect(staleJson.bound).toEqual([]);
    expect(staleJson.stale.length).toBe(2);
    expect(staleJson.stale.every((s: any) => s.reason === 'tree_changed')).toBe(true);

    const staleResume = runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', 'outside-voice']);
    expect(staleResume.status).toBe(EXIT.refused);
    expect(staleResume.stderr).toContain('STAGE_RESUME_STALE_TREE');

    const staleReceiptOut = path.join(dir, '.state/stale-receipt.json');
    const wStale = runBin(dir, env, 'gstack-ship-receipt', [
      'write', '--pr', '102', '--head', head2, '--base', 'main', '--version', '1.0.0',
      '--review-stages', '@' + stagesComplete, '--out', staleReceiptOut,
    ]);
    expect(wStale.status).toBe(EXIT.refused);
    expect(wStale.stderr).toContain('STAGE_RESUME_STALE_TREE');
    expect(fs.existsSync(staleReceiptOut)).toBe(false);
  }, 30_000);

  test('resume enforces bounded attempt cap per reader per tree and refuses cyber_policy_refused outside-voice readers', () => {
    const { dir, env } = makeFixtureRepo(
      { 'src/server.ts': 'export const port = 3000;\n' },
      { 'src/server.ts': 'import http from "node:http";\nexport const srv = http.createServer((_q, res) => res.end("ok"));\n' },
    );
    const out = path.join(dir, '.state/run/p1');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const mfPath = path.join(out, 'pass-manifest.json');
    const m0 = readManifest(mfPath);

    // First resume succeeds (attempt=1)
    const first = runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', 'red-team']);
    expect(first.status, first.stdout + first.stderr).toBe(EXIT.ok);
    expect(first.stdout).toContain('attempt=1');

    // Second resume of the same unbound reader on the same tree refuses (prevents uncapped paid retry loop)
    const second = runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', 'red-team']);
    expect(second.status).toBe(EXIT.refused);
    expect(second.stderr).toContain('STAGE_RESUME_CAP');

    // cyber_policy_refused outside-voice refuses resume and directs to bounded retry chain
    expect(runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'voices']).status).toBe(EXIT.ok);
    const ov = readManifest(mfPath).readers.find(r => r.reader === 'outside-voice')!;
    expect(runBin(dir, env, 'gstack-review-dispatch', ['sent', '--ledger', m0.ledger, '--role', 'outside-voice', '--sent', ov.file!]).status).toBe(EXIT.ok);
    const errFile = path.join(out, 'ov-refused.txt');
    fs.writeFileSync(errFile, 'provider refused under policy\n');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['collect', '--ledger', m0.ledger, '--role', 'outside-voice', '--output', errFile, '--merged', m0.merged, '--unavailable', 'cyber_policy_refused', '--host-error']).status).toBe(EXIT.ok);

    const status = runBin(dir, env, 'gstack-review-dispatch', ['stage-status', '--manifest', mfPath, '--json']);
    const report = JSON.parse(status.stdout);
    const ovRow = report.incomplete.find((s: any) => s.reader === 'outside-voice');
    expect(ovRow?.reason).toBe('provider_refused');
    expect(ovRow?.action).toContain('gstack-review-dispatch retry');

    const refusedOv = runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', 'outside-voice']);
    expect(refusedOv.status).toBe(EXIT.refused);
    expect(refusedOv.stderr).toContain('STAGE_RESUME_USE_RETRY');
  }, 30_000);

  test('evaluateRunStages selects only the latest pN pass group when p1 and p2 ran on different trees', () => {
    const { dir, env } = makeFixtureRepo(
      { 'src/calc.ts': 'export const add = (a: number, b: number) => a + b;\n' },
      { 'src/calc.ts': 'export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n' },
    );
    const p1Out = path.join(dir, '.state/run/p1');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const m1 = readManifest(path.join(p1Out, 'pass-manifest.json'));
    const tree1 = checkoutTree(dir)!;
    const spec1 = stageReader(dir, env, path.join(p1Out, 'pass-manifest.json'), 'red-team');
    completeReader(dir, env, m1.ledger, m1.merged, spec1.file!, spec1.role!, spec1.name, tree1);

    // Fix commit moves HEAD^{tree} before pass 2
    fs.appendFileSync(path.join(dir, 'src/calc.ts'), 'export const mul = (a: number, b: number) => a * b;\n');
    sh(dir, env, 'git add -A && git commit -qm fix-round');
    const tree2 = checkoutTree(dir)!;
    expect(tree2).not.toBe(tree1);

    const p2Out = path.join(dir, '.state/run/p2');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const m2 = readManifest(path.join(p2Out, 'pass-manifest.json'));
    const spec2 = stageReader(dir, env, path.join(p2Out, 'pass-manifest.json'), 'red-team');
    completeReader(dir, env, m2.ledger, m2.merged, spec2.file!, spec2.role!, spec2.name, tree2);
    expect(runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', path.join(p2Out, 'pass-manifest.json'), '--stage', 'voices']).status).toBe(EXIT.ok);
    for (const v of readManifest(path.join(p2Out, 'pass-manifest.json')).readers.filter(r => r.stage === 'voices')) {
      completeReader(dir, env, m2.ledger, m2.merged, v.file!, v.role!, v.name, tree2);
    }
    expect(runBin(dir, env, 'gstack-review-dispatch', ['judge', '--ledger', m2.ledger, '--merged', m2.merged, '--judged', path.join(p2Out, 'judged.jsonl')]).status).toBe(EXIT.ok);

    const report = evaluateRunStages({ ledgers: [m1.ledger, m2.ledger], workdir: dir, currentTree: tree2, workdirClean: true });
    expect(report).not.toBeNull();
    expect(report!.stale).toEqual([]);
    expect(report!.incomplete).toEqual([]);
    expect(report!.review_complete).toBe(true);
    expect(report!.bound.every(s => s.tree === tree2)).toBe(true);

    const beside = [[p2Out, 'notes'], [p1Out, 'p1-voices']].map(([from, name]) => {
      const to = path.join(path.dirname(p1Out), name!);
      fs.cpSync(from!, to, { recursive: true });
      return path.join(to, path.basename(m1.ledger));
    });
    expect(evaluateRunStages({ ledgers: beside, workdir: dir, currentTree: tree2, workdirClean: true })!.review_complete, 'an unnumbered folder never hides an outside voice').toBe(false);

    const events = fs.readFileSync(m2.ledger, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
    const save = (name: string, rows: Record<string, unknown>[]) => {
      const to = path.join(dir, '.state/numbers', name, path.basename(m1.ledger));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, rows.map(e => JSON.stringify(e)).join('\n') + '\n');
      return to;
    };
    const voice = events.filter(e => String(e.reader).startsWith('outside-voice'));
    const judged = events.filter(e => e.event === 'judge');
    const olderAnswer = path.join(p2Out, 'older-voice.txt');
    fs.writeFileSync(olderAnswer, fs.readFileSync(String(voice.find(e => e.event === 'output')!.file), 'utf8').replaceAll(tree2, tree1));
    const earlier: Record<string, unknown>[] = [...voice.map(e => ({
      ...e, reader: 'outside-voice#1/2', tree: tree1, at: '2026-12-01T00:00:00.000Z',
      ...(e.event === 'output' ? { file: olderAnswer, sha256: promptHash(fs.readFileSync(olderAnswer, 'utf8')), reported_tree: tree1 } : {}),
    })), ...judged];
    const p2Red = events.filter(e => !voice.includes(e));
    const numbered = [save('p1', fs.readFileSync(m1.ledger, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)), save('p2-voices', earlier), save('p2', p2Red), save('p3-voices', voice)];
    expect(evaluateRunStages({ ledgers: numbered, workdir: dir, currentTree: tree2, workdirClean: true })!.stale, 'an earlier voice under the latest number').toEqual([]);
    expect(evaluateRunStages({ ledgers: numbered.slice(0, 3), workdir: dir, currentTree: tree2, workdirClean: true })!.stale, 'it belongs to the review that read its code').toEqual([]);
    save('p2-voices', earlier.filter(e => e.event !== 'judge'));
    expect(evaluateRunStages({ ledgers: numbered.slice(0, 3), workdir: dir, currentTree: tree2, workdirClean: true })!.review_complete, 'nobody judged what the earlier voice found').toBe(false);
    save('p2-voices', earlier.filter(e => e.event !== 'output'));
    expect(evaluateRunStages({ ledgers: numbered.slice(0, 3), workdir: dir, currentTree: tree2, workdirClean: true })!.review_complete, 'nobody collected the earlier voice').toBe(false);
    expect(evaluateRunStages({ ledgers: numbered.slice(0, 3), workdir: dir, currentTree: tree2, workdirClean: true })!.stale.map(e => e.reader)).toEqual(['outside-voice#1/2']);
    expect(evaluateRunStages({ ledgers: numbered, workdir: dir, currentTree: tree2, workdirClean: true })!.incomplete, 'the latest review has another voice').toEqual([]);
    for (const [reader, complete] of [['outside-voice', true], ['adversarial-native', false]] as const) {
      const later = save('p1-voices', earlier.map(e => ({ ...e, reader, at: '2026-12-02T00:00:00.000Z' })));
      expect(evaluateRunStages({ ledgers: [...numbered.slice(0, 3), later], workdir: dir, currentTree: tree2, workdirClean: true })!.review_complete, `a later ${reader} read the earlier code`).toBe(complete);
    }
    const p1Events = fs.readFileSync(numbered[0]!, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
    save('p1', [...earlier.map(e => ({ ...e, at: '2026-11-30T00:00:00.000Z' })), ...p1Events]);
    expect(evaluateRunStages({ ledgers: numbered.slice(0, 3), workdir: dir, currentTree: tree2, workdirClean: true })!.review_complete, 'only the red team ran later').toBe(false);
    save('p1', p1Events);
    save('p2-voices', earlier);
    expect(evaluateRunStages({ ledgers: [numbered[0]!, save('p1-voices', earlier.filter(e => e.event !== 'output').map(e => ({ ...e, tree: tree2 }))), save('p2', events)], workdir: dir, currentTree: tree2, workdirClean: true })!.incomplete, 'the latest review has its own voice').toEqual([]);
    expect(evaluateRunStages({ ledgers: numbered.slice(1, 3), workdir: dir, currentTree: tree2, workdirClean: true })!.stale, 'the only voice read other code').not.toEqual([]);
  }, 30_000);

  test('planCyberRetry replacement supersedes the refused outside-voice reader across stage-status, verify, and receipt write', () => {
    const { dir, env } = makeFixtureRepo(
      { 'src/server.ts': 'export const port = 3000;\n' },
      { 'src/server.ts': 'import http from "node:http";\nexport const srv = http.createServer((_q, res) => res.end("ok"));\n' },
    );
    const out = path.join(dir, '.state/run/p1');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const mfPath = path.join(out, 'pass-manifest.json');
    const m0 = readManifest(mfPath);
    const tree1 = checkoutTree(dir)!;
    const head1 = sh(dir, env, 'git rev-parse HEAD');

    expect(runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'red-team']).status).toBe(EXIT.ok);
    const rt = readManifest(mfPath).readers.find(r => r.reader === 'red-team')!;
    completeReader(dir, env, m0.ledger, m0.merged, rt.file!, rt.role!, rt.name, tree1);

    expect(runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'voices']).status).toBe(EXIT.ok);
    const mVoices = readManifest(mfPath);

    // Refuse original outside-voice under cyber_policy, then plan bounded retry replacement.
    const ov = mVoices.readers.find(r => r.reader === 'outside-voice')!;
    expect(runBin(dir, env, 'gstack-review-dispatch', ['sent', '--ledger', m0.ledger, '--role', 'outside-voice', '--sent', ov.file!]).status).toBe(EXIT.ok);
    const errFile = path.join(out, 'ov-cyber-refused.txt');
    fs.writeFileSync(errFile, 'OpenAI key declined the request: cyber_policy: request blocked\n');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['collect', '--ledger', m0.ledger, '--role', 'outside-voice', '--output', errFile, '--merged', m0.merged, '--unavailable', 'cyber_policy_refused', '--host-error']).status).toBe(EXIT.ok);

    const retryRes = runBin(dir, env, 'gstack-review-dispatch', ['retry', '--manifest', mfPath, '--reader', 'outside-voice', '--error-file', errFile]);
    expect(retryRes.status, retryRes.stdout + retryRes.stderr).toBe(EXIT.ok);
    expect(retryRes.stdout).toContain('RETRY: reader=outside-voice/opus-read-only model=anthropic/claude-opus-5-6');
    const replacement = readManifest(mfPath).readers.find(r => r.retry_of === 'outside-voice')!;
    expect(replacement).toBeDefined();
    expect(replacement.model?.model_id).toBe('anthropic/claude-opus-5-6');

    // Before replacement completes, superseded outside-voice is no longer required while replacement is incomplete.
    const preStatus = runBin(dir, env, 'gstack-review-dispatch', ['stage-status', '--manifest', mfPath, '--json']);
    expect(preStatus.status).toBe(EXIT.fail);
    const preJson = JSON.parse(preStatus.stdout);
    expect(preJson.incomplete.map((s: any) => s.reader)).toEqual([replacement.reader]);
    expect(preJson.stages.some((s: any) => s.reader === 'outside-voice')).toBe(false);

    // Render and complete replacement reader on exact same tree.
    const renderRepl = runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', replacement.reader]);
    expect(renderRepl.status, renderRepl.stdout + renderRepl.stderr).toBe(EXIT.ok);
    const replRendered = readManifest(mfPath).readers.find(r => r.reader === replacement.reader)!;
    expect(runBin(dir, env, 'gstack-review-dispatch', ['sent', '--ledger', m0.ledger, '--role', replRendered.role!, '--name', replRendered.name!, '--sent', replRendered.file!]).status).toBe(EXIT.ok);
    const replOut = path.join(out, 'repl-reply.txt');
    fs.writeFileSync(replOut, cleanReplyFor(replRendered.role!, tree1));
    expect(runBin(dir, env, 'gstack-review-dispatch', ['collect', '--ledger', m0.ledger, '--role', replRendered.role!, '--name', replRendered.name!, '--output', replOut, '--merged', m0.merged, '--outside-model', 'anthropic/claude-opus-5-5', '--outside-provider', 'host-subagent', '--native-model', 'google/gemini-4-neon']).status).toBe(EXIT.ok);
    expect(runBin(dir, env, 'gstack-review-dispatch', ['judge', '--ledger', m0.ledger, '--merged', m0.merged, '--judged', path.join(out, 'judged.jsonl')]).status).toBe(EXIT.ok);

    // stage-status, manifest-aware verify, and receipt write all pass.
    const postStatus = runBin(dir, env, 'gstack-review-dispatch', ['stage-status', '--manifest', mfPath, '--json']);
    expect(postStatus.status, postStatus.stdout + postStatus.stderr).toBe(EXIT.ok);
    const postJson = JSON.parse(postStatus.stdout);
    expect(postJson.review_complete).toBe(true);
    expect(postJson.bound.map((s: any) => s.reader)).toContain(replacement.reader);
    expect(postJson.stages.some((s: any) => s.reader === 'outside-voice')).toBe(false);

    const ver = runBin(dir, env, 'gstack-review-dispatch', ['verify', '--ledger', m0.ledger, '--manifest', mfPath]);
    expect(ver.status, ver.stdout + ver.stderr).toBe(EXIT.ok);
    expect(ver.stdout).toContain('REVIEW_STAGES: complete=yes');
    expect(ver.stdout).toContain('VERIFY: clean');

    const receiptOut = path.join(dir, '.state/retry-ok-receipt.json');
    const wOk = runBin(dir, env, 'gstack-ship-receipt', ['write', '--pr', '104', '--head', head1, '--base', 'main', '--version', '1.0.0', '--review-ledger', m0.ledger, '--out', receiptOut]);
    expect(wOk.status, wOk.stdout + wOk.stderr).toBe(EXIT.ok);
    expect(fs.existsSync(receiptOut)).toBe(true);
  }, 30_000);

  test('resuming rendered NOT_SENT and NOT_COLLECTED failures retires prior episodes so verify returns clean once resumed attempts complete', () => {
    const { dir, env } = makeFixtureRepo(
      { 'src/server.ts': 'export const port = 3000;\n' },
      { 'src/server.ts': 'import http from "node:http";\nexport const srv = http.createServer((_q, res) => res.end("ok"));\n' },
    );
    const out = path.join(dir, '.state/run/p1');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const mfPath = path.join(out, 'pass-manifest.json');
    const m0 = readManifest(mfPath);
    const tree1 = checkoutTree(dir)!;

    // Render red-team (leave NOT_SENT) and the outside voice (send without collect -> NOT_COLLECTED).
    expect(runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'red-team']).status).toBe(EXIT.ok);
    expect(runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'voices']).status).toBe(EXIT.ok);
    const mStaged = readManifest(mfPath);
    const ov0 = mStaged.readers.find(r => r.reader === 'outside-voice')!;
    expect(runBin(dir, env, 'gstack-review-dispatch', ['sent', '--ledger', m0.ledger, '--role', 'outside-voice', '--sent', ov0.file!]).status).toBe(EXIT.ok);

    // Resume both NOT_SENT (red-team) and NOT_COLLECTED (outside-voice) on the exact same tree.
    expect(runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', 'red-team']).status).toBe(EXIT.ok);
    expect(runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', 'outside-voice']).status).toBe(EXIT.ok);
    const mResumed = readManifest(mfPath);
    const rt1 = mResumed.readers.find(r => r.reader === 'red-team')!;
    const ov1 = mResumed.readers.find(r => r.reader === 'outside-voice')!;
    completeReader(dir, env, m0.ledger, m0.merged, rt1.file!, rt1.role!, rt1.name, tree1);
    completeReader(dir, env, m0.ledger, m0.merged, ov1.file!, ov1.role!, ov1.name, tree1);
    expect(runBin(dir, env, 'gstack-review-dispatch', ['judge', '--ledger', m0.ledger, '--merged', m0.merged, '--judged', path.join(out, 'judged.jsonl')]).status).toBe(EXIT.ok);

    const ver = runBin(dir, env, 'gstack-review-dispatch', ['verify', '--ledger', m0.ledger, '--manifest', mfPath]);
    expect(ver.status, ver.stdout + ver.stderr).toBe(EXIT.ok);
    expect(ver.stdout).toContain('BRIEF red-team SUPERSEDED');
    expect(ver.stdout).toContain('BRIEF outside-voice SUPERSEDED');
    expect(ver.stdout).toContain('REVIEW_STAGES: complete=yes');
    expect(ver.stdout).toContain('VERIFY: clean');
  }, 30_000);

  test('gstack-ship-receipt write --review-loop refuses a complete summary from an older tree or dirty working tree', () => {
    const { dir, env } = makeFixtureRepo(
      { 'src/calc.ts': 'export const add = (a: number, b: number) => a + b;\n' },
      { 'src/calc.ts': 'export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n' },
    );
    const tree1 = checkoutTree(dir)!;
    const head1 = sh(dir, env, 'git rev-parse HEAD');
    const summaryTree1 = JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, review_complete: true, review_tree: tree1 });

    // Clean tree1 matches -> accepted
    fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
    const okOut = path.join(dir, '.state/loop-ok.json');
    const wOk = runBin(dir, env, 'gstack-ship-receipt', ['write', '--pr', '105', '--head', head1, '--base', 'main', '--version', '1.0.0', '--review-loop', summaryTree1, '--out', okOut]);
    expect(wOk.status, wOk.stdout + wOk.stderr).toBe(EXIT.ok);

    // Missing review_tree on review_complete=true -> refused
    const noTreeOut = path.join(dir, '.state/loop-notree.json');
    const wNoTree = runBin(dir, env, 'gstack-ship-receipt', ['write', '--pr', '105', '--head', head1, '--base', 'main', '--version', '1.0.0', '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, review_complete: true }), '--out', noTreeOut]);
    expect(wNoTree.status).toBe(EXIT.refused);
    expect(wNoTree.stderr).toContain('STAGE_RESUME_STALE_TREE');
    expect(fs.existsSync(noTreeOut)).toBe(false);

    // Uncommitted tracked edit -> refused
    fs.appendFileSync(path.join(dir, 'src/calc.ts'), 'export const dirty = 1;\n');
    const dirtyOut = path.join(dir, '.state/loop-dirty.json');
    const wDirty = runBin(dir, env, 'gstack-ship-receipt', ['write', '--pr', '105', '--head', head1, '--base', 'main', '--version', '1.0.0', '--review-loop', summaryTree1, '--out', dirtyOut]);
    expect(wDirty.status).toBe(EXIT.refused);
    expect(wDirty.stderr).toContain('STAGE_RESUME_STALE_TREE');
    expect(fs.existsSync(dirtyOut)).toBe(false);

    // Commit edit (tree2) -> tree1 summary refused
    sh(dir, env, 'git add -A && git commit -qm tree2');
    const head2 = sh(dir, env, 'git rev-parse HEAD');
    const staleOut = path.join(dir, '.state/loop-stale.json');
    const wStale = runBin(dir, env, 'gstack-ship-receipt', ['write', '--pr', '105', '--head', head2, '--base', 'main', '--version', '1.0.0', '--review-loop', summaryTree1, '--out', staleOut]);
    expect(wStale.status).toBe(EXIT.refused);
    expect(wStale.stderr).toContain('STAGE_RESUME_STALE_TREE');
    expect(fs.existsSync(staleOut)).toBe(false);
  }, 30_000);

  test('gstack-ship-receipt write --review-ledger without --review-manifest enforces sibling pass-manifest.json and fails closed when a pass ledger lacks a manifest', () => {
    const { dir, env } = makeFixtureRepo(
      { 'src/server.ts': 'export const port = 3000;\n' },
      { 'src/server.ts': 'import http from "node:http";\nexport const srv = http.createServer((_q, res) => res.end("ok"));\n' },
    );
    const out = path.join(dir, '.state/run/p1');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const mfPath = path.join(out, 'pass-manifest.json');
    const m0 = readManifest(mfPath);
    const tree1 = checkoutTree(dir)!;
    const head1 = sh(dir, env, 'git rev-parse HEAD');

    // Complete and judge only the red team; leave the outside voice unrendered in pass-manifest.json.
    const spec = stageReader(dir, env, mfPath, 'red-team');
    completeReader(dir, env, m0.ledger, m0.merged, spec.file!, spec.role!, spec.name, tree1);
    expect(runBin(dir, env, 'gstack-review-dispatch', ['judge', '--ledger', m0.ledger, '--merged', m0.merged, '--judged', path.join(out, 'judged.jsonl')]).status).toBe(EXIT.ok);

    // Invoking write with --review-ledger alone must auto-load sibling pass-manifest.json and refuse.
    const sibRefused = path.join(dir, '.state/sib-refused.json');
    const wSib = runBin(dir, env, 'gstack-ship-receipt', ['write', '--pr', '106', '--head', head1, '--base', 'main', '--version', '1.0.0', '--review-ledger', m0.ledger, '--out', sibRefused]);
    expect(wSib.status).toBe(EXIT.refused);
    expect(wSib.stderr).toContain('RECEIPT_REVIEW_INCOMPLETE');
    expect(wSib.stderr).toContain('outside-voice');
    expect(fs.existsSync(sibRefused)).toBe(false);

    // Copying the pass ledger elsewhere without pass-manifest.json must also fail closed.
    const orphanDir = path.join(dir, '.state/orphan');
    fs.mkdirSync(orphanDir, { recursive: true });
    const orphanLedger = path.join(orphanDir, 'review-ledger.jsonl');
    fs.copyFileSync(m0.ledger, orphanLedger);
    const orphanRefused = path.join(dir, '.state/orphan-refused.json');
    const wOrphan = runBin(dir, env, 'gstack-ship-receipt', ['write', '--pr', '106', '--head', head1, '--base', 'main', '--version', '1.0.0', '--review-ledger', orphanLedger, '--out', orphanRefused]);
    expect(wOrphan.status).toBe(EXIT.refused);
    expect(wOrphan.stderr).toContain('RECEIPT_REVIEW_INCOMPLETE');
    expect(wOrphan.stderr).toContain('pass-manifest.json');
    expect(fs.existsSync(orphanRefused)).toBe(false);
  }, 30_000);
});

describe('4. Docs credential escalation and zero blanket resume from docs-only', () => {
  test('docs diff with DOC_SECRET_LINE escalates to risk:security + depth=full and never receives light-reliability', () => {
    const c = classifyDiff({
      paths: ['docs/deploy.md'],
      added: { 'docs/deploy.md': ['Run curl -H "Authorization: Bearer exampletoken123456" to verify.'] },
      removed: {},
      gateTagged: null,
      perPath: [{ path: 'docs/deploy.md', lines: 1, binary: false }],
    });
    expect(c.class).toBe('docs');
    expect(c.risk).toContain('security');

    const p = planReview({
      paths: ['docs/deploy.md'],
      added: { 'docs/deploy.md': ['Run curl -H "Authorization: Bearer exampletoken123456" to verify.'] },
      removed: {},
      scope: {},
      gateTagged: null,
      diffLines: 1,
      perPath: [{ path: 'docs/deploy.md', lines: 1, binary: false }],
      history: { fullPasses: 0, last: 'none' },
      numbers: scanNumbers({}),
    });
    expect(p.depth).toBe('full');
    expect(p.risk).toContain('security');
    expect(p.dispatches.some(d => d.brief_profile === 'light-reliability')).toBe(false);
    expect(p.dispatches.some(d => d.role === 'red-team')).toBe(true);
  });

  test('plain docs-only diff with runtime_lines=0 and zero DOC_SECRET_LINE stays docs/light without altering code review paths', () => {
    const p = planReview({
      paths: ['docs/guide.md'],
      added: { 'docs/guide.md': ['Updated quickstart instructions for local development.'] },
      removed: {},
      scope: {},
      gateTagged: null,
      diffLines: 1,
      perPath: [{ path: 'docs/guide.md', lines: 1, binary: false }],
      history: { fullPasses: 0, last: 'none' },
      numbers: scanNumbers({}),
    });
    expect(p.class).toBe('docs');
    expect(p.depth).toBe('light');
    expect(p.risk).toEqual([]);
    expect(p.runtimeLines).toBe(0);
    expect(p.dispatches).toEqual([]);
  });
});

describe('5. Cross-PR integration with factual docs-only prompt and fail-closed blocked stops', () => {
  test('sectionTextsAll loads both docs-only and light-reliability briefs, and renderBrief refuses combining docs_only with light_reliability', () => {
    const all = sectionTextsAll(ROOT);
    expect(all.outsideDocs.length).toBeGreaterThan(50);
    expect(all.specialistLight.length).toBeGreaterThan(50);
    expect(all.nativeLight.length).toBeGreaterThan(50);
    expect(all.outsideLight.length).toBeGreaterThan(50);

    const diffBase = 'abcdef1';
    const docsPrompt = renderBrief('outside-voice', { diff_base: diffBase, diff: 'diff --git a/README.md b/README.md', docs_only: '1' }, all);
    expect(docsPrompt).toContain('documentation');
    expect(docsPrompt.toLowerCase()).not.toContain('defensive-security and chaos engineer');

    const lightPrompt = renderBrief('outside-voice', { diff_base: diffBase, diff: 'diff --git a/src/a.ts b/src/a.ts', light_reliability: '1' }, all);
    expect(lightPrompt.toLowerCase()).not.toContain('defensive-security and chaos engineer');

    expect(() => renderBrief('outside-voice', { diff_base: diffBase, diff: 'diff --git a/a b/a', docs_only: '1', light_reliability: '1' }, all)).toThrow(BriefError);
  });

  test('gstack-review-dispatch resume refuses a pre_dispatch_incompatible blocked reader while preserving the bound reader', () => {
    const { dir, env } = makeFixtureRepo(
      { 'src/server.ts': 'export const port = 3000;\n' },
      { 'src/server.ts': 'import http from "node:http";\nexport const srv = http.createServer((_q, res) => res.end("ok"));\n' },
    );
    const out = path.join(dir, '.state/run/p1');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const mfPath = path.join(out, 'pass-manifest.json');
    const m0 = readManifest(mfPath);
    const tree1 = checkoutTree(dir)!;

    const spec = stageReader(dir, env, mfPath, 'voices');
    completeReader(dir, env, m0.ledger, m0.merged, spec.file!, spec.role!, spec.name, tree1);
    expect(runBin(dir, env, 'gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', spec.reader, '--state', 'intent']).status).toBe(EXIT.ok);
    expect(runBin(dir, env, 'gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', spec.reader, '--state', 'created', '--path', '2']).status).toBe(EXIT.ok);
    expect(runBin(dir, env, 'gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', spec.reader, '--state', 'collected']).status).toBe(EXIT.ok);

    expect(runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'red-team']).status).toBe(EXIT.ok);
    const inc = runBin(dir, env, 'gstack-review-dispatch', ['incompatible', '--ledger', m0.ledger, '--role', 'red-team', '--pass', 'p1', '--reason', 'brief framing conflicts with provider safety policy']);
    expect(inc.status, inc.stdout + inc.stderr).toBe(EXIT.ok);

    const st = runBin(dir, env, 'gstack-review-dispatch', ['stage-status', '--manifest', mfPath, '--json']);
    expect(st.status).toBe(EXIT.fail);
    const report = JSON.parse(st.stdout);
    expect(report.review_complete).toBe(false);
    expect(report.bound.map((s: any) => s.reader)).toContain('outside-voice');
    const rtRow = report.incomplete.find((s: any) => s.reader === 'red-team');
    expect(rtRow?.reason).toBe('pre_dispatch_incompatible');
    expect(rtRow?.owner).toBe('owner');

    const res = runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', 'red-team']);
    expect(res.status).toBe(EXIT.refused);
    expect(res.stderr).toContain('STAGE_RESUME_BLOCKED');

    const ver = runBin(dir, env, 'gstack-review-dispatch', ['verify', '--ledger', m0.ledger, '--manifest', mfPath]);
    expect(ver.status).toBe(EXIT.fail);
    expect(ver.stdout).toContain('blocked=1');
    expect(ver.stdout).toContain('incomplete_stages=');
  }, 30_000);

  test('gstack-ship-receipt write --review-loop preserves exact refusal codes for blocked, bare review_complete=false, incomplete_stages, and stale_stages', () => {
    const { dir, env } = makeFixtureRepo(
      { 'src/calc.ts': 'export const add = (a: number, b: number) => a + b;\n' },
      { 'src/calc.ts': 'export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n' },
    );
    const head1 = sh(dir, env, 'git rev-parse HEAD');
    fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
    const outFile = path.join(dir, '.state/out.json');

    const wBlocked = runBin(dir, env, 'gstack-ship-receipt', [
      'write', '--pr', '107', '--head', head1, '--base', 'main', '--version', '1.0.0',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, review_complete: false, blocked: { kind: 'pre_dispatch_incompatible' } }),
      '--out', outFile,
    ]);
    expect(wBlocked.status).toBe(EXIT.refused);
    expect(wBlocked.stderr).toContain('RECEIPT_INVALID');

    const wBareFalse = runBin(dir, env, 'gstack-ship-receipt', [
      'write', '--pr', '107', '--head', head1, '--base', 'main', '--version', '1.0.0',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, review_complete: false }),
      '--out', outFile,
    ]);
    expect(wBareFalse.status).toBe(EXIT.refused);
    expect(wBareFalse.stderr).toContain('RECEIPT_INVALID');

    const wInc = runBin(dir, env, 'gstack-ship-receipt', [
      'write', '--pr', '107', '--head', head1, '--base', 'main', '--version', '1.0.0',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, review_complete: false, incomplete_stages: [{ reader: 'red-team', lane: 'security', reason: 'not_rendered', owner: 'lane', action: 'resume' }] }),
      '--out', outFile,
    ]);
    expect(wInc.status).toBe(EXIT.refused);
    expect(wInc.stderr).toContain('RECEIPT_REVIEW_INCOMPLETE');

    const wStale = runBin(dir, env, 'gstack-ship-receipt', [
      'write', '--pr', '107', '--head', head1, '--base', 'main', '--version', '1.0.0',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, review_complete: false, stale_stages: [{ reader: 'red-team', reason: 'tree_changed' }] }),
      '--out', outFile,
    ]);
    expect(wStale.status).toBe(EXIT.refused);
    expect(wStale.stderr).toContain('STAGE_RESUME_STALE_TREE');
    expect(fs.existsSync(outFile)).toBe(false);
  }, 30_000);
});
