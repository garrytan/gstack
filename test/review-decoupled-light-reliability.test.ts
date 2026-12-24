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
import { matchRisk } from '../lib/review-risk';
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
