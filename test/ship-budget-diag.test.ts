/**
 * Executable keyless regression suite for facts-first first-cap-hit
 * diagnostics (BUDGET_DIAG / BUDGET_NEXT / atomic stop.json / mirrored stop_history[] &
 * close_summary), non-anchoring observe RECOVER, journal retry streaks, TTL-honest Claude
 * cost snapshots, 32 KB wrapper control-block preservation, and enforced pre-retry /
 * pre-panel cap checks (all 19 controls from the approved autoplan).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { claudeCostSnapshot, newMeterState, readClaudeUsage } from '../lib/claude-usage';
import { parseRecordBlock, SUBAGENT_DEFAULT_CAP, type CostSnapshot } from '../lib/ship-budget';
import { diagnoseBudgetStop, parseCostSnapshot, wtreeFingerprint } from '../lib/ship-budget-diag';
import { cmdKey, failSig, runPhase } from '../lib/ship-phase';
import { changeRunRecord } from '../lib/ship-run-record';
import { budgetHarness, type Harness } from './helpers/ship-budget-harness';
import { host as passHost, repo as passRepo, runPass } from './helpers/review-pass-harness';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN_DIR = path.join(ROOT, 'bin');
const PHASE_PROGRAM = fs.readFileSync(path.join(ROOT, 'lib', 'capy-ship-phase.js'), 'utf8');
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

const harnesses: Harness[] = [];
const dirs: string[] = [];
const fresh = () => { const h = budgetHarness(); harnesses.push(h); return h; };
afterEach(() => {
  while (harnesses.length) harnesses.pop()!.cleanup();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function costEnv(snap: CostSnapshot): Record<string, string> {
  return { GSTACK_SHIP_COST_JSON: JSON.stringify(snap) };
}

function makeSnap(o: {
  tokens: number;
  list_usd?: number | null;
  charged_usd?: number | null;
  turns?: number | null;
  fresh?: number;
  cache_read?: number;
  cache_write?: number;
  output?: number;
  own_tokens?: number | null;
  tasks_total?: number | null;
  panel_matched?: { n: number; tokens: number } | null;
}): CostSnapshot {
  const hasKinds = o.fresh !== undefined || o.cache_read !== undefined || o.cache_write !== undefined || o.output !== undefined;
  const f = o.fresh ?? 0, cr = o.cache_read ?? 0, cw = o.cache_write ?? 0, out = o.output ?? 0;
  return {
    v: 1,
    tokens: o.tokens,
    ...(o.list_usd !== undefined ? { list_usd: o.list_usd } : {}),
    ...(o.charged_usd !== undefined ? { charged_usd: o.charged_usd } : {}),
    ...(o.turns !== undefined ? { turns: o.turns } : {}),
    ...(hasKinds ? { token_kinds: { uncached_input: f, cache_read: cr, cache_write: cw, output: out } } : {}),
    ...(o.own_tokens !== undefined && o.own_tokens !== null ? { own: { tokens: o.own_tokens } } : {}),
    ...(o.tasks_total !== undefined ? { tasks_total: o.tasks_total } : {}),
    ...(o.panel_matched !== undefined ? { panel_matched: o.panel_matched } : {}),
  };
}

function baseSnap(tokens = 1_000_000): CostSnapshot {
  return makeSnap({
    tokens, list_usd: 1.0, charged_usd: 0.1, turns: 1,
    fresh: 50_000, cache_read: 900_000, cache_write: 40_000, output: 10_000,
    own_tokens: tokens, tasks_total: 0,
  });
}

function diagField(out: string, key: string): string {
  const row = out.split('\n').find(l => l.startsWith('BUDGET_DIAG: '));
  if (!row) throw new Error('missing BUDGET_DIAG line in:\n' + out);
  const m = new RegExp(`(?:^|\\s)${key}=(\\S+)`).exec(row);
  if (!m) throw new Error(`missing ${key}= on BUDGET_DIAG line:\n${row}`);
  return m[1]!;
}

describe('Fixtures 1-7: facts-first diagnostics, conservative signals, missing fields, and tree scope', () => {
  test('Fixture 1: warm-cache verified fix before committing (commits=0, fail -> pass) emits verified_progress_warm_cache', async () => {
    const h = fresh();
    const rec = h.record();
    const runDir = path.join(h.root, 'phase-run');
    const base = 1_000_000;
    const s = h.sb(['start', '--record', rec, '--mode', 'observe', '--reading', String(base)], costEnv(baseSnap(base)));
    expect(s.code).toBe(0);
    const ledFile = h.field(s.out, 'BUDGET_RUN', 'ledger');

    // Attempt 1 fails, edit code (uncommitted), Attempt 2 passes -> verified fix before committing
    const flag = path.join(h.root, 'fixed');
    const cmd = `test -f ${flag} || (echo "AssertionError: boom" && exit 1)`;
    const failRun = await runPhase({ dir: runDir, phase: '2', commands: [cmd], record: rec, cwd: h.repo, env: h.env, pollMs: 20 });
    expect(failRun.exit).toBe(3);
    fs.writeFileSync(path.join(h.repo, 'app.ts'), 'export const x = 2;\nexport const y = 3;\n');
    fs.writeFileSync(flag, 'ok');
    const passRun = await runPhase({ dir: runDir, phase: '2', commands: [cmd], record: rec, cwd: h.repo, env: h.env, pollMs: 20 });
    expect(passRun.exit).toBe(0);

    const used = 60_000_000;
    const endSnap = makeSnap({
      tokens: base + used, list_usd: 27.08, charged_usd: 0.24, turns: 17,
      fresh: 50_000 + 2_400_000, cache_read: 900_000 + 57_000_000, cache_write: 40_000, output: 10_000 + 600_000,
      own_tokens: base + used, tasks_total: 0,
    });
    const stop = h.sb(['note', '--record', rec, '--step', '6.5', '--reading', String(base + used)], costEnv(endSnap));
    expect(stop.code).toBe(3);
    expect(diagField(stop.out, 'signal')).toBe('verified_progress_warm_cache');
    expect(diagField(stop.out, 'run_usd')).toBe('$26.08(thread_total=$27.08)');
    expect(diagField(stop.out, 'streak')).toBe('pass');
    expect(diagField(stop.out, 'diff')).toBe('substantive_lines:1,commits:+0,untracked:0');
    expect(stop.out).toContain('attribution=run_aggregate_only(per_test=unknown)');
    expect(stop.out).not.toContain('charged_usd');

    const stopJson = JSON.parse(fs.readFileSync(path.join(path.dirname(ledFile), 'stop.json'), 'utf8'));
    expect(stopJson).toMatchObject({ reason: 'budget_exhausted', signal: 'verified_progress_warm_cache', used, cap: SUBAGENT_DEFAULT_CAP });
    expect(stopJson.cost.charged_usd).toBeCloseTo(0.14, 5);
    const mirrored = JSON.parse(fs.readFileSync(path.join(h.checkpoints, h.field(s.out, 'BUDGET_RUN', 'id'), 'budget.json'), 'utf8'));
    expect(mirrored.stop_history).toHaveLength(1);
    expect(mirrored.stop_history[0]).toMatchObject({ reason: 'budget_exhausted', boundary: 'note', signal: 'verified_progress_warm_cache' });
  });

  test('Fixture 2: early R9 flaky rerun (fail, fail, pass) resets streak to 0 and never fires repeat_failure', async () => {
    const h = fresh();
    const rec = h.record();
    const runDir = path.join(h.root, 'phase-run');
    const base = 1_000_000;
    expect(h.sb(['start', '--record', rec, '--mode', 'observe', '--reading', String(base)], costEnv(baseSnap(base))).code).toBe(0);
    const counter = path.join(h.root, 'count.txt');
    fs.writeFileSync(counter, '0');
    const cmd = `n=$(cat ${counter}); n=$((n+1)); echo $n > ${counter}; if [ "$n" -le 2 ]; then echo "(fail) flaky test"; exit 1; fi; echo "PASS: ok"`;
    expect((await runPhase({ dir: runDir, phase: '2', commands: [cmd], record: rec, cwd: h.repo, env: h.env, pollMs: 20 })).exit).toBe(3);
    expect((await runPhase({ dir: runDir, phase: '2', commands: [cmd], record: rec, cwd: h.repo, env: h.env, pollMs: 20 })).exit).toBe(3);
    expect((await runPhase({ dir: runDir, phase: '2', commands: [cmd], record: rec, cwd: h.repo, env: h.env, pollMs: 20 })).exit).toBe(0);

    const used = 55_000_000;
    const stop = h.sb(['note', '--record', rec, '--step', '6', '--reading', String(base + used)], costEnv(makeSnap({
      tokens: base + used, list_usd: 21.0, turns: 10,
      fresh: 50_000 + 2_000_000, cache_read: 900_000 + 52_000_000, cache_write: 40_000, output: 10_000 + 1_000_000,
      own_tokens: base + used, tasks_total: 0,
    })));
    expect(stop.code).toBe(3);
    expect(diagField(stop.out, 'streak')).toBe('pass');
    expect(diagField(stop.out, 'signal')).not.toBe('repeat_failure');
    expect(diagField(stop.out, 'signal')).toBe('verified_progress_warm_cache');
  });

  test('Fixtures 3, 4, 5: 6 matched panel readers, 99% cached with 3 idle gaps, and 4 tiny helper subagents stay clean', () => {
    // Fixture 3: 6 matched review readers taking 45M of 55M run tokens -> NOT untracked_subagent_majority
    {
      const h = fresh();
      const rec = h.record();
      const base = 1_000_000;
      expect(h.sb(['start', '--record', rec, '--mode', 'observe', '--reading', String(base)], costEnv(baseSnap(base))).code).toBe(0);
      const used = 55_000_000;
      const stop = h.sb([
        'note', '--record', rec, '--step', '9', '--reading', String(base + used),
        '--dispatched-at', String(base + 10_000_000), '--readers', '6',
      ], costEnv(makeSnap({
        tokens: base + used, list_usd: 30.0, turns: 12,
        fresh: 50_000 + 3_000_000, cache_read: 900_000 + 50_000_000, cache_write: 40_000, output: 10_000 + 2_000_000,
        own_tokens: base + 10_000_000, tasks_total: 6, panel_matched: { n: 6, tokens: 45_000_000 },
      })));
      expect(stop.code).toBe(3);
      expect(diagField(stop.out, 'scope')).toBe('own:10000000,panel_readers:45000000(6),other_subagents:0(0)');
      expect(diagField(stop.out, 'signal')).not.toBe('untracked_subagent_majority');
      expect(diagField(stop.out, 'signal')).toBe('verified_progress_warm_cache');
    }

    // Fixture 4: 99% cached run with 3 CI wait gaps > 300s -> NOT non_cache_spend_majority, idle_gaps=3
    {
      const h = fresh();
      const rec = h.record();
      const base = 1_000_000;
      const s = h.sb(['start', '--record', rec, '--mode', 'observe', '--reading', String(base)], costEnv(baseSnap(base)));
      expect(s.code).toBe(0);
      const ledFile = h.field(s.out, 'BUDGET_RUN', 'ledger');
      const led = h.ledger(ledFile);
      const t0 = Date.now() - 40 * 60_000;
      led.created_at = new Date(t0).toISOString();
      fs.writeFileSync(ledFile, JSON.stringify(led, null, 2));
      const callRows = [0, 10, 20, 30].map(m => JSON.stringify({ v: 1, bin: 'gstack-ship-budget', sub: 'note', start: new Date(t0 + m * 60_000).toISOString(), ms: 100, exit: 0, cwd: h.repo }));
      fs.writeFileSync(path.join(h.state, 'ship-calls.jsonl'), callRows.join('\n') + '\n');
      const used = 55_000_000;
      const stop = h.sb(['note', '--record', rec, '--step', '15', '--reading', String(base + used)], costEnv(makeSnap({
        tokens: base + used, list_usd: 12.0, turns: 12,
        fresh: 50_000 + 300_000, cache_read: 900_000 + 54_500_000, cache_write: 40_000, output: 10_000 + 200_000,
        own_tokens: base + used, tasks_total: 0,
      })));
      expect(stop.code).toBe(3);
      expect(diagField(stop.out, 'idle_gaps')).toBe('3');
      expect(diagField(stop.out, 'signal')).not.toBe('non_cache_spend_majority');
    }

    // Fixture 5: 4 tiny helper subagents (1% token share) -> NOT untracked_subagent_majority
    {
      const h = fresh();
      const rec = h.record();
      const base = 1_000_000;
      expect(h.sb(['start', '--record', rec, '--mode', 'observe', '--reading', String(base)], costEnv(baseSnap(base))).code).toBe(0);
      const used = 55_000_000;
      const stop = h.sb(['note', '--record', rec, '--step', '7', '--reading', String(base + used)], costEnv(makeSnap({
        tokens: base + used, list_usd: 22.0, turns: 15,
        fresh: 50_000 + 2_000_000, cache_read: 900_000 + 52_000_000, cache_write: 40_000, output: 10_000 + 1_000_000,
        own_tokens: base + 54_450_000, tasks_total: 4,
      })));
      expect(stop.code).toBe(3);
      expect(diagField(stop.out, 'scope')).toBe('own:54450000,panel_readers:0(0),other_subagents:550000(4)');
      expect(diagField(stop.out, 'signal')).not.toBe('untracked_subagent_majority');
    }
  });

  test('Fixture 6: missing host cost fields degrade to unknown; missing token_kinds with 60% other_subagents still fires untracked_subagent_majority', () => {
    const h1 = fresh();
    const rec1 = h1.record();
    expect(h1.sb(['start', '--record', rec1, '--mode', 'observe', '--reading', '1000000']).code).toBe(0);
    const stop1 = h1.sb(['note', '--record', rec1, '--step', '6.5', '--reading', '60000000']);
    expect(stop1.code).toBe(3);
    expect(diagField(stop1.out, 'signal')).toBe('inspect_required');
    expect(diagField(stop1.out, 'run_usd')).toBe('unknown(thread_total=unknown)');
    expect(diagField(stop1.out, 'tokens')).toBe('59000000(fresh=unknown,cache_write=unknown,cache_read=unknown,output=unknown)');
    expect(stop1.out).toContain('attribution=run_aggregate_only(per_test=unknown)');

    // Missing token_kinds but own known with 60% non-panel subagent spend
    const h2 = fresh();
    const rec2 = h2.record();
    expect(h2.sb(['start', '--record', rec2, '--mode', 'observe', '--reading', '1000000'], costEnv({ v: 1, tokens: 1_000_000, own: { tokens: 1_000_000 }, tasks_total: 0 })).code).toBe(0);
    const stop2 = h2.sb(['note', '--record', rec2, '--step', '6.5', '--reading', '61000000'], costEnv({ v: 1, tokens: 61_000_000, own: { tokens: 25_000_000 }, tasks_total: 5 }));
    expect(stop2.code).toBe(3);
    expect(diagField(stop2.out, 'signal')).toBe('untracked_subagent_majority');
    expect(diagField(stop2.out, 'tokens')).toBe('60000000(fresh=unknown,cache_write=unknown,cache_read=unknown,output=unknown)');
    expect(diagField(stop2.out, 'scope')).toBe('own:24000000,panel_readers:0(0),other_subagents:36000000(5)');
  });

  test('Fixture 7: --meter-scope tree prints METER: tree right after BUDGET_DIAG and stays inspect_required', () => {
    const h = fresh();
    const rec = h.record();
    const base = 1_000_000;
    expect(h.sb(['start', '--record', rec, '--mode', 'observe', '--meter-scope', 'tree', '--token-cap', '50M', '--reading', String(base)], costEnv(baseSnap(base))).code).toBe(0);
    const used = 60_000_000;
    const stop = h.sb(['note', '--record', rec, '--step', '6.5', '--reading', String(base + used)], costEnv(makeSnap({
      tokens: base + used, list_usd: 25.0,
      fresh: 50_000 + 2_000_000, cache_read: 900_000 + 57_000_000, cache_write: 40_000, output: 10_000 + 1_000_000,
      own_tokens: base + 10_000_000, tasks_total: 4,
    })));
    expect(stop.code).toBe(3);
    expect(diagField(stop.out, 'scope')).toBe('tree_shared');
    expect(diagField(stop.out, 'signal')).toBe('inspect_required');
    const lines = stop.out.split('\n');
    const diagIdx = lines.findIndex(l => l.startsWith('BUDGET_DIAG: '));
    expect(diagIdx).toBeGreaterThanOrEqual(0);
    expect(lines[diagIdx + 1]).toBe('METER: tree (root counter, upper bound)');
  });
});

describe('Fixtures 8-12: alive poll, git diff controls, retry loops, cosmetic churn, and markerless failures', () => {
  test('Fixture 8: alive background poll crossing 50M resumes cleanly without killing PID', async () => {
    const h = fresh();
    const rec = h.record();
    const runDir = path.join(h.root, 'phase-run');
    expect(h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '50M', '--reading', '1000000']).code).toBe(0);
    const doneMarker = path.join(h.root, 'poll-finished');
    const cmd = `sleep 1.2 && echo "OK: done" && touch ${doneMarker}`;
    const first = await runPhase({ dir: runDir, phase: '2', commands: [cmd], record: rec, waitS: 0.2, cwd: h.repo, env: { ...h.env, GSTACK_SHIP_READING: '2000000' }, pollMs: 50 });
    expect(first.exit).toBe(0);
    expect(first.stdout.join('\n')).toContain('NEXT: rerun');
    // Now thread reading crosses 50M while command is still alive
    const second = await runPhase({ dir: runDir, phase: '2', commands: [cmd], record: rec, waitS: 5, cwd: h.repo, env: { ...h.env, GSTACK_SHIP_READING: '65000000' }, pollMs: 50 });
    expect(second.exit).toBe(0);
    expect(second.stdout.join('\n')).toContain('OK: done');
    expect(fs.existsSync(doneMarker)).toBe(true);
  });

  test('Fixture 9: base merge -> diff unknown, dirty start -> diff unknown, brand-new untracked file counted, binary -> unknown', () => {
    // Base merge from main => substantive_lines:unknown
    {
      const h = fresh();
      const rec = h.record();
      expect(h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '10M', '--reading', '0']).code).toBe(0);
      h.git('checkout', '-q', 'main');
      fs.writeFileSync(path.join(h.repo, 'upstream.ts'), 'export const u = 1;\n');
      h.git('add', 'upstream.ts');
      h.git('commit', '-qm', 'upstream');
      h.git('checkout', '-q', 'feature');
      h.git('merge', '--no-ff', '-qm', 'merge main', 'main');
      const stop = h.sb(['note', '--record', rec, '--step', '6', '--reading', '15000000']);
      expect(stop.code).toBe(3);
      expect(diagField(stop.out, 'diff')).toMatch(/^substantive_lines:unknown,commits:\+2,untracked:0$/);
    }

    // Dirty start => substantive_lines:unknown
    {
      const h = fresh();
      const rec = h.record();
      fs.writeFileSync(path.join(h.repo, 'app.ts'), 'export const x = 99;\n');
      expect(h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '10M', '--reading', '0']).code).toBe(0);
      const stop = h.sb(['note', '--record', rec, '--step', '6', '--reading', '15000000']);
      expect(stop.code).toBe(3);
      expect(diagField(stop.out, 'diff')).toMatch(/^substantive_lines:unknown,commits:\+0,untracked:0$/);
    }

    // Clean start + brand-new untracked file fix => counted via git ls-files --others
    {
      const h = fresh();
      const rec = h.record();
      expect(h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '10M', '--reading', '0']).code).toBe(0);
      fs.writeFileSync(path.join(h.repo, 'brand-new.ts'), 'export const a = 1;\n\nexport const b = 2;\nexport const c = 3;\n');
      const stop = h.sb(['note', '--record', rec, '--step', '6', '--reading', '15000000']);
      expect(stop.code).toBe(3);
      expect(diagField(stop.out, 'diff')).toBe('substantive_lines:3,commits:+0,untracked:1');
    }

    // Binary file => substantive_lines:unknown
    {
      const h = fresh();
      const rec = h.record();
      expect(h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '10M', '--reading', '0']).code).toBe(0);
      fs.writeFileSync(path.join(h.repo, 'blob.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
      const stop = h.sb(['note', '--record', rec, '--step', '6', '--reading', '15000000']);
      expect(stop.code).toBe(3);
      expect(diagField(stop.out, 'diff')).toBe('substantive_lines:unknown,commits:+0,untracked:1');
    }
  });

  test('Fixture 10: high-cache repeat loop across runPhase + --tests-only change + shuffled failure order fires repeat_failure', async () => {
    expect(cmdKey('gstack-ship-preflight --base main --run r1')).toBe(cmdKey('gstack-ship-preflight --base main --run r1 --tests-only'));
    expect(failSig('(fail) alpha [12ms]\n(fail) beta [34ms]\n')).toBe(failSig('(fail) beta [99ms]\n(fail) alpha [1ms]\n'));

    const h = fresh();
    const rec = h.record();
    const runDir = path.join(h.root, 'phase-run');
    const base = 1_000_000;
    expect(h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '50M', '--reading', String(base)], costEnv(baseSnap(base))).code).toBe(0);

    const script = path.join(h.root, 'runner.sh');
    fs.writeFileSync(script, '#!/bin/sh\nif [ "$1" = "--tests-only" ]; then shift; fi\nidx=$(cat "$1")\nif [ "$idx" = "2" ]; then\n  echo "(fail) case B [41ms]"\n  echo "(fail) case A [12ms]"\nelse\n  echo "(fail) case A [18ms]"\n  echo "(fail) case B [29ms]"\nfi\nexit 1\n', { mode: 0o755 });
    const seq = path.join(h.root, 'seq.txt');

    for (let attempt = 1; attempt <= 3; attempt++) {
      fs.writeFileSync(seq, String(attempt));
      // Modify tree each time so same_tree=1, proving same_sig=3 catches it even across edits and --tests-only flag change!
      fs.writeFileSync(path.join(h.repo, 'app.ts'), `export const x = ${attempt + 10};\n`);
      const cmd = attempt === 1 ? `${script} ${seq}` : `${script} --tests-only ${seq}`;
      const r = await runPhase({ dir: runDir, phase: '2', commands: [cmd], record: rec, cwd: h.repo, env: { ...h.env, GSTACK_SHIP_READING: String(base + attempt * 5_000_000) }, pollMs: 20 });
      expect(r.exit).toBe(3);
    }

    const used = 60_000_000;
    const snap = makeSnap({
      tokens: base + used, list_usd: 29.0, turns: 25,
      fresh: 50_000 + 2_000_000, cache_read: 900_000 + 57_000_000, cache_write: 40_000, output: 10_000 + 1_000_000,
      own_tokens: base + used, tasks_total: 0,
    });
    // Retry 4 crosses 50M -> runPhase stops BEFORE spawning script!
    const retry4 = await runPhase({
      dir: runDir, phase: '2', commands: [`${script} --tests-only ${seq}`], record: rec, cwd: h.repo,
      env: { ...h.env, GSTACK_SHIP_READING: String(base + used), ...costEnv(snap) }, pollMs: 20,
    });
    expect(retry4.exit).toBe(3);
    const out = retry4.stdout.join('\n');
    expect(diagField(out, 'signal')).toBe('repeat_failure');
    expect(diagField(out, 'streak')).toBe('fail(same_tree:1,same_sig:3,attempts:3)');
    expect(out).toContain('BUDGET_NEXT: repeated unresolved failure');
  });

  test('Fixture 11: cosmetic/empty commits with identical failure -> repeat_failure; single changed error without pass -> inspect_required', async () => {
    // Part A: 4 empty commits + identical failure 3 times -> repeat_failure
    {
      const h = fresh();
      const rec = h.record();
      const runDir = path.join(h.root, 'phase-run');
      expect(h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '50M', '--reading', '0']).code).toBe(0);
      const cmd = `sh -c 'echo "AssertionError: invariant broken"; exit 1'`;
      for (let i = 0; i < 4; i++) {
        h.git('commit', '--allow-empty', '-qm', `empty ${i}`);
        if (i < 3) expect((await runPhase({ dir: runDir, phase: '2', commands: [cmd], record: rec, cwd: h.repo, env: h.env, pollMs: 20 })).exit).toBe(3);
      }
      const stop = h.sb(['note', '--record', rec, '--step', '6', '--reading', '60000000']);
      expect(stop.code).toBe(3);
      expect(diagField(stop.out, 'signal')).toBe('repeat_failure');
      expect(diagField(stop.out, 'diff')).toBe('substantive_lines:0,commits:+4,untracked:0');
    }

    // Part B: 2 failures with DIFFERENT error messages and code change between them -> inspect_required (NOT repeat_failure, NOT verified_progress_warm_cache)
    {
      const h = fresh();
      const rec = h.record();
      const runDir = path.join(h.root, 'phase-run');
      const base = 1_000_000;
      expect(h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '50M', '--reading', String(base)], costEnv(baseSnap(base))).code).toBe(0);
      const errFile = path.join(h.root, 'err.txt');
      const script = path.join(h.root, 'vary.sh');
      fs.writeFileSync(script, '#!/bin/sh\ncat "$1"\nexit 1\n', { mode: 0o755 });
      fs.writeFileSync(errFile, 'AssertionError: first bug\n');
      expect((await runPhase({ dir: runDir, phase: '2', commands: [`${script} ${errFile}`], record: rec, cwd: h.repo, env: h.env, pollMs: 20 })).exit).toBe(3);
      fs.writeFileSync(path.join(h.repo, 'app.ts'), 'export const x = 42;\n');
      fs.writeFileSync(errFile, 'AssertionError: completely different second bug\n');
      expect((await runPhase({ dir: runDir, phase: '2', commands: [`${script} ${errFile}`], record: rec, cwd: h.repo, env: h.env, pollMs: 20 })).exit).toBe(3);
      const used = 55_000_000;
      const stop = h.sb(['note', '--record', rec, '--step', '6', '--reading', String(base + used)], costEnv(makeSnap({
        tokens: base + used, list_usd: 20.0,
        fresh: 50_000 + 2_000_000, cache_read: 900_000 + 52_000_000, cache_write: 40_000, output: 10_000 + 1_000_000,
        own_tokens: base + used, tasks_total: 0,
      })));
      expect(stop.code).toBe(3);
      expect(diagField(stop.out, 'signal')).toBe('inspect_required');
      expect(diagField(stop.out, 'streak')).toBe('fail(same_tree:1,same_sig:1,attempts:2)');
    }
  });

  test('Fixture 12: three distinct markerless failures with different tail output do NOT fire repeat_failure', async () => {
    expect(failSig('   \n  \n')).toBeNull();
    const h = fresh();
    const rec = h.record();
    const runDir = path.join(h.root, 'phase-run');
    expect(h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '50M', '--reading', '0']).code).toBe(0);
    const msgFile = path.join(h.root, 'msg.txt');
    const script = path.join(h.root, 'markerless.sh');
    fs.writeFileSync(script, '#!/bin/sh\ncat "$1"\nexit 1\n', { mode: 0o755 });
    for (const [i, msg] of ['plain output alpha without markers\n', 'plain output bravo totally different\n', 'plain output charlie third distinct tail\n'].entries()) {
      fs.writeFileSync(path.join(h.repo, 'app.ts'), `export const x = ${i + 100};\n`);
      fs.writeFileSync(msgFile, msg);
      expect((await runPhase({ dir: runDir, phase: '2', commands: [`${script} ${msgFile}`], record: rec, cwd: h.repo, env: h.env, pollMs: 20 })).exit).toBe(3);
    }
    const stop = h.sb(['note', '--record', rec, '--step', '6', '--reading', '60000000']);
    expect(stop.code).toBe(3);
    expect(diagField(stop.out, 'streak')).toBe('fail(same_tree:1,same_sig:1,attempts:3)');
    expect(diagField(stop.out, 'signal')).not.toBe('repeat_failure');
    expect(diagField(stop.out, 'signal')).toBe('inspect_required');
  });
});

describe('Fixtures 13-16: panel attribution, supersede vs retry stop, pre-panel partial dispatch, and check-cap invariants', () => {
  test('Fixture 13: mixed panel + rogue subagent caught when untruncated, honestly reported as window_overlap when truncated, and cap-crossing note counted once', () => {
    // Untruncated t.tasks: 3 panel readers 20M + 1 rogue 45M + own 10M = 75M -> untracked_subagent_majority
    {
      const h = fresh();
      const rec = h.record();
      const base = 1_000_000;
      expect(h.sb(['start', '--record', rec, '--mode', 'observe', '--reading', String(base)], costEnv(baseSnap(base))).code).toBe(0);
      const used = 75_000_000;
      const stop = h.sb([
        'note', '--record', rec, '--step', '9', '--reading', String(base + used),
        '--dispatched-at', String(base + 10_000_000), '--readers', '3',
      ], costEnv(makeSnap({
        tokens: base + used, list_usd: 90.0,
        fresh: 50_000 + 5_000_000, cache_read: 900_000 + 68_000_000, cache_write: 40_000, output: 10_000 + 2_000_000,
        own_tokens: base + 10_000_000, tasks_total: 4, panel_matched: { n: 3, tokens: 20_000_000 },
      })));
      expect(stop.code).toBe(3);
      expect(diagField(stop.out, 'scope')).toBe('own:10000000,panel_readers:20000000(3),other_subagents:45000000(1)');
      expect(diagField(stop.out, 'signal')).toBe('untracked_subagent_majority');
    }

    // Truncated t.tasks (no panel_matched): prints panel_window_upper_bound=65M + other_subagents:unknown(window_overlap), NEVER cleared as verified_progress_warm_cache
    {
      const h = fresh();
      const rec = h.record();
      const base = 1_000_000;
      expect(h.sb(['start', '--record', rec, '--mode', 'observe', '--reading', String(base)], costEnv(baseSnap(base))).code).toBe(0);
      const used = 75_000_000;
      const stop = h.sb([
        'note', '--record', rec, '--step', '9', '--reading', String(base + used),
        '--dispatched-at', String(base + 10_000_000), '--readers', '3',
      ], costEnv(makeSnap({
        tokens: base + used, list_usd: 90.0,
        fresh: 50_000 + 5_000_000, cache_read: 900_000 + 68_000_000, cache_write: 40_000, output: 10_000 + 2_000_000,
        own_tokens: base + 10_000_000, tasks_total: 4,
      })));
      expect(stop.code).toBe(3);
      expect(diagField(stop.out, 'scope')).toBe('own:10000000,panel_window_upper_bound:65000000,other_subagents:unknown(window_overlap)');
      expect(diagField(stop.out, 'signal')).toBe('inspect_required');
    }
  });

  test('Fixture 14: supersedable prior run at 49M/50M supersedes cleanly in runPhase; live reattach and failed command-2 retry stop before spawning command 2', async () => {
    const h = fresh();
    const rec = h.record();
    const runDir1 = path.join(h.root, 'run1');
    const oldStart = h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '50M', '--reading', '1000000']);
    expect(oldStart.code).toBe(0);
    const oldRun = h.field(oldStart.out, 'BUDGET_RUN', 'id');
    // Push old run past start (note at 49M used) so it is supersedable when no open ship run record exists
    expect(h.sb(['note', '--record', rec, '--step', '2', '--reading', '50000000']).code).toBe(0);

    // Phase 2 on reused record with GSTACK_SHIP_READING=55M (which would stop the old run if preflight bypassed cmdStart!)
    const marker1 = path.join(h.root, 'cmd2-ran-after-supersede');
    const sup = await runPhase({
      dir: runDir1, phase: '2',
      commands: [
        `${BIN_DIR}/gstack-ship-budget start --record ${rec} --mode observe --token-cap 50M --reading 55000000`,
        `touch ${marker1}`,
      ],
      record: rec, cwd: h.repo, env: { ...h.env, GSTACK_SHIP_READING: '55000000' }, pollMs: 20,
    });
    expect(sup.exit, sup.stdout.join('\n')).toBe(0);
    expect(sup.stdout.join('\n')).toContain(`SUPERSEDED: run ${oldRun}`);
    expect(fs.existsSync(marker1)).toBe(true);

    // Now test live reattach + failed command-2 retry stopping BEFORE spawning command 2
    const h2 = fresh();
    const rec2 = h2.record();
    const runDir2 = path.join(h2.root, 'run2');
    const cmd2Marker = path.join(h2.root, 'cmd2-spawned-count');
    fs.writeFileSync(cmd2Marker, '0');
    const startCmd = `${BIN_DIR}/gstack-ship-budget start --record ${rec2} --mode observe --token-cap 50M --reading 1000000`;
    const failCmd = `n=$(cat ${cmd2Marker}); echo $((n+1)) > ${cmd2Marker}; echo "AssertionError: broken"; exit 1`;
    const first = await runPhase({ dir: runDir2, phase: '2', commands: [startCmd, failCmd], record: rec2, cwd: h2.repo, env: { ...h2.env, GSTACK_SHIP_READING: '1000000' }, pollMs: 20 });
    expect(first.exit).toBe(3);
    expect(fs.readFileSync(cmd2Marker, 'utf8').trim()).toBe('1');
    // Retry with reading past 50M -> stops BEFORE spawning cmd 2!
    const retry = await runPhase({ dir: runDir2, phase: '2', commands: [startCmd, failCmd], record: rec2, cwd: h2.repo, env: { ...h2.env, GSTACK_SHIP_READING: '65000000' }, pollMs: 20 });
    expect(retry.exit).toBe(3);
    expect(retry.stdout.join('\n')).toContain('STOP: reason=budget_exhausted');
    expect(retry.stdout.join('\n')).toContain('BUDGET_DIAG:');
    expect(fs.readFileSync(cmd2Marker, 'utf8').trim()).toBe('1');

    // Live open run record reattach past cap also stops BEFORE spawning command 2
    const h3 = fresh();
    const rec3 = h3.record();
    const runDir3 = path.join(h3.root, 'run3');
    const s3 = h3.sb(['start', '--record', rec3, '--mode', 'observe', '--token-cap', '10M', '--reading', '1000000']);
    expect(changeRunRecord(h3.repo, 'preflight', h3.field(s3.out, 'BUDGET_RUN', 'id')).ok).toBe(true);
    const liveMarker = path.join(h3.root, 'live-cmd2');
    const reatt = await runPhase({
      dir: runDir3, phase: '2',
      commands: [`${BIN_DIR}/gstack-ship-budget start --record ${rec3} --mode observe --token-cap 10M --reading 20000000`, `touch ${liveMarker}`],
      record: rec3, cwd: h3.repo, env: { ...h3.env, GSTACK_SHIP_READING: '20000000' }, pollMs: 20,
    });
    expect(reatt.exit).toBe(3);
    expect(reatt.stdout.join('\n')).toContain('BUDGET_DIAG:');
    expect(fs.existsSync(liveMarker)).toBe(false);
  });

  test('Fixture 15: pre-panel cap guard stops on empty command list AND on partially-dispatched panel (collects running reader, launches 0 rendered readers)', async () => {
    const { dir, env } = passRepo();
    const rec = path.join(dir, '.state/rec.md');
    fs.mkdirSync(path.dirname(rec), { recursive: true });
    expect(spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --token-cap 10M --reading 1000', '_', rec], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);

    // Case A: empty command list via capy-ship-phase.js entering input.pass when over cap -> 0 readers launched
    const hEmpty = passHost(dir, env);
    hEmpty.tools.thread.get = async () => ({ cost: { tokens: 20_000_000, dollars: '$20.00' }, tasks: [], tasks_total: 0 }) as never;
    const outEmpty = await new AsyncFunction('tools', 'sleep', 'now', 'input', PHASE_PROGRAM)(
      hEmpty.tools, async () => {}, async () => Date.now(),
      { dir: path.join(dir, '.state/run'), phase: '3', commands: [], record: rec, jam: 'jam_1', cwd: dir, pass: { base: 'main', out: path.join(dir, '.state/run/p-empty'), pass: 'pempty', planFlags: ['--depth-floor', 'full'], step: '9', laneModel: 'anthropic/claude-opus-5-5' } },
    );
    expect(outEmpty).toContain('STOP: reason=budget_exhausted');
    expect(outEmpty).toContain('BUDGET_DIAG:');
    expect(hEmpty.creates).toHaveLength(0);

    // Case B: partially-dispatched panel (1 running specialist + 1 rendered red-team when cap crosses before red-team)
    const { dir: dir2, env: env2 } = passRepo();
    const rec2 = path.join(dir2, '.state/rec2.md');
    fs.mkdirSync(path.dirname(rec2), { recursive: true });
    expect(spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --token-cap 10M --reading 1000', '_', rec2], { cwd: dir2, env: env2, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    const hMixed = passHost(dir2, env2, { pollsToFinish: 2 });
    let reads = 0;
    hMixed.tools.thread.get = async () => {
      reads++;
      // Stage 1 (specialist) starts under cap (2M); after specialist finishes, reading jumps to 25M before Red Team launches!
      return { cost: { tokens: reads === 1 ? 2_000_000 : 25_000_000, dollars: reads === 1 ? '$2.00' : '$25.00' }, tasks: [], tasks_total: 0 } as never;
    };
    const outMixed = await runPass(hMixed, { base: 'main', out: path.join(dir2, '.state/run/pmix'), pass: 'pmix', planFlags: ['--depth-floor', 'full'], record: rec2, jam: 'jam_2', step: '9' });
    expect(outMixed).toContain('STOP: reason=budget_exhausted');
    expect(outMixed).toContain('BUDGET_DIAG:');
    // Specialist ran and was collected, while Red Team (still rendered) was NEVER launched!
    expect(hMixed.creates.some(c => c.title.endsWith('specialist-batched'))).toBe(true);
    expect(hMixed.creates.some(c => c.title.endsWith('red-team'))).toBe(false);
    const mf = JSON.parse(fs.readFileSync(path.join(dir2, '.state/run/pmix/pass-manifest.json'), 'utf8'));
    expect(mf.readers.find((r: any) => r.reader === 'specialist-batched').state).toBe('collected');
    expect(mf.readers.find((r: any) => r.reader === 'red-team').state).toBe('rendered');

    // Case C: true simultaneous same-stage partially-dispatched panel (1 created running reader + 1 rendered reader in same voices stage)
    const { dir: dir3, env: env3 } = passRepo();
    const rec3 = path.join(dir3, '.state/rec3.md');
    fs.mkdirSync(path.dirname(rec3), { recursive: true });
    expect(spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --token-cap 10M --reading 1000', '_', rec3], { cwd: dir3, env: env3, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    const out3 = path.join(dir3, '.state/run/pvoice');
    expect(spawnSync('bash', ['-c', 'gstack-review-dispatch pass --base main --out "$1" --pass pvoice --voices -- --depth-floor full', '_', out3], { cwd: dir3, env: env3, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    // Simulate mid-stage resume where adversarial-native was already created (subagent 1, still running for 2 polls) while outside-voice is still rendered
    const mf3Path = path.join(out3, 'pass-manifest.json');
    const mf3 = JSON.parse(fs.readFileSync(mf3Path, 'utf8'));
    const native = mf3.readers.find((r: any) => r.reader === 'adversarial-native');
    native.state = 'created';
    native.path = '1';
    native.state_at = new Date().toISOString();
    fs.writeFileSync(mf3Path, JSON.stringify(mf3, null, 2));
    const hSame = passHost(dir3, env3, { pollsToFinish: 2 });
    hSame.subs.set('1', { title: native.title, prompt: `Workspace: the checkout under review is ${dir3}. Your shell and file tools`, status: 'working', polls: 0 });
    hSame.tools.thread.get = async () => ({ cost: { tokens: 25_000_000, dollars: '$25.00' }, tasks: [], tasks_total: 1 }) as never;
    const outSame = await runPass(hSame, {
      base: 'main', out: out3, pass: 'pvoice', stage: 'voices', planFlags: ['--depth-floor', 'full'],
      record: rec3, jam: 'jam_3', step: '11', models: { 'outside-voice': { model_id: 'openai/gpt-6.3-astra', reasoning_mode: 'medium' } },
    });
    expect(outSame).toContain('STOP: reason=budget_exhausted');
    expect(outSame).toContain('BUDGET_DIAG:');
    // adversarial-native was collected while outside-voice was NEVER created!
    expect(hSame.creates).toHaveLength(0);
    const mf3After = JSON.parse(fs.readFileSync(mf3Path, 'utf8'));
    expect(mf3After.readers.find((r: any) => r.reader === 'adversarial-native').state).toBe('collected');
    expect(mf3After.readers.find((r: any) => r.reader === 'outside-voice').state).toBe('rendered');
  }, 180_000);

  test('Fixture 16: no-raise resume still stops on persisted used > cap; lower reading evaluates at stored reading; continuing check-cap does not advance meter.last', () => {
    const h = fresh();
    const rec = h.record();
    const s = h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '10M', '--reading', '1000000']);
    const ledFile = h.field(s.out, 'BUDGET_RUN', 'ledger');

    // Continuing check-cap under cap does NOT advance l.meter.last!
    const ok = h.sb(['check-cap', '--record', rec, '--step', '6', '--reading', '5000000']);
    expect(ok.code).toBe(0);
    expect(h.ledger(ledFile).meter.last).toBe(1_000_000);

    // Lower reading than l.meter.last evaluates at stored reading without crashing
    expect(h.sb(['note', '--record', rec, '--step', '2', '--reading', '6000000']).code).toBe(0);
    const low = h.sb(['check-cap', '--record', rec, '--step', '6', '--reading', '2000000']);
    expect(low.code).toBe(0);
    expect(low.out).toContain('BUDGET_READING_IGNORED');
    expect(h.ledger(ledFile).meter.last).toBe(6_000_000);

    // Cross cap, then resume WITHOUT raising cap -> next check-cap with NO reading still stops on persisted used > cap!
    expect(h.sb(['note', '--record', rec, '--step', '6', '--reading', '15000000']).code).toBe(3);
    expect(h.sb(['resume', '--record', rec]).code).toBe(0);
    const stillOver = h.sb(['check-cap', '--record', rec, '--step', '7']);
    expect(stillOver.code).toBe(3);
    expect(stillOver.out).toContain('STOP: reason=budget_exhausted');
    expect(stillOver.out).toContain('BUDGET_DIAG:');
  });
});

describe('Fixtures 17-19: I/O fault tolerance, stop_history union, 32 KB control guard, Claude TTL/upgrade, and admit/owner invariants', () => {
  test('Fixture 17: stop.json directory-collision preserves exit 3 + state=unavailable; budget -> resume -> time keeps both in stop_history[]; >32 KB wrappers keep STOP..GSTACK_RESULT', async () => {
    // Part A: stop.json directory collision
    {
      const h = fresh();
      const rec = h.record();
      const s = h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '10M', '--reading', '0']);
      const ledFile = h.field(s.out, 'BUDGET_RUN', 'ledger');
      // Plant a directory where stop.json would be written -> renameSync fails!
      fs.mkdirSync(path.join(path.dirname(ledFile), 'stop.json'), { recursive: true });
      const stop = h.sb(['note', '--record', rec, '--step', '6', '--reading', '15000000']);
      expect(stop.code).toBe(3);
      expect(diagField(stop.out, 'state')).toBe('unavailable');
      expect(h.ledger(ledFile).stopped?.reason).toBe('budget_exhausted');
      // Next invocation stays blocked!
      expect(h.sb(['note', '--record', rec, '--step', '7', '--reading', '16000000']).code).toBe(3);
    }

    // Part B: budget stop -> resume -> past_100_minutes keeps BOTH entries in stop_history[]
    {
      const h = fresh();
      const rec = h.record();
      const s = h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '10M', '--reading', '0']);
      const ledFile = h.field(s.out, 'BUDGET_RUN', 'ledger');
      expect(h.sb(['note', '--record', rec, '--step', '6', '--reading', '15000000']).code).toBe(3);
      expect(h.sb(['resume', '--record', rec, '--token-cap', '80M', '--approved-by', 'owner', '--words', 'continue', '--reading', '15000000']).code).toBe(0);
      const led = h.ledger(ledFile);
      led.created_at = new Date(Date.now() - 120 * 60_000).toISOString();
      fs.writeFileSync(ledFile, JSON.stringify(led, null, 2));
      const timeHit = h.sb(['note', '--record', rec, '--step', '9', '--reading', '20000000']);
      expect(timeHit.code).toBe(3);
      expect(timeHit.out).toContain('STOP: past 100 minutes');
      const finalLed = h.ledger(ledFile);
      expect(finalLed.stop_history.map((x: any) => x.reason)).toEqual(['budget_exhausted', 'past_100_minutes']);
      const stopJson = JSON.parse(fs.readFileSync(path.join(path.dirname(ledFile), 'stop.json'), 'utf8'));
      expect(stopJson.reason).toBe('past_100_minutes');
    }

    // Part C: >32 KB replay through capy-ship-phase.js preserves full STOP..BUDGET_DIAG..RECOVER..GSTACK_RESULT control block
    {
      const h = fresh();
      const rec = h.record();
      const runDir = path.join(h.root, 'big-run');
      expect(h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '10M', '--reading', '0']).code).toBe(0);
      const fakeTools = {
        capy: {
          bash: async ({ command }: { command: string }) => {
            if (command.includes('gstack-ship-phase run')) {
              const big = Array.from({ length: 45 }, (_, i) => `RAN: ${i}/45 exit=0 ${'x'.repeat(900)}`).join('\n');
              return { exit_code: 0, output: big };
            }
            const r = spawnSync('bash', ['-c', command], { cwd: h.repo, env: { ...h.env, PATH: `${BIN_DIR}:${h.env.PATH}` }, encoding: 'utf8', timeout: 60_000 });
            return { exit_code: r.status ?? 1, output: (r.stdout ?? '') + (r.stderr ?? '') };
          },
        },
        thread: { get: async () => ({ cost: { tokens: 20_000_000, dollars: '$20.00' }, tasks: [], tasks_total: 0 }) },
      };
      const out = await new AsyncFunction('tools', 'sleep', 'now', 'input', PHASE_PROGRAM)(
        fakeTools, async () => {}, async () => Date.now(),
        { dir: runDir, phase: '2', commands: ['echo ok'], record: rec, step: '6.5', jam: 'jam_big', cwd: h.repo },
      );
      expect(out.length).toBeLessThanOrEqual(32_000);
      expect(out).toContain('STOP: reason=budget_exhausted');
      expect(out).toContain('BUDGET_DIAG:');
      expect(out).toContain('BUDGET_NEXT:');
      expect(out).toContain('ESTIMATE_REMAINING: unknown');
      expect(out).toContain('RECOVER: inspect BUDGET_DIAG');
      expect(out.trim().split('\n').at(-1)).toMatch(/^GSTACK_RESULT: skill=ship status=incomplete run=/);
    }

    // Part D: >32 KB reader output through capy-review-pass.js preserves full STOP..BUDGET_DIAG..GSTACK_RESULT control block
    {
      const { dir, env } = passRepo();
      const rec = path.join(dir, '.state/rec-big.md');
      fs.mkdirSync(path.dirname(rec), { recursive: true });
      expect(spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --token-cap 10M --reading 1000', '_', rec], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
      const bigFinding = 'Low: src/a.ts:1 ' + 'word '.repeat(7500);
      const hBig = passHost(dir, env, { output: () => bigFinding });
      let calls = 0;
      hBig.tools.thread.get = async () => {
        calls++;
        // Under cap before dispatch & red-team, over cap at closing note!
        return { cost: { tokens: calls <= 2 ? 2_000_000 : 25_000_000, dollars: calls <= 2 ? '$2.00' : '$25.00' }, tasks: [], tasks_total: 0 } as never;
      };
      const out = await runPass(hBig, { base: 'main', out: path.join(dir, '.state/run/pbig'), pass: 'pbig', planFlags: ['--depth-floor', 'full'], record: rec, jam: 'jam_big', step: '9' });
      expect(out.length).toBeLessThanOrEqual(32_000);
      expect(out).toContain('STOP: reason=budget_exhausted');
      expect(out).toContain('BUDGET_DIAG:');
      expect(out).toContain('BUDGET_NEXT:');
      expect(out).toContain('RECOVER: inspect BUDGET_DIAG');
      expect(out.trim().split('\n').at(-1)).toMatch(/^GSTACK_RESULT: skill=ship status=incomplete run=/);
    }
  }, 180_000);

  test('Fixture 18: endpoint mismatch & successor without baseline -> unknown; Claude unsplit cache_write -> est_usd=unknown; upgraded v1 state resets; malformed COST_JSON rejected; close_summary recorded', () => {
    // Soft-parse validation controls
    expect(parseCostSnapshot('not json')).toBeNull();
    expect(parseCostSnapshot(JSON.stringify({ v: 1, tokens: 100, list_usd: -1 }))).toBeNull();
    expect(parseCostSnapshot(JSON.stringify({ v: 1, tokens: 100, token_kinds: { uncached_input: 50, cache_read: 10, cache_write: 0, output: 10 } }))).toBeNull();
    expect(parseCostSnapshot(JSON.stringify({ v: 1, tokens: 100, own: { tokens: 200 } }))).toBeNull();
    expect(parseCostSnapshot('{"v":1,"tokens":1,"pad":"' + 'a'.repeat(2100) + '"}')).toBeNull();
    expect(parseCostSnapshot(JSON.stringify({ v: 1, tokens: 100 }), 999)).toBeNull();
    expect(parseCostSnapshot(JSON.stringify({ v: 1, tokens: 100, list_usd: 1.5, turns: 2 }), 100)?.list_usd).toBe(1.5);

    // Mismatched reading & successor without baseline => unknown
    {
      const h = fresh();
      const rec = h.record();
      const s = h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '50M', '--meter-source', 'jam_A', '--reading', '1000000', '--credits', '1000'], costEnv(baseSnap(1_000_000)));
      expect(s.code).toBe(0);
      // Successor resumes WITHOUT GSTACK_SHIP_COST_JSON baseline
      expect(h.sb(['resume', '--record', rec, '--meter-source', 'jam_B', '--reading', '500000', '--credits', '500']).code).toBe(0);
      const stop = h.sb(['note', '--record', rec, '--step', '6', '--reading', '60500000', '--credits', '25000'], costEnv(makeSnap({
        tokens: 60_500_000, list_usd: 25.0,
        fresh: 2_000_000, cache_read: 57_000_000, cache_write: 500_000, output: 1_000_000,
        own_tokens: 60_500_000, tasks_total: 0,
      })));
      expect(stop.code).toBe(3);
      expect(diagField(stop.out, 'run_usd')).toBe('unknown(thread_total=$25.00)');
      expect(diagField(stop.out, 'tokens')).toBe('60000000(fresh=unknown,cache_write=unknown,cache_read=unknown,output=unknown)');
    }

    // Claude TTL-honest pricing + upgraded v1 state reset
    {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-diag-'));
      dirs.push(tmp);
      const sid = '11111111-2222-4333-8444-555555555555';
      const proj = path.join(tmp, 'projects', '-tmp-r');
      fs.mkdirSync(proj, { recursive: true });
      const jf = path.join(proj, `${sid}.jsonl`);
      const splitLine = JSON.stringify({
        type: 'assistant', uuid: 'u1', isSidechain: false, sessionId: sid, requestId: 'r1',
        message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 10000, cache_creation: { ephemeral_5m_input_tokens: 2000, ephemeral_1h_input_tokens: 0 }, output_tokens: 500 } },
      });
      fs.writeFileSync(jf, splitLine + '\n');

      // Simulate upgraded v1 state lacking root_totals/by_model -> resets cleanly on readClaudeUsage
      const legacyState: any = { schema_version: 1, config_dir: tmp, sessions: [sid], files: { [jf]: { offset: 99999, prefix_len: 10, prefix: 'old' } }, keys: { 'm1|r1': [1000, 2000, 10000, 500] }, last_key: 'm1|r1' };
      const u1 = readClaudeUsage(legacyState);
      expect(u1.total).toBe(13_500);
      const snap1 = claudeCostSnapshot(legacyState);
      expect(snap1.cost_kind).toBe('claude_est');
      expect(snap1.list_usd).toBeGreaterThan(0);
      expect(snap1.own?.tokens).toBe(13_500);
      expect(snap1.turns).toBe(1);

      // Append unsplit cache_creation_input_tokens (no cache_creation TTL object) -> est_usd MUST be null (unknown)
      const unsplitLine = JSON.stringify({
        type: 'assistant', uuid: 'u2', isSidechain: false, sessionId: sid, requestId: 'r2',
        message: { id: 'm2', model: 'claude-opus-5-5', usage: { input_tokens: 100, cache_creation_input_tokens: 5000, cache_read_input_tokens: 0, output_tokens: 50 } },
      });
      fs.appendFileSync(jf, unsplitLine + '\n');
      const u2 = readClaudeUsage(legacyState);
      expect(u2.total).toBe(18_650);
      const snap2 = claudeCostSnapshot(legacyState);
      expect(snap2.list_usd).toBeNull();
    }

    // Clean close records passive close_summary in mirrored budget.json
    {
      const h = fresh();
      const rec = h.record();
      const base = 1_000_000;
      const s = h.sb(['start', '--record', rec, '--mode', 'observe', '--reading', String(base)], costEnv(baseSnap(base)));
      const run = h.field(s.out, 'BUDGET_RUN', 'id');
      const end = makeSnap({
        tokens: base + 12_000_000, list_usd: 9.5, turns: 11,
        fresh: 50_000 + 1_000_000, cache_read: 900_000 + 10_500_000, cache_write: 40_000, output: 10_000 + 500_000,
        own_tokens: base + 12_000_000, tasks_total: 0,
      });
      expect(h.sb(['close', '--record', rec, '--reading', String(base + 12_000_000)], costEnv(end)).code).toBe(0);
      const mirrored = JSON.parse(fs.readFileSync(path.join(h.checkpoints, run, 'budget.json'), 'utf8'));
      expect(mirrored.close_summary).toMatchObject({ used: 12_000_000, cap: SUBAGENT_DEFAULT_CAP, run_list_usd: 8.5, cost_kind: 'host', stops: 0 });
    }
  });

  test('Fixture 19: admit-mode stopLines stays byte-for-byte unchanged (no stop.json, no BUDGET_DIAG); resume --token-cap without owner words exits 2', () => {
    const h = fresh();
    const rec = h.record();
    const s = h.sb(['start', '--record', rec, '--token-cap', '10M', '--reading', '0']);
    const run = h.field(s.out, 'BUDGET_RUN', 'id');
    const ledFile = h.field(s.out, 'BUDGET_RUN', 'ledger');
    const stop = h.sb(['check', '--run', run, '--step', '6', '--next', '6.5', '--reading', '6000000']);
    expect(stop.code).toBe(3);
    expect(stop.out).toMatch(/^RECOVER: \/gstack-ship --resume \S+ --token-cap \d+$/m);
    expect(stop.out).not.toContain('BUDGET_DIAG:');
    expect(stop.out).not.toContain('ESTIMATE_REMAINING:');
    expect(fs.existsSync(path.join(path.dirname(ledFile), 'stop.json'))).toBe(false);

    const noWords = h.sb(['resume', '--record', rec, '--token-cap', '80M', '--reading', '6000000']);
    expect(noWords.code).toBe(2);
    expect(noWords.err).toContain('--approved-by');
  });
});

describe('Pass 1 review regressions: non_cache_spend_majority, same_tree>=2, multi-epoch cost, claude check-cap, and isolation', () => {
  test('non_cache_spend_majority signal and same_tree>=2 repeat_failure with distinct errors both fire positively', async () => {
    const h1 = fresh();
    const rec1 = h1.record();
    const base = 1_000_000;
    expect(h1.sb(['start', '--record', rec1, '--mode', 'observe', '--token-cap', '10M', '--reading', String(base)], costEnv(baseSnap(base))).code).toBe(0);
    const nonCacheEnd = makeSnap({
      tokens: base + 12_000_000, list_usd: 15.0, turns: 8,
      fresh: 50_000 + 5_000_000, cache_read: 900_000 + 4_000_000, cache_write: 40_000 + 2_000_000, output: 10_000 + 1_000_000,
      own_tokens: base + 12_000_000, tasks_total: 0,
    });
    const stop1 = h1.sb(['note', '--record', rec1, '--step', '6', '--reading', String(base + 12_000_000)], costEnv(nonCacheEnd));
    expect(stop1.code).toBe(3);
    expect(diagField(stop1.out, 'signal')).toBe('non_cache_spend_majority');
    expect(stop1.out).toContain('BUDGET_NEXT:');
    expect(stop1.out).toContain('non-cache tokens');

    const h2 = fresh();
    const rec2 = h2.record();
    const runDir2 = path.join(h2.root, 'run-tree');
    expect(h2.sb(['start', '--record', rec2, '--mode', 'observe', '--token-cap', '10M', '--reading', String(base)], costEnv(baseSnap(base))).code).toBe(0);
    const ctr = path.join(h2.root, 'ctr');
    const cmd = 'n=$(cat ' + ctr + ' 2>/dev/null || echo 0); n=$((n+1)); echo $n > ' + ctr + '; echo "AssertionError: distinct-$n"; exit 1';
    expect((await runPhase({ dir: runDir2, phase: '2', commands: [cmd], record: rec2, cwd: h2.repo, env: { ...h2.env, GSTACK_SHIP_READING: String(base + 2_000_000) }, pollMs: 20 })).exit).toBe(3);
    expect((await runPhase({ dir: runDir2, phase: '2', commands: [cmd], record: rec2, cwd: h2.repo, env: { ...h2.env, GSTACK_SHIP_READING: String(base + 4_000_000) }, pollMs: 20 })).exit).toBe(3);
    const stop2 = await runPhase({
      dir: runDir2, phase: '2', commands: [cmd], record: rec2, cwd: h2.repo,
      env: { ...h2.env, GSTACK_SHIP_READING: String(base + 12_000_000), ...costEnv(makeSnap({ tokens: base + 12_000_000, list_usd: 5.0, turns: 5, fresh: 50_000 + 500_000, cache_read: 900_000 + 11_400_000, cache_write: 40_000, output: 10_000 + 100_000, own_tokens: base + 12_000_000, tasks_total: 0 })) },
      pollMs: 20,
    });
    expect(stop2.exit).toBe(3);
    expect(diagField(stop2.stdout.join('\n'), 'signal')).toBe('repeat_failure');
    expect(diagField(stop2.stdout.join('\n'), 'streak')).toContain('same_tree:2,same_sig:1');
  });

  test('multi-epoch cost carries USD/tokens across resume with valid baseline and nulls mixed cost_kind', () => {
    const h = fresh();
    const rec = h.record();
    expect(h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '10M', '--meter-source', 'jam_A', '--reading', '1000000'], costEnv(baseSnap(1_000_000))).code).toBe(0);
    const ep1End = makeSnap({
      tokens: 13_000_000, list_usd: 7.5, turns: 6,
      fresh: 50_000 + 500_000, cache_read: 900_000 + 11_000_000, cache_write: 40_000 + 300_000, output: 10_000 + 200_000,
      own_tokens: 13_000_000, tasks_total: 0,
    });
    expect(h.sb(['note', '--record', rec, '--step', '6', '--reading', '13000000'], costEnv(ep1End)).code).toBe(3);

    const ep2Base = makeSnap({
      tokens: 2_000_000, list_usd: 2.0, turns: 2,
      fresh: 100_000, cache_read: 1_800_000, cache_write: 50_000, output: 50_000,
      own_tokens: 2_000_000, tasks_total: 0,
    });
    expect(h.sb(['resume', '--record', rec, '--meter-source', 'jam_B', '--reading', '2000000', '--token-cap', '20M', '--approved-by', 'owner', '--words', 'continue'], costEnv(ep2Base)).code).toBe(0);
    const ep2End = makeSnap({
      tokens: 12_000_000, list_usd: 6.25, turns: 8,
      fresh: 100_000 + 400_000, cache_read: 1_800_000 + 9_400_000, cache_write: 50_000 + 100_000, output: 50_000 + 100_000,
      own_tokens: 12_000_000, tasks_total: 0,
    });
    const stop2 = h.sb(['note', '--record', rec, '--step', '9', '--reading', '12000000'], costEnv(ep2End));
    expect(stop2.code).toBe(3);
    expect(diagField(stop2.out, 'run_usd')).toBe('$10.75(thread_total=$6.25)');
    expect(stop2.out).toContain('tokens=22000000(fresh=900000,cache_write=400000,cache_read=20400000[92.7%],output=300000)');

    const hMix = fresh();
    const recMix = hMix.record();
    const sMix = hMix.sb(['start', '--record', recMix, '--mode', 'observe', '--token-cap', '10M', '--meter-source', 'jam_X', '--reading', '1000000'], costEnv(baseSnap(1_000_000)));
    const ledMix = hMix.field(sMix.out, 'BUDGET_RUN', 'ledger');
    expect(hMix.sb(['note', '--record', recMix, '--step', '6', '--reading', '13000000'], costEnv(ep1End)).code).toBe(3);
    const ep2EstBase: CostSnapshot = { ...ep2Base, cost_kind: 'claude_est' };
    expect(hMix.sb(['resume', '--record', recMix, '--meter-source', 'jam_Y', '--reading', '2000000', '--token-cap', '20M', '--approved-by', 'owner', '--words', 'continue'], costEnv(ep2EstBase)).code).toBe(0);
    const ep2EstEnd: CostSnapshot = { ...ep2End, cost_kind: 'claude_est' };
    const stopMix = hMix.sb(['note', '--record', recMix, '--step', '9', '--reading', '12000000'], costEnv(ep2EstEnd));
    expect(stopMix.code).toBe(3);
    expect(diagField(stopMix.out, 'run_usd')).toBe('unknown(thread_total=$6.25)');
    expect(stopMix.out).toContain('tokens=22000000(fresh=900000,cache_write=400000,cache_read=20400000[92.7%],output=300000)');
    expect(hMix.ledger(ledMix).stop_history?.length).toBe(2);
  });

  test('check-cap on claude-metered observe run stays read-only under cap and emits est:$X.XX + stop.json over cap', () => {
    const h = fresh();
    const rec = h.record();
    const proj = path.join(h.root, 'claude', 'projects', 'p1');
    fs.mkdirSync(proj, { recursive: true });
    const sid = '11111111-1111-1111-1111-111111111111';
    const jf = path.join(proj, sid + '.jsonl');
    const writeLine = (n: number, cr: number) => JSON.stringify({
      type: 'assistant', uuid: 'u' + n, isSidechain: false, sessionId: sid, requestId: 'r' + n,
      message: { id: 'm' + n, model: 'claude-opus-5-5', usage: { input_tokens: 10_000, cache_creation: { ephemeral_5m_input_tokens: 10_000, ephemeral_1h_input_tokens: 0 }, cache_read_input_tokens: cr, output_tokens: 5_000 } },
    });
    fs.writeFileSync(jf, writeLine(1, 100_000) + '\n');
    const s = h.sb(['start', '--record', rec, '--mode', 'observe', '--meter', 'claude', '--session', sid, '--token-cap', '1M']);
    expect(s.code).toBe(0);
    const ledFile = h.field(s.out, 'BUDGET_RUN', 'ledger');
    const meterFile = path.join(path.dirname(ledFile), 'claude-meter.json');
    const beforeMeter = fs.readFileSync(meterFile, 'utf8');

    fs.appendFileSync(jf, writeLine(2, 200_000) + '\n');
    const ok = h.sb(['check-cap', '--record', rec, '--step', '6']);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('verdict=continue');
    expect(fs.readFileSync(meterFile, 'utf8')).toBe(beforeMeter);

    fs.appendFileSync(jf, writeLine(3, 1_200_000) + '\n');
    const stop = h.sb(['check-cap', '--record', rec, '--step', '9']);
    expect(stop.code).toBe(3);
    expect(diagField(stop.out, 'run_usd')).toMatch(/^est:\$\d+\.\d{2}\(thread_total=\$\d+\.\d{2}\)$/);
    expect(fs.existsSync(path.join(path.dirname(ledFile), 'stop.json'))).toBe(true);
  });

  test('red-team regressions: queued drafts stay unstarted on cap stop, capStopLines survives reader failure, and child env strips ambient reading', async () => {
    const h = fresh();
    const rec = h.record();
    expect(h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '10M', '--reading', '1000000']).code).toBe(0);
    const standalone = h.sb(['check-cap', '--record', rec, '--step', '6'], { GSTACK_SHIP_READING: '99000000' });
    expect(standalone.code).toBe(0);
    expect(standalone.out).toContain('verdict=continue');

    const dump = path.join(h.root, 'env-dump');
    const runDir = path.join(h.root, 'strip-run');
    const phaseRes = await runPhase({
      dir: runDir, phase: '2', commands: ['echo "R=$GSTACK_SHIP_READING C=$GSTACK_SHIP_CREDITS J=$GSTACK_SHIP_COST_JSON" > ' + dump],
      record: rec, cwd: h.repo, env: { ...h.env, GSTACK_SHIP_READING: '2000000', GSTACK_SHIP_CREDITS: '5', GSTACK_SHIP_COST_JSON: '{}' }, pollMs: 20,
    });
    expect(phaseRes.exit).toBe(0);
    expect(fs.readFileSync(dump, 'utf8').trim()).toBe('R= C= J=');

    const { dir: dir3, env: env3 } = passRepo();
    const rec3 = path.join(dir3, '.state/rec3.md');
    fs.mkdirSync(path.dirname(rec3), { recursive: true });
    expect(spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --token-cap 10M --reading 1000', '_', rec3], { cwd: dir3, env: env3, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    const out3 = path.join(dir3, '.state/run/pfail');
    expect(spawnSync('bash', ['-c', 'gstack-review-dispatch pass --base main --out "$1" --pass pfail --voices -- --depth-floor full', '_', out3], { cwd: dir3, env: env3, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    const mf3Path = path.join(out3, 'pass-manifest.json');
    const mf3 = JSON.parse(fs.readFileSync(mf3Path, 'utf8'));
    const native = mf3.readers.find((r: any) => r.reader === 'adversarial-native');
    native.state = 'created'; native.path = '1'; native.state_at = new Date().toISOString();
    mf3.readers.push({ reader: 'queued-extra', role: 'specialist', stage: 'voices', state: 'queued', path: '2', title: 'ship pfail queued-extra', effort: 'full', state_at: new Date().toISOString() });
    fs.writeFileSync(mf3Path, JSON.stringify(mf3, null, 2));
    const hFail = passHost(dir3, env3, { pollsToFinish: 2, fail: (title) => title === native.title });
    hFail.subs.set('1', { title: native.title, prompt: 'Workspace: the checkout under review is ' + dir3 + '. Your shell and file tools', status: 'working', polls: 0 });
    hFail.subs.set('2', { title: 'ship pfail queued-extra', prompt: '', status: 'draft', polls: 0 });
    hFail.tools.thread.get = async () => ({ cost: { tokens: 25_000_000, dollars: '$25.00' }, tasks: [], tasks_total: 2 }) as never;
    const outFail = await runPass(hFail, {
      base: 'main', out: out3, pass: 'pfail', stage: 'voices', planFlags: ['--depth-floor', 'full'],
      record: rec3, jam: 'jam_fail', step: '11', models: { 'outside-voice': { model_id: 'openai/gpt-6.3-astra', reasoning_mode: 'medium' } },
    });
    expect(hFail.starts).toHaveLength(0);
    expect(outFail).toContain('STOP: adversarial-native (subagent 1) failed');
    expect(outFail).toContain('STOP: reason=budget_exhausted');
    expect(outFail).toContain('BUDGET_DIAG:');
  }, 180_000);
});

describe('Step 11 outside-voice fixes: closed check-cap, corrupt ledger fail-closed, per-spawn guard, replay-only poll, queued reconciliation, stage-1 attribution, observe cmdCheck, stale stop.json guard, and HEAD^{tree} hash', () => {
  test('1, 2, 3, 7: closed check-cap keeps active record, corrupt ledger fails closed, per-spawn guard stops cmd 2, and observe cmdCheck emits BUDGET_DIAG + stop.json', async () => {
    // #1: closed check-cap --run A does not overwrite active run B on the same record
    const h1 = fresh();
    const rec1 = h1.record();
    const sA = h1.sb(['start', '--record', rec1, '--mode', 'observe', '--token-cap', '10M', '--reading', '1000']);
    const runA = h1.field(sA.out, 'BUDGET_RUN', 'id');
    expect(h1.sb(['close', '--record', rec1, '--reading', '2000']).code).toBe(0);
    const sB = h1.sb(['start', '--record', rec1, '--mode', 'observe', '--token-cap', '10M', '--reading', '3000']);
    const runB = h1.field(sB.out, 'BUDGET_RUN', 'id');
    expect(runB).not.toBe(runA);
    const badCheck = h1.sb(['check-cap', '--run', runA, '--step', '6', '--reading', '4000']);
    expect(badCheck.code).toBe(2);
    expect(parseRecordBlock(rec1)?.run).toBe(runB);

    // #2: corrupt ledger fails closed in runPhase instead of running unchecked
    const h2 = fresh();
    const rec2 = h2.record();
    const s2 = h2.sb(['start', '--record', rec2, '--mode', 'observe', '--token-cap', '10M', '--reading', '1000']);
    const led2 = h2.field(s2.out, 'BUDGET_RUN', 'ledger');
    fs.writeFileSync(led2, '{corrupt json');
    const marker2 = path.join(h2.root, 'should-not-run-2');
    const corruptRun = await runPhase({ dir: path.join(h2.root, 'r2'), phase: '2', commands: ['touch ' + marker2], record: rec2, cwd: h2.repo, env: h2.env, pollMs: 20 });
    expect(corruptRun.exit).toBe(3);
    expect(corruptRun.stdout.join('\n')).toContain('cannot read budget ledger');
    expect(fs.existsSync(marker2)).toBe(false);

    // #3: per-spawn guard stops command 2 when command 1 causes a stop on the ledger
    const h3 = fresh();
    const rec3 = h3.record();
    expect(h3.sb(['start', '--record', rec3, '--mode', 'observe', '--token-cap', '10M', '--reading', '1000']).code).toBe(0);
    const marker3 = path.join(h3.root, 'should-not-run-3');
    const stopViaNote = BIN_DIR + '/gstack-ship-budget note --record ' + rec3 + ' --step 6 --reading 20000000 || true';
    const perSpawn = await runPhase({ dir: path.join(h3.root, 'r3'), phase: '2', commands: [stopViaNote, 'touch ' + marker3], record: rec3, cwd: h3.repo, env: h3.env, pollMs: 20 });
    expect(perSpawn.exit).toBe(3);
    expect(fs.existsSync(marker3)).toBe(false);

    // #7: observe-mode cmdCheck stop emits BUDGET_DIAG + stop.json + stop_history[]
    const h7 = fresh();
    const rec7 = h7.record();
    const s7 = h7.sb(['start', '--record', rec7, '--mode', 'observe', '--token-cap', '10M', '--reading', '1000'], costEnv(baseSnap(1000)));
    const led7 = h7.field(s7.out, 'BUDGET_RUN', 'ledger');
    const end7 = makeSnap({ tokens: 15_001_000, list_usd: 12.0, turns: 6, fresh: 50_000 + 1_000_000, cache_read: 900_000 + 13_000_000, cache_write: 40_000, output: 10_000 + 1_000_000, own_tokens: 15_001_000, tasks_total: 0 });
    const chk7 = h7.sb(['check', '--record', rec7, '--step', '6', '--next', '6.5', '--reading', '15001000'], costEnv(end7));
    expect(chk7.code).toBe(3);
    expect(chk7.out).toContain('BUDGET_DIAG:');
    expect(chk7.out).toContain('BUDGET_NEXT:');
    expect(fs.existsSync(path.join(path.dirname(led7), 'stop.json'))).toBe(true);
    expect(h7.ledger(led7).stop_history?.length).toBe(1);
  });

  test('4, 5, 6: replay-only phase lets running readers collect, non-draft queued reader reconciles before cap stop, and stage-1 readers are attributed on pre-panel stop', async () => {
    // #4 + #5: completed phase command + resumed voices pass with a non-draft queued reader (lost mark) and a true draft queued reader + rendered reader
    const { dir, env } = passRepo();
    const rec = path.join(dir, '.state/rec45.md');
    fs.mkdirSync(path.dirname(rec), { recursive: true });
    expect(spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --token-cap 10M --reading 1000', '_', rec], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    const runDir = path.join(dir, '.state/run45');
    // Complete phase command 1 under cap first
    expect((await runPhase({ dir: runDir, phase: '3', commands: ['echo ok'], record: rec, cwd: dir, env: { ...env, GSTACK_SHIP_READING: '2000' }, pollMs: 20 })).exit).toBe(0);
    const passOut = path.join(runDir, 'pv');
    expect(spawnSync('bash', ['-c', 'gstack-review-dispatch pass --base main --out "$1" --pass pv --voices -- --depth-floor full', '_', passOut], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    const mfPath = path.join(passOut, 'pass-manifest.json');
    const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
    // adversarial-native is still 'queued' in manifest (lost reply after start), but host says 'working'!
    const native = mf.readers.find((r: any) => r.reader === 'adversarial-native');
    native.state = 'queued'; native.path = '1'; native.state_at = new Date().toISOString();
    // queued-draft is genuinely still a draft on the host
    mf.readers.push({ reader: 'queued-draft', role: 'specialist', stage: 'voices', state: 'queued', path: '2', title: 'ship pv queued-draft', effort: 'full', state_at: new Date().toISOString() });
    fs.writeFileSync(mfPath, JSON.stringify(mf, null, 2));
    const h = passHost(dir, env, { pollsToFinish: 2 });
    h.subs.set('1', { title: native.title, prompt: 'Workspace: the checkout under review is ' + dir + '. Your shell and file tools', status: 'working', polls: 0 });
    h.subs.set('2', { title: 'ship pv queued-draft', prompt: '', status: 'draft', polls: 0 });
    h.tools.thread.get = async () => ({ cost: { tokens: 25_000_000, dollars: '$25.00', own: { tokens: 5_000_000 } }, tasks: [{ label: 'Subagent 1', cost: { tokens: 20_000_000 } }], tasks_total: 1 }) as never;
    const out45 = await new AsyncFunction('tools', 'sleep', 'now', 'input', PHASE_PROGRAM)(
      h.tools, h.sleep, h.now,
      { dir: runDir, phase: '3', commands: ['echo ok'], record: rec, jam: 'jam_45', cwd: dir, pass: { base: 'main', out: passOut, pass: 'pv', stage: 'voices', planFlags: ['--depth-floor', 'full'], step: '11', laneModel: 'anthropic/claude-opus-5-5', models: { 'outside-voice': { model_id: 'openai/gpt-6.3-astra', reasoning_mode: 'medium' } } } },
    );
    // Replay-only phase did NOT stop before capy-review-pass; non-draft queued reader was reconciled & collected; draft queued reader & rendered outside-voice were NOT started!
    expect(h.starts).toHaveLength(0);
    expect(h.creates).toHaveLength(0);
    expect(out45).toContain('STOP: reason=budget_exhausted');
    expect(out45).toContain('BUDGET_DIAG:');
    expect(out45).not.toContain('NEXT: poll');
    const mfAfter = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
    expect(mfAfter.readers.find((r: any) => r.reader === 'adversarial-native').state).toBe('collected');
    expect(mfAfter.readers.find((r: any) => r.reader === 'outside-voice').state).toBe('planned');
    expect(mfAfter.readers.find((r: any) => r.reader === 'queued-draft').state).toBe('queued');

    // #6: stage-1 specialist spend attributed to panel_readers on pre-panel stop before Red Team (both untruncated & truncated)
    const { dir: dir6, env: env6 } = passRepo();
    const rec6 = path.join(dir6, '.state/rec6.md');
    fs.mkdirSync(path.dirname(rec6), { recursive: true });
    const env6Base = { ...env6, GSTACK_SHIP_COST_JSON: JSON.stringify({ v: 1, tokens: 1000, own: { tokens: 1000 }, tasks_total: 0 }) };
    expect(spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --token-cap 10M --reading 1000', '_', rec6], { cwd: dir6, env: env6Base, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    const h6 = passHost(dir6, env6, { pollsToFinish: 1 });
    let r6 = 0;
    h6.tools.thread.get = async () => {
      r6++;
      if (r6 === 1) return { cost: { tokens: 2_000_000, dollars: '$2.00', own: { tokens: 2_000_000 } }, tasks: [], tasks_total: 0 } as never;
      // Stage 1 specialist (path 1) spent 20M of 22M total tokens -> NOT untracked_subagent_majority!
      return { cost: { tokens: 22_001_000, dollars: '$10.00', own: { tokens: 2_001_000 } }, tasks: [{ label: 'Subagent 1', cost: { tokens: 20_000_000 } }], tasks_total: 1 } as never;
    };
    const out6 = await runPass(h6, { base: 'main', out: path.join(dir6, '.state/run6/p6'), pass: 'p6', planFlags: ['--depth-floor', 'full'], record: rec6, jam: 'jam_6', step: '9' });
    expect(out6).toContain('STOP: reason=budget_exhausted');
    expect(diagField(out6, 'signal')).not.toBe('untracked_subagent_majority');
    expect(diagField(out6, 'scope')).toContain('panel_readers:20000000(1)');
    expect(diagField(out6, 'scope')).toContain('other_subagents:0(0)');
  }, 180_000);

  test('8, 9: stale stop diagnostics never overwrite newer stop.json or mutate historical cap; HEAD^{tree} separates distinct clean commits', () => {
    // #8: stale diagnoseBudgetStop for stop A after resume + cap raise + stop B leaves stop B stop.json intact and preserves stop A cap
    const h = fresh();
    const rec = h.record();
    const s = h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '10M', '--reading', '1000']);
    const ledFile = h.field(s.out, 'BUDGET_RUN', 'ledger');
    expect(h.sb(['note', '--record', rec, '--step', '6', '--reading', '12000000']).code).toBe(3);
    const snapA = structuredClone(h.ledger(ledFile));
    const stopIdA = snapA.stop_history![0]!.stop_id;
    expect(h.sb(['resume', '--record', rec, '--token-cap', '30M', '--approved-by', 'owner', '--words', 'raise cap']).code).toBe(0);
    expect(h.sb(['note', '--record', rec, '--step', '9', '--reading', '35000000']).code).toBe(3);
    const stopBFile = path.join(path.dirname(ledFile), 'stop.json');
    const stopBBefore = JSON.parse(fs.readFileSync(stopBFile, 'utf8'));
    expect(stopBBefore.cap).toBe(30_000_000);
    // Replay late diagnostics for stop A
    diagnoseBudgetStop(ledFile, snapA, stopIdA, 'note', '6', '6.5', { cwd: h.repo, env: h.env });
    const stopBAfter = JSON.parse(fs.readFileSync(stopBFile, 'utf8'));
    expect(stopBAfter.stop_id).toBe(stopBBefore.stop_id);
    expect(stopBAfter.cap).toBe(30_000_000);
    const rowA = h.ledger(ledFile).stop_history!.find((x: any) => x.stop_id === stopIdA)!;
    expect(rowA.cap).toBe(10_000_000);

    // #9: HEAD^{tree} distinguishes two different clean commits while keeping empty commits identical
    const h9 = fresh();
    const wt1 = wtreeFingerprint(h9.repo);
    expect(spawnSync('git', ['commit', '--allow-empty', '-m', 'empty'], { cwd: h9.repo, env: h9.env, timeout: 15_000 }).status).toBe(0);
    const wtEmpty = wtreeFingerprint(h9.repo);
    expect(wtEmpty).toBe(wt1);
    fs.writeFileSync(path.join(h9.repo, 'app.ts'), 'export const x = 99;\n');
    expect(spawnSync('git', ['commit', '-am', 'substantive'], { cwd: h9.repo, env: h9.env, timeout: 15_000 }).status).toBe(0);
    const wtCommit2 = wtreeFingerprint(h9.repo);
    expect(wtCommit2).not.toBe(wt1);
  });

  test('Pass 3 regressions: check-cap 100m clock, voices stage filter, truncated unmatched bound, cross-poll capStopLines', async () => {
    // 1. Replay-only review phase past 100 active minutes (under token cap) stops at check-cap before dispatching next stage
    const { dir: d1, env: e1 } = passRepo();
    const rec1 = path.join(d1, '.state/rec1.md');
    fs.mkdirSync(path.dirname(rec1), { recursive: true });
    const start1 = spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --token-cap 50M --reading 1000', '_', rec1], { cwd: d1, env: e1, encoding: 'utf8', timeout: 60_000 });
    expect(start1.status).toBe(0);
    const led1 = /ledger=(\S+)/.exec(start1.stdout)![1]!;
    const runDir1 = path.join(d1, '.state/run1');
    const passOut1 = path.join(runDir1, 'p1');
    expect((await runPhase({ dir: runDir1, phase: '3', commands: ['echo ok'], record: rec1, cwd: d1, env: { ...e1, GSTACK_SHIP_READING: '2000' }, pollMs: 20 })).exit).toBe(0);
    const lj1 = JSON.parse(fs.readFileSync(led1, 'utf8'));
    lj1.created_at = new Date(Date.now() - 105 * 60_000).toISOString();
    fs.writeFileSync(led1, JSON.stringify(lj1, null, 2));
    const h1 = passHost(d1, e1, { pollsToFinish: 1 });
    h1.tools.thread.get = async () => ({ cost: { tokens: 2_000_000, dollars: '$2.00', own: { tokens: 2_000_000 } }, tasks: [], tasks_total: 0 }) as never;
    const out1 = await new AsyncFunction('tools', 'sleep', 'now', 'input', PHASE_PROGRAM)(
      h1.tools, h1.sleep, h1.now,
      { dir: runDir1, phase: '3', commands: ['echo ok'], record: rec1, jam: 'jam_clk', cwd: d1, pass: { base: 'main', out: passOut1, pass: 'p1', planFlags: ['--depth-floor', 'full'], step: '9', laneModel: 'anthropic/claude-opus-5-5' } },
    );
    expect(h1.creates).toHaveLength(0);
    expect(out1).toContain('STOP: past 100 minutes');
    const stop1 = JSON.parse(fs.readFileSync(path.join(path.dirname(led1), 'stop.json'), 'utf8'));
    expect(stop1.reason).toBe('past_100_minutes');

    // 2. Step 11 voices pre_panel stop sharing Step 9 manifest does not double-count Step 9 readers
    const { dir: d2, env: e2 } = passRepo();
    const rec2 = path.join(d2, '.state/rec2.md');
    fs.mkdirSync(path.dirname(rec2), { recursive: true });
    const e2Base = { ...e2, GSTACK_SHIP_COST_JSON: JSON.stringify({ v: 1, tokens: 0, own: { tokens: 0 }, tasks_total: 0 }) };
    expect(spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --token-cap 50M --reading 0', '_', rec2], { cwd: d2, env: e2Base, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    const h2 = passHost(d2, e2, { pollsToFinish: 1 });
    const passOut2 = path.join(d2, '.state/run2/p2');
    let p2Call = 0;
    h2.tools.thread.get = async () => {
      p2Call++;
      if (p2Call === 1) return { cost: { tokens: 5_000_000, dollars: '$5.00', own: { tokens: 5_000_000 } }, tasks: [], tasks_total: 0 } as never;
      return { cost: { tokens: 25_000_000, dollars: '$25.00', own: { tokens: 5_000_000 } }, tasks: [{ label: 'Subagent 1', cost: { tokens: 10_000_000 } }, { label: 'Subagent 2', cost: { tokens: 10_000_000 } }], tasks_total: 2 } as never;
    };
    const out2Step9 = await runPass(h2, { base: 'main', out: passOut2, pass: 'p2', planFlags: ['--depth-floor', 'full'], record: rec2, jam: 'jam_s2', step: '9' });
    expect(out2Step9).toContain('NOTE: 9');
    // Now Step 11 voices runs on the SAME pass-manifest.json with 80M total: 10M own, 20M Step 9 readers, 50M other subagents
    h2.tools.thread.get = async () => ({
      cost: { tokens: 80_000_000, dollars: '$80.00', own: { tokens: 10_000_000 } },
      tasks: [{ label: 'Subagent 1', cost: { tokens: 10_000_000 } }, { label: 'Subagent 2', cost: { tokens: 10_000_000 } }, { label: 'Subagent 3', cost: { tokens: 50_000_000 } }],
      tasks_total: 3,
    }) as never;
    const out2Step11 = await runPass(h2, { base: 'main', out: passOut2, pass: 'p2', stage: 'voices', planFlags: ['--depth-floor', 'full'], record: rec2, jam: 'jam_s2', step: '11', laneModel: 'anthropic/claude-opus-5-5', models: { 'outside-voice': { model_id: 'openai/gpt-6.3-astra', reasoning_mode: 'medium' } } });
    expect(out2Step11).toContain('STOP: reason=budget_exhausted');
    expect(diagField(out2Step11, 'scope')).toContain('panel_readers:20000000(2)');
    expect(diagField(out2Step11, 'scope')).toContain('other_subagents:50000000(1)');
    expect(diagField(out2Step11, 'signal')).toBe('untracked_subagent_majority');

    // 3. Truncated t.tasks (inFlightUnmatched > 0) with no prior notes never emits panel_window_upper_bound:0
    const { dir: d3, env: e3 } = passRepo();
    const rec3 = path.join(d3, '.state/rec3.md');
    fs.mkdirSync(path.dirname(rec3), { recursive: true });
    const e3Base = { ...e3, GSTACK_SHIP_COST_JSON: JSON.stringify({ v: 1, tokens: 1000, own: { tokens: 1000 }, tasks_total: 0 }) };
    const start3 = spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --token-cap 10M --reading 1000', '_', rec3], { cwd: d3, env: e3Base, encoding: 'utf8', timeout: 60_000 });
    expect(start3.status).toBe(0);
    const led3 = /ledger=(\S+)/.exec(start3.stdout)![1]!;
    const h3 = passHost(d3, e3, { pollsToFinish: 1 });
    let r3 = 0;
    h3.tools.thread.get = async () => {
      r3++;
      if (r3 === 1) return { cost: { tokens: 2_000_000, dollars: '$2.00', own: { tokens: 2_000_000 } }, tasks: [], tasks_total: 0 } as never;
      return { cost: { tokens: 22_001_000, dollars: '$10.00', own: { tokens: 2_001_000 } }, tasks: [], tasks_total: 25 } as never;
    };
    const out3 = await runPass(h3, { base: 'main', out: path.join(d3, '.state/run3/p3'), pass: 'p3', planFlags: ['--depth-floor', 'full'], record: rec3, jam: 'jam_s3', step: '9' });
    expect(out3).toContain('STOP: reason=budget_exhausted');
    expect(diagField(out3, 'scope')).toContain('panel_window_upper_bound:unknown');
    expect(diagField(out3, 'scope')).not.toContain('panel_window_upper_bound:0');
    const stop3 = JSON.parse(fs.readFileSync(path.join(path.dirname(led3), 'stop.json'), 'utf8'));
    expect(stop3.scope.panel_tokens).toBeNull();
    expect(stop3.scope.panel_kind).toBe('window_upper_bound');

    // 4. Cap hit with open reader past 200s poll deadline preserves full BUDGET_DIAG/BUDGET_NEXT/RECOVER across NEXT: poll
    const { dir: d4, env: e4 } = passRepo();
    const rec4 = path.join(d4, '.state/rec4.md');
    fs.mkdirSync(path.dirname(rec4), { recursive: true });
    const e4Base = { ...e4, GSTACK_SHIP_COST_JSON: JSON.stringify({ v: 1, tokens: 1000, own: { tokens: 1000 }, tasks_total: 0 }) };
    expect(spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --token-cap 10M --reading 1000', '_', rec4], { cwd: d4, env: e4Base, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    const passOut4 = path.join(d4, '.state/run4/p4');
    expect(spawnSync('bash', ['-c', 'gstack-review-dispatch pass --base main --out "$1" --pass p4 --voices -- --depth-floor full', '_', passOut4], { cwd: d4, env: e4, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    const mfPath4 = path.join(passOut4, 'pass-manifest.json');
    const mf4 = JSON.parse(fs.readFileSync(mfPath4, 'utf8'));
    const native4 = mf4.readers.find((r: any) => r.reader === 'adversarial-native');
    native4.state = 'created'; native4.path = '1';
    mf4.readers.push({ reader: 'queued-draft', role: 'outside-voice', stage: 'voices', state: 'queued', path: '2', title: 'ship p4 queued-draft', effort: 'host' });
    fs.writeFileSync(mfPath4, JSON.stringify(mf4, null, 2));
    const h4 = passHost(d4, e4, { pollsToFinish: 3 });
    h4.subs.set('1', { title: native4.title, prompt: 'Workspace: the checkout under review is ' + d4 + '. Your shell and file tools', status: 'working', polls: 0 });
    h4.subs.set('2', { title: 'ship p4 queued-draft', prompt: '', status: 'draft', polls: 0 });
    h4.tools.thread.get = async () => ({ cost: { tokens: 25_000_000, dollars: '$25.00', own: { tokens: 5_000_000 } }, tasks: [{ label: 'Subagent 1', cost: { tokens: 20_000_000 } }], tasks_total: 1 }) as never;
    const call1 = await runPass(h4, { base: 'main', out: passOut4, pass: 'p4', stage: 'voices', planFlags: ['--depth-floor', 'full'], record: rec4, jam: 'jam_s4', step: '11', budgetMs: 1000, tickMs: 1000, laneModel: 'anthropic/claude-opus-5-5', models: { 'outside-voice': { model_id: 'openai/gpt-6.3-astra', reasoning_mode: 'medium' } } });
    expect(call1).toContain('NEXT: poll');
    expect(h4.starts).toHaveLength(0);
    expect(h4.creates).toHaveLength(0);
    // Resume poll call 2: open reader finishes and full first-stop diagnostics are emitted (not the short already-stopped notice!)
    const call2 = await runPass(h4, { base: 'main', out: passOut4, pass: 'p4', stage: 'voices', planFlags: ['--depth-floor', 'full'], record: rec4, jam: 'jam_s4', step: '11', laneModel: 'anthropic/claude-opus-5-5', models: { 'outside-voice': { model_id: 'openai/gpt-6.3-astra', reasoning_mode: 'medium' } } });
    expect(call2).toContain('STOP: reason=budget_exhausted');
    expect(call2).toContain('BUDGET_DIAG:');
    expect(call2).toContain('BUDGET_NEXT:');
    expect(call2).toContain('RECOVER:');
    expect(call2).not.toContain('NEXT: poll');
    expect(fs.existsSync(path.join(passOut4, 'cap-stop-voices.json'))).toBe(false);
  }, 180_000);

  test('Run 2 regressions: simultaneous time+cap preserves spend, v1 claude upgrade keeps vanished child keys, successor handoff closing note, idempotent reopened note, and stale cap-stop cleared on resume', async () => {
    // 1. Simultaneous 100m + over-cap evaluates token cap first & persists 60M; under-cap 100m persists 30M before timeStop
    const h1 = fresh();
    const rec1 = h1.record();
    const s1 = h1.sb(['start', '--record', rec1, '--mode', 'observe', '--token-cap', '50M', '--reading', '10000000']);
    const led1 = h1.field(s1.out, 'BUDGET_RUN', 'ledger');
    const l1 = h1.ledger(led1);
    l1.created_at = new Date(Date.now() - 110 * 60_000).toISOString();
    fs.writeFileSync(led1, JSON.stringify(l1, null, 2));
    const both = h1.sb(['check-cap', '--record', rec1, '--step', '9', '--reading', '70000000']);
    expect(both.code).toBe(3);
    expect(both.out).toContain('STOP: reason=budget_exhausted');
    expect(both.out).toContain('BUDGET_DIAG:');
    expect(h1.ledger(led1).meter.last).toBe(70_000_000);
    // Under-cap time stop still persists fresh reading (30M -> used=20M) so successor handoff carries it
    const h1b = fresh();
    const rec1b = h1b.record();
    const s1b = h1b.sb(['start', '--record', rec1b, '--mode', 'observe', '--token-cap', '50M', '--meter-source', 'thread_A', '--reading', '10000000']);
    const led1b = h1b.field(s1b.out, 'BUDGET_RUN', 'ledger');
    const l1b = h1b.ledger(led1b);
    l1b.created_at = new Date(Date.now() - 110 * 60_000).toISOString();
    fs.writeFileSync(led1b, JSON.stringify(l1b, null, 2));
    const timeOnly = h1b.sb(['check-cap', '--record', rec1b, '--step', '9', '--reading', '40000000']);
    expect(timeOnly.code).toBe(3);
    expect(timeOnly.out).toContain('STOP: past 100 minutes');
    expect(h1b.ledger(led1b).meter.last).toBe(40_000_000);
    expect(h1b.ledger(led1b).stop_history!.at(-1)!.used).toBe(30_000_000);
    const res1b = h1b.sb(['resume', '--record', rec1b, '--meter-source', 'thread_B', '--reading', '1000']);
    expect(res1b.code).toBe(0);
    expect(res1b.out).toContain('used=30000000');

    // 2. Upgrading v1 claude-meter.json when a child subagent JSONL vanished preserves child charges & marks attribution unknown
    const cRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gst-cl-v1-'));
    const proj = path.join(cRoot, 'projects', 'p1');
    fs.mkdirSync(proj, { recursive: true });
    const sid = '22222222-2222-2222-2222-222222222222';
    const rootFile = path.join(proj, sid + '.jsonl');
    const mkLine = (id: string, inp: number, cr: number, out: number) => JSON.stringify({
      type: 'assistant', uuid: id, isSidechain: false, sessionId: sid, requestId: 'req-' + id,
      message: { id, model: 'claude-opus-5-5', usage: { input_tokens: inp, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }, cache_read_input_tokens: cr, output_tokens: out } },
    });
    fs.writeFileSync(rootFile, mkLine('m1', 1000, 500, 500) + '\n' + mkLine('m2', 5000, 4000, 1000) + '\n');
    const v1State: any = {
      schema_version: 1, config_dir: cRoot, sessions: [sid],
      files: {}, keys: { 'm1|req-m1': [1000, 0, 500, 500], 'm_child|req-c1': [4000, 0, 3000, 1000] },
      last_key: 'm1|req-m1',
    };
    const u = readClaudeUsage(v1State);
    expect(u.total).toBe(20_000);
    const csnap = claudeCostSnapshot(v1State);
    expect(csnap.tokens).toBe(20_000);
    expect(csnap.list_usd).toBeNull();
    expect(csnap.own).toBeNull();
    expect(csnap.tasks_total).toBeNull();
    fs.rmSync(cRoot, { recursive: true, force: true });

    // 3. Successor handoff after pre_panel stop between Stage 1 and Stage 2 closes without BUDGET_READING_REJECTED
    const { dir: d3, env: e3 } = passRepo();
    const rec3 = path.join(d3, '.state/rec3.md');
    fs.mkdirSync(path.dirname(rec3), { recursive: true });
    expect(spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --token-cap 10M --meter-source thread_A --reading 1000000', '_', rec3], { cwd: d3, env: e3, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    const passOut3 = path.join(d3, '.state/run3/p3');
    const h3 = passHost(d3, e3, { pollsToFinish: 1 });
    let r3c = 0;
    h3.tools.thread.get = async () => {
      r3c++;
      if (r3c === 1) return { cost: { tokens: 15_000_000, dollars: '$15.00', own: { tokens: 15_000_000 } }, tasks: [], tasks_total: 0 } as never;
      return { cost: { tokens: 20_000_000, dollars: '$20.00', own: { tokens: 15_000_000 } }, tasks: [{ label: 'Subagent 1', cost: { tokens: 5_000_000 } }], tasks_total: 1 } as never;
    };
    // Run on thread_A: Stage 1 runs, pre_panel stops before Stage 2 (before = 15M saved on manifest)
    const stop3 = await runPass(h3, { base: 'main', out: passOut3, pass: 'p3', planFlags: ['--depth-floor', 'full'], record: rec3, jam: 'thread_A', step: '9' });
    expect(stop3).toContain('STOP: reason=budget_exhausted');
    // Hand off to successor thread_B whose counter starts at 1M (well below thread_A's 15M before!)
    const res3 = spawnSync('bash', ['-c', 'gstack-ship-budget resume --record "$1" --meter-source thread_B --reading 1000000 --credits 1000 --token-cap 100M --approved-by owner --words handoff', '_', rec3], { cwd: d3, env: e3, encoding: 'utf8', timeout: 60_000 });
    expect(res3.status, res3.stderr).toBe(0);
    h3.tools.thread.get = async () => ({ cost: { tokens: 3_000_000, dollars: '$3.00', own: { tokens: 1_500_000 } }, tasks: [{ label: 'Subagent 2', cost: { tokens: 1_500_000 } }], tasks_total: 1 }) as never;
    const succ3 = await runPass(h3, { base: 'main', out: passOut3, pass: 'p3', planFlags: ['--depth-floor', 'full'], record: rec3, jam: 'thread_B', step: '9' });
    expect(succ3).not.toContain('BUDGET_READING_REJECTED');
    expect(succ3).toContain('NOTE: 9');
    expect(succ3).toContain('NEXT: judge');

    // 4. Reopening a completed manifest is idempotent (no duplicate reader note, no double-counted panel_readers)
    const { dir: d4, env: e4 } = passRepo();
    const rec4 = path.join(d4, '.state/rec4.md');
    fs.mkdirSync(path.dirname(rec4), { recursive: true });
    const s4 = spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --token-cap 40M --reading 0', '_', rec4], { cwd: d4, env: { ...e4, GSTACK_SHIP_COST_JSON: JSON.stringify({ v: 1, tokens: 0, own: { tokens: 0 }, tasks_total: 0 }) }, encoding: 'utf8', timeout: 60_000 });
    expect(s4.status).toBe(0);
    const led4 = /ledger=(\S+)/.exec(s4.stdout)![1]!;
    const passOut4 = path.join(d4, '.state/run4/p4');
    const h4 = passHost(d4, e4, { pollsToFinish: 1 });
    let r4c = 0;
    h4.tools.thread.get = async () => {
      r4c++;
      if (r4c <= 2) return { cost: { tokens: 5_000_000, dollars: '$5.00', own: { tokens: 5_000_000 } }, tasks: [], tasks_total: 0 } as never;
      return { cost: { tokens: 60_000_000, dollars: '$60.00', own: { tokens: 10_000_000 } }, tasks: [{ label: 'Subagent 1', cost: { tokens: 25_000_000 } }, { label: 'Subagent 2', cost: { tokens: 25_000_000 } }], tasks_total: 2 } as never;
    };
    const first4 = await runPass(h4, { base: 'main', out: passOut4, pass: 'p4', planFlags: ['--depth-floor', 'full'], record: rec4, jam: 'thread_4', step: '9' });
    expect(first4).toContain('STOP: gstack-ship-budget note exited 3');
    const notesAfterFirst = JSON.parse(fs.readFileSync(led4, 'utf8')).notes.length;
    expect(spawnSync('bash', ['-c', 'gstack-ship-budget resume --record "$1" --token-cap 100M --approved-by owner --words "raise"', '_', rec4], { cwd: d4, env: e4, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    const second4 = await runPass(h4, { base: 'main', out: passOut4, pass: 'p4', planFlags: ['--depth-floor', 'full'], record: rec4, jam: 'thread_4', step: '9' });
    expect(second4).toContain('NEXT: judge');
    const notesAfterSecond = JSON.parse(fs.readFileSync(led4, 'utf8')).notes;
    expect(notesAfterSecond.length).toBe(notesAfterFirst);
    // And even if a duplicate keyed note were appended directly, computeScope deduplicates by key
    const ledger4 = JSON.parse(fs.readFileSync(led4, 'utf8'));
    ledger4.notes.push(structuredClone(ledger4.notes[0]));
    fs.writeFileSync(led4, JSON.stringify(ledger4, null, 2));
    const stopAfter4 = spawnSync('bash', ['-c', 'gstack-ship-budget check-cap --record "$1" --step 11 --reading 105000000', '_', rec4], { cwd: d4, env: { ...e4, GSTACK_SHIP_COST_JSON: JSON.stringify({ v: 1, tokens: 105_000_000, own: { tokens: 10_000_000 }, tasks_total: 3 }) }, encoding: 'utf8', timeout: 60_000 });
    expect(stopAfter4.status).toBe(3);
    expect(diagField(stopAfter4.stdout, 'scope')).toContain('panel_readers:50000000(2)');

    // 5. Stale cap-stop-<stage>.json is dropped when owner resumed with higher cap
    const { dir: d5, env: e5 } = passRepo();
    const rec5 = path.join(d5, '.state/rec5.md');
    fs.mkdirSync(path.dirname(rec5), { recursive: true });
    expect(spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --token-cap 50M --reading 1000', '_', rec5], { cwd: d5, env: e5, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    const passOut5 = path.join(d5, '.state/run5/p5');
    fs.mkdirSync(passOut5, { recursive: true });
    fs.writeFileSync(path.join(passOut5, 'cap-stop-pass.json'), JSON.stringify(['STOP: reason=budget_exhausted stale']));
    const h5 = passHost(d5, e5, { pollsToFinish: 1 });
    h5.tools.thread.get = async () => ({ cost: { tokens: 2_000_000, dollars: '$2.00', own: { tokens: 2_000_000 } }, tasks: [], tasks_total: 0 }) as never;
    const out5 = await runPass(h5, { base: 'main', out: passOut5, pass: 'p5', planFlags: ['--depth-floor', 'full'], record: rec5, jam: 'thread_5', step: '9' });
    expect(out5).not.toContain('stale');
    expect(out5).toContain('NEXT: judge');
    expect(fs.existsSync(path.join(passOut5, 'cap-stop-pass.json'))).toBe(false);
  }, 180_000);
});
