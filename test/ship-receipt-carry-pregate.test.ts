/**
 * gstack-ship-receipt carry with a pregate: eligibility is not publication. A receipt that recorded a
 * pregate rebinds to a new head only with a pregate current for that head (docs/ship-policy.md#receipt-carry).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { pregateMirrorPath, readPregateFile, verifyPregate } from '../lib/pregate/index';
import { RELEASE_RESULT_CODES } from '../lib/result-codes-release';
import { extractReceipt } from '../lib/ship-receipt';
import { cleanup, commit, makeFixtureRepo, runBin, write, type FixtureRepo } from './helpers/pregate-fixture';
import { seedRepoReviewLoop } from './helpers/review-loop-fixture';

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });
const pregate = (repo: FixtureRepo) => runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands']);
const outFile = (repo: FixtureRepo) => path.join(repo.work, '.gstack/tmp/pregate.json');

describe('carry with a recorded pregate', () => {
  // Value: protects=a carried receipt never claims the old tree's pregate; fails_when=carry rebinds without a current pregate
  // or accepts a stale one; seam=none; no_claim=gh pr edit (--body stands in)
  test('refuses without a current --pregate, dry-run still reports eligibility, and a current pregate rebinds', () => {
    const repo = makeFixtureRepo(); repos.push(repo);
    const reviewed = commit(repo, { 'lib/util.js': "exports.add = (a, b) => a + b + 0;\n" });
    expect(pregate(repo).status).toBe(EXIT.ok);
    const body = path.join(repo.root, 'body.md');
    const w = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '7', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', ...seedRepoReviewLoop(repo), '--pregate', outFile(repo), '--body', body]);
    expect(w.status).toBe(EXIT.ok);
    const oldPregate = fs.readFileSync(outFile(repo), 'utf8');
    repo.git('checkout', '-q', 'main');
    write(repo.work, 'docs/README.md', '# docs moved on main\n');
    repo.git('commit', '-qam', 'main: docs'); repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', 'feature');
    repo.git('merge', '-q', '--no-edit', 'origin/main');
    const head = repo.git('rev-parse', 'HEAD');

    const bare = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', body, '--base', 'main']);
    expect(bare.status).toBe(EXIT.refused);
    expect(bare.out).toContain('CARRY: refused (RECEIPT_CARRY_PREGATE_STALE)');
    expect(RELEASE_RESULT_CODES.RECEIPT_CARRY_PREGATE_STALE.fix).toContain('gstack-pregate run --allow-repo-commands');
    expect(bare.err).toContain(`run gstack-pregate at HEAD ${head.slice(0, 12)}`);
    expect(bare.err).toContain('gstack-pregate run --allow-repo-commands');
    expect(fs.readFileSync(outFile(repo), 'utf8')).toBe(oldPregate);
    expect(extractReceipt(fs.readFileSync(body, 'utf8')).receipt!.head).toBe(reviewed);

    const dry = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', body, '--base', 'main', '--dry-run']);
    expect([dry.status, dry.out]).toEqual([EXIT.ok, expect.stringContaining('CARRY: would carry')]);

    const stalePath = path.join(repo.root, 'old-pregate.json');
    fs.writeFileSync(stalePath, oldPregate);
    const stale = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', body, '--base', 'main', '--pregate', stalePath]);
    expect(stale.status).toBe(EXIT.refused);
    expect(stale.err).toContain('PREGATE_STALE');
    expect(extractReceipt(fs.readFileSync(body, 'utf8')).receipt!.head).toBe(reviewed);

    expect(pregate(repo).status).toBe(EXIT.ok);
    const carried = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', body, '--base', 'main', '--pregate', outFile(repo)]);
    expect(carried.status).toBe(EXIT.ok);
    expect(carried.out).toContain(`CARRY: carried from ${reviewed.slice(0, 12)} to ${head.slice(0, 12)}`);
    const after = extractReceipt(fs.readFileSync(body, 'utf8')).receipt!;
    expect(after.head).toBe(head);
    expect(after.pregate).toContain(`current for ${head.slice(0, 12)}`);
  }, 60_000);

  // Value: protects=--head cannot borrow another tree's pregate; fails_when=carry verifies the checkout's tree but stamps the
  // pregate current for a different --head; seam=none; no_claim=gh pr edit (--body stands in)
  test('a --pregate from a checkout at another commit never rebinds the receipt to --head', () => {
    const repo = makeFixtureRepo(); repos.push(repo);
    const reviewed = commit(repo, { 'lib/util.js': "exports.add = (a, b) => a + b + 0;\n" });
    expect(pregate(repo).status).toBe(EXIT.ok);
    const body = path.join(repo.root, 'body.md');
    expect(runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '7', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', ...seedRepoReviewLoop(repo), '--pregate', outFile(repo), '--body', body]).status).toBe(EXIT.ok);
    const target = commit(repo, { 'test/util.test.js': "require('node:assert').strictEqual(1, 2);\n" });
    repo.git('checkout', '-q', reviewed);
    expect(pregate(repo).status).toBe(EXIT.ok);
    const borrowed = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', body, '--base', 'main', '--head', target, '--pregate', outFile(repo)]);
    expect(borrowed.status).toBe(EXIT.refused);
    expect(borrowed.out).toContain('CARRY: refused (RECEIPT_CARRY_PREGATE_STALE)');
    expect(borrowed.err).toContain(`not the carried head ${target.slice(0, 12)}`);
    expect(borrowed.err).toContain('gstack-pregate run --allow-repo-commands');
    expect(extractReceipt(fs.readFileSync(body, 'utf8')).receipt!.head).toBe(reviewed);
  }, 60_000);

  test('passing --allow-repo-commands to carry refreshes pregate at HEAD and carries in one step', () => {
    const repo = makeFixtureRepo(); repos.push(repo);
    const reviewed = commit(repo, { 'lib/util.js': "exports.add = (a, b) => a + b + 0;\n" });
    expect(pregate(repo).status).toBe(EXIT.ok);
    const body = path.join(repo.root, 'body.md');
    expect(runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '7', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', ...seedRepoReviewLoop(repo), '--pregate', outFile(repo), '--body', body]).status).toBe(EXIT.ok);
    repo.git('checkout', '-q', 'main');
    write(repo.work, 'docs/README.md', '# docs moved on main\n');
    repo.git('commit', '-qam', 'main: docs'); repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', 'feature');
    repo.git('merge', '-q', '--no-edit', 'origin/main');
    const head = repo.git('rev-parse', 'HEAD');

    const carried = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', body, '--base', 'main', '--allow-repo-commands']);
    expect(carried.status, carried.err).toBe(EXIT.ok);
    expect(carried.out).toContain(`CARRY: carried from ${reviewed.slice(0, 12)} to ${head.slice(0, 12)}`);
    const after = extractReceipt(fs.readFileSync(body, 'utf8')).receipt!;
    expect(after.head).toBe(head);
    expect(after.pregate).toContain(`current for ${head.slice(0, 12)}`);
  }, 60_000);

  test('carry --allow-repo-commands reuses a verified by-tree mirror with remote clearances and restores pre-existing mirror on failure', () => {
    const repo = makeFixtureRepo(); repos.push(repo);
    const reviewed = commit(repo, { 'lib/util.js': "exports.add = (a, b) => a + b + 0;\n" });
    expect(pregate(repo).status).toBe(EXIT.ok);
    const body = path.join(repo.root, 'body.md');
    expect(runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '7', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', ...seedRepoReviewLoop(repo), '--pregate', outFile(repo), '--body', body]).status).toBe(EXIT.ok);
    repo.git('checkout', '-q', 'main');
    write(repo.work, 'docs/README.md', '# docs moved on main\n');
    repo.git('commit', '-qam', 'main: docs'); repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', 'feature');
    repo.git('merge', '-q', '--no-edit', 'origin/main');
    const head = repo.git('rev-parse', 'HEAD');
    const headTree = repo.git('rev-parse', 'HEAD^{tree}');

    // Run pregate once at HEAD so the shared by-tree mirror holds a verified record, then remove checkout's .gstack/tmp/pregate.json
    expect(pregate(repo).status).toBe(EXIT.ok);
    const mirror = pregateMirrorPath(headTree, repo.env);
    expect(fs.existsSync(mirror)).toBe(true);
    const mirrorBefore = fs.readFileSync(mirror, 'utf8');
    fs.rmSync(outFile(repo), { force: true });

    // Carry reuses the verified mirror directly without overwriting it
    const carried = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', body, '--base', 'main', '--allow-repo-commands']);
    expect(carried.status, carried.err).toBe(EXIT.ok);
    expect(carried.out).toContain(`CARRY: carried from ${reviewed.slice(0, 12)} to ${head.slice(0, 12)}`);
    expect(fs.readFileSync(mirror, 'utf8')).toBe(mirrorBefore);

    // If a pre-existing by-tree mirror is not reusable for this head/base and auto-refresh fails, the mirror bytes are restored untouched
    const brokenHead = commit(repo, { 'test/util.test.js': "require('node:assert').strictEqual(1, 2);\n" });
    const brokenTree = repo.git('rev-parse', 'HEAD^{tree}');
    const sentinelMirror = pregateMirrorPath(brokenTree, repo.env);
    fs.mkdirSync(path.dirname(sentinelMirror), { recursive: true });
    const sentinelBytes = JSON.stringify({ sentinel: 'preserve-me', tree: brokenTree }) + '\n';
    fs.writeFileSync(sentinelMirror, sentinelBytes);
    const failed = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', body, '--base', 'main', '--allow-repo-commands']);
    expect(failed.status).toBe(EXIT.refused);
    expect(failed.out).toContain('CARRY: refused (RECEIPT_CARRY_PREGATE_STALE)');
    expect(fs.readFileSync(sentinelMirror, 'utf8')).toBe(sentinelBytes);
    expect(brokenHead).not.toBe(head);
  }, 60_000);

  test.skipIf(process.platform === 'win32')(
    'post-pregate PR re-read accepts an unchanged run-less receipt and refuses if a concurrent base_red pause mutated the receipt',
    () => {
      const repo = makeFixtureRepo(); repos.push(repo);
      const reviewed = commit(repo, { 'lib/util.js': "exports.add = (a, b) => a + b + 0;\n" });
      expect(pregate(repo).status).toBe(EXIT.ok);
      const bodyFile = path.join(repo.root, 'body.md');
      // Write a receipt WITHOUT --run
      expect(runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '7', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', ...seedRepoReviewLoop(repo), '--pregate', outFile(repo), '--body', bodyFile]).status).toBe(EXIT.ok);
      const initialBody = fs.readFileSync(bodyFile, 'utf8');
      expect(extractReceipt(initialBody).receipt!.run).toBeUndefined();

      repo.git('checkout', '-q', 'main');
      write(repo.work, 'docs/README.md', '# docs moved on main\n');
      repo.git('commit', '-qam', 'main: docs'); repo.git('push', '-q', 'origin', 'main');
      repo.git('checkout', '-q', 'feature');
      repo.git('merge', '-q', '--no-edit', 'origin/main');
      const head = repo.git('rev-parse', 'HEAD');

      const shimDir = path.join(repo.root, 'gh-shim');
      fs.mkdirSync(shimDir, { recursive: true });
      const view1 = path.join(shimDir, 'view1.json');
      const view2 = path.join(shimDir, 'view2.json');
      const countFile = path.join(shimDir, 'count');
      const editedBody = path.join(shimDir, 'edited.md');
      fs.writeFileSync(view1, JSON.stringify({ body: initialBody, headRefOid: head, url: 'https://github.com/acme/widgets/pull/7' }));
      // Second view has concurrent non-receipt prose update only (receipt unchanged, still run-less)
      fs.writeFileSync(view2, JSON.stringify({ body: 'Extra note\n\n' + initialBody, headRefOid: head, url: 'https://github.com/acme/widgets/pull/7' }));
      fs.writeFileSync(countFile, '0');
      fs.writeFileSync(
        path.join(shimDir, 'gh'),
        [
          '#!/usr/bin/env bash',
          'if [ "$1" = pr ] && [ "$2" = view ]; then',
          `  n=$(cat "${countFile}"); n=$((n + 1)); echo "$n" > "${countFile}"`,
          `  if [ "$n" -eq 1 ]; then cat "${view1}"; else cat "${view2}"; fi; exit 0`,
          'fi',
          'if [ "$1" = pr ] && [ "$2" = edit ]; then',
          '  while [ "$#" -gt 0 ]; do',
          `    if [ "$1" = --body-file ]; then cp "$2" "${editedBody}"; exit 0; fi`,
          '    shift',
          '  done; exit 0',
          'fi',
          'echo "unsupported $*" >&2; exit 1',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );

      const env = { GSTACK_CAPY: '0', PATH: `${shimDir}:${process.env.PATH}` };
      const ok = runBin(repo, 'gstack-ship-receipt', ['carry', '--pr', '7', '--base', 'main', '--allow-repo-commands'], env);
      expect(ok.status, ok.err).toBe(EXIT.ok);
      expect(fs.readFileSync(editedBody, 'utf8')).toContain('Extra note');
      expect(extractReceipt(fs.readFileSync(editedBody, 'utf8')).receipt!.head).toBe(head);

      // Now simulate a concurrent base_red pause mutating the receipt while pregate runs -> refused!
      const pausedBody = initialBody.replace('"session_kind": "unattended"', '"session_kind": "unattended",\n  "base_red": { "base": "111111111111", "run": "99", "reason": "main red" }');
      fs.writeFileSync(view2, JSON.stringify({ body: pausedBody, headRefOid: head, url: 'https://github.com/acme/widgets/pull/7' }));
      fs.writeFileSync(countFile, '0');
      fs.rmSync(editedBody, { force: true });
      const refused = runBin(repo, 'gstack-ship-receipt', ['carry', '--pr', '7', '--base', 'main', '--allow-repo-commands'], env);
      expect(refused.status).toBe(EXIT.refused);
      expect(refused.out).toContain('CARRY: refused (RECEIPT_CARRY_REFUSED)');
      expect(refused.err).toContain('ship receipt changed while pregate ran');
      expect(fs.existsSync(editedBody)).toBe(false);
    },
    60_000,
  );

  test('carry --allow-repo-commands rejects head-policy and wrong-base mirrors instead of reusing them', () => {
    const repo = makeFixtureRepo(); repos.push(repo);
    const reviewed = commit(repo, { 'lib/util.js': "exports.add = (a, b) => a + b + 0;\n" });
    expect(pregate(repo).status).toBe(EXIT.ok);
    const validSample = JSON.parse(fs.readFileSync(outFile(repo), 'utf8'));
    const body = path.join(repo.root, 'body.md');
    expect(runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '7', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', ...seedRepoReviewLoop(repo), '--pregate', outFile(repo), '--body', body]).status).toBe(EXIT.ok);

    // 1. On a passing base-merge HEAD with a head-policy mirror, carry rejects reuse and refreshes under base policy
    repo.git('checkout', '-q', 'main');
    write(repo.work, 'docs/README.md', '# docs moved on main\n');
    repo.git('commit', '-qam', 'main: docs'); repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', 'feature');
    repo.git('merge', '-q', '--no-edit', 'origin/main');
    const passingHead = repo.git('rev-parse', 'HEAD');
    const passingTree = repo.git('rev-parse', 'HEAD^{tree}');
    fs.rmSync(outFile(repo), { force: true });
    const passingMirror = pregateMirrorPath(passingTree, repo.env);
    fs.mkdirSync(path.dirname(passingMirror), { recursive: true });
    fs.writeFileSync(passingMirror, JSON.stringify({ ...validSample, tree: passingTree, head: passingHead, policy: 'head (unreviewed) .gstack/pregate.json' }, null, 2) + '\n');
    const refreshed = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', body, '--base', 'main', '--allow-repo-commands']);
    expect(refreshed.status, refreshed.err).toBe(EXIT.ok);
    expect(extractReceipt(fs.readFileSync(body, 'utf8')).receipt!.head).toBe(passingHead);
    expect(readPregateFile(passingMirror).file?.policy?.startsWith('head ')).toBe(false);

    // 2. On a broken test commit, head-policy and wrong-base mirrors are both rejected (refresh runs and fails)
    const brokenHead = commit(repo, { 'test/util.test.js': "require('node:assert').strictEqual(1, 2);\n" });
    const brokenTree = repo.git('rev-parse', 'HEAD^{tree}');
    const mirror = pregateMirrorPath(brokenTree, repo.env);
    fs.mkdirSync(path.dirname(mirror), { recursive: true });

    const headPolicyMirror = { ...validSample, tree: brokenTree, head: brokenHead, policy: 'head (unreviewed) .gstack/pregate.json' };
    fs.writeFileSync(mirror, JSON.stringify(headPolicyMirror, null, 2) + '\n');
    const headPolRefused = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', body, '--base', 'main', '--allow-repo-commands']);
    expect(headPolRefused.status).toBe(EXIT.refused);
    expect(headPolRefused.out).toContain('CARRY: refused (RECEIPT_CARRY_PREGATE_STALE)');

    const wrongBaseMirror = { ...validSample, tree: brokenTree, head: brokenHead, base: 'origin/develop@0123456789ab' };
    fs.writeFileSync(mirror, JSON.stringify(wrongBaseMirror, null, 2) + '\n');
    const wrongBaseRefused = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', body, '--base', 'main', '--allow-repo-commands']);
    expect(wrongBaseRefused.status).toBe(EXIT.refused);
    expect(wrongBaseRefused.out).toContain('CARRY: refused (RECEIPT_CARRY_PREGATE_STALE)');
    expect(extractReceipt(fs.readFileSync(body, 'utf8')).receipt!.head).toBe(passingHead);
    expect(reviewed).not.toBe(passingHead);
  }, 60_000);

  test('carry --allow-repo-commands clears a stale failing local .gstack/tmp/pregate.json at the same tree when refresh succeeds', () => {
    const repo = makeFixtureRepo(); repos.push(repo);
    const reviewed = commit(repo, { 'lib/util.js': "exports.add = (a, b) => a + b + 0;\n" });
    expect(pregate(repo).status).toBe(EXIT.ok);
    const body = path.join(repo.root, 'body.md');
    expect(runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '7', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', ...seedRepoReviewLoop(repo), '--pregate', outFile(repo), '--body', body]).status).toBe(EXIT.ok);
    const initialBody = fs.readFileSync(body, 'utf8');

    repo.git('checkout', '-q', 'main');
    write(repo.work, 'docs/README.md', '# docs moved on main\n');
    repo.git('commit', '-qam', 'main: docs'); repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', 'feature');
    repo.git('merge', '-q', '--no-edit', 'origin/main');
    const head = repo.git('rev-parse', 'HEAD');
    const headTree = repo.git('rev-parse', 'HEAD^{tree}');

    // Plant a stale failing local .gstack/tmp/pregate.json at the exact current tree
    const baseRecord = JSON.parse(fs.readFileSync(outFile(repo), 'utf8'));
    const failingLocal = {
      ...baseRecord,
      tree: headTree,
      head,
      verdict: 'fail',
      checks: baseRecord.checks.map((c: Record<string, unknown>, i: number) => (i === 0 ? { ...c, status: 'fail', detail: 'transient failure' } : c)),
    };
    const failingLocalBytes = JSON.stringify(failingLocal, null, 2) + '\n';
    fs.writeFileSync(outFile(repo), failingLocalBytes);

    const carried = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', body, '--base', 'main', '--allow-repo-commands']);
    expect(carried.status, carried.err).toBe(EXIT.ok);
    expect(carried.out).toContain(`CARRY: carried from ${reviewed.slice(0, 12)} to ${head.slice(0, 12)}`);

    // The stale failing local pregate.json at headTree is removed so gstack-ship-queue ready reads the fresh green mirror
    expect(fs.existsSync(outFile(repo))).toBe(false);
    const mirror = pregateMirrorPath(headTree, repo.env);
    expect(fs.existsSync(mirror)).toBe(true);
    const mirrorFile = readPregateFile(mirror).file;
    expect(mirrorFile).not.toBeNull();
    expect(verifyPregate(repo.work, mirrorFile!, undefined, 'main').ok).toBe(true);

    // When the state-root mirror dir is unwritable, carry persists the verified record to local .gstack/tmp/pregate.json instead of losing it
    const pregateDir = path.dirname(path.dirname(mirror));
    fs.rmSync(pregateDir, { recursive: true, force: true });
    fs.writeFileSync(pregateDir, 'file blocking mirror directory\n');
    fs.writeFileSync(body, initialBody);
    fs.writeFileSync(outFile(repo), failingLocalBytes);
    const carriedFallback = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', body, '--base', 'main', '--allow-repo-commands']);
    expect(carriedFallback.status, carriedFallback.err).toBe(EXIT.ok);
    expect(fs.existsSync(outFile(repo))).toBe(true);
    expect(verifyPregate(repo.work, readPregateFile(outFile(repo)).file!, undefined, 'main').ok).toBe(true);
    fs.rmSync(pregateDir, { force: true });

    // A passing local pregate.json for another base at the same tree is NOT deleted during a refresh for main
    const otherBase = { ...baseRecord, tree: headTree, head, base: 'origin/release@0123456789ab' };
    const otherBaseBytes = JSON.stringify(otherBase, null, 2) + '\n';
    fs.writeFileSync(body, initialBody);
    fs.writeFileSync(outFile(repo), otherBaseBytes);
    const carriedOtherBase = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', body, '--base', 'main', '--allow-repo-commands']);
    expect(carriedOtherBase.status, carriedOtherBase.err).toBe(EXIT.ok);
    expect(fs.readFileSync(outFile(repo), 'utf8')).toBe(otherBaseBytes);
  }, 60_000);

  test('post-pregate --body re-read preserves concurrent prose edits and refuses concurrent receipt mutations', () => {
    // Seed an opt-in env hook in test/util.test.js on main so the feature diff stays minimal and carry-eligible
    const mutateTest = [
      "require('../lib/util.js');",
      "const fs = require('node:fs');",
      "const target = process.env.GSTACK_TEST_BODY_FILE;",
      "const mode = process.env.GSTACK_TEST_BODY_MODE;",
      "if (target && mode === 'prose') {",
      "  fs.writeFileSync(target, 'Concurrent note\\n\\n' + fs.readFileSync(target, 'utf8'));",
      "} else if (target && mode === 'mutate-receipt') {",
      "  const cur = fs.readFileSync(target, 'utf8');",
      "  const patch = process.env.GSTACK_TEST_BODY_PATCH;",
      "  fs.writeFileSync(target, cur.replace('session_kind', patch));",
      "}",
      "",
    ].join('\n');
    const repo = makeFixtureRepo({ baseFiles: { 'test/util.test.js': mutateTest } }); repos.push(repo);
    const reviewed = commit(repo, { 'lib/util.js': "exports.add = (a, b) => a + b + 0;\n" });
    expect(pregate(repo).status).toBe(EXIT.ok);
    const bodyFile = path.join(repo.root, 'body.md');
    expect(runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '7', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', ...seedRepoReviewLoop(repo), '--pregate', outFile(repo), '--body', bodyFile]).status).toBe(EXIT.ok);
    const initialBody = fs.readFileSync(bodyFile, 'utf8');

    repo.git('checkout', '-q', 'main');
    write(repo.work, 'docs/README.md', '# docs moved on main\n');
    repo.git('commit', '-qam', 'main: docs'); repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', 'feature');
    repo.git('merge', '-q', '--no-edit', 'origin/main');
    const head = repo.git('rev-parse', 'HEAD');
    const headTree = repo.git('rev-parse', 'HEAD^{tree}');
    const mirror = pregateMirrorPath(headTree, repo.env);

    // 1. Concurrent non-receipt prose edit during pregate refresh is preserved on carry
    fs.rmSync(outFile(repo), { force: true });
    fs.rmSync(mirror, { force: true });
    const ok = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', bodyFile, '--base', 'main', '--allow-repo-commands'], {
      GSTACK_TEST_BODY_FILE: bodyFile,
      GSTACK_TEST_BODY_MODE: 'prose',
    });
    expect(ok.status, ok.err).toBe(EXIT.ok);
    const afterProse = fs.readFileSync(bodyFile, 'utf8');
    expect(afterProse).toContain('Concurrent note');
    expect(extractReceipt(afterProse).receipt!.head).toBe(head);

    // 2. Concurrent receipt mutation during pregate refresh causes carry to refuse without clobbering bodyFile
    fs.writeFileSync(bodyFile, initialBody);
    fs.rmSync(outFile(repo), { force: true });
    fs.rmSync(mirror, { force: true });
    const refused = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', bodyFile, '--base', 'main', '--allow-repo-commands'], {
      GSTACK_TEST_BODY_FILE: bodyFile,
      GSTACK_TEST_BODY_MODE: 'mutate-receipt',
      GSTACK_TEST_BODY_PATCH: 'base_red": { "base": "111111111111", "run": "99", "reason": "main red" },\n  "session_kind',
    });
    expect(refused.status).toBe(EXIT.refused);
    expect(refused.out).toContain('CARRY: refused (RECEIPT_CARRY_REFUSED)');
    expect(refused.err).toContain('ship receipt changed while pregate ran');
    expect(extractReceipt(fs.readFileSync(bodyFile, 'utf8')).receipt!.base_red).toBeTruthy();
    expect(extractReceipt(fs.readFileSync(bodyFile, 'utf8')).receipt!.head).toBe(reviewed);
  }, 60_000);

  test('failed refresh does not clobber a concurrent green mirror clearance published by another checkout', () => {
    const repo = makeFixtureRepo(); repos.push(repo);
    commit(repo, { 'lib/util.js': "exports.add = (a, b) => a + b + 0;\n" });
    expect(pregate(repo).status).toBe(EXIT.ok);
    const validSample = JSON.parse(fs.readFileSync(outFile(repo), 'utf8'));
    const body = path.join(repo.root, 'body.md');
    expect(runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '7', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', ...seedRepoReviewLoop(repo), '--pregate', outFile(repo), '--body', body]).status).toBe(EXIT.ok);

    // Failing test that simulates another checkout publishing a green mirror clearance mid-run before this run fails
    const concurrentMirrorTest = [
      "require('../lib/util.js');",
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const target = process.env.GSTACK_TEST_CONCURRENT_MIRROR;",
      "const payload = process.env.GSTACK_TEST_CONCURRENT_PAYLOAD;",
      "if (target && payload) {",
      "  fs.mkdirSync(path.dirname(target), { recursive: true });",
      "  fs.writeFileSync(target, fs.readFileSync(payload));",
      "}",
      "require('node:assert').strictEqual(1, 2);",
      "",
    ].join('\n');
    const brokenHead = commit(repo, { 'test/util.test.js': concurrentMirrorTest });
    const brokenTree = repo.git('rev-parse', 'HEAD^{tree}');
    fs.rmSync(outFile(repo), { force: true });

    const mirror = pregateMirrorPath(brokenTree, repo.env);
    fs.mkdirSync(path.dirname(mirror), { recursive: true });
    // Pre-existing failing mirror before refresh starts
    const priorBytes = JSON.stringify({
      ...validSample,
      tree: brokenTree,
      head: brokenHead,
      verdict: 'fail',
      checks: validSample.checks.map((c: Record<string, unknown>, i: number) => (i === 0 ? { ...c, status: 'fail', detail: 'prior fail' } : c)),
    }, null, 2) + '\n';
    fs.writeFileSync(mirror, priorBytes);

    // Green clearance payload another checkout publishes concurrently during refresh
    const greenPayloadPath = path.join(repo.root, 'concurrent-green.json');
    const greenBytes = JSON.stringify({ ...validSample, tree: brokenTree, head: brokenHead, verdict: 'pass' }, null, 2) + '\n';
    fs.writeFileSync(greenPayloadPath, greenBytes);

    const failed = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', body, '--base', 'main', '--allow-repo-commands'], {
      GSTACK_TEST_CONCURRENT_MIRROR: mirror,
      GSTACK_TEST_CONCURRENT_PAYLOAD: greenPayloadPath,
    });
    expect(failed.status).toBe(EXIT.refused);
    expect(failed.out).toContain('CARRY: refused (RECEIPT_CARRY_PREGATE_STALE)');
    // The concurrent green clearance published mid-run must survive untouched (not overwritten by failed run or priorBytes)
    expect(fs.readFileSync(mirror, 'utf8')).toBe(greenBytes);
  }, 60_000);
});
