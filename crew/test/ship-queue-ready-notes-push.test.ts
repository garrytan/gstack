/**
 * `gstack-ship-queue ready` under a train policy records its READY receipt on
 * origin's refs/notes/gstack-trains, which `land --pin` reads. When that push
 * never reaches origin, ready must refuse instead of printing "notes pushed"
 * and exiting 0 (reports/GSTA-461.md item 19: #4245's land refused
 * QUEUE_NOT_READY because origin had no note).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../../lib/headless-artifacts';
import { CHECK_IDS } from '../../lib/pregate/index';
import { BASE_POLICY, cleanup, runBin } from '../../test/helpers/restamp-fixture';
import { line, openPr, queue, repoKey, trainFixture, type TrainFixture } from '../../test/helpers/ship-queue-train-fixture';

const NOTES = 'refs/notes/gstack-trains';
const FULL_CHECKS = CHECK_IDS.map(id => ({ id, status: 'pass' }));
const fixtures: TrainFixture[] = [];
afterEach(() => { while (fixtures.length) cleanup(fixtures.pop()!.repo); });

function readyFixture() {
  const fx = trainFixture();
  fixtures.push(fx);
  const head = openPr(fx, '1');
  fx.write(d => { d.ci[head] = [{ status: 'completed', conclusion: 'success' }]; });
  const tree = runBin(fx.repo, 'gstack-wtree', []).out.trim();
  const pregate = path.join(fx.repo.root, 'pregate.json');
  fs.writeFileSync(pregate, JSON.stringify({ schema_version: 1, tree, head, verdict: 'pass', checks: FULL_CHECKS }));
  return { fx, head, pregate };
}

function hook(fx: TrainFixture, name: 'pre-receive' | 'post-receive', body: string): void {
  fs.writeFileSync(path.join(fx.repo.origin, 'hooks', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

const remoteNotes = (fx: TrainFixture) => fx.repo.git('ls-remote', 'origin', NOTES).split(/\s+/)[0] ?? '';
const localNotes = (fx: TrainFixture) => fx.repo.git('rev-parse', '--verify', '--quiet', NOTES);

describe('ready refuses a READY note that never reached origin', () => {
  // Value: protects=a lane never reports READY while origin lacks the note land reads; fails_when=ready ignores persist's pushed:false and exits 0 with "notes pushed"; why_new=no case pushes ready's note to a remote that rejects it; seam=a pre-receive hook in the fixture's bare origin; no_claim=GitHub's own rejection messages
  test('origin rejects refs/notes/*: ready exits refused with QUEUE_READY_NOTE_UNPUSHED and prints no success', () => {
    const { fx, head, pregate } = readyFixture();
    hook(fx, 'pre-receive', 'while read old new ref; do case "$ref" in refs/notes/*) echo "notes refused by fixture" >&2; exit 1;; esac; done; exit 0');
    const r = queue(fx, ['ready', '--pr', '1', '--pregate', pregate, '--no-screen']);
    expect(r.status).toBe(EXIT.refused);
    expect(r.err).toContain('(QUEUE_READY_NOTE_UNPUSHED)');
    expect(r.out).not.toContain('notes pushed');
    expect(line(r.out, 'GSTACK_RESULT:')).toContain('status=refused');
    expect(line(r.out, 'NEXT:')).toContain('gstack-ship-queue ready --pr 1 --no-screen');
    expect(remoteNotes(fx)).toBe('');
    expect(fs.existsSync(path.join(fx.state, 'ship-queue', 'ready', repoKey(fx), `1-${head}.json`))).toBe(true);
  }, 120_000);

  // Value: protects=success is printed only after origin is read back holding the note; fails_when=a push that exits 0 without moving origin's ref passes as pushed; why_new=the case above covers a push git reports as failed; seam=a post-receive hook that deletes the ref after accepting it, standing in for a proxy that drops the update; no_claim=which proxy dropped #4245's push
  test('a push that exits 0 but leaves origin without the note is refused too', () => {
    const { fx, pregate } = readyFixture();
    hook(fx, 'post-receive', `git update-ref -d ${NOTES} 2>/dev/null; exit 0`);
    const r = queue(fx, ['ready', '--pr', '1', '--pregate', pregate, '--no-screen']);
    expect(r.status).toBe(EXIT.refused);
    expect(r.err).toContain('(QUEUE_READY_NOTE_UNPUSHED)');
    expect(r.out).not.toContain('notes pushed');
    expect(remoteNotes(fx)).toBe('');
  }, 120_000);

  // Value: protects=the normal push still succeeds and origin holds exactly the local notes tip; fails_when=the confirmation read refuses a push that did land; why_new=hold case for the two refusals above; seam=none; no_claim=a real GitHub remote
  test('hold: a normal push succeeds, prints notes pushed, and origin holds the local notes tip', () => {
    const { fx, pregate } = readyFixture();
    const r = queue(fx, ['ready', '--pr', '1', '--pregate', pregate, '--no-screen']);
    expect(r.status).toBe(EXIT.ok);
    expect(line(r.out, 'READY_RECEIPT:')).toEndWith(`(notes pushed to origin ${NOTES})`);
    expect(remoteNotes(fx)).toBe(localNotes(fx));
  }, 120_000);

  // Value: protects=rerunning ready once origin accepts notes pushes the kept receipt and succeeds; fails_when=the refusal's NEXT command cannot recover; why_new=the documented fix for QUEUE_READY_NOTE_UNPUSHED; seam=the pre-receive hook removed between runs; no_claim=none beyond the fixture
  test('rerunning ready after origin accepts notes again pushes the note and succeeds', () => {
    const { fx, pregate } = readyFixture();
    hook(fx, 'pre-receive', 'exit 1');
    expect(queue(fx, ['ready', '--pr', '1', '--pregate', pregate, '--no-screen']).status).toBe(EXIT.refused);
    fs.rmSync(path.join(fx.repo.origin, 'hooks', 'pre-receive'));
    const again = queue(fx, ['ready', '--pr', '1', '--pregate', pregate, '--no-screen']);
    expect(again.status).toBe(EXIT.ok);
    expect(remoteNotes(fx)).toBe(localNotes(fx));
  }, 120_000);

  test('rerunning ready at the same head and base is idempotent: no new notes commit, no push, ready_at and updated_at preserved', () => {
    const { fx, head, pregate } = readyFixture();
    const first = queue(fx, ['ready', '--pr', '1', '--pregate', pregate, '--no-screen'], { GSTACK_SHIP_QUEUE_NOW: '2026-10-18T12:00:00Z' });
    expect(first.status, first.err).toBe(EXIT.ok);
    const tipBefore = remoteNotes(fx);
    const receiptFile = path.join(fx.state, 'ship-queue', 'ready', repoKey(fx), `1-${head}.json`);
    const savedBefore = fs.readFileSync(receiptFile, 'utf8');
    hook(fx, 'pre-receive', 'echo "unexpected second push" >&2; exit 1');
    const second = queue(fx, ['ready', '--pr', '1', '--pregate', pregate, '--no-screen'], { GSTACK_SHIP_QUEUE_NOW: '2026-10-18T12:05:00Z' });
    expect(second.status, second.err).toBe(EXIT.ok);
    expect(line(second.out, 'READY_RECEIPT:')).toContain('already recorded');
    expect(remoteNotes(fx)).toBe(tipBefore);
    expect(localNotes(fx)).toBe(tipBefore);
    expect(fs.readFileSync(receiptFile, 'utf8')).toBe(savedBefore);
  }, 120_000);

  test('rerunning ready under plain changelog_fragments (no train block) is also idempotent when origin already holds the note', () => {
    const fx = trainFixture({ ...BASE_POLICY, changelog_fragments: { dir: 'changelog.d' }, min_gstack_version: '1.91.336.0' });
    fixtures.push(fx);
    const head = openPr(fx, '1');
    fx.write(d => { d.ci[head] = [{ status: 'completed', conclusion: 'success' }]; });
    const tree = runBin(fx.repo, 'gstack-wtree', []).out.trim();
    const pregate = path.join(fx.repo.root, 'pregate.json');
    fs.writeFileSync(pregate, JSON.stringify({ schema_version: 1, tree, head, verdict: 'pass', checks: FULL_CHECKS }));
    const first = queue(fx, ['ready', '--pr', '1', '--pregate', pregate], { GSTACK_SHIP_QUEUE_NOW: '2026-10-18T12:00:00Z' });
    expect(first.status, first.err).toBe(EXIT.ok);
    const tipBefore = remoteNotes(fx);
    const receiptFile = path.join(fx.state, 'ship-queue', 'ready', repoKey(fx), `1-${head}.json`);
    const savedBefore = fs.readFileSync(receiptFile, 'utf8');
    hook(fx, 'pre-receive', 'echo "unexpected second push" >&2; exit 1');
    const second = queue(fx, ['ready', '--pr', '1', '--pregate', pregate], { GSTACK_SHIP_QUEUE_NOW: '2026-10-18T12:05:00Z' });
    expect(second.status, second.err).toBe(EXIT.ok);
    expect(line(second.out, 'READY_RECEIPT:')).toContain('already recorded');
    expect(remoteNotes(fx)).toBe(tipBefore);
    expect(fs.readFileSync(receiptFile, 'utf8')).toBe(savedBefore);
  }, 120_000);

  test('rerunning ready pushes again when origin lost the note or when origin/main moved', () => {
    const { fx, head, pregate } = readyFixture();
    const first = queue(fx, ['ready', '--pr', '1', '--pregate', pregate, '--no-screen'], { GSTACK_SHIP_QUEUE_NOW: '2026-10-18T12:00:00Z' });
    expect(first.status, first.err).toBe(EXIT.ok);
    fx.repo.git('push', '-q', 'origin', `:refs/notes/gstack-trains`);
    expect(remoteNotes(fx)).toBe('');
    const restored = queue(fx, ['ready', '--pr', '1', '--pregate', pregate, '--no-screen'], { GSTACK_SHIP_QUEUE_NOW: '2026-10-18T12:05:00Z' });
    expect(restored.status, restored.err).toBe(EXIT.ok);
    expect(line(restored.out, 'READY_RECEIPT:')).toEndWith(`(notes pushed to origin ${NOTES})`);
    expect(remoteNotes(fx)).toBe(localNotes(fx));
    const receiptFile = path.join(fx.state, 'ship-queue', 'ready', repoKey(fx), `1-${head}.json`);
    expect(JSON.parse(fs.readFileSync(receiptFile, 'utf8')).ready_at).toBe('2026-10-18T12:00:00.000Z');
    const tipAfterRestore = remoteNotes(fx);
    const back = fx.repo.git('rev-parse', '--abbrev-ref', 'HEAD');
    fx.repo.git('checkout', '-q', '-B', 'advance-base', 'origin/main');
    fs.writeFileSync(path.join(fx.repo.work, 'unrelated.txt'), 'moved\n');
    fx.repo.git('add', 'unrelated.txt');
    fx.repo.git('commit', '-qm', 'move base');
    fx.repo.git('push', '-q', 'origin', 'HEAD:main');
    fx.repo.git('checkout', '-q', back);
    const moved = queue(fx, ['ready', '--pr', '1', '--pregate', pregate, '--no-screen'], { GSTACK_SHIP_QUEUE_NOW: '2026-10-18T12:10:00Z' });
    expect(moved.status, moved.err).toBe(EXIT.ok);
    expect(line(moved.out, 'READY_RECEIPT:')).toEndWith(`(notes pushed to origin ${NOTES})`);
    expect(remoteNotes(fx)).not.toBe(tipAfterRestore);
    expect(JSON.parse(fs.readFileSync(receiptFile, 'utf8')).ready_at).toBe('2026-10-18T12:00:00.000Z');
  }, 120_000);
});

describe('ready under a train policy trial-merges non-ASCII paths (GST-3200 follow-up)', () => {
  // Value: protects=gstack's own policy declares a train block, so its READY goes through the train route, which must compare
  //   sibling paths that git would C-quote and ask for no cross-family trail read (GST-3562 part 4); fails_when=a sibling sharing
  //   café.txt reads as none share a file, or the READY asks for a trail read; seam=bin/gstack-ship-queue ready --no-screen with the train gh shim
  test('a sibling sharing café.txt is trial-merged and no trail read is asked for', () => {
    const fx = trainFixture();
    fixtures.push(fx);
    const sibling = openPr(fx, '2', { file: 'café.txt', text: 'from #2\n', changelog: false });
    const head = openPr(fx, '1', { file: 'café.txt', text: 'from #1\n' });
    fx.write(d => { d.ci[head] = [{ status: 'completed', conclusion: 'success' }]; for (const n of ['1', '2']) (d.prs[n] as Record<string, unknown>).files = [{ path: 'café.txt' }]; });
    const tree = runBin(fx.repo, 'gstack-wtree', []).out.trim();
    const pregate = path.join(fx.repo.root, 'pregate.json');
    fs.writeFileSync(pregate, JSON.stringify({ schema_version: 1, tree, head, verdict: 'pass', checks: FULL_CHECKS }));
    const r = queue(fx, ['ready', '--pr', '1', '--pregate', pregate, '--no-screen']);
    expect(r.out).not.toContain('trail read');
    expect(r.out).toContain('Attention:');
    expect(line(r.out, 'TRIAL_MERGES: ')).toStartWith(`TRIAL_MERGES: #2 ${sibling.slice(0, 12)} shares café.txt: `);
  }, 120_000);
});
