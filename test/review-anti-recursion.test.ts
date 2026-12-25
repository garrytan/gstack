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
import { broadCompletionBlockReason, docsVerifyPrompt, parseDocsResultFile, protectedDocsEdits, type DocsResult } from '../lib/ship-docs-result';
import { cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

setDefaultTimeout(120_000);
const repos: FixtureRepo[] = [];
const savedEnv = { ...process.env };
function restoreEnv() {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  for (const [k, v] of Object.entries(savedEnv)) if (v !== undefined) process.env[k] = v;
}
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
