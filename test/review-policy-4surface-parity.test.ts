/**
 * Fresh-process 4-surface adversarial CLI parity suite.
 *
 * Exercises all 4 independent CLI surfaces against real isolated git repositories
 * and GSTACK_STATE_ROOT directories:
 *   1. bin/gstack-review-plan (both without --range-base and with --range-base)
 *   2. bin/gstack-review-scope summary --json
 *   3. bin/gstack-ship-receipt stop
 *   4. bin/gstack-ship-receipt write (both with real summary output and forged clean loop JSON)
 *
 * Proves zero split-brain divergence across:
 *   - All open-blocker shapes (fixed+reopened, fixed+disposition:deferred,
 *     CRITICAL+blocking:false+action:deferred, string gate open/dismissed/wontfix,
 *     boolean gate:true+blocking:false+deferred, non-ancestor clean row)
 *   - All 8 unreadable-evidence modes ({clean, issues_open} x {missing, tampered,
 *     symlink, outside-containment})
 *   - Clean negative controls (verified clean pass, diff-verified locus=outside
 *     deferred finding, and verified gstack-approvals gate disposition vs non-closing
 *     gstack-approvals rule on a gate finding)
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { readBranchRoundSummary } from '../lib/branch-review-rounds';
import { extractReceipt } from '../lib/ship-receipt';
import { changeRunRecord } from '../lib/ship-run-record';
import { cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

setDefaultTimeout(60_000);

const repos: FixtureRepo[] = [];
afterEach(() => {
  while (repos.length) cleanup(repos.pop()!);
});

const SINCE = '2026-12-10T00:00:00Z';
const TS1 = '2026-12-10T01:00:00Z';
const TS2 = '2026-12-10T02:00:00Z';
const RUN_ID = 'ship-parity-run-1';

interface ParityRepo {
  repo: FixtureRepo;
  slug: string;
  logFile: string;
  stateDir: string;
  c1: string;
  t1: string;
  c2: string;
  t2: string;
  branchId: string;
}

function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

function setupRepo(prefix: string): ParityRepo {
  const repo = makeFixtureRepo({ prefix });
  repos.push(repo);
  fs.mkdirSync(path.join(repo.work, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo.work, 'src', 'app.ts'), 'export const app = 1;\n');
  fs.writeFileSync(path.join(repo.work, 'src', 'untouched.ts'), 'export const untouched = 1;\n');
  fs.writeFileSync(path.join(repo.work, 'README.md'), '# Repo\n');
  repo.git('add', '-A');
  repo.git('commit', '-qm', 'seed main');
  repo.git('push', '-q', 'origin', 'main');

  repo.git('checkout', '-qb', 'feat');
  fs.writeFileSync(path.join(repo.work, 'src', 'app.ts'), 'export const app = 2;\n');
  repo.git('add', 'src/app.ts');
  repo.git('commit', '-qm', 'feat code change');
  const c1 = repo.git('rev-parse', 'HEAD').trim();
  const t1 = repo.git('rev-parse', 'HEAD^{tree}').trim();

  // Second commit is docs-only (0 runtime lines) so --range-base c1 plans NEXT: done when no blockers exist.
  fs.writeFileSync(path.join(repo.work, 'README.md'), '# Repo\n\nDoc update.\n');
  repo.git('add', 'README.md');
  repo.git('commit', '-qm', 'docs note');
  const c2 = repo.git('rev-parse', 'HEAD').trim();
  const t2 = repo.git('rev-parse', 'HEAD^{tree}').trim();

  const slug = runBin(repo, 'gstack-slug', ['--get', 'SLUG']).out.trim();
  const stateDir = path.join(repo.home, 'projects', slug);
  fs.mkdirSync(stateDir, { recursive: true });
  const logFile = path.join(stateDir, 'feat-reviews.jsonl');
  const branchId = sha256('feat');
  return { repo, slug, logFile, stateDir, c1, t1, c2, t2, branchId };
}

function makeReviewRow(p: ParityRepo, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    skill: 'review',
    via: 'ship',
    pass: 1,
    review_scope: 'frozen',
    status: 'issues_found',
    completed: true,
    converged: true,
    timestamp: TS1,
    commit: p.c2.slice(0, 7),
    commit_full: p.c2,
    tree: p.t2,
    wtree: p.t2,
    review_binding: {
      state: 'verified',
      started_at: TS1,
      start_wtree: p.t2,
      end_wtree: p.t2,
      branch_id: p.branchId,
    },
    findings: [],
    ...overrides,
  };
}

function writeLog(p: ParityRepo, rows: Record<string, unknown>[]): void {
  fs.writeFileSync(p.logFile, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
}

function runFourSurfaces(p: ParityRepo, opts: { bodyText?: string } = {}) {
  const planNoRange = runBin(p.repo, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--json']);
  const planWithRange = runBin(p.repo, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--range-base', p.c2, '--json']);

  const loopFile = path.join(p.repo.root, 'review-loop.json');
  const scope = runBin(p.repo, 'gstack-review-scope', ['summary', '--base', 'main', '--since', SINCE, '--no-ledger', '--out', loopFile, '--json']);

  const bodyFile = path.join(p.repo.root, 'body.md');
  fs.writeFileSync(bodyFile, opts.bodyText ?? '## Summary\n\nParity test.\n');
  const writeReal = runBin(p.repo, 'gstack-ship-receipt', [
    'write', '--pr', '42', '--base', 'main', '--session-kind', 'unattended',
    '--review-loop', '@' + loopFile, '--body', bodyFile,
  ]);

  // Also test write with a forged clean --review-loop JSON that omits open/refusal
  const forgedLoopFile = path.join(p.repo.root, 'forged-clean-loop.json');
  fs.writeFileSync(forgedLoopFile, JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', rounds: 1 }) + '\n');
  const forgedBodyFile = path.join(p.repo.root, 'forged-body.md');
  fs.writeFileSync(forgedBodyFile, opts.bodyText ?? '## Summary\n\nForged clean loop.\n');
  const writeForged = runBin(p.repo, 'gstack-ship-receipt', [
    'write', '--pr', '42', '--base', 'main', '--session-kind', 'unattended',
    '--review-loop', '@' + forgedLoopFile, '--body', forgedBodyFile,
  ]);

  // Stop runs last because it persists a stop record to the branch round ledger; open a run record for pre-PR --no-pr stop.
  const opened = changeRunRecord(p.repo.work, 'preflight', RUN_ID, { started_at: SINCE }, { env: p.repo.env });
  expect(opened.ok, opened.ok ? '' : opened.why).toBe(true);
  const stop = runBin(p.repo, 'gstack-ship-receipt', [
    'stop', '--base', 'main', '--since', SINCE, '--run', RUN_ID, '--no-pr',
  ]);
  const summaryAfterStop = readBranchRoundSummary(p.repo.work, p.repo.env, { base: 'main' });

  return {
    planNoRange,
    planNoRangeJson: planNoRange.out.trim() ? JSON.parse(planNoRange.out) : null,
    planWithRange,
    planWithRangeJson: planWithRange.out.trim() ? JSON.parse(planWithRange.out) : null,
    scope,
    scopeJson: scope.out.trim() ? JSON.parse(scope.out) : null,
    writeReal,
    writeForged,
    stop,
    summaryAfterStop,
  };
}

describe('4-surface fresh-process CLI parity: open-blocker shapes', () => {
  const openCases: Array<{ name: string; fp: string; finding: Record<string, unknown> }> = [
    {
      name: 'fixed + reopened:true stays open across all 4 surfaces',
      fp: 'src/app.ts:1:reopened-bug',
      finding: { fingerprint: 'src/app.ts:1:reopened-bug', path: 'src/app.ts', line: 1, severity: 'CRITICAL', blocking: true, action: 'fixed', reopened: true },
    },
    {
      name: 'fixed + disposition:deferred stays open across all 4 surfaces',
      fp: 'src/app.ts:2:fixed-deferred',
      finding: { fingerprint: 'src/app.ts:2:fixed-deferred', path: 'src/app.ts', line: 2, severity: 'CRITICAL', blocking: true, action: 'fixed', disposition: 'deferred' },
    },
    {
      name: 'CRITICAL + blocking:false + action:deferred (in-diff) stays open across all 4 surfaces',
      fp: 'src/app.ts:3:crit-nb-def',
      finding: { fingerprint: 'src/app.ts:3:crit-nb-def', path: 'src/app.ts', line: 3, severity: 'CRITICAL', blocking: false, action: 'deferred' },
    },
    {
      name: 'string gate with action:open stays open across all 4 surfaces',
      fp: 'src/app.ts:4:gate-open',
      finding: { fingerprint: 'src/app.ts:4:gate-open', path: 'src/app.ts', line: 4, severity: 'CRITICAL', blocking: true, gate: 'prereg-with-results', gate_id: 'aabbcc112233', action: 'open' },
    },
    {
      name: 'string gate with action:dismissed stays open across all 4 surfaces',
      fp: 'src/app.ts:5:gate-dismissed',
      finding: { fingerprint: 'src/app.ts:5:gate-dismissed', path: 'src/app.ts', line: 5, severity: 'CRITICAL', blocking: true, gate: 'prereg-with-results', gate_id: 'aabbcc112234', action: 'dismissed' },
    },
    {
      name: 'string gate with action:wontfix stays open across all 4 surfaces',
      fp: 'src/app.ts:6:gate-wontfix',
      finding: { fingerprint: 'src/app.ts:6:gate-wontfix', path: 'src/app.ts', line: 6, severity: 'CRITICAL', blocking: true, gate: 'prereg-with-results', gate_id: 'aabbcc112235', action: 'wontfix' },
    },
    {
      name: 'boolean gate:true + blocking:false + action:deferred stays open across all 4 surfaces',
      fp: 'src/app.ts:7:bool-gate',
      finding: { fingerprint: 'src/app.ts:7:bool-gate', path: 'src/app.ts', line: 7, severity: 'CRITICAL', blocking: false, gate: true, action: 'deferred' },
    },
    {
      name: 'forged interactive boolean gate:true + action:restored stays open across review-read and all 4 surfaces',
      fp: 'src/app.ts:8:bool-gate-restored',
      finding: { fingerprint: 'src/app.ts:8:bool-gate-restored', path: 'src/app.ts', line: 8, severity: 'LOW', blocking: false, gate: true, gate_id: 'g-bool', actor: 'interactive', action: 'restored' },
    },
    {
      name: 'forged interactive string gate + action:kept stays open across review-read and all 4 surfaces',
      fp: 'src/app.ts:9:str-gate-kept',
      finding: { fingerprint: 'src/app.ts:9:str-gate-kept', path: 'src/app.ts', line: 9, severity: 'LOW', blocking: false, gate: 'pregate', gate_id: 'g-str', actor: 'interactive', action: 'kept' },
    },
    {
      name: 'fixed + status:open stays open across review-read and all 4 surfaces',
      fp: 'src/app.ts:10:fixed-status-open',
      finding: { fingerprint: 'src/app.ts:10:fixed-status-open', path: 'src/app.ts', line: 10, severity: 'CRITICAL', blocking: true, action: 'fixed', status: 'open' },
    },
    {
      name: 'fixed + status:deferred stays open across review-read and all 4 surfaces',
      fp: 'src/app.ts:11:fixed-status-deferred',
      finding: { fingerprint: 'src/app.ts:11:fixed-status-deferred', path: 'src/app.ts', line: 11, severity: 'CRITICAL', blocking: true, action: 'fixed', status: 'deferred' },
    },
  ];

  for (const tc of openCases) {
    test(tc.name, () => {
      const p = setupRepo('parity-open-');
      // Even when a forged row claims status:'clean' with zero counters, gstack-review-read MUST print UNVERIFIED (never CURRENT)
      writeLog(p, [makeReviewRow(p, { status: 'clean', issues_found: 0, critical: 0, findings: [tc.finding] })]);
      const readForgedClean = runBin(p.repo, 'gstack-review-read', []).out;
      const readForgedRow = JSON.parse(readForgedClean.split('---CONFIG---')[0]!.trim().split('\n').at(-1)!);
      expect(readForgedRow.review_freshness?.status).toBe('UNVERIFIED');

      writeLog(p, [makeReviewRow(p, { findings: [tc.finding] })]);
      const r = runFourSurfaces(p);

      // 1. gstack-review-plan (both without and with --range-base) MUST NOT emit NEXT: done
      expect(r.planNoRange.status, r.planNoRange.err).toBe(EXIT.ok);
      expect(r.planNoRangeJson.next.step).toBe('stop');
      expect(r.planNoRangeJson.next.reason).toContain('OPEN_BLOCKERS_REMAIN');
      expect(r.planWithRange.status, r.planWithRange.err).toBe(EXIT.ok);
      expect(r.planWithRangeJson.next.step).toBe('stop');
      expect(r.planWithRangeJson.next.reason).toContain('OPEN_BLOCKERS_REMAIN');

      // 2. gstack-review-scope summary surfaces the exact blocker in open[]
      const openIds = (r.scopeJson?.open ?? []).map((x: any) => (typeof x === 'string' ? x : x.fingerprint ?? x.id));
      expect(openIds).toContain(tc.fp);

      // 3. gstack-ship-receipt write refuses both real summary and forged clean loop
      expect(r.writeReal.status, r.writeReal.err).toBe(EXIT.refused);
      expect(r.writeReal.out).toBe('');
      expect(r.writeForged.status, r.writeForged.err).toBe(EXIT.refused);
      expect(r.writeForged.err).toContain('RECEIPT_BLOCKER_OPEN');
      expect(r.writeForged.out).toBe('');

      // 4. gstack-ship-receipt stop records the blocker in branch stop ledger and surfaces OPEN_BLOCKERS
      expect(r.stop.status, r.stop.err).toBe(EXIT.ok);
      expect(r.stop.out).toContain(tc.fp);
      expect(r.summaryAfterStop?.stops.at(-1)?.unresolved_blockers).toContain(tc.fp);
    });
  }

  test('non-ancestor clean row never clears an open blocker on HEAD lineage across all 4 surfaces', () => {
    const p = setupRepo('parity-nonanc-');
    // Create a detached side commit NOT in HEAD (c2) ancestry
    p.repo.git('checkout', '--detach', 'origin/main');
    fs.writeFileSync(path.join(p.repo.work, 'side.txt'), 'unrelated side commit\n');
    p.repo.git('add', 'side.txt');
    p.repo.git('commit', '-qm', 'unrelated side commit');
    const cOther = p.repo.git('rev-parse', 'HEAD').trim();
    const tOther = p.repo.git('rev-parse', 'HEAD^{tree}').trim();
    p.repo.git('checkout', '-q', 'feat');

    const fp = 'src/app.ts:8:nonanc-blocker';
    writeLog(p, [
      makeReviewRow(p, {
        pass: 1,
        commit: p.c1.slice(0, 7),
        commit_full: p.c1,
        tree: p.t1,
        wtree: p.t1,
        review_binding: { state: 'verified', started_at: TS1, start_wtree: p.t1, end_wtree: p.t1, branch_id: p.branchId },
        findings: [{ fingerprint: fp, path: 'src/app.ts', line: 8, severity: 'CRITICAL', blocking: true, action: 'open' }],
      }),
      makeReviewRow(p, {
        pass: 2,
        status: 'clean',
        timestamp: TS2,
        commit: cOther.slice(0, 7),
        commit_full: cOther,
        tree: tOther,
        wtree: tOther,
        review_binding: { state: 'verified', started_at: TS2, start_wtree: tOther, end_wtree: tOther, branch_id: p.branchId },
        findings: [],
      }),
    ]);

    const r = runFourSurfaces(p);
    expect(r.planNoRangeJson.next.step).toBe('stop');
    expect(r.planNoRangeJson.next.reason).toContain('OPEN_BLOCKERS_REMAIN');
    expect(r.planWithRangeJson.next.step).toBe('stop');
    expect(r.planWithRangeJson.next.reason).toContain('OPEN_BLOCKERS_REMAIN');
    const openIds = (r.scopeJson?.open ?? []).map((x: any) => (typeof x === 'string' ? x : x.fingerprint ?? x.id));
    expect(openIds).toContain(fp);
    expect(r.writeReal.status).toBe(EXIT.refused);
    expect(r.writeForged.status).toBe(EXIT.refused);
    // stop refuses the non-ancestor clean row as STOP_UNBOUND (exit 3) rather than clearing the open blocker
    expect(r.stop.status, r.stop.err).toBe(EXIT.refused);
    expect(r.stop.err).toContain('STOP_UNBOUND');
  });
});

describe('4-surface fresh-process CLI parity: all 8 unreadable-evidence modes', () => {
  const rowKinds = ['clean', 'issues_open'] as const;
  const breakModes = ['missing', 'tampered', 'symlink', 'outside-containment'] as const;

  for (const rowKind of rowKinds) {
    for (const mode of breakModes) {
      test(`${rowKind} derived row with ${mode} findings_file fails closed across all 4 surfaces`, () => {
        const p = setupRepo(`parity-unread-${rowKind}-${mode}-`);
        const isClean = rowKind === 'clean';
        const baseItem = isClean
          ? { fingerprint: 'src/app.ts:1:fixed-item', severity: 'CRITICAL', blocking: true, action: 'fixed', disposition: 'fixed' }
          : { fingerprint: 'src/app.ts:1:open-item', severity: 'CRITICAL', blocking: true, action: 'open', status: 'open' };
        const rawLine = JSON.stringify(baseItem) + '\n';
        const findingsFile = path.join(p.stateDir, 'derived-findings.jsonl');
        fs.writeFileSync(findingsFile, rawLine);
        const origSha = sha256(rawLine);

        let recordedPath = findingsFile;
        if (mode === 'missing') {
          fs.unlinkSync(findingsFile);
        } else if (mode === 'tampered') {
          fs.writeFileSync(findingsFile, rawLine + JSON.stringify({ fingerprint: 'src/app.ts:9:tamper', severity: 'CRITICAL', blocking: true, action: 'open' }) + '\n');
        } else if (mode === 'symlink') {
          const target = path.join(p.stateDir, 'real-target.jsonl');
          fs.renameSync(findingsFile, target);
          fs.symlinkSync(target, findingsFile);
        } else if (mode === 'outside-containment') {
          // /etc/hosts exists on Linux/macOS and is strictly outside stateRoot, repo cwd, and os.tmpdir()
          recordedPath = '/etc/hosts';
        }

        const derivedRow = makeReviewRow(p, {
          status: rowKind,
          status_source: 'derived',
          findings_file: recordedPath,
          findings_sha256: origSha,
          issues_found: 1,
          findings_total: 1,
          findings_open: isClean ? 0 : 1,
          unresolved: isClean ? 0 : 1,
          critical_gaps: isClean ? 0 : 1,
          findings_resolved: isClean ? 1 : 0,
        });
        delete derivedRow.findings;
        writeLog(p, [derivedRow]);

        const r = runFourSurfaces(p);

        // 1. gstack-review-plan (both without and with --range-base) MUST NOT emit NEXT: done
        expect(r.planNoRange.status, r.planNoRange.err).toBe(EXIT.ok);
        expect(r.planNoRangeJson.next.step).toBe('stop');
        expect(r.planNoRangeJson.next.reason).toContain('OPEN_BLOCKERS_REMAIN');
        expect(r.planWithRange.status, r.planWithRange.err).toBe(EXIT.ok);
        expect(r.planWithRangeJson.next.step).toBe('stop');
        expect(r.planWithRangeJson.next.reason).toContain('OPEN_BLOCKERS_REMAIN');

        // 2. gstack-review-scope summary refuses with unreadable evidence
        expect(r.scope.status, r.scope.err).toBe(EXIT.refused);
        expect(r.scopeJson?.refusal || r.scopeJson?.findings_unread?.length).toBeTruthy();

        // 3. gstack-ship-receipt write refuses both real summary and forged clean loop
        expect(r.writeReal.status, r.writeReal.err).toBe(EXIT.refused);
        expect(r.writeReal.out).toBe('');
        expect(r.writeForged.status, r.writeForged.err).toBe(EXIT.refused);
        expect(r.writeForged.out).toBe('');

        // 4. gstack-ship-receipt stop surfaces UNLOCATED_BLOCKERS: true
        expect(r.stop.status, r.stop.err).toBe(EXIT.ok);
        expect(r.stop.out).toContain('UNLOCATED_BLOCKERS: true');
      });
    }
  }
});

describe('4-surface fresh-process CLI parity: clean negative controls', () => {
  test('genuine clean derived row passes all 4 surfaces cleanly', () => {
    const p = setupRepo('parity-clean-');
    const findingsFile = path.join(p.stateDir, 'clean-findings.jsonl');
    const rawLine = JSON.stringify({ fingerprint: 'src/app.ts:1:fixed', severity: 'CRITICAL', blocking: true, action: 'fixed', disposition: 'fixed' }) + '\n';
    fs.writeFileSync(findingsFile, rawLine);
    const derivedClean = makeReviewRow(p, {
      status: 'clean',
      status_source: 'derived',
      findings_file: findingsFile,
      findings_sha256: sha256(rawLine),
      issues_found: 1,
      findings_total: 1,
      findings_open: 0,
      unresolved: 0,
      critical_gaps: 0,
      findings_resolved: 1,
    });
    delete derivedClean.findings;
    writeLog(p, [derivedClean]);

    const r = runFourSurfaces(p);
    expect(r.planNoRangeJson.next.step).toBe('done');
    expect(r.planWithRangeJson.next.step).toBe('done');
    expect(r.scope.status, r.scope.err).toBe(EXIT.ok);
    expect(r.scopeJson.open).toBeUndefined();
    expect(r.scopeJson.findings_unread).toBeUndefined();
    expect(r.writeReal.status, r.writeReal.err).toBe(EXIT.ok);
    expect(extractReceipt(r.writeReal.out).receipt).toBeTruthy();
  });

  test('diff-verified locus=outside deferred CRITICAL finding on untouched base file passes all 4 surfaces cleanly', () => {
    const p = setupRepo('parity-outside-defer-');
    writeLog(p, [
      makeReviewRow(p, {
        status: 'clean',
        findings: [{
          fingerprint: 'src/untouched.ts:1:preexisting',
          path: 'src/untouched.ts',
          line: 1,
          severity: 'CRITICAL',
          blocking: true,
          locus: 'outside',
          scope: 'defer',
          action: 'deferred',
        }],
      }),
    ]);

    const r = runFourSurfaces(p);
    expect(r.planNoRangeJson.next.step).toBe('done');
    expect(r.planWithRangeJson.next.step).toBe('done');
    expect(r.scope.status, r.scope.err).toBe(EXIT.ok);
    expect(r.scopeJson.deferred).toBe(1);
    expect(r.scopeJson.open).toBeUndefined();
    expect(r.writeReal.status, r.writeReal.err).toBe(EXIT.ok);
    expect(extractReceipt(r.writeReal.out).receipt).toBeTruthy();
  });

  test('gstack-approvals rule CANNOT close a gate finding, while verified gstack-approvals gate closes it across all 4 surfaces', () => {
    const p = setupRepo('parity-gate-disp-');
    const fp = 'src/app.ts:4:gate-integrity';
    const gateId = '69c7c3432501';
    writeLog(p, [
      makeReviewRow(p, {
        status: 'issues_found',
        findings: [{
          fingerprint: fp,
          path: 'src/app.ts',
          line: 4,
          severity: 'CRITICAL',
          blocking: true,
          gate: 'RH-15',
          gate_id: gateId,
          action: 'open',
          actor: 'unattended',
        }],
      }),
    ]);

    // 1. A gstack-approvals rule (non-gate ruling) MUST NOT close a gate finding
    const ruleRes = runBin(p.repo, 'gstack-approvals', [
      'rule', '--finding', fp, '--head', p.c2,
      '--reason', 'attempted rule on gate', '--words', 'Ship it', '--by', 'Test Captain (TC-1)',
    ]);
    expect(ruleRes.status, ruleRes.err).toBe(EXIT.ok);
    const planAfterRule = runBin(p.repo, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--json']);
    expect(JSON.parse(planAfterRule.out).next.step).toBe('stop');
    const loopAfterRule = path.join(p.repo.root, 'loop-after-rule.json');
    const scopeAfterRule = runBin(p.repo, 'gstack-review-scope', ['summary', '--base', 'main', '--since', SINCE, '--no-ledger', '--out', loopAfterRule, '--json']);
    expect(JSON.parse(scopeAfterRule.out).open).toContain(fp);

    // 2. Now record a verified gstack-approvals gate disposition at HEAD
    const gateRes = runBin(p.repo, 'gstack-approvals', [
      'gate', '--finding', fp, '--gate-id', gateId, '--head', p.c2,
      '--reason', 'verified gate approval', '--words', 'Do it', '--by', 'Test Captain (TC-1)',
    ]);
    expect(gateRes.status, gateRes.err).toBe(EXIT.ok);
    const dispLine = runBin(p.repo, 'gstack-approvals', ['dispositions']).out.trim();
    const rulingsLine = runBin(p.repo, 'gstack-approvals', ['rulings']).out.trim();
    expect(dispLine).toContain('Gate disposition:');

    const r = runFourSurfaces(p, { bodyText: `## Summary\n\n${dispLine}\n${rulingsLine}\n` });
    expect(r.planNoRangeJson.next.step).toBe('done');
    expect(r.planWithRangeJson.next.step).toBe('done');
    expect(r.scope.status, r.scope.err).toBe(EXIT.ok);
    expect(r.scopeJson.open).toBeUndefined();
    expect(r.writeReal.status, r.writeReal.err).toBe(EXIT.ok);
    const receipt = extractReceipt(r.writeReal.out).receipt;
    expect(receipt?.gate_dispositions?.length).toBeGreaterThan(0);
  });

  test('derived --findings status-only closure (status:fixed, no action) passes all 4 surfaces through real gstack-review-read', () => {
    const p = setupRepo('parity-status-only-');
    const findingsFile = path.join(p.stateDir, 'status-only-closed.jsonl');
    const rawLine = JSON.stringify({ fingerprint: 'src/app.ts:2:bug', severity: 'CRITICAL', blocking: true, status: 'fixed' }) + '\n';
    fs.writeFileSync(findingsFile, rawLine);
    const derivedClean = makeReviewRow(p, {
      status: 'clean',
      status_source: 'derived',
      findings_file: findingsFile,
      findings_sha256: sha256(rawLine),
      issues_found: 1,
      findings_total: 1,
      findings_open: 0,
      unresolved: 0,
      critical_gaps: 0,
      findings_resolved: 1,
    });
    delete derivedClean.findings;
    writeLog(p, [derivedClean]);

    const readOut = runBin(p.repo, 'gstack-review-read', []).out;
    const readRow = JSON.parse(readOut.split('---CONFIG---')[0]!.trim().split('\n').at(-1)!);
    expect(readRow.review_freshness?.status).toBe('CURRENT');
    expect(readRow.findings?.[0]?.status).toBe('fixed');

    const r = runFourSurfaces(p);
    expect(r.planNoRangeJson.next.step).toBe('done');
    expect(r.planWithRangeJson.next.step).toBe('done');
    expect(r.scope.status, r.scope.err).toBe(EXIT.ok);
    expect(r.scopeJson.open).toBeUndefined();
    expect(r.scopeJson.unrecorded).toBeUndefined();
    expect(r.scopeJson.fixed).toBe(1);
    expect(r.writeReal.status, r.writeReal.err).toBe(EXIT.ok);
    expect(extractReceipt(r.writeReal.out).receipt).toBeTruthy();
    expect(r.stop.out).not.toContain('UNLOCATED_BLOCKERS: true');
  });

  test('derived --findings disposition-only closure (disposition:fixed, no action) passes all 4 surfaces through real gstack-review-read', () => {
    const p = setupRepo('parity-disp-only-');
    const findingsFile = path.join(p.stateDir, 'disp-only-closed.jsonl');
    const rawLine = JSON.stringify({ fingerprint: 'src/app.ts:3:bug', severity: 'CRITICAL', blocking: true, disposition: 'fixed' }) + '\n';
    fs.writeFileSync(findingsFile, rawLine);
    const derivedClean = makeReviewRow(p, {
      status: 'clean',
      status_source: 'derived',
      findings_file: findingsFile,
      findings_sha256: sha256(rawLine),
      issues_found: 1,
      findings_total: 1,
      findings_open: 0,
      unresolved: 0,
      critical_gaps: 0,
      findings_resolved: 1,
    });
    delete derivedClean.findings;
    writeLog(p, [derivedClean]);

    const readOut = runBin(p.repo, 'gstack-review-read', []).out;
    const readRow = JSON.parse(readOut.split('---CONFIG---')[0]!.trim().split('\n').at(-1)!);
    expect(readRow.review_freshness?.status).toBe('CURRENT');
    expect(readRow.findings?.[0]?.disposition).toBe('fixed');

    const r = runFourSurfaces(p);
    expect(r.planNoRangeJson.next.step).toBe('done');
    expect(r.planWithRangeJson.next.step).toBe('done');
    expect(r.scope.status, r.scope.err).toBe(EXIT.ok);
    expect(r.scopeJson.open).toBeUndefined();
    expect(r.scopeJson.unrecorded).toBeUndefined();
    expect(r.scopeJson.fixed).toBe(1);
    expect(r.writeReal.status, r.writeReal.err).toBe(EXIT.ok);
    expect(extractReceipt(r.writeReal.out).receipt).toBeTruthy();
    expect(r.stop.out).not.toContain('UNLOCATED_BLOCKERS: true');
  });

  test('boolean gate:true (LOW, blocking:false) is cleared across all 4 surfaces by verified gstack-approvals gate disposition', () => {
    const p = setupRepo('parity-bool-gate-disp-');
    const fp = 'src/app.ts:5:bool-gate-integrity';
    const gateId = 'a1b2c3d4e5f6';
    writeLog(p, [
      makeReviewRow(p, {
        status: 'issues_found',
        findings: [{
          fingerprint: fp,
          path: 'src/app.ts',
          line: 5,
          severity: 'LOW',
          blocking: false,
          gate: true,
          gate_id: gateId,
          action: 'open',
          actor: 'unattended',
        }],
      }),
    ]);

    // Before approval: plan, scope, and receipt write all refuse (do not invoke stop yet, which opens a ship run)
    const planBefore = runBin(p.repo, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--json']);
    expect(JSON.parse(planBefore.out).next.step).toBe('stop');
    const loopBefore = path.join(p.repo.root, 'loop-bool-before.json');
    const scopeBefore = runBin(p.repo, 'gstack-review-scope', ['summary', '--base', 'main', '--since', SINCE, '--no-ledger', '--out', loopBefore, '--json']);
    expect(scopeBefore.status).toBe(EXIT.refused);
    expect(JSON.parse(scopeBefore.out).open).toContain(fp);
    const bodyBefore = path.join(p.repo.root, 'body-bool-before.md');
    fs.writeFileSync(bodyBefore, '## Summary\n\nBoolean gate test.\n');
    const writeBefore = runBin(p.repo, 'gstack-ship-receipt', ['write', '--pr', '77', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'ship-bool-before', '--review-loop', `@${loopBefore}`, '--body', bodyBefore]);
    expect(writeBefore.status).toBe(EXIT.refused);

    // Record a verified gstack-approvals gate disposition for the boolean gate finding
    const gateRes = runBin(p.repo, 'gstack-approvals', [
      'gate', '--finding', fp, '--gate-id', gateId, '--head', p.c2,
      '--reason', 'verified boolean gate approval', '--words', 'Do it', '--by', 'Test Captain (TC-1)',
    ]);
    expect(gateRes.status, gateRes.err).toBe(EXIT.ok);
    const dispLine = runBin(p.repo, 'gstack-approvals', ['dispositions']).out.trim();
    expect(dispLine).toContain('Gate disposition:');

    // gstack-review-read attaches gate_dispositions and rewrites action to kept
    const readOut = runBin(p.repo, 'gstack-review-read', []).out;
    const readRow = JSON.parse(readOut.split('---CONFIG---')[0]!.trim().split('\n').at(-1)!);
    expect(readRow.gate_dispositions?.length).toBeGreaterThan(0);
    expect(readRow.findings?.[0]?.action).toBe('kept');
    expect(readRow.review_freshness?.status).toBe('CURRENT');

    // All 4 surfaces agree the approved boolean gate is cleared
    const after = runFourSurfaces(p, { bodyText: `## Summary\n\n${dispLine}\n` });
    expect(after.planNoRangeJson.next.step).toBe('done');
    expect(after.planWithRangeJson.next.step).toBe('done');
    expect(after.scope.status, after.scope.err).toBe(EXIT.ok);
    expect(after.scopeJson.open).toBeUndefined();
    expect(after.scopeJson.unrecorded).toBeUndefined();
    expect(after.writeReal.status, after.writeReal.err).toBe(EXIT.ok);
    const receipt = extractReceipt(after.writeReal.out).receipt;
    expect(receipt?.gate_dispositions?.length).toBeGreaterThan(0);
    expect(after.stop.out).not.toContain('UNLOCATED_BLOCKERS: true');
  });

  test('derived --findings conflicting disposition:fixed + status:open (no action) fails closed across review-read and all 4 surfaces', () => {
    const p = setupRepo('parity-disp-fixed-status-open-');
    const fp = 'src/app.ts:12:conflict-open';
    const findingsFile = path.join(p.stateDir, 'conflict-open.jsonl');
    const rawLine = JSON.stringify({ fingerprint: fp, path: 'src/app.ts', line: 12, severity: 'CRITICAL', blocking: true, disposition: 'fixed', status: 'open' }) + '\n';
    fs.writeFileSync(findingsFile, rawLine);
    const derivedForged = makeReviewRow(p, {
      status: 'clean',
      status_source: 'derived',
      findings_file: findingsFile,
      findings_sha256: sha256(rawLine),
      issues_found: 1,
      findings_total: 1,
      findings_open: 0,
      unresolved: 0,
      critical_gaps: 0,
      findings_resolved: 1,
    });
    delete derivedForged.findings;
    writeLog(p, [derivedForged]);

    const readOut = runBin(p.repo, 'gstack-review-read', []).out;
    const readRow = JSON.parse(readOut.split('---CONFIG---')[0]!.trim().split('\n').at(-1)!);
    expect(readRow.review_freshness?.status).toBe('UNVERIFIED');

    const r = runFourSurfaces(p);
    expect(r.planNoRangeJson.next.step).toBe('stop');
    expect(r.planWithRangeJson.next.step).toBe('stop');
    expect(r.writeReal.status).toBe(EXIT.refused);
    expect(r.writeForged.status).toBe(EXIT.refused);
  });

  for (const flag of ['reopened', 'is_regression'] as const) {
    test(`Review-Finding trailer + inline status:clean row carrying fixed+${flag}:true cannot clear open blocker in gstack-ship-receipt write`, () => {
      const p = setupRepo(`parity-trailer-${flag}-`);
      const fp = 'src/app.ts:1:reopened-clear-attempt';
      // Commit a real fix commit after c2 carrying a Review-Finding trailer for fp
      fs.writeFileSync(path.join(p.repo.work, 'src', 'app.ts'), 'export const app = 3;\n');
      p.repo.git('add', 'src/app.ts');
      p.repo.git('commit', '-qm', `fix app\n\nReview-Finding: ${fp}`);
      const c3 = p.repo.git('rev-parse', 'HEAD').trim();
      const t3 = p.repo.git('rev-parse', 'HEAD^{tree}').trim();

      writeLog(p, [
        makeReviewRow(p, {
          pass: 1,
          status: 'issues_found',
          timestamp: TS1,
          commit: p.c1.slice(0, 7),
          commit_full: p.c1,
          tree: p.t1,
          wtree: p.t1,
          review_binding: { state: 'verified', started_at: TS1, start_wtree: p.t1, end_wtree: p.t1, branch_id: p.branchId },
          findings: [{ fingerprint: fp, path: 'src/app.ts', line: 1, severity: 'CRITICAL', blocking: true, action: 'open' }],
        }),
        makeReviewRow(p, {
          pass: 2,
          status: 'clean',
          timestamp: TS2,
          commit: c3.slice(0, 7),
          commit_full: c3,
          tree: t3,
          wtree: t3,
          review_binding: { state: 'verified', started_at: TS2, start_wtree: t3, end_wtree: t3, branch_id: p.branchId },
          findings: [{ fingerprint: fp, path: 'src/app.ts', line: 1, severity: 'CRITICAL', blocking: true, action: 'fixed', [flag]: true }],
        }),
      ]);

      const loopFile = path.join(p.repo.root, 'loop-trailer.json');
      fs.writeFileSync(loopFile, JSON.stringify({ passes: 2, blocking_found: 1, deferred: 0, noted: 0, fixed: 1, open: [fp], scope: 'frozen', rounds: 2 }) + '\n');
      const bodyFile = path.join(p.repo.root, 'body-trailer.md');
      fs.writeFileSync(bodyFile, '## Summary\n\nTrailer clearing test.\n');

      const writeRes = runBin(p.repo, 'gstack-ship-receipt', [
        'write', '--pr', '42', '--base', 'main', '--session-kind', 'unattended',
        '--review-loop', '@' + loopFile, '--body', bodyFile,
      ]);
      expect(writeRes.status, writeRes.out + writeRes.err).toBe(EXIT.refused);
      expect(writeRes.err).toContain('RECEIPT_BLOCKER_OPEN');
      expect(writeRes.err).not.toContain('TRAILER_CLEAR');
      expect(writeRes.err).not.toContain('REVIEW_CLEAR');
      expect(writeRes.out).toBe('');
    });
  }
});

describe('Both-outcomes workflow proof: hard-block vs ship-with-known-issues + verified interactive acceptance', () => {
  const hardBlockCases: Array<{ name: string; fp: string; finding: Record<string, unknown>; sessionKind?: 'interactive' | 'unattended' }> = [
    { name: 'catastrophic data-loss CRITICAL even with blocking:false and action:noted', fp: 'src/app.ts:1:data-loss', finding: { fingerprint: 'src/app.ts:1:data-loss', path: 'src/app.ts', line: 1, severity: 'CRITICAL', blocking: false, action: 'noted', category: 'data-loss' } },
    { name: 'catastrophic security/intrusion CRITICAL even with blocking:false and action:noted', fp: 'src/app.ts:2:security', finding: { fingerprint: 'src/app.ts:2:security', path: 'src/app.ts', line: 2, severity: 'CRITICAL', blocking: false, action: 'noted', category: 'security' } },
    { name: 'explicit one_way:true HIGH finding even with blocking:false and action:noted', fp: 'src/app.ts:3:schema-drop', finding: { fingerprint: 'src/app.ts:3:schema-drop', path: 'src/app.ts', line: 3, severity: 'HIGH', blocking: false, action: 'noted', one_way: true } },
    { name: 'bare interactive kept without reason logged via real gstack-review-log', fp: 'src/app.ts:4:gate-integrity', finding: { fingerprint: 'src/app.ts:4:gate-integrity', path: 'src/app.ts', line: 4, severity: 'CRITICAL', blocking: true, gate: 'RH-15', gate_id: 'g-bare', action: 'kept' }, sessionKind: 'interactive' },
    { name: 'unattended kept with reason logged via real gstack-review-log cannot self-certify', fp: 'src/app.ts:5:gate-integrity', finding: { fingerprint: 'src/app.ts:5:gate-integrity', path: 'src/app.ts', line: 5, severity: 'CRITICAL', blocking: true, gate: 'RH-15', gate_id: 'g-unatt', actor: 'interactive', action: 'kept', reason: 'attempted unattended bypass' }, sessionKind: 'unattended' },
    { name: 'boolean gate:true with interactive kept+reason logged via real gstack-review-log', fp: 'src/app.ts:6:gate-integrity', finding: { fingerprint: 'src/app.ts:6:gate-integrity', path: 'src/app.ts', line: 6, severity: 'CRITICAL', blocking: true, gate: true, gate_id: 'g-bool', action: 'kept', reason: 'attempted bool bypass' }, sessionKind: 'interactive' },
  ];

  for (const tc of hardBlockCases) {
    test('Outcome 1 (HARD BLOCK): ' + tc.name, () => {
      const p = setupRepo('e2e-hard-block-');
      if (tc.sessionKind) {
        const extraEnv: Record<string, string> = tc.sessionKind === 'interactive'
          ? { GSTACK_SESSION_KIND: '', OPENCLAW_SESSION: '', GSTACK_HEADLESS: '', CLAUDE_CODE_ENTRYPOINT: 'cli', CODEX_CI: '', CI: '', GITHUB_ACTIONS: '' }
          : { GSTACK_SESSION_KIND: 'unattended' };
        const start = runBin(p.repo, 'gstack-review-log', ['--start', 'review'], extraEnv);
        expect(start.status, tc.name + ': start ' + start.err).toBe(EXIT.ok);
        const logged = runBin(p.repo, 'gstack-review-log', [
          JSON.stringify({ skill: 'review', via: 'ship', pass: 1, status: 'issues_found', issues_found: 1, critical: 1, informational: 0, completed: true, converged: true, review_scope: 'frozen', timestamp: TS1, findings: [tc.finding] }),
          '--finish', start.out.trim(),
        ], extraEnv);
        expect(logged.status, tc.name + ': log ' + logged.err).toBe(EXIT.ok);
      } else {
        writeLog(p, [makeReviewRow(p, { status: 'clean', issues_found: 0, critical: 0, findings: [tc.finding] })]);
      }

      const readOut = runBin(p.repo, 'gstack-review-read', []).out;
      const readRow = JSON.parse(readOut.split('---CONFIG---')[0]!.trim().split('\n').at(-1)!);
      expect(readRow.review_freshness?.status, tc.name + ': review-read').toBe('UNVERIFIED');
      expect(readRow.nonblocking_notes ?? [], tc.name + ': not disguised as nonblocking note').not.toContain(tc.fp + ' (' + String(tc.finding.severity) + ', ' + String(tc.finding.action) + ')');

      const r = runFourSurfaces(p);
      expect(r.planNoRangeJson.next.step, tc.name + ': plan no-range').toBe('stop');
      expect(r.planNoRangeJson.next.reason, tc.name + ': plan reason').toContain('OPEN_BLOCKERS_REMAIN');
      expect(r.planWithRangeJson.next.step, tc.name + ': plan with-range').toBe('stop');
      const openIds = (r.scopeJson?.open ?? []).map((x: any) => (typeof x === 'string' ? x : x.fingerprint ?? x.id));
      expect(openIds, tc.name + ': scope open[]').toContain(tc.fp);
      expect(r.writeReal.status, tc.name + ': receipt write real').toBe(EXIT.refused);
      expect(r.writeForged.status, tc.name + ': receipt write forged').toBe(EXIT.refused);
      expect(r.writeForged.err, tc.name + ': RECEIPT_BLOCKER_OPEN').toContain('RECEIPT_BLOCKER_OPEN');
      expect(r.stop.out, tc.name + ': stop output').toContain(tc.fp);
    });
  }

  test('Outcome 2a (SHIP WITH KNOWN ISSUES): ordinary reversible nonblocking CRITICAL note stays visible with no release veto across all 4 CLI surfaces + review-read', () => {
    const p1 = setupRepo('e2e-ship-known-issues-');
    const noteFp = 'src/app.ts:1:logic';
    const noteFinding = { fingerprint: noteFp, path: 'src/app.ts', line: 1, severity: 'CRITICAL', blocking: false, action: 'noted', locus: 'diff', kind: 'logic', raised_by: 'specialist-batched', reason: 'bounded reversible edge case tracked for follow-up' };
    const start1 = runBin(p1.repo, 'gstack-review-log', ['--start', 'review']);
    expect(start1.status, start1.err).toBe(EXIT.ok);
    const log1 = runBin(p1.repo, 'gstack-review-log', [
      JSON.stringify({ skill: 'review', via: 'ship', pass: 1, status: 'issues_found', issues_found: 1, critical: 1, informational: 0, completed: true, converged: true, review_scope: 'frozen', timestamp: TS1, findings: [noteFinding] }),
      '--finish', start1.out.trim(),
    ]);
    expect(log1.status, log1.err).toBe(EXIT.ok);

    const read1 = JSON.parse(runBin(p1.repo, 'gstack-review-read', []).out.split('---CONFIG---')[0]!.trim().split('\n').at(-1)!);
    expect(read1.review_freshness?.status).toBe('CURRENT');
    expect(read1.nonblocking_notes).toContain(noteFp + ' (CRITICAL, noted)');
    expect(read1.findings.some((f: any) => f.fingerprint === noteFp && f.action === 'noted')).toBe(true);

    const plan1 = runBin(p1.repo, 'gstack-review-plan', ['--base', 'main', '--pass', '1', '--last', 'full', '--json']);
    expect(plan1.status, plan1.err).toBe(EXIT.ok);
    expect(JSON.parse(plan1.out).next.step).toBe('done');

    const loopFile1 = path.join(p1.repo.root, 'loop-known-issues.json');
    const scope1 = runBin(p1.repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--no-ledger', '--out', loopFile1]);
    expect(scope1.status, scope1.err).toBe(EXIT.ok);
    const scope1Json = JSON.parse(fs.readFileSync(loopFile1, 'utf8'));
    expect(scope1Json.blocking_found).toBe(0);
    expect(scope1Json.noted).toBe(1);
    expect(scope1Json.open).toBeUndefined();

    const bodyFile1 = path.join(p1.repo.root, 'body-known-issues.md');
    fs.writeFileSync(bodyFile1, '## Summary\n\nShips with visible authorized nonblocking note.\n');
    const write1 = runBin(p1.repo, 'gstack-ship-receipt', ['write', '--pr', '42', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile1, '--body', bodyFile1]);
    expect(write1.status, write1.out + write1.err).toBe(EXIT.ok);
    const receipt1 = extractReceipt(write1.out).receipt;
    expect(receipt1).toBeTruthy();
    expect(receipt1!.review_loop).toMatchObject({ passes: 1, blocking_found: 0, noted: 1 });
  });

  test('Outcome 2b (VERIFIED INTERACTIVE ACCEPTANCE): verified interactive gate kept+reason clears all 4 CLI surfaces + review-read', () => {
    const p2 = setupRepo('e2e-interactive-gate-');
    const intEnv = { GSTACK_SESSION_KIND: '', OPENCLAW_SESSION: '', GSTACK_HEADLESS: '', CLAUDE_CODE_ENTRYPOINT: 'cli', CODEX_CI: '', CI: '', GITHUB_ACTIONS: '' };
    const gateFp = 'src/app.ts:1:gate-integrity';
    const start2 = runBin(p2.repo, 'gstack-review-log', ['--start', 'review'], intEnv);
    expect(start2.status, start2.err).toBe(EXIT.ok);
    const log2 = runBin(p2.repo, 'gstack-review-log', [
      JSON.stringify({ skill: 'review', via: 'ship', pass: 1, status: 'issues_found', issues_found: 1, critical: 1, informational: 0, completed: true, converged: true, review_scope: 'frozen', timestamp: TS1, findings: [{ fingerprint: gateFp, path: 'src/app.ts', line: 1, severity: 'CRITICAL', blocking: true, gate: 'RH-15', gate_id: 'g-int-ok', action: 'kept', reason: 'verified timeout bump in interactive session' }] }),
      '--finish', start2.out.trim(),
    ], intEnv);
    expect(log2.status, log2.err).toBe(EXIT.ok);

    const read2 = JSON.parse(runBin(p2.repo, 'gstack-review-read', []).out.split('---CONFIG---')[0]!.trim().split('\n').at(-1)!);
    expect(read2.review_freshness?.status).toBe('CURRENT');
    expect(read2.findings[0]).toMatchObject({ actor: 'interactive', action: 'kept', reason: 'verified timeout bump in interactive session' });

    const plan2 = runBin(p2.repo, 'gstack-review-plan', ['--base', 'main', '--pass', '1', '--last', 'full', '--json']);
    expect(plan2.status, plan2.err).toBe(EXIT.ok);
    expect(JSON.parse(plan2.out).next.step).toBe('done');

    const loopFile2 = path.join(p2.repo.root, 'loop-interactive-gate.json');
    const scope2 = runBin(p2.repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--no-ledger', '--out', loopFile2]);
    expect(scope2.status, scope2.err).toBe(EXIT.ok);
    expect(JSON.parse(fs.readFileSync(loopFile2, 'utf8')).open).toBeUndefined();

    const bodyFile2 = path.join(p2.repo.root, 'body-interactive-gate.md');
    fs.writeFileSync(bodyFile2, '## Summary\n\nVerified interactive gate acceptance.\n');
    const write2 = runBin(p2.repo, 'gstack-ship-receipt', ['write', '--pr', '42', '--base', 'main', '--session-kind', 'interactive', '--review-loop', '@' + loopFile2, '--body', bodyFile2]);
    expect(write2.status, write2.out + write2.err).toBe(EXIT.ok);
    const receipt2 = extractReceipt(write2.out).receipt;
    expect(receipt2).toBeTruthy();
    expect(receipt2!.review_loop).toMatchObject({ passes: 1 });
  }, 60_000);

  const classifyInRepo = (p: ParityRepo, finding: Record<string, unknown>, pass = 1) => {
    const f = path.join(p.repo.root, `classify-p${pass}.json`);
    fs.writeFileSync(f, JSON.stringify([finding]));
    const args = ['classify', '--base', 'main', '--pass', String(pass), '--policy', 'frozen', '--findings', f, '--json'];
    if (pass > 1) args.push('--range-base', p.c1);
    const res = runBin(p.repo, 'gstack-review-scope', args);
    expect(res.status, res.err).toBe(EXIT.ok);
    return JSON.parse(res.out).findings[0] as { blocking: boolean; scope: string };
  };

  test('Unified blocking parity (Category 1): authorized nonblocking notes stay visible without blocking across classify, review-read, plan, summary, and receipt', () => {
    for (const [label, finding] of [
      ['authorized nonblocking CRITICAL note', { fingerprint: 'src/app.ts:1:cat1-note', path: 'src/app.ts', line: 1, severity: 'CRITICAL', category: 'logic', blocking: false, action: 'noted', raised_by: 'specialist' }],
      ['authorized nonblocking CRITICAL note with stated Blocks:no', { fingerprint: 'src/app.ts:1:cat1-note-stated', path: 'src/app.ts', line: 1, severity: 'CRITICAL', category: 'logic', stated: { blocks: 'no' }, blocking: false, action: 'noted', raised_by: 'specialist' }],
    ] as const) {
      const p = setupRepo('unified-cat1-');
      expect(classifyInRepo(p, finding, 1), label + ': classify p1').toMatchObject({ blocking: false, scope: 'note' });
      const st1 = runBin(p.repo, 'gstack-review-log', ['--start', 'review']);
      expect(st1.status, st1.err).toBe(EXIT.ok);
      const lg1 = runBin(p.repo, 'gstack-review-log', [
        JSON.stringify({ skill: 'review', via: 'ship', pass: 1, status: 'issues_found', issues_found: 1, critical: 1, informational: 0, completed: true, converged: true, review_scope: 'frozen', timestamp: TS1, findings: [finding] }),
        '--finish', st1.out.trim(),
      ]);
      expect(lg1.status, lg1.err).toBe(EXIT.ok);
      const readRow = JSON.parse(runBin(p.repo, 'gstack-review-read', []).out.split('---CONFIG---')[0]!.trim().split('\n').at(-1)!);
      expect(readRow.review_freshness?.status, label + ': review-read').toBe('CURRENT');
      expect(readRow.nonblocking_notes, label + ': visible nonblocking_notes').toContain(`${finding.fingerprint} (CRITICAL, noted)`);
      const r = runFourSurfaces(p);
      expect(r.planNoRangeJson.next.step, label + ': plan').toBe('done');
      expect(r.scopeJson, label + ': scope summary').toMatchObject({ blocking_found: 0, noted: 1 });
      expect(r.scopeJson?.open, label + ': scope open').toBeUndefined();
      expect(r.writeReal.status, label + ': receipt write').toBe(EXIT.ok);
      expect(r.summaryAfterStop?.stops.at(-1)?.unresolved_blockers ?? [], label + ': stop blockers').toEqual([]);
    }
  }, 60_000);

  test('Unified blocking parity (Category 2): ordinary unresolved findings remain visible/open without blocking shipment across all CLI commands', () => {
    for (const sev of ['MEDIUM', 'HIGH'] as const) {
      const p = setupRepo(`unified-cat2-${sev.toLowerCase()}-`);
      const fp = `src/app.ts:1:cat2-${sev.toLowerCase()}`;
      const finding = { fingerprint: fp, path: 'src/app.ts', line: 1, severity: sev, category: 'logic', action: 'open', summary: 'Bounded reversible open finding' };
      expect(classifyInRepo(p, finding, 2), sev + ': classify p2').toMatchObject({ blocking: false, scope: 'note' });
      writeLog(p, [makeReviewRow(p, { status: 'issues_found', issues_found: 1, findings: [finding] })]);
      const readRow = JSON.parse(runBin(p.repo, 'gstack-review-read', []).out.split('---CONFIG---')[0]!.trim().split('\n').at(-1)!);
      expect(readRow.findings.some((f: any) => f.fingerprint === fp && f.action === 'open'), sev + ': stays visible open').toBe(true);
      const r = runFourSurfaces(p);
      expect(r.planNoRangeJson.next.step, sev + ': plan does not block').toBe('done');
      expect(r.scopeJson, sev + ': scope summary').toMatchObject({ blocking_found: 0 });
      expect(r.scopeJson?.open, sev + ': scope open').toBeUndefined();
      expect(r.writeReal.status, sev + ': receipt write succeeds').toBe(EXIT.ok);
      expect(r.summaryAfterStop?.stops.at(-1)?.unresolved_blockers ?? [], sev + ': stop blockers').toEqual([]);
    }
  }, 60_000);

  test('Unified blocking parity (Category 3): protected blockers, regressions, and reopened findings hard-block across classify and all 4 CLI surfaces even with Blocks:no', () => {
    const cases: Array<{ label: string; fp: string; finding: Record<string, unknown> }> = [
      { label: 'one_way data-loss CRITICAL with prose Blocks:no', fp: 'src/app.ts:1:cat3-oneway', finding: { fingerprint: 'src/app.ts:1:cat3-oneway', path: 'src/app.ts', line: 1, severity: 'CRITICAL', one_way: true, category: 'data-loss', stated: { blocks: 'no' }, action: 'open' } },
      { label: 'gate-tagged LOW with prose Blocks:no', fp: 'src/app.ts:1:cat3-gate', finding: { fingerprint: 'src/app.ts:1:cat3-gate', path: 'src/app.ts', line: 1, severity: 'LOW', gate: 'RH-15', gate_id: 'g-cat3', stated: { blocks: 'no' }, action: 'open' } },
      { label: 'reopened LOW with prose Blocks:no', fp: 'src/app.ts:1:cat3-reopen', finding: { fingerprint: 'src/app.ts:1:cat3-reopen', path: 'src/app.ts', line: 1, severity: 'LOW', reopened: true, stated: { blocks: 'no' } } },
      { label: 'regression MEDIUM with prose Blocks:no', fp: 'src/app.ts:1:cat3-reg', finding: { fingerprint: 'src/app.ts:1:cat3-reg', path: 'src/app.ts', line: 1, severity: 'MEDIUM', is_regression: true, stated: { blocks: 'no' } } },
    ];
    for (const tc of cases) {
      const p = setupRepo('unified-cat3-');
      expect(classifyInRepo(p, tc.finding, 1), tc.label + ': classify p1').toMatchObject({ blocking: true, scope: 'fix' });
      expect(classifyInRepo(p, tc.finding, 2), tc.label + ': classify p2').toMatchObject({ blocking: true, scope: 'fix' });
      writeLog(p, [makeReviewRow(p, { status: 'issues_found', issues_found: 1, findings: [tc.finding] })]);
      const readRow = JSON.parse(runBin(p.repo, 'gstack-review-read', []).out.split('---CONFIG---')[0]!.trim().split('\n').at(-1)!);
      expect(readRow.review_freshness?.status, tc.label + ': review-read').toBe('UNVERIFIED');
      const r = runFourSurfaces(p);
      expect(r.planNoRangeJson.next.step, tc.label + ': plan').toBe('stop');
      expect(r.planNoRangeJson.next.reason, tc.label + ': plan reason').toContain('OPEN_BLOCKERS_REMAIN');
      expect(r.scopeJson?.blocking_found, tc.label + ': scope blocking_found').toBeGreaterThanOrEqual(1);
      const openIds = (r.scopeJson?.open ?? []).map((x: any) => (typeof x === 'string' ? x : x.fingerprint ?? x.id));
      expect(openIds, tc.label + ': scope open[]').toContain(tc.fp);
      expect(r.writeReal.status, tc.label + ': receipt write real').toBe(EXIT.refused);
      expect(r.writeForged.status, tc.label + ': receipt write forged').toBe(EXIT.refused);
      expect(r.writeForged.err, tc.label + ': RECEIPT_BLOCKER_OPEN').toContain('RECEIPT_BLOCKER_OPEN');
      expect(r.summaryAfterStop?.stops.at(-1)?.unresolved_blockers, tc.label + ': stop blockers').toContain(tc.fp);
    }
  }, 90_000);

  test('Unified blocking parity (Category 4): missing or contradictory disposition evidence agrees across classify and all 4 CLI surfaces', () => {
    const cases: Array<{ label: string; fp: string; finding: Record<string, unknown>; checkOpenInSummary: boolean }> = [
      { label: 'bare CRITICAL with unilateral prose Blocks:no (no authorization)', fp: 'src/app.ts:1:cat4-bare', finding: { fingerprint: 'src/app.ts:1:cat4-bare', path: 'src/app.ts', line: 1, severity: 'CRITICAL', category: 'logic', stated: { blocks: 'no' } }, checkOpenInSummary: false },
      { label: 'open CRITICAL with unilateral prose Blocks:no', fp: 'src/app.ts:1:cat4-open', finding: { fingerprint: 'src/app.ts:1:cat4-open', path: 'src/app.ts', line: 1, severity: 'CRITICAL', category: 'logic', stated: { blocks: 'no' }, action: 'open' }, checkOpenInSummary: true },
      { label: 'in-diff deferred CRITICAL with blocking:false and prose Blocks:no', fp: 'src/app.ts:1:cat4-def', finding: { fingerprint: 'src/app.ts:1:cat4-def', path: 'src/app.ts', line: 1, severity: 'CRITICAL', category: 'logic', stated: { blocks: 'no' }, blocking: false, action: 'deferred' }, checkOpenInSummary: true },
    ];
    for (const tc of cases) {
      const p = setupRepo('unified-cat4-');
      expect(classifyInRepo(p, tc.finding, 1), tc.label + ': classify p1').toMatchObject({ blocking: true, scope: 'fix' });
      expect(classifyInRepo(p, tc.finding, 2), tc.label + ': classify p2').toMatchObject({ blocking: true, scope: 'fix' });
      writeLog(p, [makeReviewRow(p, { status: 'issues_found', issues_found: 1, findings: [tc.finding] })]);
      const readRow = JSON.parse(runBin(p.repo, 'gstack-review-read', []).out.split('---CONFIG---')[0]!.trim().split('\n').at(-1)!);
      expect(readRow.review_freshness?.status, tc.label + ': review-read').toBe('UNVERIFIED');
      const r = runFourSurfaces(p);
      expect(r.planNoRangeJson.next.step, tc.label + ': plan').toBe('stop');
      expect(r.planNoRangeJson.next.reason, tc.label + ': plan reason').toContain('OPEN_BLOCKERS_REMAIN');
      expect(r.scopeJson?.blocking_found, tc.label + ': scope blocking_found').toBeGreaterThanOrEqual(1);
      if (tc.checkOpenInSummary) {
        const openIds = (r.scopeJson?.open ?? []).map((x: any) => (typeof x === 'string' ? x : x.fingerprint ?? x.id));
        expect(openIds, tc.label + ': scope open[]').toContain(tc.fp);
      } else {
        expect(r.scopeJson?.unrecorded, tc.label + ': scope unrecorded').toBeGreaterThanOrEqual(1);
      }
      expect(r.writeReal.status, tc.label + ': receipt write real').toBe(EXIT.refused);
      expect(r.writeForged.status, tc.label + ': receipt write forged').toBe(EXIT.refused);
      expect(r.writeForged.err, tc.label + ': RECEIPT_BLOCKER_OPEN').toContain('RECEIPT_BLOCKER_OPEN');
      expect(r.summaryAfterStop?.stops.at(-1)?.unresolved_blockers, tc.label + ': stop blockers').toContain(tc.fp);
    }
  }, 90_000);
});
