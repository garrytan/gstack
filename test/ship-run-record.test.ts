/**
 * GST-3260 PR 1: the /ship run record replaces the bare run marker. A run is open until a gstack command ends it (finish,
 * stop, gstack-skill-end, or gstack-ship-run abandon), never because a lease line aged out or another run's touch pruned
 * it (probe 002). A bare marker reads as legacy and an unreadable record fails closed, and both are ended with one recorded abandon. Also: a stop binds to the head its
 * stopping row read (#4591), and the round history counts a reused run id once per head (gstack-evals#406).
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { lineOf, PREFLIGHT, shipFixture, type ShipFx } from './helpers/ship-bin-fixture';

setDefaultTimeout(120_000);
const BIN = path.dirname(PREFLIGHT);
const CHECKOUT = { GSTACK_LEASE_DIR: '', GSTACK_APPROVALS_MIRROR: '0' };
const CAPTAIN = 'Captain GStack Minder (GSTA-36)';
const fixtures: ShipFx[] = [];
const fx = (...a: Parameters<typeof shipFixture>) => { const f = shipFixture(...a); fixtures.push(f); return f; };
afterEach(() => { while (fixtures.length) fixtures.pop()!.cleanup(); });

const recordFile = (f: ShipFx) => path.resolve(f.work, f.git('rev-parse', '--git-path', 'gstack-ship-run').stdout.trim());
const record = (f: ShipFx) => { const t = fs.readFileSync(recordFile(f), 'utf8'); return t.trim().startsWith('{') ? JSON.parse(t) : { legacy: t.trim() }; };
/** Moves the record's clock back, as if the run started and last beat `minutes` ago. */
const age = (f: ShipFx, minutes: number) => {
  const t = fs.readFileSync(recordFile(f), 'utf8');
  if (!t.trim().startsWith('{')) return;
  const back = (iso: string) => new Date(Date.parse(iso) - minutes * 60_000).toISOString();
  const r = JSON.parse(t);
  fs.writeFileSync(recordFile(f), JSON.stringify({ ...r, started_at: back(r.started_at), beat_at: back(r.beat_at) }) + '\n');
};
const run = (f: ShipFx, bin: string, args: string[]) => f.run(path.join(BIN, bin), args, CHECKOUT);
const preflight = (f: ShipFx, id?: string) => f.run(PREFLIGHT, ['--base', 'main', ...(id ? ['--run', id] : [])], CHECKOUT);
const head = (f: ShipFx) => f.git('rev-parse', 'HEAD').stdout.trim();

describe('a /ship run stays open until a gstack command ends it (GST-3260)', () => {
  // Value: protects=probe 002, a live run whose lease line another run's touch pruned after 120 minutes still blocks a full
  //   preflight; fails_when=preflight reads gstack-lease open and merges the base under a live run's readers; seam=the run record
  test('probe 002: a live run past 120 minutes, after another run\'s lease touch, still reads open', () => {
    const f = fx();
    expect(preflight(f, 'r1').status).toBe(0);
    const lease = path.join(f.work, '.git', 'gstack-leases', String(process.pid));
    fs.writeFileSync(lease, fs.readFileSync(lease, 'utf8').replace(/^(run r1 )(\d+)$/m, (_, p, t) => `${p}${Number(t) - 10800}`));
    const touch = f.run(path.join(BIN, 'gstack-lease'), ['touch', '--root', f.work, '--pid', String(process.pid), '--run', 'r2'], CHECKOUT);
    expect(touch.status, touch.stderr).toBe(0);
    expect(fs.readFileSync(lease, 'utf8')).not.toMatch(/^run r1 /m);
    age(f, 180);
    f.advanceBase({ 'docs/new.md': '# new\n' });
    const again = preflight(f, 'r3');
    expect(again.status).toBe(3);
    expect(again.stdout).toContain('STOP: /ship run r1 is open on this checkout and past its preflight (');
    expect(again.stdout).toContain('state open, beat_age 180m');
    expect(again.stdout).not.toContain('MERGE:');
    expect(run(f, 'gstack-ship-run', ['status']).stdout).toMatch(/^RUN_STATE: run=r1 state=open beat_age=180m /m);
  });



  // Value: protects=a stopped record of another run is replaced by a new --run, while a preflight with no --run stops on it;
  //   fails_when=a bare preflight merges the base under the stopped run's stop head; seam=lib/ship-preflight.ts shipRunClear
  test('a stopped record of another run: a new --run replaces it, a preflight with no --run stops', () => {
    const f = fx();
    expect(preflight(f, 'ro').status).toBe(0);
    const s = head(f);
    fs.writeFileSync(recordFile(f), JSON.stringify({ ...record(f), state: 'stopped', stop: { head: s, tree: f.git('rev-parse', 'HEAD^{tree}').stdout.trim() } }) + '\n');
    f.advanceBase({ 'docs/new.md': '# new\n' });
    const bare = preflight(f);
    expect(bare.status).toBe(3);
    expect(bare.stdout).toContain('STOP: /ship run ro is open on this checkout and past its preflight (');
    expect(bare.stdout).not.toContain('MERGE:');
    const next = preflight(f, 'r2');
    expect(next.status, next.stdout).toBe(0);
    expect(lineOf(next.stdout, 'MERGE')).toMatch(/^MERGE: merged origin\/main at /);
    expect(record(f)).toMatchObject({ run: 'r2', state: 'open' });
  });

  // Value: protects=an unreadable record fails closed (preflight refuses) and one abandon naming its digest ends it;
  //   fails_when=a corrupt record reads as no run; seam=lib/ship-run-record.ts readRunRecord, gstack-ship-run
  test('an unreadable record stops preflight; abandon --run unknown takes only its digest', () => {
    const f = fx();
    fs.writeFileSync(recordFile(f), '{"v":1,"run":\n');
    f.advanceBase({ 'docs/new.md': '# new\n' });
    const pre = preflight(f, 'r2');
    expect(pre.status).toBe(3);
    expect(pre.stdout).toContain('STOP: /ship run unknown is open on this checkout and past its preflight (');
    expect(pre.stdout).toContain('state unreadable');
    const status = run(f, 'gstack-ship-run', ['status']);
    expect(status.status).toBe(1);
    expect(status.stderr).toContain('(SHIP_RUN_RECORD_UNREADABLE;');
    const sha = /sha256=([0-9a-f]{64})/.exec(status.stdout)?.[1];
    expect(sha).toBeDefined();
    const end = (digest: string) => run(f, 'gstack-ship-run', ['abandon', '--run', 'unknown', '--sha256', digest, '--by', CAPTAIN, '--reason', 'corrupt record']);
    expect(end('0'.repeat(64)).status).toBe(3);
    expect(end(sha!).status).toBe(0);
    const next = preflight(f, 'r2');
    expect(next.status, next.stdout).toBe(0);
    expect(lineOf(next.stdout, 'MERGE')).toMatch(/^MERGE: merged origin\/main at /);
    expect(record(f)).toMatchObject({ run: 'r2', state: 'open' });
  });

  // Value: protects=abandon refuses a run that beat in the last 60 minutes and gstack's own names, and a review-log beat counts;
  //   fails_when=a working run can be abandoned by mistake; seam=gstack-ship-run abandon, gstack-review-log --start
  test('abandon refuses under 60 minutes and as gstack; a review start beats the run', () => {
    const f = fx();
    expect(preflight(f, 'r1').status).toBe(0);
    const end = (by = CAPTAIN) => run(f, 'gstack-ship-run', ['abandon', '--run', 'r1', '--by', by, '--reason', 'stopped answering']);
    const young = end();
    expect(young.status).toBe(3);
    expect(young.stderr).toContain('(SHIP_RUN_ABANDON_REFUSED;');
    expect(young.stderr).toMatch(/beat_age 0m; the earliest abandon is \d{4}-\d\d-\d\dT/);
    age(f, 61);
    expect(end('gstack').status).toBe(2);
    expect(run(f, 'gstack-ship-run', ['abandon', '--run', 'r9', '--by', CAPTAIN, '--reason', 'x']).status).toBe(3);
    const start = run(f, 'gstack-review-log', ['--start', 'review']);
    expect(start.status, start.stderr).toBe(0);
    expect(Date.now() - Date.parse(record(f).beat_at)).toBeLessThan(60_000);
    expect(end().status).toBe(3);
    age(f, 61);
    const ok = end();
    expect(ok.status, ok.stderr).toBe(0);
  });

  // Value: protects=amendment C, gstack-skill-end ends its session's run on any outcome so the next preflight replaces it, and
  //   never touches another run; fails_when=a crashed or aborted /ship leaves an open run; seam=bin/gstack-skill-end
  for (const outcome of ['error', 'abort']) {
    test(`gstack-skill-end --outcome ${outcome} finishes its own run only`, () => {
      const f = fx();
      const skillEnd = (id: string) => f.run(path.join(BIN, 'gstack-skill-end'), ['--skill', 'ship', '--outcome', outcome, '--session-id', id, '--tel-start', '0'], { GSTACK_LEASE_DIR: path.join(f.root, 'install-leases') });
      expect(preflight(f, 's1').status).toBe(0);
      expect(skillEnd('other-session').status).toBe(0);
      expect(record(f)).toMatchObject({ run: 's1', state: 'open' });
      expect(skillEnd('s1').status).toBe(0);
      expect(record(f)).toMatchObject({ run: 's1', state: 'finished', ended_by: 'skill-end' });
      f.advanceBase({ 'docs/new.md': '# new\n' });
      const reused = preflight(f, 's1');
      expect(reused.status).toBe(3);
      expect(reused.stdout).toContain('STOP: /ship run s1 already ended on this checkout (state finished, ended_by skill-end)');
      const next = preflight(f, 's2');
      expect(next.status, next.stdout).toBe(0);
      expect(record(f)).toMatchObject({ run: 's2', state: 'open' });
    });
  }

  // Value: protects=two preflights racing to open a run: the compare-and-swap under the gate lock lets exactly one write;
  //   fails_when=both record (the second overwrites the first); seam=lib/ship-run-record.ts changeRunRecord under withGateLock
  test('two racing preflights: exactly one opens the run', async () => {
    const f = fx();
    const lib = path.resolve(import.meta.dir, '..', 'lib', 'ship-run-record.ts');
    const open = (id: string) => new Promise<string>(resolve => {
      const child = spawn(process.execPath, ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', '-e', `const { changeRunRecord } = await import(${JSON.stringify(lib)}); process.stdout.write(JSON.stringify(changeRunRecord(process.cwd(), 'preflight', ${JSON.stringify(id)})));`], { cwd: f.work, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', d => { out += d; });
      child.on('close', () => resolve(out));
    });
    const results = (await Promise.all(Array.from({ length: 6 }, (_, i) => open(`race-${i}`)))).map(o => JSON.parse(o || '{"ok":false,"why":"no output"}'));
    expect(results.filter(r => r.ok)).toHaveLength(1);
    const winner = results.find(r => r.ok).record.run;
    expect(record(f)).toMatchObject({ run: winner, state: 'open' });
    for (const r of results.filter(x => !x.ok)) expect(r.why).toContain(`of run ${winner}`);
  });
});

describe('finish removes this worktree\'s run record', () => {
  test('an open record is removed', async () => {
    const { finishRun } = await import('../lib/ship-run-record');
    const f = fx();
    expect(preflight(f, 'run-b').status).toBe(0);
    expect(finishRun(f.work)).toMatchObject({ removed: true });
    expect(fs.existsSync(recordFile(f))).toBe(false);
  });

  // Value: protects=two untested transitions: finish keeps an unreadable record, and abandon ends a stopped run past 60 minutes;
  //   fails_when=finish deletes a record it cannot read, or a stopped run can never be abandoned; seam=finishRun, gstack-ship-run abandon
  test('finish keeps an unreadable record; abandon ends a stopped run past 60 minutes', async () => {
    const { finishRun } = await import('../lib/ship-run-record');
    const f = fx();
    fs.writeFileSync(recordFile(f), '{"v":1,"run":\n');
    expect(finishRun(f.work)).toMatchObject({ removed: false, line: expect.stringContaining('RUN_RECORD: kept (') });
    expect(fs.readFileSync(recordFile(f), 'utf8')).toBe('{"v":1,"run":\n');
    fs.rmSync(recordFile(f));
    expect(preflight(f, 'ro').status).toBe(0);
    fs.writeFileSync(recordFile(f), JSON.stringify({ ...record(f), state: 'stopped' }) + '\n');
    age(f, 61);
    const body = path.join(f.root, 'body.md');
    fs.writeFileSync(body, 'Fixes a thing.\n');
    const end = run(f, 'gstack-ship-run', ['abandon', '--run', 'ro', '--by', CAPTAIN, '--reason', 'stopped and never resumed', '--body', body]);
    expect(end.status, end.stderr).toBe(0);
    expect(record(f)).toMatchObject({ run: 'ro', state: 'abandoned', ended_by: CAPTAIN });
  });
});

describe('a finished run no longer blocks the next /ship, and abandon never hints a mark that refuses (GST-4109)', () => {
  const BUDGET = (f: ShipFx, args: string[]) => run(f, 'gstack-ship-budget', args);
  const startBudget = (f: ShipFx, name: string) => {
    const rec = path.join(f.root, `${name}.md`);
    fs.writeFileSync(rec, '# /ship record\n\n## Next steps\n- Step 1\n');
    const s = BUDGET(f, ['start', '--record', rec, '--mode', 'observe', '--reading', '1000', '--credits', '1']);
    expect(s.status, s.stdout + s.stderr).toBe(0);
    return rec;
  };

  // Value: protects=a /ship that finished (its ledger closed at Step 22) ends its own open run record, and a record an older gstack left open
  //   behind a closed ledger is ended by the next preflight, while a run whose ledger is still open keeps blocking; fails_when=a finished
  //   run blocks the next /ship until someone abandons it by hand (GSKI-1 #7), or a live run's record is ended;
  //   why_new=no test ran the budget close against the run record; seam=gstack-ship-budget close, lib/ship-preflight.ts shipRunClear;
  //   no_claim=a run that never reaches close, which stop, skill-end or abandon end as before
  test('close ends its own open record; preflight ends one an older close left; an unclosed run still blocks', () => {
    const f = fx();
    const rec = startBudget(f, 'r1');
    expect(preflight(f, 'r1').status).toBe(0);
    expect(BUDGET(f, ['note', '--record', rec, '--step', '9', '--reading', '1500', '--credits', '1']).status).toBe(0);
    const closed = BUDGET(f, ['close', '--record', rec, '--reading', '2000', '--credits', '2']);
    expect(closed.status, closed.stdout + closed.stderr).toBe(0);
    expect(closed.stdout).toMatch(/^RUN_ENDED: run=r1 state=finished ended_by=gstack-ship-budget close \(its budget ledger ship-\S+ closed at /m);
    expect(record(f)).toMatchObject({ run: 'r1', state: 'finished', ended_by: 'gstack-ship-budget close' });
    fs.writeFileSync(recordFile(f), JSON.stringify({ ...record(f), state: 'open', ended_by: undefined }) + '\n');
    f.advanceBase({ 'docs/new.md': '# new\n' });
    startBudget(f, 'r2');
    const next = preflight(f, 'r2');
    expect(next.status, next.stdout).toBe(0);
    expect(next.stdout).toMatch(/^RUN_ENDED: run=r1 state=finished /m);
    expect(record(f)).toMatchObject({ run: 'r2', state: 'open' });
    f.advanceBase({ 'docs/other.md': '# other\n' });
    startBudget(f, 'r3');
    const live = preflight(f, 'r3');
    expect(live.status).toBe(3);
    expect(live.stdout).toContain('STOP: /ship run r2 is open on this checkout and past its preflight (');
    expect(record(f)).toMatchObject({ run: 'r2', state: 'open' });
  });

  // Value: protects=preflight never ends a live run that wrote no ledger of its own after an earlier run's ledger closed; fails_when=endClosedRun takes the earlier closed ledger as the later record's owner and marks a live run finished (state-machines, ship-1-p1);
  //   why_new=the case above always started a ledger per run; seam=an unmetered start; no_claim=two ledgers created in the same millisecond
  test('a later run with no ledger is never ended by an earlier closed ledger', () => {
    const f = fx();
    const rec = startBudget(f, 'r1');
    expect(preflight(f, 'r1').status).toBe(0);
    expect(BUDGET(f, ['close', '--record', rec, '--reading', '2000', '--credits', '2']).status).toBe(0);
    f.advanceBase({ 'docs/a.md': 'a\n' });
    const bare = path.join(f.root, 'r2.md');
    fs.writeFileSync(bare, '# /ship record\n');
    expect(BUDGET(f, ['start', '--record', bare]).stdout).toContain('BUDGET: unmetered');
    expect(preflight(f, 'r2').status).toBe(0);
    f.advanceBase({ 'docs/b.md': 'b\n' });
    const r3 = preflight(f, 'r3');
    expect(r3.status).toBe(3);
    expect(r3.stdout).not.toContain('RUN_ENDED:');
    expect(record(f)).toMatchObject({ run: 'r2', state: 'open' });
  });

  // Value: protects=a late close of an earlier run's ledger never ends a later run that opened its record without a ledger; fails_when=endClosedRun takes the earlier ledger, which closed after the later record opened, as that record's owner and marks the live run finished (outside-voice, ship-1-p2);
  //   why_new=the case above closed before the later run opened; seam=an unmetered start; no_claim=a ledger that keeps noting for another run
  test("an earlier run's late close never ends a later unmetered run", () => {
    const f = fx();
    const rec = startBudget(f, 'r1');
    expect(preflight(f, 'r1').status).toBe(0);
    const ledger = /ledger=(\S+)/.exec(fs.readFileSync(rec, 'utf8'))![1]!;
    const l = JSON.parse(fs.readFileSync(ledger, 'utf8'));
    const back = (iso: string) => new Date(Date.parse(iso) - 30 * 60_000).toISOString();
    fs.writeFileSync(ledger, JSON.stringify({ ...l, created_at: back(l.created_at), reservations: l.reservations.map((x: { at: string }) => ({ ...x, at: back(x.at) })) }, null, 2));
    fs.writeFileSync(recordFile(f), JSON.stringify({ ...record(f), state: 'abandoned' }) + '\n');
    f.advanceBase({ 'docs/a.md': 'a\n' });
    expect(preflight(f, 'r2').status).toBe(0);
    const late = BUDGET(f, ['close', '--record', rec, '--reading', '2000', '--credits', '2']);
    expect(late.status, late.stdout + late.stderr).toBe(0);
    expect(late.stdout).not.toContain('RUN_ENDED:');
    expect(record(f)).toMatchObject({ run: 'r2', state: 'open' });
  });

  // Value: protects=a start after the record's /ship passed preflight and ended is a new /ship, even within 5 minutes and with no note, while a rerun inside the open run re-attaches; fails_when=a quick second /ship re-attaches the ended run's ledger and its baseline (outside-voice, ship-1-p2), or a rerun of start mid-run splits the run;
  //   why_new=the cases in ship-budget.test.ts never ran a preflight; seam=the run record's state; no_claim=a preflight with no budget start
  test('start re-attaches inside an open run and supersedes once that run ended', () => {
    const f = fx();
    const rec = startBudget(f, 'r1');
    expect(preflight(f, 'r1').status).toBe(0);
    const again = BUDGET(f, ['start', '--record', rec, '--mode', 'observe', '--reading', '1100', '--credits', '1']);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).not.toContain('SUPERSEDED:');
    fs.writeFileSync(recordFile(f), JSON.stringify({ ...record(f), state: 'finished' }) + '\n');
    const next = BUDGET(f, ['start', '--record', rec, '--mode', 'observe', '--reading', '1200', '--credits', '1']);
    expect(next.status, next.stdout + next.stderr).toBe(0);
    expect(next.stdout).toMatch(/^SUPERSEDED: run \S+ on this record belongs to \/ship run r1, which passed preflight and is finished and stays as it was; /m);
  });

  // Value: protects=preflight binds the ledger its /ship started to that run id, and close ends only the record of the run its ledger is bound to,
  //   so an earlier run's late close never ends a later unmetered run, even one that opened within 5 minutes; fails_when=endClosedRun takes the
  //   earlier ledger as the later record's owner by timing (it started within 5 minutes, or noted after the record opened) and marks the live run
  //   finished (GSTA-892 ruled note at lib/ship-run-live.ts:56); why_new=the late-close case above backdated the earlier ledger past the window;
  //   seam=an unmetered start; no_claim=a ledger bound by an older gstack, which never ends a record (skill-end, stop or abandon do)
  test("preflight binds its run's ledger, and an earlier run's late close never ends a later run opened right after it", () => {
    const f = fx();
    const rec = startBudget(f, 'r1');
    expect(preflight(f, 'r1').status).toBe(0);
    const ledger = /ledger=(\S+)/.exec(fs.readFileSync(rec, 'utf8'))![1]!;
    expect(JSON.parse(fs.readFileSync(ledger, 'utf8')).ship_run).toBe('r1');
    fs.writeFileSync(recordFile(f), JSON.stringify({ ...record(f), state: 'abandoned' }) + '\n');
    f.advanceBase({ 'docs/a.md': 'a\n' });
    const bare = path.join(f.root, 'r2.md');
    fs.writeFileSync(bare, '# /ship record\n');
    expect(BUDGET(f, ['start', '--record', bare]).stdout).toContain('BUDGET: unmetered');
    expect(preflight(f, 'r2').status).toBe(0);
    expect(JSON.parse(fs.readFileSync(ledger, 'utf8')).ship_run).toBe('r1');
    expect(BUDGET(f, ['note', '--record', rec, '--step', '9', '--reading', '1500', '--credits', '1']).status).toBe(0);
    const late = BUDGET(f, ['close', '--record', rec, '--reading', '2000', '--credits', '2']);
    expect(late.status, late.stdout + late.stderr).toBe(0);
    expect(late.stdout).not.toContain('RUN_ENDED:');
    expect(record(f)).toMatchObject({ run: 'r2', state: 'open' });
  });
});
