import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { importFromRoot, resolveRegressionRoot } from './root';

interface BudgetHarnessHandle {
  root: string;
  repo: string;
  state: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
  record: () => string;
  sb: (args: string[]) => { code: number | null; out: string; err: string };
  field: (out: string, prefix: string, key: string) => string;
  ledger: (p: string) => { cap?: number; stopped?: { reason?: string }; superseded_by?: string };
}

interface ShipFixtureHandle {
  root: string;
  work: string;
  cleanup: () => void;
  advanceBase: (files: Record<string, string>) => void;
  run: (bin: string, args: string[], extraEnv: Record<string, string>) => { status: number | null; stdout: string; stderr: string };
}

type RunRecordReadResult = { kind: 'record'; record: { run: string; state: string } } | { kind: string };

const ROOT = resolveRegressionRoot();
const { budgetHarness } = await importFromRoot<{
  budgetHarness: () => BudgetHarnessHandle;
}>(ROOT, 'test/helpers/ship-budget-harness.ts');
const { changeRunRecord, readRunRecord } = await importFromRoot<{
  changeRunRecord: (cwd: string, action: string, run: string, extra?: Record<string, unknown>) => { ok: boolean };
  readRunRecord: (cwd: string) => RunRecordReadResult;
}>(ROOT, 'lib/ship-run-record.ts');
const { runClock } = await importFromRoot<{
  runClock: (opts: { created_at: string; checkout: string }, env: NodeJS.ProcessEnv, now: number) => { active: number };
}>(ROOT, 'lib/ship-clock.ts');
const { callLogFile } = await importFromRoot<{
  callLogFile: (env: NodeJS.ProcessEnv) => string;
}>(ROOT, 'lib/ship-call-log.ts');
const { shipFixture, PREFLIGHT } = await importFromRoot<{
  shipFixture: () => ShipFixtureHandle;
  PREFLIGHT: string;
}>(ROOT, 'test/helpers/ship-bin-fixture.ts');

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function fresh(): BudgetHarnessHandle {
  const h = budgetHarness();
  cleanups.push(() => h.cleanup());
  return h;
}

describe('Behavioral regression contract: ship budget re-attach, aliasing, chain resume, clock scope, and preflight binding (#4877 -> #4882)', () => {
  test('rerun of budget start inside an open /ship re-attaches and enforces cap monotonicity without superseding', () => {
    const h = fresh();
    const record = h.record();
    const first = h.sb(['start', '--record', record, '--mode', 'observe', '--token-cap', '10M', '--reading', '1000000']);
    expect(first.code, first.out + first.err).toBe(0);
    const runId = h.field(first.out, 'BUDGET_RUN', 'id');
    const ledgerPath = h.field(first.out, 'BUDGET_RUN', 'ledger');

    expect(changeRunRecord(h.repo, 'preflight', 'r1').ok).toBe(true);
    expect(h.sb(['note', '--record', record, '--step', '9', '--reading', '5000000']).code).toBe(0);

    for (const attempted of ['none', '50M']) {
      const again = h.sb(['start', '--record', record, '--mode', 'observe', '--token-cap', attempted, '--reading', '6000000']);
      expect(again.code, again.out + again.err).toBe(0);
      expect(h.field(again.out, 'BUDGET_RUN', 'id')).toBe(runId);
      expect(again.out).not.toContain('SUPERSEDED:');
      expect(h.ledger(ledgerPath).cap).toBe(10_000_000);
      expect(again.out).toMatch(/^CAP: kept admission_cap=10000000\b/m);
    }

    const stricter = h.sb(['start', '--record', record, '--mode', 'observe', '--token-cap', '8M', '--reading', '6000000']);
    expect(stricter.code, stricter.out + stricter.err).toBe(0);
    expect(h.field(stricter.out, 'BUDGET_RUN', 'id')).toBe(runId);
    expect(h.ledger(ledgerPath).cap).toBe(8_000_000);
    expect(stricter.out).toMatch(/^CAP: lowered admission_cap=8000000\b/m);

    const past = h.sb(['start', '--record', record, '--mode', 'observe', '--token-cap', '3M', '--reading', '6500000']);
    expect(past.code, past.out + past.err).toBe(3);
    expect(h.field(past.out, 'BUDGET_RUN', 'id')).toBe(runId);
    expect(past.out).toMatch(/^STOP: reason=budget_exhausted\b/m);
    expect(h.ledger(ledgerPath).stopped?.reason).toBe('budget_exhausted');
  }, 30_000);

  test('start --ledger aliasing an earlier run ledger is refused with exit 2 and leaves the earlier ledger untouched', () => {
    const h = fresh();
    const record = h.record();
    const first = h.sb(['start', '--record', record, '--mode', 'observe', '--token-cap', '10M', '--reading', '1000000']);
    const ledgerPath = h.field(first.out, 'BUDGET_RUN', 'ledger');
    expect(h.sb(['note', '--record', record, '--step', '9', '--reading', '2000000']).code).toBe(0);

    const beforeBytes = fs.readFileSync(ledgerPath, 'utf8');
    const dir = path.dirname(ledgerPath);
    const symlinkAlias = path.join(h.root, 'ledger-link.json');
    fs.symlinkSync(ledgerPath, symlinkAlias);
    for (const alias of [ledgerPath, path.join(dir, '..', path.basename(dir), 'budget.json'), symlinkAlias]) {
      const r = h.sb(['start', '--record', record, '--mode', 'observe', '--reading', '4000000', '--ledger', alias]);
      expect(r.code, `expected usage error exit 2 for alias ${alias}`).toBe(2);
      expect(r.err.trim().length).toBeGreaterThan(0);
    }
    expect(fs.readFileSync(ledgerPath, 'utf8')).toBe(beforeBytes);

    const distinctPath = path.join(h.root, 'fresh-ledger.json');
    const ok = h.sb(['start', '--record', record, '--mode', 'observe', '--reading', '4000000', '--ledger', distinctPath]);
    expect(ok.code, ok.out + ok.err).toBe(0);
    expect(h.field(ok.out, 'BUDGET_RUN', 'ledger')).toBe(distinctPath);
  }, 30_000);

  test('resume --run of a superseded run supersedes the newest open successor in its chain', () => {
    const h = fresh();
    const record = h.record();
    const a = h.field(h.sb(['start', '--record', record, '--mode', 'observe', '--reading', '1000000']).out, 'BUDGET_RUN', 'id');
    expect(h.sb(['note', '--record', record, '--step', '9', '--reading', '2000000']).code).toBe(0);
    const b = h.field(h.sb(['start', '--record', record, '--mode', 'observe', '--reading', '3000000']).out, 'BUDGET_RUN', 'id');
    expect(h.sb(['note', '--record', record, '--step', '9', '--reading', '4000000']).code).toBe(0);
    const c = h.field(h.sb(['start', '--record', record, '--mode', 'observe', '--reading', '5000000']).out, 'BUDGET_RUN', 'id');
    expect(new Set([a, b, c]).size).toBe(3);

    const resumed = h.sb(['resume', '--run', a, '--reading', '6000000']);
    expect(resumed.code, resumed.out + resumed.err).toBe(0);
    expect(h.ledger(path.join(h.state, 'ship-runs', c, 'budget.json')).superseded_by).toBe(a);
    expect(h.ledger(path.join(h.state, 'ship-runs', a, 'budget.json')).superseded_by).toBeUndefined();
  }, 30_000);

  test('active-time clock ignores calls in a nested git checkout while counting calls in a plain subdirectory', () => {
    for (const [kind, expectActiveOver100] of [['nested', false], ['subdir', true]] as const) {
      const h = fresh();
      const targetDir = path.join(h.repo, kind === 'nested' ? 'vendor/nested-repo' : 'src');
      fs.mkdirSync(targetDir, { recursive: true });
      if (kind === 'nested') {
        const init = spawnSync('git', ['init', '-q'], { cwd: targetDir, env: h.env, timeout: 30_000 });
        expect(init.status).toBe(0);
      }
      const now = Date.now();
      const createdAt = new Date(now - 180 * 60_000).toISOString();
      const logPath = callLogFile(h.env);
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      const rows: string[] = [];
      const addSpan = (fromMinAgo: number, toMinAgo: number, cwd: string) => {
        for (let m = fromMinAgo; m >= toMinAgo; m -= 2) {
          rows.push(
            JSON.stringify({
              v: 1,
              bin: 'gstack-ship-budget',
              sub: 'note',
              start: new Date(now - m * 60_000).toISOString(),
              ms: 500,
              exit: 0,
              cwd,
            }),
          );
        }
      };
      addSpan(180, 150, h.repo);
      addSpan(148, 22, targetDir);
      addSpan(20, 0, h.repo);
      fs.writeFileSync(logPath, rows.join('\n') + '\n');
      const clock = runClock({ created_at: createdAt, checkout: fs.realpathSync(h.repo) }, h.env, now);
      if (expectActiveOver100) {
        expect(clock.active, `subdir should keep active clock > 100m (got ${clock.active})`).toBeGreaterThan(100);
      } else {
        expect(clock.active, `nested checkout must not keep parent active clock > 100m (got ${clock.active})`).toBeLessThan(100);
      }
    }
  }, 30_000);

  test('preflight explicitly binds its run ledger so closing finishes its own open run', () => {
    const budgetBin = path.join(ROOT, 'bin', 'gstack-ship-budget');
    const fPos = shipFixture();
    cleanups.push(() => fPos.cleanup());
    const recPos = path.join(fPos.root, 'r1-pos.md');
    fs.writeFileSync(recPos, '# /ship record\n');
    expect(fPos.run(budgetBin, ['start', '--record', recPos, '--mode', 'observe', '--reading', '1000', '--credits', '1'], {}).status).toBe(0);
    const pfPos = fPos.run(PREFLIGHT, ['--base', 'main', '--run', 'r1'], {});
    expect(pfPos.status, pfPos.stdout + pfPos.stderr).toBe(0);
    const posLedgerPath = /ledger=(\S+)/.exec(fs.readFileSync(recPos, 'utf8'))![1]!;
    expect(JSON.parse(fs.readFileSync(posLedgerPath, 'utf8')).ship_run, 'preflight must bind ledger.ship_run to r1').toBe('r1');
    const ownClose = fPos.run(budgetBin, ['close', '--record', recPos, '--reading', '2000', '--credits', '2'], {});
    expect(ownClose.status, ownClose.stdout + ownClose.stderr).toBe(0);
    expect(ownClose.stdout).toContain('RUN_ENDED:');
    const posState = readRunRecord(fPos.work);
    expect(posState.kind).toBe('record');
    if (posState.kind === 'record' && 'record' in posState) {
      expect(posState.record.run).toBe('r1');
      expect(posState.record.state).toBe('finished');
    }
  }, 30_000);

  test('abandoned run late close never ends a newer unmetered run opened by a later preflight', () => {
    const budgetBin = path.join(ROOT, 'bin', 'gstack-ship-budget');
    const f = shipFixture();
    cleanups.push(() => f.cleanup());
    const runBudget = (args: string[]) => f.run(budgetBin, args, {});
    const runPreflight = (runId: string) => f.run(PREFLIGHT, ['--base', 'main', '--run', runId], {});

    const rec = path.join(f.root, 'r1.md');
    fs.writeFileSync(rec, '# /ship record\n');
    expect(runBudget(['start', '--record', rec, '--mode', 'observe', '--reading', '1000', '--credits', '1']).status).toBe(0);
    const pf1 = runPreflight('r1');
    expect(pf1.status, pf1.stdout + pf1.stderr).toBe(0);
    const ledgerPath = /ledger=(\S+)/.exec(fs.readFileSync(rec, 'utf8'))![1]!;
    expect(JSON.parse(fs.readFileSync(ledgerPath, 'utf8')).ship_run).toBe('r1');

    expect(changeRunRecord(f.work, 'abandon', 'r1', { ended_by: 'test' }).ok).toBe(true);
    f.advanceBase({ 'docs/a.md': 'a\n' });
    const bare = path.join(f.root, 'r2.md');
    fs.writeFileSync(bare, '# /ship record\n');
    expect(runBudget(['start', '--record', bare]).stdout).toContain('BUDGET: unmetered');
    const pf2 = runPreflight('r2');
    expect(pf2.status, pf2.stdout + pf2.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(ledgerPath, 'utf8')).ship_run).toBe('r1');

    expect(runBudget(['note', '--record', rec, '--step', '9', '--reading', '1500', '--credits', '1']).status).toBe(0);
    const lateClose = runBudget(['close', '--record', rec, '--reading', '2000', '--credits', '2']);
    expect(lateClose.status, lateClose.stdout + lateClose.stderr).toBe(0);
    expect(lateClose.stdout).not.toContain('RUN_ENDED:');
    const state = readRunRecord(f.work);
    expect(state.kind).toBe('record');
    if (state.kind === 'record' && 'record' in state) {
      expect(state.record.run).toBe('r2');
      expect(state.record.state).toBe('open');
    }
  }, 30_000);
});
