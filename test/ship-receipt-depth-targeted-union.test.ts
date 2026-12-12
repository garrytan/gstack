/**
 * Union of plainDocsSince and ruledChangeSince in parseReviewTargeted:
 * when post-review changes since a targeted read include both plain docs edits
 * and owner-approved edit:<path> rulings (with targetedClassesSince === []),
 * gstack-ship-receipt write accepts the targeted record while still rejecting
 * any extra file outside the union, any docs claim, or any targeted-class change.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { extractReceipt } from '../lib/ship-receipt';
import { ruledCarries } from '../lib/review-targeted-delta';
import { parseReviewTargeted, plainDocsSince, ruledEditsSince, targetedClassesSince } from '../lib/ship-receipt-depth';
import { BASE_POLICY, cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';
import { seedRepoReviewLoop } from './helpers/review-loop-fixture';

setDefaultTimeout(120_000);
const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

const MONEY_CODE = 'export const spendCapUsd = 25;\nexport function charge(amountUsd: number) { if (amountUsd > spendCapUsd) throw new Error("over cap"); return amountUsd; }\n';
const UTIL = 'export const label = (s: string) => s.trim();\n';
const ENV = { GSTACK_APPROVALS_MIRROR: '0' };

function setupBranch(postReviewFiles: Record<string, string>) {
  const repo = makeFixtureRepo({ policy: BASE_POLICY });
  repos.push(repo);
  const commitFiles = (files: Record<string, string>, msg: string) => {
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
  const passHead = commitFiles({
    'src/billing.ts': MONEY_CODE,
    'src/util.ts': UTIL,
    'docs/guide.md': '# Guide\n\nInitial overview.\n',
    'CHANGELOG.md': log.replace('## [1.2.3.0]', '## [Unreleased]\n\n- charge() caps spend\n\n## [1.2.3.0]'),
  }, 'feat');
  const head = commitFiles(postReviewFiles, 'post-review edits');
  return { repo, passHead, head };
}

const ruleEdit = (repo: FixtureRepo, file: string, head: string) =>
  runBin(repo, 'gstack-approvals', [
    'rule', '--finding', 'edit:' + file, '--head', head,
    '--reason', 'small post-review cleanup ships as a disclosed note',
    '--words', 'ship with the note', '--by', 'Repo Owner',
  ], ENV);

const targetedRecord = (head: string) => ({
  classes: ['money'],
  rules: 'r',
  brief_sha: 'a'.repeat(64),
  status: 'done',
  findings: 0,
  raised_by: 'targeted',
  head,
});

describe('parseReviewTargeted union of plainDocsSince and ruledChangeSince', () => {
  test('unit: accepts { ruled, unruled } when plainDocs covers unruled paths and classesSince is empty; rejects extras', () => {
    const readHead = 'c'.repeat(40);
    const note = { finding: 'edit:src/util.ts', approval: 'a-111111111111', by: 'Owner', head: 'd'.repeat(40), reason: 'ok', words: 'ok' } as any;
    const plainCheck = (_read: string, skip: readonly string[] = []) => {
      const remaining = ['src/util.ts', 'docs/guide.md'].filter(p => !skip.includes(p));
      return remaining.every(p => p.startsWith('docs/'));
    };

    // Union passes
    const ok = parseReviewTargeted(
      targetedRecord(readHead),
      'p2',
      () => 'p1',
      () => [],
      plainCheck,
      () => true,
      () => ({ ruled: [note], unruled: ['docs/guide.md'] }),
    );
    expect(ok).toMatchObject({
      ok: true,
      targeted: { read: readHead, ruled_edits: [{ path: 'src/util.ts', approval: 'a-111111111111', by: 'Owner' }] },
    });

    // Extra file outside the union fails
    const plainWithExtra = (_read: string, skip: readonly string[] = []) => {
      const remaining = ['src/util.ts', 'docs/guide.md', 'src/extra.ts'].filter(p => !skip.includes(p));
      return remaining.every(p => p.startsWith('docs/'));
    };
    const badExtra = parseReviewTargeted(
      targetedRecord(readHead),
      'p2',
      () => 'p1',
      () => [],
      plainWithExtra,
      () => true,
      () => ({ ruled: [note], unruled: ['docs/guide.md', 'src/extra.ts'] }),
    );
    expect(badExtra.ok).toBe(false);

    // Non-empty targeted classes still fails even when union covers every path
    const badClass = parseReviewTargeted(
      targetedRecord(readHead),
      'p2',
      () => 'p1',
      () => ['money'],
      plainCheck,
      () => true,
      () => ({ ruled: [note], unruled: ['docs/guide.md'] }),
    );
    expect(badClass.ok).toBe(false);
  });

  test('integration: plain docs + ruled non-targeted code edit passes write; extra unruled code file fails', () => {
    const { repo, passHead, head } = setupBranch({
      'src/util.ts': UTIL.replace('trim()', 'trim().toLowerCase()'),
      'docs/guide.md': '# Guide\n\nUpdated formatting notes.\n',
    });
    expect(ruleEdit(repo, 'src/util.ts', head).status).toBe(0);

    const saved = { ...process.env };
    try {
      Object.assign(process.env, repo.env, ENV);
      delete process.env.GSTACK_APPROVALS_DIR;
      // Before union, plainDocsSince alone is false because src/util.ts is code
      expect(plainDocsSince(repo.work, passHead, head, 'main')).toBe(false);
      expect(targetedClassesSince(repo.work, passHead, head, 'main')).toEqual([]);
      const partial = ruledEditsSince(repo.work, passHead, head, 'main');
      expect(partial?.ruled.map(n => n.finding)).toEqual(['edit:src/util.ts']);
      expect(partial?.unruled).toEqual(['docs/guide.md']);
      expect(plainDocsSince(repo.work, passHead, head, 'main', ['src/util.ts'])).toBe(true);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
    }

    const rulings = runBin(repo, 'gstack-approvals', ['rulings'], ENV);
    const body = path.join(repo.root, 'body.md');
    fs.writeFileSync(body, '## Summary\n\nUpdate.\n\n' + rulings.out + '\n');
    const written = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '7', '--base', 'main', '--version', '1.2.3.0',
      '--session-kind', 'unattended', ...seedRepoReviewLoop(repo, ENV), '--body', body,
      '--review-targeted', JSON.stringify(targetedRecord(passHead)),
    ], ENV);
    expect(written.status, written.err).toBe(EXIT.ok);
    const receipt = extractReceipt(fs.readFileSync(body, 'utf8')).receipt!;
    expect(receipt.review_targeted).toMatchObject({
      classes: ['money'],
      read: passHead,
      ruled_edits: [{ path: 'src/util.ts' }],
    });

    // Adding an extra unruled code file outside plainDocs union ruledEdits must fail
    const extraPath = path.join(repo.work, 'src/extra.ts');
    fs.writeFileSync(extraPath, 'export const extra = 1;\n');
    repo.git('add', '-A');
    repo.git('commit', '-q', '-m', 'unruled extra code');
    const badBody = path.join(repo.root, 'bad-body.md');
    fs.writeFileSync(badBody, '## Summary\n\nUpdate.\n\n' + rulings.out + '\n');
    const refused = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '7', '--base', 'main', '--version', '1.2.3.0',
      '--session-kind', 'unattended', '--body', badBody,
      '--review-targeted', JSON.stringify(targetedRecord(passHead)),
    ], ENV);
    expect(refused.status).toBe(EXIT.fail);
    expect(refused.err).toContain('RECEIPT_INVALID');
  });

  test('integration: docs claim alongside a ruled code edit fails write and ruledCarries agrees even when both paths are ruled', () => {
    const { repo, passHead, head } = setupBranch({
      'src/util.ts': UTIL.replace('trim()', 'trim().toLowerCase()'),
      'docs/pricing.md': '# Pricing\n\ncharge() caps spend at 30 USD per run.\n',
    });
    expect(ruleEdit(repo, 'src/util.ts', head).status).toBe(0);
    const rulings = runBin(repo, 'gstack-approvals', ['rulings'], ENV);
    const body = path.join(repo.root, 'claim-body.md');
    fs.writeFileSync(body, '## Summary\n\nUpdate.\n\n' + rulings.out + '\n');
    const refused = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '7', '--base', 'main', '--version', '1.2.3.0',
      '--session-kind', 'unattended', '--body', body,
      '--review-targeted', JSON.stringify(targetedRecord(passHead)),
    ], ENV);
    expect(refused.status).toBe(EXIT.fail);
    expect(refused.err).toContain('RECEIPT_INVALID');

    // Even when the owner also rules docs/pricing.md, both ruledCarries (review plan) and receipt write refuse
    expect(ruleEdit(repo, 'docs/pricing.md', head).status).toBe(0);
    repo.git('checkout', '-q', passHead);
    let ranPatch = '';
    try {
      ranPatch = JSON.parse(runBin(repo, 'gstack-review-plan', ['--base', 'main', '--json'], ENV).out).targeted.targeted_patch_id;
    } finally {
      repo.git('checkout', '-q', 'feat');
    }
    const saved = { ...process.env };
    try {
      Object.assign(process.env, repo.env, ENV);
      delete process.env.GSTACK_APPROVALS_DIR;
      expect(ruledCarries(repo.work, 'main', passHead, ranPatch)).toBe(false);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
    }
    const rulingsBoth = runBin(repo, 'gstack-approvals', ['rulings'], ENV);
    const bodyBoth = path.join(repo.root, 'claim-both-body.md');
    fs.writeFileSync(bodyBoth, '## Summary\n\nUpdate.\n\n' + rulingsBoth.out + '\n');
    const refusedBoth = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '7', '--base', 'main', '--version', '1.2.3.0',
      '--session-kind', 'unattended', '--body', bodyBoth,
      '--review-targeted', JSON.stringify(targetedRecord(passHead)),
    ], ENV);
    expect(refusedBoth.status).toBe(EXIT.fail);
    expect(refusedBoth.err).toContain('RECEIPT_INVALID');
  });
});
