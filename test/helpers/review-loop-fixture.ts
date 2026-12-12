/**
 * Fast, real-contract review-loop evidence seeder for existing gstack-ship-receipt tests
 * that test unrelated receipt features (carry, depth, pregate, docs, public-safe, etc.)
 * without weakening prospective review-loop enforcement in production code.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { sanitizeSlug, slugFromEnvironment } from '../../lib/bin-context';
import { runScriptSync } from '../../lib/script-invocation';

const ROOT = path.resolve(import.meta.dir, '..', '..');
const BIN = path.join(ROOT, 'bin');

export interface SeedReviewLoopOptions {
  work: string;
  outDir: string;
  stateDir?: string;
  env?: Record<string, string | undefined>;
  loopFile?: string;
  extraLoop?: Record<string, unknown>;
}

export interface SeededReviewLoop {
  loopFile: string;
  runDir: string;
  head: string;
  tree: string;
  args: string[];
}

export function seedCleanReviewLoop(opts: SeedReviewLoopOptions): SeededReviewLoop {
  const mergedEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...(opts.env ?? {}) })) {
    if (v !== undefined) mergedEnv[k] = v;
  }
  if (opts.stateDir) {
    mergedEnv.GSTACK_STATE_ROOT = opts.stateDir;
    mergedEnv.GSTACK_HOME = opts.stateDir;
    mergedEnv.GSTACK_STATE_DIR = opts.stateDir;
  }
  const git = (...args: string[]) =>
    spawnSync('git', args, { cwd: opts.work, encoding: 'utf8', timeout: 30_000, env: mergedEnv });

  const rev = git('rev-parse', 'HEAD', 'HEAD^{tree}').stdout.trim().split(/\r?\n/);
  const head = (rev[0] ?? '').trim();
  const tree = (rev[1] ?? '').trim();
  let rawBranch = head ? 'HEAD' : 'unknown';
  try {
    const rawHead = fs.readFileSync(path.join(opts.work, '.git', 'HEAD'), 'utf8').trim();
    if (rawHead.startsWith('ref: refs/heads/')) rawBranch = rawHead.slice('ref: refs/heads/'.length).trim();
  } catch {
    const sym = git('symbolic-ref', '--quiet', '--short', 'HEAD');
    if (sym.status === 0 && sym.stdout.trim()) rawBranch = sym.stdout.trim();
  }
  const branch = sanitizeSlug(rawBranch.replace(/\//g, '-')) || 'unknown';
  const stateRoot = opts.stateDir || mergedEnv.GSTACK_STATE_ROOT || mergedEnv.GSTACK_HOME || mergedEnv.GSTACK_STATE_DIR || path.join(opts.outDir, 'state');
  const prevSlug = process.env.GSTACK_PROJECT_SLUG;
  if (mergedEnv.GSTACK_PROJECT_SLUG) process.env.GSTACK_PROJECT_SLUG = mergedEnv.GSTACK_PROJECT_SLUG;
  else delete process.env.GSTACK_PROJECT_SLUG;
  const slug = slugFromEnvironment(stateRoot, opts.work, { scope: 'repository' });
  if (prevSlug === undefined) delete process.env.GSTACK_PROJECT_SLUG;
  else process.env.GSTACK_PROJECT_SLUG = prevSlug;
  const dirty = git('status', '--porcelain').stdout.trim();
  const wtree = dirty
    ? (runScriptSync(path.join(BIN, 'gstack-wtree'), ['--review'], { cwd: opts.work, encoding: 'utf8', timeout: 30_000, env: mergedEnv }, { env: mergedEnv }).stdout.trim() || tree)
    : tree;
  const logDir = path.join(stateRoot, 'projects', slug);
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, `${branch}-reviews.jsonl`);
  const now = new Date().toISOString();
  const row = {
    skill: 'review',
    via: 'ship',
    pass: 1,
    review_scope: 'frozen',
    timestamp: now,
    commit: head.slice(0, 7),
    commit_full: head,
    tree,
    wtree,
    completed: true,
    converged: true,
    status: 'clean',
    issues_found: 0,
    critical: 0,
    informational: 0,
    review_binding: { state: 'verified', start_wtree: wtree, end_wtree: wtree, started_at: now },
    findings: [],
  };
  fs.appendFileSync(logFile, JSON.stringify(row) + '\n');

  const runDir = path.join(opts.outDir, 'seed-review-run');
  const p1Dir = path.join(runDir, 'p1');
  fs.mkdirSync(p1Dir, { recursive: true });
  fs.writeFileSync(path.join(p1Dir, 'merged.jsonl'), '');
  fs.writeFileSync(path.join(p1Dir, 'review-ledger.jsonl'), JSON.stringify({
    event: 'output', at: now, reader: 'specialist-batched', ids: [], review: true, merged: path.join(p1Dir, 'merged.jsonl'),
  }) + '\n');

  const loopFile = opts.loopFile ?? path.join(opts.outDir, `seed-review-loop-${head.slice(0, 12)}.json`);
  fs.mkdirSync(path.dirname(loopFile), { recursive: true });
  const loopObj = {
    passes: 1,
    blocking_found: 0,
    deferred: 0,
    noted: 0,
    fixed: 0,
    scope: 'frozen',
    ledgers_read: 1,
    rounds: typeof opts.extraLoop?.rounds === 'number' ? opts.extraLoop.rounds : (typeof opts.extraLoop?.passes === 'number' ? opts.extraLoop.passes : 1),
    reviewed_tree: tree,
    reviewed_commit: head,
    ...(opts.extraLoop ?? {}),
  };
  fs.writeFileSync(loopFile, JSON.stringify(loopObj) + '\n');
  return { loopFile, runDir, head, tree, args: ['--review-loop', '@' + loopFile] };
}

/** Convenience wrapper accepting either FixtureRepo ({ work, root, env }) or ShipFx ({ work, root, state }). */
export function seedRepoReviewLoop(
  repo: { work: string; root: string; env?: Record<string, string>; state?: string },
  extraEnv?: Record<string, string | undefined>,
  extraLoop?: Record<string, unknown>,
): string[] {
  return seedCleanReviewLoop({
    work: repo.work,
    outDir: repo.root,
    stateDir: repo.state,
    env: { ...(repo.env ?? {}), ...(extraEnv ?? {}) },
    extraLoop,
  }).args;
}
