#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * ci-check-limit — says on a pull request when its checks took longer than the
 * limit in .github/check-limit.json, and when it makes the checks look at less:
 * a raised limit, a deleted test file, or tests newly marked as skipped.
 *
 * It only tells. It never fails a check and asks nobody for approval: the
 * warnings are for whoever wrote the change, and for the next reader.
 *
 * usage: bun run scripts/ci-check-limit.ts   (in the free-tests job, after it passed; the checkout has the merge commit and its first parent)
 */
import * as fs from 'node:fs';
import { ghApiJson } from '../lib/run-evidence';
import { spawnSync } from '../lib/spawn-sync';

export const LIMIT_FILE = '.github/check-limit.json';
const TEST_FILE = /\.test\.tsx?$/;
const SKIP = /\b(?:test|it|describe)\.(?:skip|todo)\s*(?:\.each\s*)?\(/g;

export interface TimedJob { name: string; created_at: string; started_at: string | null; completed_at: string | null; conclusion: string | null }

const at = (time: string) => Date.parse(time);

/** One line when the run is over the limit, naming the jobs that ended last and what each spent its time on. */
export function slowWarning(jobs: TimedJob[], now: number, limit: number): string | null {
  const begun = Math.min(...jobs.map(job => at(job.created_at)));
  const took = Math.round((now - begun) / 1000);
  if (!jobs.length || took <= limit) return null;
  const last = jobs.filter(job => job.conclusion === 'success' && job.started_at && job.completed_at)
    .sort((a, b) => at(b.completed_at!) - at(a.completed_at!)).slice(0, 3)
    .map(job => `${job.name} ended after ${Math.round((at(job.completed_at!) - begun) / 1000)} s (waited ${Math.round((at(job.started_at!) - begun) / 1000)} s for a machine, ran ${Math.round((at(job.completed_at!) - at(job.started_at!)) / 1000)} s)`);
  return `The tests were done ${took} s after the push; the limit is ${limit} s. Last: ${last.join('; ')}.`;
}

/** What a diff takes away from the checks. Moved tests count as moved: only more skips than before, and only files without a new home, are named. */
export function lessTested(before: number | null, after: number, files: Array<{ status: string; path: string; added: string; removed: string }>): string[] {
  const out: string[] = [];
  if (before !== null && after > before) out.push(`This pull request raises the limit for its checks from ${before} s to ${after} s (${LIMIT_FILE}).`);
  const gone = files.filter(file => file.status === 'D').map(file => file.path);
  if (gone.length) out.push(`This pull request deletes ${gone.length} test file(s): ${gone.slice(0, 5).join(', ')}${gone.length > 5 ? ', ...' : ''}.`);
  const skips = (text: string) => text.match(SKIP)?.length ?? 0;
  for (const file of files) {
    const more = skips(file.added) - skips(file.removed);
    if (more > 0) out.push(`This pull request skips ${more} more test(s) or group(s) in ${file.path}.`);
  }
  return out;
}

const git = (...args: string[]) => {
  const run = spawnSync('git', args, { encoding: 'utf8', timeout: 20_000, maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`git ${args[0]} failed: ${run.stderr.trim().slice(0, 200)}`);
  return run.stdout;
};

export function changedTests(base: string, head: string) {
  return git('diff', '--name-status', '-M', base, head).split('\n').filter(Boolean).map(line => line.split('\t'))
    .filter(parts => TEST_FILE.test(parts[1]!)).map(([status, from, to]) => {
      const path = to ?? from!;
      const lines = status === 'D' ? [] : git('diff', '-U0', '-M', base, head, '--', from!, path).split('\n').filter(line => !/^(?:\+\+\+|---) /.test(line));
      const side = (sign: string) => lines.filter(line => line.startsWith(sign)).map(line => line.slice(1)).join('\n');
      return { status: status![0]!, path, added: side('+'), removed: side('-') };
    });
}

if (import.meta.main) {
  const env = process.env;
  const limit = (JSON.parse(fs.readFileSync(LIMIT_FILE, 'utf8')) as { seconds: number }).seconds;
  const old = spawnSync('git', ['show', `HEAD^1:${LIMIT_FILE}`], { encoding: 'utf8', timeout: 20_000 });
  const before = old.status === 0 ? (JSON.parse(old.stdout) as { seconds: number }).seconds : null;
  const { jobs } = ghApiJson<{ jobs: TimedJob[] }>(`repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}/jobs?per_page=100`);
  for (const line of [slowWarning(jobs, Date.now(), limit), ...lessTested(before, limit, changedTests('HEAD^1', 'HEAD'))]) {
    if (!line) continue;
    console.log(`::warning title=Checks::${line}`);
    if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `**Checks:** ${line}\n\n`);
  }
}
