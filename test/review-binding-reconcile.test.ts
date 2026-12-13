import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runScriptSync } from '../lib/script-invocation';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

interface Fx {
  work: string;
  state: string;
  runDir: string;
  env: Record<string, string>;
  git: (...args: string[]) => string;
  bin: (name: string, args: string[]) => { status: number; stdout: string; stderr: string };
}

function makeFixture(): Fx {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-reconcile-'));
  dirs.push(base);
  const work = path.join(base, 'repo');
  const state = path.join(base, 'state');
  const runDir = path.join(base, 'run');
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    GSTACK_STATE_ROOT: state,
    GSTACK_HOME: state,
    GSTACK_TEST_SESSION_KIND: 'interactive',
  };
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: work, env, encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  const bin = (name: string, args: string[]) => {
    const r = runScriptSync(path.join(BIN, name), args, { cwd: work, env, encoding: 'utf8', timeout: 60_000 });
    return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  git('init', '-b', 'main');
  git('config', 'user.email', 'dev@example.com');
  git('config', 'user.name', 'Test Dev');
  fs.mkdirSync(path.join(work, 'src'), { recursive: true });
  fs.writeFileSync(path.join(work, 'src', 'app.ts'), 'export const value = 1;\n');
  git('add', '.');
  git('commit', '-m', 'init');
  git('checkout', '-b', 'feat/review-check');
  fs.writeFileSync(path.join(work, 'src', 'app.ts'), 'export const value = 2;\n');
  git('add', '.');
  git('commit', '-m', 'update app value');
  return { work, state, runDir, env, git, bin };
}

function reviewLogPath(f: Fx): string {
  const slug = f.bin('gstack-slug', ['--get', 'REPO_SLUG']).stdout.trim();
  const branch = f.git('symbolic-ref', '--short', 'HEAD').replace(/\//g, '-');
  return path.join(f.state, 'projects', slug, `${branch}-reviews.jsonl`);
}

interface PassSpec {
  passName: string;
  readers: Array<{
    reader: string;
    role: 'specialist-batched' | 'red-team' | 'adversarial-native' | 'outside-voice' | 'targeted';
    stage: 'specialists' | 'red-team' | 'voices';
    complete: boolean;
    reply?: string;
    state?: string;
    unavailable?: string;
  }>;
  auditExtra?: boolean;
  voicesOnly?: boolean;
}

function buildPassDir(f: Fx, spec: PassSpec): { dir: string; ledger: string; merged: string; judged: string; tree: string; head: string } {
  const dir = path.join(f.runDir, spec.passName);
  fs.mkdirSync(dir, { recursive: true });
  const ledger = path.join(dir, 'review-ledger.jsonl');
  const merged = path.join(dir, 'merged.jsonl');
  const judged = path.join(dir, 'judged.jsonl');
  const diffBase = f.git('merge-base', 'main', 'HEAD');
  const head = f.git('rev-parse', 'HEAD');
  const tree = f.git('rev-parse', 'HEAD^{tree}');
  const realWork = fs.realpathSync(f.work);
  const emptyFindings = path.join(dir, 'prior-findings.jsonl');
  fs.writeFileSync(emptyFindings, '');
  const manifestReaders: Record<string, unknown>[] = [];
  if (spec.auditExtra) {
    const extraPrompt = path.join(dir, 'audit-plan.md');
    fs.writeFileSync(extraPrompt, '# Optional audit slot\n');
    manifestReaders.push({ reader: 'audit/plan', stage: 'first', title: 'audit plan', state: 'collected', prompt_file: extraPrompt });
  }
  for (const r of spec.readers) {
    const renderArgs = ['render', '--role', r.role, '--diff-base', diffBase, '--out', dir];
    if (r.role === 'specialist-batched') renderArgs.push('--checklists', 'testing,security');
    if (r.role === 'red-team') renderArgs.push('--findings-file', emptyFindings, '--specialists', '1');
    if (r.role === 'targeted') renderArgs.push('--classes', 'auth');
    if (!r.complete) {
      manifestReaders.push({ reader: r.reader, role: r.role, stage: r.stage, title: `ship ${spec.passName} ${r.reader}`, state: r.state ?? 'planned', effort: 'full' });
      continue;
    }
    const ren = f.bin('gstack-review-dispatch', renderArgs);
    expect(ren.status, ren.stderr).toBe(0);
    const fileMatch = /BRIEF: .*?file=(\S+)/.exec(ren.stdout);
    expect(fileMatch).not.toBeNull();
    const briefPath = fileMatch![1]!;
    const sent = f.bin('gstack-review-dispatch', ['sent', '--ledger', ledger, '--role', r.role, '--sent', briefPath]);
    expect(sent.status, sent.stderr).toBe(0);
    const replyPath = path.join(dir, `${r.reader}.reply.txt`);
    const cleanLine = r.role === 'outside-voice' ? 'Recommendation: proceed with no blockers' : 'NO FINDINGS';
    const replyText = r.reply ?? `REVIEWED_TREE: ${tree} ${realWork}\nREVIEW_VERDICT: blocking=0\n${cleanLine}\n`;
    fs.writeFileSync(replyPath, replyText);
    const colArgs = ['collect', '--ledger', ledger, '--role', r.role, '--output', replyPath, '--merged', merged];
    if (r.unavailable) colArgs.push('--unavailable', r.unavailable);
    if (r.role === 'outside-voice' && !r.unavailable) colArgs.push('--outside-model', 'openai/gpt-6.3-astra', '--native-model', 'google/gemini-4-neon');
    const col = f.bin('gstack-review-dispatch', colArgs);
    expect(col.status, col.stdout + col.stderr).toBe(0);
    manifestReaders.push({ reader: r.reader, role: r.role, stage: r.stage, title: `ship ${spec.passName} ${r.reader}`, state: 'collected', effort: 'full', file: briefPath });
  }
  const hasMerged = fs.existsSync(merged) && fs.readFileSync(merged, 'utf8').trim().length > 0;
  if (hasMerged) {
    const lines = fs.readFileSync(merged, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { id: string; label: string });
    fs.writeFileSync(judged, lines.map(l => JSON.stringify({ id: l.id, severity: l.label })).join('\n') + '\n');
  } else {
    fs.writeFileSync(merged, '');
  }
  const j = f.bin('gstack-review-dispatch', ['judge', '--ledger', ledger, '--merged', merged, '--judged', judged]);
  expect(j.status, j.stdout + j.stderr).toBe(0);
  fs.writeFileSync(path.join(dir, 'pass-manifest.json'), JSON.stringify({
    v: 1,
    pass: spec.passName,
    out: dir,
    ledger,
    merged,
    base: 'main',
    diff_base: diffBase,
    root: f.work,
    next: 'full',
    ...(spec.voicesOnly ? { voices_only: true } : {}),
    readers: manifestReaders,
  }, null, 2));
  return { dir, ledger, merged, judged, tree, head };
}

describe('Fix 1: write-time via:ship/pass binding and fail-closed validation', () => {
  test('auto-binds via:ship and pass from a clean verified p1/review-ledger.jsonl and rejects conflicting pass or via', () => {
    const f = makeFixture();
    const p1 = buildPassDir(f, {
      passName: 'p1',
      auditExtra: true,
      readers: [
        { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', complete: true },
        { reader: 'red-team', role: 'red-team', stage: 'red-team', complete: true },
        { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', complete: true },
        { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', complete: true },
      ],
    });
    const start = f.bin('gstack-review-log', ['--start', 'review']);
    expect(start.status, start.stderr).toBe(0);
    const tok = start.stdout.trim();

    // Conflicting explicit pass is refused without consuming the start token.
    const badPass = f.bin('gstack-review-log', [JSON.stringify({ skill: 'review', pass: 2, completed: true, converged: true }), '--finish', tok, '--findings', p1.ledger]);
    expect(badPass.status).toBe(1);
    expect(badPass.stderr).toContain('contradicts pass ledger p1');

    // Conflicting non-ship via is refused without consuming the start token.
    const badVia = f.bin('gstack-review-log', [JSON.stringify({ skill: 'review', via: 'manual', completed: true, converged: true }), '--finish', tok, '--findings', p1.ledger]);
    expect(badVia.status).toBe(1);
    expect(badVia.stderr).toContain('requires via:"ship"');

    // Clean finish omitting via and pass auto-stamps via:"ship" and pass:1 using the preserved start token.
    const ok = f.bin('gstack-review-log', [JSON.stringify({ skill: 'review', completed: true, converged: true }), '--finish', tok, '--findings', p1.ledger]);
    expect(ok.status, ok.stderr).toBe(0);
    const rows = fs.readFileSync(reviewLogPath(f), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ skill: 'review', via: 'ship', pass: 1, status: 'clean', status_source: 'derived', review_binding: { state: 'verified' } });
  });

  test('refuses new unbound finish rows in an active ship context and preserves the start token', () => {
    const f = makeFixture();
    const head = f.git('rev-parse', 'HEAD');
    const now = new Date().toISOString();
    fs.writeFileSync(path.resolve(f.work, f.git('rev-parse', '--git-path', 'gstack-ship-run')), JSON.stringify({
      v: 1, run: 'ship-bind-test', state: 'open', head, started_at: now, beat_at: now,
    }));
    const start = f.bin('gstack-review-log', ['--start', 'review']);
    expect(start.status, start.stderr).toBe(0);
    const tok = start.stdout.trim();

    const unbound = f.bin('gstack-review-log', [JSON.stringify({ skill: 'review', status: 'issues_open', unresolved: 7, completed: true, converged: false }), '--finish', tok]);
    expect(unbound.status).toBe(1);
    expect(unbound.stderr).toContain('unbound ship review row');
    expect(fs.existsSync(reviewLogPath(f))).toBe(false);

    // Providing a valid pass auto-stamps via:"ship" and consumes the preserved token.
    const bound = f.bin('gstack-review-log', [JSON.stringify({ skill: 'review', pass: 1, status: 'issues_open', unresolved: 7, completed: true, converged: false }), '--finish', tok]);
    expect(bound.status, bound.stderr).toBe(0);
    const row = JSON.parse(fs.readFileSync(reviewLogPath(f), 'utf8').trim());
    expect(row).toMatchObject({ skill: 'review', via: 'ship', pass: 1, unresolved: 7 });
  });

  test('standalone /review after a finished /ship at the same HEAD logs cleanly when no /ship run is open', () => {
    const f = makeFixture();
    const tShip = f.bin('gstack-review-log', ['--start', 'ship']).stdout.trim();
    expect(f.bin('gstack-review-log', [JSON.stringify({ skill: 'ship', status: 'clean' }), '--finish', tShip]).status).toBe(0);
    const tPrev = f.bin('gstack-review-log', ['--start', 'review']).stdout.trim();
    expect(f.bin('gstack-review-log', [JSON.stringify({ skill: 'review', via: 'ship', pass: 1, status: 'clean', completed: true, converged: true }), '--finish', tPrev]).status).toBe(0);

    // No open gstack-ship-run record: standalone /review at the same HEAD must succeed without via/pass.
    const tStandalone = f.bin('gstack-review-log', ['--start', 'review']).stdout.trim();
    const standalone = f.bin('gstack-review-log', [JSON.stringify({ skill: 'review', status: 'issues_found', critical: 1, findings: [{ severity: 'CRITICAL', summary: 'standalone finding' }], completed: true, converged: true }), '--finish', tStandalone]);
    expect(standalone.status, standalone.stderr).toBe(0);
    const rows = fs.readFileSync(reviewLogPath(f), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const last = rows.at(-1);
    expect(last.skill).toBe('review');
    expect(last.via).toBeUndefined();
    expect(last.pass).toBeUndefined();
  });

  test('distinguishes optional audit slots from missing required readers (5 listed/4 verified vs 4 listed/3 collected) and rejects raw merged counts (2 vs 13 -> 13/13)', () => {
    const f = makeFixture();
    // 4 listed required readers, only 3 collected (red-team missing): MUST refuse at write time.
    const incomplete = buildPassDir(f, {
      passName: 'p4',
      readers: [
        { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', complete: true },
        { reader: 'red-team', role: 'red-team', stage: 'red-team', complete: false, state: 'planned' },
        { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', complete: true },
        { reader: 'targeted', role: 'targeted', stage: 'voices', complete: true },
      ],
    });
    const findings4 = path.join(incomplete.dir, 'findings.jsonl');
    fs.writeFileSync(findings4, '');
    const tok4 = f.bin('gstack-review-log', ['--start', 'review']).stdout.trim();
    const refusedPartial = f.bin('gstack-review-log', [JSON.stringify({ skill: 'review', completed: true, converged: true }), '--finish', tok4, '--findings', findings4]);
    expect(refusedPartial.status).toBe(1);
    expect(refusedPartial.stderr).toContain('missing required reader(s): red-team');

    // 5 listed required readers, only 4 verified (targeted failed/missing): MUST refuse at write time.
    const fiveFour = buildPassDir(f, {
      passName: 'p5',
      readers: [
        { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', complete: true },
        { reader: 'red-team', role: 'red-team', stage: 'red-team', complete: true },
        { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', complete: true },
        { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', complete: true },
        { reader: 'targeted', role: 'targeted', stage: 'voices', complete: false, state: 'failed' },
      ],
    });
    const findings5 = path.join(fiveFour.dir, 'findings.jsonl');
    fs.writeFileSync(findings5, '');
    const refusedFiveFour = f.bin('gstack-review-log', [JSON.stringify({ skill: 'review', completed: true, converged: true }), '--finish', tok4, '--findings', findings5]);
    expect(refusedFiveFour.status).toBe(1);
    expect(refusedFiveFour.stderr).toContain('missing required reader(s): targeted');

    // Echoed raw merged.jsonl counts (13 raw lines: first claiming 2, then echoing 13/13): BOTH refused!
    const rawMerged = path.join(f.runDir, 'raw-merged.jsonl');
    const rawLines = Array.from({ length: 13 }, (_, i) => JSON.stringify({
      id: `specialist-batched#${i + 1}`,
      reader: 'specialist-batched',
      label: 'HIGH',
      raw: `src/app.ts:${i + 1} raw collected line ${i + 1}`,
      output_sha256: 'a'.repeat(64),
    }));
    fs.writeFileSync(rawMerged, rawLines.join('\n') + '\n');
    const claimed2 = f.bin('gstack-review-log', [JSON.stringify({ skill: 'review', issues_found: 2, unresolved: 2, completed: true, converged: false }), '--finish', tok4, '--findings', rawMerged]);
    expect(claimed2.status).toBe(1);
    expect(claimed2.stderr).toContain('raw collected merged.jsonl lines (13)');
    const echoed13 = f.bin('gstack-review-log', [JSON.stringify({ skill: 'review', status: 'issues_open', issues_found: 13, unresolved: 13, completed: true, converged: true }), '--finish', tok4, '--findings', rawMerged]);
    expect(echoed13.status).toBe(1);
    expect(echoed13.stderr).toContain('raw collected merged.jsonl lines (13)');
  });
});

describe('Fix 3 (Synthetic Control 1): read-only reconciliation of verified derived rows missing via/pass + negative controls', () => {
  function setupReconcileCase(opts?: {
    rowPatch?: Record<string, unknown>;
    findingsContent?: string;
    postCommit?: { file: string; content: string };
    uncommittedFile?: { file: string; content: string };
    untrackedFile?: { file: string; content: string };
    missingReader?: boolean;
    duplicateRow?: boolean;
  }) {
    const f = makeFixture();
    const since = new Date(Date.now() - 60_000).toISOString();
    const p1 = buildPassDir(f, {
      passName: 'p1',
      auditExtra: true,
      readers: [
        { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', complete: true },
        { reader: 'red-team', role: 'red-team', stage: 'red-team', complete: !opts?.missingReader },
        { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', complete: true },
        { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', complete: true },
      ],
    });
    const findingsFile = path.join(p1.dir, 'findings.jsonl');
    fs.writeFileSync(findingsFile, opts?.findingsContent ?? '');
    const logPath = reviewLogPath(f);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const baseRow: Record<string, unknown> = {
      skill: 'review',
      timestamp: new Date().toISOString(),
      completed: true,
      converged: true,
      status: 'clean',
      unresolved: 0,
      issues_found: 0,
      critical_gaps: 0,
      findings_total: 0,
      findings_open: 0,
      findings_resolved: 0,
      status_source: 'derived',
      findings_file: findingsFile,
      commit_full: p1.head,
      tree: p1.tree,
      wtree: p1.tree,
      dirty: false,
      review_binding: { state: 'verified', start_wtree: p1.tree, end_wtree: p1.tree, started_at: new Date().toISOString() },
      ...(opts?.rowPatch ?? {}),
    };
    const lines = opts?.duplicateRow ? [JSON.stringify(baseRow), JSON.stringify({ ...baseRow, timestamp: new Date(Date.now() + 1000).toISOString() })] : [JSON.stringify(baseRow)];
    fs.writeFileSync(logPath, lines.join('\n') + '\n');

    if (opts?.postCommit) {
      const target = path.join(f.work, opts.postCommit.file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, opts.postCommit.content);
      f.git('add', opts.postCommit.file);
      f.git('commit', '-m', `post-review edit ${opts.postCommit.file}`);
    }
    if (opts?.uncommittedFile) {
      const target = path.join(f.work, opts.uncommittedFile.file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, opts.uncommittedFile.content);
    }
    if (opts?.untrackedFile) {
      const target = path.join(f.work, opts.untrackedFile.file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, opts.untrackedFile.content);
    }
    const beforeBytes = fs.readFileSync(logPath);
    const beforeSha = createHash('sha256').update(beforeBytes).digest('hex');
    const summary = f.bin('gstack-review-scope', ['summary', '--since', since, '--run', f.runDir, '--json']);
    const afterSha = createHash('sha256').update(fs.readFileSync(logPath)).digest('hex');
    expect(afterSha).toBe(beforeSha); // Hard invariant: NEVER mutate log files.
    return { f, p1, summary };
  }

  test('positive control: clean ledger-bound derived row omitting via and pass with docs-only post-review commits reconciles read-only', () => {
    const { summary } = setupReconcileCase({
      postCommit: { file: 'docs/guide.md', content: '# Updated guide\n' },
    });
    expect(summary.status, summary.stderr).toBe(0);
    expect(summary.stderr).toContain('REVIEW_SCOPE_RECONCILED: pass=p1');
    expect(summary.stderr).not.toContain('REVIEW_ROWS_MISSING');
    const parsed = JSON.parse(summary.stdout);
    expect(parsed.passes).toBe(1);
    expect(parsed.unbound).toBeUndefined();
  });

  test('negative control: status_source claimed fails closed', () => {
    const { summary } = setupReconcileCase({ rowPatch: { status_source: 'claimed' } });
    expect(summary.status).toBe(1);
    expect(summary.stderr).toContain('REVIEW_SCOPE_INPUT');
    expect(summary.stderr).not.toContain('REVIEW_SCOPE_RECONCILED');
  });

  test('negative control: REVIEW_STATUS_MISMATCH (open finding in findings_file) fails closed', () => {
    const { summary } = setupReconcileCase({
      findingsContent: JSON.stringify({ fingerprint: 'src/app.ts:1:bug', severity: 'HIGH', action: 'open' }) + '\n',
    });
    expect(summary.status).toBe(1);
    expect(summary.stderr).toContain('REVIEW_SCOPE_INPUT');
    expect(summary.stderr).not.toContain('REVIEW_SCOPE_RECONCILED');
  });

  test('negative control: missing required reader fails closed', () => {
    const { summary } = setupReconcileCase({ missingReader: true });
    expect(summary.status).toBe(1);
    expect(summary.stderr).toContain('REVIEW_SCOPE_INPUT');
    expect(summary.stderr).not.toContain('REVIEW_SCOPE_RECONCILED');
  });

  test('negative control: post-review runtime edit (committed, uncommitted, or untracked) fails closed', () => {
    const committed = setupReconcileCase({ postCommit: { file: 'src/app.ts', content: 'export const value = 3;\n' } });
    expect(committed.summary.status).toBe(1);
    expect(committed.summary.stderr).not.toContain('REVIEW_SCOPE_RECONCILED');

    const uncommitted = setupReconcileCase({ uncommittedFile: { file: 'src/app.ts', content: 'export const value = 4;\n' } });
    expect(uncommitted.summary.status).toBe(1);
    expect(uncommitted.summary.stderr).not.toContain('REVIEW_SCOPE_RECONCILED');

    const untracked = setupReconcileCase({ untrackedFile: { file: 'src/extra.ts', content: 'export const extra = 1;\n' } });
    expect(untracked.summary.status).toBe(1);
    expect(untracked.summary.stderr).not.toContain('REVIEW_SCOPE_RECONCILED');
  }, 30_000);

  test('negative control: non-matching tree/digest and ambiguous history both fail closed', () => {
    const badTree = setupReconcileCase({ rowPatch: { tree: 'f'.repeat(40) } });
    expect(badTree.summary.status).toBe(1);
    expect(badTree.summary.stderr).not.toContain('REVIEW_SCOPE_RECONCILED');

    const ambiguous = setupReconcileCase({ duplicateRow: true });
    expect(ambiguous.summary.status).toBe(1);
    expect(ambiguous.summary.stderr).not.toContain('REVIEW_SCOPE_RECONCILED');
  });

  test('negative controls: invalid manifest shape, unlisted sibling voices ledger, and --run overlapping checkout root all fail closed', () => {
    // 1. Structurally invalid pass-manifest.json ({} missing readers array) fails closed.
    const f1 = makeFixture();
    const since1 = new Date(Date.now() - 60_000).toISOString();
    const p1 = buildPassDir(f1, {
      passName: 'p1',
      readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', complete: true }],
    });
    fs.writeFileSync(path.join(p1.dir, 'pass-manifest.json'), JSON.stringify({ v: 1, pass: 'p1' }));
    const ff1 = path.join(p1.dir, 'findings.jsonl');
    fs.writeFileSync(ff1, '');
    const tok1 = f1.bin('gstack-review-log', ['--start', 'review']).stdout.trim();
    const badMf = f1.bin('gstack-review-log', [JSON.stringify({ skill: 'review', completed: true, converged: true }), '--finish', tok1, '--findings', ff1]);
    expect(badMf.status).toBe(1);
    expect(badMf.stderr).toContain('readers array');

    // 2. --ledger p1/review-ledger.jsonl alone does NOT silently pull unlisted p1-voices off disk.
    const f2 = makeFixture();
    const since2 = new Date(Date.now() - 60_000).toISOString();
    const p1Main = buildPassDir(f2, {
      passName: 'p1',
      readers: [
        { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', complete: true },
        { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', complete: false, state: 'planned' },
      ],
    });
    buildPassDir(f2, {
      passName: 'p1-voices',
      voicesOnly: true,
      readers: [{ reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', complete: true }],
    });
    const ff2 = path.join(p1Main.dir, 'findings.jsonl');
    fs.writeFileSync(ff2, '');
    const lp2 = reviewLogPath(f2);
    fs.mkdirSync(path.dirname(lp2), { recursive: true });
    fs.writeFileSync(lp2, JSON.stringify({
      skill: 'review', timestamp: new Date().toISOString(), completed: true, converged: true, status: 'clean',
      unresolved: 0, issues_found: 0, critical_gaps: 0, findings_total: 0, findings_open: 0, findings_resolved: 0,
      status_source: 'derived', findings_file: ff2, commit_full: p1Main.head, tree: p1Main.tree, wtree: p1Main.tree,
      dirty: false, review_binding: { state: 'verified', start_wtree: p1Main.tree, end_wtree: p1Main.tree, started_at: new Date().toISOString() },
    }) + '\n');
    const unlisted = f2.bin('gstack-review-scope', ['summary', '--since', since2, '--ledger', p1Main.ledger, '--json']);
    expect(unlisted.status).toBe(1);
    expect(unlisted.stderr).not.toContain('REVIEW_SCOPE_RECONCILED');
    // Including both ledgers via --run accounts for both and reconciles cleanly.
    const listed = f2.bin('gstack-review-scope', ['summary', '--since', since2, '--run', f2.runDir, '--json']);
    expect(listed.status, listed.stderr).toBe(0);
    expect(listed.stderr).toContain('REVIEW_SCOPE_RECONCILED: pass=p1');

    // 3. --run overlapping checkout root does NOT exempt untracked runtime files outside pass dirs.
    const f3 = makeFixture();
    const since3 = new Date(Date.now() - 60_000).toISOString();
    f3.runDir = f3.work;
    const p1InRepo = buildPassDir(f3, {
      passName: 'p1',
      readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', complete: true }],
    });
    const ff3 = path.join(p1InRepo.dir, 'findings.jsonl');
    fs.writeFileSync(ff3, '');
    const lp3 = reviewLogPath(f3);
    fs.mkdirSync(path.dirname(lp3), { recursive: true });
    fs.writeFileSync(lp3, JSON.stringify({
      skill: 'review', timestamp: new Date().toISOString(), completed: true, converged: true, status: 'clean',
      unresolved: 0, issues_found: 0, critical_gaps: 0, findings_total: 0, findings_open: 0, findings_resolved: 0,
      status_source: 'derived', findings_file: ff3, commit_full: p1InRepo.head, tree: p1InRepo.tree, wtree: p1InRepo.tree,
      dirty: false, review_binding: { state: 'verified', start_wtree: p1InRepo.tree, end_wtree: p1InRepo.tree, started_at: new Date().toISOString() },
    }) + '\n');
    fs.writeFileSync(path.join(f3.work, 'src', 'untracked.ts'), 'export const sneaky = 1;\n');
    const overlap = f3.bin('gstack-review-scope', ['summary', '--since', since3, '--run', '.', '--json']);
    expect(overlap.status).toBe(1);
    expect(overlap.stderr).not.toContain('REVIEW_SCOPE_RECONCILED');
    expect(since1).toBeTruthy();
  }, 30_000);
});
