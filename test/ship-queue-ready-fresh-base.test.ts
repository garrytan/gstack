/**
 * gstack-ship-queue ready refreshes origin/<base> before it judges a pull request (GST-2232). Real fixture repos
 * (bare origin plus working clone) and an offline gh.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { CHECK_IDS } from '../lib/pregate/index';
import { BASE_POLICY, cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';
import { ghQueueShim } from './helpers/ship-queue-fixture';
import { openPr, queue as trainQueue, trainFixture } from './helpers/ship-queue-train-fixture';

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

const green = { check_runs: [{ status: 'completed', conclusion: 'success' }] };
const FULL_CHECKS = CHECK_IDS.map(id => ({ id, status: 'pass' }));
const queue = (repo: FixtureRepo, args: string[], env: Record<string, string>) => runBin(repo, 'gstack-ship-queue', [...args, '--base', 'main'], env);

function write(repo: FixtureRepo, files: Record<string, string>, message: string): string {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo.work, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo.work, rel), text);
  }
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', message);
  return repo.git('rev-parse', 'HEAD');
}

/** Lands `branch` on the remote main as a merge commit (merge: direct), then fetches, as another lane's landing does. */
function land(repo: FixtureRepo, branch: string): string {
  const back = repo.git('rev-parse', '--abbrev-ref', 'HEAD');
  repo.git('checkout', '-q', '-B', 'landing', 'origin/main');
  repo.git('merge', '-q', '--no-ff', '-m', `Merge ${branch}`, branch);
  repo.git('push', '-q', 'origin', 'HEAD:main');
  repo.git('fetch', '-q', 'origin');
  repo.git('checkout', '-q', back);
  return repo.git('rev-parse', 'origin/main');
}

/** #2 is stacked on #1, and #1 landed. */
function stackedAfterParentLanded() {
  const repo = makeFixtureRepo({ prefix: 'gstack-ready-base-', policy: BASE_POLICY });
  repos.push(repo);
  const before = repo.git('rev-parse', 'origin/main');
  repo.git('checkout', '-q', '-b', 'parent', 'origin/main');
  write(repo, { 'parent.txt': 'parent\n' }, 'parent');
  repo.git('checkout', '-q', '-b', 'child');
  const head = write(repo, { 'child.txt': 'child\n' }, 'child');
  const landed = land(repo, 'parent');
  const tree = runBin(repo, 'gstack-wtree', []).out.trim();
  const pregate = path.join(repo.root, 'pregate.json');
  fs.writeFileSync(pregate, JSON.stringify({ schema_version: 1, tree, head, verdict: 'pass', checks: FULL_CHECKS }));
  const ready = () => queue(repo, ['ready', '--pr', '2', '--pregate', pregate], ghQueueShim(repo, { prs: { '2': { headRefOid: head, url: 'https://github.com/o/r/pull/2', body: '' } }, checks: { [head]: green } }));
  return { repo, before, landed, ready };
}

describe('ready refreshes origin/<base> first (GST-2232)', () => {
  // Value: protects=ready judges the change against the real base even when the lane's origin/main is behind;
  //   fails_when=ready reads the local origin/<base> without fetching, or goes on with a ref it could not refresh;
  //   why_new=every earlier ready test fetches before it runs; seam=ready; no_claim=land's own fetch (it refetches)
  test('a stale local origin/main is fetched, and an unfetchable base refuses QUEUE_BASE_UNFETCHED', () => {
    const { repo, before, landed, ready } = stackedAfterParentLanded();
    expect(ready().status).toBe(EXIT.ok);
    repo.git('update-ref', 'refs/remotes/origin/main', before);
    const stale = ready();
    expect([stale.status, stale.err]).toEqual([EXIT.ok, '']);
    expect(stale.out).toContain(`base: origin/main@${landed}`);
    expect(repo.git('rev-parse', 'origin/main')).toBe(landed);
    repo.git('update-ref', 'refs/remotes/origin/main', before);
    repo.git('remote', 'set-url', 'origin', path.join(repo.root, 'gone.git'));
    const offline = ready();
    expect(offline.status).toBe(EXIT.refused);
    expect(offline.err).toMatch(/cannot fetch origin\/main.*\(QUEUE_BASE_UNFETCHED\)/);
  }, 180_000);

  // Value: protects=ready chooses the train or plain path from the policy on a freshly fetched base, so a clone with no origin/main
  //   ref never runs plain ready under a train policy (which skips the screen, conflict and READY-receipt steps);
  //   fails_when=the bin reads the base policy before ready fetches it, finds none, prints that the policy declares no train block
  //   and exits 0 with no READY_RECEIPT; why_new=#4256's fetch sits inside ready(), after the routing; seam=bin/gstack-ship-queue's
  //   ready routing; no_claim=a base whose fetch fails (the case above refuses it)
  test('a clone with no origin/main ref routes ready by the fetched base policy: the train path, never plain ready', () => {
    const fx = trainFixture();
    repos.push(fx.repo);
    const head = openPr(fx, '1');
    fx.write(d => { d.ci[head] = [{ status: 'completed', conclusion: 'success' }]; });
    const pregate = path.join(fx.repo.root, 'pregate.json');
    fs.writeFileSync(pregate, JSON.stringify({ schema_version: 1, tree: runBin(fx.repo, 'gstack-wtree', []).out.trim(), head, verdict: 'pass', checks: FULL_CHECKS }));
    fx.repo.git('update-ref', '-d', 'refs/remotes/origin/main');
    const r = trainQueue(fx, ['ready', '--pr', '1', '--pregate', pregate, '--no-screen']);
    expect(r.err).not.toContain('declares no train block');
    expect([r.status, r.err]).toEqual([EXIT.ok, '']);
    expect(r.out).toMatch(/^READY_RECEIPT: .* \(notes pushed to origin refs\/notes\/gstack-trains\)$/m);
  }, 180_000);
});
