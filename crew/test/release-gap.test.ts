/**
 * release-gap (free): at most one stable release a day, however the cut was started (crew/docs/release-cut.md#the-one-a-day-gap).
 * One timeline per test: a real bare origin, real plans and cuts, gh faked, and a clock that dates the tags and the releases. The race runs the CLI twice at once.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../../lib/bun-isolation';
import { cutRelease, planDaily, planRelease, type Gh, type Git, type PlanResult } from '../scripts/release-cut';
import { ciRest, ciShimCases } from '../../test/helpers/ci-attempts-fixture';

const ROOT = path.resolve(import.meta.dir, '..', '..');
const H = 3_600_000, M = 60_000;
/** The gap for a scheduled run, which waits for the next UTC day too, and for anything started by hand. */
const GAP = 23 * H, HAND = 24 * H;
const GREEN = [{ name: 'free-tests', status: 'completed', conclusion: 'success' }, { name: 'main-backstop', status: 'completed', conclusion: 'success' }];
const TUESDAY = Date.parse('2026-12-15T14:01:00Z');
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

type Run = { daily?: boolean; scheduled?: boolean; ref?: string; security?: string; securityApproval?: string };
const SCHEDULE: Run = { daily: true, scheduled: true };
const DAILY_BY_HAND: Run = { daily: true };

/** main and stable at a released v1.0.0, dated by the clock. */
function world(start = TUESDAY) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-gap-'));
  roots.push(root);
  const origin = path.join(root, 'origin.git'), work = path.join(root, 'work');
  const clock = { now: start };
  const env = () => { const at = Math.floor(clock.now / 1000) + ' +0000'; return { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at }; };
  const git: Git = (args) => { const r = spawnSync('git', args, { cwd: work, encoding: 'utf8', timeout: 30_000, env: env() }); return r.status === 0 ? { ok: true, out: r.stdout.replace(/\n$/, '') } : { ok: false, out: r.stderr.trim() }; };
  const must = (...args: string[]) => { const r = git(args); if (!r.ok) throw new Error('git ' + args.join(' ') + ': ' + r.out); return r.out.trim(); };
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { timeout: 30_000, env: env() });
  fs.mkdirSync(work);
  must('init', '-q', '-b', 'main');
  must('remote', 'add', 'origin', origin);
  let log = '', patch = -1;
  const commit = (message: string, files: Record<string, string | null>) => {
    for (const [file, text] of Object.entries(files)) {
      const at = path.join(work, file);
      if (text === null) fs.rmSync(at); else { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, text); }
    }
    must('add', '-A'); must('commit', '-q', '-m', message); must('push', '-q', 'origin', 'main');
    return must('rev-parse', 'HEAD');
  };
  /** An important change and the release PR that stamps it; returns the stamped commit. */
  const land = (important: string | null = 'regression') => {
    const version = '1.0.' + ++patch;
    log = '## [' + version + '] - 2026-12-15\n\n- **Change ' + version + '.**\n\n' + log;
    commit('fix ' + version + ' (GHSA-2345-cfgh-jmpq)', { 'changelog.d/fix.md': (important ? '---\nimportant: ' + important + '\n---\n' : '') + '- **The important fix works again.**\n' });
    return commit('release ' + version, { VERSION: version + '\n', 'CHANGELOG.md': '# Changelog\n\n' + log, 'changelog.d/fix.md': null });
  };
  const published = new Map<string, number>();
  /** view fails every read of that release; tagRead only the one that asks whether it exists, with a wrong not-found. */
  const broken = { create: false, view: '', tagRead: '' };
  const gh: Gh = (args) => {
    const rest = ciRest(args, { check_runs: GREEN });
    if (rest) return rest;
    if (args[1] === 'view' && args[2] === broken.view) return { status: 1, stdout: '', stderr: 'HTTP 503' };
    if (args[1] === 'view' && args[2] === broken.tagRead && args.includes('tagName')) return { status: 1, stdout: '', stderr: 'release not found (HTTP 404)' };
    const at = published.get(args[2]!);
    if (args[0] === 'release' && args[1] === 'view' && at !== undefined) return { status: 0, stdout: JSON.stringify({ publishedAt: new Date(at).toISOString(), tagName: args[2] }), stderr: '' };
    if (args[0] === 'release' && args[1] === 'list') return { status: 0, stdout: JSON.stringify([...published.keys()].map(tagName => ({ tagName }))), stderr: '' };
    if (args[0] === 'release' && args[1] === 'create' && !broken.create) { published.set(args[2]!, clock.now); return { status: 0, stdout: '', stderr: '' }; }
    return { status: 1, stdout: '', stderr: args[1] === 'create' ? 'HTTP 502' : 'release not found (HTTP 404)' };
  };
  const refresh = () => { must('fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*'); must('fetch', '-q', '--tags', 'origin'); };
  /** What the workflow does for one run at the clock's time: plan, and cut when the plan says so. */
  const run = (o: Run, tools: { git?: Git } = {}): { cut: string | null; why: string; planned: PlanResult } => {
    refresh();
    const { daily, ...rest } = o;
    const options = { repo: 'o/r', git, gh, now: () => clock.now, ...rest };
    const day = daily ? planDaily(options) : null;
    const planned = day ? day.planned : planRelease(options);
    if (day?.decision && day.decision.action !== 'cut') return { cut: null, why: day.decision.lines.join('\n'), planned };
    if (!planned.ok) return { cut: null, why: planned.code + ': ' + planned.message + '\n' + planned.next, planned };
    const done = cutRelease(planned.plan, { repo: 'o/r', git: tools.git ?? git, gh, notesDir: root });
    refresh();
    return { cut: done.ok ? planned.plan.tag : null, why: done.lines.join('\n'), planned };
  };
  const stable = () => must('ls-remote', origin, 'refs/heads/stable').split('\t')[0]!;
  /** git as it is when the push that moves stable fails. */
  const noStable: Git = (args) => (args[0] === 'push' && args.at(-1)!.endsWith(':refs/heads/stable') ? { ok: false, out: 'connection reset' } : git(args));
  /** The rollback runbook's bash block holding the marker, run as written with its versions filled in. */
  const runbook = (marker: string, shim?: string) => {
    const doc = fs.readFileSync(path.join(ROOT, 'crew/docs/release-cut.md'), 'utf8');
    const block = [...doc.matchAll(/^ *```bash\n([\s\S]*?)^ *```$/gm)].map(m => m[1]!).find(b => b.includes(marker))!;
    const r = spawnSync('bash', ['-euo', 'pipefail', '-c', block.replaceAll('v<good version>', 'v1.0.0').replaceAll('v<bad version>', 'v1.0.1')], { cwd: work, encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...(shim ? { PATH: shim + path.delimiter + process.env.PATH } : {}) } });
    if (r.status !== 0) throw new Error(r.stdout + r.stderr);
    return r.stdout;
  };
  const base = land();
  run({});
  if (stable() !== base) throw new Error('v1.0.0 was not released');
  return { root, origin, work, clock, land, run, stable, published, broken, must, commit, base, git, gh, noStable, runbook };
}

/** gh that has never heard of a release when wrong() says so, in the lookup and in the list it is checked against. */
const forgets = (gh: Gh, tag: string, wrong: () => boolean): Gh => {
  let lie = false;
  return (args) => {
    if (args[1] === 'view' && args[2] === tag) lie = wrong();
    if (lie && args[1] === 'view' && args[2] === tag) return { status: 1, stdout: '', stderr: 'release not found' };
    const r = gh(args);
    return lie && args[1] === 'list' ? { ...r, stdout: JSON.stringify((JSON.parse(r.stdout) as Array<{ tagName: string }>).filter(x => x.tagName !== tag)) } : r;
  };
};
/** git that fails the read or fetch naming ref once a cut has fetched origin again, after letting `first` of them through. */
const failsLate = (git: Git, ref: string, first = 0): Git => {
  let late = false, seen = 0;
  return (args) => {
    late ||= args[0] === 'fetch' && args.includes('+refs/heads/*:refs/remotes/origin/*');
    return late && args.includes(ref) && seen++ >= first ? { ok: false, out: '' } : git(args);
  };
};
const gaps = (published: Map<string, number>) => { const at = [...published.values()].sort((a, b) => a - b); return at.slice(1).map((t, i) => t - at[i]!); };

describe.skipIf(process.platform === 'win32')('at most one stable release a day', () => {
  // Value: protects=the one-a-day limit on the shortest path there is, an important change; fails_when=a scheduled run cuts at 22:59 or on the release's own UTC day, a hand-run one before
  // 24:00, either waits past its limit, or an ordinary hand cut stops waiting 72 h; why_new=the schedule cut at 21 h, and a plain 23 h let 00:10 and 23:10 share a day; seam=gh and the clock;
  // no_claim=GitHub's cron timing
  test('a scheduled run waits 23 h and for the next UTC day, a hand-run one 24 h; a plain hand cut still waits 72 h', () => {
    const at = (time: string) => Date.parse('2026-12-' + time + ':00Z');
    for (const [kind, released, refused, allowed] of [
      [SCHEDULE, TUESDAY, [TUESDAY + GAP - M], TUESDAY + GAP],
      [SCHEDULE, at('15T00:10'), [at('15T23:10'), at('15T23:59')], at('16T00:00')],
      [SCHEDULE, at('15T15:30'), [at('16T00:00'), at('16T14:00')], at('16T14:30')],
      [DAILY_BY_HAND, TUESDAY, [TUESDAY + GAP, TUESDAY + 23.5 * H, TUESDAY + HAND - M], TUESDAY + HAND],
      [DAILY_BY_HAND, at('15T00:10'), [at('16T00:00')], at('16T00:10')],
    ] as const) {
      const w = world(released);
      const next = w.land();
      for (const time of refused) {
        w.clock.now = time;
        const early = w.run(kind);
        expect(early.cut, early.why).toBeNull();
        expect(early.why).toContain('NEXT_ALLOWED: ' + new Date(allowed).toISOString().replace('.000', ''));
        expect(w.stable()).toBe(w.base);
      }
      w.clock.now = allowed;
      expect(w.run({ ref: next }).why).toContain(' h ago; a hand-run cut needs 72 h;');
      expect(w.run(kind).cut).toBe('v1.0.1');
      expect(w.stable()).toBe(next);
    }
    const w = world();
    const next = w.land();
    for (const [at, cut] of [[72 * H - M, null], [72 * H, 'v1.0.1']] as const) { w.clock.now = TUESDAY + at; expect(w.run({ ref: next }).cut).toBe(cut); }
  }, 60_000);

  // Value: protects=repeated runs of every kind with something important always waiting: no two releases land inside 23 h or on one UTC day, and one still lands about once a day; fails_when=
  // any mix of schedule, hand-run daily, plain and --ref runs, or a retry right after a release, moves stable twice inside the gap; why_new=each path was tested alone; seam=gh and the clock;
  // no_claim=GitHub's own scheduling
  test('five days of overlapping runs with an important change always waiting: every gap is at least 23 h, one release a day', () => {
    const w = world();
    for (let day = 1; day <= 5; day++) {
      const next = w.land();
      const base = TUESDAY + day * 24 * H;
      // An early hand-run check, the 14:00 run started at an uneven delay, and three more runs straight after it.
      for (const [offset, kind] of [[-5 * H, DAILY_BY_HAND], [[90, 0, 150, 5, 0][day - 1]! * M - 30 * M, SCHEDULE], [3 * H, SCHEDULE], [3 * H + M, DAILY_BY_HAND], [3 * H + 2 * M, { ref: next }], [3 * H + 3 * M, {}]] as const) {
        w.clock.now = base + offset;
        w.run(kind);
      }
    }
    const between = gaps(w.published);
    expect(between.length).toBeGreaterThanOrEqual(4);
    expect(Math.min(...between), between.map(g => (g / H).toFixed(2)).join(' ')).toBeGreaterThanOrEqual(GAP);
    const days = [...w.published.values()].map(at => new Date(at).toISOString().slice(0, 10));
    expect(new Set(days).size, days.join(' ')).toBe(days.length);
  }, 120_000);

  // Value: protects=a cut that stopped half-way, at each place it can stop, never turning into two releases in a day; fails_when=the retry does not finish the commit it started, or a commit
  // that landed since goes out inside 23 h of the started one; why_new=a cut stopped before stable moved was only retried days later; seam=a refused push and a failed gh release create
  test('a cut that stopped after its tag, or after stable moved, is finished by the retry; a newer commit waits out the gap', () => {
    for (const [stop, lands] of [['tag', false], ['tag', true], ['stable', true]] as const) {
      const w = world();
      const first = w.land();
      w.clock.now = TUESDAY + 24 * H;
      w.broken.create = stop === 'stable';
      const half = w.run(SCHEDULE, stop === 'tag' ? { git: w.noStable } : {});
      expect(half.cut, half.why).toBeNull();
      expect(w.stable()).toBe(stop === 'tag' ? w.base : first);
      expect([...w.published.keys()]).toEqual(['v1.0.0']);
      w.broken.create = false;

      const started = w.clock.now;
      if (lands) expect(w.run({ ref: w.land() }).why).toMatch(/^(REFUSED_FLOOR|FLOOR_UNKNOWN): /);
      w.clock.now += 10 * M;
      const retry = w.run(DAILY_BY_HAND);
      if (stop === 'tag' && lands) {
        expect(retry.why).toContain('an unfinished cut tagged v1.0.1');
        expect(w.stable()).toBe(w.base);
      } else {
        expect(retry.cut, retry.why).toBe('v1.0.1');
        expect(w.stable()).toBe(first);
      }
      if (!lands) continue;
      const from = stop === 'tag' ? started : w.clock.now;
      w.clock.now = from + GAP - M;
      expect(w.run(SCHEDULE).cut).toBeNull();
      w.clock.now = from + GAP;
      expect(w.run(SCHEDULE).cut).toBe('v1.0.2');
    }
  }, 60_000);

  // Value: protects=the rollback runbook working minutes after a release, exactly as written, and not opening a way to release twice; fails_when=the documented commands stop moving
  // stable back, the withdrawn commit or its fix is cut inside 23 h of it, or the fix is held past that; why_new=the gap was counted from the release rolled back to; seam=gh and the clock
  test('the documented rollback works right after a release; the fix-forward still waits 23 h from the withdrawn release', () => {
    const w = world();
    const bad = w.land();
    w.clock.now = TUESDAY + 24 * H;
    expect(w.run(SCHEDULE).cut).toBe('v1.0.1');
    const released = w.clock.now;

    w.clock.now = released + 5 * M;
    w.runbook('GOOD=$(git rev-parse');
    expect(w.stable()).toBe(w.base);

    for (const kind of [SCHEDULE, {}, { ref: bad }]) { const again = w.run(kind); expect(again.cut, again.why).toBeNull(); }
    // One of the daily check's three reads says the bad version was released; the others wrongly say it was not.
    for (const honest of [0, 1, 2]) {
      let reads = 0;
      const gh = forgets(w.gh, 'v1.0.1', () => reads++ !== honest);
      const day = planDaily({ repo: 'o/r', git: w.git, gh, now: () => released + 24 * H, scheduled: true });
      expect(day.planned.ok, 'read ' + honest).toBe(false);
      expect(reads).toBeGreaterThan(honest);
    }
    const fix = w.land();
    for (const at of [H, GAP - M]) {
      w.clock.now = released + at;
      for (const kind of [SCHEDULE, DAILY_BY_HAND, {}, { ref: fix }]) { const early = w.run(kind); expect(early.cut, early.why).toBeNull(); expect(early.why).toContain('stable was rolled back from v1.0.1, released'); }
    }
    expect(w.stable()).toBe(w.base);
    w.clock.now = released + GAP;
    expect(w.run({ ref: bad }).why).toStartWith('REFUSED: v1.0.1 was already released and stable was rolled back from it');
    w.broken.view = 'v1.0.1';
    for (const kind of [SCHEDULE, { ref: fix }]) expect(w.run(kind).why).toStartWith('FLOOR_UNKNOWN: cannot read the release for v1.0.1');
    w.broken.view = '';
    // A failed lookup never proves there is no release, whatever it says: the list of releases still has it.
    let stderr = '';
    const proxy: Gh = (args) => (args[1] === 'view' && args[2] === 'v1.0.1' && args.includes('publishedAt') ? { status: 1, stdout: '', stderr } : w.gh(args));
    for (stderr of ['release not found', 'HTTP 503: release not found', 'HTTP/2 503: release not found']) expect(planRelease({ repo: 'o/r', git: w.git, gh: proxy, now: () => w.clock.now, ref: bad })).toMatchObject({ ok: false, code: 'FLOOR_UNKNOWN' });
    w.broken.tagRead = 'v1.0.1';
    expect(w.run({ ref: bad }).why).toStartWith('REFUSED: v1.0.1 was already released and stable was rolled back from it');
    w.broken.tagRead = '';
    for (const read of ['--points-at=' + bad, bad + ':VERSION']) {
      const git: Git = (args) => (args.includes(read) ? { ok: false, out: '' } : w.git(args));
      expect(planRelease({ repo: 'o/r', git, gh: w.gh, now: () => released + H, ref: fix })).toMatchObject({ ok: false, code: 'FLOOR_UNKNOWN' });
    }
    for (let n = 0; n < 25; n++) w.must('tag', 'v9.9.' + n, fix);
    w.clock.now = released + GAP - M;
    expect(w.run(SCHEDULE).why).toContain('stable was rolled back from v1.0.1, released');
    w.clock.now = released + GAP;
    expect(w.run(SCHEDULE).cut).toBe('v1.0.2');
    expect(w.stable()).toBe(fix);

    // On Friday nothing important waits, so the daily check cuts nothing. If its second read of stable fails, the released fix must not count as new again.
    w.land(null);
    let stableReads = 0;
    const git: Git = (args) => (args.includes('refs/remotes/origin/stable^{commit}') && stableReads++ > 0 ? { ok: false, out: '' } : w.git(args));
    const friday = { repo: 'o/r', gh: w.gh, now: () => released + GAP + 24 * H, scheduled: true };
    w.must('fetch', '-q', 'origin');
    expect(planDaily({ ...friday, git: w.git }).decision?.action).toBe('noop');
    expect(planDaily({ ...friday, git })).toMatchObject({ decision: null, planned: { ok: false, code: 'FLOOR_UNKNOWN' } });
    expect(stableReads).toBeGreaterThan(1);
  }, 60_000);

  // Value: protects=an ordinary change waiting its 72 hours when one read about the last release is wrong; fails_when=a tag from eight days ago whose release came out yesterday counts as
  // eight days old, or the check before the push does not decide the day again; why_new=the repeated check compared the gap and the tags, not the reason the daily run was due;
  // seam=gh, wrong once at each read in turn; no_claim=GitHub answering wrongly every time
  test('one wrong "no such release" answer, at any point of a daily run, never makes an ordinary release early', () => {
    const w = world();
    const first = w.land();
    w.clock.now = TUESDAY + 72 * H;
    w.broken.create = true;
    expect(w.run({ ref: first }).why).toContain('RELEASE: create failed');
    w.broken.create = false;
    w.clock.now += 7 * 24 * H;
    expect(w.run({}).cut).toBe('v1.0.1');
    w.clock.now += 25 * H;
    w.land(null);
    w.must('fetch', '-q', 'origin');
    let cuts = 0, reads = 1;
    for (let wrong = 0; wrong < reads; wrong++) {
      let n = 0;
      const gh = forgets(w.gh, 'v1.0.1', () => n++ === wrong);
      const day = planDaily({ repo: 'o/r', git: w.git, gh, now: () => w.clock.now, scheduled: true });
      if (day.planned.ok && day.decision?.action === 'cut') {
        cuts++;
        expect(cutRelease(day.planned.plan, { repo: 'o/r', git: w.git, gh, notesDir: w.root }).lines.at(-1)).toContain('STABLE: refused: this changed after the run planned it: FLOOR_UNKNOWN: the daily check answered differently the second time');
        w.must('push', '-q', 'origin', '--delete', 'v1.0.2');
        w.must('tag', '-d', 'v1.0.2');
      }
      expect(w.stable(), 'read ' + wrong).toBe(first);
      reads = Math.max(reads, n);
    }
    expect(cuts, reads + ' reads').toBeGreaterThan(0);
  }, 60_000);

  // Value: protects=a bad commit that stable was rolled back from although its release was never created; fails_when=following the runbook leaves its tag looking like an unfinished cut,
  // so the next run moves stable back to it ahead of the fix; why_new=only a published release was rolled back; seam=a failed gh release create and a gh shim for the runbook's commands
  test('a rolled-back release that was never published is not released again ahead of its fix', () => {
    const w = world();
    const bad = w.land();
    w.clock.now = TUESDAY + 24 * H;
    const overlapping = planDaily({ repo: 'o/r', git: w.git, gh: w.gh, now: () => w.clock.now, scheduled: true }).planned;
    w.broken.create = true;
    expect(w.run(SCHEDULE).cut).toBeNull();
    expect(w.stable()).toBe(bad);
    // A second run that planned the same cut finds stable already moved and must not push it again: a rollback just before that push would be undone.
    const pushes: string[] = [];
    const finish = () => { if (!overlapping.ok) throw new Error(overlapping.message); return cutRelease(overlapping.plan, { repo: 'o/r', git: (args) => { if (args[0] === 'push') pushes.push(args.at(-1)!); return w.git(args); }, gh: w.gh, notesDir: w.root }).lines; };
    expect(finish().at(-1)).toStartWith('RELEASE: create failed');
    expect(pushes).toEqual(['refs/tags/v1.0.1']);
    w.broken.create = false;
    w.clock.now += H;
    const shim = path.join(w.root, 'shim'), calls = path.join(w.root, 'calls');
    fs.mkdirSync(shim);
    fs.writeFileSync(path.join(shim, 'gh'), '#!/usr/bin/env bash\necho "$*" >> ' + calls + '\n[ "$2" != view ] || exit 1\ncase "$*" in\n  *"--status $(cat ' + calls + '.run)"*) echo "7 stalled" ;;\n  "run list"*--status*) echo in_progress > ' + calls + '.run ;;\n  "run list"*) echo "9 completed" ;;\nesac\n', { mode: 0o755 });
    // A stalled run is on step 1's list however many newer runs have finished, and so is one that starts while the list is being read.
    for (const status of ['in_progress', 'queued']) { fs.writeFileSync(calls + '.run', status); expect(w.runbook('gh run list', shim)).toBe('7 stalled\n'); }
    w.runbook('gh release create', shim);
    expect(fs.readFileSync(calls, 'utf8')).toContain('release create v1.0.1 --verify-tag --prerelease');
    w.published.set('v1.0.1', w.clock.now);
    const withdrawn = w.clock.now;
    w.runbook('GOOD=$(git rev-parse');
    expect(finish().at(-1)).toStartWith('STABLE: refused: this changed after the run planned it: REFUSED: v1.0.1 was already released and stable was rolled back from it');
    // The last check fails to read stable, a day later: that must not pass for "no stable yet", which would release the withdrawn version again.
    const git = failsLate(w.git, 'refs/remotes/origin/stable^{commit}', 1);
    const again = () => planRelease({ repo: 'o/r', git, gh: w.gh, now: () => withdrawn + 25 * H, ref: bad, pushing: true });
    if (overlapping.ok) expect(cutRelease({ ...overlapping.plan, recheck: again }, { repo: 'o/r', git, gh: w.gh, notesDir: w.root }).lines.at(-1)).toContain('STABLE: refused: stable or v1.0.1 read differently in the last check');
    expect(w.stable()).toBe(w.base);

    const fix = w.land();
    for (const kind of [SCHEDULE, DAILY_BY_HAND, {}, { ref: bad }, { ref: fix }]) { const early = w.run(kind); expect(early.cut, early.why).toBeNull(); }
    expect(w.stable()).toBe(w.base);
    w.clock.now = withdrawn + GAP;
    expect(w.run(SCHEDULE).cut).toBe('v1.0.2');
  }, 60_000);

  // Value: protects=tags on main steering what is released: the fix for a withdrawn release goes out ahead of an older unfinished tag, and a hand-made tag never dates or starts a release;
  // fails_when=an unfinished or side-branch tag is picked over the newest gated commit, or a cut reuses a lightweight tag that leaves stable undatable; why_new=an unfinished tag used to be
  // picked first for two days, which could put the withdrawn bug back; seam=a refused stable push and the clock
  test('an unfinished, side-branch or lightweight tag is never released ahead of the newest gated commit', () => {
    const w = world();
    const bad = w.land();
    w.clock.now = TUESDAY + 24 * H;
    const plan = planDaily({ repo: 'o/r', git: w.git, gh: w.gh, now: () => w.clock.now, scheduled: true }).planned;
    const alsoBad = w.land();
    expect(w.run(SCHEDULE, { git: w.noStable }).why).toContain('STABLE: push failed');
    if (!plan.ok) throw new Error(plan.message);
    expect(cutRelease(plan.plan, { repo: 'o/r', git: w.git, gh: w.gh, notesDir: w.root }).ok).toBe(true);
    expect(w.stable()).toBe(bad);
    expect(w.must('rev-parse', 'v1.0.2^{commit}')).toBe(alsoBad);
    w.runbook('GOOD=$(git rev-parse');
    const fix = w.land();
    w.clock.now += GAP;
    expect(w.run(SCHEDULE).cut).toBe('v1.0.3');
    expect(w.stable()).toBe(fix);

    // A run that planned while v1.0.4 was unfinished sees it released and rolled back before its own push.
    const plans = [fix, w.land(), w.land()].slice(1).map((ref) => {
      w.clock.now += 25 * H;
      const p = planRelease({ repo: 'o/r', git: w.git, gh: w.gh, now: () => w.clock.now, floorHours: 0, ref });
      if (!p.ok) throw new Error(p.message);
      if (p.plan.tag === 'v1.0.4') cutRelease(p.plan, { repo: 'o/r', git: w.noStable, gh: w.gh, notesDir: w.root });
      return p.plan;
    });
    const cut = (n: number) => cutRelease(plans[n]!, { repo: 'o/r', git: w.git, gh: w.gh, notesDir: w.root });
    // stable moved between the last check and the push: the lease stops it.
    const racing: Git = (args) => { if (args[0] === 'push' && args.at(-1)!.endsWith(':refs/heads/stable')) w.must('push', '-q', '--force', 'origin', w.base + ':refs/heads/stable'); return w.git(args); };
    expect(cutRelease(plans[0]!, { repo: 'o/r', git: racing, gh: w.gh, notesDir: w.root }).lines.at(-1)).toMatch(/^STABLE: push failed .*stale info/s);
    expect(w.stable()).toBe(w.base);
    w.must('push', '-q', '--force', 'origin', fix + ':refs/heads/stable');
    expect(cut(0).ok).toBe(true);
    w.must('push', '-q', '--force', 'origin', fix + ':refs/heads/stable');
    w.clock.now += 6 * M;
    expect(cut(1).lines.at(-1)).toStartWith('STABLE: refused: this changed after the run planned it: REFUSED_FLOOR: stable was rolled back from v1.0.4, released');
    expect(w.stable()).toBe(fix);

    w.must('checkout', '-q', '-b', 'side');
    w.commit('side', { VERSION: '1.0.5.1\n', 'CHANGELOG.md': '## [1.0.5.1] - 2026-12-15\n\n- **Side.**\n' });
    w.must('tag', '-a', 'v1.0.5.1', '-m', 'made by hand');
    w.must('checkout', '-q', 'main');
    w.must('merge', '-q', '--no-ff', '-m', 'merge side', 'side');
    const next = w.land();
    w.must('tag', 'v1.0.6', next);
    w.clock.now += 25 * H;
    expect(w.run(SCHEDULE).why).toStartWith('REFUSED: tag v1.0.6 is not an annotated release tag');
    expect(w.stable()).toBe(fix);
    w.must('tag', '-d', 'v1.0.6');
    expect(w.run(SCHEDULE).cut).toBe('v1.0.6');
    // The first release of all has the same rule.
    const first = w.land();
    w.must('push', '-q', 'origin', ':refs/heads/stable');
    w.must('update-ref', '-d', 'refs/remotes/origin/stable');
    w.must('tag', 'v1.0.7', first);
    expect(planRelease({ repo: 'o/r', git: w.git, gh: w.gh, now: () => w.clock.now, ref: first })).toMatchObject({ ok: false, code: 'REFUSED', message: expect.stringContaining('tag v1.0.7 is not an annotated release tag') });
  }, 60_000);

  // Value: protects=Garry's approval, given for that release, being the only way through the gap; fails_when=a verified security cut passes inside 24 h without one, one approval covers
  // another release, the approval is not in the public tag, it lets an ordinary cut through, or a security cut past 24 h starts needing it; why_new=--security alone passed any gap;
  // seam=gh and the clock; no_claim=who wrote the approval text: the tool records it and cannot check
  test('a security cut inside 24 h needs an approval naming its release; past 24 h it does not', () => {
    const w = world();
    const fix = w.land('security');
    const security = 'GHSA-2345-cfgh-jmpq: tar path traversal';
    w.clock.now = TUESDAY + 23.5 * H;
    const bare = w.run({ ref: fix, security });
    expect(bare.cut, bare.why).toBeNull();
    expect(bare.why).toStartWith('REFUSED_FLOOR: stable moved to v1.0.0 at 2026-12-15T14:01:00Z, 23.5 h ago; a run started by hand waits 24 h after a stable release, and a security cut inside that needs --security-approval');
    expect(bare.why).toContain('2026-12-16T14:01:00Z without that approval');
    for (const other of ['', 'Garry approved this', 'Garry approved v1.0.0', 'Garry approved v1.0.10', 'Garry approved v1.0.1.2', 'Garry approved v11.0.1', 'Garry approved v1.0.1; hold v1.0.2', 'Garry approved v1.0.1..v1.0.2', 'Garry approved v1.0.1, not 1.0.2', 'Garry approved version 1.2; hold v1.0.1', 'Garry approved v1.0.1 (CVSS 9.8)', 'Garry approved v1.0.1-rc.1', 'Garry approved v1.0.1~rc1', 'Garry approved v1.0.1+', 'Garry approved v1.0.1.*', 'Garry approved v1.0.1?', 'Garry approved [v1.0.1]']) {
      const wrong = w.run({ ref: fix, security, securityApproval: other });
      expect(wrong.why).toStartWith('REFUSED_SECURITY: the approval must name v1.0.1, the release it is for, and no other version');
    }
    expect(w.run({ ref: fix, security, securityApproval: 'Garry approved'.padEnd(293) + ' v1.0.10' }).why).toStartWith('REFUSED_SECURITY: the approval is over 300 characters');
    expect(w.run({ ref: fix, securityApproval: 'Garry approved v1.0.1' }).why).toStartWith('REFUSED_SECURITY: --security-approval needs --security');
    expect(w.run({ ref: fix, security: 'urgent', securityApproval: 'Garry approved v1.0.1' }).why).toStartWith('REFUSED_SECURITY: the reason names no');
    expect(w.stable()).toBe(w.base);
    const approved = w.run({ ref: fix, security, securityApproval: 'Garry approved v1.0.1 on 2026-12-16:\n"ship it"' });
    expect(approved.cut, approved.why).toBe('v1.0.1');
    if (approved.planned.ok) expect(approved.planned.plan.floor.line).toStartWith('FLOOR: bypassed by the approved security exception (stable moved to v1.0.0');
    expect(w.must('tag', '-l', '--format=%(contents)', 'v1.0.1')).toEndWith('Approved: Garry approved v1.0.1 on 2026-12-16: "ship it"');

    const next = w.land('security');
    w.clock.now += HAND;
    expect(w.run({ ref: next, security }).cut).toBe('v1.0.2');

    // A stopped approved cut is finished only with the reason and approval its tag records.
    const retried = w.land('security');
    const early = { ref: retried, security, securityApproval: 'Garry approved v1.0.3' };
    expect(w.run(early, { git: w.noStable }).why).toContain('STABLE: push failed');
    expect(w.run({ ...early, securityApproval: 'Garry approved v1.0.3 again' }).why).toContain('records the approval "Garry approved v1.0.3"; run it again with that same approval');
    expect(w.run({ ...early, security: security + ' again' }).why).toStartWith('REFUSED_SECURITY: tag v1.0.3 records the security reason "' + security + '"; run it again with that same reason');
    expect(w.run(early).cut).toBe('v1.0.3');

    // An ordinary cut's tag is already public without an approval, so it cannot go out early on one it does not record.
    const tagged = w.land('security');
    w.must('tag', '-a', 'v1.0.4', '-m', 'gstack v1.0.4', tagged);
    const late = w.run({ ref: tagged, security, securityApproval: 'Garry approved v1.0.4' });
    expect(late.why).toStartWith('REFUSED_SECURITY: tag v1.0.4 is already public and records no approval');

    // The approved tag exists only in this checkout: origin got an ordinary one first.
    const raced = w.land('security');
    w.must('tag', '-a', 'v1.0.5', '-m', 'gstack v1.0.5', raced);
    w.must('push', '-q', 'origin', 'v1.0.5');
    w.must('tag', '-d', 'v1.0.5');
    const lost = () => { const p = planRelease({ repo: 'o/r', git: w.git, gh: w.gh, now: () => w.clock.now, ref: raced, security, securityApproval: 'Garry approved v1.0.5' }); if (!p.ok) throw new Error(p.message); return cutRelease(p.plan, { repo: 'o/r', git: w.git, gh: w.gh, notesDir: w.root }).lines.join('\n'); };
    for (const attempt of [1, 2]) expect(lost(), 'attempt ' + attempt).toContain('TAG: push failed');
    // Or another run in this checkout pushed the ordinary tag after the approved one was planned.
    w.must('push', '-q', 'origin', '--delete', 'v1.0.5');
    w.must('tag', '-d', 'v1.0.5');
    const planned = planRelease({ repo: 'o/r', git: w.git, gh: w.gh, now: () => w.clock.now, ref: raced, security, securityApproval: 'Garry approved v1.0.5' });
    if (!planned.ok) throw new Error(planned.message);
    w.must('tag', '-a', 'v1.0.5', '-m', 'gstack v1.0.5', raced);
    expect(cutRelease(planned.plan, { repo: 'o/r', git: w.git, gh: w.gh, notesDir: w.root }).lines.at(-1)).toContain('REFUSED_SECURITY: tag v1.0.5 is already public and records no approval');
    // Nor when the last check cannot read origin, or that tag: a failed read must not pass for "no tag yet".
    for (const [failing, refusal] of [['+refs/heads/*:refs/remotes/origin/*', 'cannot read origin again'], ['refs/tags/v1.0.5^{commit}', 'stable or v1.0.5 read differently in the last check']] as const) {
      const git = failsLate(w.git, failing);
      const again = () => planRelease({ repo: 'o/r', git, gh: w.gh, now: () => w.clock.now, ref: raced, security, securityApproval: 'Garry approved v1.0.5', pushing: true });
      expect(cutRelease({ ...planned.plan, recheck: again }, { repo: 'o/r', git, gh: w.gh, notesDir: w.root }).lines.at(-1)).toContain('STABLE: refused: ' + refusal);
    }
    expect(w.stable()).toBe(retried);
  }, 60_000);

  // Value: protects=Thursday's regular cut after a Monday one, which finishes minutes after its run started, and the week-old cut, the two reasons the scheduled slack stays on those
  // floors; fails_when=the slack leaves them (Thursday is 71.9 h later and nothing cuts until Monday); why_new=the slack was tested as a number, not for the slot it saves;
  // seam=gh and the clock (observed start times: 14:01 to 14:02, published 4 to 6 minutes later)
  test('a Monday release that finishes at 14:06 does not cost Thursday its cut: 71.9 h passes only with the scheduled slack', () => {
    const monday = Date.parse('2026-12-14T14:06:00Z');
    const w = world(monday);
    const next = w.land();
    w.clock.now = monday + 72 * H - 5 * M;
    expect(new Date(w.clock.now).toISOString()).toBe('2026-12-17T14:01:00.000Z');
    const noSlack = w.run({ ref: next });
    expect(noSlack.why).toStartWith('REFUSED_FLOOR: stable moved to v1.0.0 at 2026-12-14T14:06:00Z, 71.9 h ago; a hand-run cut needs 72 h;');
    expect(w.run({ scheduled: true }).cut).toBe('v1.0.1');
  }, 60_000);

  // Value: protects=a scheduled run someone re-runs by hand counting as started by hand; fails_when=the re-run keeps the 23 h gap or the 3 h slack because its event still says schedule;
  // why_new=only the event name was read; seam=a gh shim and the environment GitHub sets; no_claim=GitHub's own attempt numbers
  test('re-running a scheduled run by hand waits 24 h', () => {
    const w = world(Date.now() - 10 * H);
    w.land();
    fs.writeFileSync(path.join(w.root, 'gh'), '#!/usr/bin/env bash\ncase "$*" in\n' + ciShimCases(GREEN)
      + '  "release view v1.0.0 "*) echo \'{"publishedAt":"' + new Date(w.clock.now).toISOString() + '"}\' ;;\n  *) echo "HTTP 404" >&2; exit 1 ;;\nesac\n', { mode: 0o755 });
    for (const [attempt, rule] of [['1', 'a scheduled run waits 23 h'], ['2', 'a run started by hand waits 24 h']] as const) {
      const env: Record<string, string | undefined> = { ...process.env, PATH: w.root + path.delimiter + process.env.PATH, GITHUB_EVENT_NAME: 'schedule', GITHUB_RUN_ATTEMPT: attempt };
      for (const k of ['GITHUB_ACTIONS', 'GITHUB_STEP_SUMMARY']) delete env[k];
      const r = spawnSync(process.execPath, [...bunIsolationArgs(), 'run', path.join(ROOT, 'crew/scripts/release-cut.ts'), '--repo', 'o/r', '--daily'], { cwd: w.work, encoding: 'utf8', timeout: 60_000, env });
      expect(r.stdout, r.stderr).toContain(rule);
    }
  }, 60_000);

  // Value: protects=two runs that both planned before either released, the case the workflow's one-at-a-time rule normally prevents, including one started by an event this workflow does
  // not have yet; fails_when=both publish a release, or a later run releases again; why_new=only a stable moved by hand between plan and push was tested; seam=a gh shim that holds each
  // run between its plan and its cut until both have planned; no_claim=GitHub's concurrency groups
  test('two runs racing from the same plan make one release, whatever started them, and the next run makes none', async () => {
    for (const [hours, pair] of [
      [25, [{ event: 'schedule', args: ['--daily'] }, { event: 'workflow_run', args: ['--daily'] }]],
      [73, [{ event: 'workflow_dispatch', args: ['--ref', 0] }, { event: 'workflow_dispatch', args: ['--ref', 1] }]],
    ] as const) {
      const w = world(Date.now() - hours * H - M);
      const refs = [w.land(), w.land()];
      const state = path.join(w.root, 'state'), shim = path.join(w.root, 'shim');
      fs.mkdirSync(state); fs.mkdirSync(shim);
      fs.writeFileSync(path.join(state, 'v1.0.0'), JSON.stringify({ publishedAt: new Date(w.clock.now).toISOString() }));
      fs.writeFileSync(path.join(shim, 'gh'), '#!/usr/bin/env bash\nS=' + state + '\ncase "$*" in\n' + ciShimCases(GREEN)
        + '  "release list --repo o/r "*) (cd "$S" && ls | sed -n \'s/^v.*/{"tagName":"&"}/p\' | paste -sd, | sed "s/.*/[&]/") ;;\n'
        + '  "release list "*) touch "$S/planned.$$"; for _ in $(seq 1 300); do [ "$(ls "$S" | grep -c planned)" -ge 2 ] && break; sleep 0.1; done; echo "[]" ;;\n'
        + '  "release view "*) cat "$S/$3" 2>/dev/null || { echo "release not found" >&2; exit 1; } ;;\n'
        + '  "release create "*) set -C; { echo "{\\"publishedAt\\":\\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\\"}" > "$S/$3"; } 2>/dev/null || { echo "already exists" >&2; exit 1; } ;;\n  *) echo "HTTP 404" >&2; exit 1 ;;\nesac\n', { mode: 0o755 });
      const cli = (n: number, event: string, args: readonly (string | number)[]) => new Promise<{ status: number | null; out: string }>((resolve) => {
        const cwd = path.join(w.root, 'clone' + n);
        execFileSync('git', ['clone', '-q', w.origin, cwd], { timeout: 30_000 });
        for (const [k, v] of [['user.name', 'run' + n], ['user.email', 'r@x']]) execFileSync('git', ['config', k!, v!], { cwd, timeout: 30_000 });
        const env: Record<string, string | undefined> = { ...process.env, PATH: shim + path.delimiter + process.env.PATH, GITHUB_EVENT_NAME: event };
        for (const k of ['GITHUB_ACTIONS', 'GITHUB_RUN_ATTEMPT', 'GITHUB_STEP_SUMMARY']) delete env[k];
        const child = spawn(process.execPath, [...bunIsolationArgs(), 'run', path.join(ROOT, 'crew/scripts/release-cut.ts'), '--repo', 'o/r', ...args.map(a => (typeof a === 'number' ? refs[a]! : a))], { cwd, env, timeout: 60_000 });
        let out = '';
        for (const s of [child.stdout, child.stderr]) s.on('data', d => { out += d; });
        child.on('close', status => resolve({ status, out }));
      });
      const raced = await Promise.all(pair.map((p, n) => cli(n, p.event, p.args)));
      const log = raced.map(r => r.status + '\n' + r.out).join('\n----\n');
      expect(fs.readdirSync(state).filter(f => f.startsWith('planned')).length, log).toBe(2);
      const released = () => fs.readdirSync(state).filter(f => f.startsWith('v')).sort();
      expect(released(), log).toHaveLength(2);
      expect(raced.filter(r => r.status === 0).length, log).toBeGreaterThanOrEqual(1);
      const at = w.stable();
      expect(refs).toContain(at);
      expect(released()).toContain('v' + w.must('show', at + ':VERSION'));

      for (const [n, event, ...args] of [[2, 'schedule', '--daily'], [3, 'workflow_run', '--daily'], [4, 'workflow_dispatch', '--ref', 1]] as const) {
        const later = await cli(n, event, args);
        expect(released(), later.out).toHaveLength(2);
        expect(w.stable()).toBe(at);
      }
    }
  }, 180_000);
});
