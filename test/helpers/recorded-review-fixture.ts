/**
 * The one finished review a hand-built receipt lists, and what puts it in the review log, for tests whose subject comes after the review.
 * test/review-eligibility.test.ts drives the real commands that log one.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { slugFromEnvironment } from '../../lib/bin-context';
import { branchRoundsPath } from '../../lib/branch-review-rounds';
import { resolveStateRoot } from '../../lib/state-root';

/** A review run on its own, outside /gstack-ship: finished and on record, and counted as no round, so it changes no count a test asserts. */
const ROW = JSON.stringify({ skill: 'codex-review', timestamp: '2026-10-18T07:00:00.000Z', status: 'clean', completed: true, issues_found: 0, critical: 0, findings: [] });
export const LISTED_REVIEW = createHash('sha256').update(ROW).digest('hex').slice(0, 16);

/** Log it for every branch in `work` and on its origin, and for each branch in `also`. */
export function seedListedReview(work: string, extra: Record<string, string | undefined>, also: string[] = []): void {
  const env = { ...process.env, ...extra };
  const git = (...args: string[]) => (spawnSync('git', args, { cwd: work, encoding: 'utf8', env, timeout: 30_000 }).stdout ?? '').split('\n');
  slugFromEnvironment(resolveStateRoot(env), work, { scope: 'repository', env });
  const branches = new Set([...also, ...git('for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads'), ...git('ls-remote', '--heads', 'origin').map(l => l.split('refs/heads/')[1] ?? '')].filter(Boolean));
  for (const branch of branches) {
    const log = branchRoundsPath(work, env, branch).reviewLog;
    if (fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes(ROW)) continue;
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.appendFileSync(log, ROW + '\n');
  }
}

/**
 * Run a fixture's command with that review on record: before one that reads a receipt, or writes one that counts a review when none is logged, and again when `gstack-ship-receipt write` refuses
 * only because no finished review of the change is on record. Every other refusal is returned as is, and a repo with `reviewed: false` never gets it.
 */
export function withRecordedReview<T extends { status: number | null; stderr?: string | null }>(repo: { env: Record<string, string | undefined>; reviewed?: boolean }, name: string, args: readonly string[], extraEnv: Record<string, string | undefined>, cwd: string, run: () => T): T {
  const bin = path.basename(name), seed = () => seedListedReview(cwd, { ...repo.env, ...extraEnv });
  const logged = () => {
    const env = { ...process.env, ...repo.env, ...extraEnv }, branch = (spawnSync('git', ['branch', '--show-current'], { cwd, encoding: 'utf8', env, timeout: 30_000 }).stdout ?? '').trim();
    return Boolean(branch) && fs.existsSync(branchRoundsPath(cwd, env, branch).reviewLog);
  };
  if (repo.reviewed === false) return run();
  if (bin === 'gstack-ship-queue' || (bin === 'gstack-ship-receipt' && (['result', 'carry', 'verify'].includes(args[0]!) || (args[0] === 'write' && args.some(a => /"passes":\s*[1-9]/.test(a)) && !logged())))) seed();
  const first = run();
  if (bin !== 'gstack-ship-receipt' || args[0] !== 'write' || !/(?:no review of this change is on record|every review on record for this change is unfinished).*REVIEW_RECORDS_MISSING/.test(String(first.stderr ?? ''))) return first;
  seed();
  return run();
}
