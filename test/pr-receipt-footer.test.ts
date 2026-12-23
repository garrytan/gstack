/**
 * P3 (E1): opt-in head-bound "Shipped with gstack" PR footer and explainer.
 * Covers all four receipt shapes (valid multi-model, one-reviewer without second
 * model, carried/voided/abandoned/stopped/blocked lifecycle, and leak guard),
 * the pr_receipt_footer config key, CLI hooks in bin/gstack-ship-receipt, and
 * compatibility with pr-body-shape / gstack-post / plain-title.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ShipReceipt } from '../lib/headless-artifacts';
import { EXIT } from '../lib/headless-artifacts';
import { withAgentNotes } from '../lib/agent-notes';
import { mergeBodySections } from '../lib/gstack-post';
import { checkOpening, DEFAULT_TERMS, loadPlainTitlePolicy } from '../lib/plain-title';
import { checkBodyShape, foldSections, keepFor, unfoldSections } from '../lib/pr-body-shape';
import {
  extractReceiptFooter,
  footerLeaks,
  hasReceiptFooter,
  isReceiptBlocked,
  isReceiptFooterEnabled,
  isReceiptFooterLine,
  placeReceiptFooter,
  PR_RECEIPT_EXPLAINER_URL,
  PR_RECEIPT_FOOTER_MARKER,
  receiptClaims,
  removeReceiptFooter,
  renderFooterFromBody,
  renderReceiptFooter,
  syncReceiptFooter,
} from '../lib/pr-receipt-footer';
import { placeRunEntry, runStub } from '../lib/pr-review-history';
import { extractReceipt, placeReceipt, type ReceiptRun } from '../lib/ship-receipt';
import { checkReceiptProse } from '../lib/ship-receipt-prose';
import { openingLines } from '../lib/squash-message';
import { cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';
import { LISTED_REVIEW } from './helpers/recorded-review-fixture';

const ROOT = path.resolve(import.meta.dir, '..');
const CONFIG_BIN = path.join(ROOT, 'bin', 'gstack-config');

const repos: FixtureRepo[] = [];
const tmpDirs: string[] = [];
const fixture = () => {
  const r = makeFixtureRepo({ prefix: 'pr-receipt-footer-' });
  repos.push(r);
  return r;
};
const tmpDir = (prefix: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};

afterEach(() => {
  while (repos.length) cleanup(repos.pop()!);
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});
setDefaultTimeout(30_000);

const HEAD_A = '1be3d56d091bbdba65d284052efe21fbbcf157c3';
const HEAD_B = '98c278f0123456789abcdef0123456789abcdef0';
const TREE_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const TREE_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const FULL_MULTI_MODEL: ShipReceipt = {
  schema_version: 1,
  pr: 42,
  head: HEAD_A,
  base: 'main',
  head_tree: TREE_A,
  run: 'ship-42',
  review_loop: { passes: 2, blocking_found: 1, deferred: 0, fixed: 1, rounds: 2 },
  outside_voice: {
    status: 'completed',
    provider: 'host-subagent',
    model: 'openai/gpt-6.2-sol',
    family: 'openai',
    native_family: 'anthropic',
  },
  ci_carried: [{ lane: 'test', run: 46546163824, attempt: 1, tree: TREE_A }],
  gate: { test: { pass: 1765, fail: 0, skip: 0 } },
};

const OPENING = [
  'Add an opt-in single-line footer to pull requests shipped with gstack.',
  '',
  'Why: outside readers can see which checks ran on the exact commit.',
  '',
  'Nothing to do: the footer stays off unless you opt in.',
].join('\n');

describe('Shape 1: valid full multi-model receipt', () => {
  test('renders short head SHA, all three claims, explainer link, and marker', () => {
    const res = renderReceiptFooter(FULL_MULTI_MODEL, { expectedHead: HEAD_A });
    expect(res).toEqual({
      ok: true,
      head: HEAD_A,
      shortHead: '1be3d56',
      claims: ['reviewed', 'second-model reviewed', 'tests run'],
      footer: `[Shipped with gstack](${PR_RECEIPT_EXPLAINER_URL}) (\`1be3d56\`: reviewed, second-model reviewed, tests run) ${PR_RECEIPT_FOOTER_MARKER}`,
    });
    expect(res.ok && isReceiptFooterLine(res.footer)).toBe(true);
  });

  test('accepts green ci object (counts or status) as tests run', () => {
    const withCounts: ShipReceipt = {
      ...FULL_MULTI_MODEL,
      ci_carried: undefined,
      ci: { checks: { pass: 12, fail: 0, pending: 0 } },
    };
    const withStatus: ShipReceipt = {
      ...FULL_MULTI_MODEL,
      ci_carried: undefined,
      ci: { status: 'success' },
    };
    expect(receiptClaims(withCounts)).toEqual(['reviewed', 'second-model reviewed', 'tests run']);
    expect(receiptClaims(withStatus)).toEqual(['reviewed', 'second-model reviewed', 'tests run']);
  });

  test('accepts platform review bound to head as reviewed', () => {
    const platformReceipt: ShipReceipt = {
      schema_version: 1,
      head: HEAD_A,
      base: 'main',
      review_depth: {
        depth: 'platform',
        mode: 'platform',
        class: 'docs',
        runtime_lines: 0,
        rules: 'default',
        base: 'main',
        registry: null,
        gate_scan: { tagged: 0, head: HEAD_A },
        reasons: ['docs-only'],
        platform_review: { id: 'rev-1', head: HEAD_A, reviewer: 'alice' },
      },
    };
    expect(receiptClaims(platformReceipt)).toEqual(['reviewed']);
  });
});

describe('Shape 2: one-reviewer receipt and absent/unproven claims dropped', () => {
  test('never claims second-model reviewed when outside_voice is absent, unavailable, skipped, or same-family', () => {
    const oneReviewer: ShipReceipt = {
      ...FULL_MULTI_MODEL,
      outside_voice: undefined,
    };
    const res = renderReceiptFooter(oneReviewer, { expectedHead: HEAD_A });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.claims).toEqual(['reviewed', 'tests run']);
    expect(res.footer).not.toContain('second-model reviewed');

    const unavailable: ShipReceipt = {
      ...oneReviewer,
      outside_voice: { status: 'unavailable', provider: 'codex', model: 'openai/gpt-6.2-sol', family: 'openai', native_family: 'anthropic', reason: 'timeout' },
    };
    const skipped: ShipReceipt = {
      ...oneReviewer,
      outside_voice: { status: 'skipped', provider: 'codex', model: 'openai/gpt-6.2-sol', family: 'openai', native_family: 'anthropic', reason: 'light' },
    };
    const sameFamily: ShipReceipt = {
      ...oneReviewer,
      outside_voice: { status: 'completed', provider: 'host-subagent', model: 'anthropic/claude-opus-5-5', family: 'anthropic', native_family: 'anthropic' },
    };
    expect(receiptClaims(unavailable)).toEqual(['reviewed', 'tests run']);
    expect(receiptClaims(skipped)).toEqual(['reviewed', 'tests run']);
    expect(receiptClaims(sameFamily)).toEqual(['reviewed', 'tests run']);
  });

  test('drops tests run without green CI at head, even if local gate passed or CI is pending/failing', () => {
    const gateOnly: ShipReceipt = {
      schema_version: 1,
      head: HEAD_A,
      base: 'main',
      review_loop: { passes: 1, blocking_found: 0, deferred: 0 },
      gate: { test: { pass: 50, fail: 0, skip: 0 } },
    };
    expect(receiptClaims(gateOnly)).toEqual(['reviewed']);

    const pendingCi: ShipReceipt = { ...gateOnly, ci: { checks: { pass: 3, fail: 0, pending: 1 } } };
    const failingCi: ShipReceipt = { ...gateOnly, ci: { checks: { pass: 3, fail: 1, pending: 0 } } };
    const failingGateWithCarried: ShipReceipt = {
      ...FULL_MULTI_MODEL,
      outside_voice: undefined,
      gate: { test: { pass: 10, fail: 1, skip: 0 } },
    };
    const exemptedCarried: ShipReceipt = {
      ...gateOnly,
      head_tree: TREE_A,
      ci_carried: [{
        lane: 'test',
        run: 12345,
        attempt: 1,
        tree: TREE_A,
        exception: {
          head: HEAD_A,
          files: ['test/a.test.ts'],
          by: 'owner',
          reason: 'approved',
          at: '2026-12-01T00:00:00Z',
          approval: 'apr-1',
          preflight: { label: 'focused', tests_ran: 5 },
        },
      }],
    };
    expect(receiptClaims(pendingCi)).toEqual(['reviewed']);
    expect(receiptClaims(failingCi)).toEqual(['reviewed']);
    expect(receiptClaims(failingGateWithCarried)).toEqual(['reviewed']);
    expect(receiptClaims(exemptedCarried)).toEqual(['reviewed']);

    // Mixed green lane + sibling lane with exception must NOT claim tests run.
    const mixedExemptCarried: ShipReceipt = {
      ...gateOnly,
      head_tree: TREE_A,
      ci_carried: [
        { lane: 'free-tests', run: 12345, attempt: 1, tree: TREE_A },
        exemptedCarried.ci_carried![0]!,
      ],
    };
    expect(receiptClaims(mixedExemptCarried)).toEqual(['reviewed']);

    // Lint-only carried CI lane must NOT claim tests run.
    const lintOnlyCarried: ShipReceipt = {
      ...gateOnly,
      head_tree: TREE_A,
      ci_carried: [{ lane: 'pnpm_lint', run: 12346, attempt: 1, tree: TREE_A }],
    };
    expect(receiptClaims(lintOnlyCarried)).toEqual(['reviewed']);

    // Flaky exception on receipt must NOT claim tests run.
    const withFlakyException: ShipReceipt = {
      ...FULL_MULTI_MODEL,
      outside_voice: undefined,
      flaky_exception: [{ lane: 'free-tests', runs: ['12345'], cases: ['a'], grant: 'g1', by: 'owner' }],
    };
    expect(receiptClaims(withFlakyException)).toEqual(['reviewed']);
  });

  test('drops reviewed when review_loop is absent or has 0 passes, and emits bare SHA when no claims apply', () => {
    const zeroPasses: ShipReceipt = {
      schema_version: 1,
      head: HEAD_A,
      base: 'main',
      review_loop: { passes: 0, blocking_found: 0, deferred: 0 },
    };
    const res = renderReceiptFooter(zeroPasses, { expectedHead: HEAD_A });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.claims).toEqual([]);
    expect(res.footer).toBe(`[Shipped with gstack](${PR_RECEIPT_EXPLAINER_URL}) (\`1be3d56\`) ${PR_RECEIPT_FOOTER_MARKER}`);
  });

  test('emits NO footer when body has no receipt, invalid receipt, or mismatched head', () => {
    expect(renderFooterFromBody('Just a PR description.\n', HEAD_A).ok).toBe(false);
    const staleBody = placeReceipt(OPENING, FULL_MULTI_MODEL);
    const stale = renderFooterFromBody(staleBody, HEAD_B);
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.reason).toBe('head-mismatch');
  });
});

describe('Shape 3: carry rewrite and voided/abandoned/stopped/blocked removal', () => {
  test('carried receipt updates short SHA and drops tests run when tree changed without fresh CI', () => {
    const carriedChangedTree: ShipReceipt = {
      ...FULL_MULTI_MODEL,
      head: HEAD_B,
      head_tree: TREE_B,
      carry: {
        from: HEAD_A,
        reason: 'clean base merge',
        product_patch_id: 'p1',
        changed_paths: ['test/a.test.ts'],
        merge_commits: 1,
        range_diff: 'clean',
        covers: ['pre-landing review'],
        reruns: ['CI at head'],
      },
    };
    const res = renderReceiptFooter(carriedChangedTree, { expectedHead: HEAD_B });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.shortHead).toBe('98c278f');
    expect(res.claims).toEqual(['reviewed', 'second-model reviewed']);

    const carriedSameTree: ShipReceipt = { ...carriedChangedTree, head_tree: TREE_A };
    const sameRes = renderReceiptFooter(carriedSameTree, { expectedHead: HEAD_B });
    expect(sameRes.ok).toBe(true);
    if (!sameRes.ok) return;
    expect(sameRes.claims).toEqual(['reviewed', 'second-model reviewed', 'tests run']);
  });

  test('blocked, paused, recheck-carried, voided, and abandoned receipts suppress and remove footers', () => {
    const validBody = placeReceiptFooter(
      placeReceipt(OPENING, FULL_MULTI_MODEL),
      `[Shipped with gstack](${PR_RECEIPT_EXPLAINER_URL}) (\`1be3d56\`: reviewed, second-model reviewed, tests run) ${PR_RECEIPT_FOOTER_MARKER}`,
    );
    expect(hasReceiptFooter(validBody)).toBe(true);

    const blockedCases: Array<{ label: string; receipt: ShipReceipt; runs?: ReceiptRun[] }> = [
      {
        label: 'base_red',
        receipt: { ...FULL_MULTI_MODEL, base_red: { cases: ['t1'], files: ['a.ts'], base: HEAD_B, lane: 'free', expires_at: '2026-12-02T00:00:00Z' } },
      },
      {
        label: 'docs blocked',
        receipt: { ...FULL_MULTI_MODEL, docs: { status: 'blocked', scope: 'docs/' } } as ShipReceipt,
      },
      {
        label: 'approval blocked',
        receipt: { ...FULL_MULTI_MODEL, approval: { status: 'blocked' } },
      },
      {
        label: 'scoped re-check carry',
        receipt: {
          ...FULL_MULTI_MODEL,
          carry: { from: HEAD_B, reason: 'scoped re-check by reviewer', product_patch_id: 'p', changed_paths: [], merge_commits: 0, range_diff: '', covers: [], reruns: [] },
        },
      },
      {
        label: 'voided run',
        receipt: FULL_MULTI_MODEL,
        runs: [{ head: HEAD_A, run: 'ship-42', status: 'voided' }],
      },
      {
        label: 'abandoned run',
        receipt: FULL_MULTI_MODEL,
        runs: [{ head: HEAD_A, run: 'ship-42', mark: 'abandoned', by: 'owner', reason: 'superseded' }],
      },
      {
        label: 'stopped same run',
        receipt: FULL_MULTI_MODEL,
        runs: [{ head: HEAD_A, run: 'ship-42', mark: 'stop', tree: TREE_A, at: '2026-12-01T00:00:00Z' }],
      },
      {
        label: 'stopped later run at same head',
        receipt: FULL_MULTI_MODEL,
        runs: [{ head: HEAD_A, run: 'ship-later', mark: 'stop', tree: TREE_A, at: '2026-12-01T01:00:00Z' }],
      },
    ];

    for (const c of blockedCases) {
      expect(isReceiptBlocked(c.receipt, c.runs ?? []), c.label).not.toBeNull();
      const bodyWithRuns = c.runs?.length ? placeRunEntry(validBody, c.runs[0]!) : validBody;
      const sync = syncReceiptFooter(bodyWithRuns, c.receipt, { expectedHead: HEAD_A, enabled: true });
      expect(sync.action, c.label).toBe('removed');
      expect(sync.footer, c.label).toBeNull();
      expect(hasReceiptFooter(sync.body), c.label).toBe(false);
    }
    const failedTargeted = { ...FULL_MULTI_MODEL, review_targeted: { classes: ['auth'], rules: 'r', brief_sha: 'a'.repeat(40), product_patch_id: 'p', status: 'failed', findings: 1, raised_by: 'r1' } };
    expect(isReceiptBlocked(failedTargeted as unknown as ShipReceipt), 'an older receipt whose removed targeted reader failed').toBeNull();
  });

  test('an earlier voided run with a different run id does not block a fresh replacement receipt, and a stop on an older commit does not block a new commit', () => {
    const olderVoid: ReceiptRun[] = [{ head: HEAD_A, run: 'ship-old', status: 'voided' }];
    expect(isReceiptBlocked(FULL_MULTI_MODEL, olderVoid)).toBeNull();
    const res = renderReceiptFooter(FULL_MULTI_MODEL, { expectedHead: HEAD_A, runs: olderVoid });
    expect(res.ok).toBe(true);

    const olderStop: ReceiptRun[] = [{ head: HEAD_A, run: 'ship-42', mark: 'stop', tree: TREE_A, at: '2026-12-01T00:00:00Z' }];
    const freshCommit = renderReceiptFooter(
      { ...FULL_MULTI_MODEL, head: HEAD_B, run: 'ship-43' },
      { expectedHead: HEAD_B, runs: olderStop },
    );
    expect(freshCommit.ok).toBe(true);
  });
});

describe('Shape 4: leak guard (publicReceiptLeaks and plain-text sanitizer)', () => {
  test('refuses receipts containing home paths or internal Capy ids without echoing the secret value', () => {
    const leakyHome: ShipReceipt = { ...FULL_MULTI_MODEL, run: '/home/alice/.capy/work/ship-42' };
    const resHome = renderReceiptFooter(leakyHome, { expectedHead: HEAD_A });
    expect(resHome.ok).toBe(false);
    if (!resHome.ok) {
      expect(resHome.reason).toBe('leaks');
      expect(resHome.leaks).toEqual(['run (a home path)']);
      expect(resHome.detail).not.toContain('alice');
    }

    const leakyId: ShipReceipt = { ...FULL_MULTI_MODEL, thread: 'jam_01M8GSKHFHTDZWPHJVG6ZVJ3D4' };
    const resId = renderReceiptFooter(leakyId, { expectedHead: HEAD_A });
    expect(resId.ok).toBe(false);
    if (!resId.ok) {
      expect(resId.reason).toBe('leaks');
      expect(resId.leaks).toEqual(['thread (a Capy thread or message id)']);
    }

    const leakyUrl = renderReceiptFooter(FULL_MULTI_MODEL, {
      expectedHead: HEAD_A,
      explainerUrl: 'https://example.com/jam_01M8GSKHFHTDZWPHJVG6ZVJ3D4',
    });
    expect(leakyUrl.ok).toBe(false);
    if (!leakyUrl.ok) expect(leakyUrl.reason).toBe('leaks');
  });

  test('footerLeaks catches control characters, tracker codes, and internal jargon in visible footer text', () => {
    const clean = `[Shipped with gstack](${PR_RECEIPT_EXPLAINER_URL}) (\`1be3d56\`: reviewed) ${PR_RECEIPT_FOOTER_MARKER}`;
    expect(footerLeaks(FULL_MULTI_MODEL, clean)).toEqual([]);

    expect(footerLeaks(FULL_MULTI_MODEL, `${clean}\ninjected`)).toContain('footer (control character or newline)');
    expect(footerLeaks(FULL_MULTI_MODEL, `[Shipped with gstack](${PR_RECEIPT_EXPLAINER_URL}) (\`1be3d56\`: outside voice) ${PR_RECEIPT_FOOTER_MARKER}`)).toContain('footer (internal jargon: outside voice)');
    expect(footerLeaks(FULL_MULTI_MODEL, `[Shipped with gstack](${PR_RECEIPT_EXPLAINER_URL}) (\`1be3d56\`: ABC-123) ${PR_RECEIPT_FOOTER_MARKER}`)).toContain('footer (tracker code)');
    expect(DEFAULT_TERMS.length).toBeGreaterThan(0);
  });
});

describe('bin/gstack-config pr_receipt_footer key', () => {
  test('isReceiptFooterEnabled fails closed on missing, false, or unexpected config values', () => {
    const state = tmpDir('gstack-footer-cfg-');
    expect(isReceiptFooterEnabled({ GSTACK_STATE_ROOT: state })).toBe(false);
    fs.writeFileSync(path.join(state, 'config.yaml'), 'pr_receipt_footer: false\n');
    expect(isReceiptFooterEnabled({ GSTACK_STATE_ROOT: state })).toBe(false);
    fs.writeFileSync(path.join(state, 'config.yaml'), 'pr_receipt_footer: yes\n');
    expect(isReceiptFooterEnabled({ GSTACK_STATE_ROOT: state })).toBe(false);
    fs.writeFileSync(path.join(state, 'config.yaml'), 'pr_receipt_footer: true\n');
    expect(isReceiptFooterEnabled({ GSTACK_STATE_ROOT: state })).toBe(true);
  });

  test.skipIf(process.platform === 'win32')('defaults to false, validates true|false strictly, and appears in list and defaults', () => {
    const state = tmpDir('gstack-footer-bin-cfg-');
    const env = { ...process.env, HOME: state, GSTACK_STATE_ROOT: state, GSTACK_HOME: state };
    const run = (args: string[]) => spawnSync('bash', [CONFIG_BIN, ...args], { encoding: 'utf8', env, timeout: 30_000 });

    const def = run(['get', 'pr_receipt_footer']);
    expect(def.status).toBe(0);
    expect(def.stdout.trim()).toBe('false');

    const bad = run(['set', 'pr_receipt_footer', 'maybe']);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("pr_receipt_footer 'maybe' not recognized");
    expect(run(['get', 'pr_receipt_footer']).stdout.trim()).toBe('false');

    expect(run(['set', 'pr_receipt_footer', 'true']).status).toBe(0);
    expect(run(['get', 'pr_receipt_footer']).stdout.trim()).toBe('true');
    expect(isReceiptFooterEnabled({ GSTACK_STATE_ROOT: state })).toBe(true);

    for (const verb of ['list', 'defaults']) {
      const out = run([verb]);
      expect(out.status).toBe(0);
      expect(out.stdout).toMatch(/pr_receipt_footer:/);
    }

    expect(run(['set', 'pr_receipt_footer', 'false']).status).toBe(0);
    expect(run(['get', 'pr_receipt_footer']).stdout.trim()).toBe('false');
  });
});

describe.skipIf(process.platform === 'win32')('bin/gstack-ship-receipt CLI integration', () => {
  test('write never emits a footer and strips stale ones; result appends only when opted in; stub --void, abandoned, and carry update or remove it', () => {
    const repo = fixture();
    const head1 = repo.git('rev-parse', 'HEAD');
    const tree1 = repo.git('rev-parse', 'HEAD^{tree}');
    const bodyFile = path.join(repo.root, 'pr-body.md');
    const stateOff = path.join(repo.root, 'state-off');
    const stateOn = path.join(repo.root, 'state-on');
    fs.mkdirSync(stateOff, { recursive: true });
    fs.mkdirSync(stateOn, { recursive: true });
    fs.writeFileSync(path.join(stateOn, 'config.yaml'), 'pr_receipt_footer: true\n');

    const staleLine = `[Shipped with gstack](${PR_RECEIPT_EXPLAINER_URL}) (\`0000000\`: reviewed, second-model reviewed, tests run) ${PR_RECEIPT_FOOTER_MARKER}`;
    fs.writeFileSync(bodyFile, `${OPENING}\n\n${staleLine}\n`);

    // 1. write strips any stale footer and never appends one even when opted in.
    const w = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '11', '--base', 'main', '--run', 'run-p3',
      '--review-loop', '{"passes":1,"blocking_found":0,"deferred":0}',
      '--outside-voice', '{"status":"completed","provider":"host-subagent","model":"openai/gpt-6.2-sol","family":"openai","native_family":"anthropic"}',
      '--ci', '{"checks":{"pass":4,"fail":0,"pending":0}}',
      '--body', bodyFile,
    ], { GSTACK_STATE_ROOT: stateOn, GSTACK_HOME: stateOn });
    expect(w.status).toBe(EXIT.ok);
    const afterWrite = fs.readFileSync(bodyFile, 'utf8');
    expect(hasReceiptFooter(afterWrite)).toBe(false);
    expect(extractReceipt(afterWrite).receipt?.head).toBe(head1);

    // 2. result with default config (false) adds NO footer.
    fs.cpSync(path.join(stateOn, 'projects'), path.join(stateOff, 'projects'), { recursive: true });
    const resOff = runBin(repo, 'gstack-ship-receipt', [
      'result', '--body', bodyFile, '--out', path.join(repo.root, 'run-off'),
    ], { GSTACK_STATE_ROOT: stateOff, GSTACK_HOME: stateOff });
    expect(resOff.status, resOff.err).toBe(EXIT.ok);
    expect(hasReceiptFooter(fs.readFileSync(bodyFile, 'utf8'))).toBe(false);

    // 3. result with pr_receipt_footer: true appends the head-bound footer.
    const resOn = runBin(repo, 'gstack-ship-receipt', [
      'result', '--body', bodyFile, '--out', path.join(repo.root, 'run-on'),
    ], { GSTACK_STATE_ROOT: stateOn, GSTACK_HOME: stateOn });
    expect(resOn.status).toBe(EXIT.ok);
    const afterResult = fs.readFileSync(bodyFile, 'utf8');
    const short1 = head1.slice(0, 7);
    expect(extractReceiptFooter(afterResult)).toBe(
      `[Shipped with gstack](${PR_RECEIPT_EXPLAINER_URL}) (\`${short1}\`: reviewed, second-model reviewed, tests run) ${PR_RECEIPT_FOOTER_MARKER}`,
    );

    // 4. carry across a test-only commit rewrites the footer to the new head and drops stale tests run.
    fs.mkdirSync(path.join(repo.work, 'test'), { recursive: true });
    fs.writeFileSync(path.join(repo.work, 'test', 'extra.test.ts'), 'export const x = 1;\n');
    repo.git('add', 'test/extra.test.ts');
    repo.git('commit', '-qm', 'add extra test');
    const head2 = repo.git('rev-parse', 'HEAD');
    const tree2 = repo.git('rev-parse', 'HEAD^{tree}');
    expect(tree2).not.toBe(tree1);

    // Carry with config OFF still updates the existing footer rather than leaving a stale SHA.
    const carried = runBin(repo, 'gstack-ship-receipt', [
      'carry', '--body', bodyFile, '--base', 'main', '--out', path.join(repo.root, 'run-carry'),
    ], { GSTACK_STATE_ROOT: stateOff, GSTACK_HOME: stateOff });
    expect(carried.status).toBe(EXIT.ok);
    const afterCarry = fs.readFileSync(bodyFile, 'utf8');
    const short2 = head2.slice(0, 7);
    expect(extractReceiptFooter(afterCarry)).toBe(
      `[Shipped with gstack](${PR_RECEIPT_EXPLAINER_URL}) (\`${short2}\`: reviewed, second-model reviewed) ${PR_RECEIPT_FOOTER_MARKER}`,
    );

    // 5. stub --void removes the footer completely.
    const voided = runBin(repo, 'gstack-ship-receipt', [
      'stub', '--body', bodyFile, '--run', 'run-p3', '--void',
    ], { GSTACK_STATE_ROOT: stateOn, GSTACK_HOME: stateOn });
    expect(voided.status).toBe(EXIT.ok);
    expect(hasReceiptFooter(fs.readFileSync(bodyFile, 'utf8'))).toBe(false);

    // Re-running result on a body whose current run is voided keeps the footer removed.
    const resVoided = runBin(repo, 'gstack-ship-receipt', [
      'result', '--body', bodyFile, '--out', path.join(repo.root, 'run-voided'),
    ], { GSTACK_STATE_ROOT: stateOn, GSTACK_HOME: stateOn });
    expect(resVoided.status).toBe(EXIT.ok);
    expect(resVoided.err).toContain('RECEIPT_FOOTER: omitted (blocked: ship run was voided)');
    expect(hasReceiptFooter(fs.readFileSync(bodyFile, 'utf8'))).toBe(false);

    // 6. abandoned removes an existing footer completely.
    const bodyForAbandon = path.join(repo.root, 'pr-abandon.md');
    fs.writeFileSync(bodyForAbandon, afterCarry);
    expect(hasReceiptFooter(fs.readFileSync(bodyForAbandon, 'utf8'))).toBe(true);
    const ab = runBin(repo, 'gstack-ship-receipt', [
      'abandoned', '--body', bodyForAbandon, '--run', 'run-p3', '--by', 'maintainer', '--reason', 'replaced by fresh attempt',
    ], { GSTACK_STATE_ROOT: stateOn, GSTACK_HOME: stateOn });
    expect(ab.status).toBe(EXIT.ok);
    expect(hasReceiptFooter(fs.readFileSync(bodyForAbandon, 'utf8'))).toBe(false);

    // 7. result removes a stale footer when the receipt is missing/stale or paused on base_red.
    const bodyPaused = path.join(repo.root, 'pr-paused.md');
    const pausedReceipt: ShipReceipt = {
      schema_version: 1,
      head: head2,
      base: 'main',
      reviews: [LISTED_REVIEW],
      base_red: { cases: ['c1'], files: ['a.ts'], base: head1, lane: 'free', expires_at: '2026-12-02T00:00:00Z' },
    };
    fs.writeFileSync(bodyPaused, placeReceiptFooter(placeReceipt(OPENING, pausedReceipt), staleLine));
    const resPaused = runBin(repo, 'gstack-ship-receipt', [
      'result', '--body', bodyPaused, '--out', path.join(repo.root, 'run-paused'),
    ], { GSTACK_STATE_ROOT: stateOn, GSTACK_HOME: stateOn });
    expect(resPaused.status).toBe(EXIT.fail);
    expect(hasReceiptFooter(fs.readFileSync(bodyPaused, 'utf8'))).toBe(false);

    const bodyStale = path.join(repo.root, 'pr-stale.md');
    fs.writeFileSync(bodyStale, placeReceiptFooter(placeReceipt(OPENING, { schema_version: 1, head: head1, base: 'main' }), staleLine));
    const resStale = runBin(repo, 'gstack-ship-receipt', [
      'result', '--body', bodyStale, '--out', path.join(repo.root, 'run-stale'),
    ], { GSTACK_STATE_ROOT: stateOn, GSTACK_HOME: stateOn });
    expect(resStale.status).toBe(EXIT.refused);
    expect(hasReceiptFooter(fs.readFileSync(bodyStale, 'utf8'))).toBe(false);
  });

  test.skipIf(process.platform === 'win32')('result --pr posts via gh pr edit normally and hands off via HOST_PUBLISH (stderr under --json) on Capy', () => {
    const repo = fixture();
    const head = repo.git('rev-parse', 'HEAD');
    const state = path.join(repo.root, 'state-pr');
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'config.yaml'), 'pr_receipt_footer: true\n');
    const initialBody = placeReceipt(OPENING, {
      schema_version: 1,
      pr: 7,
      head,
      base: 'main',
      reviews: [LISTED_REVIEW],
      review_loop: { passes: 1, blocking_found: 0, deferred: 0 },
    });
    const shimDir = path.join(repo.root, 'gh-full');
    fs.mkdirSync(shimDir, { recursive: true });
    const editedFile = path.join(repo.root, 'edited-body.md');
    fs.writeFileSync(path.join(shimDir, 'pr.json'), JSON.stringify({ headRefOid: head, body: initialBody }));
    fs.writeFileSync(path.join(shimDir, 'repo.json'), JSON.stringify({ nameWithOwner: 'example/repo', url: 'https://github.com/example/repo' }));
    const ghScript = [
      '#!/bin/sh',
      'if [ "$1" = "pr" ] && [ "$2" = "view" ]; then',
      `  cat "${path.join(shimDir, 'pr.json')}"`,
      '  exit 0',
      'fi',
      'if [ "$1" = "pr" ] && [ "$2" = "edit" ]; then',
      '  while [ $# -gt 0 ]; do',
      '    if [ "$1" = "--body-file" ]; then cp "$2" "' + editedFile + '"; exit 0; fi',
      '    shift',
      '  done',
      '  exit 1',
      'fi',
      'if [ "$1" = "repo" ] && [ "$2" = "view" ]; then',
      `  cat "${path.join(shimDir, 'repo.json')}"`,
      '  exit 0',
      'fi',
      'echo "unsupported gh $*" >&2; exit 1',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(shimDir, 'gh'), ghScript, { mode: 0o755 });
    const baseEnv = {
      PATH: `${shimDir}:${process.env.PATH ?? ''}`,
      GSTACK_STATE_ROOT: state,
      GSTACK_HOME: state,
    };

    // Standard CLI mode edits the PR body via gh pr edit.
    const cliRes = runBin(repo, 'gstack-ship-receipt', ['result', '--pr', '7'], { ...baseEnv, GSTACK_CAPY: '0' });
    expect(cliRes.status).toBe(EXIT.ok);
    expect(fs.existsSync(editedFile)).toBe(true);
    expect(extractReceiptFooter(fs.readFileSync(editedFile, 'utf8'))).toBe(
      `[Shipped with gstack](${PR_RECEIPT_EXPLAINER_URL}) (\`${head.slice(0, 7)}\`: reviewed) ${PR_RECEIPT_FOOTER_MARKER}`,
    );

    // Capy host-publish mode with --json keeps stdout valid JSON and emits HOST_PUBLISH on stderr.
    const capyRes = runBin(repo, 'gstack-ship-receipt', ['result', '--pr', '7', '--json'], { ...baseEnv, GSTACK_CAPY: '1' });
    expect(capyRes.status).toBe(EXIT.ok);
    const parsed = JSON.parse(capyRes.out);
    expect(parsed.status).toBe('complete');
    expect(parsed.footer_action).toBe('appended');
    expect(parsed.footer).toContain(`\`${head.slice(0, 7)}\`: reviewed`);
    expect(capyRes.err).toContain('HOST_PUBLISH: pr-body 7');
    const handoffMatch = /body-file=(\S+)/.exec(capyRes.err);
    expect(handoffMatch).not.toBeNull();
    expect(extractReceiptFooter(fs.readFileSync(handoffMatch![1]!, 'utf8'))).toBe(parsed.footer);

    // Failed gh pr edit on a bound receipt warns without turning GSTACK_RESULT into status=incomplete.
    const failShimDir = path.join(repo.root, 'gh-edit-fail');
    fs.mkdirSync(failShimDir, { recursive: true });
    fs.writeFileSync(path.join(failShimDir, 'pr.json'), JSON.stringify({ headRefOid: head, body: initialBody }));
    const failGh = [
      '#!/bin/sh',
      'if [ "$1" = "pr" ] && [ "$2" = "view" ]; then',
      `  cat "${path.join(failShimDir, 'pr.json')}"`,
      '  exit 0',
      'fi',
      'if [ "$1" = "pr" ] && [ "$2" = "edit" ]; then',
      '  echo "HTTP 403 forbidden" >&2',
      '  exit 1',
      'fi',
      'exit 1',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(failShimDir, 'gh'), failGh, { mode: 0o755 });
    const failRes = runBin(repo, 'gstack-ship-receipt', ['result', '--pr', '7', '--json', '--out', path.join(repo.root, 'run-edit-fail')], {
      PATH: `${failShimDir}:${process.env.PATH ?? ''}`,
      GSTACK_STATE_ROOT: state,
      GSTACK_HOME: state,
      GSTACK_CAPY: '0',
    });
    expect(failRes.status).toBe(EXIT.ok);
    const failParsed = JSON.parse(failRes.out);
    expect(failParsed.status).toBe('complete');
    expect(failParsed.footer_action).toBe('failed');
    expect(failRes.err).toContain('RECEIPT_FOOTER: failed to update PR body');

    // Failed gh pr edit when REMOVING a stale footer on a blocked/stopped receipt must NOT report complete.
    const staleWithStop = placeReceiptFooter(
      placeRunEntry(initialBody, { head, run: 'run-stop-live', mark: 'stop', tree: repo.git('rev-parse', 'HEAD^{tree}'), at: '2026-12-01T00:00:00Z' }),
      `[Shipped with gstack](${PR_RECEIPT_EXPLAINER_URL}) (\`${head.slice(0, 7)}\`: reviewed) ${PR_RECEIPT_FOOTER_MARKER}`,
    );
    fs.writeFileSync(path.join(failShimDir, 'pr.json'), JSON.stringify({ headRefOid: head, body: staleWithStop }));
    const failRemoveRes = runBin(repo, 'gstack-ship-receipt', ['result', '--pr', '7', '--json', '--out', path.join(repo.root, 'run-remove-fail')], {
      PATH: `${failShimDir}:${process.env.PATH ?? ''}`,
      GSTACK_STATE_ROOT: state,
      GSTACK_HOME: state,
      GSTACK_CAPY: '0',
    });
    expect(failRemoveRes.status).toBe(EXIT.fail);
    expect(JSON.parse(failRemoveRes.out).status).toBe('incomplete');

    // Concurrent PR description edit between read #1 and write is preserved.
    const raceShimDir = path.join(repo.root, 'gh-race');
    fs.mkdirSync(raceShimDir, { recursive: true });
    const raceEdited = path.join(repo.root, 'race-edited.md');
    const raceCount = path.join(raceShimDir, 'count');
    const reviewerBody = initialBody.replace(OPENING, OPENING + '\n\nReviewer added a note.');
    fs.writeFileSync(path.join(raceShimDir, 'view1.json'), JSON.stringify({ headRefOid: head, body: initialBody }));
    fs.writeFileSync(path.join(raceShimDir, 'view2.json'), JSON.stringify({ headRefOid: head, body: reviewerBody }));
    const raceGh = [
      '#!/bin/sh',
      'if [ "$1" = "pr" ] && [ "$2" = "view" ]; then',
      `  if [ ! -f "${raceCount}" ]; then echo 1 > "${raceCount}"; cat "${path.join(raceShimDir, 'view1.json')}"; else cat "${path.join(raceShimDir, 'view2.json')}"; fi`,
      '  exit 0',
      'fi',
      'if [ "$1" = "pr" ] && [ "$2" = "edit" ]; then',
      '  while [ $# -gt 0 ]; do',
      '    if [ "$1" = "--body-file" ]; then cp "$2" "' + raceEdited + '"; exit 0; fi',
      '    shift',
      '  done',
      '  exit 1',
      'fi',
      'exit 1',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(raceShimDir, 'gh'), raceGh, { mode: 0o755 });
    const raceRes = runBin(repo, 'gstack-ship-receipt', ['result', '--pr', '7', '--out', path.join(repo.root, 'run-race')], {
      PATH: `${raceShimDir}:${process.env.PATH ?? ''}`,
      GSTACK_STATE_ROOT: state,
      GSTACK_HOME: state,
      GSTACK_CAPY: '0',
    });
    expect(raceRes.status).toBe(EXIT.ok);
    const afterRace = fs.readFileSync(raceEdited, 'utf8');
    expect(afterRace).toContain('Reviewer added a note.');
    expect(hasReceiptFooter(afterRace)).toBe(true);

    // Concurrent PR head move between read #1 and write refuses with QUEUE_RECEIPT_STALE and writes nothing.
    fs.unlinkSync(raceCount);
    fs.unlinkSync(raceEdited);
    fs.writeFileSync(path.join(raceShimDir, 'view2.json'), JSON.stringify({ headRefOid: HEAD_B, body: initialBody }));
    const movedRes = runBin(repo, 'gstack-ship-receipt', ['result', '--pr', '7', '--out', path.join(repo.root, 'run-moved')], {
      PATH: `${raceShimDir}:${process.env.PATH ?? ''}`,
      GSTACK_STATE_ROOT: state,
      GSTACK_HOME: state,
      GSTACK_CAPY: '0',
    });
    expect(movedRes.status).toBe(EXIT.refused);
    expect(fs.existsSync(raceEdited)).toBe(false);
  });

  test('stop --body removes an existing footer and subsequent result does not re-add it', () => {
    const repo = fixture();
    const head = repo.git('rev-parse', 'HEAD');
    const tree = repo.git('rev-parse', 'HEAD^{tree}');
    const state = path.join(repo.root, 'state-stop');
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'config.yaml'), 'pr_receipt_footer: true\n');
    const env = { GSTACK_STATE_ROOT: state, GSTACK_HOME: state };

    // Seed a valid bound receipt and append the opted-in footer via result.
    const bodyFile = path.join(repo.root, 'stop-body.md');
    fs.writeFileSync(bodyFile, placeReceipt(OPENING, {
      schema_version: 1,
      head,
      base: 'main',
      run: 'run-orig',
      reviews: [LISTED_REVIEW],
      review_loop: { passes: 1, blocking_found: 0, deferred: 0 },
    }));
    const r1 = runBin(repo, 'gstack-ship-receipt', ['result', '--body', bodyFile, '--out', path.join(repo.root, 'run-before-stop')], env);
    expect(r1.status).toBe(EXIT.ok);
    expect(hasReceiptFooter(fs.readFileSync(bodyFile, 'utf8'))).toBe(true);

    // Record a bound via:ship review row in this repo's review log so `stop` binds cleanly.
    const slugRes = runBin(repo, 'gstack-slug', [], env);
    expect(slugRes.status).toBe(0);
    const slugMatch = /^SLUG=(.+)$/m.exec(slugRes.out);
    expect(slugMatch).not.toBeNull();
    const reviewDir = path.join(state, 'projects', slugMatch![1]!);
    fs.mkdirSync(reviewDir, { recursive: true });
    const branch = repo.git('rev-parse', '--abbrev-ref', 'HEAD');
    const reviewRow = {
      skill: 'review',
      via: 'ship',
      timestamp: '2026-12-01T00:05:00Z',
      status: 'issues_found',
      completed: true,
      converged: false,
      commit: head.slice(0, 7),
      commit_full: head,
      tree,
      wtree: tree,
      review_binding: { state: 'verified', start_wtree: tree, end_wtree: tree },
    };
    fs.writeFileSync(path.join(reviewDir, `${branch}-reviews.jsonl`), JSON.stringify(reviewRow) + '\n');

    const stopRes = runBin(repo, 'gstack-ship-receipt', [
      'stop', '--body', bodyFile, '--run', 'run-stopped', '--since', '2026-12-01T00:00:00Z',
    ], env);
    expect(stopRes.status).toBe(EXIT.ok);
    expect(hasReceiptFooter(fs.readFileSync(bodyFile, 'utf8'))).toBe(false);

    // A later result call at the same head sees the stop marker and keeps the footer absent.
    const r2 = runBin(repo, 'gstack-ship-receipt', ['result', '--body', bodyFile, '--out', path.join(repo.root, 'run-after-stop')], env);
    expect(r2.status).toBe(EXIT.ok);
    expect(hasReceiptFooter(fs.readFileSync(bodyFile, 'utf8'))).toBe(false);
    expect(r2.err).toContain('ship run stopped at review limit');
  });
});

describe('PR body shape, folding, merging, and plain-title compatibility', () => {
  test('footer after Agent notes passes checkBodyShape, fold/unfold, checkOpening, prose check, and stays out of squash commit message', () => {
    const policy = loadPlainTitlePolicy(ROOT);
    expect(policy).not.toBeNull();
    const res = renderReceiptFooter(FULL_MULTI_MODEL, { expectedHead: HEAD_A });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const badge = '<!-- capy-badge:start -->\n<a href="https://capy.ai/x"><img src="b"></a>\n<!-- capy-badge:end -->';
    const rawBody = `${OPENING}\n\n## What changed\n\n- Added the opt-in footer.\n\n${withAgentNotes('', '').trim()}\n\n${badge}\n`;
    const withRec = placeReceipt(rawBody, FULL_MULTI_MODEL);
    const withFooter = placeReceiptFooter(withRec, res.footer);

    // Idempotent placement and sits above the Capy badge.
    expect(placeReceiptFooter(withFooter, res.footer)).toBe(withFooter);
    expect(withFooter.indexOf(res.footer)).toBeGreaterThan(withFooter.indexOf('</details>'));
    expect(withFooter.indexOf(res.footer)).toBeLessThan(withFooter.indexOf('<!-- capy-badge:start -->'));

    const folded = foldSections(withFooter, policy!.unfolded_headings);
    expect(checkOpening(folded, policy)).toEqual([]);
    expect(checkBodyShape(folded, policy!.terms, keepFor(policy))).toEqual([]);
    expect(checkReceiptProse(FULL_MULTI_MODEL as unknown as Record<string, unknown>, folded).mismatches).toEqual([]);
    expect(foldSections(unfoldSections(folded), policy!.unfolded_headings)).toBe(folded);
    expect(openingLines(folded)).not.toContain('Shipped with gstack');

    // Forward-compatible managed footer with a future claim wording still passes checkBodyShape.
    const futureFooter = `[Shipped with gstack](${PR_RECEIPT_EXPLAINER_URL}) (\`1be3d56\`: reviewed, design checked) ${PR_RECEIPT_FOOTER_MARKER}`;
    const withFuture = placeReceiptFooter(withRec, futureFooter);
    expect(checkBodyShape(foldSections(withFuture, policy!.unfolded_headings), policy!.terms, keepFor(policy))).toEqual([]);

    // Forged trailing text (arbitrary prose, external URL, no receipt, or duplicate footer) is refused by checkBodyShape.
    const forged = `${withRec.replace(badge, '').trimEnd()}\n\nArbitrary trailing prose ${PR_RECEIPT_FOOTER_MARKER}\n`;
    expect(checkBodyShape(foldSections(forged), policy!.terms, keepFor(policy)).some(f => f.kind === 'receipt-placement')).toBe(true);
    const externalUrlNoReceipt = `${OPENING}\n\n${withAgentNotes('', 'Just notes.').trim()}\n\n[Shipped with gstack](https://example.org) (all checks passed) ${PR_RECEIPT_FOOTER_MARKER}\n`;
    expect(checkBodyShape(foldSections(externalUrlNoReceipt), policy!.terms, keepFor(policy)).some(f => f.kind === 'receipt-placement')).toBe(true);
    const externalUrlWithReceipt = `${withRec.replace(badge, '').trimEnd()}\n\n[Shipped with gstack](https://example.org) (\`1be3d56\`: reviewed) ${PR_RECEIPT_FOOTER_MARKER}\n`;
    expect(checkBodyShape(foldSections(externalUrlWithReceipt), policy!.terms, keepFor(policy)).some(f => f.kind === 'receipt-placement')).toBe(true);
    const duplicateFooters = `${withRec.replace(badge, '').trimEnd()}\n\n${res.footer}\n${res.footer}\n`;
    expect(checkBodyShape(foldSections(duplicateFooters), policy!.terms, keepFor(policy)).some(f => f.kind === 'receipt-placement')).toBe(true);

    // Removal restores a clean body without disturbing fenced OR 4-space-indented Markdown code examples.
    const indentedExample = `    ${res.footer}`;
    const withExample = `${OPENING}\n\n## Example\n\n\`\`\`markdown\n${res.footer}\n\`\`\`\n\nIndented example:\n\n${indentedExample}\n`;
    const exampleWithReal = placeReceiptFooter(placeReceipt(withExample, FULL_MULTI_MODEL), res.footer);
    const stripped = removeReceiptFooter(exampleWithReal);
    expect(hasReceiptFooter(stripped)).toBe(false);
    expect(stripped).toContain(`\`\`\`markdown\n${res.footer}\n\`\`\``);
    expect(stripped).toContain(indentedExample);
  });

  test('gstack-post mergeBodySections drops stale footer on new receipt post and preserves footer on partial edits', () => {
    const res = renderReceiptFooter(FULL_MULTI_MODEL, { expectedHead: HEAD_A });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const badge = '<!-- capy-badge:start -->\n<a href="https://capy.ai/x"><img src="b"></a>\n<!-- capy-badge:end -->\n';
    const current = placeReceiptFooter(
      `${placeReceipt(`${OPENING}\n\n## What changed\n\n- First.\n`, FULL_MULTI_MODEL)}\n${badge}`,
      res.footer,
    );

    // Full post replacing Agent notes with a fresh receipt drops the old footer cleanly.
    const incomingFull = placeReceipt(`${OPENING}\n\n## What changed\n\n- Updated.\n`, {
      ...FULL_MULTI_MODEL,
      head: HEAD_B,
    });
    const fullMerged = mergeBodySections(unfoldSections(current), unfoldSections(incomingFull));
    expect(hasReceiptFooter(fullMerged.body)).toBe(false);
    expect(fullMerged.body).toContain('<!-- capy-badge:start -->');
    expect(checkBodyShape(foldSections(fullMerged.body))).toEqual([]);

    // Bare replacement receipt section drops the stale footer cleanly.
    const bareReceiptBlock = `\`\`\`gstack-ship-receipt\n${JSON.stringify({ ...FULL_MULTI_MODEL, head: HEAD_B })}\n\`\`\`\n`;
    const bareMerged = mergeBodySections(unfoldSections(current), bareReceiptBlock);
    expect(hasReceiptFooter(bareMerged.body)).toBe(false);

    // Replacement Agent notes without a receipt drops the stale footer cleanly.
    const receiptlessNotes = withAgentNotes(`${OPENING}\n\n## What changed\n\n- Cleared notes.\n`, 'Notes only.');
    const clearedMerged = mergeBodySections(unfoldSections(current), unfoldSections(receiptlessNotes));
    expect(hasReceiptFooter(clearedMerged.body)).toBe(false);

    // Partial edit touching only a heading keeps the footer after Agent notes and before the Capy badge.
    const partial = mergeBodySections(unfoldSections(current), '## What changed\n\n- Clarified wording.\n');
    expect(extractReceiptFooter(partial.body)).toBe(res.footer);
    expect(partial.body.indexOf(res.footer)).toBeGreaterThan(partial.body.indexOf('</details>'));
    expect(partial.body.indexOf(res.footer)).toBeLessThan(partial.body.indexOf('<!-- capy-badge:start -->'));
    expect(checkBodyShape(foldSections(partial.body))).toEqual([]);
  });
});
