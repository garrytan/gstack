import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { branchRoundsPath, readBranchRoundSummary } from '../lib/branch-review-rounds';

const BIN = path.join(import.meta.dir, '..', 'bin', 'gstack-review-plan');
const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

function repo(files: Record<string, string>): { dir: string; state: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-plan-'));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'review-plan-state-'));
  dirs.push(dir, state);
  const git = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8', timeout: 10_000 });
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'README.md'), '# x\n'); git('add', '.'); git('commit', '-qm', 'base');
  git('checkout', '-qb', 'feat');
  for (const [p, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), text); }
  git('add', '.'); git('commit', '-qm', 'feat');
  return { dir, state };
}
const run = (r: { dir: string; state: string }, args: string[]) => spawnSync(BIN, ['--base', 'main', '--gate-tagged', '0', ...args], { cwd: r.dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, GSTACK_STATE_ROOT: r.state } });

describe('gstack-review-plan', () => {
  test('a docs-only diff plans no dispatch and says why', () => {
    const r = run(repo({ 'docs/howto.md': '# How to\nStep one.\n' }), []);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REVIEW_PLAN: class=docs pass=1 next=full dispatches=0 numbers=no');
    expect(r.stdout).toContain('SKIP: outside-voice (docs class, no numeric claims)');
  });
  // Value: protects=a stale local main does not stand in for the base: a docs-only branch that merged a newer origin/main
  //   plans as docs, not as the gate change origin/main already has (GST-462: #3597 was labeled gate code at full depth
  //   until --base origin/main); fails_when=gstack-gate-diff or gstack-diff-scope diff against the local branch;
  //   seam=a tracking ref moved with update-ref, as a fetch would; no_claim=nothing about a local main ahead of origin/main.
  test('a stale local main yields to origin/main: a docs-only branch that merged the newer origin/main plans as docs', () => {
    const r = repo({ 'docs/howto.md': '# How to\nStep one.\n' });
    const git = (...a: string[]) => spawnSync('git', a, { cwd: r.dir, encoding: 'utf8', timeout: 10_000 });
    const testFile = (skip: boolean) => `import { test, expect } from 'bun:test';\ntest${skip ? '.skip' : ''}('adds', () => {\n  expect(1 + 1).toBe(2);\n});\n`;
    git('checkout', '-q', 'main');
    fs.mkdirSync(path.join(r.dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(r.dir, 'test', 'add.test.ts'), testFile(false));
    git('add', '.'); git('commit', '-qm', 'tests');
    git('checkout', '-q', 'feat'); git('merge', '-q', '--no-edit', 'main'); git('checkout', '-q', 'main');
    fs.writeFileSync(path.join(r.dir, 'test', 'add.test.ts'), testFile(true));
    git('commit', '-qam', 'upstream skip');
    git('remote', 'add', 'origin', 'https://example.invalid/x.git');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('reset', '-q', '--hard', 'HEAD~1');
    git('checkout', '-q', 'feat'); git('merge', '-q', '--no-edit', 'origin/main');
    const plan = spawnSync(BIN, ['--base', 'main'], { cwd: r.dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, GSTACK_STATE_ROOT: r.state } });
    expect(plan.status).toBe(0);
    expect(plan.stdout).toContain('REVIEW_PLAN: class=docs pass=1 next=full dispatches=0 numbers=no');
  });
  // Value: protects=R51's one reviewer on a tests-only diff at the CLI /ship runs; fails_when=it prints dispatches=0 or any reader but the batched Testing one;
  //   why_new=HARN-1 (harness-evals#425, GST-2547): a test getting a scripted clock planned zero readers; seam=gstack-review-plan on a real repo; no_claim=what the reader finds
  test('a tests-only diff plans one batched Testing reader (R51)', () => {
    const r = run(repo({ 'test/clock.test.ts': "import { test, expect, setSystemTime } from 'bun:test';\ntest('clock', () => { setSystemTime(new Date(0)); expect(Date.now()).toBe(0); setSystemTime(); });\n" }), []);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REVIEW_PLAN: class=tests pass=1 next=full dispatches=1 numbers=no');
    expect(r.stdout.split('\n').filter(l => l.startsWith('DISPATCH: '))).toEqual(['DISPATCH: specialist batched effort=medium checklists=testing']);
  });
  // Value: protects=an iOS UI change plans by risk instead of failing closed to the full panel, while Apple permissions still plan
  //   full; fails_when=gstack-diff-scope prints SCOPE_ERROR=unmatched for .swift, or Info.plist reads as plain UI; why_new=GST-3041:
  //   ghome#32, a 55-line SwiftUI copy change, got 5 readers and a coverage audit; seam=gstack-review-plan on a real repo;
  //   no_claim=what the readers find
  test('a SwiftUI change plans light, not the fail-closed panel; an Info.plist edit plans gate (GST-3041)', () => {
    const view = 'import SwiftUI\nstruct ReviewView: View {\n  var body: some View { Text("Saved") }\n}\n';
    const ui = { 'App/Review/ReviewView.swift': view, 'App/Home/SettingsView.swift': view, 'App/AppModel.swift': 'final class AppModel {}\n', 'Tests/GHomeTests/HealthSyncTests.swift': 'import XCTest\n' };
    const light = run(repo(ui), []);
    expect(light.stdout).not.toContain('DEPTH_ERROR');
    expect(light.stdout).toMatch(/^REVIEW_DEPTH: light /m);
    expect(light.stdout).toMatch(/^REVIEW_PLAN: class=code /m);
    const plist = run(repo({ ...ui, 'App/Info.plist': '<plist><dict><key>NSAllowsArbitraryLoads</key><true/></dict></plist>\n' }), []);
    expect(plist.stdout).toMatch(/^REVIEW_CLASS: gate .*auth paths/m);
    expect(plist.stdout).toMatch(/^REVIEW_DEPTH: full /m);
    const client = run(repo({ ...ui, 'App/Client.swift': 'final class Client {\n  func load(_ r: URLRequest) async throws -> Data { try await URLSession.shared.data(for: r).0 }\n}\n' }), []);
    expect(client.stdout).toMatch(/^REVIEW_DEPTH: full .*risk:security/m);
  });
  // Value: protects=an iOS PR that writes or deletes users' files on the device, or reads their calendars, plans full even when it
  //   also touches Markdown and tests, while a SwiftUI view that reads a UserDefaults setting stays light; fails_when=the Swift
  //   user-data rules stop reaching gstack-review-plan; why_new=GST-3052: ghome#10 (spill files written and deleted) and ghome#31
  //   (calendar choices, read through EventKit) planned light (GSTA-601); seam=gstack-review-plan on a real repo; no_claim=what the readers find
  test('a Swift diff that writes and deletes spill files, or reads calendars, plans full; a SwiftUI settings view stays light (GST-3052)', () => {
    const view = 'import SwiftUI\nstruct SettingsView: View {\n  @AppStorage("speaksAnswers") private var speaksAnswers = true\n  var body: some View { Toggle("Speak answers", isOn: $speaksAnswers) }\n}\n';
    const shared = { 'DESIGN.md': '# Design\n', 'App/Home/SettingsView.swift': view, 'Tests/AppTests/SettingsTests.swift': 'import XCTest\n' };
    const control = run(repo({ ...shared, 'App/Home/PickerModel.swift': 'final class PickerModel {\n  let defaults: UserDefaults\n  init(defaults: UserDefaults = .standard) { self.defaults = defaults }\n  var chosen: Data? { defaults.data(forKey: "picker.chosen") }\n  func save(_ blob: Data) { defaults.set(blob, forKey: "picker.chosen") }\n}\n' }), []);
    expect(control.stdout).toMatch(/^REVIEW_DEPTH: light /m);
    const spill = 'import Foundation\npublic struct DraftSpill {\n  public let file: URL\n  public func reserve(_ size: Int) throws {\n    guard FileManager.default.createFile(atPath: file.path, contents: Data(count: size)) else { throw CocoaError(.fileWriteUnknown) }\n  }\n  public func discard() { try? FileManager.default.removeItem(at: file) }\n}\n';
    expect(run(repo({ ...shared, 'Packages/Core/Sources/Core/Capture/DraftSpill.swift': spill }), []).stdout).toMatch(/^REVIEW_DEPTH: full .*risk:data/m);
    const agenda = 'import EventKit\nfinal class AgendaSource {\n  private let events = EKEventStore()\n  func calendarNames() -> [String] { events.calendars(for: .event).map(\\.title) }\n}\n';
    expect(run(repo({ ...shared, 'App/Meeting/AgendaSource.swift': agenda }), []).stdout).toMatch(/^REVIEW_DEPTH: full .*risk:data/m);
  });
  test('a docs diff that publishes numbers keeps the outside voice', () => {
    const r = run(repo({ 'docs/bench.md': 'Median latency fell 42% to 180 ms.\n' }), []);
    expect(r.stdout).toContain('DISPATCH: outside-voice outside-voice effort=host');
  });
  test('--json carries the class, the next step, every dispatch with its effort and the audit effort; --no-tiers renders specialists and audits at host effort', () => {
    const r = repo({ 'src/a.ts': Array.from({ length: 80 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n' });
    const plan = JSON.parse(run(r, ['--json', '--depth-floor', 'standard']).stdout);
    expect(plan).toMatchObject({ class: 'code', next: { step: 'full' }, pass: 0 });
    expect(plan.dispatches.filter((d: any) => d.role === 'specialist').map((d: any) => d.effort)).toEqual(expect.arrayContaining(['medium']));
    expect(plan.dispatches.filter((d: any) => d.role === 'specialist').every((d: any) => d.effort === 'medium')).toBe(true);
    expect(plan.dispatches.find((d: any) => d.role === 'adversarial-native').effort).toBe('full');
    expect(plan.audit_effort).toBe('light');
    expect(run(r, ['--depth-floor', 'standard']).stdout).toContain('DISPATCH: specialist batched effort=medium checklists=testing,security,state-machines');
    const host = JSON.parse(run(r, ['--json', '--no-tiers', '--depth-floor', 'standard']).stdout);
    expect(host.audit_effort).toBe('host');
    expect(host.dispatches.filter((d: any) => d.role === 'specialist').every((d: any) => d.effort === 'host')).toBe(true);
    expect(host.dispatches.find((d: any) => d.role === 'adversarial-native').effort).toBe('full');
    expect(run(r, ['--no-tiers', '--depth-floor', 'standard']).stdout).toContain('DISPATCH: specialist batched effort=host checklists=testing,security,state-machines');
  });
  test('a below-floor fix after pass 1 plans the full pass on the range as round 2, never a fix-check (GST-3562 A)', () => {
    const r = run(repo({ 'src/a.ts': 'export const a = 1;\n' }), ['--pass', '1', '--last', 'full', '--fixed-below']);
    expect(r.stdout).toMatch(/^REVIEW_PLAN: class=code pass=2 next=full dispatches=2 .*reason="below-floor fixes changed code after round 1: round 2 is a full pass on the range, never a fix-check \(R51, GST-3562 A\)"$/m);
    expect(r.stdout).toContain('DISPATCH: specialist batched effort=full checklists=testing,state-machines,reliability brief=light-reliability');
    expect(r.stdout).toContain('DISPATCH: adversarial-native adversarial effort=full brief=light-reliability');
    expect(r.stdout).not.toContain('DISPATCH: fix-check');
  });
  test('untracked files count, a version-only package.json bump stays docs, and review_effort_tiers off renders audits at host effort', () => {
    const r = repo({ 'docs/a.md': '# a\n' });
    const git = (...a: string[]) => spawnSync('git', a, { cwd: r.dir, encoding: 'utf8', timeout: 10_000 });
    git('checkout', '-q', 'main');
    fs.writeFileSync(path.join(r.dir, 'package.json'), '{\n  "name": "x",\n  "version": "1.0.0"\n}\n');
    git('add', '.'); git('commit', '-qm', 'package');
    git('checkout', '-q', 'feat'); git('reset', '-q', '--hard', 'main');
    fs.writeFileSync(path.join(r.dir, 'package.json'), '{\n  "name": "x",\n  "version": "1.0.1"\n}\n');
    git('commit', '-qam', 'stamp');
    const stamp = JSON.parse(run(r, ['--json']).stdout);
    expect(stamp.stamp_only).toContain('package.json');
    expect(stamp.class).toBe('docs');
    fs.mkdirSync(path.join(r.dir, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(r.dir, 'lib', 'new.ts'), 'export const a = 1;\n');
    const withUntracked = JSON.parse(run(r, ['--json']).stdout);
    expect(withUntracked.paths).toContain('lib/new.ts');
    expect(withUntracked.class).toBe('code');
    const cfg = spawnSync(path.join(import.meta.dir, '..', 'bin', 'gstack-config'), ['set', 'review_effort_tiers', 'off'], { cwd: r.dir, encoding: 'utf8', timeout: 30_000, env: { ...process.env, GSTACK_STATE_ROOT: r.state } });
    expect(cfg.status).toBe(0);
    expect(JSON.parse(run(r, ['--json']).stdout).audit_effort).toBe('host');
    const bad = spawnSync(path.join(import.meta.dir, '..', 'bin', 'gstack-config'), ['set', 'review_effort_tiers', 'maybe'], { cwd: r.dir, encoding: 'utf8', timeout: 30_000, env: { ...process.env, GSTACK_STATE_ROOT: r.state } });
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain("review_effort_tiers 'maybe' not recognized");
  });
  test('without --gate-tagged the plan runs the gate scan itself', () => {
    const r = repo({ 'lib/a.ts': 'export const a = 1;\n' });
    const res = spawnSync(BIN, ['--base', 'main', '--json'], { cwd: r.dir, encoding: 'utf8', timeout: 120_000, env: { ...process.env, GSTACK_STATE_ROOT: r.state } });
    expect(res.status, res.stderr).toBe(0);
    expect(typeof JSON.parse(res.stdout).gate_tagged).toBe('number');
  });
  test('usage errors exit 2', () => {
    expect(spawnSync(BIN, [], { encoding: 'utf8', timeout: 10_000 }).status).toBe(2);
    expect(run(repo({ 'a.md': 'x' }), ['--last', 'later']).status).toBe(2);
  });
  test('scratch under .gstack/tmp/ is ignored, a subdirectory run plans the whole repository, and --adversarial-ran drops the repeat adversarial pass but keeps the outside voice on code (GST-4140)', () => {
    const r = repo({ 'docs/a.md': '# a\n' });
    fs.mkdirSync(path.join(r.dir, '.gstack', 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(r.dir, '.gstack', 'tmp', 'fix-check-list.ts'), 'export const x = 1;\n');
    const plan = JSON.parse(run(r, ['--json']).stdout);
    expect(plan.class).toBe('docs');
    expect(plan.paths).toEqual(['docs/a.md']);
    const sub = spawnSync(BIN, ['--base', 'main', '--gate-tagged', '0', '--json'], { cwd: path.join(r.dir, 'docs'), encoding: 'utf8', timeout: 60_000, env: { ...process.env, GSTACK_STATE_ROOT: r.state } });
    expect(JSON.parse(sub.stdout).paths).toEqual(['docs/a.md']);
    const code = repo({ 'src/a.ts': Array.from({ length: 80 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n' });
    const repeat = ['--pass', '1', '--last', 'full', '--fixed-blocking'];
    expect(run(code, repeat).stdout).toContain('DISPATCH: adversarial-native adversarial effort=full');
    const ran = run(code, [...repeat, '--adversarial-ran']).stdout;
    expect(ran).not.toContain('DISPATCH: adversarial-native');
    expect(ran).toContain('SKIP: adversarial-native (run once per invocation)');
    expect(ran).toContain('DISPATCH: outside-voice outside-voice effort=host');
  });
});

describe('gstack-review-plan: review depth', () => {
  const code = (n: number) => Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
  test('prints REVIEW_DEPTH with runtime lines and the rules hash, and GATE_SCAN bound to the head', () => {
    const r = repo({ 'src/a.ts': code(10), 'test/a.test.ts': code(200) });
    const out = run(r, []).stdout;
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: r.dir, encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    expect(out).toMatch(/^REVIEW_DEPTH: light runtime_lines=10 rules=[0-9a-f]{16} reasons=runtime=10 codes=none$/m);
    expect(out).toContain(`GATE_SCAN: tagged=0 head=${head}`);
    expect(out).toContain('DISPATCH: specialist batched effort=full checklists=testing,state-machines,reliability brief=light-reliability');
    expect(out).toContain('DISPATCH: adversarial-native adversarial effort=full brief=light-reliability reason=backtest inconclusive (GSTA-147 D5)');
  });
  test('DIFF_CMD is shell-quoted per dispatch and excludes what the reviewer does not read; DIFF_EXCLUDE: none when empty', () => {
    const r = repo({ 'src/a.ts': code(80), 'docs/my notes*.md': '# n\n', 'test/a.test.ts': code(3) });
    const out = run(r, []).stdout;
    expect(out).toContain("DIFF_CMD: batched git diff <diff-base> -- . ':(exclude,literal)docs/my notes*.md'\n");
    expect(out).toContain('SKIP: maintainability, performance, simplification (lean ensemble: read only when forced)');
    expect(out).toContain('DIFF_CMD: adversarial git diff <diff-base>\nDIFF_EXCLUDE: adversarial none');
    const cmd = /^DIFF_CMD: batched (.*)$/m.exec(out)![1]!.replace('<diff-base>', 'main');
    const diff = spawnSync('bash', ['-c', cmd.replace('git diff main', 'git diff --name-only main')], { cwd: r.dir, encoding: 'utf8' });
    expect(diff.stdout.trim().split('\n')).toEqual(['src/a.ts', 'test/a.test.ts']);
  });
  test('--json carries depth, runtime_lines, rules, errors, gate_scan and every dispatch\'s exclude array', () => {
    const r = repo({ 'src/a.ts': code(80), 'README.md': '# y\n' });
    const plan = JSON.parse(run(r, ['--json', '--depth-floor', 'standard']).stdout);
    expect(plan).toMatchObject({ depth: 'standard', step_depth: 'standard', runtime_lines: 80, errors: [], codes: [], gate_scan: { tagged: 0 } });
    expect(plan.rules).toMatch(/^[0-9a-f]{16}$/);
    expect(plan.dispatches.find((d: any) => d.name === 'batched').exclude).toEqual([':(exclude)README.md']);
    expect(plan.dispatches.find((d: any) => d.role === 'outside-voice').exclude).toEqual([]);
  });
  test('--depth-floor full raises a light diff, never lowers a full one, and an invalid floor is a usage error', () => {
    const r = repo({ 'src/a.ts': code(5) });
    expect(run(r, ['--depth-floor', 'full']).stdout).toMatch(/^REVIEW_DEPTH: full runtime_lines=5 .*reasons=runtime=5,floor:full /m);
    const gate = repo({ 'src/a.ts': code(5), '.github/workflows/ci.yml': 'on: push\n' });
    expect(run(gate, ['--depth-floor', 'standard']).stdout).toMatch(/^REVIEW_DEPTH: full /m);
    expect(run(r, ['--depth-floor', 'light']).status).toBe(2);
  });
  test('a conservative full plan exits 0 with its errors; a plan that cannot be built exits 1', () => {
    const r = repo({ 'lib/x.wasm': '\u0000asm\u0000' });
    const res = run(r, ['--json']);
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ depth: 'full', errors: expect.arrayContaining([expect.objectContaining({ code: 'binary_code_path', input: 'lib/x.wasm' })]) });
    expect(run(r, []).stdout).toContain('DEPTH_ERROR: binary_code_path input=lib/x.wasm');
    const none = spawnSync(BIN, ['--base', 'no-such-branch', '--gate-tagged', '0'], { cwd: r.dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, GSTACK_STATE_ROOT: r.state } });
    expect(none.status).toBe(1);
  });
});

describe('gstack-review-plan: the full round 2 on a small fix range (GSTA-152 D6, GST-3562 part 3)', () => {
  const code = (n: number, tag = 'v') => Array.from({ length: n }, (_, i) => `export const ${tag}${i} = ${i};`).join('\n') + '\n';
  function fixed(lines: number): { r: { dir: string; state: string }; rangeBase: string } {
    const r = repo({ 'src/a.ts': code(80) });
    const git = (...a: string[]) => spawnSync('git', a, { cwd: r.dir, encoding: 'utf8', timeout: 10_000 });
    const rangeBase = git('rev-parse', 'HEAD').stdout.trim();
    fs.writeFileSync(path.join(r.dir, 'src', 'fix.ts'), code(lines, 'f'));
    git('add', '.'); git('commit', '-qm', 'fix: pre-landing review fixes');
    return { r, rangeBase };
  }
  const pass2 = ['--pass', '1', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--pass1-depth', 'standard'];
  const full1 = ['--pass', '1', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--pass1-depth', 'full'];
  test('--range-base with a small fix range plans a full pass 2 with the batched specialist, the Red Team, the native adversarial and the outside voice, and no fix-check', () => {
    const { r, rangeBase } = fixed(24);
    const out = run(r, [...pass2, '--range-base', rangeBase]).stdout;
    expect(out).toMatch(/^REVIEW_PLAN: class=code pass=2 next=full dispatches=4 /m);
    expect(out).toContain('DISPATCH: outside-voice outside-voice effort=host');
    expect(out).toContain(`FIX_RANGE: runtime_lines=24 base=${rangeBase}`);
    expect(out).toMatch(/^NEXT: full \(a blocking finding was fixed on a light diff with 24 runtime lines in the fix range: full pass on the range, never a scoped pass, so every reader is in the pass record \(GST-3562\)\)$/m);
    expect(out).not.toContain('DISPATCH: fix-check');
    expect(out).toMatch(/^DISPATCH: specialist batched effort=\S+ checklists=/m);
    expect(out).toContain('DISPATCH: red-team red-team effort=full');
    expect(out).toContain('DISPATCH: adversarial-native adversarial effort=full');
    expect(JSON.parse(run(r, [...pass2, '--range-base', rangeBase, '--json']).stdout)).toMatchObject({ next: { step: 'full', keepReader: true, rangeReaders: true }, fix_range: { base: rangeBase, runtime_lines: 24 } });
  });
  test('a 151-line range, no --range-base, an unknown range base and uncommitted fixes keep the full pass 2', () => {
    const big = fixed(151);
    expect(run(big.r, [...pass2, '--range-base', big.rangeBase]).stdout).toMatch(/^NEXT: full \(a blocking finding was fixed and the fix range has 151 runtime lines \(> 150\)/m);
    const { r, rangeBase } = fixed(10);
    expect(run(r, [...pass2.slice(0, -2), '--range-base', rangeBase]).stdout).toMatch(/^NEXT: full \(a blocking finding was fixed and pass 1 ran at full depth/m);
    expect(run(r, pass2).stdout).toMatch(/^NEXT: full \(a blocking finding was fixed and the fix range was not read/m);
    const unknown = run(r, [...pass2, '--range-base', 'f'.repeat(40)]).stdout;
    expect(unknown).toMatch(/^FIX_RANGE: unread \(.*\) base=f{40}$/m);
    expect(unknown).toMatch(/^NEXT: full /m);
    fs.writeFileSync(path.join(r.dir, 'src', 'fix.ts'), code(12, 'g'));
    const dirty = run(r, [...pass2, '--range-base', rangeBase]).stdout;
    expect(dirty).toMatch(/^FIX_RANGE: unread \(uncommitted or untracked edits.*\)/m);
    expect(dirty).toMatch(/^NEXT: full /m);
    expect(run(r, [...pass2, '--range-base']).status).toBe(2);
  }, 30_000);
  test('a fix range that touches a gate path keeps the full pass 2 without --touched-gate, and an empty range is unread', () => {
    const r = repo({ 'src/a.ts': code(80), '.github/workflows/ci.yml': 'on: push\n' });
    const git = (...a: string[]) => spawnSync('git', a, { cwd: r.dir, encoding: 'utf8', timeout: 10_000 });
    const rangeBase = git('rev-parse', 'HEAD').stdout.trim();
    expect(run(r, [...pass2, '--range-base', rangeBase]).stdout).toMatch(/^FIX_RANGE: unread \(the fix range is empty: .*\) base=/m);
    git('rm', '-q', '.github/workflows/ci.yml');
    fs.writeFileSync(path.join(r.dir, 'src', 'b.ts'), code(2, 'b'));
    git('add', '.'); git('commit', '-qm', 'fix: revert the workflow edit');
    const out = run(r, [...pass2, '--range-base', rangeBase]).stdout;
    expect(out).toMatch(/^REVIEW_DEPTH: light .* step=standard$/m);
    expect(out).toMatch(/^NEXT: full \(a blocking finding was fixed and a fix touched a gate-class path/m);
    expect(JSON.parse(run(r, [...pass2, '--range-base', rangeBase, '--json']).stdout)).toMatchObject({ next: { step: 'full' }, fix_range: { touched_gate: true } });
  }, 30_000);
  test.each([
    ['an auth revert', 'src/auth/login.ts', 'export const login = (u: string) => u.length > 0;\n'],
    ['a migration revert', 'db/migrate/001_a.sql', 'ALTER TABLE users ADD COLUMN email text;\n'],
  ])('%s on a full-depth PR plans the full pass 2', (_n, file, text) => {
    const r = repo({ 'src/a.ts': code(80) });
    const git = (...a: string[]) => spawnSync('git', a, { cwd: r.dir, encoding: 'utf8', timeout: 10_000 });
    const write = (body: string) => { fs.mkdirSync(path.dirname(path.join(r.dir, file)), { recursive: true }); fs.writeFileSync(path.join(r.dir, file), body); };
    git('checkout', '-q', 'main'); write(text); git('add', '.'); git('commit', '-qm', 'base file');
    git('checkout', '-q', 'feat'); git('merge', '-q', '--no-edit', 'main');
    write(text + '-- edited\n'); git('add', '.'); git('commit', '-qm', 'feat edit');
    const rangeBase = git('rev-parse', 'HEAD').stdout.trim();
    write(text);
    fs.writeFileSync(path.join(r.dir, 'src', 'b.ts'), code(2, 'b'));
    git('add', '.'); git('commit', '-qm', 'fix: revert the edit');
    const out = run(r, [...full1, '--range-base', rangeBase]).stdout;
    expect(out).not.toMatch(/^REVIEW_CLASS: gate/m);
    expect(out).toMatch(/^NEXT: full /m);
  }, 30_000);
  test('a fix that un-skips a gate tag added in an earlier pass-1 commit plans the full pass 2 on a full-depth PR', () => {
    const r = repo({ 'src/a.ts': code(80), 'test/a.test.ts': "test.skip('x', () => {});\n" });
    const git = (...a: string[]) => spawnSync('git', a, { cwd: r.dir, encoding: 'utf8', timeout: 10_000 });
    fs.writeFileSync(path.join(r.dir, 'src', 'c.ts'), code(3, 'c')); git('add', '.'); git('commit', '-qm', 'later pass-1 commit');
    const rangeBase = git('rev-parse', 'HEAD').stdout.trim();
    fs.writeFileSync(path.join(r.dir, 'test', 'a.test.ts'), "test('x', () => {});\n");
    fs.writeFileSync(path.join(r.dir, 'src', 'y.ts'), code(1, 'y'));
    git('add', '.'); git('commit', '-qm', 'fix: un-skip');
    expect(run(r, [...full1, '--range-base', rangeBase]).stdout).toMatch(/^NEXT: full \(a blocking finding was fixed and pass 1 ran at full depth/m);
  }, 30_000);
  test('--depth-floor full opts out of the scoped pass', () => {
    const { r, rangeBase } = fixed(10);
    expect(run(r, [...pass2, '--range-base', rangeBase, '--depth-floor', 'full']).stdout).toMatch(/^NEXT: full \(a blocking finding was fixed and the diff is at full depth/m);
  });
});

// Value: protects=the stop after an edit that followed the read-only final review names the exact command that records the
//   owner's ship-with-the-note ruling, with the edited paths and the stop head (GST-3775, GBRA-795); fails_when=the stop
//   says "ship with it as a ruled note" and names no command finish reads; seam=bin/gstack-review-plan --post-review
describe('gstack-review-plan --post-review stop names the edit ruling (GST-3775)', () => {
  test('a fix after the read-only final review prints gstack-approvals rule --finding edit:<path> at the stop head', () => {
    const r = repo({ 'src/a.ts': 'export const a = 1;\n', 'src/gone.ts': 'export const g = 0;\n', 'src/old b.ts': 'export const s = 0;\n' });
    const git = (...a: string[]) => spawnSync('git', a, { cwd: r.dir, encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    const passHead = git('rev-parse', 'HEAD');
    fs.rmSync(path.join(r.dir, 'src/gone.ts')); fs.rmSync(path.join(r.dir, 'src/old b.ts'));
    const odd = "src/q'$(id)`;x|y.ts";
    fs.appendFileSync(path.join(r.dir, 'src/a.ts'), 'export const b = 2;\n'); fs.writeFileSync(path.join(r.dir, 'src/a b.ts'), 'export const c = 3;\n');
    fs.writeFileSync(path.join(r.dir, odd), 'export const d = 4;\n');
    git('add', '.'); git('commit', '-qm', 'edit after the final review');
    const head = git('rev-parse', 'HEAD');
    const p = run(r, ['--pass', '3', '--last', 'full', '--range-base', passHead, '--post-review']);
    expect(p.status, p.stderr).toBe(0);
    expect(p.stdout).toContain("a fix followed the read-only final review: the lane's Captain decides (R51)");
    expect(p.stdout).toContain(`record that ruling once per changed path, a deleted path too and both paths of a rename (each path shell-quoted; the owner-ref is the relay this open /gstack-ship run needs): gstack-approvals rule --finding 'edit:src/a.ts' --head ${head} --reason '<why`);
    expect(p.stdout).toContain("'src/a b.ts', 'src/old b.ts' cannot be ruled (a finding holds no whitespace), so a change there keeps the fix and runs /gstack-ship again");
    expect(p.stdout).not.toContain('a deletion (');
    const findings = [...p.stdout.split('\n').find(l => l.startsWith('NEXT: '))!.matchAll(/gstack-approvals rule --finding ('(?:[^']|'\\'')*') --head /g)].map(m => m[1]!);
    expect(findings).toHaveLength(3);
    const parsed = spawnSync('sh', ['-c', `printf '%s\\n' ${findings.join(' ')}`], { cwd: r.dir, encoding: 'utf8', timeout: 10_000 });
    expect(parsed.stdout).toBe(`edit:src/a.ts\nedit:src/gone.ts\nedit:${odd}\n`);
    expect(run(r, ['--pass', '3', '--last', 'full', '--range-base', passHead, '--fixed-below']).stdout).not.toContain('--finding edit:');
  }, 30_000);
});

// Value: protects=an owner's edit:<path> ruling on an edit after the read-only final review is honoured by the plan as finish
//   honours it, so the ruled edit ships as a note and only the targeted reader receipt write asks for, or nothing, follows;
//   fails_when=the plan still counts the ruled range as a fix (FIX_RANGE runtime_lines>0, NEXT: stop or voices, GST-3814 on
//   #4819), or a ruling clears a path it does not name or bytes edited after it; seam=bin/gstack-review-plan --range-base reading
//   the approval record
describe('gstack-review-plan honours edit rulings in the fix range (GST-3814)', () => {
  const env = (r: { state: string }) => { const e: NodeJS.ProcessEnv = { ...process.env, GSTACK_STATE_ROOT: r.state, GSTACK_APPROVALS_MIRROR: '0' }; delete e.GSTACK_APPROVALS_DIR; return e; };
  const plan = (r: { dir: string; state: string }, args: string[]) => spawnSync(BIN, ['--base', 'main', '--gate-tagged', '0', ...args], { cwd: r.dir, encoding: 'utf8', timeout: 60_000, env: env(r) });
  const rule = (r: { dir: string; state: string }, file: string, head: string) => spawnSync(path.join(path.dirname(BIN), 'gstack-approvals'), ['rule', '--finding', `edit:${file}`, '--head', head, '--reason', 'the docs-audit rename after the final review ships as a disclosed note', '--words', 'ship it with the note', '--by', 'GStack Minder (GSTA-36)'], { cwd: r.dir, encoding: 'utf8', timeout: 60_000, env: env(r) });
  const after = ['--pass', '3', '--last', 'full', '--fixed-below'];
  function edited(files: Record<string, string>, message = 'docs audit edit after the final review') {
    const r = repo({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 1;\n' });
    const git = (...a: string[]) => spawnSync('git', a, { cwd: r.dir, encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    const passHead = git('rev-parse', 'HEAD');
    for (const [p, text] of Object.entries(files)) fs.appendFileSync(path.join(r.dir, p), text);
    git('add', '.'); git('commit', '-qm', message);
    return { r, git, passHead, head: git('rev-parse', 'HEAD') };
  }
  test('every path ruled at the head: the range plans as no fix and the stop is gone', () => {
    const { r, passHead, head } = edited({ 'src/a.ts': 'export const c = 3;\n' });
    expect(plan(r, [...after, '--range-base', passHead]).stdout).toMatch(/^NEXT: stop \(a fix followed the read-only final review/m);
    expect(rule(r, 'src/a.ts', head).status).toBe(0);
    const p = plan(r, [...after, '--range-base', passHead]);
    expect(p.status, p.stderr).toBe(0);
    expect(p.stdout).toMatch(new RegExp(`^RULED_EDIT: src/a\\.ts \\(ruled at ${head.slice(0, 12)} by GStack Minder \\(GSTA-36\\), approval a-[0-9a-f]{12}\\)$`, 'm'));
    expect(p.stdout).toContain(`FIX_RANGE: runtime_lines=0 base=${passHead} ruled=1`);
    expect(p.stdout).toMatch(/^NEXT: done \(every edit since --range-base is ruled a note \(RULED_EDIT\)/m);
    expect(p.stdout).not.toContain("Captain decides");
    expect(JSON.parse(plan(r, [...after, '--range-base', passHead, '--json']).stdout).fix_range).toMatchObject({ runtime_lines: 0, ruled: ['src/a.ts'] });
  }, 60_000);
  test('every path ruled on a targeted-class diff: the one targeted reader reads HEAD, since no record covers the ruled bytes', () => {
    const { r, passHead, head } = edited({ 'src/a.ts': 'export const c = 3;\n' });
    expect(rule(r, 'src/a.ts', head).status).toBe(0);
    const before = spawnSync(BIN, ['--base', 'main', '--gate-tagged', '1', ...after, '--range-base', passHead], { cwd: r.dir, encoding: 'utf8', timeout: 60_000, env: env(r) });
    expect(before.stdout).toMatch(/^NEXT: voices \(every edit since --range-base is ruled a note .*Step 11's voices \(adversarial, outside, targeted\) run before the loop is done/m);
    expect(before.stdout).toMatch(/^DISPATCH: targeted targeted /m);
    const p = spawnSync(BIN, ['--base', 'main', '--gate-tagged', '1', ...after, '--adversarial-ran', '--range-base', passHead], { cwd: r.dir, encoding: 'utf8', timeout: 60_000, env: env(r) });
    expect(p.stdout).toContain('TARGETED: classes=gate');
    expect(p.stdout).toMatch(/^NEXT: targeted \(the loop is done and every edit since --range-base is ruled a note, but no targeted record covers the ruled bytes: one targeted reader reads HEAD/m);
    expect(p.stdout).toMatch(/^DISPATCH: targeted targeted /m);
  }, 60_000);
  test('a gate finding no file ruling covers (a CI skip marker in the commit message) keeps the stop', () => {
    const { r, passHead, head } = edited({ 'src/a.ts': 'export const c = 3;\n' }, 'docs audit edit [skip ci]');
    expect(rule(r, 'src/a.ts', head).status).toBe(0);
    const p = plan(r, [...after, '--range-base', passHead]);
    expect(p.stdout).toContain('RULED_EDIT: src/a.ts');
    expect(p.stdout).toMatch(/^NEXT: stop \(a fix followed the read-only final review/m);
  }, 60_000);
  test('a path with no ruling, or edited again after its ruling, still stops', () => {
    const partial = edited({ 'src/a.ts': 'export const c = 3;\n', 'src/b.ts': 'export const d = 4;\n' });
    expect(rule(partial.r, 'src/a.ts', partial.head).status).toBe(0);
    const p = plan(partial.r, [...after, '--range-base', partial.passHead]);
    expect(p.stdout).toMatch(/^NEXT: stop \(a fix followed the read-only final review/m);
    expect(p.stdout).toContain('RULED_EDIT: src/a.ts');
    const later = edited({ 'src/a.ts': 'export const c = 3;\n' });
    expect(rule(later.r, 'src/a.ts', later.head).status).toBe(0);
    fs.appendFileSync(path.join(later.r.dir, 'src/a.ts'), 'export const e = 5;\n'); later.git('commit', '-qam', 'edit it again');
    const q = plan(later.r, [...after, '--range-base', later.passHead]);
    expect(q.stdout).toMatch(/^NEXT: stop \(a fix followed the read-only final review/m);
    expect(q.stdout).toContain('RULED_EDIT_REFUSED: src/a.ts (');
    expect(q.stdout).not.toMatch(/^RULED_EDIT: /m);
  }, 60_000);
});

// Value: protects=--pass counts the full passes this /ship run already finished, and a value the run's own review log contradicts is refused
//   before it plans; fails_when=--pass 2 after one logged pass plans the read-only final review and spends round 2 (GSTA-891);
//   seam=gstack-review-plan with an open run record and this branch's review log in the state root; no_claim=runs with no open record
describe('gstack-review-plan: --pass is the finished pass count', () => {
  const code = Array.from({ length: 80 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
  const open = (r: { dir: string; state: string }, passes: number[]) => {
    const git = (...a: string[]) => spawnSync('git', a, { cwd: r.dir, encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    const started = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(path.resolve(r.dir, git('rev-parse', '--git-path', 'gstack-ship-run')), JSON.stringify({ v: 1, run: 'ship-test', state: 'open', head: git('rev-parse', 'HEAD'), started_at: started, beat_at: started }));
    const slug = spawnSync(path.join(import.meta.dir, '..', 'bin', 'gstack-slug'), ['--get', 'REPO_SLUG'], { cwd: r.dir, encoding: 'utf8', timeout: 10_000, env: { ...process.env, GSTACK_STATE_ROOT: r.state } }).stdout.trim();
    const dir = path.join(r.state, 'projects', slug);
    fs.mkdirSync(dir, { recursive: true });
    const old = { skill: 'review', via: 'ship', pass: 1, timestamp: new Date(Date.now() - 3_600_000).toISOString() };
    fs.writeFileSync(path.join(dir, 'feat-reviews.jsonl'), [old, ...passes.map(pass => ({ skill: 'review', via: 'ship', pass, commit_full: `head${pass}`, timestamp: new Date().toISOString() }))].map(row => JSON.stringify(row) + '\n').join(''));
  };

  test('the help says --pass is the passes already finished, not the next pass number', () => {
    const help = spawnSync(BIN, ['--help'], { encoding: 'utf8', timeout: 10_000 }).stdout;
    expect(help).toMatch(/--pass <n>\s+full review passes this \/ship run already finished/);
    expect(help).toContain('not the number of the pass about to run');
  });

  test('the plan prints the finished count and the --pass to give after the next pass', () => {
    const r = repo({ 'src/a.ts': code });
    expect(run(r, []).stdout).toContain('PASS_COUNT: finished=0 next_pass=1 (after pass 1 finishes, plan again with --pass 1 --last full)');
    expect(run(r, ['--pass', '1', '--last', 'full', '--fixed-blocking']).stdout).toContain('PASS_COUNT: finished=1 next_pass=2 (after pass 2 finishes, plan again with --pass 2 --last full)');
  });

  test('inside an open /ship run, --pass must match the passes its review log holds', () => {
    const r = repo({ 'src/a.ts': code });
    open(r, [1]);
    const wrong = run(r, ['--pass', '2', '--last', 'full', '--fixed-blocking']);
    expect(wrong.status).toBe(2);
    expect(wrong.stderr).toContain('--pass 2 says 2 full passes finished, but the review log holds 1 for /ship run ship-test');
    expect(wrong.stderr).toContain('rerun with --pass 1');
    expect(wrong.stdout).toBe('');
    const right = run(r, ['--pass', '1', '--last', 'full', '--fixed-blocking']);
    expect(right.status).toBe(0);
    expect(right.stdout).toMatch(/^NEXT: full /m);
    const omitted = run(r, []);
    expect(omitted.status).toBe(0);
    expect(omitted.stdout).toMatch(/^REVIEW_PLAN: class=code pass=2 next=full /m);
    expect(omitted.stdout).toContain('PASS_COUNT: finished=1 next_pass=2 (after pass 2 finishes, plan again with --pass 2 --last full)');
    expect(omitted.stdout).not.toContain('PASS_COUNT: finished=0 next_pass=1');
    const explicitZero = run(r, ['--pass', '0']);
    expect(explicitZero.status).toBe(2);
    expect(explicitZero.stderr).toContain('--pass 0 says 0 full passes finished, but the review log holds 1');
    expect(explicitZero.stderr).toContain('rerun with --pass 1');
    open(r, [1, 2, 2]);
    expect(run(r, ['--pass', '2', '--last', 'full']).status).toBe(0);
    expect(run(r, ['--pass', '1', '--last', 'full', '--fixed-blocking']).stderr).toContain('the review log holds 2');
  });

  test('omitting --pass after pass 1 aligns plan pass and PASS_COUNT with branch round ledger and refuses stale --pass p1 before round consumption (#5438)', () => {
    const r = repo({ 'src/a.ts': code });
    const git = (...a: string[]) => spawnSync('git', a, { cwd: r.dir, encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    const head1 = git('rev-parse', 'HEAD');
    open(r, [1]);
    // Write a realistic pass-1 review row at head1 and advance HEAD with a fix commit
    const slug = spawnSync(path.join(import.meta.dir, '..', 'bin', 'gstack-slug'), ['--get', 'REPO_SLUG'], { cwd: r.dir, encoding: 'utf8', timeout: 10_000, env: { ...process.env, GSTACK_STATE_ROOT: r.state } }).stdout.trim();
    const stateDir = path.join(r.state, 'projects', slug);
    fs.writeFileSync(path.join(stateDir, 'feat-reviews.jsonl'), JSON.stringify({
      skill: 'review',
      via: 'ship',
      pass: 1,
      status: 'issues_found',
      commit: head1.slice(0, 7),
      commit_full: head1,
      timestamp: new Date().toISOString(),
    }) + '\n');
    fs.appendFileSync(path.join(r.dir, 'src/a.ts'), 'export const fix = 1;\n');
    git('add', '.'); git('commit', '-qm', 'fix: pass 1 finding');

    // Under both convergence (default) and fixed2 opt-out, omitting --pass aligns to finished=1 / next_pass=2
    for (const extraEnv of [{}, { GSTACK_REVIEW_CAP_MODE: 'fixed2' }]) {
      const planOut = spawnSync(BIN, ['--base', 'main', '--gate-tagged', '0'], {
        cwd: r.dir,
        encoding: 'utf8',
        timeout: 60_000,
        env: { ...process.env, GSTACK_STATE_ROOT: r.state, ...extraEnv },
      });
      expect(planOut.status, planOut.stderr).toBe(0);
      expect(planOut.stdout).toMatch(/^REVIEW_PLAN: class=code pass=2 next=full /m);
      expect(planOut.stdout).not.toMatch(/^REVIEW_PLAN: class=code pass=1 /m);
      expect(planOut.stdout).toContain('PASS_COUNT: finished=1 next_pass=2 (after pass 2 finishes, plan again with --pass 2 --last full)');
      expect(planOut.stdout).not.toContain('PASS_COUNT: finished=0 next_pass=1');

      const planJson = JSON.parse(spawnSync(BIN, ['--base', 'main', '--gate-tagged', '0', '--json'], {
        cwd: r.dir,
        encoding: 'utf8',
        timeout: 60_000,
        env: { ...process.env, GSTACK_STATE_ROOT: r.state, ...extraEnv },
      }).stdout);
      expect(planJson.pass).toBe(1);
    }

    // Calling gstack-review-dispatch pass with stale --pass p1 is refused before consuming a round
    const dispatchBin = path.join(import.meta.dir, '..', 'bin', 'gstack-review-dispatch');
    const fixed2Env = { ...process.env, GSTACK_STATE_ROOT: r.state, GSTACK_REVIEW_CAP_MODE: 'fixed2' };
    const roundsFile = branchRoundsPath(r.dir, fixed2Env).file;
    expect(fs.existsSync(roundsFile)).toBe(false);
    const outDir = path.join(r.dir, '.gstack', 'tmp', 'p1-stale');
    const stale = spawnSync(dispatchBin, ['pass', '--base', 'main', '--pass', 'p1', '--out', outDir, '--', '--gate-tagged', '0'], {
      cwd: r.dir,
      encoding: 'utf8',
      timeout: 60_000,
      env: fixed2Env,
    });
    expect(stale.status).toBe(2);
    expect(stale.stderr).toContain('--pass p1 does not match the plan\'s next pass p2');
    expect(stale.stderr).toContain('no review round consumed');
    expect(fs.existsSync(outDir)).toBe(false);
    expect(fs.existsSync(roundsFile)).toBe(false);
    expect(readBranchRoundSummary(r.dir, fixed2Env, { base: 'main' })?.rounds).toBe(1);

    // Too-high pass ID and p0 in an open run are also refused before round consumption
    const tooHighDir = path.join(r.dir, '.gstack', 'tmp', 'p3-high');
    const tooHigh = spawnSync(dispatchBin, ['pass', '--base', 'main', '--pass', 'p3', '--out', tooHighDir, '--', '--gate-tagged', '0'], {
      cwd: r.dir,
      encoding: 'utf8',
      timeout: 60_000,
      env: fixed2Env,
    });
    expect(tooHigh.status).toBe(2);
    expect(fs.existsSync(roundsFile)).toBe(false);

    const p0Open = spawnSync(dispatchBin, ['pass', '--base', 'main', '--pass', 'p0', '--out', path.join(r.dir, '.gstack', 'tmp', 'p0-open'), '--', '--gate-tagged', '0'], {
      cwd: r.dir,
      encoding: 'utf8',
      timeout: 60_000,
      env: fixed2Env,
    });
    expect(p0Open.status).toBe(2);
    expect(fs.existsSync(roundsFile)).toBe(false);

    // Passing the aligned --pass p2 succeeds cleanly and consumes round 2
    const okOutDir = path.join(r.dir, '.gstack', 'tmp', 'p2-ok');
    const aligned = spawnSync(dispatchBin, ['pass', '--base', 'main', '--pass', 'p2', '--out', okOutDir, '--', '--gate-tagged', '0'], {
      cwd: r.dir,
      encoding: 'utf8',
      timeout: 60_000,
      env: fixed2Env,
    });
    expect(aligned.status, aligned.stderr).toBe(0);
    expect(fs.existsSync(path.join(okOutDir, 'pass-manifest.json'))).toBe(true);
    expect(fs.existsSync(roundsFile)).toBe(true);
    expect(readBranchRoundSummary(r.dir, fixed2Env, { base: 'main' })?.rounds).toBe(2);
  }, 60_000);

  test('omitting --pass preserves Captain-authorized read-only-verify after 2 passes, outside-voice on numeric claims, and dispatch boundary rules', () => {
    const dispatchBin = path.join(import.meta.dir, '..', 'bin', 'gstack-review-dispatch');
    const approvalsBin = path.join(import.meta.dir, '..', 'bin', 'gstack-approvals');

    // 1. Light diff with numeric claims: omitting --pass after pass 1 still dispatches outside-voice
    const rNum = repo({ 'src/app.ts': 'export const x = 1;\n', 'README.md': '# Benchmarks\nLatency dropped 42% (from 120ms to 70ms).\n' });
    const gitNum = (...a: string[]) => spawnSync('git', a, { cwd: rNum.dir, encoding: 'utf8', timeout: 10_000 });
    const slugNum = spawnSync(path.join(import.meta.dir, '..', 'bin', 'gstack-slug'), ['--get', 'REPO_SLUG'], {
      cwd: rNum.dir, encoding: 'utf8', timeout: 10_000, env: { ...process.env, GSTACK_STATE_ROOT: rNum.state },
    }).stdout.trim();
    const stateNum = path.join(rNum.state, 'projects', slugNum);
    const h1 = gitNum('rev-parse', 'HEAD').stdout.trim();
    open(rNum, [1]);
    fs.writeFileSync(path.join(stateNum, 'feat-reviews.jsonl'), JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, status: 'issues_found', commit: h1.slice(0, 7), commit_full: h1, timestamp: new Date().toISOString(),
    }) + '\n');
    fs.writeFileSync(path.join(rNum.dir, 'src/app.ts'), 'export const x = 2;\n');
    gitNum('add', '.'); gitNum('commit', '-qm', 'fix: pass 1');
    const numPlan = spawnSync(BIN, ['--base', 'main', '--gate-tagged', '0'], {
      cwd: rNum.dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, GSTACK_STATE_ROOT: rNum.state },
    });
    expect(numPlan.status, numPlan.stderr).toBe(0);
    expect(numPlan.stdout).toMatch(/^REVIEW_PLAN: class=code pass=2 next=full /m);
    expect(numPlan.stdout).toContain('full round 2 of 2, the last');
    expect(numPlan.stdout).toContain('DISPATCH: outside-voice');

    // Explicit --pass 1 without --last full also preserves outside-voice and aligned pass-2 reason
    const numPlanExplicit = spawnSync(BIN, ['--base', 'main', '--gate-tagged', '0', '--pass', '1'], {
      cwd: rNum.dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, GSTACK_STATE_ROOT: rNum.state },
    });
    expect(numPlanExplicit.status, numPlanExplicit.stderr).toBe(0);
    expect(numPlanExplicit.stdout).toMatch(/^NEXT: full \(pass 2 reviews/m);
    expect(numPlanExplicit.stdout).toContain('DISPATCH: outside-voice');

    // Zero / leading-zero / pass-0 forms are also refused after pass 1 before consuming a round
    for (const badId of ['0', '01', 'pass-0', 'pass0']) {
      const badDisp = spawnSync(dispatchBin, ['pass', '--base', 'main', '--pass', badId, '--out', path.join(rNum.dir, '.gstack', 'tmp', 'bad-' + badId), '--', '--gate-tagged', '0'], {
        cwd: rNum.dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, GSTACK_STATE_ROOT: rNum.state },
      });
      expect(badDisp.status, badId + ': ' + badDisp.stderr).toBe(2);
    }

    // Explicit --pass 1 (both with and without --last full) + --prior-rounds 1 --prior-full 1 after pass 1 enforces PR_ROUND_CAP (isolated repo so cap-refusal stop does not alter rNum)
    const rCap = repo({ 'src/c.ts': 'export const c = 1;\n' });
    const gitCap = (...a: string[]) => spawnSync('git', a, { cwd: rCap.dir, encoding: 'utf8', timeout: 10_000 });
    const slugCap = spawnSync(path.join(import.meta.dir, '..', 'bin', 'gstack-slug'), ['--get', 'REPO_SLUG'], {
      cwd: rCap.dir, encoding: 'utf8', timeout: 10_000, env: { ...process.env, GSTACK_STATE_ROOT: rCap.state },
    }).stdout.trim();
    const hCap1 = gitCap('rev-parse', 'HEAD').stdout.trim();
    open(rCap, [1]);
    fs.writeFileSync(path.join(rCap.state, 'projects', slugCap, 'feat-reviews.jsonl'), JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, status: 'issues_found', commit: hCap1.slice(0, 7), commit_full: hCap1, timestamp: new Date().toISOString(),
    }) + '\n');
    fs.writeFileSync(path.join(rCap.dir, 'src/c.ts'), 'export const c = 2;\n');
    gitCap('add', '.'); gitCap('commit', '-qm', 'fix: cap pass 1');
    const capEnv = { ...process.env, GSTACK_STATE_ROOT: rCap.state, GSTACK_REVIEW_CAP_MODE: 'fixed2' };
    const capNoLastPlan = JSON.parse(spawnSync(BIN, ['--base', 'main', '--gate-tagged', '0', '--pass', '1', '--prior-rounds', '1', '--prior-full', '1', '--json'], {
      cwd: rCap.dir, encoding: 'utf8', timeout: 60_000, env: capEnv,
    }).stdout);
    expect(capNoLastPlan.next.step).toBe('stop');
    expect(capNoLastPlan.next.reason).toContain('PR_ROUND_CAP');
    const capNoLastConvPlan = JSON.parse(spawnSync(BIN, ['--base', 'main', '--gate-tagged', '0', '--pass', '1', '--prior-rounds', '1', '--prior-full', '1', '--json'], {
      cwd: rCap.dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, GSTACK_STATE_ROOT: rCap.state },
    }).stdout);
    expect(capNoLastConvPlan.next.step).toBe('stop');
    expect(capNoLastConvPlan.next.reason).toContain('PR_ROUND_CAP');
    const capNoLastDispDir = path.join(rCap.dir, '.gstack', 'tmp', 'cap-nolast-blocked');
    const capNoLastDisp = spawnSync(dispatchBin, ['pass', '--base', 'main', '--pass', 'p2', '--out', capNoLastDispDir, '--', '--gate-tagged', '0', '--pass', '1', '--prior-rounds', '1', '--prior-full', '1'], {
      cwd: rCap.dir, encoding: 'utf8', timeout: 60_000, env: capEnv,
    });
    expect(capNoLastDisp.status).toBe(0);
    expect(capNoLastDisp.stdout).toContain('PASS: none');
    expect(fs.existsSync(path.join(capNoLastDispDir, 'pass-manifest.json'))).toBe(false);
    const capPlan = JSON.parse(spawnSync(BIN, ['--base', 'main', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--prior-rounds', '1', '--prior-full', '1', '--json'], {
      cwd: rCap.dir, encoding: 'utf8', timeout: 60_000, env: capEnv,
    }).stdout);
    expect(capPlan.branch_round_cap?.rounds).toBe(2);
    expect(capPlan.branch_round_cap?.blocked).toBe(true);
    const capDispDir = path.join(rCap.dir, '.gstack', 'tmp', 'cap-blocked');
    const capDisp = spawnSync(dispatchBin, ['pass', '--base', 'main', '--pass', 'p2', '--out', capDispDir, '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--prior-rounds', '1', '--prior-full', '1'], {
      cwd: rCap.dir, encoding: 'utf8', timeout: 60_000, env: capEnv,
    });
    expect(capDisp.status).toBe(3);
    expect(fs.existsSync(path.join(capDispDir, 'pass-manifest.json'))).toBe(false);

    // 2. After 2 logged passes with Captain read_only_review approval under fixed2, omitting --pass (and explicit --pass 2 without --last full) preserves read-only-verify
    const h2 = gitNum('rev-parse', 'HEAD').stdout.trim();
    fs.appendFileSync(path.join(stateNum, 'feat-reviews.jsonl'), JSON.stringify({
      skill: 'review', via: 'ship', pass: 2, status: 'issues_found', commit: h2.slice(0, 7), commit_full: h2, timestamp: new Date().toISOString(),
    }) + '\n');
    fs.writeFileSync(path.join(rNum.dir, 'src/app.ts'), 'export const x = 3;\n');
    gitNum('add', '.'); gitNum('commit', '-qm', 'fix: pass 2');
    const h3 = gitNum('rev-parse', 'HEAD').stdout.trim();
    const fixed2NumEnv = { ...process.env, GSTACK_STATE_ROOT: rNum.state, GSTACK_REVIEW_CAP_MODE: 'fixed2' };
    const auth = spawnSync(approvalsBin, ['add', '--ask', 'read-only verify', '--words', 'approve read-only', '--by', 'Captain', '--scope', `read_only_review ${h3}`, '--outcome', 'approved'], {
      cwd: rNum.dir, encoding: 'utf8', timeout: 30_000, env: fixed2NumEnv,
    });
    expect(auth.status, auth.stderr).toBe(0);
    const roPlan = JSON.parse(spawnSync(BIN, ['--base', 'main', '--gate-tagged', '0', '--json'], {
      cwd: rNum.dir, encoding: 'utf8', timeout: 60_000, env: fixed2NumEnv,
    }).stdout);
    expect(roPlan.next.readOnly).toBe(true);
    expect(roPlan.branch_round_cap?.mode).toBe('read-only-verify');
    expect(roPlan.branch_round_cap?.blocked).toBe(false);
    const roPlanExplicit = JSON.parse(spawnSync(BIN, ['--base', 'main', '--gate-tagged', '0', '--pass', '2', '--json'], {
      cwd: rNum.dir, encoding: 'utf8', timeout: 60_000, env: fixed2NumEnv,
    }).stdout);
    expect(roPlanExplicit.next.readOnly).toBe(true);
    expect(roPlanExplicit.branch_round_cap?.mode).toBe('read-only-verify');
    expect(roPlanExplicit.branch_round_cap?.blocked).toBe(false);

    // 3. Dispatch guard: standalone p0 succeeds at pass 0, standalone stale p1 fails when pass=1, and cumulativeNext (p2 with --prior-rounds 1) succeeds in a fresh open run
    const rDisp = repo({ 'src/a.ts': 'export const a = 1;\n' });
    const dispEnv = { ...process.env, GSTACK_STATE_ROOT: rDisp.state, GSTACK_REVIEW_CAP_MODE: 'fixed2' };
    const p0Standalone = spawnSync(dispatchBin, ['pass', '--base', 'main', '--pass', 'p0', '--out', path.join(rDisp.dir, '.gstack', 'tmp', 'p0-standalone'), '--', '--gate-tagged', '0'], {
      cwd: rDisp.dir, encoding: 'utf8', timeout: 60_000, env: dispEnv,
    });
    expect(p0Standalone.status, p0Standalone.stderr).toBe(0);

    const p1StaleStandalone = spawnSync(dispatchBin, ['pass', '--base', 'main', '--pass', 'p1', '--out', path.join(rDisp.dir, '.gstack', 'tmp', 'p1-stale-sa'), '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking'], {
      cwd: rDisp.dir, encoding: 'utf8', timeout: 60_000, env: dispEnv,
    });
    expect(p1StaleStandalone.status).toBe(2);

    const rCum = repo({ 'src/b.ts': 'export const b = 1;\n' });
    open(rCum, []);
    const cumEnv = { ...process.env, GSTACK_STATE_ROOT: rCum.state, GSTACK_REVIEW_CAP_MODE: 'fixed2' };
    const p2Cum = spawnSync(dispatchBin, ['pass', '--base', 'main', '--pass', 'p2', '--out', path.join(rCum.dir, '.gstack', 'tmp', 'p2-cum'), '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1'], {
      cwd: rCum.dir, encoding: 'utf8', timeout: 60_000, env: cumEnv,
    });
    expect(p2Cum.status, p2Cum.stderr).toBe(0);
  }, 120_000);
});

describe('gstack-review-plan: small non-security/non-gate bugfixes stay light without 4+ reviewer fan-out', () => {
  test('a <100L non-security/non-gate bugfix plans light (<=2 dispatches, 1 on pass 2 after adversarial, 1 under opt-in panel=risk), while a <100L gate/security fix escalates to full', () => {
    const smallFix = {
      'src/util.ts': 'export function add(a: number, b: number) {\n  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;\n  return a + b;\n}\n',
      'test/util.test.ts': "import { expect, test } from 'bun:test';\nimport { add } from '../src/util';\ntest('add', () => expect(add(1, 2)).toBe(3));\n",
      'changelog.d/fix-add.md': '- Fix NaN handling in add().\n',
    };
    const r = repo(smallFix);
    const pass1 = run(r, []);
    expect(pass1.status, pass1.stderr).toBe(0);
    expect(pass1.stdout).toMatch(/^REVIEW_DEPTH: light /m);
    expect(pass1.stdout).toMatch(/^REVIEW_PLAN: class=code pass=1 next=full dispatches=2 /m);
    expect(pass1.stdout).toContain('SKIP: outside-voice (code class, no numeric claims)');
    expect(pass1.stdout).toContain('SKIP: red-team (light depth, zero risk signals: the batched specialist carries the reliability checklist)');

    const pass2 = run(r, ['--pass', '1', '--last', 'full', '--fixed-below', '--pass1-depth', 'light', '--adversarial-ran']);
    expect(pass2.status, pass2.stderr).toBe(0);
    expect(pass2.stdout).toMatch(/^REVIEW_PLAN: class=code pass=2 next=full dispatches=2 /m);
    expect(pass2.stdout).not.toContain('DISPATCH: adversarial-native');
    expect(pass2.stdout).not.toContain('DISPATCH: outside-voice');

    const codeOnly = repo({ 'src/util.ts': smallFix['src/util.ts'], 'test/util.test.ts': smallFix['test/util.test.ts'] });
    const pass2CodeOnly = run(codeOnly, ['--pass', '1', '--last', 'full', '--fixed-below', '--pass1-depth', 'light', '--adversarial-ran']);
    expect(pass2CodeOnly.status, pass2CodeOnly.stderr).toBe(0);
    expect(pass2CodeOnly.stdout).toMatch(/^REVIEW_PLAN: class=code pass=2 next=full dispatches=1 /m);

    const leanRepo = repo(smallFix);
    const git = (...a: string[]) => spawnSync('git', a, { cwd: leanRepo.dir, encoding: 'utf8', timeout: 10_000 });
    git('checkout', '-q', 'main');
    fs.mkdirSync(path.join(leanRepo.dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(leanRepo.dir, '.gstack/ship-policy.json'), JSON.stringify({ review: { panel: 'risk' }, min_gstack_version: '1.109.1.0' }) + '\n');
    git('add', '.gstack/ship-policy.json');
    git('commit', '-qm', 'enable panel risk');
    git('checkout', '-q', 'feat');
    git('merge', '-q', '--no-edit', 'main');
    const leanPlan = run(leanRepo, []);
    expect(leanPlan.status, leanPlan.stderr).toBe(0);
    expect(leanPlan.stdout).toMatch(/^REVIEW_MODE: lean panel=risk /m);
    expect(leanPlan.stdout).toMatch(/^REVIEW_PLAN: class=code pass=1 next=full dispatches=1 /m);

    const secFix = repo({
      ...smallFix,
      'src/run.ts': "import { execSync } from 'node:child_process';\nexport const run = (cmd: string) => execSync(cmd, { encoding: 'utf8', timeout: 5000 });\n",
    });
    const fullPlan = run(secFix, []);
    expect(fullPlan.status, fullPlan.stderr).toBe(0);
    expect(fullPlan.stdout).toMatch(/^REVIEW_DEPTH: full .*risk:security/m);
    expect(fullPlan.stdout).toMatch(/^REVIEW_PLAN: class=code pass=1 next=full dispatches=[4-9]/m);
  }, 30_000);
});
