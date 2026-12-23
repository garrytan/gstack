import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { cleanup, FAST_ROLES, makeMultiPassRepo, readJson, writeJson, type FixtureRepo } from './helpers/review-exact-head-fixture';
import { saveReaderAnswers } from './helpers/reviewer-answer';

setDefaultTimeout(120_000);

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

describe.skipIf(process.platform === 'win32')('verified exact-head full-pass auto-clearing (CLI e2e)', () => {
  test('split layout: clears 20 prior-pass unrecorded blockers on derived-findings 3-pass run without synthetic rows or trailers, and collapses consistent duplicate clean pass rows', () => {
    const f = makeMultiPassRepo('feat-derived-three-pass', repos);

    f.dispatchPass({
      passNum: 1,
      layout: 'split',
      blockersByRole: { 'red-team': 11, 'voices:outside-voice': 3 },
      logMode: 'derived',
      converged: false,
      commitFixBeforeFinish: {
        file: 'worker.ts',
        content: 'export function run(n: number) {\n  return Math.max(0, n + 1);\n}\n',
        message: 'fix pass 1 blockers\n\nReview-Finding: p1/red-team#1 reader=red-team',
      },
    });

    f.dispatchPass({
      passNum: 2,
      layout: 'split',
      blockersByRole: { 'red-team': 5, 'voices:outside-voice': 2 },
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
      infoByRole: { 'red-team': 11 },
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
        { ledger_id: 'p1/red-team#1', severity: 'CRITICAL', blocking: true, action: 'fixed', raised_by: 'red-team' },
        { ledger_id: 'p3/red-team#1', severity: 'LOW', blocking: false, action: 'noted', raised_by: 'red-team' },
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
      'Review-Finding: p1/red-team#1 reader=red-team',
      'Review-Finding: p1/red-team#2 reader=red-team',
      'Review-Finding: p1/red-team#3 reader=red-team',
      'Review-Finding: p1/red-team#4 reader=red-team',
      'Review-Finding: p1/red-team#5 reader=red-team',
    ].join('\n');
    f.dispatchPass({
      passNum: 1,
      layout: 'split',
      blockersByRole: { 'red-team': 10, 'voices:outside-voice': 4 },
      logMode: 'derived',
      converged: false,
      commitFixBeforeFinish: {
        file: 'worker.ts',
        content: 'export function run(n: number) {\n  return n > 0 ? n : 0;\n}\n',
        message: `fix pass 1\n\n${trailers1}`,
      },
    });

    const trailers2 = [
      'Review-Finding: p2/red-team#1 reader=red-team',
      'Review-Finding: p2/red-team#2 reader=red-team',
      'Review-Finding: p2-voices/outside-voice#1 reader=outside-voice',
    ].join('\n');
    f.dispatchPass({
      passNum: 2,
      layout: 'split',
      blockersByRole: { 'red-team': 5, 'voices:outside-voice': 2 },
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
      infoByRole: { 'red-team': 2 },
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
      blockersByRole: { 'red-team': 3 },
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

  test('a blocker from a removed reader that an older gstack recorded still counts, and blocks the receipt until it is answered', () => {
    const f = makeMultiPassRepo('feat-removed-reader-blocker', repos);
    const pass = f.dispatchPass({ passNum: 1, blockersByRole: { 'red-team': 1 }, logMode: 'skip-log' });
    const older = (text: string) => text.replaceAll('red-team', 'specialist-batched');
    fs.writeFileSync(path.join(pass.primaryDir, 'specialist-batched.md'), older(fs.readFileSync(path.join(pass.primaryDir, 'red-team.md'), 'utf8')));
    for (const name of ['review-ledger.jsonl', 'merged.jsonl', 'judged.jsonl']) {
      const file = path.join(pass.primaryDir, name);
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(l => l && !['judged', 'judge'].includes(JSON.parse(l).event));
      fs.writeFileSync(file, lines.flatMap(l => (l.includes('red-team') ? [l, older(l)] : [l])).join('\n') + '\n');
    }
    const manifest = path.join(pass.primaryDir, 'pass-manifest.json');
    const m = readJson(manifest);
    m.readers.unshift({ ...JSON.parse(older(JSON.stringify(m.readers.find((r: { role: string }) => r.role === 'red-team')))), stage: 'specialists' });
    writeJson(manifest, m);
    f.ok('review-dispatch', 'judge', '--ledger', m.ledger, '--merged', m.merged, '--judged', pass.judged);
    const found = (raised_by: string, action: string) => ({ ledger_id: `p1/${raised_by}#1`, fingerprint: `worker.ts:1:${raised_by}`, severity: 'CRITICAL', blocking: true, action, raised_by });
    const token = f.ok('review-log', '--start', 'review');
    f.ok('review-log', '--finish', token, JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false, status: 'issues_found', outside_voice: 'anthropic/claude-opus-5-5',
      findings: [found('red-team', 'fixed'), found('specialist-batched', 'open')],
    }));

    const open = () => (JSON.parse(f.summarize().out).open ?? []).map((o: { id: string }) => o.id);
    const write = () => {
      const body = path.join(f.root, 'body.md');
      fs.writeFileSync(body, '## Summary\n\nRemoved reader.\n');
      return f.call('ship-receipt', 'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--review-loop', JSON.stringify({ passes: 1, blocking_found: 2, deferred: 0, rounds: 1 }), '--body', body);
    };
    expect(open()).toEqual(['p1/specialist-batched#1']);
    const refused = write();
    expect(refused.status, refused.err).toBe(EXIT.refused);
    expect(refused.err).toContain('RECEIPT_BLOCKER_OPEN');

    f.commitChange('worker.ts', 'export function run(n: number) {\n  return Math.max(0, n);\n}\n', 'fix pass 1 blocker');
    f.dispatchPass({ passNum: 2, logMode: 'clean-inline', converged: true, extraInlineFindings: [found('specialist-batched', 'fixed')] });
    const both = ['worker.ts:1:red-team', 'worker.ts:1:specialist-batched'];
    expect(open()).toEqual(both);
    saveReaderAnswers({ work: f.work, state: f.repo.home }, both);
    expect(open()).toEqual([]);
    const written = write();
    expect(written.status, written.err).toBe(EXIT.ok);
  });

  test('an unlogged blocker from a removed reader blocks until it is logged as answered, without running that reader again', () => {
    const f = makeMultiPassRepo('feat-removed-reader-unlogged', repos);
    const pass = f.dispatchPass({ passNum: 1, blockersByRole: { 'red-team': 1 }, logMode: 'skip-log' });
    const older = (text: string) => text.replaceAll('red-team', 'specialist-batched');
    fs.writeFileSync(path.join(pass.primaryDir, 'specialist-batched.md'), older(fs.readFileSync(path.join(pass.primaryDir, 'red-team.md'), 'utf8')));
    for (const name of ['review-ledger.jsonl', 'merged.jsonl', 'judged.jsonl']) {
      const file = path.join(pass.primaryDir, name);
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(l => l && !['judged', 'judge'].includes(JSON.parse(l).event));
      fs.writeFileSync(file, lines.flatMap(l => (l.includes('red-team') ? [l, older(l)] : [l])).join('\n') + '\n');
    }
    const manifest = path.join(pass.primaryDir, 'pass-manifest.json');
    const m = readJson(manifest);
    m.readers.unshift({ ...JSON.parse(older(JSON.stringify(m.readers.find((r: { role: string }) => r.role === 'red-team')))), stage: 'specialists', checklists: ['security', 'reliability'] });
    writeJson(manifest, m);
    f.ok('review-dispatch', 'judge', '--ledger', m.ledger, '--merged', m.merged, '--judged', pass.judged);
    f.ok('review-log', '--finish', f.ok('review-log', '--start', 'review'), JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false, status: 'issues_found', outside_voice: 'anthropic/claude-opus-5-5',
      findings: [{ ledger_id: 'p1/red-team#1', fingerprint: 'worker.ts:1:red-team', severity: 'CRITICAL', blocking: true, action: 'fixed', raised_by: 'red-team' }],
    }));
    const unrecorded = () => { const r = f.summarize(); return [r.err.includes('REVIEW_UNRECORDED_BLOCKERS'), JSON.parse(r.out || '{}').unrecorded]; };
    expect(unrecorded()).toEqual([true, 1]);
    f.commitChange('worker.ts', 'export function run(n: number) {\n  return Math.max(0, n);\n}\n', 'fix pass 1 blocker');
    f.dispatchPass({ passNum: 2, logMode: 'clean-inline', converged: true });
    expect(unrecorded()).toEqual([true, 1]);
    f.ok('review-log', '--finish', f.ok('review-log', '--start', 'review'), JSON.stringify({
      skill: 'review', via: 'ship', pass: 2, review_scope: 'all', completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0, outside_voice: 'anthropic/claude-opus-5-5',
      findings: [{ ledger_id: 'p1/specialist-batched#1', fingerprint: 'worker.ts:1:specialist-batched', severity: 'CRITICAL', blocking: true, action: 'fixed', raised_by: 'specialist-batched' }],
    }));
    expect(unrecorded()).toEqual([false, undefined]);
    expect(f.summarize().status).toBe(0);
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
