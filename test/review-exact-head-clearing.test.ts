import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import { EXIT } from '../lib/headless-artifacts';
import { cleanup, FAST_ROLES, makeMultiPassRepo, type FixtureRepo } from './helpers/review-exact-head-fixture';

setDefaultTimeout(120_000);

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

describe.skipIf(process.platform === 'win32')('verified exact-head full-pass auto-clearing (CLI e2e)', () => {
  test('split layout: clears 20 prior-pass unrecorded blockers on derived-findings 3-pass run without synthetic rows or trailers, and collapses consistent duplicate clean pass rows', () => {
    const f = makeMultiPassRepo('feat-derived-three-pass', repos);

    f.dispatchPass({
      passNum: 1,
      layout: 'split',
      blockersByRole: { 'specialist-batched': 6, 'red-team': 3, targeted: 2, 'voices:adversarial-native': 2, 'voices:outside-voice': 1 },
      logMode: 'derived',
      converged: false,
      commitFixBeforeFinish: {
        file: 'worker.ts',
        content: 'export function run(n: number) {\n  return Math.max(0, n + 1);\n}\n',
        message: 'fix pass 1 blockers\n\nReview-Finding: p1/specialist-batched#1 reader=specialist-batched',
      },
    });

    f.dispatchPass({
      passNum: 2,
      layout: 'split',
      blockersByRole: { 'specialist-batched': 3, 'red-team': 2, 'voices:adversarial-native': 1, 'voices:outside-voice': 1 },
      logMode: 'derived',
      converged: false,
      commitFixBeforeFinish: {
        file: 'worker.ts',
        content: 'export function run(n: number) {\n  if (!Number.isFinite(n)) return 0;\n  return Math.max(0, n + 1);\n}\n',
        message: 'fix pass 2 blockers',
      },
    });

    f.dispatchPass({
      passNum: 3,
      layout: 'split',
      infoByRole: { 'specialist-batched': 6, 'red-team': 5 },
      logMode: 'derived',
      converged: true,
    });

    const logBefore = fs.readFileSync(f.log, 'utf8');
    const headBefore = f.git('rev-parse', 'HEAD');
    const res = f.summarize();
    expect(res.status, res.err).toBe(EXIT.ok);
    expect(res.err).toContain('REVIEW_ELIGIBILITY: mode=strict');
    const out = JSON.parse(res.out);
    expect(out.passes).toBe(3);
    expect(out.blocking_found).toBe(22);
    expect(out.fixed).toBe(22);
    expect(out.unrecorded).toBeUndefined();
    expect(out.refusal).toBeUndefined();
    expect(fs.readFileSync(f.log, 'utf8')).toBe(logBefore);
    expect(f.git('rev-parse', 'HEAD')).toBe(headBefore);

    const dupStart = f.ok('review-log', '--start', 'review');
    f.ok('review-log', '--finish', dupStart, JSON.stringify({
      skill: 'review',
      via: 'ship',
      pass: 3,
      review_scope: 'all',
      completed: true,
      converged: true,
      status: 'clean',
      findings: [
        { ledger_id: 'p1/specialist-batched#1', severity: 'CRITICAL', blocking: true, action: 'fixed', raised_by: 'specialist-batched' },
        { ledger_id: 'p3/specialist-batched#1', severity: 'LOW', blocking: false, action: 'noted', raised_by: 'specialist-batched' },
      ],
    }));
    const dupRes = f.summarize();
    expect(dupRes.status, dupRes.err).toBe(EXIT.ok);
    expect(dupRes.err).toContain('REVIEW_ELIGIBILITY: mode=strict');
    expect(JSON.parse(dupRes.out).passes).toBe(3);
    expect(JSON.parse(dupRes.out).unrecorded).toBeUndefined();
  });

  test('split layout: clears remaining 13 prior-pass blockers when 8 already have Review-Finding trailers', () => {
    const f = makeMultiPassRepo('feat-partial-trailers', repos);

    const trailers1 = [
      'Review-Finding: p1/specialist-batched#1 reader=specialist-batched',
      'Review-Finding: p1/specialist-batched#2 reader=specialist-batched',
      'Review-Finding: p1/specialist-batched#3 reader=specialist-batched',
      'Review-Finding: p1/red-team#1 reader=red-team',
      'Review-Finding: p1/red-team#2 reader=red-team',
    ].join('\n');
    f.dispatchPass({
      passNum: 1,
      layout: 'split',
      blockersByRole: { 'specialist-batched': 5, 'red-team': 3, targeted: 2, 'voices:adversarial-native': 2, 'voices:outside-voice': 2 },
      logMode: 'derived',
      converged: false,
      commitFixBeforeFinish: {
        file: 'worker.ts',
        content: 'export function run(n: number) {\n  return n > 0 ? n : 0;\n}\n',
        message: `fix pass 1\n\n${trailers1}`,
      },
    });

    const trailers2 = [
      'Review-Finding: p2/specialist-batched#1 reader=specialist-batched',
      'Review-Finding: p2/red-team#1 reader=red-team',
      'Review-Finding: p2-voices/outside-voice#1 reader=outside-voice',
    ].join('\n');
    f.dispatchPass({
      passNum: 2,
      layout: 'split',
      blockersByRole: { 'specialist-batched': 3, 'red-team': 2, 'voices:adversarial-native': 1, 'voices:outside-voice': 1 },
      logMode: 'derived',
      converged: false,
      commitFixBeforeFinish: {
        file: 'worker.ts',
        content: 'export function run(n: number) {\n  return Number.isFinite(n) && n > 0 ? n : 0;\n}\n',
        message: `fix pass 2\n\n${trailers2}`,
      },
    });

    f.dispatchPass({
      passNum: 3,
      layout: 'split',
      infoByRole: { 'specialist-batched': 2 },
      logMode: 'derived',
      converged: true,
    });

    const res = f.summarize();
    expect(res.status, res.err).toBe(EXIT.ok);
    expect(res.err).toContain('REVIEW_ELIGIBILITY: mode=strict');
    const out = JSON.parse(res.out);
    expect(out.blocking_found).toBe(22);
    expect(out.fixed).toBe(22);
    expect(out.unrecorded).toBeUndefined();
  });

  test('substantive partial fix still fails closed when latest pass retains an open blocking finding', () => {
    const f = makeMultiPassRepo('feat-partial-fix-red', repos);

    f.dispatchPass({
      passNum: 1,
      roles: FAST_ROLES,
      blockersByRole: { 'specialist-batched': 2, 'red-team': 1 },
      logMode: 'derived',
      converged: false,
      commitFixBeforeFinish: {
        file: 'worker.ts',
        content: 'export function run(n: number) {\n  return Math.max(0, n);\n}\n',
        message: 'partial fix for pass 1',
      },
    });

    f.dispatchPass({
      passNum: 2,
      roles: FAST_ROLES,
      blockersByRole: { 'red-team': 1 },
      logMode: 'derived',
      converged: false,
    });

    const res = f.summarize();
    expect(res.status).toBe(EXIT.refused);
    expect(res.err).toContain('REVIEW_UNRECORDED_BLOCKERS');
    const out = JSON.parse(res.out);
    expect(out.unrecorded).toBe(5);
  });

  test('docs-only --findings derived pass clears when every cited doc file is edited (no phantom pathless blocker)', () => {
    const f = makeMultiPassRepo('feat-docs-derived-clear', repos);
    f.commitChange('docs/guide.md', '# Guide\nv1\n', 'add guide doc');

    f.dispatchPass({
      passNum: 1,
      roles: FAST_ROLES,
      findingFile: 'docs/guide.md',
      blockersByRole: { 'red-team': 1 },
      logMode: 'derived',
      converged: false,
      commitFixBeforeFinish: {
        file: 'docs/guide.md',
        content: '# Guide\nv2 fixed accuracy\n',
        message: 'fix docs/guide.md blocker',
      },
    });

    f.dispatchPass({
      passNum: 2,
      roles: FAST_ROLES,
      logMode: 'derived',
      converged: true,
    });

    const res = f.summarize();
    expect(res.status, res.err).toBe(EXIT.ok);
    expect(res.err).toContain('REVIEW_ELIGIBILITY: mode=strict');
    const out = JSON.parse(res.out);
    expect(out.blocking_found).toBe(2);
    expect(out.fixed).toBe(2);
    expect(out.unrecorded).toBeUndefined();

    // Negative control: editing a different doc file (docs/other.md) does not clear a blocker on docs/guide.md
    const neg = makeMultiPassRepo('feat-docs-wrong-file', repos);
    neg.commitChange('docs/guide.md', '# Guide\nv1\n', 'add guide doc');
    neg.dispatchPass({
      passNum: 1,
      roles: FAST_ROLES,
      findingFile: 'docs/guide.md',
      blockersByRole: { 'red-team': 1 },
      logMode: 'derived',
      converged: false,
      commitFixBeforeFinish: {
        file: 'docs/other.md',
        content: '# Other\nunrelated doc\n',
        message: 'edit unrelated doc only',
      },
    });
    neg.dispatchPass({
      passNum: 2,
      roles: FAST_ROLES,
      logMode: 'derived',
      converged: true,
    });
    const negRes = neg.summarize();
    expect(negRes.status).toBe(EXIT.refused);
    expect(negRes.err).toContain('REVIEW_UNRECORDED_BLOCKERS');
  });
});
