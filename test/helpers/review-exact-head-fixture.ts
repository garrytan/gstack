import { expect } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_POLICY, MERGE_KEY_VERSION } from '../../lib/ship-policy';
import { cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './restamp-fixture';

export const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
export const readJsonlLines = (file: string) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
export const writeJson = (file: string, data: unknown) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
export const writeJsonl = (file: string, rows: unknown[]) => fs.writeFileSync(file, rows.map(r => JSON.stringify(r) + '\n').join(''));

export interface PassSpec {
  passNum: number;
  /** Dispatched as a new run's first pass: a repeat within one run is refused when the code has not changed. */
  newRun?: boolean;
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
  extraInlineFindings?: Record<string, unknown>[];
  rowPatch?: Record<string, unknown>;
  findingFile?: string;
}

export const ALL_ROLES = ['specialist-batched', 'targeted', 'red-team', 'adversarial-native', 'outside-voice'] as const;
export const FAST_ROLES = ['specialist-batched', 'red-team', 'outside-voice'] as const;

export function makeMultiPassRepo(branch = 'feat-exact-head-clearing', repos?: FixtureRepo[]) {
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
  if (repos) repos.push(repo);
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
    fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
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
        : spec.passNum === 1 || spec.newRun
          ? ['--prior-rounds', '0', '--prior-full', '0', '--depth-floor', 'full', '--gate-tagged', '1']
          : ['--pass', String(spec.passNum - 1), '--last', 'full', '--fixed-blocking', '--prior-rounds', '0', '--prior-full', '0', '--depth-floor', 'full', '--gate-tagged', '1'];
      cli('pass', '--base', 'main', '--out', dir, '--pass', passName, ...(voices ? ['--voices'] : []), '--', ...planArgs);
      if (voices) cli('stage', '--manifest', manifest, '--stage', 'voices');

      const m = readJson(manifest);
      const targetRoles = voices ? voicesRoles : primaryRoles;
      const keepDelegatedPlanned = layout === 'split' && !voices;
      const keepInManifest = (r: any) => targetRoles.includes(r.role) || (keepDelegatedPlanned && r.stage === 'voices' && r.state === 'planned');
      const droppedReaders = new Set(m.readers.filter((r: any) => !keepInManifest(r)).map((r: any) => r.reader));
      if (droppedReaders.size > 0) {
        m.readers = m.readers.filter((r: any) => keepInManifest(r));
        if (fs.existsSync(ledger)) {
          writeJsonl(ledger, readJsonlLines(ledger).filter((e: any) => !droppedReaders.has(e.reader)));
        }
        writeJson(manifest, m);
      }

      const stageOrder: Record<string, number> = { first: 0, specialists: 1, 'red-team': 2, voices: 3 };
      const orderedReaders = m.readers
        .filter((r: any) => targetRoles.includes(r.role))
        .sort((a: any, b: any) => (stageOrder[a.stage] ?? 9) - (stageOrder[b.stage] ?? 9));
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
        const locusFile = spec.findingFile ?? 'worker.ts';
        const findingLines: string[] = [];
        for (let n = 0; n < blockCount; n++) {
          findingLines.push(`[CRITICAL] [B-${spec.passNum}-${role}-${n + 1}] ${locusFile}:${n + 1} — Blocking issue ${n + 1} in ${role}\nBlocks: yes\n`);
        }
        for (let n = 0; n < infoCount; n++) {
          findingLines.push(`[LOW] [L-${spec.passNum}-${role}-${n + 1}] ${locusFile}:${n + 1} — Minor note ${n + 1} in ${role}\nBlocks: no\n`);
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
          status: 'open',
          ...(row.label === 'CRITICAL' ? {} : { disposition: 'open' }),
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

export { cleanup, type FixtureRepo };
