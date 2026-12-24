/**
 * GST-6852: Stop recursive review-of-review loops while preserving actual correctness checks.
 *
 * Part 1: a finished Step 14.5 documentation audit is reused while nothing it covered changed, and
 * otherwise only what changed is rechecked, as often as needed: no count ever stops an audit.
 *
 * Part 2: Non-executable Markdown/text prose edits and non-billing review-ledger / round-cap
 * plumbing do not falsely trigger targeted (money) or invalidate a clean runtime targeted carry,
 * while real billing/payment/charge/invoice/pricing/auth/secret/security/data/gate diffs,
 * code/script .tmpl files, executable prose scripts, caller spend-ledger caps, and financial
 * doc claims remain strictly protected.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { collectCommit, collectLive } from '../lib/review-collect';
import { classifyDiff, depthOfCommitInput } from '../lib/review-depth';
import { AGENT_SKILL_PROMPT_PATH, FINANCIAL_WORDS, isMoneyPath, matchRisk, NON_BILLING_REVIEW_FILES, NON_MONEY_LEDGER_QUALIFIERS, RISK_RULES } from '../lib/review-risk';
import { TARGETED_RULES, targetedClasses, type TargetedInput } from '../lib/review-targeted';
import { ruledCarries, targetedDelta } from '../lib/review-targeted-delta';
import { broadCompletionBlockReason, docsVerifyPrompt, parseDocsResultFile, protectedDocsEdits, type DocsResult } from '../lib/ship-docs-result';
import { docsChangeSince, parseReviewTargeted, plainDocsSince, ruledEditsSince, targetedClassesSince } from '../lib/ship-receipt-depth';
import { EXIT } from '../lib/headless-artifacts';
import { BASE_POLICY, cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

setDefaultTimeout(120_000);
const ROOT = path.resolve(import.meta.dir, '..');
const repos: FixtureRepo[] = [];
const savedEnv = { ...process.env };
function restoreEnv() {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  for (const [k, v] of Object.entries(savedEnv)) if (v !== undefined) process.env[k] = v;
}
const useRepoEnv = (repo: FixtureRepo, extra: Record<string, string> = {}) => {
  Object.assign(process.env, repo.env, extra);
  delete process.env.GSTACK_APPROVALS_DIR;
};
afterEach(() => {
  restoreEnv();
  while (repos.length) cleanup(repos.pop()!);
});

const commit = (repo: FixtureRepo, files: Record<string, string>, msg: string) => {
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo.work, f)), { recursive: true });
    fs.writeFileSync(path.join(repo.work, f), text);
  }
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', msg);
  return repo.git('rev-parse', 'HEAD');
};

const targetedInput = (paths: string[], o: Partial<TargetedInput> = {}): TargetedInput => ({
  paths,
  added: {},
  removed: {},
  scope: { SCOPE_AUTH: 'false' },
  gateTagged: 0,
  ...o,
});

const SAMPLE_PRIOR_RESULT: DocsResult = {
  schema_version: 1,
  audit_id: 'docs-broad-1',
  status: 'blocked',
  files_updated: [],
  files_reviewed: ['docs/guide.md', 'docs/api.md'],
  blockers: ['docs/guide.md:2 still has outdated flag description'],
  decisions: ['docs/api.md:1 verified current'],
  documentation_section: 'Broad audit found one accuracy blocker in docs/guide.md.',
};

describe('Part 1: Step 14.5 audits go by what changed, never by a count (GST-6852)', () => {
  const auditRepo = (prefix: string) => {
    const repo = makeFixtureRepo({ prefix });
    repos.push(repo);
    commit(repo, { 'package.json': '{"name":"fixture","version":"1.0.0"}\n', 'app.ts': 'export const x = 1;\n', 'docs/guide.md': '# Guide\n', 'docs/api.md': '# API\n' }, 'seed docs');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', '-b', 'feat');
    commit(repo, { 'app.ts': 'export const x = 2;\n', 'docs/guide.md': '# Guide\n\nUpdated guide.\n' }, 'branch change');
    const at = (name: string) => path.join(repo.root, name);
    const bin = (...args: string[]) => runBin(repo, 'gstack-docs-candidate', args);
    const snapshot = (id: string, ...extra: string[]) => bin('snapshot', '--out', at(`${id}.json`), '--audit-id', id, '--mode', 'edit', '--base', 'main', '--docs', 'docs/guide.md,docs/api.md', ...extra);
    const result = (id: string, fields: Partial<DocsResult> = {}, marker = 'SESSION_KIND: spawned\n') => {
      fs.writeFileSync(at(`${id}.txt`), marker + JSON.stringify({ ...SAMPLE_PRIOR_RESULT, audit_id: id, status: 'current', blockers: [], ...fields }) + '\n');
      const r = bin('result', at(`${id}.txt`), '--audit-id', id, '--out-dir', at('records'), '--candidate', at(`${id}.json`));
      return r.out;
    };
    const write = (file: string, text: string) => fs.writeFileSync(path.join(repo.work, file), text);
    const prior = () => { const r = bin('prior', '--base', 'main'); expect(r.status, r.err).toBe(0); return r.out; };
    return { repo, at, bin, snapshot, result, write, prior };
  };

  // Value: protects=any number of failed audits and rechecks still start, an unchanged finished audit is reused across runs and
  //   detached commits, and saved counts from an older gstack block nobody; fails_when=a launch count, a saved limit or an
  //   unreadable record refuses or skips an audit; seam=none
  test('a third failed audit and a fifth recheck still start, and an unchanged finished audit is reused', () => {
    const f = auditRepo('docs-audit-reuse-');
    expect(f.prior()).toContain('DOCS_AUDIT: new');
    for (const id of ['bad-1', 'bad-2', 'bad-3']) {
      expect(f.snapshot(id).status, id).toBe(0);
      fs.writeFileSync(f.at(`${id}.txt`), 'the child crashed\n');
      expect(f.bin('result', f.at(`${id}.txt`), '--audit-id', id, '--out-dir', f.at('records'), '--candidate', f.at(`${id}.json`)).out).toContain('DOCS_RESULT_INVALID');
      expect(f.prior()).toContain('DOCS_AUDIT: new');
    }

    expect(f.snapshot('full').status).toBe(0);
    expect(f.result('full', { status: 'blocked', blockers: ['docs/guide.md:2 is outdated'] })).toContain('DOCS_AUDIT: finished audit_id=full status=blocked');
    expect(f.prior()).toContain('DOCS_AUDIT: reuse audit_id=full status=blocked');
    let last = 'full';
    for (const n of [1, 2, 3, 4, 5]) {
      f.write('docs/guide.md', `# Guide\n\nFix ${n}.\n`);
      expect(f.prior()).toContain(`DOCS_AUDIT: recheck audit_id=${last} status=${n === 1 ? 'blocked' : 'current'} changed: "docs/guide.md"\nPRIOR_RESULT: ${f.at(`records/${last}-result.json`)}\n`);
      const id = `recheck-${n}`;
      const snap = f.bin('snapshot', '--out', f.at(`${id}.json`), '--audit-id', id, '--mode', 'edit', '--base', 'main', '--docs', 'docs/guide.md', '--verify-of', f.at(`records/${last}-result.json`));
      expect(snap.status, snap.err).toBe(0);
      expect(f.result(id, { files_reviewed: ['docs/guide.md'] })).toContain(`DOCS_AUDIT: finished audit_id=${id}`);
      expect(f.prior()).toContain(`DOCS_AUDIT: reuse audit_id=${id} status=current`);
      last = id;
    }
    commit(f.repo, {}, 'commit the audited docs');
    expect(f.prior()).toContain('DOCS_AUDIT: reuse');
    f.write('docs/api.md', '# API\n\nEdited after five rechecks.\n');
    f.write('new.ts', 'export {};\n');
    expect(f.prior()).toContain('changed: "docs/api.md" "new.ts"');

    const [repoKey] = fs.readdirSync(path.join(f.repo.home, 'docs-audits'));
    const [branchFile] = fs.readdirSync(path.join(f.repo.home, 'docs-audits', repoKey!));
    const spent = JSON.stringify({ schema_version: 1, broad_completed: { audit_id: 'old', status: 'current', recorded_at: '' }, broad_launches: [1, 2].map(n => ({ key: `k${n}`, reason: 'DOCS_RESULT_INVALID', recorded_at: '' })), verify_launches: [1, 2].map(n => ({ audit_id: `v${n}`, verify_of: 'old', recorded_at: '' })), install_refusal_refunds: 1 });
    for (const dir of ['docs-broad-cap', 'docs-audits']) {
      for (const saved of [spent, '{not-json']) {
        fs.mkdirSync(path.join(f.repo.home, dir, repoKey!), { recursive: true });
        fs.writeFileSync(path.join(f.repo.home, dir, repoKey!, branchFile!), saved);
        expect(f.prior(), dir).toContain(dir === 'docs-audits' ? 'DOCS_AUDIT: new' : 'DOCS_AUDIT: recheck');
        expect(f.snapshot('after-old-counts').status, dir).toBe(0);
        expect(f.bin('snapshot', '--out', f.at('v.json'), '--audit-id', 'v', '--mode', 'edit', '--base', 'main', '--docs', 'docs/api.md', '--verify-of', f.at('records/full-result.json')).status, dir).toBe(0);
      }
    }

    f.repo.git('checkout', '-q', '-f', '--detach', 'HEAD');
    expect(f.snapshot('detached').status).toBe(0);
    expect(f.result('detached')).toContain('DOCS_AUDIT: finished');
    commit(f.repo, { 'docs/guide.md': '# Guide\n\nDetached.\n' }, 'detached commit');
    expect(f.prior()).toContain('DOCS_AUDIT: recheck audit_id=detached');
  });

  // Value: protects=only an audit that ran as the spawned child, stayed in its scope and saw current inputs is reused; fails_when=
  //   a stale, unmarked, empty-blocked or out-of-scope audit is recorded as finished; seam=none
  test('an audit that is stale, unmarked, empty or out of scope is never recorded as finished', () => {
    const f = auditRepo('docs-audit-unfinished-');
    const cases: Array<[string, Partial<DocsResult>, string, [string, string] | null, string]> = [
      ['stale', {}, 'SESSION_KIND: spawned\n', ['app.ts', 'export const x = 3;\n'], 'stale or unreported changes=["app.ts"]'],
      ['unmarked', {}, '', null, 'missing SESSION_KIND: spawned marker'],
      ['prose-marker', {}, 'The start command echoed `SESSION_KIND: spawned`.\n', null, 'missing SESSION_KIND: spawned marker'],
      ['empty', { status: 'blocked', files_reviewed: [], blockers: ['missing input'] }, 'SESSION_KIND: spawned\n', null, 'blocked before auditing any documentation file'],
      ['protected', { status: 'updated', files_updated: ['package.json'] }, 'SESSION_KIND: spawned\n', ['package.json', '{"version":"9.9.9"}\n'], 'protected file edits'],
      ['scope', { status: 'updated', files_updated: ['app.ts'] }, 'SESSION_KIND: spawned\n', ['app.ts', 'export const x = 4;\n'], 'outside permitted docs scope'],
    ];
    for (const [id, fields, marker, edit, why] of cases) {
      expect(f.snapshot(id).status, id).toBe(0);
      if (edit) f.write(...edit);
      const out = f.result(id, fields, marker);
      expect(out, id).toContain(`DOCS_AUDIT: unfinished audit_id=${id}`);
      expect(out, id).toContain(why);
      expect(f.prior(), id).toContain('DOCS_AUDIT: new');
    }
    expect(f.bin('result', f.at('stale.txt'), '--audit-id', 'stale', '--out-dir', f.at('records')).out).toContain('DOCS_AUDIT: not recorded (pass --candidate');

    expect(f.snapshot('repaired').status).toBe(0);
    const line = { ...SAMPLE_PRIOR_RESULT, audit_id: 'repaired', status: 'current', blockers: [] };
    fs.writeFileSync(f.at('first.txt'), '`SESSION_KIND: spawned`\n' + JSON.stringify({ ...line, documentation_section: undefined }) + '\n');
    fs.writeFileSync(f.at('reply.txt'), JSON.stringify(line) + '\n');
    const repaired = f.bin('result', f.at('reply.txt'), '--repair-of', f.at('first.txt'), '--audit-id', 'repaired', '--out-dir', f.at('records'), '--candidate', f.at('repaired.json'));
    expect(repaired.out).toContain('DOCS_AUDIT: finished audit_id=repaired status=current');

    expect(protectedDocsEdits([
      'review/references/blocker-gate.md', 'docs/file-lock.md', 'docs/clock.md', 'bun.lock', 'bun.lockb', 'pnpm-lock.yaml', 'package-lock.json', 'Cargo.lock', 'nested/yarn.lock',
    ])).toEqual(['Cargo.lock', 'bun.lock', 'bun.lockb', 'nested/yarn.lock', 'package-lock.json', 'pnpm-lock.yaml']);
  });

  // Value: protects=bounded verification scopes the child prompt and verify_docs to fixed paths while preserving prior
  //   broad-audit freshness coverage in hashes so later edits to untouched broad-audited docs are caught by compare;
  //   fails_when=verify-prompt omits the no-broad-sweep guard or accepts globs/traversal, or snapshot --verify-of drops
  //   docs/api.md from freshness hashes; seam=gstack-docs-candidate
  test('verify-prompt and snapshot --verify-of bound verification scope while preserving broad-audit freshness coverage', () => {
    const prompt = docsVerifyPrompt(SAMPLE_PRIOR_RESULT, 'docs-verify-2', ['docs/guide.md'], {
      mode: 'read-only',
      branch: 'fix/stop-recursive-review-loops',
      base: 'main',
    });
    expect(prompt).toContain('Recheck only what changed after it.');
    expect(prompt).toContain('document-release/SKILL.md');
    expect(prompt).toContain('GSTACK_SESSION_KIND=spawned ');
    expect(prompt).toContain('SESSION_KIND: spawned');
    expect(prompt).toContain('docs-broad-1');
    expect(prompt).toContain('Do NOT run another broad documentation sweep');
    expect(prompt).toContain('- docs/guide.md');
    expect(prompt).toContain('[blocker] docs/guide.md:2');
    expect(prompt).toContain('<<<PRIOR_FINDINGS');
    expect(() => docsVerifyPrompt(SAMPLE_PRIOR_RESULT, 'docs-verify-2', [])).toThrow();
    expect(() => docsVerifyPrompt(SAMPLE_PRIOR_RESULT, 'docs-verify-2', ['../escape.md'])).toThrow();
    expect(() => docsVerifyPrompt(SAMPLE_PRIOR_RESULT, 'docs-verify-2', ['docs/*.md'])).toThrow();

    const badResult = parseDocsResultFile('{"schema_version":1,"audit_id":"x","status":"current","files_updated":["a.md"],"files_reviewed":[],"blockers":[],"decisions":[],"documentation_section":"ok"}');
    expect(badResult.ok).toBe(false);

    const repo = makeFixtureRepo({ prefix: 'gst6852-verify-' });
    repos.push(repo);
    commit(repo, { 'docs/guide.md': '# Guide\n', 'docs/api.md': '# API\n' }, 'seed docs');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', '-b', 'feat');
    commit(repo, { 'docs/guide.md': '# Guide\n\nClarified flag description.\n' }, 'fix doc blocker');

    const priorFile = path.join(repo.root, 'docs-broad-1-result.json');
    fs.writeFileSync(priorFile, JSON.stringify(SAMPLE_PRIOR_RESULT) + '\n');

    const cliPrompt = runBin(repo, 'gstack-docs-candidate', [
      'verify-prompt', priorFile, '--audit-id', 'docs-verify-2', '--paths', 'docs/guide.md', '--mode', 'read-only',
    ]);
    expect(cliPrompt.status, cliPrompt.err).toBe(0);
    expect(cliPrompt.out).toContain('- docs/guide.md');

    const unnarrowed = runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', path.join(repo.root, 'bad-pre.json'), '--audit-id', 'docs-verify-2', '--mode', 'read-only', '--base', 'main', '--verify-of', priorFile,
    ]);
    expect(unnarrowed.status).toBe(1);
    expect(unnarrowed.err).toContain('--verify-of requires explicit --docs');

    const dirVerifySnap = runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', path.join(repo.root, 'bad-dir.json'), '--audit-id', 'docs-verify-dir', '--mode', 'read-only', '--base', 'main', '--docs', 'docs', '--verify-of', priorFile,
    ]);
    expect(dirVerifySnap.status).toBe(1);
    expect(dirVerifySnap.err).toContain('not directory roots');

    const dirVerifyPrompt = runBin(repo, 'gstack-docs-candidate', [
      'verify-prompt', priorFile, '--audit-id', 'docs-verify-dir', '--paths', 'docs', '--mode', 'read-only',
    ]);
    expect(dirVerifyPrompt.status).toBe(1);
    expect(dirVerifyPrompt.err).toContain('not directories');

    const prePath = path.join(repo.root, 'v2-pre.json');
    const postPath = path.join(repo.root, 'v2-post.json');
    const pre = runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', prePath, '--audit-id', 'docs-verify-2', '--mode', 'read-only', '--base', 'main',
      '--select', 'docs/guide.md', '--docs', 'docs/guide.md', '--verify-of', priorFile,
    ]);
    expect(pre.status, pre.err).toBe(0);
    expect(pre.out).toContain('AUDIT_KIND: verify (prior=docs-broad-1; rechecks only what changed)');
    const preJson = JSON.parse(fs.readFileSync(prePath, 'utf8'));
    expect(preJson).toMatchObject({ audit_kind: 'verify', verify_of: 'docs-broad-1', verify_docs: ['docs/guide.md'] });
    expect(preJson.docs).toContain('docs/api.md');
    expect(Object.keys(preJson.hashes)).toContain('docs/api.md');

    const post = runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', postPath, '--audit-id', 'docs-verify-2', '--mode', 'read-only', '--base', 'main',
      '--select', 'docs/guide.md', '--docs', 'docs/guide.md', '--pre', prePath,
    ]);
    expect(post.status, post.err).toBe(0);
    const postJson = JSON.parse(fs.readFileSync(postPath, 'utf8'));
    expect(postJson).toMatchObject({ audit_kind: 'verify', verify_of: 'docs-broad-1', verify_docs: ['docs/guide.md'] });
    expect(Object.keys(postJson.hashes)).toContain('docs/api.md');

    fs.writeFileSync(path.join(repo.work, 'docs/api.md'), '# API\n\nUnverified late drift.\n');
    const cmp = runBin(repo, 'gstack-docs-candidate', ['compare', postPath]);
    expect(cmp.status, cmp.err).toBe(0);
    expect(JSON.parse(cmp.out).content_changed).toContain('docs/api.md');
  });

  // Value: protects=broadCompletionBlockReason accepts bare and matching single-backticked standalone
  //   SESSION_KIND: spawned lines (including optional unknown-kind notes) while rejecting mismatched
  //   backticks, prose/inline mentions, and non-spawned values;
  //   fails_when=valid standalone backticked echoes fail Attempt 1 or mismatched/prose/non-spawned lines pass;
  //   seam=lib/ship-docs-result.ts
  test('broadCompletionBlockReason accepts bare or matching single-backticked standalone markers and rejects mismatched backticks, prose mentions, and non-spawned values', () => {
    const okResult: DocsResult = {
      ...SAMPLE_PRIOR_RESULT,
      status: 'current',
      blockers: [],
      documentation_section: 'Docs reviewed and current.',
    };
    const jsonTail = JSON.stringify(okResult);

    const accepted: Array<[string, string]> = [
      ['bare standalone', 'SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['single-backticked standalone', '`SESSION_KIND: spawned`\n' + jsonTail + '\n'],
      ['single-backticked standalone with surrounding spaces and CRLF', '  `SESSION_KIND: spawned`  \r\n' + jsonTail + '\r\n'],
      ['bare standalone with tab separator', 'SESSION_KIND:\tspawned\n' + jsonTail + '\n'],
      ['bare standalone with unknown-kind suffix', "SESSION_KIND: spawned (unknown kind 'custom')\n" + jsonTail + '\n'],
      ['single-backticked standalone with unknown-kind suffix', "`SESSION_KIND: spawned (unknown kind 'custom')`\n" + jsonTail + '\n'],
      ['bare standalone with empty unknown-kind suffix', "SESSION_KIND: spawned (unknown kind '')\n" + jsonTail + '\n'],
    ];
    for (const [label, raw] of accepted) {
      expect(broadCompletionBlockReason(raw, okResult), label).toBeNull();
    }

    const rejectedMissing: Array<[string, string]> = [
      ['absent marker (JSON-only)', jsonTail + '\n'],
      ['JSON string containing marker', JSON.stringify({ ...okResult, documentation_section: 'SESSION_KIND: spawned' }) + '\n'],
      ['mismatched opening backtick', '`SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['mismatched closing backtick', 'SESSION_KIND: spawned`\n' + jsonTail + '\n'],
      ['double backticks', '``SESSION_KIND: spawned``\n' + jsonTail + '\n'],
      ['single-line triple backticks', '```SESSION_KIND: spawned```\n' + jsonTail + '\n'],
      ['spaces inside single backticks', '` SESSION_KIND: spawned `\n' + jsonTail + '\n'],
      ['inline prose backtick mention', 'The start command echoed `SESSION_KIND: spawned` and finished.\n' + jsonTail + '\n'],
      ['bulleted prose backtick mention', '- **Lifecycle:** start echoed `SESSION_KIND: spawned` cleanly.\n' + jsonTail + '\n'],
      ['bare mention in prose sentence', 'Audit report mentions SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['bold prefix on same line', '**Note:** SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['blockquoted marker', '> SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['bulleted standalone line', '- SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['compound pipe value', 'SESSION_KIND: spawned|interactive\n' + jsonTail + '\n'],
      ['compound semicolon value', 'SESSION_KIND: spawned; interactive\n' + jsonTail + '\n'],
      ['missing separator after colon', 'SESSION_KIND:spawned\n' + jsonTail + '\n'],
    ];
    for (const [label, raw] of rejectedMissing) {
      expect(broadCompletionBlockReason(raw, okResult), label).toBe('missing SESSION_KIND: spawned marker in child output');
    }

    const rejectedNonSpawned: Array<[string, string, string]> = [
      ['bare interactive', 'SESSION_KIND: interactive\n' + jsonTail + '\n', 'echoed SESSION_KIND: interactive'],
      ['backticked interactive', '`SESSION_KIND: interactive`\n' + jsonTail + '\n', 'echoed SESSION_KIND: interactive'],
      ['interactive with unknown-kind spawned decoy', "SESSION_KIND: interactive (unknown kind 'spawned')\n" + jsonTail + '\n', 'echoed SESSION_KIND: interactive'],
      ['backticked interactive with unknown-kind spawned decoy', "`SESSION_KIND: interactive (unknown kind 'spawned')`\n" + jsonTail + '\n', 'echoed SESSION_KIND: interactive'],
      ['wrong case SPAWNED', 'SESSION_KIND: SPAWNED\n' + jsonTail + '\n', 'echoed SESSION_KIND: SPAWNED'],
      ['trailing period on spawned', 'SESSION_KIND: spawned.\n' + jsonTail + '\n', 'echoed SESSION_KIND: spawned.'],
    ];
    for (const [label, raw, expected] of rejectedNonSpawned) {
      const reason = broadCompletionBlockReason(raw, okResult);
      expect(reason, label).toContain('missing spawned marker');
      expect(reason, label).toContain(expected);
    }

    // Empty preflight-blocked result stays rejected even with valid backticked standalone marker
    expect(broadCompletionBlockReason('`SESSION_KIND: spawned`\n' + jsonTail + '\n', {
      ...okResult,
      status: 'blocked',
      files_reviewed: [],
      files_updated: [],
      blockers: ['Missing input'],
    })).toContain('blocked before auditing any documentation file');
  });
});

describe('Part 2: Anti-recursion money/prose/carry classification with real correctness checks preserved (GST-6852)', () => {
  // Value: protects=pure Markdown/text prose edits never falsely trigger targeted (money) while code/script .tmpl files,
  //   executable prose scripts through real collectors (collectCommit/collectLive), and secret/security lines in prose
  //   stay strictly protected; fails_when=prose wording triggers money, or code .tmpl / #! prose script skips money;
  //   seam=lib/review-risk.ts & lib/review-collect.ts
  test('non-executable Markdown/text prose never triggers money; code .tmpl, executable prose via real collectors, and secrets/security still fire', () => {
    const proseCases: Array<[string, string[]]> = [
      ['capy/skill/gstack/SKILL.md', ['Run gstack-ship-budget note --credits "$GSTACK_SHIP_CREDITS" after each step.']],
      ['docs/review-policy.md', ['| money | any spend_cap spelling, billing, pricing, credits, or cap_usd |']],
      ['docs/ship-policy.md', ['trial_reservation_usd above 0 and at most 100; bisect --spend-cap 5']],
      ['ship/sections/budget-handoff.md.tmpl', ['Print the spend table (spent, reserved, credits, budget).']],
      ['eval-plan/SKILL.md.tmpl', ['Seat-metered arms hold none of the cap and settle unknown charges in the ledger.']],
      ['captain/templates/spend-ceiling.md', ['Routine internal token/dollar adjustments within CREW_SHARE.']],
      ['captain/templates/flaky-ledger.md', ['## Open flaky tests in the ledger']],
    ];
    for (const [p, lines] of proseCases) {
      const risk = matchRisk({ codePaths: [p], added: { [p]: lines }, scopeAuth: false });
      expect(risk.has('money'), `${p} must not trigger money`).toBe(false);
      expect(targetedClasses(targetedInput([p], { added: { [p]: lines } })).classes, `${p} targeted`).toEqual([]);
      expect(classifyDiff({ paths: [p], gateTagged: 0, added: { [p]: lines } }).class).toBe('code');
    }

    for (const [p, line] of [['src/billing.ts.tmpl', 'export const spend_cap_usd = 5;'], ['scripts/runner.sh.tmpl', 'spend_cap_usd=5'], ['config/pricing.py.tmpl', 'PRICE = 10']] as const) {
      expect(targetedClasses(targetedInput([p], { added: { [p]: [line] } })).classes, `${p} must stay money`).toEqual(['money']);
    }

    const repo = makeFixtureRepo({ prefix: 'gst6852-exec-prose-' });
    repos.push(repo);
    useRepoEnv(repo);
    repo.git('checkout', '-q', '-b', 'feat');
    const baseSha = repo.git('rev-parse', 'origin/main');
    const headSha = commit(repo, { 'templates/charge.md': '#!/usr/bin/env bash\nspend_cap_usd=5\n' }, 'executable prose script');
    const committed = collectCommit(repo.work, baseSha, headSha);
    expect(committed.executables).toContain('templates/charge.md');
    expect(targetedClasses(targetedInput([...committed.paths], { added: committed.added, removed: committed.removed, executables: committed.executables, consumed: committed.consumed, drawings: committed.drawings })).classes).toEqual(['money']);
    fs.writeFileSync(path.join(repo.work, 'templates/charge.md'), '#!/usr/bin/env bash\nspend_cap_usd=10\n');
    const live = collectLive(repo.work, 'main');
    expect(live.executables).toContain('templates/charge.md');
    expect(targetedClasses(targetedInput([...live.paths], { added: live.added, removed: live.removed, executables: live.executables, consumed: live.consumed, drawings: live.drawings })).classes).toEqual(['money']);

    // Deleting or de-shebanging an executable prose script with spend_cap_usd keeps targeted (money) via mergeBase executability
    const delRepo = makeFixtureRepo({ prefix: 'gst6852-exec-del-' });
    repos.push(delRepo);
    useRepoEnv(delRepo);
    const seedExec = commit(delRepo, { 'templates/charge.md': '#!/usr/bin/env bash\nspend_cap_usd=5\n' }, 'seed executable prose');
    delRepo.git('push', '-q', 'origin', 'main');
    delRepo.git('checkout', '-q', '-b', 'strip');
    const strippedHead = commit(delRepo, { 'templates/charge.md': '# Plain docs now\n' }, 'strip shebang and cap');
    const stripped = collectCommit(delRepo.work, seedExec, strippedHead);
    expect(stripped.executables).toContain('templates/charge.md');
    expect(targetedClasses(targetedInput([...stripped.paths], { added: stripped.added, removed: stripped.removed, executables: stripped.executables, consumed: stripped.consumed, drawings: stripped.drawings })).classes).toEqual(['money']);
    fs.unlinkSync(path.join(delRepo.work, 'templates/charge.md'));
    const deletedLive = collectLive(delRepo.work, 'main');
    expect(deletedLive.executables).toContain('templates/charge.md');
    expect(targetedClasses(targetedInput([...deletedLive.paths], { added: deletedLive.added, removed: deletedLive.removed, executables: deletedLive.executables, consumed: deletedLive.consumed, drawings: deletedLive.drawings })).classes).toEqual(['money']);

    // Executable agent skill/prompt files keep PAID_MONEY_LINE and usdMoney active while suppressing review-process wording
    for (const [p, line] of [
      ['captain/SKILL.md.tmpl', '~/.claude/skills/gstack/bin/gstack-ship-queue train bisect --train "$NONCE" --spend-cap "$CAP"'],
      ['ship/sections/preflight.md.tmpl', 'bounded by cap_usd (25-100 USD/leg)'],
      ['ship/DRIVER.md.tmpl', 'review_model_id if review_cross_family, cap_usd/next_hops'],
      ['review/SKILL.md.tmpl', 'Call https://api.anthropic.com or new Anthropic() directly.'],
      ['captain/templates/merge-train-peer.md', 'train bisect --spend-cap <usd>'],
      ['captain/templates/spend-ceiling.md', 'spent_list_usd: Math.round(spent * 100) / 100,'],
      ['openclaw/templates/gstack-full-CLAUDE.md', '--spend-cap 25'],
      ['ship/sections/nested/budget.md.tmpl', 'spend_cap_usd = 50'],
    ] as const) {
      expect(AGENT_SKILL_PROMPT_PATH.test(p), `${p} skillPrompt`).toBe(true);
      expect(targetedClasses(targetedInput([p], { removed: { [p]: [line] } })).classes, `${p} must stay money`).toEqual(['money']);
    }

    const secretProse = targetedClasses(targetedInput(['capy/skill/gstack/SKILL.md'], {
      added: { 'capy/skill/gstack/SKILL.md': ['export key=$OPENAI_API_KEY'] },
    }));
    expect(secretProse.classes).toContain('secret');

    const securityProse = matchRisk({
      codePaths: ['docs/review-policy.md'],
      added: { 'docs/review-policy.md': ['const html = dangerouslySetInnerHTML({ __html: userInput });'] },
      scopeAuth: false,
    });
    expect(securityProse.has('security')).toBe(true);
  });

  // Value: protects=non-billing review-ledger paths and review-round cap+ledger lines do not trigger money while bare
  //   financial ledgers, ancestor-dir ledgers (eval/harness/ledger.ts), ledger-review.ts, and caller spend-ledger caps
  //   (src/runner.ts) stay strictly money; fails_when=review-ledger triggers money or runner ledger cap drops money;
  //   seam=lib/review-risk.ts & lib/review-targeted.ts
  test('non-billing review-ledger paths and review-round cap+ledger lines drop false money; real billing ledgers and caller ledger caps stay money', () => {
    for (const p of ['lib/review-ledger.ts', 'lib/review-ledger-id.ts', 'scripts/size-ledger.ts', 'lib/branch-ledger.ts', 'lib/branch-round-ledger.ts']) {
      expect(isMoneyPath(p), p).toBe(false);
      expect(matchRisk({ codePaths: [p], added: { [p]: ['export const count = 1;'] }, scopeAuth: false }).has('money'), p).toBe(false);
    }

    const pr5373Lines = [
      'const capRefusedHere = ledger.stops.some(s => s.source === "cap-refusal" && s.head === head);',
      'function appendCapRefusalStop(ledger: BranchRoundLedger, cap: number) { ledger.stops.push({ cap }); }',
      'const msg = "PR_REVIEW_HISTORY: rounds=" + p.rounds + " cap=" + p.cap + " source=branch-ledger";',
      'const note = "STOP_RECORD: pre-PR stop recorded in branch round ledger (crew/docs/troubleshooting.md#review-stopped)";',
    ];
    expect(targetedClasses(targetedInput(['lib/branch-review-rounds.ts'], {
      added: { 'lib/branch-review-rounds.ts': pr5373Lines },
    })).classes).toEqual([]);

    for (const p of ['eval/harness/ledger.ts', 'src/payments/ledger-review.ts', 'src/accounting/branch-ledger.ts', 'src/payments/review-ledger.ts', 'lib/spend-ledger.ts', 'lib/budget-ledger.ts', 'src/ledger.ts', 'src/accounting/ledger.ts', 'lib/review-spend-ledger.ts', 'src/billing/invoice.ts', 'lib/pricing.ts', 'lib/ship-budget.ts']) {
      expect(isMoneyPath(p), `${p} isMoneyPath`).toBe(true);
      expect(matchRisk({ codePaths: [p], added: {}, scopeAuth: false }).has('money'), `${p} must stay money`).toBe(true);
      expect(targetedClasses(targetedInput([p])).classes, `${p} targeted`).toEqual(['money']);
    }

    for (const [p, line] of [
      ['src/runner.ts', 'if (ledger.total > cap) throw 1;'],
      ['src/runner.ts', 'const state = readLedger(file, cap);'],
      ['src/runner.ts', 'ledger.cap = null;'],
      ['src/payments-review.ts', 'if (ledger.total > cap) throw 1;'],
      ['src/orders/receipt-review.ts', 'if (ledger.total > cap) throw 1;'],
      ['src/finance/plan-review.ts', 'if (ledger.total > cap) throw 1;'],
      ['lib/review-ledger.ts', 'export const spend_cap_usd = 25;'],
    ] as const) {
      expect(matchRisk({ codePaths: [p], removed: { [p]: [line] }, scopeAuth: false }).has('money'), `${p}: ${line}`).toBe(true);
      expect(targetedClasses(targetedInput([p], { removed: { [p]: [line] } })).classes, `${p}: ${line}`).toEqual(['money']);
    }

    const realMoneyLines = [
      'const spend_cap_usd = 25;',
      'if (total > capUsd) throw new Error("over cap");',
      'const budgetCap = 50;',
      'const costCap = 10;',
      'const client = new Anthropic();',
      'bindCheck(ledger, m, configs);',
      'reserveSession(ledger, item);',
      'await charge(customer, amount);',
      'const billed = compatMayHaveBilled(err);',
      'const usageTokens = usage.input_tokens;',
    ];
    for (const line of realMoneyLines) {
      expect(matchRisk({ codePaths: ['src/run.ts'], added: { 'src/run.ts': [line] }, scopeAuth: false }).has('money'), line).toBe(true);
      expect(depthOfCommitInput({ paths: ['src/run.ts'], gateTagged: 0, added: { 'src/run.ts': [line] }, perPath: [{ path: 'src/run.ts', lines: 1, binary: false }] }).depth, line).toBe('full');
    }

    expect(targetedClasses(targetedInput(['src/auth/session.ts'], { scope: { SCOPE_AUTH: 'true' } })).classes).toEqual(['auth']);
    expect(targetedClasses(targetedInput(['src/client.ts'], { added: { 'src/client.ts': ['const k = process.env.OPENAI_API_KEY;'] } })).classes).toEqual(['secret']);
    expect(targetedClasses(targetedInput(['src/app.ts'], { gateTagged: 1 })).classes).toEqual(['gate']);
    expect(matchRisk({ codePaths: ['src/db/users.ts'], added: { 'src/db/users.ts': ['db.exec("DELETE FROM users WHERE id = 1");'] }, scopeAuth: false }).has('data')).toBe(true);
    expect(NON_MONEY_LEDGER_QUALIFIERS.length).toBeGreaterThan(0);
    expect(FINANCIAL_WORDS.length).toBeGreaterThan(0);
    expect(NON_BILLING_REVIEW_FILES.length).toBeGreaterThan(0);
    expect(RISK_RULES).toMatch(/^[0-9a-f]{16}$/);
    expect(TARGETED_RULES).toMatch(/^[0-9a-f]{16}$/);
  });

  // Value: protects=after a clean targeted (money) read an older review left on real billing code, ruled review-policy/SKILL prose follow-ups and
  //   plain docs mentioning a review ledger carry the clean targeted record without false invalidation, while docs/billing.md,
  //   camelCase spendCapUsd, new Anthropic(), non-adjacent ledger claims, and runtime billing edits still refuse carry;
  //   seam=targetedClassesSince, docsChangeSince, ruledCarries, parseReviewTargeted
  test('clean runtime targeted (money) carry survives review-prose/review-ledger follow-ups and refuses financial/billing doc or code edits', () => {
    const repo = makeFixtureRepo({ prefix: 'gst6852-carry-', policy: BASE_POLICY });
    repos.push(repo);
    const env = { GSTACK_APPROVALS_MIRROR: '0' };
    useRepoEnv(repo, env);
    repo.git('checkout', '-q', '-b', 'feat');
    const readHead = commit(repo, {
      'src/billing.ts': 'export const spend_cap_usd = 25;\nexport function charge(n: number) { if (n > spend_cap_usd) throw new Error("cap"); return n; }\n',
    }, 'real billing change');

    const targetedJson = path.join(repo.root, 'targeted.json');
    fs.writeFileSync(targetedJson, JSON.stringify({ classes: ['money'], rules: TARGETED_RULES, brief_sha: 'a'.repeat(64), status: 'done', findings: 0, raised_by: 'targeted', head: readHead }) + '\n');
    const ran = JSON.parse(runBin(repo, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).out).targeted.targeted_patch_id as string;

    const plainDocHead = commit(repo, { 'docs/notes.md': '# Notes\n\nRecorded in the review ledger and branch round ledger.\n' }, 'plain review-ledger doc');
    expect(docsChangeSince(repo.work, readHead, plainDocHead, 'main')?.verdict).toBe('plain');
    expect(plainDocsSince(repo.work, readHead, plainDocHead, 'main')).toBe(true);
    expect(targetedDelta(repo.work, 'main', readHead, ran)).toMatchObject({ state: 'skip', carried: true });
    const writePlain = runBin(repo, 'gstack-ship-receipt', ['write', '--base', 'main', '--session-kind', 'unattended', '--review-targeted', `@${targetedJson}`, '--json'], env);
    expect(writePlain.status, writePlain.err).toBe(EXIT.ok);

    repo.git('reset', '-q', '--hard', readHead);
    const proseHead = commit(repo, {
      'docs/review-policy.md': '# Review Policy\n\nDocuments --credits and spend_cap handling.\n',
      'capy/skill/gstack/SKILL.md': '# gstack\n\nUses --credits "$GSTACK_SHIP_CREDITS".\n',
    }, 'review prose followup');
    expect(targetedClassesSince(repo.work, readHead, proseHead, 'main')).toEqual([]);
    expect(runBin(repo, 'gstack-approvals', ['rule', '--finding', 'edit:docs/review-policy.md', '--head', proseHead, '--reason', 'prose clarification after clean targeted read', '--by', 'GStack Minder (GSTA-36)', '--words', 'ship it with the wording fix'], env).status).toBe(0);
    expect(runBin(repo, 'gstack-approvals', ['rule', '--finding', 'edit:capy/skill/gstack/SKILL.md', '--head', proseHead, '--reason', 'prose clarification after clean targeted read', '--by', 'GStack Minder (GSTA-36)', '--words', 'ship it with the wording fix'], env).status).toBe(0);
    expect(ruledCarries(repo.work, 'main', readHead, ran)).toBe(true);
    expect(ruledEditsSince(repo.work, readHead, proseHead, 'main')?.unruled).toEqual([]);
    const writeRuled = runBin(repo, 'gstack-ship-receipt', ['write', '--base', 'main', '--session-kind', 'unattended', '--review-targeted', `@${targetedJson}`, '--json'], env);
    expect(writeRuled.status, writeRuled.err).toBe(EXIT.ok);

    const claimDocs: Array<[string, string]> = [
      ['docs/notes.md', '# Notes\n\nRecorded in the ledger.\n'],
      ['docs/notes.md', '# Notes\n\nReview the ledger balance before settling.\n'],
      ['docs/guide.md', '# Guide\n\nSet spendCapUsd to null.\n'],
      ['docs/guide.md', '# Guide\n\nCalls new Anthropic() directly.\n'],
      ['docs/billing.md', '# Billing\n\nUpdated wording.\n'],
    ];
    for (const [docPath, text] of claimDocs) {
      repo.git('reset', '-q', '--hard', readHead);
      const claimHead = commit(repo, { [docPath]: text }, `claim ${docPath}`);
      expect(docsChangeSince(repo.work, readHead, claimHead, 'main')?.verdict, `${docPath}: ${text}`).toBe('claim');
      expect(runBin(repo, 'gstack-ship-receipt', ['write', '--base', 'main', '--session-kind', 'unattended', '--review-targeted', `@${targetedJson}`, '--json'], env).status, `${docPath}: ${text}`).toBe(EXIT.fail);
    }

    repo.git('reset', '-q', '--hard', readHead);
    const billEditHead = commit(repo, {
      'src/billing.ts': 'export const spend_cap_usd = 500;\nexport function charge(n: number) { if (n > spend_cap_usd) throw new Error("cap"); return n; }\n',
    }, 'raise spend cap');
    expect(targetedClassesSince(repo.work, readHead, billEditHead, 'main')).toEqual(['money']);
    expect(runBin(repo, 'gstack-ship-receipt', ['write', '--base', 'main', '--session-kind', 'unattended', '--review-targeted', `@${targetedJson}`, '--json'], env).status).toBe(EXIT.fail);

    const direct = parseReviewTargeted(JSON.parse(fs.readFileSync(targetedJson, 'utf8')), 'same', () => 'same', () => []);
    expect(direct.ok).toBe(true);
  });
});
