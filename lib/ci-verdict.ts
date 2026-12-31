/**
 * What a commit's checks add up to: the one rule every reader that calls a commit green shares (ciAtHead in
 * lib/ship-queue.ts, gstack-ci-gate, gstack-pr-wait, the merge queue and `gstack-ship-queue count`).
 *
 * Green needs a check that passed. A skipped or neutral check never blocks one that passed, and never stands in for it:
 * when nothing passed and nothing failed, no test ran, which is as far from green as a commit with no checks at all.
 */
export type CheckState = 'passed' | 'failed' | 'pending' | 'skipped';
export type CiWord = 'green' | 'red' | 'pending' | 'skipped' | 'none';

/** One `gh pr checks` bucket; an unknown bucket failed. */
export function bucketState(bucket: string): CheckState {
  if (bucket === 'pass') return 'passed';
  if (bucket === 'skipping' || bucket === 'neutral') return 'skipped';
  return bucket === 'pending' ? 'pending' : 'failed';
}

const RANK: Record<CheckState, number> = { skipped: 0, passed: 1, pending: 2, failed: 3 };

/** Whether `bucket` decides for a check name that also reported `prior`: failed over pending over passed over skipped. */
export const outranks = (bucket: string, prior: string): boolean => RANK[bucketState(bucket)] > RANK[bucketState(prior)];

export function ciWord(states: readonly CheckState[]): CiWord {
  if (!states.length) return 'none';
  if (states.includes('pending')) return 'pending';
  if (states.includes('failed')) return 'red';
  return states.includes('passed') ? 'green' : 'skipped';
}

/** The bucket a reader counts for a check GitHub lists: a pass is no pass once ciAtHead found that nothing at the head passed. */
export const listedBucket = (bucket: string, nothingPassed: boolean): string => nothingPassed && bucketState(bucket) === 'passed' ? 'skipping' : bucket;

export const allSkipped = (sha: string): string => `the latest run of every check on ${sha.slice(0, 12)} was skipped, so nothing shows a test passed there`;
export const RUN_A_TEST = 'find out why they were skipped (often a path filter or an "if:" in the workflow) and get a test to run on this commit';
/** For a pull request's head, where a person can still decide; a commit gstack made or merged gets RUN_A_TEST. */
export const ALL_SKIPPED_FIX = `${RUN_A_TEST}, then try again; or run /land-and-deploy, which tests this commit itself, or asks a person once whether to merge it without a test`;
