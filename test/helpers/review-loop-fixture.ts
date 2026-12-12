/**
 * Fast, real-contract review-loop evidence seeder for existing gstack-ship-receipt tests
 * that test unrelated receipt features (carry, depth, pregate, docs, public-safe, etc.)
 * without weakening prospective review-loop enforcement in production code.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { sanitizeSlug, slugFromEnvironment } from '../../lib/bin-context';
import { promptHash } from '../../lib/review-brief';
import { appendEvent, collect, readJsonl, recordJudgment, recordSent, type MergedLine } from '../../lib/review-ledger';
import { resolveBranchLikeSlug } from '../../lib/ship-receipt-loop';

export interface VerifiedLedgerReader {
  reader: string;
  at?: string;
  output?: string;
  diff_base?: string;
  merge_base?: string;
  read_only?: boolean;
  outside?: { provider: string; model: string; family: string; native_model?: string; native_family?: string };
}

/** Write a genuine verify()-clean dispatch pass ledger (rendered + sent + collect + judge). */
export function writeVerifiedPassLedger(
  dir: string,
  passName: string,
  readers: readonly VerifiedLedgerReader[],
  opts: { tree?: string; withJudge?: boolean; extraEvents?: readonly Record<string, unknown>[] } = {},
): { ledger: string; merged: string; judged: string; passDir: string } {
  const work = path.resolve(dir, '../work');
  const snapshot = opts.tree ?? spawnSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: work, encoding: 'utf8', timeout: 15_000 }).stdout?.trim();
  if (!snapshot) throw new Error('missing reviewed fixture tree');
  const tree = snapshot + ' ' + work;
  const passDir = path.join(dir, passName);
  fs.mkdirSync(passDir, { recursive: true });
  const ledger = path.join(passDir, 'review-ledger.jsonl');
  const merged = path.join(passDir, 'merged.jsonl');
  const judged = path.join(passDir, 'judged.jsonl');
  fs.writeFileSync(ledger, '');
  fs.writeFileSync(merged, '');
  for (const e of opts.extraEvents ?? []) appendEvent(ledger, e as any);
  for (let i = 0; i < readers.length; i++) {
    const r = readers[i]!;
    const safe = r.reader.replace(/[^a-zA-Z0-9._-]/g, '_') + '_' + i;
    const briefText = `Brief for ${r.reader}\n`;
    const briefFile = path.join(passDir, `${safe}.prompt.md`);
    fs.writeFileSync(briefFile, briefText);
    const outText = `REVIEWED_TREE: ${tree}\n` + (r.output ?? 'NO FINDINGS\n');
    const outFile = path.join(passDir, `${safe}.out.txt`);
    fs.writeFileSync(outFile, outText);
    const render = {
      event: 'rendered', tree,
      at: r.at ?? new Date().toISOString(),
      reader: r.reader,
      file: briefFile,
      sha256: promptHash(briefText),
      ...(r.diff_base ? { diff_base: r.diff_base } : {}),
      ...(r.merge_base ? { merge_base: r.merge_base } : {}),
      ...(r.read_only ? { read_only: true } : {}),
    };
    fs.appendFileSync(ledger, JSON.stringify(render) + '\n');
    recordSent(ledger, r.reader, briefText);
    collect(ledger, r.reader, outText, merged, outFile, undefined, undefined, true, r.outside);
  }
  if (opts.withJudge !== false) {
    const mergedRows = readJsonl<MergedLine>(merged);
    const judgedRows = mergedRows.map(m => ({ id: m.id, severity: m.label === 'High' ? 'CRITICAL' : m.label }));
    fs.writeFileSync(judged, judgedRows.map(j => JSON.stringify(j)).join('\n') + (judgedRows.length ? '\n' : ''));
    recordJudgment(ledger, mergedRows, judgedRows, judged, merged);
  }
  return { ledger, merged, judged, passDir };
}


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
  const rawBranch = resolveBranchLikeSlug(opts.work) || 'unknown';
  const branch = sanitizeSlug(rawBranch.replace(/\//g, '-')) || 'unknown';
  const stateRoot = opts.stateDir || mergedEnv.GSTACK_STATE_ROOT || mergedEnv.GSTACK_HOME || mergedEnv.GSTACK_STATE_DIR || path.join(opts.outDir, 'state');
  const prevSlug = process.env.GSTACK_PROJECT_SLUG;
  if (mergedEnv.GSTACK_PROJECT_SLUG) process.env.GSTACK_PROJECT_SLUG = mergedEnv.GSTACK_PROJECT_SLUG;
  else delete process.env.GSTACK_PROJECT_SLUG;
  const slug = slugFromEnvironment(stateRoot, opts.work, { scope: 'repository' });
  if (prevSlug === undefined) delete process.env.GSTACK_PROJECT_SLUG;
  else process.env.GSTACK_PROJECT_SLUG = prevSlug;
  const wtree = tree;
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
  writeVerifiedPassLedger(runDir, 'p1', [{ reader: 'specialist-batched', at: now }], { tree });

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
