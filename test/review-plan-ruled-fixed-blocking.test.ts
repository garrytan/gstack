/**
 * Tests that gstack-review-plan schedules the targeted reader when every changed path
 * carries a verified edit:<path> ruling even with --fixed-blocking, and never emits a
 * contradictory SKIP: targeted-only read on a claim-bearing docs edit.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ruledCarries } from '../lib/review-targeted-delta';
import { REVIEW_EXCLUDE_KEY_VERSION } from '../lib/ship-policy';
import { ruledChangeSince } from '../lib/ship-receipt-depth';
import { BASE_POLICY, cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

setDefaultTimeout(120_000);
const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

const MONEY_CODE = 'export const spendCapUsd = 25;\nexport function charge(amountUsd: number) { if (amountUsd > spendCapUsd) throw new Error("over cap"); return amountUsd; }\n';
const UTIL = 'export const label = (s: string) => s.trim();\n';
const ENV = { GSTACK_APPROVALS_MIRROR: '0' };
const run = (repo: FixtureRepo, name: string, args: string[]) => {
  const r = runBin(repo, name, args, ENV);
  return { status: r.status, stdout: r.out, stderr: r.err };
};

function shipped(edit: Record<string, string | null>) {
  const repo = makeFixtureRepo({ policy: BASE_POLICY });
  repos.push(repo);
  const write = (files: Record<string, string | null>, msg: string) => {
    for (const [p, text] of Object.entries(files)) {
      if (text === null) { fs.rmSync(path.join(repo.work, p)); continue; }
      fs.mkdirSync(path.dirname(path.join(repo.work, p)), { recursive: true });
      fs.writeFileSync(path.join(repo.work, p), text);
    }
    repo.git('add', '-A');
    repo.git('commit', '-q', '-m', msg);
    return repo.git('rev-parse', 'HEAD');
  };
  const log = fs.readFileSync(path.join(repo.work, 'CHANGELOG.md'), 'utf8');
  repo.git('checkout', '-q', '-b', 'feat');
  const passHead = write({
    'src/billing.ts': MONEY_CODE,
    'src/util.ts': UTIL,
    'CHANGELOG.md': log.replace('## [1.2.3.0]', '## [Unreleased]\n\n- charge() caps spend\n\n## [1.2.3.0]'),
  }, 'feat');
  write({
    VERSION: '1.2.4.0\n',
    'CHANGELOG.md': log.replace('## [1.2.3.0]', '## [1.2.4.0] - 2026-11-27\n\n- charge() caps spend\n\n## [1.2.3.0]'),
  }, 'release stamps');
  const head = write(edit, 'edit after the read-only final review');
  return { repo, passHead, head };
}

const rule = (repo: FixtureRepo, file: string, head: string) =>
  run(repo, 'gstack-approvals', ['rule', '--finding', `edit:${file}`, '--head', head, '--reason', 'a one-line edit after the final review ships as a disclosed note', '--words', 'ship it with the note', '--by', 'reviewer']);
const plan = (repo: FixtureRepo, args: string[]) =>
  run(repo, 'gstack-review-plan', ['--base', 'main', '--post-review', '--pass', '3', '--last', 'full', '--adversarial-ran', ...args]);
const patchAt = (repo: FixtureRepo, rev: string) => {
  repo.git('checkout', '-q', rev);
  try { return JSON.parse(run(repo, 'gstack-review-plan', ['--base', 'main', '--json']).stdout).targeted.targeted_patch_id as string; }
  finally { repo.git('checkout', '-q', 'feat'); }
};
const next = (stdout: string) => stdout.split('\n').find(l => l.startsWith('NEXT: ')) ?? '';
const dispatches = (stdout: string) => stdout.split('\n').filter(l => l.startsWith('DISPATCH: '));

describe('gstack-review-plan schedules targeted when all changed paths are ruled even with --fixed-blocking', () => {
  // Value: protects=when every changed path carries a verified edit:<path> ruling, --fixed-blocking does not override ruledAll
  //   into PR_ROUND_CAP stop or skip the targeted reader on a targeted-class edit; negative controls keep --blocking-open
  //   and unruled edits stopping; seam=bin/gstack-review-plan history.fixedBlocking and lib/review-targeted-delta.ts ruledCarries
  test('ruled money edit with --fixed-blocking plans NEXT: targeted instead of stopping at PR_ROUND_CAP; --blocking-open still stops', () => {
    const { repo, passHead, head } = shipped({ 'src/billing.ts': MONEY_CODE.replace('25', '40') });
    const ran = patchAt(repo, passHead);
    expect(rule(repo, 'src/billing.ts', head).status).toBe(0);
    for (const args of [
      ['--base', 'main', '--pass', '2', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--range-base', passHead, '--targeted-ran', ran],
      ['--base', 'main', '--prior-full', '2', '--pass', '1', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--range-base', passHead, '--targeted-ran', ran],
    ]) {
      const p = run(repo, 'gstack-review-plan', args);
      expect(p.status, p.stderr).toBe(0);
      expect(next(p.stdout)).toStartWith('NEXT: targeted (the loop is done and every edit since --range-base is ruled a note');
      expect(dispatches(p.stdout)).toEqual(['DISPATCH: targeted targeted effort=full classes=money']);
    }
    const open = run(repo, 'gstack-review-plan', ['--base', 'main', '--pass', '2', '--last', 'full', '--fixed-blocking', '--blocking-open', '--adversarial-ran', '--range-base', passHead, '--targeted-ran', ran]);
    expect(next(open.stdout)).toStartWith('NEXT: stop (');
  });

  test('ruled docs-claim edit never emits a contradictory SKIP: targeted-only read alongside NEXT: targeted', () => {
    const { repo, passHead, head } = shipped({ 'docs/billing.md': '# Billing\n\ncharge() now caps spend at 30 USD per run.\n' });
    const ran = patchAt(repo, passHead);
    expect(rule(repo, 'docs/billing.md', head).status).toBe(0);
    const p = plan(repo, ['--range-base', passHead, '--targeted-ran', ran]);
    expect(p.status, p.stderr).toBe(0);
    expect(next(p.stdout)).toStartWith('NEXT: targeted (');
    expect(p.stdout).not.toContain('SKIP: targeted-only read');
    expect(ruledCarries(repo.work, passHead, head, 'main')).toBe(false);
  });

  test('planner and receipt ruledChangeSince agree when an ordinary file is ruled and an excluded doc is unruled', () => {
    const repo = makeFixtureRepo({ policy: { ...BASE_POLICY, review_exclude_paths: ['docs/evals/**'], min_gstack_version: REVIEW_EXCLUDE_KEY_VERSION } });
    repos.push(repo);
    const write = (files: Record<string, string>, msg: string) => {
      for (const [p, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(repo.work, p)), { recursive: true });
        fs.writeFileSync(path.join(repo.work, p), text);
      }
      repo.git('add', '-A');
      repo.git('commit', '-q', '-m', msg);
      return repo.git('rev-parse', 'HEAD');
    };
    const log = fs.readFileSync(path.join(repo.work, 'CHANGELOG.md'), 'utf8');
    repo.git('checkout', '-q', '-b', 'feat');
    const passHead = write({
      'src/billing.ts': MONEY_CODE,
      'src/util.ts': UTIL,
      'docs/evals/notes.md': '# Evals\n\nInitial.\n',
      'CHANGELOG.md': log.replace('## [1.2.3.0]', '## [Unreleased]\n\n- charge() caps spend\n\n## [1.2.3.0]'),
    }, 'feat');
    const ran = patchAt(repo, passHead);
    const head = write({
      'src/util.ts': UTIL.replace('trim()', 'trim().toLowerCase()'),
      'docs/evals/notes.md': '# Evals\n\nUpdated excluded note.\n',
    }, 'ruled runtime edit plus unruled excluded doc');
    expect(rule(repo, 'src/util.ts', head).status).toBe(0);
    const p = plan(repo, ['--range-base', passHead, '--targeted-ran', ran]);
    expect(p.status, p.stderr).toBe(0);
    expect(next(p.stdout)).toStartWith('NEXT: done (');
    expect(p.stdout).toContain('SKIP: targeted-only read');
    const excluded = new Set(['docs/evals/notes.md']);
    const savedEnv = { ...process.env };
    try {
      Object.assign(process.env, repo.env, ENV);
      delete process.env.GSTACK_APPROVALS_DIR;
      expect(ruledCarries(repo.work, 'main', passHead, ran, excluded)).toBe(true);
      expect(ruledChangeSince(repo.work, passHead, head, 'main', [], excluded)?.map(n => n.finding)).toEqual(['edit:src/util.ts']);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
      for (const [k, v] of Object.entries(savedEnv)) if (v !== undefined) process.env[k] = v;
    }
  });
});
