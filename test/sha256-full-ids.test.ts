import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { commitsInRange } from '../lib/branch-review-rounds';
import { WorkflowRevisionVerifier } from '../lib/ci-audit/job-match';
import { proveCitation } from '../lib/review-citation';
import { validateDismissalRecord } from '../lib/review-dismissal-memory';
import { computeManifestSha, validateRunManifest } from '../lib/run-manifest';
import { runScriptSync } from '../lib/script-invocation';
import { gitArgvIn } from './helpers/scratch-repo';
import { buildRow, type ApprovalRow } from '../lib/approval-record';
import { GATE_SOURCE, gateDispositionDigest, gateDispositionRow, gateDispositions } from '../lib/gate-dispositions';
import { RECEIPT_RE } from '../lib/plan-reality';
import { receiptTokens } from '../lib/plan-reality-receipts';
import { SHA } from '../lib/review-clean-row-dedupe';
import { recordTaskSnapshot } from '../lib/review-task-continuity';
import { extractDirectSubjectShas, extractFallbackRevertShas } from '../lib/retro-second-look-parse';
import { stripPastedContent } from '../lib/skill-route';
import { ruledNotes } from '../lib/ruled-notes';
import { testLaneExceptionRow, testLaneExceptions } from '../lib/test-lane-exception';

// An approval row binds the full head of the commit it rules on: 40 hex in a SHA-1 repository, 64 in a SHA-256 one.
// A head of any other length binds nothing.
const BRANCH = 'feat';
const row = (scope: string, ask: string, source?: string) => {
  const r = buildRow({ scope, ask, words: 'ok', by: 'qm minder (CAPY-1)', ...(source ? { source } : {}) }, BRANCH, new Date('2026-11-05T01:02:03Z'));
  if ('code' in r) throw new Error(r.message);
  return r;
};

describe('approval rows bind a 40- or 64-hex head and no length between', () => {
  for (const [n, binds] of [[40, true], [64, true], [50, false]] as const) {
    test(`${n}-hex head`, () => {
      const head = 'c'.repeat(n), count = binds ? 1 : 0;
      expect(ruledNotes([row(`ruled_note F1 ${head}`, `ruled_note F1 at ${head}: fine`)])).toHaveLength(count);
      const lane = testLaneExceptionRow(head, ['test/a.test.ts'], 'fine');
      expect(testLaneExceptions([row(lane.scope, lane.ask)])).toHaveLength(count);
      const gate = gateDispositionRow('F1', 'G1', head, 'fine');
      const g = row(gate.scope, gate.ask, GATE_SOURCE);
      expect(gateDispositions([{ ...g, digest: gateDispositionDigest(g as unknown as Record<string, unknown>) } as ApprovalRow], BRANCH)).toHaveLength(count);
      // A fix-check grant's stop= run id reads as a phone number; only a grant scope with a full head exempts it.
      const grant = buildRow({ scope: `review_round_grant ${head} pr=507 kind=fix-check stop=507-7192673 findings=p2/outside-voice#3`, ask: `review_round_grant fix-check at ${head} for pr 507: fine`, words: 'one fix round', by: 'qm minder (CAPY-1)' }, BRANCH);
      expect('code' in grant).toBe(!binds);
    });
  }
});

test('a plan receipt names a 7-40 hex id or a labeled 64-hex commit id, and never a file checksum', () => {
  const id = 'd'.repeat(64);
  for (const [text, receipt] of [['d'.repeat(40), 'd'.repeat(40)], [`commit ${id}`, `commit ${id}`], [`commit \`${id}\``, `commit \`${id}`], [`Commit ${id}`, `Commit ${id}`], ['d'.repeat(50), null], [`commit ${'d'.repeat(65)}`, null]] as const) expect(RECEIPT_RE.exec(text)?.[0] ?? null).toBe(receipt);
  for (const sum of [id, `sha256 ${id}`, `sha256sum ${id}`, `**sha256**: \`${id}\``, `SHA256 (dist/app.tgz) = ${id}`, `${id}  dist/app.tgz`, `sha256:${'1'.repeat(3)}${id.slice(3)}`, `pre-commit ${id}`]) expect(RECEIPT_RE.test(`load measured 12ms ${sum}`), sum).toBe(false);
});

test('a labeled 64-hex id resolves as the bare id, with or without backticks', () => {
  const id = 'd'.repeat(64);
  for (const text of [`commit ${id}`, `commit \`${id}\``, `Commit ${id}`]) expect(receiptTokens(`pass ${text}`)).toEqual([id]);
});

test('a pasted log line is dropped and a sha256sum line is kept', () => {
  const strip = (line: string) => stripPastedContent(`review this branch\n\n${line}\nkeep this text`);
  expect(strip(`${'a'.repeat(64)} fix the parser`)).not.toContain('keep this text');
  for (const line of [`${'a'.repeat(64)}  dist/app.tar.gz`, `${'a'.repeat(64)} *dist/app.tar.gz`, `${'a'.repeat(50)} note`]) expect(strip(line)).toContain('keep this text');
});

test('a revert names a 7-40 or 64-hex commit id and no length between', () => {
  for (const [n, ok] of [[40, true], [64, true], [50, false]] as const) {
    const id = '1'.repeat(n);
    expect(extractDirectSubjectShas(`Revert ${id}`)).toEqual(ok ? [id] : []);
    expect(extractFallbackRevertShas('undo', `This reverts commit ${id}.`)).toEqual(ok ? [id] : []);
  }
});

test('a run manifest and a dismissal record take a 40- or 64-hex commit and no length between', () => {
  const dismissal = { file_path: 'src/a.ts', enclosing_symbol_name: 'f', enclosing_symbol_body_sha256: 'a'.repeat(64), anchor_line_quote_sha256: 'b'.repeat(64), created_at: '2026-11-05T01:02:03Z' };
  for (const [n, ok] of [[40, true], [64, true], [50, false]] as const) {
    const id = 'e'.repeat(n);
    expect(validateRunManifest({ head: id, base_sha: id, manifest_sha: computeManifestSha({ head: id, base_sha: id }) }).ok).toBe(ok);
    expect(validateDismissalRecord({ ...dismissal, created_at_commit: id }).ok).toBe(ok);
  }
});

test('a review row names a 40- or 64-hex commit and no length between', () => {
  for (const [n, ok] of [[40, true], [64, true], [50, false]] as const) expect(SHA.test('f'.repeat(n))).toBe(ok);
});

const tmps: string[] = [];
afterEach(() => { for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('a SHA-256 repository', () => {
  const setup = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-sha256-ids-'));
    tmps.push(root);
    const dir = path.join(root, 'repo'), state = path.join(root, 'state'), cfg = path.join(root, 'gitconfig');
    fs.mkdirSync(dir); fs.mkdirSync(state);
    fs.writeFileSync(cfg, '[user]\n\tname = T\n\temail = t@example.com\n[commit]\n\tgpgsign = false\n');
    const env: Record<string, string> = { ...(process.env as Record<string, string>), GSTACK_STATE_ROOT: state, GSTACK_HOME: state, GSTACK_STATE_DIR: state, HOME: state, GSTACK_APPROVALS_MIRROR: '0', GSTACK_CAPY: '', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: cfg };
    const git = (...args: string[]) => {
      const r = gitArgvIn(dir, args, 30_000, env);
      if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
      return String(r.stdout ?? '').trim();
    };
    git('init', '-q', '--object-format=sha256', '-b', 'main');
    const commit = (n: number) => {
      fs.mkdirSync(path.join(dir, '.github/workflows'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.github/workflows/ci.yml'), `name: ci${n}\n`);
      git('add', '-A'); git('commit', '-qm', `c${n}`);
      return git('rev-parse', 'HEAD');
    };
    return { dir, env, git, commit };
  };

  test('commitsInRange keeps every commit between two 64-hex heads', () => {
    const { git, dir, commit } = setup();
    const [a, b, c] = [commit(1), commit(2), commit(3)];
    expect(a).toHaveLength(64);
    expect(commitsInRange(dir, a, c)).toEqual([a, b, c].map(head => ({ head, tree: git('rev-parse', `${head}^{tree}`) })));
  });

  test('ci-audit verifies a workflow file at a 64-hex head', () => {
    const { dir, commit } = setup();
    const head = commit(1);
    expect(new WorkflowRevisionVerifier(dir).verify('.github/workflows/ci.yml', 'name: ci1\n', head)).toBe('verified');
  });

  test('a citation proof gets past the revision check with 64-hex ids', () => {
    const { dir, commit } = setup();
    const a = commit(1), b = commit(2);
    let err = '';
    try { proveCitation(dir, path.join(dir, 'missing-ledger.json'), b, a); } catch (e) { err = String(e); }
    expect(err).not.toBe('');
    expect(err).not.toContain('dirty or unknown revision');
  });

  test('a docs audit snapshot records the ids git gives the files', () => {
    const { dir, env, git, commit } = setup();
    commit(1);
    const file = '.github/workflows/ci.yml', out = path.join(path.dirname(dir), 'docs.json');
    fs.appendFileSync(path.join(dir, file), 'edited\n');
    const r = runScriptSync(path.join(import.meta.dir, '..', 'bin', 'gstack-docs-candidate'), ['snapshot', '--out', out, '--audit-id', 'a1', '--mode', 'edit', '--base', 'main', '--docs', file], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
    expect(r.status, String(r.stderr)).toBe(0);
    expect(JSON.parse(fs.readFileSync(out, 'utf8')).hashes[file]).toBe(git('hash-object', file));
  });

  test('a review task snapshot binds a 64-hex head, tree and merge base', () => {
    const { dir, env, git, commit } = setup();
    const base = commit(1);
    git('checkout', '-q', '-b', 'feat/task');
    const head = commit(2);
    const log = (...args: string[]) => runScriptSync(path.join(import.meta.dir, '..', 'bin', 'gstack-review-log'), args, { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
    const start = log('--start', 'review');
    expect(start.status, String(start.stderr)).toBe(0);
    const row = log(JSON.stringify({ skill: 'review', status: 'clean', critical: 0, findings: [], completed: true, converged: true }), '--finish', String(start.stdout).trim());
    expect(row.status, String(row.stderr)).toBe(0);
    const snap = recordTaskSnapshot(dir, env, { taskId: 'T-1', base: 'main' });
    expect(JSON.stringify(snap)).toContain(`"head":"${head}"`);
    expect(JSON.stringify(snap)).toContain(`"merge_base":"${base}"`);
  });
});
