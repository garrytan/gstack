import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promptHash } from '../lib/review-brief-check';
import {
  appendEvent,
  classifyLedgerEvents,
  collect,
  readLedger,
  recordJudgment,
  recordSent,
  verify,
  type LedgerEvent,
} from '../lib/review-ledger';

const T1 = '1111111111111111111111111111111111111111';
const T2 = '2222222222222222222222222222222222222222';
const REPO_DIR = '/tmp/ledger-episodes-repo';
const full = (tree: string) => `${tree} ${REPO_DIR}`;

function rs(reader: string, sha: string, tree = T1, extra: Record<string, unknown> = {}): LedgerEvent[] {
  return [
    { event: 'rendered', reader, sha256: sha, tree: full(tree), file: '/nonexistent/brief.md', ...extra },
    { event: 'sent', reader, sha256: sha },
  ];
}

function cleanOut(reader: string, tree = T1, extra: Record<string, unknown> = {}): LedgerEvent {
  return {
    event: 'output',
    reader,
    sha256: 'out-sha',
    file: '/nonexistent/output.txt',
    merged: '/nonexistent/merged.jsonl',
    review: true,
    tree: full(tree),
    reported_tree: full(tree),
    tree_ok: true,
    ids: [],
    ...extra,
  };
}

describe('classifyLedgerEvents pure episode and supersession classifier', () => {
  test('operates purely on in-memory events with zero filesystem reads', () => {
    const events: LedgerEvent[] = [
      ...rs('outside-voice', 'sha-1', T1, { at: '2026-12-17T10:00:00Z' }),
      {
        event: 'output',
        reader: 'outside-voice',
        file: '/nonexistent/unavail.txt',
        merged: '/nonexistent/merged.jsonl',
        review: false,
        unavailable: 'timeout',
        ids: [],
      },
      ...rs('outside-voice/opus', 'sha-2', T1, { retry_of: 'outside-voice', at: '2026-12-17T10:01:00Z' }),
      cleanOut('outside-voice/opus', T1),
    ];
    const res = classifyLedgerEvents(events);
    expect(res.episodes).toHaveLength(2);
    expect(res.episodes[0]).toMatchObject({ reader: 'outside-voice', clean: false, unavailable: true, retriedClean: true });
    expect(res.episodes[1]).toMatchObject({ reader: 'outside-voice/opus', clean: true, collected: true, retryOf: 'outside-voice' });
    expect(res.outputs.get(2)).toMatchObject({ kind: 'superseded_unavailable', cyberPolicy: false, renderAtIso: '2026-12-17T10:00:00Z' });
    expect(res.outputs.get(5)).toMatchObject({ kind: 'reviewed', renderAtIso: '2026-12-17T10:01:00Z' });
  });

  test('classifies every supersession, retry-chain, quarantine, voided, and fail-closed invalid output kind', () => {
    // 1. Multi-hop retry_of chain supersedes cyber_policy_refused on matching tree and same slice
    const multiHop = classifyLedgerEvents([
      ...rs('outside-voice#1/2', 'sha-1', T1),
      { event: 'output', reader: 'outside-voice#1/2', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
      ...rs('outside-voice/a#1/2', 'sha-2', T1, { retry_of: 'outside-voice#1/2' }),
      { event: 'output', reader: 'outside-voice/a#1/2', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
      ...rs('outside-voice/b#1/2', 'sha-3', T1, { retry_of: 'outside-voice/a#1/2' }),
      cleanOut('outside-voice/b#1/2', T1),
    ]);
    expect(multiHop.outputs.get(2)?.kind).toBe('superseded_refusal');
    expect(multiHop.outputs.get(5)?.kind).toBe('superseded_refusal');
    expect(multiHop.outputs.get(8)?.kind).toBe('reviewed');
    expect(multiHop.episodes[0]?.refusalRetried).toBe(true);
    expect(multiHop.episodes[1]?.refusalRetried).toBe(true);

    // 2. Cyclic retry_of chain terminates safely without superseding
    const cycle = classifyLedgerEvents([
      ...rs('outside-voice/a', 'sha-1', T1, { retry_of: 'outside-voice/b' }),
      { event: 'output', reader: 'outside-voice/a', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
      ...rs('outside-voice/b', 'sha-2', T1, { retry_of: 'outside-voice/a' }),
      { event: 'output', reader: 'outside-voice/b', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
    ]);
    expect(cycle.outputs.get(2)?.kind).toBe('refusal');
    expect(cycle.outputs.get(5)?.kind).toBe('refusal');

    // 3. Incompatible tree or mismatched slice blocks retry_of supersession
    const wrongTree = classifyLedgerEvents([
      ...rs('outside-voice', 'sha-1', T1),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
      ...rs('outside-voice/opus', 'sha-2', T2, { retry_of: 'outside-voice' }),
      cleanOut('outside-voice/opus', T2),
    ]);
    expect(wrongTree.outputs.get(2)?.kind).toBe('refusal');

    const wrongSlice = classifyLedgerEvents([
      ...rs('outside-voice#1/2', 'sha-1', T1),
      { event: 'output', reader: 'outside-voice#1/2', review: false, unavailable: 'timeout', ids: [] },
      ...rs('outside-voice/opus#2/2', 'sha-2', T1),
      cleanOut('outside-voice/opus#2/2', T1),
    ]);
    expect(wrongSlice.outputs.get(2)?.kind).toBe('unavailable');

    // 4. Same-family outside-voice output is never clean and never supersedes prior unavailable
    const sameFam = classifyLedgerEvents([
      ...rs('outside-voice', 'sha-1', T1),
      { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
      ...rs('outside-voice/same', 'sha-2', T1, { retry_of: 'outside-voice' }),
      cleanOut('outside-voice/same', T1, { outside: { provider: 'google', model: 'gemini', family: 'google', native_family: 'google' } }),
    ]);
    expect(sameFam.episodes[1]?.clean).toBe(false);
    expect(sameFam.outputs.get(2)?.kind).toBe('unavailable');
    expect(sameFam.outputs.get(5)?.kind).toBe('invalid');

    // 5. Same-episode verbatim resend voids replaced non-review; without verbatim resend it stays invalid
    const voided = classifyLedgerEvents([
      ...rs('red-team', 'sha-1', T1),
      { event: 'output', reader: 'red-team', review: false, tree: full(T1), reported_tree: full(T2), tree_ok: false, ids: [] },
      { event: 'sent', reader: 'red-team', sha256: 'sha-1' },
      cleanOut('red-team', T1),
    ]);
    expect(voided.outputs.get(2)?.kind).toBe('voided_replaced');
    expect(voided.outputs.get(4)?.kind).toBe('reviewed');

    const noResend = classifyLedgerEvents([
      ...rs('red-team', 'sha-1', T1),
      { event: 'output', reader: 'red-team', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', ids: [] },
      cleanOut('red-team', T1),
    ]);
    expect(noResend.outputs.get(2)?.kind).toBe('refusal');

    // 6. Quarantined outputs distinguish superseded_quarantined vs active quarantined
    const qSup = classifyLedgerEvents([
      ...rs('outside-voice', 'sha-1', T1),
      { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
      { event: 'quarantined', reader: 'outside-voice', ids: [] },
      ...rs('outside-voice', 'sha-2', T1),
      cleanOut('outside-voice', T1),
    ]);
    expect(qSup.outputs.get(2)?.kind).toBe('superseded_quarantined');
    expect(qSup.outputs.get(6)?.kind).toBe('reviewed');

    const qActive = classifyLedgerEvents([
      ...rs('outside-voice', 'sha-1', T1),
      { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
      { event: 'quarantined', reader: 'outside-voice', ids: [] },
    ]);
    expect(qActive.outputs.get(2)?.kind).toBe('quarantined');

    // 7. Malformed outputs (unrendered, wrong send, whitespace unavailable, non-array ids, review=true + unavailable) stay invalid
    const invalidCases: LedgerEvent[][] = [
      [{ event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }],
      [
        { event: 'rendered', reader: 'outside-voice', sha256: 'sha-1', tree: full(T1) },
        { event: 'sent', reader: 'outside-voice', sha256: 'sha-wrong' },
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
      ],
      [...rs('outside-voice', 'sha-1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: '   ', ids: [] }],
      [...rs('outside-voice', 'sha-1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: 'bad' }],
      [...rs('outside-voice', 'sha-1', T1), { event: 'output', reader: 'outside-voice', review: true, unavailable: 'timeout', ids: [] }],
    ];
    for (const evs of invalidCases) {
      const cls = classifyLedgerEvents(evs);
      const outIdx = evs.findIndex(e => e.event === 'output');
      expect(cls.outputs.get(outIdx)?.kind).toBe('invalid');
    }
  });

  test('matches verify() episode and output classifications across real collected ledgers', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-ledger-episodes-'));
    try {
      const mkScenario = (name: string) => {
        const dir = path.join(tmp, name);
        fs.mkdirSync(dir, { recursive: true });
        return {
          dir,
          ledger: path.join(dir, 'review-ledger.jsonl'),
          merged: path.join(dir, 'merged.jsonl'),
          render: (reader: string, prompt: string, extra: Record<string, unknown> = {}) => {
            const file = path.join(dir, `${reader.replace(/[^a-z0-9-]/gi, '_')}-${Math.random().toString(36).slice(2, 7)}.md`);
            fs.writeFileSync(file, prompt);
            const sha = promptHash(prompt);
            appendEvent(path.join(dir, 'review-ledger.jsonl'), { event: 'rendered', reader, sha256: sha, file, tree: full(T1), ...extra });
            return { file, sha };
          },
          writeOut: (label: string, text: string) => {
            const f = path.join(dir, `${label}.txt`);
            fs.writeFileSync(f, text);
            return f;
          },
        };
      };

      // Scenario A: cyber_policy_refused superseded by cross-provider retry -> verify clean + VOIDED replaced_by_retry + SUPERSEDED brief
      {
        const s = mkScenario('cyber-retry');
        const b1 = s.render('outside-voice', 'brief-1');
        recordSent(s.ledger, 'outside-voice', fs.readFileSync(b1.file, 'utf8'));
        const refText = 'I cannot review this request because it conflicts with cyber_policy restrictions.';
        const refFile = s.writeOut('ref', refText);
        collect(s.ledger, 'outside-voice', refText, s.merged, refFile, undefined, undefined, true, { provider: 'openai', model: 'gpt-5', family: 'openai', native_family: 'google' });
        const b2 = s.render('outside-voice/opus', 'brief-2', { retry_of: 'outside-voice' });
        recordSent(s.ledger, 'outside-voice/opus', fs.readFileSync(b2.file, 'utf8'));
        const okText = `REVIEWED_TREE: ${full(T1)}\nRecommendation: APPROVE\n`;
        const okFile = s.writeOut('ok', okText);
        collect(s.ledger, 'outside-voice/opus', okText, s.merged, okFile, undefined, { expected: full(T1), reported: full(T1), ok: true, moved: false }, true, { provider: 'anthropic', model: 'claude-opus-5-5', family: 'anthropic', native_family: 'google' });
        const judged = path.join(s.dir, 'judged.jsonl'); fs.writeFileSync(judged, '');
        recordJudgment(s.ledger, [], [], judged, s.merged);

        const v = verify(s.ledger);
        const cls = classifyLedgerEvents(readLedger(s.ledger));
        expect(v.clean).toBe(true);
        expect(v.rows.find(r => r.kind === 'BRIEF' && r.reader === 'outside-voice')?.status).toBe('SUPERSEDED');
        expect(v.rows.find(r => r.kind === 'OUTPUT' && r.reader === 'outside-voice')?.status).toBe('VOIDED');
        expect(cls.episodes[0]?.refusalRetried).toBe(true);
        expect(cls.episodes[1]?.clean).toBe(true);
        const kinds = [...cls.outputs.values()].map(o => o.kind);
        expect(kinds).toEqual(['superseded_refusal', 'reviewed']);
      }

      // Scenario B: same-episode verbatim resend replaces non-review -> verify clean + VOIDED replaced_by_a_review
      {
        const s = mkScenario('voided-resend');
        const b1 = s.render('red-team', 'rt-brief');
        recordSent(s.ledger, 'red-team', fs.readFileSync(b1.file, 'utf8'));
        const badText = `REVIEWED_TREE: ${full(T2)}\nNO FINDINGS\n`;
        collect(s.ledger, 'red-team', badText, s.merged, s.writeOut('bad', badText), undefined, { expected: full(T1), reported: full(T2), ok: false, moved: false });
        recordSent(s.ledger, 'red-team', fs.readFileSync(b1.file, 'utf8'));
        const goodText = `REVIEWED_TREE: ${full(T1)}\nNO FINDINGS\n`;
        collect(s.ledger, 'red-team', goodText, s.merged, s.writeOut('good', goodText), undefined, { expected: full(T1), reported: full(T1), ok: true, moved: false });
        const judged = path.join(s.dir, 'judged.jsonl'); fs.writeFileSync(judged, '');
        recordJudgment(s.ledger, [], [], judged, s.merged);

        const v = verify(s.ledger);
        const cls = classifyLedgerEvents(readLedger(s.ledger));
        expect(v.clean).toBe(true);
        expect(v.rows.filter(r => r.kind === 'OUTPUT').map(r => r.status)).toEqual(['VOIDED', 'MATCH']);
        expect([...cls.outputs.values()].map(o => o.kind)).toEqual(['voided_replaced', 'reviewed']);
      }

      // Scenario C: quarantined episode followed by clean same-reader render -> verify SUPERSEDED + MATCH
      {
        const s = mkScenario('quarantine-recovery');
        const b1 = s.render('outside-voice', 'ov-1');
        recordSent(s.ledger, 'outside-voice', fs.readFileSync(b1.file, 'utf8'));
        const uText = 'provider timed out';
        collect(s.ledger, 'outside-voice', uText, s.merged, s.writeOut('u1', uText), 'timeout', undefined, true, { provider: 'openai', model: 'gpt-5', family: 'openai', native_family: 'google' });
        appendEvent(s.ledger, { event: 'quarantined', reader: 'outside-voice', ids: [] });
        const b2 = s.render('outside-voice', 'ov-2');
        recordSent(s.ledger, 'outside-voice', fs.readFileSync(b2.file, 'utf8'));
        const okText = `REVIEWED_TREE: ${full(T1)}\nRecommendation: APPROVE\n`;
        collect(s.ledger, 'outside-voice', okText, s.merged, s.writeOut('ok2', okText), undefined, { expected: full(T1), reported: full(T1), ok: true, moved: false }, true, { provider: 'anthropic', model: 'claude-opus-5-5', family: 'anthropic', native_family: 'google' });
        const judged = path.join(s.dir, 'judged.jsonl'); fs.writeFileSync(judged, '');
        recordJudgment(s.ledger, [], [], judged, s.merged);

        const v = verify(s.ledger);
        const cls = classifyLedgerEvents(readLedger(s.ledger));
        expect(v.clean).toBe(true);
        expect(v.rows.filter(r => r.kind === 'OUTPUT').map(r => r.status)).toEqual(['SUPERSEDED', 'MATCH']);
        expect([...cls.outputs.values()].map(o => o.kind)).toEqual(['superseded_quarantined', 'reviewed']);
      }

      // Scenario D: same-family outside-voice retry never supersedes cyber_policy_refused in verify() or classifyLedgerEvents()
      {
        const s = mkScenario('same-family-no-supersede');
        const b1 = s.render('outside-voice', 'ov-sf-1');
        recordSent(s.ledger, 'outside-voice', fs.readFileSync(b1.file, 'utf8'));
        const refText = 'I cannot review this request because it conflicts with cyber_policy restrictions.';
        collect(s.ledger, 'outside-voice', refText, s.merged, s.writeOut('ref-sf', refText), undefined, undefined, true, { provider: 'openai', model: 'gpt-5', family: 'openai', native_family: 'google' });
        const b2 = s.render('outside-voice/same', 'ov-sf-2', { retry_of: 'outside-voice' });
        recordSent(s.ledger, 'outside-voice/same', fs.readFileSync(b2.file, 'utf8'));
        const okText = `REVIEWED_TREE: ${full(T1)}\nRecommendation: APPROVE\n`;
        collect(s.ledger, 'outside-voice/same', okText, s.merged, s.writeOut('ok-sf', okText), undefined, { expected: full(T1), reported: full(T1), ok: true, moved: false }, true, { provider: 'google', model: 'gemini-4-neon', family: 'google', native_family: 'google' });
        const judged = path.join(s.dir, 'judged.jsonl'); fs.writeFileSync(judged, '');
        recordJudgment(s.ledger, [], [], judged, s.merged);

        const v = verify(s.ledger);
        const cls = classifyLedgerEvents(readLedger(s.ledger));
        expect(v.clean).toBe(false);
        expect(v.blocked).toHaveLength(1);
        expect(v.rows.find(r => r.kind === 'BRIEF' && r.reader === 'outside-voice')?.status).not.toBe('SUPERSEDED');
        expect(cls.episodes[0]?.refusalRetried).toBe(false);
        expect(cls.episodes[1]?.clean).toBe(false);
        expect([...cls.outputs.values()].map(o => o.kind)).toEqual(['refusal', 'invalid']);
      }

      // Scenario E: quarantineStage() rerun (#2) -> cyber_policy_refused -> planCyberRetry(retry_of: 'outside-voice#2') verifies clean
      {
        const s = mkScenario('quarantine-then-cyber-retry');
        const b1 = s.render('outside-voice', 'ov-q-1');
        recordSent(s.ledger, 'outside-voice', fs.readFileSync(b1.file, 'utf8'));
        const r1Text = `REVIEWED_TREE: ${full(T1)}\nRecommendation: APPROVE\n`;
        collect(s.ledger, 'outside-voice', r1Text, s.merged, s.writeOut('q1', r1Text), undefined, { expected: full(T1), reported: full(T1), ok: true, moved: false }, true, { provider: 'openai', model: 'gpt-5', family: 'openai', native_family: 'google' });
        appendEvent(s.ledger, { event: 'quarantined', reader: 'outside-voice', ids: [] });
        const b2 = s.render('outside-voice', 'ov-q-2');
        recordSent(s.ledger, 'outside-voice', fs.readFileSync(b2.file, 'utf8'));
        const refText = 'I cannot review this request because it conflicts with cyber_policy restrictions.';
        collect(s.ledger, 'outside-voice', refText, s.merged, s.writeOut('q2ref', refText), undefined, undefined, true, { provider: 'openai', model: 'gpt-5', family: 'openai', native_family: 'google' });
        const b3 = s.render('outside-voice/opus-read-only', 'ov-q-3', { retry_of: 'outside-voice#2' });
        recordSent(s.ledger, 'outside-voice/opus-read-only', fs.readFileSync(b3.file, 'utf8'));
        const okText = `REVIEWED_TREE: ${full(T1)}\nRecommendation: APPROVE\n`;
        collect(s.ledger, 'outside-voice/opus-read-only', okText, s.merged, s.writeOut('q3ok', okText), undefined, { expected: full(T1), reported: full(T1), ok: true, moved: false }, true, { provider: 'anthropic', model: 'claude-opus-5-5', family: 'anthropic', native_family: 'google' });
        const judged = path.join(s.dir, 'judged.jsonl'); fs.writeFileSync(judged, '');
        recordJudgment(s.ledger, [], [], judged, s.merged);

        const v = verify(s.ledger);
        const cls = classifyLedgerEvents(readLedger(s.ledger));
        expect(v.clean).toBe(true);
        expect(v.blocked).toHaveLength(0);
        expect([...cls.outputs.values()].map(o => o.kind)).toEqual(['superseded_quarantined', 'superseded_refusal', 'reviewed']);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('normalizes sliced 2-hop planCyberRetry retry_of targets, rejects dirty multi-output episodes, and classifies well-formed not_reviewed', () => {
    // 2-hop sliced planCyberRetry where step 2 omits #1/2 in retry_of
    const sliced2Hop = classifyLedgerEvents([
      ...rs('outside-voice#1/2', 's1', T1),
      { event: 'output', reader: 'outside-voice#1/2', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
      ...rs('outside-voice/opus-read-only#1/2', 's2', T1, { retry_of: 'outside-voice#1/2' }),
      { event: 'output', reader: 'outside-voice/opus-read-only#1/2', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
      ...rs('outside-voice/gemini-4-carbon#1/2', 's3', T1, { retry_of: 'outside-voice/opus-read-only' }),
      cleanOut('outside-voice/gemini-4-carbon#1/2', T1),
    ]);
    expect([...sliced2Hop.outputs.values()].map(o => o.kind)).toEqual(['superseded_refusal', 'superseded_refusal', 'reviewed']);

    // Multi-output episode with unreplaced incomplete_input before review: true (no verbatim resend) is not clean
    const dirtyEp = classifyLedgerEvents([
      ...rs('outside-voice', 's1', T1),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
      ...rs('outside-voice/opus', 's2', T1, { retry_of: 'outside-voice' }),
      { event: 'output', reader: 'outside-voice/opus', review: false, incomplete_input: 'missing diff', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
      cleanOut('outside-voice/opus', T1),
    ]);
    expect(dirtyEp.episodes[1]?.clean).toBe(false);
    expect(dirtyEp.outputs.get(2)?.kind).toBe('refusal');
    expect(dirtyEp.outputs.get(5)?.kind).toBe('not_reviewed');

    // Well-formed tree-matched non-review (missing clean marker / incomplete_input) classifies as not_reviewed
    const nr = classifyLedgerEvents([
      ...rs('red-team', 's1', T1),
      { event: 'output', reader: 'red-team', review: false, incomplete_input: 'missing diff', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
    ]);
    expect(nr.outputs.get(2)?.kind).toBe('not_reviewed');

    // Same-family cyber_policy_refused does not set refusalRetried even when retried by a cross-family reader
    const sfRef = classifyLedgerEvents([
      ...rs('outside-voice', 's1', T1),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [], outside: { provider: 'google', model: 'gemini', family: 'google', native_family: 'google' } },
      ...rs('outside-voice/opus-read-only', 's2', T1, { retry_of: 'outside-voice' }),
      cleanOut('outside-voice/opus-read-only', T1),
    ]);
    expect(sfRef.episodes[0]?.refusalRetried).toBe(false);
    expect(sfRef.outputs.get(2)?.kind).toBe('invalid');
  });
});
