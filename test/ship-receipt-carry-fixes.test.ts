/**
 * Tests for gstack-ship-receipt carry fixes:
 * - REST gh api repos/<owner>/<repo>/pulls/<n> -X PATCH fallback when gh pr edit fails on missing read:org / GraphQL scope
 * - Keeping plain-text SHIP_RECEIPT: lines in sync with the carried head while preserving other fields and code fences
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT, type ShipReceipt } from '../lib/headless-artifacts';
import { extractReceipt, placeReceipt, receiptSummaryLine, syncPlainShipReceiptLine } from '../lib/ship-receipt';
import { cleanup, commit, makeFixtureRepo, runBin, write, type FixtureRepo } from './helpers/pregate-fixture';
import { LISTED_REVIEW } from './helpers/recorded-review-fixture';

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

const OLD_HEAD = 'a'.repeat(40);
const NEW_HEAD = 'b'.repeat(40);
const makeReceipt = (overrides: Partial<ShipReceipt> = {}): ShipReceipt => ({
  schema_version: 1,
  pr: 7,
  head: NEW_HEAD,
  base: 'main',
  version: '1.2.4.0',
  review_loop: { passes: 2, blocking_found: 1, deferred: 0, scope: 'frozen' },
  carry: {
    from: OLD_HEAD,
    reason: 'clean base merge',
    product_patch_id: 'p1',
    changed_paths: [],
    merge_commits: 1,
    range_diff: '(empty)',
    covers: [],
    reruns: [],
  },
  ...overrides,
});

describe('syncPlainShipReceiptLine', () => {
  test('rewrites matched plain SHIP_RECEIPT lines via canonical receiptSummaryLine including tree= and first-carry carried_from=', () => {
    const oldTree = '1'.repeat(40);
    const newTree = '2'.repeat(40);
    const body = [
      '## Summary',
      '',
      `SHIP_RECEIPT: pr=7 head=${OLD_HEAD.slice(0, 12)} version=1.2.3.0 base=parent tree=${oldTree} depth=light passes=2 blocking_found=1 deferred=0`,
      `- SHIP_RECEIPT: pr=7 head=${OLD_HEAD} version=1.2.3.0 base=parent`,
      `\`SHIP_RECEIPT: pr=7 head=${OLD_HEAD.slice(0, 12)} version=1.2.3.0\``,
    ].join('\n') + '\n';

    const receipt = makeReceipt({
      tree: newTree,
      review_depth: {
        depth: 'standard',
        class: 'code',
        runtime_lines: 60,
        rules: 'r',
        base: '0'.repeat(40),
        registry: null,
        gate_scan: { tagged: 0, head: NEW_HEAD },
        reasons: [],
      },
    });
    const canonical = receiptSummaryLine(receipt);
    expect(canonical).toContain(`head=${NEW_HEAD.slice(0, 12)}`);
    expect(canonical).toContain(`tree=${newTree}`);
    expect(canonical).toContain(`carried_from=${OLD_HEAD.slice(0, 12)}`);
    expect(canonical).not.toContain(oldTree);

    const out = syncPlainShipReceiptLine(body, receipt, [OLD_HEAD]);
    expect(out).toContain(`\n${canonical}\n`);
    expect(out).toContain(`- ${canonical}\n`);
    expect(out).toContain(`\`${canonical}\`\n`);
    expect(out).not.toContain(oldTree);
  });

  test('does not touch SHIP_RECEIPT lines inside fenced code blocks or naming another PR or unrelated head', () => {
    const body = [
      '```text',
      `SHIP_RECEIPT: pr=7 head=${OLD_HEAD.slice(0, 12)} version=1.0.0 base=main`,
      '```',
      '~~~',
      `SHIP_RECEIPT: pr=7 head=${OLD_HEAD.slice(0, 12)} version=1.0.0 base=main`,
      '~~~',
      `SHIP_RECEIPT: pr=99 head=${OLD_HEAD.slice(0, 12)} version=1.0.0 base=main`,
      'SHIP_RECEIPT: pr=7 head=deadbeef1234 version=1.0.0 base=main',
      `SHIP_RECEIPT: pr=7 head=${OLD_HEAD.slice(0, 12)} version=1.0.0 base=main`,
    ].join('\n') + '\n';

    const receipt = makeReceipt();
    const out = syncPlainShipReceiptLine(body, receipt, [OLD_HEAD]);
    const lines = out.trim().split('\n');
    expect(lines[1]).toBe(`SHIP_RECEIPT: pr=7 head=${OLD_HEAD.slice(0, 12)} version=1.0.0 base=main`);
    expect(lines[4]).toBe(`SHIP_RECEIPT: pr=7 head=${OLD_HEAD.slice(0, 12)} version=1.0.0 base=main`);
    expect(lines[6]).toBe(`SHIP_RECEIPT: pr=99 head=${OLD_HEAD.slice(0, 12)} version=1.0.0 base=main`);
    expect(lines[7]).toBe('SHIP_RECEIPT: pr=7 head=deadbeef1234 version=1.0.0 base=main');
    expect(lines[8]).toBe(receiptSummaryLine(receipt));
  });

  test('handles lone carriage returns and skips 4-space indented code blocks and list-nested fences', () => {
    const body = [
      'job 1\rjob 2',
      `    SHIP_RECEIPT: pr=7 head=${OLD_HEAD.slice(0, 12)} version=1.0.0 base=main`,
      '- example:',
      '  ```text',
      `  SHIP_RECEIPT: pr=7 head=${OLD_HEAD.slice(0, 12)} version=1.0.0 base=main`,
      '  ```',
      `SHIP_RECEIPT: pr=7 head=${OLD_HEAD.slice(0, 12)} version=1.0.0 base=main`,
    ].join('\n') + '\n';
    const out = syncPlainShipReceiptLine(body, makeReceipt(), [OLD_HEAD]);
    const lines = out.trim().split('\n');
    expect(lines[0]).toBe('job 1\rjob 2');
    expect(lines[1]).toBe(`    SHIP_RECEIPT: pr=7 head=${OLD_HEAD.slice(0, 12)} version=1.0.0 base=main`);
    expect(lines[4]).toBe(`  SHIP_RECEIPT: pr=7 head=${OLD_HEAD.slice(0, 12)} version=1.0.0 base=main`);
    expect(lines[6]).toBe(receiptSummaryLine(makeReceipt()));
  });

  test('skips fenced examples opened on ordered-list (1., 2)) and + list markers without inverting later fences', () => {
    const body = [
      '1. ```text',
      `SHIP_RECEIPT: pr=7 head=${OLD_HEAD.slice(0, 12)} version=1.0.0 base=main`,
      '```',
      '+ ~~~',
      `SHIP_RECEIPT: pr=7 head=${OLD_HEAD.slice(0, 12)} version=1.0.0 base=main`,
      '~~~',
      `SHIP_RECEIPT: pr=7 head=${OLD_HEAD.slice(0, 12)} version=1.0.0 base=main`,
    ].join('\n') + '\n';
    const out = syncPlainShipReceiptLine(body, makeReceipt(), [OLD_HEAD]);
    const lines = out.trim().split('\n');
    expect(lines[1]).toBe(`SHIP_RECEIPT: pr=7 head=${OLD_HEAD.slice(0, 12)} version=1.0.0 base=main`);
    expect(lines[4]).toBe(`SHIP_RECEIPT: pr=7 head=${OLD_HEAD.slice(0, 12)} version=1.0.0 base=main`);
    expect(lines[6]).toBe(receiptSummaryLine(makeReceipt()));
  });
});

describe('carry end-to-end: plain-text SHIP_RECEIPT sync and gh api REST PATCH fallback', () => {
  test('carry --body updates both the fenced receipt block and the plain-text SHIP_RECEIPT line', () => {
    const repo = makeFixtureRepo({ prefix: 'gstack-carry-plain-line-' });
    repos.push(repo);
    const reviewed = commit(repo, { 'lib/util.js': 'exports.v = 1;\n' }, 'feature');
    const body = path.join(repo.root, 'body.md');
    const initialBody = [
      '## Summary',
      '',
      `SHIP_RECEIPT: pr=7 head=${reviewed.slice(0, 12)} version=1.0.0 base=main passes=1 blocking_found=0 deferred=0`,
      '',
      '```text',
      `SHIP_RECEIPT: pr=7 head=${reviewed.slice(0, 12)} version=1.0.0 base=main`,
      '```',
      '',
    ].join('\n');
    fs.writeFileSync(body, initialBody);
    const w = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '7', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, scope: 'frozen' }),
      '--body', body,
    ]);
    expect(w.status, w.err).toBe(EXIT.ok);

    repo.git('checkout', '-q', 'main');
    write(repo.work, 'docs/README.md', '# updated on main\n');
    repo.git('commit', '-qam', 'main: docs');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', 'feature');
    repo.git('merge', '-q', '--no-edit', 'origin/main');
    const head = repo.git('rev-parse', 'HEAD');

    const carried = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', body, '--base', 'main']);
    expect(carried.status, carried.err).toBe(EXIT.ok);
    const finalBody = fs.readFileSync(body, 'utf8');
    const carriedReceipt = extractReceipt(finalBody).receipt!;
    expect(carriedReceipt.head).toBe(head);
    expect(finalBody).toContain(receiptSummaryLine(carriedReceipt));
    expect(finalBody).toContain(`carried_from=${reviewed.slice(0, 12)}`);
    // Code fence example stays unchanged
    expect(finalBody).toContain(`\`\`\`text\nSHIP_RECEIPT: pr=7 head=${reviewed.slice(0, 12)} version=1.0.0 base=main\n\`\`\``);

    // Prose check agrees after carry
    const prose = runBin(repo, 'gstack-ship-receipt', ['read', '--body', body, '--check-prose']);
    expect(prose.status, prose.err).toBe(EXIT.ok);
  }, 60_000);

  test.skipIf(process.platform === 'win32')(
    'carry --pr falls back to REST gh api PATCH when gh pr edit fails with missing read:org scope, and reports errors cleanly if PATCH fails',
    () => {
      const repo = makeFixtureRepo({ prefix: 'gstack-carry-rest-patch-' });
      repos.push(repo);
      const reviewed = commit(repo, { 'lib/util.js': 'exports.v = 1;\n' }, 'feature');
      repo.git('commit', '-q', '--allow-empty', '-m', 'empty follow-up');
      const head = repo.git('rev-parse', 'HEAD');

      const shimDir = path.join(repo.root, 'gh-shim');
      fs.mkdirSync(shimDir);
      const prJson = path.join(shimDir, 'pr.json');
      const apiArgsLog = path.join(shimDir, 'api-args.txt');
      const apiBodyLog = path.join(shimDir, 'api-body.json');
      const apiRcFile = path.join(shimDir, 'api-rc');
      const editErrFile = path.join(shimDir, 'edit-err');

      const prBody = placeReceipt(
        `## Summary\n\nSHIP_RECEIPT: pr=8 head=${reviewed.slice(0, 12)} version=1.0.0 base=main\n`,
        { schema_version: 1, pr: 8, head: reviewed, base: 'main', reviews: [LISTED_REVIEW], version: '1.0.0' } as ShipReceipt,
      );
      fs.writeFileSync(prJson, JSON.stringify({ body: prBody, headRefOid: head, url: 'https://github.com/upstream-org/widgets/pull/8' }));
      fs.writeFileSync(
        editErrFile,
        "GraphQL: Your token has not been granted the required scopes to execute this query. The 'id' field requires one of the following scopes: ['read:org']\n",
      );
      fs.writeFileSync(apiRcFile, '0\n');

      fs.writeFileSync(
        path.join(shimDir, 'gh'),
        [
          '#!/bin/sh',
          `if [ "$1" = pr ] && [ "$2" = view ]; then cat "${prJson}"; exit 0; fi`,
          `if [ "$1" = pr ] && [ "$2" = edit ]; then cat "${editErrFile}" >&2; exit 1; fi`,
          'if [ "$1" = api ]; then',
          `  printf '%s\n' "$@" > "${apiArgsLog}"`,
          '  shift',
          '  while [ "$#" -gt 0 ]; do',
          `    if [ "$1" = --input ]; then cp "$2" "${apiBodyLog}"; shift 2; continue; fi`,
          '    shift',
          '  done',
          `  rc=$(cat "${apiRcFile}")`,
          '  [ "$rc" = 0 ] || echo "gh: HTTP 403 Forbidden" >&2',
          '  exit "$rc"',
          'fi',
          'echo "unsupported $*" >&2; exit 1',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );

      const env = {
        GSTACK_CAPY: '0',
        GSTACK_STATE_ROOT: path.join(repo.root, 'state'),
        PATH: `${shimDir}:${process.env.PATH}`,
      };
      const runDir = path.join(repo.root, 'run-ok');
      const ok = runBin(repo, 'gstack-ship-receipt', ['carry', '--pr', '8', '--repo', 'acme/widgets', '--out', runDir], env);
      expect(ok.status, ok.err).toBe(EXIT.ok);
      expect(ok.out).toContain(`CARRY: carried from ${reviewed.slice(0, 12)} to ${head.slice(0, 12)}`);
      expect(fs.readFileSync(apiArgsLog, 'utf8').split('\n')).toContain('repos/acme/widgets/pulls/8');
      expect(fs.readFileSync(apiArgsLog, 'utf8').split('\n')).toContain('-X');
      expect(fs.readFileSync(apiArgsLog, 'utf8').split('\n')).toContain('PATCH');
      const patched = JSON.parse(fs.readFileSync(apiBodyLog, 'utf8'));
      expect(extractReceipt(patched.body).receipt!.head).toBe(head);
      expect(patched.body).toContain(receiptSummaryLine(extractReceipt(patched.body).receipt!));
      expect(fs.existsSync(path.join(runDir, 'ship-run.json'))).toBe(true);

      // When REST PATCH fallback also fails, carry reports status=incomplete with both errors and writes no run record
      fs.writeFileSync(apiRcFile, '1\n');
      const runFail = path.join(repo.root, 'run-fail');
      const fail = runBin(repo, 'gstack-ship-receipt', ['carry', '--pr', '8', '--repo', 'acme/widgets', '--out', runFail], env);
      expect(fail.status).toBe(EXIT.fail);
      expect(fail.out.trim()).toBe('GSTACK_RESULT: skill=ship status=incomplete run=-');
      expect(fail.err).toContain('read:org');
      expect(fail.err).toContain('REST PATCH fallback failed: gh: HTTP 403 Forbidden');
      expect(fs.existsSync(runFail)).toBe(false);

      // Without --repo, REST PATCH targets the PR url returned by gh pr view and preserves explicit github.com hostname even under enterprise GH_HOST
      fs.writeFileSync(apiRcFile, '0\n');
      fs.rmSync(apiArgsLog, { force: true });
      const runFromUrl = path.join(repo.root, 'run-url');
      const okUrl = runBin(repo, 'gstack-ship-receipt', ['carry', '--pr', '8', '--out', runFromUrl], { ...env, GH_HOST: 'ghe.corp.example' });
      expect(okUrl.status, okUrl.err).toBe(EXIT.ok);
      const urlArgs = fs.readFileSync(apiArgsLog, 'utf8').split('\n');
      expect(urlArgs).toContain('repos/upstream-org/widgets/pulls/8');
      expect(urlArgs).toContain('--hostname');
      expect(urlArgs).toContain('github.com');

      // Explicit --repo github.com/acme/widgets under enterprise GH_HOST also passes --hostname github.com
      fs.rmSync(apiArgsLog, { force: true });
      const runExplicitHost = path.join(repo.root, 'run-explicit-host');
      const okHost = runBin(repo, 'gstack-ship-receipt', ['carry', '--pr', '8', '--repo', 'github.com/acme/widgets', '--out', runExplicitHost], { ...env, GH_HOST: 'ghe.corp.example' });
      expect(okHost.status, okHost.err).toBe(EXIT.ok);
      const hostArgs = fs.readFileSync(apiArgsLog, 'utf8').split('\n');
      expect(hostArgs).toContain('repos/acme/widgets/pulls/8');
      expect(hostArgs).toContain('--hostname');
      expect(hostArgs).toContain('github.com');

      // Non-scope errors do NOT invoke REST PATCH fallback
      fs.rmSync(apiArgsLog, { force: true });
      fs.writeFileSync(editErrFile, 'gh: validation failed\n');
      const nonScope = runBin(repo, 'gstack-ship-receipt', ['carry', '--pr', '8', '--repo', 'acme/widgets', '--out', runFail], env);
      expect(nonScope.status).toBe(EXIT.fail);
      expect(nonScope.err).toContain('gh pr edit failed: gh: validation failed; the receipt was not carried');
      expect(fs.existsSync(apiArgsLog)).toBe(false);
    },
    60_000,
  );
});
