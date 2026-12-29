import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { WorkflowRevisionVerifier } from '../lib/ci-audit/job-match';
import { buildRunManifest } from '../lib/run-manifest';
import { gitArgvIn } from './helpers/scratch-repo';
import { buildRow } from '../lib/approval-record';
import { RECEIPT_RE } from '../lib/plan-reality';
import { receiptTokens } from '../lib/plan-reality-receipts';
import { extractDirectSubjectShas, extractFallbackRevertShas } from '../lib/retro-second-look-parse';
import { stripPastedContent } from '../lib/skill-route';
import { testLaneExceptionRow, testLaneExceptions } from '../lib/test-lane-exception';

// An approval row binds the full head of the commit it rules on: 40 hex in a SHA-1 repository, 64 in a SHA-256 one.
// A head of any other length binds nothing.
const BRANCH = 'feat';
const row = (scope: string, ask: string) => {
  const r = buildRow({ scope, ask, words: 'ok', by: 'qm minder (CAPY-1)' }, BRANCH, new Date('2026-11-05T01:02:03Z'));
  if ('code' in r) throw new Error(r.message);
  return r;
};

describe('approval rows bind a 40- or 64-hex head and no length between', () => {
  for (const [n, binds] of [[40, true], [64, true], [50, false]] as const) {
    test(`${n}-hex head`, () => {
      const head = 'c'.repeat(n), count = binds ? 1 : 0;
      const lane = testLaneExceptionRow(head, ['test/a.test.ts'], 'fine');
      expect(testLaneExceptions([row(lane.scope, lane.ask)])).toHaveLength(count);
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

test('a run manifest takes a 40- or 64-hex commit and no length between', () => {
  for (const [n, ok] of [[40, true], [64, true], [50, false]] as const) {
    const id = 'e'.repeat(n);
    const build = () => buildRunManifest({ head: id, base_sha: id });
    if (ok) expect(build()).toMatchObject({ head: id, base_sha: id }); else expect(build).toThrow(/base_sha/);
  }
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
    return { dir, commit };
  };

  test('ci-audit verifies a workflow file at a 64-hex head', () => {
    const { dir, commit } = setup();
    const head = commit(1);
    expect(new WorkflowRevisionVerifier(dir).verify('.github/workflows/ci.yml', 'name: ci1\n', head)).toBe('verified');
  });
});
