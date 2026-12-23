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

type Run = { daily?: boolean; scheduled?: boolean; ref?: string; security?: string; securityApproval?: string; regression?: string };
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
  const broken = { create: false };
  const gh: Gh = (args) => {
    const rest = ciRest(args, { check_runs: GREEN });
    if (rest) return rest;
    const at = published.get(args[2]!);
    if (args[0] === 'release' && args[1] === 'view' && at !== undefined) return { status: 0, stdout: JSON.stringify({ publishedAt: new Date(at).toISOString(), tagName: args[2] }), stderr: '' };
    if (args[0] === 'release' && args[1] === 'list') return { status: 0, stdout: JSON.stringify([...published.keys()].map(tagName => ({ tagName }))), stderr: '' };
    if (args[0] === 'release' && args[1] === 'create' && !broken.create && at === undefined) { published.set(args[2]!, clock.now); return { status: 0, stdout: '', stderr: '' }; }
    return { status: 1, stdout: '', stderr: args[1] === 'create' ? (broken.create ? 'HTTP 502' : 'a release with the same tag name already exists') : 'release not found (HTTP 404)' };
  };
  const refresh = () => { must('fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*'); must('fetch', '-q', '--tags', 'origin'); };
  /** What the workflow does for one run at the clock's time: plan, and cut when the plan says so. */
  const run = (o: Run, tools: { git?: Git; gh?: Gh } = {}): { cut: string | null; why: string; planned: PlanResult } => {
    refresh();
    const { daily, ...rest } = o;
    const ask = tools.gh ?? gh;
    const options = { repo: 'o/r', git, gh: ask, now: () => clock.now, ...rest };
    const day = daily ? planDaily(options) : null;
    const planned = day ? day.planned : planRelease(options);
    if (day?.decision && day.decision.action !== 'cut') return { cut: null, why: day.decision.lines.join('\n'), planned };
    if (!planned.ok) return { cut: null, why: planned.code + ': ' + planned.message + '\n' + planned.next, planned };
    const done = cutRelease(planned.plan, { repo: 'o/r', git: tools.git ?? git, gh: ask, notesDir: root });
    refresh();
    return { cut: done.ok ? planned.plan.tag : null, why: done.lines.join('\n'), planned };
  };
  const tags = () => must('ls-remote', '--tags', origin).split('\n').map(l => l.split('refs/tags/')[1]!).filter(t => !t.endsWith('^{}'));
  const stable = () => must('ls-remote', origin, 'refs/heads/stable').split('\t')[0]!;
  /** git as it is when the push of the tag and stable fails. */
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
  return { root, origin, work, clock, land, run, stable, tags, published, broken, must, commit, base, git, gh, noStable, runbook };
}

/** gh that says a release does not exist whenever wrong() says so, asked for it by name or for the list. */
const forgets = (gh: Gh, tag: string, wrong: () => boolean, stderr = 'release not found'): Gh => (args) => {
  const list = args[1] === 'list';
  if (!(list || (args[1] === 'view' && args[2] === tag)) || !wrong()) return gh(args);
  return list ? { status: 0, stdout: '[]', stderr: '' } : { status: 1, stdout: '', stderr };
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

  // Value: protects=a cut that stopped half-way, at each place it can stop, never turning into two releases in a day; fails_when=a failed push leaves the tag without stable, the retry does not
  // finish the commit it started, or a commit that landed since goes out inside 23 h of it; why_new=the tag used to be pushed on its own first; seam=a failed push and a failed gh release create
  test('a failed push leaves neither the tag nor stable; a cut that stopped after them is finished by the retry, and a newer commit waits out the gap', () => {
    for (const lands of [false, true]) {
      const w = world();
      let next = w.land();
      w.clock.now = TUESDAY + 24 * H;
      expect(w.run(SCHEDULE, { git: w.noStable }).why).toContain('STABLE: push failed');
      expect(w.stable()).toBe(w.base);
      expect(w.tags()).toEqual(['v1.0.0']);
      if (lands) next = w.land();
      expect(w.run(SCHEDULE).cut).toBe(lands ? 'v1.0.2' : 'v1.0.1');
      expect(w.stable()).toBe(next);
    }
    const w = world();
    const first = w.land();
    w.clock.now = TUESDAY + 24 * H;
    w.broken.create = true;
    expect(w.run(SCHEDULE).why).toContain('RELEASE: create failed');
    expect(w.stable()).toBe(first);
    expect([...w.published.keys()]).toEqual(['v1.0.0']);
    w.broken.create = false;
    expect(w.run({ ref: w.land() }).why).toStartWith('FLOOR_UNKNOWN: ');
    w.clock.now += 10 * M;
    expect(w.run(DAILY_BY_HAND).cut).toBe('v1.0.1');
    expect(w.stable()).toBe(first);
    const finished = w.clock.now;
    w.clock.now = finished + GAP - M;
    expect(w.run(SCHEDULE).cut).toBeNull();
    w.clock.now = finished + GAP;
    expect(w.run(SCHEDULE).cut).toBe('v1.0.2');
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
    const fix = w.land();
    for (const at of [H, GAP - M]) {
      w.clock.now = released + at;
      for (const kind of [SCHEDULE, DAILY_BY_HAND, {}, { ref: fix }]) { const early = w.run(kind); expect(early.cut, early.why).toBeNull(); expect(early.why).toContain('stable was rolled back from v1.0.1, released'); }
    }
    expect(w.stable()).toBe(w.base);
    w.clock.now = released + GAP;
    expect(w.run({ ref: bad }).why).toStartWith('REFUSED: v1.0.1 is already tagged and stable is not on it');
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

  // Value: protects=a wrong "not found" from GitHub, at any one read or at all of them, never putting a withdrawn version back, an unapproved one out, or an ordinary one out early; fails_when=a
  // withdrawn release passes for one that never came out, so its version is cut again or a security fix skips the approval minutes after a rollback, or stable's own release is dated by its older
  // tag; why_new=each wrong answer was checked against GitHub's list of releases, which can be wrong too; seam=gh and the clock
  const security = 'GHSA-2345-cfgh-jmpq: tar path traversal';
  const everyRead = (w: ReturnType<typeof world>, tag: string, o: Run, answer: RegExp, seen: number) => {
    let reads = 1;
    for (let wrong = -1; wrong < reads; wrong++) {
      for (const stderr of ['release not found', 'HTTP/2 503: release not found', 'HTTP 503']) {
        let n = 0;
        const r = w.run(o, { gh: forgets(w.gh, tag, () => { const at = n++; return wrong < 0 || at === wrong; }, stderr) });
        expect(r.cut, tag + ' read ' + wrong + ': ' + stderr).toBeNull();
        expect(r.why).toMatch(answer);
        reads = Math.max(reads, n);
      }
    }
    expect(reads).toBeGreaterThanOrEqual(seen);
  };
  /** v1.0.1, tagged a day before its release came out, then rolled back at the clock's time. */
  const withdrawn = () => {
    const w = world();
    const bad = w.land();
    w.clock.now = TUESDAY + 24 * H;
    w.broken.create = true;
    expect(w.run(SCHEDULE).why).toContain('RELEASE: create failed');
    w.broken.create = false;
    w.clock.now += 25 * H;
    expect(w.run(SCHEDULE).cut).toBe('v1.0.1');
    w.must('push', '-q', '--force', 'origin', w.base + ':refs/heads/stable');
    return { w, bad };
  };
  test('however often GitHub wrongly says a withdrawn release does not exist, its version never comes back', () => {
    const { w, bad } = withdrawn();
    w.clock.now += 25 * H;
    for (const o of [{ ref: bad }, SCHEDULE, { ref: bad, security }, { ref: bad, security, securityApproval: 'v1.0.1 approved by Garry' }]) everyRead(w, 'v1.0.1', o, /^REFUSED: v1\.0\.1 is already tagged and stable is not on it/, 0);
    expect(w.stable()).toBe(w.base);
  }, 60_000);

  test('however often GitHub wrongly says a withdrawn release does not exist, a security fix right after the rollback still needs its approval', () => {
    const { w } = withdrawn();
    const fix = w.land('security');
    w.clock.now += 2 * M;
    for (const [o, seen] of [[{ ref: fix, security }, 1], [SCHEDULE, 2]] as const) everyRead(w, 'v1.0.1', o, /^(REFUSED_FLOOR: stable was rolled back from v1\.0\.1|FLOOR_UNKNOWN: .*v1\.0\.1)/, seen);
    expect(w.stable()).toBe(w.base);
    expect(w.run({ ref: fix, security, securityApproval: 'v1.0.2 approved by Garry' }).cut).toBe('v1.0.2');
  }, 60_000);

  test('however often GitHub wrongly says the last release does not exist, an ordinary change still waits its 72 hours', () => {
    const w = world();
    const first = w.land();
    w.clock.now = TUESDAY + GAP;
    w.broken.create = true;
    expect(w.run(SCHEDULE).why).toContain('RELEASE: create failed');
    w.broken.create = false;
    w.clock.now += 8 * 24 * H;
    expect(w.run({}).cut).toBe('v1.0.1');
    w.clock.now += 25 * H;
    const plain = w.land(null);
    for (const o of [SCHEDULE, { ref: plain }]) everyRead(w, 'v1.0.1', o, /^(DAILY: (wait|no-op)|REFUSED_FLOOR: |FLOOR_UNKNOWN: |NOTHING_NEW: |TAG: v1\.0\.1 already names)/, 1);
    expect(w.stable()).toBe(first);
    expect(w.tags()).toEqual(['v1.0.0', 'v1.0.1']);
  }, 60_000);

  // Value: protects=a bad commit that stable was rolled back from although its release was never created; fails_when=following the runbook leaves its tag looking like an unfinished cut,
  // so the next run moves stable back to it ahead of the fix, or the fix goes out before the withdrawn release can be dated; why_new=only a published release was rolled back; seam=a failed gh release create and a gh shim for the runbook's commands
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
    expect(pushes).toEqual([]);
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
    expect(finish().at(-1)).toStartWith('STABLE: refused: this changed after the run planned it: REFUSED: v1.0.1 is already tagged and stable is not on it');
    expect(w.stable()).toBe(w.base);

    const fix = w.land();
    for (const kind of [SCHEDULE, DAILY_BY_HAND, {}, { ref: bad }, { ref: fix }]) { const early = w.run(kind); expect(early.cut, early.why).toBeNull(); }
    expect(w.stable()).toBe(w.base);
    w.clock.now = withdrawn + GAP;
    expect(w.run(SCHEDULE).cut).toBe('v1.0.2');
  }, 60_000);

  // Value: protects=two cuts that overlap, and tags made by hand: neither starts, dates or repeats a release; fails_when=a release made and rolled back after a run planned does not stop its push, a push
  // that loses the race leaves its tag behind, the last check takes a failed read of stable for a first release, or a side-branch or lightweight tag is released; why_new=the tag used to be pushed
  // before the last check; seam=stable and tags moved by hand between a plan and its push
  test('a cut that lost a race leaves nothing behind, and a side-branch or lightweight tag is never released', () => {
    const w = world();
    const refs = [w.land(), w.land()];
    w.clock.now = TUESDAY + 25 * H;
    w.must('fetch', '-q', 'origin');
    const plans = refs.map((ref) => {
      const p = planRelease({ repo: 'o/r', git: w.git, gh: w.gh, now: () => w.clock.now, floorHours: 0, ref });
      if (!p.ok) throw new Error(p.message);
      return p.plan;
    });
    const cut = (n: number, git: Git = w.git) => cutRelease(plans[n]!, { repo: 'o/r', git, gh: w.gh, notesDir: w.root });
    const back = () => w.must('push', '-q', '--force', 'origin', w.base + ':refs/heads/stable');
    // Something lands on origin between the last check and the push: a stable that moved, or this very tag. Neither half goes out.
    for (const [meanwhile, undo] of [[refs[0] + ':refs/heads/stable', back], [w.base + ':refs/tags/v1.0.2', () => w.must('push', '-q', 'origin', '--delete', 'v1.0.2')]] as const) {
      let before = '';
      const racing: Git = (args) => { if (args[0] === 'push') { w.must('push', '-q', '--force', 'origin', meanwhile); before = w.must('ls-remote', 'origin'); } return w.git(args); };
      expect(cut(1, racing).lines.at(-1)).toMatch(/^STABLE: push failed .*stale info/s);
      expect(w.must('ls-remote', 'origin')).toBe(before);
      expect(w.must('tag', '-l', 'v1.0.2')).toBe('');
      undo();
    }
    // The last check cannot read origin, or stable: that must not pass for "no stable yet".
    for (const [failing, first, refusal] of [['+refs/heads/*:refs/remotes/origin/*', 0, 'cannot read origin again'], ['refs/remotes/origin/stable^{commit}', 1, 'stable read differently in the last check']] as const) {
      const git = failsLate(w.git, failing, first);
      const recheck = () => planRelease({ repo: 'o/r', git, gh: w.gh, now: () => w.clock.now, floorHours: 0, ref: refs[1] });
      expect(cutRelease({ ...plans[1]!, recheck }, { repo: 'o/r', git, gh: w.gh, notesDir: w.root }).lines.at(-1)).toContain('STABLE: refused: ' + refusal);
    }
    expect(w.tags()).toEqual(['v1.0.0']);
    // Released and rolled back since the other run planned.
    expect(cut(0).ok).toBe(true);
    back();
    w.clock.now += 6 * M;
    expect(cut(1).lines.at(-1)).toStartWith('STABLE: refused: this changed after the run planned it: REFUSED_FLOOR: stable was rolled back from v1.0.1, released');
    expect(w.stable()).toBe(w.base);

    w.must('checkout', '-q', '-b', 'side');
    w.commit('side', { VERSION: '1.0.2.1\n', 'CHANGELOG.md': '## [1.0.2.1] - 2026-12-15\n\n- **Side.**\n' });
    w.must('tag', '-a', 'v1.0.2.1', '-m', 'made by hand');
    w.must('checkout', '-q', 'main');
    w.must('merge', '-q', '--no-ff', '-m', 'merge side', 'side');
    const next = w.land();
    w.must('tag', 'v1.0.3', next);
    w.clock.now += 25 * H;
    expect(w.run(SCHEDULE).why).toStartWith('REFUSED: v1.0.3 is already tagged and stable is not on it');
    expect(w.stable()).toBe(w.base);
    // The hand-made annotated tag on the merged side branch has no release, so nothing else goes out either until it is gone.
    w.must('tag', '-d', 'v1.0.3');
    expect(w.run(SCHEDULE).why).toStartWith('FLOOR_UNKNOWN: GitHub shows no release for v1.0.2.1');
    w.must('tag', '-d', 'v1.0.2.1');
    expect(w.run(SCHEDULE).cut).toBe('v1.0.3');
    // The first release of all has the same rule.
    const first = w.land();
    w.must('push', '-q', 'origin', ':refs/heads/stable');
    w.must('update-ref', '-d', 'refs/remotes/origin/stable');
    w.must('tag', 'v1.0.4', first);
    expect(planRelease({ repo: 'o/r', git: w.git, gh: w.gh, now: () => w.clock.now, ref: first })).toMatchObject({ ok: false, code: 'REFUSED', message: expect.stringContaining('v1.0.4 is already tagged') });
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
    for (const other of ['', 'Garry approved this', 'Garry approved v1.0.0', 'Garry approved v1.0.10', 'Garry approved v1.0.1.2', 'Garry approved v11.0.1', 'Garry approved v1.0.1; hold v1.0.2', 'Garry approved v1.0.1..v1.0.2', 'Garry approved v1.0.1..', 'Garry approved ..v1.0.1', 'Garry approved v1.0.1...', 'Garry approved v1.0.1…', 'Garry approved v1.0.1.. HEAD', 'Garry approved "v1.0.1"', 'Garry approved (v1.0.1)', 'Garry approved v1.0.1).', 'Garry approved v1.0.1, then v1.0.1..', 'Garry approved v1.0.1, not 1.0.2', 'Garry approved version 1.2; hold v1.0.1', 'Garry approved v1.0.1 (CVSS 9.8)', 'Garry approved v1.0.1-rc.1', 'Garry approved v1.0.1~rc1', 'Garry approved v1.0.1+', 'Garry approved v1.0.1.*', 'Garry approved v1.0.1?', 'Garry approved [v1.0.1]', '> v1.0.1 approved by Garry', '>v1.0.1 approved by Garry', 'Garry approved > v1.0.1', 'Garry approved v1.0.1', 'v1.0.0 approved by Garry', 'v1.0.10 approved by Garry', 'v1.0.1.2 approved by Garry', 'v1.0.1-rc.1 approved by Garry', 'v1.0.1.. approved by Garry', 'v1.0.1, approved by Garry', 'v1.0.1 approved by Garry; hold v1.0.2', 'v1.0.1 approved by Garry, not 1.0.2', 'v1.0.1 - v1.0.2 approved by Garry', 'v1.0.1 approved by Garry (CVSS 9.8)', '1.0.1 approved by Garry']) {
      const wrong = w.run({ ref: fix, security, securityApproval: other });
      expect(wrong.why).toStartWith('REFUSED_SECURITY: the approval must start with v1.0.1, the release it is for, and name no other version; write it as "v1.0.1 approved by Garry on <date>: <his words>"');
    }
    expect(w.run({ ref: fix, security, securityApproval: 'v1.0.1 approved by Garry'.padEnd(293) + ' v1.0.10' }).why).toStartWith('REFUSED_SECURITY: the approval is over 300 characters');
    expect(w.run({ ref: fix, securityApproval: 'v1.0.1 approved by Garry' }).why).toStartWith('REFUSED_SECURITY: --security-approval needs --security');
    expect(w.run({ ref: fix, security: 'urgent', securityApproval: 'v1.0.1 approved by Garry' }).why).toStartWith('REFUSED_SECURITY: the reason names no');
    expect(w.stable()).toBe(w.base);
    const approved = w.run({ ref: fix, security, securityApproval: 'v1.0.1 approved by Garry on 2026-12-16:\n"ship it"' });
    expect(approved.cut, approved.why).toBe('v1.0.1');
    if (approved.planned.ok) expect(approved.planned.plan.floor.line).toStartWith('FLOOR: bypassed by the approved security exception (stable moved to v1.0.0');
    expect(w.must('tag', '-l', '--format=%(contents)', 'v1.0.1')).toEndWith('Approved: v1.0.1 approved by Garry on 2026-12-16: "ship it"');

    const next = w.land('security');
    w.clock.now += HAND;
    expect(w.run({ ref: next, security }).cut).toBe('v1.0.2');

    // A failed push leaves no tag, so the retry carries its own approval.
    const retried = w.land('security');
    expect(w.run({ ref: retried, security, securityApproval: 'v1.0.3 approved by Garry' }, { git: w.noStable }).why).toContain('STABLE: push failed');
    expect(w.run({ ref: retried, security }).why).toStartWith('REFUSED_FLOOR: ');
    expect(w.run({ ref: retried, security, securityApproval: 'v1.0.3 approved by Garry, urgent' }).cut).toBe('v1.0.3');

    // An ordinary tag is already public without an approval, so nothing goes out on it, and an ordinary cut that already moved stable cannot gain one.
    const tagged = w.land('security');
    w.must('tag', '-a', 'v1.0.4', '-m', 'gstack v1.0.4', tagged);
    const approved4 = { ref: tagged, security, securityApproval: 'v1.0.4 approved by Garry' };
    expect(w.run(approved4).why).toStartWith('REFUSED: v1.0.4 is already tagged');
    w.must('tag', '-d', 'v1.0.4');
    w.clock.now += 73 * H;
    w.broken.create = true;
    expect(w.run({ ref: tagged }).why).toContain('RELEASE: create failed');
    w.broken.create = false;
    expect(w.run(approved4).why).toStartWith('REFUSED_SECURITY: tag v1.0.4 is already public and records no approval');
    expect(w.stable()).toBe(tagged);
  }, 60_000);

  // Value: protects=an approval and a regression reason being read as one exact version, never as words around it; fails_when=text that means another version releases this one inside the day, or the
  // documented wording stops working; why_new="Garry approved > v1.0.1" released v1.0.1, and "v1.0.0-rc.1" or a reason cut off inside "v1.0.0.1" was checked as v1.0.0; seam=gh and the clock;
  // no_claim=who wrote the text, or that the behavior really worked in that version
  test('an approval of any version but v1.0.1 releases nothing inside the day; the documented wording does', () => {
    const w = world();
    const fix = w.land('security');
    const security = 'GHSA-2345-cfgh-jmpq: tar path traversal';
    w.clock.now = TUESDAY + H;
    const odd = w.run({ ref: fix, security, securityApproval: 'Garry approved > v1.0.1' });
    expect(odd.cut).toBeNull();
    expect(w.stable()).toBe(w.base);
    expect(odd.why).toContain('write it as "v1.0.1 approved by Garry on <date>: <his words>"');
    expect(w.run({ ref: fix, security, securityApproval: 'v1.0.1 approved by Garry on 2026-12-15: ship it' }).cut).toBe('v1.0.1');
  }, 60_000);

  test('a regression reason naming a version that was never stable releases nothing inside the day; the documented wording does', () => {
    const w = world();
    w.land('security');
    w.clock.now += 73 * H;
    expect(w.run({}).cut).toBe('v1.0.1');
    w.commit('restore the update check (#91)', { 'note.txt': 'x' });
    const fix = w.land();
    w.clock.now += H;
    const gh: Gh = (args) => (args.join(' ').includes('issues/91') ? { status: 0, stdout: JSON.stringify({ labels: [{ name: 'regression' }] }), stderr: '' } : args[1] === 'view' && args.includes('isDraft') ? { status: 0, stdout: '{"isDraft":false}', stderr: '' } : w.gh(args));
    const before = w.stable();
    for (const [regression, why] of [
      ['#91: worked in v1.0.0-rc.1', 'v1.0.0-rc.1 is not the exact version of a stable release; write it as "#123: worked in v1.2.3: what broke"'],
      ['#91: it broke, '.padEnd(283, 'x') + ' worked in v1.0.0.1', 'the reason is over 300 characters'],
    ] as const) {
      const odd = w.run({ ref: fix, regression }, { gh });
      expect(odd.cut).toBeNull();
      expect(w.stable()).toBe(before);
      expect(odd.why).toStartWith('REFUSED_REGRESSION: ' + why);
    }
    expect(w.run({ ref: fix, regression: '#91: worked in v1.0.0: the update check stopped running' }, { gh }).cut).toBe('v1.0.2');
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
