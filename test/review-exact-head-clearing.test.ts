import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { promptHash } from '../lib/review-brief-check';
import { DEFAULT_POLICY, MERGE_KEY_VERSION } from '../lib/ship-policy';
import { cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

setDefaultTimeout(120_000);

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const readJsonlLines = (file: string) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const writeJson = (file: string, data: unknown) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
const writeJsonl = (file: string, rows: unknown[]) => fs.writeFileSync(file, rows.map(r => JSON.stringify(r) + '\n').join(''));

interface PassSpec {
  passNum: number;
  layout?: 'combined' | 'split';
  blockersByRole?: Record<string, number>;
  infoByRole?: Record<string, number>;
  roles?: readonly string[];
  voicesRoles?: readonly string[];
  reviewScope?: 'all' | 'frozen' | 'diff-plus-blocking';
  logMode?: 'derived' | 'clean-inline' | 'skip-log';
  converged?: boolean;
  commitFixBeforeFinish?: { file: string; content: string; message: string };
  leaveIncompleteReader?: string;
  overrideNext?: string;
  overrideDiffBase?: string;
  overrideExcludeDigest?: string;
  extraInlineFindings?: Record<string, unknown>[];
  rowPatch?: Record<string, unknown>;
}

const ALL_ROLES = ['specialist-batched', 'targeted', 'red-team', 'adversarial-native', 'outside-voice'] as const;

function makeMultiPassRepo(branch = 'feat-exact-head-clearing') {
  const repo = makeFixtureRepo({
    policy: {
      ...DEFAULT_POLICY,
      merge: 'direct',
      release_tool: null,
      release_outputs: [],
      min_gstack_version: MERGE_KEY_VERSION,
      changelog_fragments: { dir: 'changelog.d', required_checks: ['unit-tests'] },
    },
  });
  repos.push(repo);
  Object.assign(repo.env, { GSTACK_MODEL_FAMILY: 'google', GSTACK_SESSION_KIND: 'spawned' });
  const { git, work, root } = repo;
  fs.mkdirSync(path.join(work, 'changelog.d'), { recursive: true });
  fs.writeFileSync(path.join(work, 'changelog.d', 'README.md'), '# changelog\n');
  fs.writeFileSync(path.join(work, 'worker.ts'), 'export function run(n: number) {\n  return n;\n}\n');
  git('add', '.');
  git('commit', '-qm', 'base commit');
  git('push', '-q', 'origin', 'main');
  git('checkout', '-qb', branch);
  fs.writeFileSync(path.join(work, 'changelog.d', `${branch}.md`), 'Validate worker inputs.\n');
  fs.writeFileSync(path.join(work, 'worker.ts'), 'export function run(n: number) {\n  return n + 1;\n}\n');
  git('add', '.');
  git('commit', '-qm', 'initial feature change');
  const mergeBase = git('rev-parse', 'origin/main');
  const call = (tool: string, ...args: string[]) => runBin(repo, `gstack-${tool}`, args);
  const ok = (tool: string, ...args: string[]) => {
    const r = call(tool, ...args);
    expect(r.status, `${tool} ${args[0]}: ${r.err} ${r.out}`).toBe(0);
    return r.out.trim();
  };
  const slug = ok('slug', '--get', 'SLUG');
  const log = path.join(repo.home, 'projects', slug, `${branch}-reviews.jsonl`);
  const run = path.join(root, 'review-run');
  fs.mkdirSync(run, { recursive: true });
  const since = new Date(Date.now() - 2_000).toISOString();

  function commitChange(file: string, body: string, message: string): { head: string; tree: string } {
    fs.writeFileSync(path.join(work, file), body);
    git('add', file);
    git('commit', '-qm', message);
    return { head: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}') };
  }

  function dispatchPass(spec: PassSpec): { head: string; tree: string; primaryDir: string; voicesDir: string; judged: string } {
    const cli = (...args: string[]) => ok('review-dispatch', ...args);
    const passName = `p${spec.passNum}`;
    const head = git('rev-parse', 'HEAD');
    const tree = git('rev-parse', 'HEAD^{tree}');
    const reviewScope = spec.reviewScope ?? 'all';
    const layout = spec.layout ?? 'combined';
    const primaryRoles = spec.roles ?? (layout === 'split' ? ['specialist-batched', 'targeted', 'red-team'] : ALL_ROLES);
    const voicesRoles = spec.voicesRoles ?? (layout === 'split' ? ['adversarial-native', 'outside-voice', 'targeted'] : []);

    const runDirSet = (voices: boolean) => {
      const dir = path.join(run, voices ? `${passName}-voices` : passName);
      const manifest = path.join(dir, 'pass-manifest.json');
      const ledger = path.join(dir, 'review-ledger.jsonl');
      const merged = path.join(dir, 'merged.jsonl');
      const judged = path.join(dir, 'judged.jsonl');
      const planArgs = voices
        ? ['--pass', '1', '--last', 'full', '--prior-rounds', '0', '--prior-full', '0', '--depth-floor', 'full', '--gate-tagged', '1']
        : spec.passNum === 1
          ? ['--prior-rounds', '0', '--prior-full', '0', '--depth-floor', 'full', '--gate-tagged', '1']
          : ['--pass', String(spec.passNum - 1), '--last', 'full', '--fixed-blocking', '--prior-rounds', '0', '--prior-full', '0', '--depth-floor', 'full', '--gate-tagged', '1'];
      cli('pass', '--base', 'main', '--out', dir, '--pass', passName, ...(voices ? ['--voices'] : []), '--', ...planArgs);
      if (voices) cli('stage', '--manifest', manifest, '--stage', 'voices');

      const m = readJson(manifest);
      const targetRoles = voices ? voicesRoles : primaryRoles;
      const droppedReaders = new Set(m.readers.filter((r: any) => !targetRoles.includes(r.role)).map((r: any) => r.reader));
      m.readers = m.readers.filter((r: any) => targetRoles.includes(r.role));
      if (droppedReaders.size > 0 && fs.existsSync(ledger)) {
        writeJsonl(ledger, readJsonlLines(ledger).filter((e: any) => !droppedReaders.has(e.reader)));
      }
      if (!voices && spec.overrideNext) m.next = spec.overrideNext;
      if (spec.overrideDiffBase) {
        m.diff_base = spec.overrideDiffBase;
        for (const r of m.readers) if (r.diff_base) r.diff_base = spec.overrideDiffBase;
      }
      if (spec.overrideExcludeDigest) {
        m.review_exclude = { ...(m.review_exclude ?? {}), digest: spec.overrideExcludeDigest };
      }
      writeJson(manifest, m);

      const stageOrder: Record<string, number> = { first: 0, specialists: 1, 'red-team': 2, voices: 3 };
      const orderedReaders = [...m.readers].sort((a: any, b: any) => (stageOrder[a.stage] ?? 9) - (stageOrder[b.stage] ?? 9));
      const activeRoles = orderedReaders.map((r: any) => r.role);
      let renderedRedTeam = false;
      let renderedVoices = voices;
      for (const [i, reader] of orderedReaders.entries()) {
        const role = reader.role as string;
        if (reader.stage === 'red-team' && !renderedRedTeam) {
          cli('stage', '--manifest', manifest, '--stage', 'red-team');
          renderedRedTeam = true;
        }
        if (reader.stage === 'voices' && !renderedVoices) {
          cli('stage', '--manifest', manifest, '--stage', 'voices');
          renderedVoices = true;
        }
        const refreshed = readJson(manifest).readers.find((r: any) => r.reader === reader.reader);
        const mark = (state: string, ...a: string[]) => cli('mark', '--manifest', manifest, '--reader', refreshed.reader, '--state', state, ...a);
        mark('intent');
        mark('created', '--path', String(spec.passNum * 10 + i + (voices ? 5 : 1)));
        if (spec.leaveIncompleteReader === role) continue;
        const who = ['--ledger', ledger, '--role', role, ...(refreshed.name ? ['--name', refreshed.name] : [])];
        cli('sent', ...who, '--sent', refreshed.file);
        const key = voices ? `voices:${role}` : role;
        const blockCount = spec.blockersByRole?.[key] ?? 0;
        const infoCount = spec.infoByRole?.[key] ?? 0;
        const findingLines: string[] = [];
        for (let n = 0; n < blockCount; n++) {
          findingLines.push(`[CRITICAL] [B-${spec.passNum}-${role}-${n + 1}] worker.ts:${n + 1} — Blocking issue ${n + 1} in ${role}\nBlocks: yes\n`);
        }
        for (let n = 0; n < infoCount; n++) {
          findingLines.push(`[LOW] [L-${spec.passNum}-${role}-${n + 1}] worker.ts:${n + 1} — Minor note ${n + 1} in ${role}\nBlocks: no\n`);
        }
        const output = path.join(dir, `${role}.md`);
        fs.writeFileSync(
          output,
          `REVIEWED_TREE: ${tree} ${work}\nREVIEW_VERDICT: blocking=${blockCount}\n\n${findingLines.join('\n') || 'NO FINDINGS\nRecommendation: ship'}\n`,
        );
        cli(
          'collect', ...who, '--output', output, '--merged', merged, '--manifest', manifest,
          ...(role === 'outside-voice'
            ? ['--outside-model', 'anthropic/claude-opus-5-5', '--outside-provider', 'anthropic', '--native-model', 'google/gemini-4-neon']
            : []),
        );
        mark('collected');
      }

      if (!spec.leaveIncompleteReader || !activeRoles.includes(spec.leaveIncompleteReader)) {
        const mergedRows = fs.existsSync(merged) ? readJsonlLines(merged) : [];
        const decisions = mergedRows.map((row: any) => ({
          id: row.id,
          severity: row.label === 'CRITICAL' ? 'CRITICAL' : 'LOW',
          status: row.label === 'CRITICAL' ? 'resolved' : 'open',
          reason: row.label === 'CRITICAL' ? 'blocking defect' : 'minor observation',
        }));
        writeJsonl(judged, decisions);
        cli('judge', '--ledger', ledger, '--merged', merged, '--judged', judged);
        const hasVoice = activeRoles.includes('outside-voice');
        expect(cli('verify', '--ledger', ledger, ...(hasVoice ? ['--outside-voice-out', path.join(run, `voice-p${spec.passNum}.json`)] : []))).toContain('VERIFY: clean');
      }
      return { dir, judged };
    };

    const primary = runDirSet(false);
    const voices = voicesRoles.length > 0 ? runDirSet(true) : { dir: '', judged: '' };
    const startToken = spec.logMode === 'skip-log' ? '' : ok('review-log', '--start', 'review');

    if (spec.commitFixBeforeFinish) {
      commitChange(spec.commitFixBeforeFinish.file, spec.commitFixBeforeFinish.content, spec.commitFixBeforeFinish.message);
    }

    if (spec.logMode !== 'skip-log') {
      const converged = spec.converged ?? false;
      const basePayload: Record<string, unknown> = {
        skill: 'review',
        via: 'ship',
        pass: spec.passNum,
        review_scope: reviewScope,
        completed: true,
        converged,
        outside_voice: 'anthropic/claude-opus-5-5',
        ...(spec.extraInlineFindings ? { findings: spec.extraInlineFindings } : {}),
        ...(spec.rowPatch ?? {}),
      };
      if (spec.logMode === 'derived') {
        ok('review-log', '--finish', startToken, '--findings', primary.judged, JSON.stringify(basePayload));
      } else {
        const cleanPayload = { status: converged ? 'clean' : 'issues_found', findings: [], ...basePayload };
        ok('review-log', '--finish', startToken, JSON.stringify(cleanPayload));
      }
    }

    return { head, tree, primaryDir: primary.dir, voicesDir: voices.dir, judged: primary.judged };
  }

  const summarize = (...extra: string[]) => call('review-scope', 'summary', '--run', run, '--base', 'main', '--since', since, '--json', ...extra);

  return { repo, work, root, log, run, since, mergeBase, call, ok, git, commitChange, dispatchPass, summarize };
}

describe.skipIf(process.platform === 'win32')('verified exact-head full-pass auto-clearing of prior-pass unrecorded blockers', () => {
  test('split layout: clears 20 prior-pass unrecorded blockers on derived-findings 3-pass run without synthetic rows or trailers, and tolerates consistent duplicate verified-clean pass rows', () => {
    const f = makeMultiPassRepo('feat-derived-three-pass');

    f.dispatchPass({
      passNum: 1,
      layout: 'split',
      blockersByRole: { 'specialist-batched': 6, 'red-team': 3, targeted: 2, 'voices:adversarial-native': 2, 'voices:outside-voice': 1 },
      logMode: 'derived',
      converged: false,
      commitFixBeforeFinish: {
        file: 'worker.ts',
        content: 'export function run(n: number) {\n  return Math.max(0, n + 1);\n}\n',
        message: 'fix pass 1 blockers\n\nReview-Finding: p1/specialist-batched#1 reader=specialist-batched',
      },
    });

    f.dispatchPass({
      passNum: 2,
      layout: 'split',
      blockersByRole: { 'specialist-batched': 3, 'red-team': 2, 'voices:adversarial-native': 1, 'voices:outside-voice': 1 },
      logMode: 'derived',
      converged: false,
      commitFixBeforeFinish: {
        file: 'worker.ts',
        content: 'export function run(n: number) {\n  if (!Number.isFinite(n)) return 0;\n  return Math.max(0, n + 1);\n}\n',
        message: 'fix pass 2 blockers',
      },
    });
    const finalCommit = { head: f.git('rev-parse', 'HEAD'), tree: f.git('rev-parse', 'HEAD^{tree}') };

    f.dispatchPass({
      passNum: 3,
      layout: 'split',
      infoByRole: { 'specialist-batched': 6, 'red-team': 5 },
      logMode: 'derived',
      converged: true,
    });

    const logBefore = fs.readFileSync(f.log, 'utf8');
    const headBefore = f.git('rev-parse', 'HEAD');
    const res = f.summarize();
    expect(res.status, res.err).toBe(EXIT.ok);
    expect(res.err).toContain('REVIEW_ELIGIBILITY: mode=strict');
    const out = JSON.parse(res.out);
    expect(out.passes).toBe(3);
    expect(out.blocking_found).toBe(21);
    expect(out.fixed).toBe(21);
    expect(out.unrecorded).toBeUndefined();
    expect(out.refusal).toBeUndefined();
    expect(fs.readFileSync(f.log, 'utf8')).toBe(logBefore);
    expect(f.git('rev-parse', 'HEAD')).toBe(headBefore);

    const dupStart = f.ok('review-log', '--start', 'review');
    f.ok('review-log', '--finish', dupStart, JSON.stringify({
      skill: 'review',
      via: 'ship',
      pass: 3,
      review_scope: 'all',
      completed: true,
      converged: true,
      status: 'clean',
      findings: [
        { ledger_id: 'p1/specialist-batched#1', severity: 'CRITICAL', blocking: true, action: 'fixed', raised_by: 'specialist-batched' },
        { ledger_id: 'p3/specialist-batched#1', severity: 'LOW', blocking: false, action: 'noted', raised_by: 'specialist-batched' },
      ],
    }));
    const dupRes = f.summarize();
    expect(dupRes.status, dupRes.err).toBe(EXIT.ok);
    expect(dupRes.err).toContain('REVIEW_ELIGIBILITY: mode=strict');
    expect(JSON.parse(dupRes.out).passes).toBe(3);
    expect(JSON.parse(dupRes.out).unrecorded).toBeUndefined();
    expect(finalCommit.head).toBe(headBefore);
  });

  test('combined layout: clears 13 remaining unrecorded blockers when partial trailers exist and clean exact-head pass 3 converges, plus consistent duplicate pass rows', () => {
    const f = makeMultiPassRepo('feat-partial-trailers-three-pass');

    const partialTrailers = [
      'fix pass 1 with partial trailers',
      '',
      ...Array.from({ length: 6 }, (_, i) => `Review-Finding: p1/specialist-batched#${i + 1} reader=specialist-batched`),
      'Review-Finding: p1/red-team#1 reader=red-team',
      'Review-Finding: p1/red-team#2 reader=red-team',
    ].join('\n');
    f.dispatchPass({
      passNum: 1,
      blockersByRole: { 'specialist-batched': 6, 'red-team': 3, targeted: 3, 'adversarial-native': 4, 'outside-voice': 1 },
      logMode: 'derived',
      converged: false,
      commitFixBeforeFinish: { file: 'worker.ts', content: 'export function run(n: number) {\n  return n > 0 ? n : 0;\n}\n', message: partialTrailers },
    });

    f.dispatchPass({
      passNum: 2,
      blockersByRole: { 'specialist-batched': 1, 'red-team': 1, targeted: 1, 'adversarial-native': 1 },
      logMode: 'derived',
      converged: false,
      commitFixBeforeFinish: { file: 'worker.ts', content: 'export function run(n: number) {\n  return Number.isFinite(n) && n > 0 ? n : 0;\n}\n', message: 'fix pass 2 blockers' },
    });

    f.dispatchPass({ passNum: 3, logMode: 'clean-inline', converged: true });

    const res = f.summarize();
    expect(res.status, res.err).toBe(EXIT.ok);
    expect(res.err).toContain('REVIEW_ELIGIBILITY: mode=strict');
    const out = JSON.parse(res.out);
    expect(out.passes).toBe(3);
    expect(out.blocking_found).toBe(21);
    expect(out.fixed).toBe(21);
    expect(out.unrecorded).toBeUndefined();

    const dupStart = f.ok('review-log', '--start', 'review');
    f.ok('review-log', '--finish', dupStart, JSON.stringify({
      skill: 'review', via: 'ship', pass: 3, review_scope: 'all', completed: true, converged: true, status: 'clean', findings: [],
    }));
    const dupRes = f.summarize();
    expect(dupRes.status, dupRes.err).toBe(EXIT.ok);
    expect(JSON.parse(dupRes.out).passes).toBe(3);
  });

  test('preserves substantive code-fix tracking: blocks on unchanged tree and partial fixes until real fix + clean exact-head pass land', () => {
    const f1 = makeMultiPassRepo('feat-substantive-same-tree');
    f1.dispatchPass({ passNum: 1, blockersByRole: { 'specialist-batched': 1 }, logMode: 'derived', converged: false });
    f1.dispatchPass({ passNum: 2, logMode: 'clean-inline', converged: true });
    const sameTreeRes = f1.summarize();
    expect(sameTreeRes.status).toBe(EXIT.refused);
    expect(sameTreeRes.err).toContain('REVIEW_UNRECORDED_BLOCKERS');

    const f2 = makeMultiPassRepo('feat-substantive-partial-then-clean');
    f2.dispatchPass({
      passNum: 1,
      blockersByRole: { 'specialist-batched': 2 },
      logMode: 'derived',
      converged: false,
      commitFixBeforeFinish: { file: 'worker.ts', content: 'export function run(n: number) {\n  return n + 2;\n}\n', message: 'incomplete fix' },
    });
    f2.dispatchPass({
      passNum: 2,
      blockersByRole: { 'red-team': 1 },
      logMode: 'derived',
      converged: false,
      commitFixBeforeFinish: { file: 'worker.ts', content: 'export function run(n: number) {\n  return Number.isSafeInteger(n) ? n : 0;\n}\n', message: 'substantive fix' },
    });
    const partialRes = f2.summarize();
    expect(partialRes.status).toBe(EXIT.refused);
    expect(partialRes.err).toContain('REVIEW_UNRECORDED_BLOCKERS');

    f2.dispatchPass({ passNum: 3, logMode: 'clean-inline', converged: true });
    const fixedRes = f2.summarize();
    expect(fixedRes.status, fixedRes.err).toBe(EXIT.ok);
    expect(fixedRes.err).toContain('REVIEW_ELIGIBILITY: mode=strict');
    expect(JSON.parse(fixedRes.out).unrecorded).toBeUndefined();
  });
});

describe.skipIf(process.platform === 'win32')('fail-closed negative controls for exact-head clearing and duplicate-row deduping', () => {
  test('NC1a: missing outside-voice in Pass 2 still blocks', () => {
    const f = makeMultiPassRepo('feat-nc1-missing-ov');
    f.dispatchPass({ passNum: 1, blockersByRole: { 'outside-voice': 1, 'specialist-batched': 1 }, logMode: 'clean-inline', converged: false });
    f.commitChange('worker.ts', 'export function run(n: number) { return n + 10; }\n', 'fix code');
    f.dispatchPass({ passNum: 2, roles: ['specialist-batched', 'targeted', 'red-team', 'adversarial-native'], logMode: 'clean-inline', converged: true });
    const r = f.summarize();
    expect(r.status).toBe(EXIT.refused);
    expect(r.err).toContain('REVIEW_UNRECORDED_BLOCKERS');
  });

  test('NC1b: incomplete stage (uncollected outside-voice, review_complete=false) and missing red-team still block', () => {
    const f1 = makeMultiPassRepo('feat-nc1-incomplete-stage');
    f1.dispatchPass({ passNum: 1, blockersByRole: { 'specialist-batched': 1 }, logMode: 'clean-inline', converged: false });
    f1.commitChange('worker.ts', 'export function run(n: number) { return n + 11; }\n', 'fix code');
    f1.dispatchPass({ passNum: 2, leaveIncompleteReader: 'outside-voice', logMode: 'clean-inline', converged: true });
    const r1 = f1.summarize();
    expect(r1.status).toBe(EXIT.refused);
    expect(r1.err).toContain('REVIEW_UNRECORDED_BLOCKERS');

    const f2 = makeMultiPassRepo('feat-nc1-missing-rt');
    f2.dispatchPass({ passNum: 1, blockersByRole: { 'red-team': 1 }, logMode: 'clean-inline', converged: false });
    f2.commitChange('worker.ts', 'export function run(n: number) { return n + 12; }\n', 'fix code');
    f2.dispatchPass({ passNum: 2, roles: ['specialist-batched', 'targeted', 'adversarial-native', 'outside-voice'], logMode: 'clean-inline', converged: true });
    const r2 = f2.summarize();
    expect(r2.status).toBe(EXIT.refused);
    expect(r2.err).toContain('REVIEW_UNRECORDED_BLOCKERS');
  });

  test('NC2: stale commit, dirty worktree, or mismatched git tree SHA still blocks', () => {
    const f = makeMultiPassRepo('feat-nc2-stale-tree');
    f.dispatchPass({ passNum: 1, blockersByRole: { 'specialist-batched': 2 }, logMode: 'clean-inline', converged: false });
    f.commitChange('worker.ts', 'export function run(n: number) { return n + 20; }\n', 'fix blockers');
    f.dispatchPass({ passNum: 2, logMode: 'clean-inline', converged: true });

    fs.writeFileSync(path.join(f.work, 'worker.ts'), 'export function run(n: number) { return n + 21; }\n');
    const dirtyRes = f.summarize();
    expect(dirtyRes.status).toBe(EXIT.refused);
    expect(dirtyRes.err).toContain('REVIEW_UNRECORDED_BLOCKERS');

    f.commitChange('worker.ts', 'export function run(n: number) { return n + 22; }\n', 'post-review unreviewed commit');
    const staleRes = f.summarize();
    expect(staleRes.status).toBe(EXIT.refused);
    expect(staleRes.err).toContain('REVIEW_UNRECORDED_BLOCKERS');
  });

  test('NC3a: scoped manifest next or narrower diff_base still blocks', () => {
    const f1 = makeMultiPassRepo('feat-nc3-scoped-next');
    f1.dispatchPass({ passNum: 1, blockersByRole: { 'specialist-batched': 2 }, logMode: 'clean-inline', converged: false });
    f1.commitChange('worker.ts', 'export function run(n: number) { return n + 30; }\n', 'fix');
    f1.dispatchPass({ passNum: 2, overrideNext: 'scoped', logMode: 'clean-inline', converged: true });
    const r1 = f1.summarize();
    expect(r1.status).toBe(EXIT.refused);
    expect(r1.err).toContain('REVIEW_UNRECORDED_BLOCKERS');

    const f2 = makeMultiPassRepo('feat-nc3-narrow-diff-base');
    f2.dispatchPass({ passNum: 1, blockersByRole: { 'specialist-batched': 2 }, logMode: 'clean-inline', converged: false });
    const mid = f2.commitChange('worker.ts', 'export function run(n: number) { return n + 31; }\n', 'fix 1');
    f2.commitChange('worker.ts', 'export function run(n: number) { return n + 32; }\n', 'fix 2');
    f2.dispatchPass({ passNum: 2, overrideDiffBase: mid.head, logMode: 'clean-inline', converged: true });
    const r2 = f2.summarize();
    expect(r2.status).toBe(EXIT.refused);
    expect(r2.err).toContain('REVIEW_UNRECORDED_BLOCKERS');
  });

  test('NC3b: narrower review_scope or changed review_exclude digest still blocks', () => {
    const f1 = makeMultiPassRepo('feat-nc3-scope-shrink');
    f1.dispatchPass({ passNum: 1, blockersByRole: { 'specialist-batched': 2 }, reviewScope: 'all', logMode: 'clean-inline', converged: false });
    f1.commitChange('worker.ts', 'export function run(n: number) { return n + 33; }\n', 'fix');
    f1.dispatchPass({ passNum: 2, reviewScope: 'frozen', logMode: 'clean-inline', converged: true });
    const r1 = f1.summarize();
    expect(r1.status).toBe(EXIT.refused);
    expect(r1.err).toContain('REVIEW_UNRECORDED_BLOCKERS');

    const f2 = makeMultiPassRepo('feat-nc3-exclude-drift');
    f2.dispatchPass({ passNum: 1, blockersByRole: { 'specialist-batched': 2 }, logMode: 'clean-inline', converged: false });
    f2.commitChange('worker.ts', 'export function run(n: number) { return n + 34; }\n', 'fix');
    f2.dispatchPass({ passNum: 2, overrideExcludeDigest: 'exclude-digest-new', logMode: 'clean-inline', converged: true });
    const r2 = f2.summarize();
    expect(r2.status).toBe(EXIT.refused);
    expect(r2.err).toContain('REVIEW_UNRECORDED_BLOCKERS');
  });

  test('NC4a: conflicting verdict or conflicting review_scope on duplicate pass rows still blocks', () => {
    const f1 = makeMultiPassRepo('feat-nc4-conflicting-verdict');
    f1.dispatchPass({ passNum: 1, blockersByRole: { 'specialist-batched': 1 }, logMode: 'clean-inline', converged: false });
    f1.commitChange('worker.ts', 'export function run(n: number) { return n + 40; }\n', 'fix');
    f1.dispatchPass({ passNum: 2, logMode: 'clean-inline', converged: true });
    const badStart = f1.ok('review-log', '--start', 'review');
    f1.ok('review-log', '--finish', badStart, JSON.stringify({
      skill: 'review', via: 'ship', pass: 2, review_scope: 'all', completed: true, converged: false, status: 'issues_found',
      issues_found: 1, critical: 1, findings: [{ id: 'f-conflict', severity: 'CRITICAL', blocking: true, action: 'open' }],
    }));
    const r1 = f1.summarize();
    expect(r1.status).toBe(EXIT.refused);
    expect(r1.err).toMatch(/REVIEW_EVIDENCE_AMBIGUOUS|REVIEW_UNRECORDED_BLOCKERS/);

    const f2 = makeMultiPassRepo('feat-nc4-conflicting-scope');
    f2.dispatchPass({
      passNum: 1, blockersByRole: { 'specialist-batched': 1 }, logMode: 'clean-inline', converged: false,
      extraInlineFindings: [{ ledger_id: 'p1/specialist-batched#1', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
    });
    f2.commitChange('worker.ts', 'export function run(n: number) { return n + 41; }\n', 'fix');
    f2.dispatchPass({ passNum: 2, reviewScope: 'all', logMode: 'clean-inline', converged: true });
    const scopeStart = f2.ok('review-log', '--start', 'review');
    f2.ok('review-log', '--finish', scopeStart, JSON.stringify({
      skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', completed: true, converged: true, status: 'clean', findings: [],
    }));
    const r2 = f2.summarize();
    expect(r2.status).toBe(EXIT.refused);
    expect(r2.err).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
  });

  test('NC4b: conflicting finding dispositions on duplicate pass rows or tampered derived findings_file still blocks', () => {
    const f1 = makeMultiPassRepo('feat-nc4-conflicting-disp');
    f1.dispatchPass({ passNum: 1, blockersByRole: { 'specialist-batched': 1 }, logMode: 'clean-inline', converged: false });
    f1.commitChange('worker.ts', 'export function run(n: number) { return n + 42; }\n', 'fix');
    f1.dispatchPass({
      passNum: 2, logMode: 'clean-inline', converged: true,
      extraInlineFindings: [{ ledger_id: 'p1/specialist-batched#1', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
    });
    const dispStart = f1.ok('review-log', '--start', 'review');
    f1.ok('review-log', '--finish', dispStart, JSON.stringify({
      skill: 'review', via: 'ship', pass: 2, review_scope: 'all', completed: true, converged: true, status: 'clean',
      findings: [{ ledger_id: 'p1/specialist-batched#1', severity: 'CRITICAL', blocking: true, action: 'deferred' }],
    }));
    const r1 = f1.summarize();
    expect(r1.status).toBe(EXIT.refused);
    expect(r1.err).toContain('REVIEW_EVIDENCE_AMBIGUOUS');

    const f2 = makeMultiPassRepo('feat-nc4-tampered-findings');
    f2.dispatchPass({ passNum: 1, blockersByRole: { 'specialist-batched': 1 }, logMode: 'derived', converged: false });
    f2.commitChange('worker.ts', 'export function run(n: number) { return n + 43; }\n', 'fix');
    const p2 = f2.dispatchPass({ passNum: 2, infoByRole: { 'specialist-batched': 2 }, logMode: 'derived', converged: true });
    fs.appendFileSync(p2.judged, JSON.stringify({ id: 'tampered#1', severity: 'LOW', reason: 'injected' }) + '\n');
    const r2 = f2.summarize();
    expect(r2.status).not.toBe(EXIT.ok);
    expect(r2.err).toMatch(/REVIEW_UNRECORDED_BLOCKERS|REVIEW_SCOPE_LEDGER|REVIEW_EVIDENCE_AMBIGUOUS|judged/);
  });

  test('NC5: reopened or regression finding still blocks even after a clean exact-head pass', () => {
    const f = makeMultiPassRepo('feat-nc5-reopened');
    f.dispatchPass({
      passNum: 1,
      blockersByRole: { 'specialist-batched': 1 },
      logMode: 'clean-inline',
      converged: false,
      extraInlineFindings: [{ ledger_id: 'p1/specialist-batched#1', severity: 'CRITICAL', blocking: true, reopened: true }],
    });
    f.commitChange('worker.ts', 'export function run(n: number) { return n + 50; }\n', 'fix attempt');
    f.dispatchPass({ passNum: 2, logMode: 'clean-inline', converged: true });
    const res = f.summarize();
    expect(res.status).toBe(EXIT.refused);
    expect(res.err).toContain('REVIEW_UNRECORDED_BLOCKERS');
  });

  test('NC6a: latest-pass blocker or prior-pass gate finding still blocks', () => {
    const f1 = makeMultiPassRepo('feat-nc6-latest-blocker');
    f1.dispatchPass({ passNum: 1, blockersByRole: { 'specialist-batched': 1 }, logMode: 'clean-inline', converged: false });
    f1.commitChange('worker.ts', 'export function run(n: number) { return n + 60; }\n', 'fix');
    f1.dispatchPass({ passNum: 2, blockersByRole: { 'red-team': 1 }, logMode: 'clean-inline', converged: true });
    const r1 = f1.summarize();
    expect(r1.status).toBe(EXIT.refused);
    expect(r1.err).toContain('REVIEW_UNRECORDED_BLOCKERS');

    const f2 = makeMultiPassRepo('feat-nc6-gate-finding');
    f2.dispatchPass({
      passNum: 1,
      blockersByRole: { 'specialist-batched': 2 },
      logMode: 'clean-inline',
      converged: false,
      extraInlineFindings: [{ ledger_id: 'p1/specialist-batched#1', severity: 'CRITICAL', blocking: true, gate: 'owner', gate_id: 'g-1' }],
    });
    f2.commitChange('worker.ts', 'export function run(n: number) { return n + 61; }\n', 'fix');
    f2.dispatchPass({ passNum: 2, logMode: 'clean-inline', converged: true });
    const r2 = f2.summarize();
    expect(r2.status).toBe(EXIT.refused);
    expect(r2.err).toContain('REVIEW_UNRECORDED_BLOCKERS');
  });

  test('NC6b: sibling adversarial-review row carrying an open blocking finding still blocks', () => {
    const f = makeMultiPassRepo('feat-nc6-voice-open');
    f.dispatchPass({ passNum: 1, blockersByRole: { 'specialist-batched': 1 }, logMode: 'clean-inline', converged: false });
    f.commitChange('worker.ts', 'export function run(n: number) { return n + 62; }\n', 'fix');
    f.dispatchPass({ passNum: 2, logMode: 'clean-inline', converged: true });
    const advStart = f.ok('review-log', '--start', 'adversarial-review');
    f.ok('review-log', '--finish', advStart, JSON.stringify({
      skill: 'adversarial-review', via: 'ship', status: 'issues_found', completed: true, converged: false,
      findings: [{ id: 'adv-open', fingerprint: 'worker.ts:1:adv', severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'adversarial-native' }],
    }));
    const r = f.summarize();
    expect(r.status).toBe(EXIT.refused);
    expect(r.err).toContain('REVIEW_UNRECORDED_BLOCKERS');
  });

  test('NC7: fabricated clean row without on-disk exact-head ledger, unverified binding, or tampered judged.jsonl still blocks', () => {
    const f1 = makeMultiPassRepo('feat-nc7-no-p2-ledger');
    f1.dispatchPass({ passNum: 1, blockersByRole: { 'specialist-batched': 2 }, logMode: 'clean-inline', converged: false });
    f1.commitChange('worker.ts', 'export function run(n: number) { return n + 70; }\n', 'fix');
    const p2Start = f1.ok('review-log', '--start', 'review');
    f1.ok('review-log', '--finish', p2Start, JSON.stringify({
      skill: 'review', via: 'ship', pass: 2, review_scope: 'all', completed: true, converged: true, status: 'clean', findings: [],
    }));
    const r1 = f1.summarize();
    expect(r1.status).toBe(EXIT.refused);
    expect(r1.err).toContain('REVIEW_UNRECORDED_BLOCKERS');

    const f2 = makeMultiPassRepo('feat-nc7-unverified-binding');
    f2.dispatchPass({ passNum: 1, blockersByRole: { 'specialist-batched': 1 }, logMode: 'clean-inline', converged: false });
    f2.commitChange('worker.ts', 'export function run(n: number) { return n + 71; }\n', 'fix');
    f2.dispatchPass({ passNum: 2, logMode: 'clean-inline', converged: true });
    const rows = readJsonlLines(f2.log);
    rows[rows.length - 1].review_binding.state = 'incomplete';
    writeJsonl(f2.log, rows);
    const r2 = f2.summarize();
    expect(r2.status).toBe(EXIT.refused);
    expect(r2.err).toContain('REVIEW_UNRECORDED_BLOCKERS');

    const f3 = makeMultiPassRepo('feat-nc7-tampered-judged');
    f3.dispatchPass({ passNum: 1, blockersByRole: { 'specialist-batched': 1 }, logMode: 'clean-inline', converged: false });
    f3.commitChange('worker.ts', 'export function run(n: number) { return n + 72; }\n', 'fix');
    const p2 = f3.dispatchPass({ passNum: 2, logMode: 'clean-inline', converged: true });
    const tamperedText = JSON.stringify({ id: 'ghost#1', severity: 'CRITICAL', reason: 'tampered' }) + '\n';
    expect(promptHash(tamperedText)).not.toBe(promptHash(''));
    fs.writeFileSync(p2.judged, tamperedText);
    const r3 = f3.summarize();
    expect(r3.status).not.toBe(EXIT.ok);
    expect(r3.err).toMatch(/REVIEW_UNRECORDED_BLOCKERS|REVIEW_SCOPE_LEDGER|judged/);
  });
});
