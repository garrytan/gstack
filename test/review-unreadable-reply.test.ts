/**
 * A reviewer that says what it found in plain sentences, without the count line its brief asked for, is asked again and then blocks
 * (docs/review-policy.md#verdict-line). Every case drives the pass program or the real commands; no model runs.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readLedger, unreadReplies } from '../lib/review-ledger';
import { bin, cleanReply, host, repo, runPass, treeLine } from './helpers/review-pass-harness';

const PROSE = 'I read the change. There are three blocking findings, and the worst one loses rows when the export is retried.\n\nRecommendation: fix because the export loses rows';
const READABLE = 'REVIEW_VERDICT: blocking=1 at=src/a.ts:3\n\n[CRITICAL] src/a.ts:3 — a retried export loses rows\nBlocks: yes\n\nRecommendation: fix because the export loses rows';
const VOICE = 'ship p1 outside-voice';

/** One review of the fixture branch in which the outside voice answers `replies[0]`, then `replies[1]` when it is asked again. */
async function reviewed(...replies: string[]) {
  const { dir, env } = repo(), out = path.join(dir, '.state/run/p1'), merged = path.join(out, 'merged.jsonl'), ledger = path.join(out, 'review-ledger.jsonl');
  const h = host(dir, env, { output: (title, asked) => title === VOICE ? replies[asked ? 1 : 0]! : cleanReply(title) });
  const run = (...a: string[]) => { const r = bin(dir, env, a); return { status: r.status, out: r.stdout + r.stderr }; };
  const first = await runPass(h, { base: 'main', out, pass: 'p1' });
  expect(first).toContain('NEXT: judge (Phase 4)');
  const text = await runPass(h, { base: 'main', out, pass: 'p1', stage: 'voices' });
  const rows = fs.existsSync(merged) ? fs.readFileSync(merged, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  return { h, text, rows, run, dir, merged, ledger, out };
}

describe.skipIf(process.platform === 'win32')('a reply nobody can read is not a clean review', () => {
  test('it is asked for again once, and a second one blocks and says why', async () => {
    const r = await reviewed(PROSE, `Three blocking findings remain, as I said.\n\nRecommendation: fix because they lose rows`);
    expect(r.h.asks).toHaveLength(1);
    expect(r.h.subs.get(r.h.asks[0]!)!.asked).toContain('REVIEW_VERDICT: blocking=<n>');
    expect(r.text).toContain('kind=unreadable_reply next=ask_again');
    expect(r.text).toMatch(/STOP: outside-voice \(subagent \d+\) was asked again and nobody can read its second reply either, so its review is incomplete\n[^\n]*kind=unreadable_reply next=stop \(its REVIEW_VERDICT line is missing, no finding could be read, and it has no NO FINDINGS line/);
    expect(unreadReplies(readLedger(r.ledger), 'outside-voice').size).toBe(2);
    const verified = r.run('verify', '--ledger', r.ledger);
    expect(verified.status).not.toBe(0);
    expect(verified.out).toContain('unreadable_reply');
    const lost = path.join(r.out, 'lost.txt');
    fs.writeFileSync(lost, 'the outside voice timed out\n');
    const off = r.run('collect', '--ledger', r.ledger, '--role', 'outside-voice', '--output', lost, '--merged', r.merged, '--unavailable', 'timed out', '--host-error');
    expect(off.status).not.toBe(0);
    expect(off.out).toContain('may hold a blocking finding');
  }, 180_000);

  test('a readable second reply is the one that counts', async () => {
    const r = await reviewed(PROSE, READABLE);
    expect(r.text).toContain('NEXT: judge the voices');
    expect(r.rows.map(x => [x.reader, x.label])).toEqual([['outside-voice', 'CRITICAL']]);
    const verified = r.run('verify', '--ledger', r.ledger).out;
    expect(verified).toMatch(/^OUTPUT outside-voice VOIDED /m);
    expect(verified).toMatch(/^BRIEF outside-voice MATCH /m);
  }, 180_000);

  test.each([
    ['a plain NO FINDINGS passes', 'NO FINDINGS\n\nRecommendation: ship because no finding survived', []],
    ['readable findings are recorded', READABLE.replace(/^REVIEW_VERDICT.*\n/, ''), ['CRITICAL']],
    ['a count line alone still works', cleanReply(VOICE), []],
  ])('without asking again, %s', async (_name, reply, labels) => {
    const r = await reviewed(reply);
    expect(r.h.asks).toEqual([]);
    expect(unreadReplies(readLedger(r.ledger), 'outside-voice').size).toBe(0);
    expect(r.text).toContain('NEXT: judge the voices');
    expect(r.rows.map(x => x.label)).toEqual(labels);
  }, 180_000);

  test('a malformed count line and a red team that lists nothing are asked again too', () => {
    const { dir, env } = repo(), out = path.join(dir, '.state/run/p1'), ledger = path.join(out, 'review-ledger.jsonl'), merged = path.join(out, 'merged.jsonl'), reply = path.join(dir, '.state/reply.txt');
    const run = (...a: string[]) => { const r = bin(dir, env, a); return { status: r.status, out: r.stdout + r.stderr }; };
    expect(run('pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--gate-tagged', '0').status).toBe(0);
    const manifest = path.join(out, 'pass-manifest.json');
    run('stage', '--manifest', manifest, '--stage', 'red-team');
    const brief = JSON.parse(fs.readFileSync(manifest, 'utf8')).readers.find((x: { role: string }) => x.role === 'red-team').file;
    expect(run('sent', '--ledger', ledger, '--role', 'red-team', '--sent', brief).status).toBe(0);
    const collect = (text: string) => { fs.writeFileSync(reply, treeLine(dir) + text); return run('collect', '--ledger', ledger, '--role', 'red-team', '--output', reply, '--merged', merged); };
    const first = collect('REVIEW_VERDICT: blocking=three\n\nThree things here lose rows.\n');
    expect([first.status, first.out.includes('next=ask_again')]).toEqual([1, true]);
    expect(first.out).toContain('malformed: not REVIEW_VERDICT: blocking=<n>');
    expect(collect('REVIEW_VERDICT: blocking=three\n\nThree things here lose rows.\n').out).toContain('next=ask_again');
    expect(collect('Three things here still lose rows.\n').out).toContain('next=stop');
  }, 60_000);
});
