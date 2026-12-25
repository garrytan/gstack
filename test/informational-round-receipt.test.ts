/**
 * Deterministic CLI and library regressions for completed informational-only review rounds:
 *  1. A completed authoritative review round with only non-blocking informational notes
 *     (derived status=issues_open, critical_gaps=0, blocking_open=[]) certifies exact-revision
 *     evidence once every open note has a verified exact-head owner ruling, advances Step 11
 *     voices, self-heals empty-blocker cap-refusal stops, writes/verifies a genuine SHIP_RECEIPT,
 *     and passes gstack-ship-queue ready.
 *  2. Genuine unresolved blockers (CRITICAL/blocking, gate-tagged, catastrophic, reopened, or
 *     critical_gaps > 0) stay strictly fail-closed even when informational notes are ruled.
 *  3. Missing, unreadable, corrupted, scalar, anonymous/unlocated, incomplete (completed=false),
 *     empty-findings issues_open, open-action, count-mismatched, and ledger-spoofed evidence
 *     all stay strictly fail-closed.
 *  4. Stale-head dispositions (ancestor commit, superseded HEAD, sibling/amended commit, or
 *     gstack self-actor) are refused fail-closed.
 *  5. Previously supported fully dispositioned blocking rounds keep identical behavior.
 *
 * Value: protects=informational-only ruled review certification without weakening fail-closed
 * blocker, evidence-integrity, or exact-head guards;
 * fails_when=ruled informational-only rounds deadlock at REVIEW_STOPPED / RECEIPT_BLOCKER_OPEN
 * or any fail-closed negative control certifies;
 * why_new=exercises the full derived --findings informational-only lifecycle end-to-end through
 * gstack-review-dispatch, gstack-review-log, gstack-approvals, gstack-review-read,
 * gstack-ship-receipt, lib/branch-review-rounds, lib/review-task-continuity, and lib/ship-queue;
 * seam=lib/branch-review-rounds.ts, lib/review-task-continuity.ts, bin/gstack-review-dispatch,
 * bin/gstack-review-log, bin/gstack-approvals, bin/gstack-review-read, bin/gstack-ship-receipt,
 * lib/ship-queue.ts;
 * no_claim=live GitHub API or LLM providers.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { CHECK_IDS } from '../lib/pregate';
import { checkoutTree } from '../lib/review-brief';
import { readManifest } from '../lib/review-pass';
import { runScriptSync } from '../lib/script-invocation';
import { ready, type QueueContext } from '../lib/ship-queue';
import {
  branchRoundsPath,
  readBranchRoundSummary,
  recordCapRefusal,
  unresolvedCapStopAt,
} from '../lib/branch-review-rounds';
import { evaluateTaskContinuity, recordTaskBranchTransition, recordTaskSnapshot } from '../lib/review-task-continuity';
import { gitArgvIn } from './helpers/scratch-repo';
import { withRecordedReview } from './helpers/recorded-review-fixture';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
const tmps: string[] = [];

afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

interface Fixture {
  rootTmp: string;
  bare: string;
  dir: string;
  stateDir: string;
  workDir: string;
  env: Record<string, string>;
  git: (...args: string[]) => string;
  head: () => string;
  tree: () => string;
  commitFile: (relPath: string, content: string, msg: string) => { head: string; tree: string };
}

function makeFixture(branch: string): Fixture {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-info-round-'));
  tmps.push(rootTmp);
  const bare = path.join(rootTmp, 'origin.git');
  const dir = path.join(rootTmp, 'repo');
  const stateDir = path.join(rootTmp, 'state');
  const workDir = path.join(rootTmp, 'work');
  const gitConfig = path.join(rootTmp, 'gitconfig');
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(
    gitConfig,
    '[user]\n\tname = Test Author\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n',
  );
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    GSTACK_STATE_ROOT: stateDir,
    GSTACK_HOME: stateDir,
    GSTACK_STATE_DIR: stateDir,
    HOME: stateDir,
    GSTACK_APPROVALS_MIRROR: '0',
    GSTACK_CAPY: '',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitConfig,
  };
  const gitIn = (cwd: string, ...args: string[]): string => {
    const r = gitArgvIn(cwd, args, 30_000, env);
    if (r.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stdout}\n${r.stderr}`);
    }
    return (r.stdout ?? '').toString().trim();
  };
  const git = (...args: string[]) => gitIn(dir, ...args);

  gitIn(bare, 'init', '-q', '--bare', '-b', 'main');
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', bare);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/app.ts'), 'export function compute(x: number): number { return x + 1; }\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('push', '-q', '-u', 'origin', 'main');
  git('checkout', '-qb', branch);

  const lines = [
    'export function compute(x: number): number { return x + 1; }',
    'export function transform(items: number[]): number[] {',
    ...Array.from({ length: 30 }, (_, i) => `  const step${i} = items.map(v => v + ${i});`),
    '  return step29;',
    '}',
    '',
  ];
  fs.writeFileSync(path.join(dir, 'src/app.ts'), lines.join('\n'));
  git('add', '-A');
  git('commit', '-qm', 'feat: initial');
  git('push', '-q', '-u', 'origin', branch);

  const head = () => git('rev-parse', 'HEAD').toLowerCase();
  const tree = () => git('rev-parse', 'HEAD^{tree}').toLowerCase();
  const commitFile = (relPath: string, body: string, msg: string) => {
    const full = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
    git('add', '-A');
    git('commit', '-qm', msg);
    return { head: head(), tree: tree() };
  };

  return { rootTmp, bare, dir, stateDir, workDir, env, git, head, tree, commitFile };
}

function runBin(f: Fixture, name: string, args: string[], envOverride?: Record<string, string>) {
  const r = withRecordedReview({ env: (envOverride ?? f.env) }, name, args, {}, f.dir, () => runScriptSync(path.join(BIN, name), args, {
    cwd: f.dir,
    env: envOverride ?? f.env,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 32 * 1024 * 1024,
  }));
  return { status: r.status, out: String(r.stdout ?? ''), err: String(r.stderr ?? '') };
}

function readerRoleArgs(r: { role?: string; name?: string; slice?: { index: number; total: number } }): string[] {
  const out = ['--role', r.role ?? 'specialist'];
  if (r.name) out.push('--name', r.name);
  if (r.slice) out.push('--slice', `${r.slice.index}/${r.slice.total}`);
  return out;
}

function completeReadersInStage(
  f: Fixture,
  mfPath: string,
  stages: ReadonlySet<string>,
  treeLine: string,
) {
  const m = readManifest(mfPath);
  for (const r of m.readers.filter(x => stages.has(x.stage) && !x.quarantined && !x.superseded_by)) {
    if (r.state === 'collected') continue;
    expect(r.file && fs.existsSync(r.file), `missing brief for ${r.reader}`).toBe(true);
    expect(runBin(f, 'gstack-review-dispatch', [
      'sent', '--ledger', m.ledger, ...readerRoleArgs(r), '--sent', r.file!,
    ]).status).toBe(EXIT.ok);
    const outFile = path.join(m.out, `out-${r.reader.replace(/[^a-z0-9._-]/gi, '_')}.txt`);
    fs.writeFileSync(outFile, r.role === 'outside-voice'
      ? `REVIEWED_TREE: ${treeLine}\n\nNO FINDINGS\nRecommendation: ship\n`
      : `REVIEWED_TREE: ${treeLine}\n\nNO FINDINGS\n`);
    const extra = r.role === 'outside-voice'
      ? ['--outside-model', 'openai/gpt-6.2-sol', '--outside-provider', 'host-subagent', '--native-model', 'anthropic/claude-opus-5-5']
      : [];
    const col = runBin(f, 'gstack-review-dispatch', [
      'collect', '--ledger', m.ledger, ...readerRoleArgs(r), '--output', outFile, '--merged', m.merged, '--manifest', mfPath, ...extra,
    ]);
    expect(col.status, col.out + col.err).toBe(EXIT.ok);
    expect(runBin(f, 'gstack-review-dispatch', [
      'mark', '--manifest', mfPath, '--reader', r.reader, '--state', 'intent',
    ]).status).toBe(EXIT.ok);
    expect(runBin(f, 'gstack-review-dispatch', [
      'mark', '--manifest', mfPath, '--reader', r.reader, '--state', 'created', '--path', '1',
    ]).status).toBe(EXIT.ok);
    expect(runBin(f, 'gstack-review-dispatch', [
      'mark', '--manifest', mfPath, '--reader', r.reader, '--state', 'collected', '--output', outFile,
    ]).status).toBe(EXIT.ok);
  }
}

function judgeAndVerify(f: Fixture, mfPath: string) {
  const m = readManifest(mfPath);
  const judgedFile = path.join(m.out, 'judged.jsonl');
  fs.writeFileSync(judgedFile, '');
  if (!fs.existsSync(m.merged)) fs.writeFileSync(m.merged, '');
  const j = runBin(f, 'gstack-review-dispatch', [
    'judge', '--ledger', m.ledger, '--merged', m.merged, '--judged', judgedFile,
  ]);
  expect(j.status, j.out + j.err).toBe(EXIT.ok);
  const stagesOut = path.join(m.out, 'stages.json');
  const targetedOut = path.join(m.out, 'targeted.json');
  const v = runBin(f, 'gstack-review-dispatch', [
    'verify', '--ledger', m.ledger, '--manifest', mfPath, '--stages-out', stagesOut, '--targeted-out', targetedOut,
  ]);
  expect(v.status, v.out + v.err).toBe(EXIT.ok);
  return { stagesOut, targetedOut };
}

function logDerivedReviewRow(
  f: Fixture,
  skill: 'review' | 'adversarial-review' | 'codex-review',
  payload: Record<string, unknown>,
  findingsRows?: Record<string, unknown>[],
  findingsRelName?: string,
) {
  const start = runBin(f, 'gstack-review-log', ['--start', skill]);
  expect(start.status, start.out + start.err).toBe(EXIT.ok);
  const tok = start.out.trim();
  const baseRow = {
    skill,
    via: 'ship',
    review_scope: 'frozen',
    completed: true,
    converged: true,
    ...payload,
  };
  const args = ['--finish', tok];
  let findingsPath: string | undefined;
  if (findingsRows !== undefined) {
    const runsDir = path.join(f.stateDir, 'review-runs', tok);
    fs.mkdirSync(runsDir, { recursive: true });
    findingsPath = path.join(runsDir, findingsRelName ?? 'findings.jsonl');
    fs.writeFileSync(findingsPath, findingsRows.map(r => JSON.stringify(r)).join('\n') + (findingsRows.length ? '\n' : ''));
    args.push('--findings', findingsPath);
  }
  args.push(JSON.stringify(baseRow));
  const fin = runBin(f, 'gstack-review-log', args);
  expect(fin.status, fin.out + fin.err).toBe(EXIT.ok);
  return { token: tok, findingsPath };
}

function ruleFinding(
  f: Fixture,
  finding: string,
  head: string,
  opts: { by?: string; notSecurity?: boolean; reason?: string } = {},
) {
  const args = [
    'rule',
    '--finding', finding,
    '--head', head,
    '--reason', opts.reason ?? 'Owner accepted non-blocking informational follow-up note',
    '--words', `Approve visible non-blocking note for ${finding}`,
    '--by', opts.by ?? 'Captain Reviewer',
  ];
  if (opts.notSecurity || /:(?:red-team|cross-cutting)$/i.test(finding)) {
    args.push('--not-security');
  }
  const r = runBin(f, 'gstack-approvals', args);
  expect(r.status, r.out + r.err).toBe(EXIT.ok);
  return r;
}

function runQueueReady(f: Fixture, branch: string, prNum: string, bodyFile: string) {
  const pregateFile = path.join(f.workDir, `pregate-${prNum}.json`);
  fs.writeFileSync(pregateFile, JSON.stringify({
    schema_version: 1,
    verdict: 'pass',
    head: f.head(),
    tree: f.tree(),
    checks: CHECK_IDS.map(id => ({ id, status: 'pass' })),
  }));
  const prevState = process.env.GSTACK_STATE_ROOT;
  const prevHome = process.env.GSTACK_HOME;
  const prevStateDir = process.env.GSTACK_STATE_DIR;
  const prevMirror = process.env.GSTACK_APPROVALS_MIRROR;
  const prevCapy = process.env.GSTACK_CAPY;
  process.env.GSTACK_STATE_ROOT = f.stateDir;
  process.env.GSTACK_HOME = f.stateDir;
  process.env.GSTACK_STATE_DIR = f.stateDir;
  process.env.GSTACK_APPROVALS_MIRROR = '0';
  process.env.GSTACK_CAPY = '';
  try {
    const ctx: QueueContext = {
      repoRoot: f.dir,
      base: 'main',
      remote: 'origin',
      gh: (args: string[]) => {
        if (args[0] === 'pr' && args[1] === 'view') {
          return {
            ok: true,
            out: JSON.stringify({
              headRefOid: f.head(),
              url: `https://github.com/example/repo/pull/${prNum}`,
              body: fs.readFileSync(bodyFile, 'utf8'),
              mergeable: 'MERGEABLE',
              headRefName: branch,
              isCrossRepository: false,
              baseRefName: 'main',
            }),
            err: '',
          };
        }
        if (args[0] === 'api' && args.some(a => a.includes('/check-runs'))) {
          return { ok: true, out: JSON.stringify({ total_count: 1, check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] }), err: '' };
        }
        if (args[0] === 'api' && args.some(a => a.includes('/status'))) {
          return { ok: true, out: JSON.stringify({ total_count: 0, state: 'pending', statuses: [] }), err: '' };
        }
        if (args[0] === 'api' && args.some(a => a.includes('actions/runs'))) {
          return { ok: true, out: JSON.stringify({ total_count: 0, workflow_runs: [] }), err: '' };
        }
        if (args[0] === 'pr' && args[1] === 'list') {
          return { ok: true, out: '[]', err: '' };
        }
        return { ok: true, out: '', err: '' };
      },
    };
    return ready(ctx, { pr: prNum, pregate: pregateFile });
  } finally {
    if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prevState;
    if (prevHome === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = prevHome;
    if (prevStateDir === undefined) delete process.env.GSTACK_STATE_DIR; else process.env.GSTACK_STATE_DIR = prevStateDir;
    if (prevMirror === undefined) delete process.env.GSTACK_APPROVALS_MIRROR; else process.env.GSTACK_APPROVALS_MIRROR = prevMirror;
    if (prevCapy === undefined) delete process.env.GSTACK_CAPY; else process.env.GSTACK_CAPY = prevCapy;
  }
}

const FIVE_INFO_NOTES = [
  {
    fingerprint: 'src/app.ts:5:testing',
    severity: 'INFORMATIONAL',
    action: 'skipped',
    reason: 'Non-blocking informational test coverage note under read-only verification; covered in integration run.',
  },
  {
    fingerprint: 'src/app.ts:10:testing',
    severity: 'INFORMATIONAL',
    action: 'skipped',
    reason: 'Non-blocking informational test coverage note under read-only verification; primary path covered.',
  },
  {
    fingerprint: 'src/app.ts:15:cross-cutting',
    severity: 'INFORMATIONAL',
    action: 'skipped',
    reason: 'Non-blocking informational note under read-only verification; tracked as visible follow-up.',
  },
  {
    fingerprint: 'src/app.ts:20:cross-cutting',
    severity: 'INFORMATIONAL',
    action: 'skipped',
    reason: 'Non-blocking informational note under read-only verification; bounded fallback edge case tracked.',
  },
  {
    fingerprint: 'src/app.ts:25:cross-cutting',
    severity: 'INFORMATIONAL',
    action: 'skipped',
    reason: 'Non-blocking informational note under read-only verification; bounded edge case tracked.',
  },
];

describe.skipIf(process.platform === 'win32')('informational-only review rounds with verified owner rulings', () => {
  test('2. Genuine unresolved blocker stays strictly refused even when informational notes are ruled', () => {
    // 2a: CRITICAL blocking finding open alongside a ruled informational note
    const fBlk = makeFixture('fix/genuine-blocker');
    expect(runBin(fBlk, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fBlk.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logDerivedReviewRow(fBlk, 'review', { pass: 1 }, [{ fingerprint: 'src/app.ts:1:r1', severity: 'CRITICAL', action: 'fixed' }], 'p1.jsonl');
    const h2 = fBlk.commitFile('src/app.ts', fs.readFileSync(path.join(fBlk.dir, 'src/app.ts'), 'utf8') + 'export const b1 = 1;\n', 'fix: r1');
    const p2Out = path.join(fBlk.workDir, 'p2');
    expect(runBin(fBlk, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logDerivedReviewRow(fBlk, 'review', { pass: 2 }, [
      { fingerprint: 'src/app.ts:5:testing', severity: 'INFORMATIONAL', action: 'skipped', reason: 'Informational note.' },
      { fingerprint: 'src/app.ts:8:correctness', severity: 'CRITICAL', action: 'open', blocking: true, reason: 'Unresolved crash bug.' },
    ], 'p2.jsonl');
    ruleFinding(fBlk, 'src/app.ts:5:testing', h2.head);
    const sumBlk = readBranchRoundSummary(fBlk.dir, fBlk.env)!;
    expect(sumBlk.evidence.valid).toBe(false);
    expect(sumBlk.unresolved_blockers).toEqual(['src/app.ts:8:correctness']);
    expect(unresolvedCapStopAt(fBlk.dir, fBlk.env, { head: h2.head }).blocked).toBe(true);

    // 2b: Gate-tagged and reopened findings stay refused even with INFORMATIONAL severity + gstack-approvals rule
    for (const [label, finding] of [
      ['gate', { fingerprint: 'src/app.ts:6:gate', severity: 'INFORMATIONAL', action: 'skipped', gate: 'ship-policy', reason: 'Gate finding.' }],
      ['reopened', { fingerprint: 'src/app.ts:9:testing', severity: 'INFORMATIONAL', action: 'skipped', reopened: true, reason: 'Reopened harm.' }],
    ] as const) {
      const fBad = makeFixture(`fix/blocker-${label}`);
      logDerivedReviewRow(fBad, 'review', { pass: 1 }, [finding], `p1-${label}.jsonl`);
      ruleFinding(fBad, finding.fingerprint, fBad.head());
      expect(readBranchRoundSummary(fBad.dir, fBad.env)!.evidence.valid, `${label} must stay refused`).toBe(false);
    }

    // 2c: Catastrophic finding even with INFORMATIONAL severity is a genuine blocker (cannot be bypassed by ruling other notes)
    const fCat = makeFixture('fix/blocker-catastrophic');
    logDerivedReviewRow(fCat, 'review', { pass: 1 }, [
      { fingerprint: 'src/app.ts:5:testing', severity: 'INFORMATIONAL', action: 'skipped', reason: 'Informational note.' },
      { fingerprint: 'src/app.ts:7:data-loss', severity: 'INFORMATIONAL', action: 'skipped', catastrophic: true, reason: 'Data-loss risk.' },
    ], 'p1-cat.jsonl');
    ruleFinding(fCat, 'src/app.ts:5:testing', fCat.head());
    const sumCat = readBranchRoundSummary(fCat.dir, fCat.env)!;
    expect(sumCat.evidence.valid).toBe(false);
    expect(sumCat.unresolved_blockers).toEqual(['src/app.ts:7:data-loss']);
  }, 120_000);

  test('3. Missing, corrupted, scalar, unlocated, incomplete, empty, and spoofed evidence stay strictly refused', () => {
    // 3a: Deleted or corrupted findings_file (derivedFileFailed) -> refused even when ruled
    const fCorrupt = makeFixture('fix/corrupt-findings-file');
    const logged = logDerivedReviewRow(fCorrupt, 'review', { pass: 1 }, [FIVE_INFO_NOTES[0]!], 'p1.jsonl');
    ruleFinding(fCorrupt, FIVE_INFO_NOTES[0]!.fingerprint, fCorrupt.head());
    expect(readBranchRoundSummary(fCorrupt.dir, fCorrupt.env)!.evidence.valid).toBe(true);
    // Corrupt findings_file (sha256 mismatch) -> must fail closed
    fs.writeFileSync(logged.findingsPath!, JSON.stringify({ ...FIVE_INFO_NOTES[0]!, reason: 'tampered' }) + '\n');
    expect(readBranchRoundSummary(fCorrupt.dir, fCorrupt.env)!.evidence.valid).toBe(false);
    expect(readBranchRoundSummary(fCorrupt.dir, fCorrupt.env)!.unlocated_blocking).toBe(true);
    // Delete findings_file -> must fail closed
    fs.unlinkSync(logged.findingsPath!);
    expect(readBranchRoundSummary(fCorrupt.dir, fCorrupt.env)!.evidence.valid).toBe(false);

    // 3b: Scalar numeric findings: 5 -> refused
    const fScalar = makeFixture('fix/scalar-findings');
    logDerivedReviewRow(fScalar, 'review', { pass: 1, status: 'issues_open', findings: 5, findings_open: 5, unresolved: 5 });
    expect(readBranchRoundSummary(fScalar.dir, fScalar.env)!.evidence.valid).toBe(false);

    // 3c: Anonymous / unlocated informational finding (no fingerprint/path or ?:: or ?:10:testing) -> refused
    for (const [tag, badFinding] of [
      ['anonymous', { severity: 'INFORMATIONAL', action: 'skipped', reason: 'no location' }],
      ['qmark', { fingerprint: '?::', severity: 'INFORMATIONAL', action: 'skipped', reason: 'placeholder fp' }],
      ['unlocated-line', { line: 10, category: 'testing', severity: 'INFORMATIONAL', action: 'skipped', reason: 'missing path' }],
    ] as const) {
      const fAnon = makeFixture(`fix/unloc-${tag}`);
      logDerivedReviewRow(fAnon, 'review', { pass: 1 }, [badFinding], `p1-${tag}.jsonl`);
      expect(readBranchRoundSummary(fAnon.dir, fAnon.env)!.evidence.valid, `${tag} must fail closed`).toBe(false);
    }

    // 3d: Incomplete round (completed: false) -> refused even when all informational notes are ruled
    const fInc = makeFixture('fix/incomplete-info');
    logDerivedReviewRow(fInc, 'review', { pass: 1, completed: false, converged: false }, [FIVE_INFO_NOTES[0]!], 'p1.jsonl');
    ruleFinding(fInc, FIVE_INFO_NOTES[0]!.fingerprint, fInc.head());
    expect(readBranchRoundSummary(fInc.dir, fInc.env)!.evidence.valid).toBe(false);

    // 3e: Empty findings: [] with status='issues_open' and spoofed non_blocking_open in review-rounds ledger -> refused
    const fEmpty = makeFixture('fix/empty-issues-open');
    expect(runBin(fEmpty, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fEmpty.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logDerivedReviewRow(fEmpty, 'review', { pass: 1, status: 'issues_open', findings: [], findings_open: 0, unresolved: 0 });
    ruleFinding(fEmpty, 'src/app.ts:5:testing', fEmpty.head());
    // Spoof non_blocking_open directly into persisted review-rounds JSON
    const locEmpty = branchRoundsPath(fEmpty.dir, fEmpty.env);
    const rawLedger = JSON.parse(fs.readFileSync(locEmpty.file, 'utf8'));
    rawLedger.rounds[0].non_blocking_open = ['src/app.ts:5:testing'];
    fs.writeFileSync(locEmpty.file, JSON.stringify(rawLedger, null, 2) + '\n');
    expect(readBranchRoundSummary(fEmpty.dir, fEmpty.env)!.evidence.valid).toBe(false);
  }, 120_000);

  test('3b. Disallowed actions/states, rank-4 critical mismatch, duplicate-pass union, and contradictory counts stay fail-closed', () => {
    // 3f: Non-blocking finding with disallowed actions/types/tokens omits non_blocking_open both unruled and ruled
    for (const [actTag, badItem] of [
      ['open', { fingerprint: 'src/app.ts:5:testing', severity: 'INFORMATIONAL', action: 'open', reason: 'Unclassified open item.' }],
      ['kept', { fingerprint: 'src/app.ts:5:testing', severity: 'INFORMATIONAL', action: 'kept', reason: 'Bare kept on non-gate finding.' }],
      ['bad-status', { fingerprint: 'src/app.ts:5:testing', severity: 'INFORMATIONAL', action: 'skipped', status: 'pending', reason: 'Unexpected status token.' }],
      ['bad-disp', { fingerprint: 'src/app.ts:5:testing', severity: 'INFORMATIONAL', action: 'skipped', disposition: 'unresolved', reason: 'Unexpected disposition token.' }],
      ['non-bool-blocking', { fingerprint: 'src/app.ts:5:testing', severity: 'INFORMATIONAL', action: 'skipped', blocking: 'true', reason: 'Non-boolean blocking field.' }],
      ['non-str-status', { fingerprint: 'src/app.ts:5:testing', severity: 'INFORMATIONAL', action: 'skipped', status: 123, reason: 'Non-string status field.' }],
      ['non-str-disp', { fingerprint: 'src/app.ts:5:testing', severity: 'INFORMATIONAL', action: 'skipped', disposition: ['open'], reason: 'Non-string disposition field.' }],
      ['rank4-tier-stated-no', { fingerprint: 'src/app.ts:5:testing', severity: 'HIGH', severity_tier: 'CRITICAL', stated: { blocks: 'no' }, action: 'skipped', reason: 'Rank-4 tier claiming non-blocking.' }],
    ] as const) {
      const fAct = makeFixture(`fix/info-action-${actTag}`);
      logDerivedReviewRow(fAct, 'review', { pass: 1 }, [badItem], `p1-${actTag}.jsonl`);
      const unruledSum = readBranchRoundSummary(fAct.dir, fAct.env)!;
      expect(unruledSum.records[0]?.non_blocking_open, `${actTag} unruled must omit non_blocking_open`).toBeUndefined();
      expect(unruledSum.evidence.valid, `${actTag} unruled must stay refused`).toBe(false);
      ruleFinding(fAct, 'src/app.ts:5:testing', fAct.head());
      expect(readBranchRoundSummary(fAct.dir, fAct.env)!.evidence.valid, `${actTag} ruled must stay refused`).toBe(false);
    }

    // 3f2: Derived row with critical: 1 alongside closed HIGH blocking=true + ruled informational note stays refused (critical counts rank-4 only)
    const fCritHigh = makeFixture('fix/derived-critical-vs-high');
    logDerivedReviewRow(fCritHigh, 'review', { pass: 1 }, [
      { fingerprint: 'src/app.ts:1:bug', severity: 'HIGH', blocking: true, action: 'fixed', reason: 'Fixed high issue.' },
      FIVE_INFO_NOTES[0]!,
    ], 'p1-high.jsonl');
    const critLogFile = branchRoundsPath(fCritHigh.dir, fCritHigh.env).reviewLog;
    const critRows = fs.readFileSync(critLogFile, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
    critRows[critRows.length - 1]!.critical = 1;
    fs.writeFileSync(critLogFile, critRows.map(r => JSON.stringify(r)).join('\n') + '\n');
    ruleFinding(fCritHigh, FIVE_INFO_NOTES[0]!.fingerprint, fCritHigh.head());
    expect(readBranchRoundSummary(fCritHigh.dir, fCritHigh.env)!.evidence.valid).toBe(false);

    // 3f3: Duplicate same-pass informational rows union non_blocking_open (both must be ruled), and an uncertifiable empty row keeps dupPass refused
    const fDup = makeFixture('fix/dup-pass-info-merge');
    logDerivedReviewRow(fDup, 'review', { pass: 1 }, [FIVE_INFO_NOTES[0]!], 'p1a.jsonl');
    logDerivedReviewRow(fDup, 'review', { pass: 1 }, [FIVE_INFO_NOTES[1]!], 'p1b.jsonl');
    ruleFinding(fDup, FIVE_INFO_NOTES[0]!.fingerprint, fDup.head());
    expect(readBranchRoundSummary(fDup.dir, fDup.env)!.evidence.valid).toBe(false);
    ruleFinding(fDup, FIVE_INFO_NOTES[1]!.fingerprint, fDup.head());
    expect(readBranchRoundSummary(fDup.dir, fDup.env)!.evidence.valid).toBe(true);
    // Adding an uncertifiable empty issues_open row on the same pass strips non_blocking_open and refuses certification
    logDerivedReviewRow(fDup, 'review', { pass: 1, status: 'issues_open', findings: [], findings_open: 0, unresolved: 0 });
    expect(readBranchRoundSummary(fDup.dir, fDup.env)!.evidence.valid).toBe(false);

    // 3g: Contradictory/malformed blocker/open counts (findings_open, blocking_count, blocking_found, unrecorded, critical, negative) stay refused
    for (const [label, extraPayload, useFindingsFile, patchRow] of [
      ['findings-open-mismatch', { status: 'issues_open', findings_open: 2, unresolved: 2, findings: [FIVE_INFO_NOTES[0]!] }, false, null],
      ['inline-blocking-count', { status: 'issues_open', blocking_count: 1, findings_open: 1, unresolved: 1, findings: [FIVE_INFO_NOTES[0]!] }, false, null],
      ['inline-critical-count', { status: 'issues_open', findings_open: 1, unresolved: 1, findings: [FIVE_INFO_NOTES[0]!] }, false, { critical: 1 }],
      ['derived-blocking-count', { blocking_count: 1 }, true, null],
      ['derived-unrecorded', { unrecorded: 1 }, true, null],
      ['derived-blocking-found', { blocking_found: 1 }, true, null],
      ['inline-unrecorded-blocking-found', { status: 'issues_open', findings_open: 1, unresolved: 1, unrecorded: 1, blocking_found: 1, findings: [FIVE_INFO_NOTES[0]!] }, false, null],
      ['negative-findings-open', { status: 'issues_open', findings_open: 1, unresolved: 1, findings: [FIVE_INFO_NOTES[0]!] }, false, { findings_open: -1 }],
    ] as const) {
      const fMismatch = makeFixture(`fix/count-${label}`);
      logDerivedReviewRow(
        fMismatch,
        'review',
        { pass: 1, ...extraPayload },
        useFindingsFile ? [FIVE_INFO_NOTES[0]!] : undefined,
        useFindingsFile ? `p1-${label}.jsonl` : undefined,
      );
      if (patchRow) {
        const logFile = branchRoundsPath(fMismatch.dir, fMismatch.env).reviewLog;
        const rows = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
        Object.assign(rows[rows.length - 1]!, patchRow);
        fs.writeFileSync(logFile, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
      }
      ruleFinding(fMismatch, FIVE_INFO_NOTES[0]!.fingerprint, fMismatch.head());
      expect(readBranchRoundSummary(fMismatch.dir, fMismatch.env)!.evidence.valid, `${label} must stay refused`).toBe(false);
    }
  }, 120_000);

  test('3c. Noted/deferred non-blocking cells, inline note-mask refusals, mixed derived closed+open rows, and verified outside-diff deferrals', () => {
    // Open action='noted' and below-floor action='deferred' (without blocking:false): refused unruled, certified once ruled at exact head
    for (const [tag, item] of [
      ['noted', { fingerprint: 'src/app.ts:2:note', severity: 'INFORMATIONAL', action: 'noted', reason: 'Open non-blocking note.' }],
      ['deferred', { fingerprint: 'src/app.ts:2:defer', severity: 'INFORMATIONAL', action: 'deferred', reason: 'Open below-floor deferral.' }],
    ] as const) {
      const fCell = makeFixture(`fix/info-cell-${tag}`);
      logDerivedReviewRow(fCell, 'review', { pass: 1 }, [item], `p1-${tag}.jsonl`);
      expect(readBranchRoundSummary(fCell.dir, fCell.env)!.evidence.valid, `unruled ${tag} must stay refused`).toBe(false);
      ruleFinding(fCell, item.fingerprint, fCell.head());
      expect(readBranchRoundSummary(fCell.dir, fCell.env)!.evidence.valid, `ruled ${tag} must certify`).toBe(true);
    }

    // Inline note-mask rows with already-closed blocking:false action='noted'|'deferred' and findings_open:1 stay refused even when ruled
    for (const act of ['noted', 'deferred'] as const) {
      const fMask = makeFixture(`fix/inline-notemask-${act}`);
      logDerivedReviewRow(fMask, 'review', {
        pass: 1,
        status: 'issues_open',
        findings_open: 1,
        unresolved: 1,
        findings: [{ fingerprint: 'src/app.ts:2:nit', severity: 'INFORMATIONAL', blocking: false, action: act, reason: 'Already-closed note.' }],
      });
      ruleFinding(fMask, 'src/app.ts:2:nit', fMask.head());
      expect(readBranchRoundSummary(fMask.dir, fMask.env)!.evidence.valid, `inline note-mask ${act} must stay refused`).toBe(false);
    }

    // Derived row mixing an already-closed unfingerprinted blocking:false note with an open skipped note certifies once the open note is ruled
    const fMixed = makeFixture('fix/derived-mixed-closed-note');
    logDerivedReviewRow(fMixed, 'review', { pass: 1 }, [
      { severity: 'INFORMATIONAL', blocking: false, action: 'noted', reason: 'Already-closed unfingerprinted note.' },
      FIVE_INFO_NOTES[0]!,
    ], 'p1-mixed.jsonl');
    expect(readBranchRoundSummary(fMixed.dir, fMixed.env)!.evidence.valid).toBe(false);
    ruleFinding(fMixed, FIVE_INFO_NOTES[0]!.fingerprint, fMixed.head());
    expect(readBranchRoundSummary(fMixed.dir, fMixed.env)!.evidence.valid).toBe(true);

    // Derived row mixing a verified outside-diff deferred CRITICAL blocker with an open informational note certifies once the informational note is ruled
    const fOut = makeFixture('fix/derived-outside-diff-defer');
    fOut.git('checkout', '-q', 'main');
    fOut.commitFile('src/outside.ts', 'export const preExisting = 1;\n', 'chore: outside-diff file on main');
    fOut.git('push', '-q', 'origin', 'main');
    fOut.git('checkout', '-q', 'fix/derived-outside-diff-defer');
    fOut.git('merge', '--no-edit', '-q', 'main');
    logDerivedReviewRow(fOut, 'review', { pass: 1 }, [
      { fingerprint: 'src/outside.ts:1:bug', path: 'src/outside.ts', line: 1, severity: 'CRITICAL', blocking: true, action: 'deferred', locus: 'outside', scope: 'defer', reason: 'Pre-existing outside diff.' },
      FIVE_INFO_NOTES[0]!,
    ], 'p1-outside.jsonl');
    expect(readBranchRoundSummary(fOut.dir, fOut.env, { base: 'main' })!.evidence.valid).toBe(false);
    ruleFinding(fOut, FIVE_INFO_NOTES[0]!.fingerprint, fOut.head());
    expect(readBranchRoundSummary(fOut.dir, fOut.env, { base: 'main' })!.evidence.valid).toBe(true);
  }, 120_000);

  test('4. Stale-head dispositions (ancestor commit, advanced HEAD, unrelated commit, self-actor) are strictly refused', () => {
    // 4a: Rulings recorded on older ancestor commit H1 MUST NOT certify Pass 2 at 2/2 cap on newer commit H2
    const fStale = makeFixture('fix/stale-head-rulings');
    expect(runBin(fStale, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fStale.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logDerivedReviewRow(fStale, 'review', { pass: 1 }, [{ fingerprint: 'src/app.ts:1:r1', severity: 'CRITICAL', action: 'fixed' }], 'p1.jsonl');
    const h1 = fStale.head();
    for (const note of FIVE_INFO_NOTES) {
      ruleFinding(fStale, note.fingerprint, h1);
    }
    const h2 = fStale.commitFile('src/app.ts', fs.readFileSync(path.join(fStale.dir, 'src/app.ts'), 'utf8') + 'export const nextCommit = 2;\n', 'feat: advance to h2');
    const p2Out = path.join(fStale.workDir, 'p2');
    expect(runBin(fStale, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logDerivedReviewRow(fStale, 'review', { pass: 2 }, FIVE_INFO_NOTES, 'p2.jsonl');

    const staleSum = readBranchRoundSummary(fStale.dir, fStale.env)!;
    expect(staleSum.evidence.valid).toBe(false);

    // 4b: Self-ruling by gstack actor at exact H2 is refused by CLI and ignored even if injected -> still refused
    const selfRun = runBin(fStale, 'gstack-approvals', [
      'rule',
      '--finding', FIVE_INFO_NOTES[0]!.fingerprint,
      '--head', h2.head,
      '--reason', 'self-ruled',
      '--words', 'self ruled',
      '--by', 'gstack',
    ]);
    expect(selfRun.status).not.toBe(EXIT.ok);
    expect(readBranchRoundSummary(fStale.dir, fStale.env)!.evidence.valid).toBe(false);

    // 4c: Ruling on an unrelated sibling commit in the same repository does NOT certify H2
    fStale.git('checkout', '-qb', 'alt-sibling', 'main');
    const altSha = fStale.commitFile('src/other.ts', 'export const other = 1;\n', 'feat: unrelated sibling').head;
    fStale.git('checkout', '-q', 'fix/stale-head-rulings');
    for (const note of FIVE_INFO_NOTES) {
      ruleFinding(fStale, note.fingerprint, altSha);
    }
    expect(readBranchRoundSummary(fStale.dir, fStale.env)!.evidence.valid).toBe(false);

    // 4d: Exact-head rulings at H2 certify H2, then advancing HEAD to H3 invalidates evidence
    for (const note of FIVE_INFO_NOTES) {
      ruleFinding(fStale, note.fingerprint, h2.head);
    }
    expect(readBranchRoundSummary(fStale.dir, fStale.env)!.evidence.valid).toBe(true);
    fStale.commitFile('src/app.ts', fs.readFileSync(path.join(fStale.dir, 'src/app.ts'), 'utf8') + 'export const postRuled = 3;\n', 'feat: advance to h3');
    const afterH3 = readBranchRoundSummary(fStale.dir, fStale.env)!;
    expect(afterH3.evidence.valid).toBe(false);
    expect(afterH3.evidence.invalidated_by_tree_change).toBe(true);
  }, 120_000);

});
