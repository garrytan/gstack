/**
 * The files a clean gstack-review-dispatch pass leaves for the branch checked out in `work`: the branch's round record, the run
 * directory with its manifest, ledger and judged set, and the review-log row. Written straight to disk for tests whose subject
 * comes after the review; test/review-eligibility.test.ts drives the real commands that write them.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { slugFromEnvironment } from '../../lib/bin-context';
import { branchRoundsPath, readBranchRoundLedger } from '../../lib/branch-review-rounds';
import type { ReadyReview } from '../../lib/ready-review';
import { promptHash } from '../../lib/review-brief-check';
import { resolveStateRoot } from '../../lib/state-root';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export interface RecordedReviewOptions {
  work: string;
  env: Record<string, string | undefined>;
  /** Holds the run directory; outside the checkout. */
  root: string;
  /** The tree the reviewer read; HEAD's by default. */
  tree?: string;
  base?: string;
  /** Merged into the review-log row; null when the test logs its own rows. */
  row?: Record<string, unknown> | null;
  /** When the run started; now by default. */
  at?: string;
  /** The Step 9 pass it ran; 1 by default. */
  pass?: number;
  /** An existing run directory this pass belongs to; a new one by default. */
  run?: string;
  /** Record the pass's Step 11 directory (p<N>-voices) instead of p<N>. */
  voices?: boolean;
  /** Also log a finished outside voice at the same commit, as a run that says Step 11 ran must have. */
  outsideVoice?: boolean;
  /** Critical findings its reader raised, which no row answers; none by default. */
  blockers?: number;
}

const reviewRow = (head: string, tree: string, mergeBase: string, at: string, row: Record<string, unknown> = {}) => JSON.stringify({
  skill: 'review', via: 'ship', timestamp: at, status: 'clean', issues_found: 0, critical: 0, informational: 0, completed: true, converged: true, cycles: 0,
  pass: 1, review_scope: 'frozen', findings: [], commit_full: head, commit: head.slice(0, 7), tree, wtree: tree, merge_base: mergeBase,
  review_binding: { state: 'verified', start_wtree: tree, end_wtree: tree, started_at: at }, ...row,
}) + '\n';

export function seedRecordedReview(o: RecordedReviewOptions): { run: string; since: string } {
  const env = { ...process.env, ...o.env };
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: o.work, encoding: 'utf8', env, timeout: 30_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  const base = o.base ?? 'main';
  const tree = o.tree ?? git('rev-parse', 'HEAD^{tree}');
  const head = git('log', '--format=%H %T').split('\n').find(l => l.endsWith(` ${tree}`))?.split(' ')[0] ?? git('rev-parse', 'HEAD');
  const remote = spawnSync('git', ['rev-parse', '--verify', '--quiet', `origin/${base}`], { cwd: o.work, env, timeout: 30_000 }).status === 0;
  const mergeBase = git('merge-base', remote ? `origin/${base}` : base, 'HEAD');
  const boundTree = `${tree} ${fs.realpathSync(o.work)}`;
  const at = o.at ?? new Date().toISOString();
  const runs = path.join(o.root, 'recorded-reviews');
  fs.mkdirSync(runs, { recursive: true });
  const run = o.run ?? fs.mkdtempSync(path.join(runs, 'run-'));
  const pass = `p${o.pass ?? 1}`;
  const out = path.join(run, o.voices ? `${pass}-voices` : pass);
  const file = (name: string, text: string) => { fs.writeFileSync(path.join(out, name), text); return path.join(out, name); };
  fs.mkdirSync(out);
  const reader = 'adversarial-native';
  const brief = 'Review the diff.\n';
  const found = Array.from({ length: o.blockers ?? 0 }, (_, i) => ({ id: `${reader}#${i + 1}`, reader, label: 'CRITICAL', raw: `[CRITICAL] worker.ts:${i + 1} — Check size\nBlocks: yes`, stated: { severity: 'CRITICAL', blocks: 'yes' } }));
  const reply = `REVIEWED_TREE: ${boundTree}\nREVIEW_VERDICT: blocking=${found.length}\n\n${found.map(m => m.raw).join('\n\n') || 'NO FINDINGS'}\n`;
  const jsonl = (rows: object[]) => rows.map(r => JSON.stringify(r) + '\n').join('');
  const [mergedText, judgedText] = [jsonl(found), jsonl(found.map(m => ({ id: m.id, severity: 'CRITICAL' })))];
  const [prompt, output, merged, judged] = [file('brief.prompt.md', brief), file('reader.out', reply), file('merged.jsonl', mergedText), file('judged.jsonl', judgedText)];
  const ledger = file('review-ledger.jsonl', [
    { event: 'rendered', reader, role: reader, name: null, file: prompt, sha256: promptHash(brief), bytes: brief.length, pass, stage: 'voices', workdir: fs.realpathSync(o.work), tree: boundTree, verdict: 1, at },
    { event: 'sent', reader, sha256: promptHash(brief), rendered: promptHash(brief), match: true, at },
    { event: 'output', reader, sha256: promptHash(reply), file: output, merged, ids: found.map(m => m.id), review: true, tree: boundTree, reported_tree: boundTree, tree_ok: true, verdict: { state: 'valid', parsed: found.length, declared: found.length, agrees: true }, at },
    { event: 'judge', ok: true, judged, judged_sha256: promptHash(judgedText), merged, merged_ids: found.map(m => m.id), dropped: [], downgraded: [], unexplained: [], invalid: [], added: 0, promoted: 0, folded: 0, dismissed: 0, at },
  ].map(e => JSON.stringify(e) + '\n').join(''));
  file('pass-manifest.json', JSON.stringify({
    version: 1, pass, out, ledger, merged, base, diff_base: mergeBase, next: 'full', plan_lines: [], merge_base: mergeBase, bound_head: head, bound_tree: tree,
    readers: [{ reader, stage: 'voices', title: `ship ${pass} ${reader}`, state: 'collected', role: reader, effort: 'full', file: prompt, sha256: promptHash(brief), bytes: brief.length, chunks: 1, tree: boundTree, state_at: at, path: '1' }],
  }));
  slugFromEnvironment(resolveStateRoot(env), o.work, { scope: 'repository', env });
  const loc = branchRoundsPath(o.work, env);
  const rounds = readBranchRoundLedger(loc.file, loc.branch, loc.slug);
  rounds.rounds.push({
    id: `dispatch:${head.slice(0, 12)}:${tree.slice(0, 12)}:${path.basename(run)}:${path.basename(out)}`, round_kind: 'full', source: 'dispatch', ...(o.voices ? { voices_only: true } : {}), pass_id: pass, out, ledger, merged, head, tree, wtree: tree,
    base, merge_base: mergeBase, started_at: at, status: 'clean', blocking_open: [], evidence_paths: [ledger],
  } as (typeof rounds.rounds)[number]);
  fs.mkdirSync(path.dirname(loc.file), { recursive: true });
  fs.writeFileSync(loc.file, JSON.stringify(rounds));
  if (o.row !== null) fs.appendFileSync(loc.reviewLog, reviewRow(head, tree, mergeBase, at, { ...(o.pass ? { pass: o.pass } : {}), ...o.row }));
  if (o.outsideVoice) fs.appendFileSync(loc.reviewLog, reviewRow(head, tree, mergeBase, at, { skill: 'adversarial-review', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed', ...(o.pass ? { pass: o.pass } : {}) }));
  return { run, since: at };
}

/** Answer every reader a pass in `out` planned or rendered and nobody answered yet with a clean review of the tree the pass read, else HEAD's. */
function answerReaders(out: string, work: string): void {
  const ledger = path.join(out, 'review-ledger.jsonl');
  const manifestFile = path.join(out, 'pass-manifest.json');
  const manifest = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, 'utf8')) : undefined;
  const events = fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  const at = new Date().toISOString();
  const add = (e: object) => events.push({ ...e, at });
  const planned: Record<string, any>[] = manifest?.readers ?? [...new Map(events.filter(e => e.event === 'rendered').map(e => [e.reader, e])).values()];
  const waiting = planned.filter(r => !r.prompt_file && !r.superseded_by && !events.some(e => e.event === 'output' && e.reader === r.reader));
  if (!waiting.length) return;
  const merged = manifest?.merged ?? path.join(out, 'merged.jsonl');
  for (const r of waiting) {
    const file = r.file ?? path.join(out, `${r.reader.replace(/[^\w.-]/g, '_')}.prompt.md`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, 'Review the diff.\n');
    const sha = promptHash(fs.readFileSync(file, 'utf8'));
    const rendered = events.findLast(e => e.event === 'rendered' && e.reader === r.reader);
    const tree = rendered?.tree ?? r.tree ?? `${manifest?.bound_tree ?? spawnSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: work, encoding: 'utf8', timeout: 30_000 }).stdout.trim()} ${work}`;
    if (!rendered) add({ event: 'rendered', reader: r.reader, role: r.role, name: r.name ?? null, file, sha256: sha, bytes: fs.statSync(file).size, pass: manifest.pass, stage: r.stage, workdir: work, tree, verdict: 1 });
    add({ event: 'sent', reader: r.reader, sha256: rendered?.sha256 ?? sha, rendered: rendered?.sha256 ?? sha, match: true });
    const reply = `REVIEWED_TREE: ${tree}\nREVIEW_VERDICT: blocking=0\n\nNO FINDINGS\nRecommendation: approve because the diff is sound.\nVERDICT: CLEAN\n`;
    const output = `${file}.reply`;
    fs.writeFileSync(output, reply);
    add({ event: 'output', reader: r.reader, sha256: promptHash(reply), file: output, merged, ids: [], review: true, tree, reported_tree: tree, tree_ok: true, verdict: { state: 'valid', parsed: 0, declared: 0, agrees: true } });
    if (manifest) Object.assign(r, { state: 'collected', file, sha256: rendered?.sha256 ?? sha, tree, state_at: at });
  }
  const judged = path.join(out, 'judged.jsonl');
  if (!fs.existsSync(merged)) fs.writeFileSync(merged, '');
  const last = events.findLast(e => e.event === 'judge');
  if (!last && !fs.readFileSync(merged, 'utf8').trim()) fs.writeFileSync(judged, '');
  add(last ?? { event: 'judge', ok: true, judged, judged_sha256: sha256(''), merged, merged_ids: [], dropped: [], downgraded: [], unexplained: [], invalid: [], added: 0, promoted: 0, folded: 0, dismissed: 0 });
  fs.writeFileSync(ledger, events.map(e => JSON.stringify(e) + '\n').join(''));
  if (manifest) fs.writeFileSync(manifestFile, JSON.stringify(manifest));
}

/**
 * Give the branch in `work` a finished recorded review when the test left none: the reviewers its newest dispatched pass still
 * waits for answer clean, or, with no pass on record, seedRecordedReview runs behind the clean review the test logged on HEAD, or
 * logs one. A checkout it cannot describe is left alone.
 */
export function ensureRecordedReview(o: RecordedReviewOptions): void {
  const env = { ...process.env, ...o.env };
  try {
    const loc = branchRoundsPath(o.work, env);
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: o.work, encoding: 'utf8', env, timeout: 30_000 }).stdout.trim();
    const runs = readBranchRoundLedger(loc.file, loc.branch, loc.slug).rounds.filter(r => r.source === 'dispatch' && typeof r.out === 'string' && !r.voices_only);
    const rows = fs.existsSync(loc.reviewLog)
      ? fs.readFileSync(loc.reviewLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.via === 'ship').sort((x, y) => Date.parse(x.timestamp) - Date.parse(y.timestamp))
      : [];
    const logged = rows.filter(r => r.skill === 'review');
    const foreign = runs.findLast(r => !String(r.out).includes('recorded-reviews'));
    if (foreign) {
      const run = path.dirname(String(foreign.out));
      const passes = (fs.readdirSync(run, { recursive: true }) as string[]).filter(p => /^(?:pass-manifest\.json|review-ledger\.jsonl)$/.test(path.basename(p))).map(p => path.dirname(p));
      for (const pass of new Set(passes)) answerReaders(path.join(run, pass), fs.realpathSync(o.work));
      const pass = Number(/^p(\d+)$/.exec(path.basename(String(foreign.out)))?.[1] ?? 1);
      if (!logged.length) fs.appendFileSync(loc.reviewLog, reviewRow(foreign.head, foreign.tree, foreign.merge_base ?? foreign.head, new Date().toISOString(), { pass }));
      return;
    }
    const last = logged.at(-1);
    const clean = last?.commit_full === head && last.completed && !rows.slice(rows.indexOf(last)).some(r => (r.findings ?? []).some((f: { action?: string }) => f.action === 'open'));
    const at = last?.review_binding?.started_at ?? last?.timestamp;
    // git log --since reads whole seconds, so a run that starts within a commit's own second also covers that commit's trailers.
    const [time, ...bodies] = spawnSync('git', ['log', '-20', '--format=%ct%n%B'], { cwd: o.work, encoding: 'utf8', env, timeout: 30_000 }).stdout.split('\n');
    const committed = 1000 * Number(time) + (bodies.some(l => l.startsWith('Review-Finding:')) ? 1000 : 0);
    const starts = logged.filter(r => r.commit_full === head).map(r => String(r.review_binding?.started_at ?? r.timestamp)).filter(t => Date.parse(t) >= committed).sort();
    if (clean && Date.parse(at) >= committed) return void seedRecordedReview({ ...o, at: starts[0] ?? at, pass: last.pass, row: null });
    while (Date.now() < committed) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, committed - Date.now());
    seedRecordedReview(o);
  } catch { /* the command under test reports the same problem */ }
}

/** What `gstack-ship-queue ready` notes for a head whose receipt counts one clean pass, as shippedBody's does. */
export function notedReviewOf(head: string, tree = head): ReadyReview {
  return { state: 'reviewed', head, tree, passes: 1, ledgers_read: 1, readers: [{ role: 'adversarial-native', tree, reply_sha256: sha256('reply') }], ledger_sha256: [sha256('ledger')] };
}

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
 * Run a fixture's command with LISTED_REVIEW on record before one that reads a receipt. When `gstack-ship-receipt write` refuses only because
 * no finished reviewer run is on record for HEAD, the run is recorded clean and the command runs once more; so does `gstack-ship-queue ready`
 * when this machine holds no review for a receipt that counts one. Every other refusal is returned as is. A repo with `reviewed: false` never gets one.
 */
export function withRecordedReview<T extends { status: number | null; stderr?: string | null }>(repo: { root: string; env: Record<string, string | undefined>; reviewed?: boolean }, name: string, args: readonly string[], extraEnv: Record<string, string | undefined>, cwd: string, run: () => T): T {
  const bin = path.basename(name);
  if (repo.reviewed !== false && (bin === 'gstack-ship-queue' || (bin === 'gstack-ship-receipt' && ['result', 'carry', 'verify'].includes(args[0]!)))) seedListedReview(cwd, { ...repo.env, ...extraEnv });
  const first = run();
  const err = String(first.stderr ?? '');
  if (repo.reviewed === false || first.status !== 3) return first;
  if (bin === 'gstack-ship-queue' && args[0] === 'ready' && err.includes('this machine has no record of that review')) {
    seedRecordedReview({ work: cwd, env: { ...repo.env, ...extraEnv }, root: repo.root });
    return run();
  }
  if (bin !== 'gstack-ship-receipt' || args[0] !== 'write') return first;
  const unlisted = /(?:no review of this change is on record|every review on record for this change is unfinished|this receipt says).*REVIEW_RECORDS_MISSING/.test(err);
  if ((!unlisted && !/^gstack-ship-receipt write: (REVIEW_|gstack-review-scope summary)/m.test(err)) || /\bRECEIPT_|STAGE_RESUME_STALE_TREE|REVIEW_UNRECORDED_BLOCKERS/.test(err)) return first;
  const base = args.includes('--base') ? args[args.indexOf('--base') + 1] : undefined;
  ensureRecordedReview({ work: cwd, env: { ...repo.env, ...extraEnv }, root: repo.root, ...(base ? { base: base.replace(/^origin\//, '') } : {}) });
  return run();
}
