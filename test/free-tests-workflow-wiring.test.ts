/**
 * Static tripwire for .github/workflows/free-tests.yml — the Linux free-suite
 * lane. Pins the three properties that made the lane worth having:
 *
 *   1. It invokes the CANONICAL runner (bun run test:free), not a raw
 *      `bun test <dirs>` glob — the runner owns TEST_ROOTS and strict-output
 *      classification, so a truncated run can't report green.
 *   2. It is SECRETLESS: free tests make no API calls, and keeping keys out
 *      means fork PRs get real signal here. Any `secrets.` reference in the
 *      workflow is a regression.
 *   3. It triggers on `pull_request` (never `pull_request_target`, which
 *      would hand a fork PR the base repo's context).
 *
 * Same wiring-tripwire class as test/hermetic-wiring.test.ts.
 */

import { describe, test, expect } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawnSync } from 'node:child_process';
import {
  DEFAULT_WALL_TIMEOUT_MS, FLAKY_RETRY_CAP, MAX_CI_JOB_TIMEOUT_MINUTES, collectFreeTestFiles, createFreeCiPlan,
  loadFreeTestDurations, wallTimeoutForPackedShard, wallTimeoutForShard,
} from '../scripts/test-free-shards';
import { trustedRunner } from './helpers/trusted-runner';

const ROOT = path.resolve(import.meta.dir, '..');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'free-tests.yml');

describe('free-tests workflow wiring', () => {
  const source = fs.readFileSync(WORKFLOW, 'utf-8');

  test('workflow exists and invokes the canonical runner', () => {
    expect(source).toContain('bun run test:free');
    expect(source).not.toMatch(/run:\s*bun test\s/);
  });

  test('secretless: no secrets reach the free lane', () => {
    expect(source.match(/secrets\s*(?:\.|\[)\s*['"]?[A-Za-z0-9_-]*|toJSON\(\s*secrets\b/gi)).toBeNull();
    expect(source).not.toContain('ANTHROPIC_API_KEY');
    expect(source).not.toContain('OPENAI_API_KEY');
    expect(source).not.toContain('TRUNK_API_TOKEN');
  });

  // Value: protects=the shards' results aren't copied into artifacts nobody reads; fails_when=free-suite emits JUnit files again; seam=.github/workflows/free-tests.yml; no_claim=what test:health reads
  test('free-suite uploads no unused JUnit files', () => {
    const suite = (Bun.YAML.parse(source) as any).jobs['free-suite'];
    expect(suite.steps.find((step: any) => step.name === 'Run free suite').run).not.toContain('--junit-dir');
    expect(suite.steps.find((step: any) => step.with?.name?.startsWith('free-junit'))).toBeUndefined();
  });

  // Value: protects=permanent zero-span-uploader regression guard: prevents reintroducing the Trunk test-span uploader workflow, action, or organization token while leaving trunk-io/dynamic-ci learning-only observers untouched; fails_when=trunk-flaky-tests.yml returns or any workflow under .github/workflows references trunk-io/analytics-uploader or TRUNK_ORG_API_TOKEN; seam=.github/workflows/*.yml; no_claim=Trunk dashboard billing settings
  test('no workflow uploads test spans to Trunk (trunk-flaky-tests.yml removed, zero analytics-uploader or TRUNK_ORG_API_TOKEN references)', () => {
    const workflowsDir = path.resolve(import.meta.dir, '..', '.github', 'workflows');
    expect(fs.existsSync(path.join(workflowsDir, 'trunk-flaky-tests.yml'))).toBe(false);
    const workflowFiles = fs.readdirSync(workflowsDir).filter(file => /\.ya?ml$/i.test(file)).sort();
    expect(workflowFiles.length).toBeGreaterThan(0);
    for (const file of workflowFiles) {
      const content = fs.readFileSync(path.join(workflowsDir, file), 'utf-8');
      expect([file, /trunk-io\/analytics-uploader|TRUNK_ORG_API_TOKEN|trunk-flaky-tests/i.test(content)]).toEqual([file, false]);
    }
  });

  test('pull_request trigger, never pull_request_target', () => {
    expect(source).toContain('pull_request:');
    expect(source).not.toContain('pull_request_target');
  });

  test('every shard runs the plan it worked out itself, and the required job watches them all and verifies every receipt', () => {
    const workflow = Bun.YAML.parse(source) as any;
    const suite = workflow.jobs['free-suite'];
    const aggregate = workflow.jobs['free-tests'];
    for (const name of ['free-plan', 'later-shards', 'free-suite', 'free-tests']) {
      expect([name, workflow.jobs[name].steps.filter((step: any) => step.run?.includes('bash scripts/ci-free-plan.sh "$RUNNER_TEMP/free-plan.json"')).length]).toEqual([name, 1]);
    }
    expect(suite.strategy['fail-fast']).toBe(false);
    expect(suite.strategy['max-parallel']).toBe(41);
    expect(suite.steps.find((step: any) => step.name === 'Run free suite').run).toContain('--ci-run "$RUNNER_TEMP/free-plan.json"');
    expect(suite.steps.find((step: any) => step.name === 'Upload strict shard result').if).toBe('always()');
    expect(aggregate.if).toBe('always()');
    const watch = aggregate.steps.findIndex((step: any) => step.id === 'watch');
    const verify = aggregate.steps.findIndex((step: any) => step.run?.includes('--ci-verify "$RUNNER_TEMP/free-plan.json"'));
    expect(watch).toBeGreaterThan(0);
    expect(verify).toBeGreaterThan(watch);
    expect(aggregate.steps[watch]['continue-on-error']).toBeUndefined();
    const typecheck = workflow.jobs.typecheck.steps.map((step: any) => step.run).filter(Boolean);
    expect(typecheck).toEqual(expect.arrayContaining(['bun run typecheck', 'bun run typecheck:test']));
    expect(source).not.toContain('--quick');
  });

  // Value: protects=no planned shard is left without a machine and no machine without a shard; fails_when=the fixed shard list of a
  //   trusted or a fork run differs from the plan; why_new=the list was the plan job's output before; seam=free-suite's matrix
  test('the fixed shard lists are the shards of the real plan, and a size experiment brings its own', () => {
    const { env, jobs } = Bun.YAML.parse(source) as any;
    const expression = jobs['free-suite'].strategy.matrix.shard as string;
    const lists = [...expression.matchAll(/'(\[[\d,]+\])'/g)].map(match => JSON.parse(match[1]!) as number[]);
    const planned = (shards: string, k: string, later: string) => createFreeCiPlan(collectFreeTestFiles(), Number(shards), loadFreeTestDurations() ?? {}, 'wiring', Number(k), Number(env.FREE_SUITE_SETUP_SECONDS), true, { shards: Number(later) }).shards.map(shard => shard.shard);
    const whole = planned(env.FREE_SUITE_SHARDS, env.FREE_SUITE_JOBS, env.FREE_SUITE_LATER_SHARDS);
    expect(lists).toEqual([whole.slice(0, Number(env.FREE_SUITE_SHARDS)), planned(env.FREE_SUITE_FORK_SHARDS, env.FREE_SUITE_FORK_JOBS, '0')]);
    // The others come from later-shards, run the same steps under the same names, and are never more than GitHub runs for one job.
    expect(whole.length).toBeGreaterThan(Number(env.FREE_SUITE_SHARDS));
    const later = jobs['free-suite-later'];
    expect([later.name, later.steps, later.strategy]).toEqual([jobs['free-suite'].name, jobs['free-suite'].steps, { 'fail-fast': false, matrix: { shard: '${{ fromJSON(needs.later-shards.outputs.shards) }}' } }]);
    const trusted = trustedRunner().slice(4).split(" && 'ubicloud")[0];
    expect(expression).toBe(`\${{ fromJSON(needs.sizing.outputs.shards || ${trusted} && '${JSON.stringify(lists[0])}' || '${JSON.stringify(lists[1])}') }}`);
    expect(env.FREE_SUITE_FORK).toBe(`\${{ !${trusted} }}`);
  });

  test('zsh is installed so the bash+zsh portability arms run instead of skipping (#2669)', () => {
    const suite = (Bun.YAML.parse(source) as any).jobs['free-suite'];
    const apt = suite.steps.find((step: any) => step.name === 'Install Xvfb + X11 utilities + gate tools').run;
    expect(apt.split(/\s+/)).toContain('zsh');
    const ubicloud = fs.readFileSync(path.resolve(import.meta.dir, '..', 'scripts', 'ubicloud', 'setup-free-suite.sh'), 'utf-8');
    const ubicloudApt = ubicloud.match(/apt-get install(?:[^\n]*\\\n)*[^\n]*/)![0];
    expect(ubicloudApt.split(/\s+/)).toContain('zsh');
  });

  test('the aggregate summarizes every shard flake ledger before strict verification (W7a)', () => {
    const steps = (Bun.YAML.parse(source) as any).jobs['free-tests'].steps;
    const download = steps.findIndex((step: any) => step.with?.pattern === 'flake-ledger-*');
    const summary = steps.findIndex((step: any) => step.run?.includes('scripts/test-health-report.ts flake-summary "$RUNNER_TEMP/flake-ledgers" >> "$GITHUB_STEP_SUMMARY"'));
    const verify = steps.findIndex((step: any) => step.run?.includes('--ci-verify'));
    expect(steps[download].with.path).toBe('${{ runner.temp }}/flake-ledgers');
    expect(steps[download].with['merge-multiple']).toBeUndefined();
    expect(download).toBeLessThan(summary);
    expect(summary).toBeLessThan(verify);
  });

  test('the plan job runs the seed ratchet against the merge-base with full history', () => {
    const planner = (Bun.YAML.parse(source) as any).jobs['free-plan'];
    const checkout = planner.steps.find((step: any) => step.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.['fetch-depth']).toBe(0);
    const ratchet = planner.steps.find((step: any) => step.name?.startsWith('Seed growth ratchet'));
    expect(ratchet.run).toContain('GSTACK_FREE_SEED_BASE="$(git merge-base HEAD origin/main)"');
    expect(ratchet.run).toContain('test/free-seed-ratchet.test.ts');
  });

  test('flake telemetry stays wired: retry flag, single-writer ledger, unconditional artifact', () => {
    // WS1: a timing flake must not red the required lane, but every
    // flaky-pass must be recorded and uploaded — a green run is exactly when
    // the evidence matters. Removing any of these silently returns flakes to
    // either merge-blocking (flag off) or invisibility (ledger/artifact off).
    expect(source).toMatch(/GSTACK_FREE_RETRY_FLAKY:\s*"1"/);
    expect(source).toMatch(/GSTACK_FLAKE_LEDGER:\s*\$\{\{ runner\.temp \}\}\/flake-ledger\.jsonl/);
    expect(source).toContain('name: flake-ledger');
    expect(source).toMatch(/name: Upload flake ledger\s*\n\s*if: always\(\)/);
  });

  test.skipIf(!Bun.which('bash'))('a recovered retry retains its original detailed spool', () => {
    const steps = (Bun.YAML.parse(source) as any).jobs['free-suite'].steps;
    const probe = steps.find((step: any) => step.id === 'flake_spool');
    const upload = steps.find((step: any) => step.with?.name === 'free-test-shard-logs-${{ matrix.shard }}');
    expect(probe.if).toBe('always()');
    expect(upload.if).toBe("failure() || steps.flake_spool.outputs.present == 'true'");
    expect(upload.with.path).toBe('.context/free-test-logs/gstack-free-test-*.log');
    expect(upload.with['include-hidden-files']).toBe(true);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'free spool '));
    const output = path.join(directory, 'step-output');
    const ledger = path.join(directory, 'flake-ledger.jsonl');
    try {
      for (const contents of [null, '', '{"kind":"flaky-pass","file":"test/example.test.ts"}\n']) {
        if (contents !== null) fs.writeFileSync(ledger, contents);
        fs.writeFileSync(output, '');
        const result = spawnSync('bash', ['-e', '-c', probe.run], {
          // Git Bash accepts C:/... paths; native backslashes are not shell paths.
          env: { ...process.env, RUNNER_TEMP: directory.split(path.sep).join('/'),
            GITHUB_OUTPUT: output.split(path.sep).join('/') },
          encoding: 'utf8', timeout: 5000,
        });
        expect(result.status, result.stderr).toBe(0);
        expect(fs.readFileSync(output, 'utf8')).toBe(contents ? 'present=true\n' : '');
      }
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test('every Linux Playwright install has a version-keyed browser cache, 5-minute attempts and one retry of the install alone (run 39641712129)', () => {
    const jobs = (Bun.YAML.parse(source) as any).jobs;
    const installing = Object.keys(jobs).filter(name => jobs[name].steps.some((step: any) => step.run?.includes('playwright install --with-deps')));
    expect(installing.sort()).toEqual(['free-suite', 'free-suite-later']);
    for (const name of installing) {
      const steps = jobs[name].steps;
      const version = steps.findIndex((step: any) => step.id === 'playwright');
      const cache = steps.findIndex((step: any) => step.with?.path === '~/.cache/ms-playwright');
      const install = steps.findIndex((step: any) => step.id === 'playwright_install');
      const retry = steps.findIndex((step: any) => step.if === "steps.playwright_install.outcome == 'failure'");
      // Read from the lockfile, before anything is installed: bun installs exactly that version.
      const command = steps[version].run.replace(' >> "$GITHUB_OUTPUT"', '');
      const read = spawnSync('bash', ['-e', '-c', command], { cwd: path.resolve(import.meta.dir, '..'), encoding: 'utf8', timeout: 5000 });
      expect(read.stdout, name).toBe(`version=${require('playwright-core/package.json').version}\n`);
      expect(steps[cache].with.key, name).toBe('linux-playwright-chromium-${{ steps.playwright.outputs.version }}');
      expect(steps[cache].with['restore-keys'], name).toBeUndefined();
      expect(version, name).toBeLessThan(cache);
      expect(cache, name).toBeLessThan(install);
      expect(retry, name).toBe(install + 1);
      for (const [step, lockCmd] of [[steps[install], 'bash scripts/ci-apt-lock.sh wait'], [steps[retry], 'bash scripts/ci-apt-lock.sh reclaim-retry']] as const) {
        expect(step['timeout-minutes'], name).toBe(5);
        expect(step.run.trim().split('\n'), name).toEqual([
          'if [ "$SYSTEM_PACKAGES" = success ]; then npx playwright install chromium; exit; fi',
          lockCmd,
          'if [ "$SYSTEM_PACKAGES" = failure ]; then sudo dpkg --configure -a || true; sudo apt-get update; sudo apt-get install -f -y; fi',
          'npx playwright install --with-deps chromium',
        ]);
        expect(step.env, name).toEqual({
          SYSTEM_PACKAGES: '${{ steps.apt_offline.outcome }}',
          GSTACK_APT_STARTED_MARKER: '${{ runner.temp }}/gstack-playwright-apt-started',
        });
      }
      expect(steps[install]['continue-on-error'], name).toBe(true);
      const offline = steps.find((step: any) => step.id === 'apt_offline');
      const failOpen = [offline, steps[install]];
      expect(steps.filter((step: any) => step['continue-on-error']), name).toEqual(failOpen);
    }
  });

  test('system packages are cached per runner image and Playwright version, and apt waits for a killed attempt\'s lock (2026-11-19, run 44485949701)', () => {
    const jobs = (Bun.YAML.parse(source) as any).jobs;
    for (const name of ['free-suite']) {
      const steps = jobs[name].steps;
      const at = (pred: (step: any) => boolean) => steps.findIndex(pred);
      const config = at((step: any) => step.run?.includes('/etc/apt/apt.conf.d/90gstack-ci'));
      const base = at((step: any) => step.id === 'apt_base');
      const restore = at((step: any) => step.id === 'apt_cache');
      const offline = at((step: any) => step.id === 'apt_offline');
      const install = at((step: any) => step.id === 'playwright_install');
      const xvfb = at((step: any) => step.name === 'Install Xvfb + X11 utilities + gate tools');
      const keep = at((step: any) => step.id === 'apt_keep');
      const save = keep + 1;
      expect(steps[config].run, name).toContain('DPkg::Lock::Timeout "240";');
      expect(steps[config].run, name).toContain('Acquire::http::Timeout "30";');
      expect(steps[config].run, name).toContain('Acquire::https::Timeout "30";');
      expect(steps[config].run, name).toContain('Acquire::Retries "2";');
      expect(steps[config].run, name).toContain('APT::Keep-Downloaded-Packages "true";');
      expect(steps[base].run, name).toContain("dpkg-query -W -f='${binary:Package}=${Version}\\n' | sha256sum");
      expect(steps[restore].uses, name).toStartWith('actions/cache/restore@');
      expect(steps[base].env, name).toEqual({ PLAYWRIGHT_VERSION: '${{ steps.playwright.outputs.version }}' });
      expect(steps[base].run, name).toContain('echo "cache_key=linux-apt-debs-$(');
      expect(steps[base].run, name).toContain(')-playwright-$PLAYWRIGHT_VERSION" >> "$GITHUB_OUTPUT"');
      expect(steps[restore].with, name).toEqual({ path: '~/.cache/gstack-apt-debs', key: '${{ steps.apt_base.outputs.cache_key }}' });
      expect(steps[offline].if, name).toBe("steps.apt_cache.outputs.cache-hit == 'true'");
      expect(steps[offline].run.trim().split('\n'), name).toEqual([
        'GSTACK_APT_LOCK_FILES=/var/lib/dpkg/lock-frontend:/var/lib/dpkg/lock bash scripts/ci-apt-lock.sh wait',
        'sudo cp -a /var/lib/dpkg /dev/shm/dpkg',
        'sudo mount --bind /dev/shm/dpkg /var/lib/dpkg',
        'sudo dpkg -i --auto-deconfigure --force-unsafe-io "$HOME"/.cache/gstack-apt-debs/*.deb',
      ]);
      expect(steps[xvfb].env, name).toEqual({ SYSTEM_PACKAGES: '${{ steps.apt_offline.outcome }}' });
      expect(steps[keep].if, name).toBe("steps.apt_cache.outputs.cache-hit != 'true'");
      expect(steps[keep].run, name).toContain('cp /var/cache/apt/archives/*.deb ~/.cache/gstack-apt-debs/');
      expect(steps[save].uses, name).toStartWith('actions/cache/save@');
      expect(steps[save].if, name).toBe("steps.apt_keep.outputs.save == 'true'");
      expect(steps[save].with, name).toEqual({ path: '~/.cache/gstack-apt-debs', key: '${{ steps.apt_cache.outputs.cache-primary-key }}' });
      expect([config, base, restore, offline, install], name).toEqual([config, base, restore, offline, install].sort((a, b) => a - b));
      expect(config, name).toBeGreaterThan(-1);
      expect(xvfb, name).toBeGreaterThan(install);
      expect(keep, name).toBe(xvfb + 1);
    }
  });

  // behavior=a download that runs beside the other steps is finished before the first step that uses it; bug=a step read a cache
  //   that was still being unpacked; why_new=the setup steps ran one after the other before; seam=free-tests.yml's step order
  test('every setup step that runs beside the others is waited for before its result is used', () => {
    const jobs = (Bun.YAML.parse(source) as any).jobs;
    for (const name of ['free-suite']) {
      const steps = jobs[name].steps as any[];
      const waitFor = (id: string) => steps.findIndex(step => [step.wait].flat().includes(id));
      for (const [at, step] of steps.entries()) {
        if (!step.background || step.id === 'read_ahead') continue;
        const waited = waitFor(step.id);
        expect([name, step.id, waited > at]).toEqual([name, step.id, true]);
        for (const [use, other] of steps.entries()) {
          if (JSON.stringify(other).includes(`steps.${step.id}.`)) expect([name, step.id, other.name ?? other.uses, use > waited]).toEqual([name, step.id, other.name ?? other.uses, true]);
        }
      }
      const at = (key: string) => steps.findIndex(step => step.id === key || step.name === key);
      expect(waitFor('browser_cache'), name).toBeLessThan(at('playwright_install'));
      expect(waitFor('apt_offline'), name).toBeLessThan(at('playwright_install'));
      expect(at('Configure git identity (tests init temp repos)'), name).toBeLessThan(at('Run free suite'));
    }
  });

  test('free-suite restores linux-bun read-only on PRs and saves only on main push shard 1 to prevent cache eviction', () => {
    const steps = (Bun.YAML.parse(source) as any).jobs['free-suite'].steps;
    const restore = steps.findIndex((s: any) => s.id === 'bun_cache');
    const install = steps.findIndex((s: any) => s.name === 'Install dependencies');
    const save = steps.findIndex((s: any) => s.uses?.startsWith('actions/cache/save@') && s.with?.path === '~/.bun/install/cache');
    expect(restore).toBeGreaterThan(-1);
    expect(steps[restore].uses).toStartWith('actions/cache/restore@');
    expect(steps[restore].with.path).toBe('~/.bun/install/cache');
    expect(steps[restore].with.key).toBe("linux-bun-${{ hashFiles('bun.lock') }}");
    expect(steps[restore].background).toBe(true);
    expect(steps[install - 1]).toEqual({ wait: 'bun_cache' });
    expect(save).toBe(install + 1);
    expect(steps[save].if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/main' && steps.bun_cache.outputs.cache-hit != 'true' && matrix.shard == 1");
    expect(steps[save].with.key).toBe('${{ steps.bun_cache.outputs.cache-primary-key }}');
  });

  test.skipIf(process.platform !== 'linux' || !Bun.which('bash'))('cached system packages skip apt-get install only when offline dpkg succeeded and every package and binary is verified', () => {
    const jobs = (Bun.YAML.parse(source) as any).jobs;
    const step = jobs['free-suite'].steps.find((s: any) => s.name === 'Install Xvfb + X11 utilities + gate tools');
    const bashPath = Bun.which('bash')!;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xvfb-guard-'));
    try {
      const bin = path.join(dir, 'bin');
      fs.mkdirSync(bin);
      fs.mkdirSync(path.join(dir, 'scripts'));
      const logFile = path.join(dir, 'calls.log');
      const requiredBins = ['xvfb-run', 'xdpyinfo', 'pdftotext', 'pdffonts', 'pdftoppm', 'zsh'];
      fs.writeFileSync(path.join(dir, 'scripts', 'ci-apt-lock.sh'), `#!/bin/sh\nprintf 'lock:%s\n' "$*" >> "${logFile}"\nexit 0\n`, { mode: 0o755 });
      const makeStubs = (omitBin?: string) => {
        for (const f of fs.readdirSync(bin)) fs.rmSync(path.join(bin, f));
        fs.symlinkSync(bashPath, path.join(bin, 'bash'));
        for (const b of requiredBins) {
          if (b === omitBin) continue;
          fs.writeFileSync(path.join(bin, b), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        }
        fs.writeFileSync(path.join(bin, 'sudo'), `#!/bin/sh\nprintf 'sudo:%s\n' "$*" >> "${logFile}"\nexit \${SUDO_EXIT:-0}\n`, { mode: 0o755 });
        fs.writeFileSync(path.join(bin, 'dpkg-query'), `#!/bin/sh\npkg=""\nfor arg in "$@"; do pkg="$arg"; done\nif [ "$pkg" = "$ABSENT_PKG" ]; then exit 1; fi\nif [ "$pkg" = "$UNCONFIGURED_PKG" ]; then printf 'install ok unpacked'; exit 0; fi\nprintf 'install ok installed'\n`, { mode: 0o755 });
      };
      const runGuard = (envExtra: Record<string, string>, omitBin?: string) => {
        fs.rmSync(logFile, { force: true });
        makeStubs(omitBin);
        const res = spawnSync(bashPath, ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
          cwd: dir,
          env: { PATH: bin, ABSENT_PKG: '', UNCONFIGURED_PKG: '', SUDO_EXIT: '0', ...envExtra },
          encoding: 'utf8', timeout: 5000,
        });
        const calls = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean) : [];
        return { status: res.status, calls };
      };
      // Verified cache hit skips apt-get install completely.
      expect(runGuard({ SYSTEM_PACKAGES: 'success' })).toEqual({ status: 0, calls: [] });
      // Cache miss or failed offline dpkg runs apt-get install directly (playwright_install already updated apt lists).
      expect(runGuard({ SYSTEM_PACKAGES: 'skipped' })).toEqual({
        status: 0,
        calls: ['sudo:apt-get install -y --no-install-recommends xvfb x11-utils poppler-utils fonts-noto-color-emoji zsh'],
      });
      expect(runGuard({ SYSTEM_PACKAGES: 'failure' })).toEqual({
        status: 0,
        calls: ['sudo:apt-get install -y --no-install-recommends xvfb x11-utils poppler-utils fonts-noto-color-emoji zsh'],
      });
      // Unconfigured package or absent package (dpkg-query exit 1 under -eo pipefail) acquires lock, refreshes apt lists, and installs.
      const failClosedCases: Array<Record<string, string>> = [{ UNCONFIGURED_PKG: 'fonts-noto-color-emoji' }, { ABSENT_PKG: 'zsh' }];
      for (const extra of failClosedCases) {
        expect(runGuard({ SYSTEM_PACKAGES: 'success', ...extra })).toEqual({
          status: 0,
          calls: [
            'lock:wait',
            'sudo:apt-get update',
            'sudo:apt-get install -y --no-install-recommends xvfb x11-utils poppler-utils fonts-noto-color-emoji zsh',
          ],
        });
      }
      // Missing binary despite install ok installed passes --reinstall after lock wait and apt-get update.
      expect(runGuard({ SYSTEM_PACKAGES: 'success' }, 'xvfb-run')).toEqual({
        status: 0,
        calls: [
          'lock:wait',
          'sudo:apt-get update',
          'sudo:apt-get install -y --reinstall --no-install-recommends xvfb x11-utils poppler-utils fonts-noto-color-emoji zsh',
        ],
      });
      // Non-zero exit from sudo apt-get install propagates cleanly.
      expect(runGuard({ SYSTEM_PACKAGES: 'skipped', SUDO_EXIT: '100' }).status).toBe(100);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a failed offline package install is repaired inside each bounded online attempt, so the retry still runs (run 46017056376)', () => {
    const jobs = (Bun.YAML.parse(source) as any).jobs;
    for (const name of ['free-suite']) {
      const steps = jobs[name].steps;
      const offline = steps.findIndex((step: any) => step.id === 'apt_offline');
      const install = steps.findIndex((step: any) => step.id === 'playwright_install');
      expect(steps[install - 1], name).toEqual({ wait: ['browser_cache', 'apt_offline'] });
      expect(install, name).toBeGreaterThan(offline);
      for (const step of [steps[install], steps[install + 1]]) {
        const lines = step.run.trim().split('\n');
        expect(lines.findIndex((line: string) => line.includes('sudo apt-get install -f -y')), name).toBeLessThan(lines.indexOf('npx playwright install --with-deps chromium'));
      }
      expect(steps.filter((step: any) => /dpkg --configure|apt-get install -f/.test(step.run ?? '')).length, name).toBe(2);
    }
  });

  test.skipIf(process.platform !== 'linux' || !Bun.which('bash') || !Bun.which('fuser'))('ci-apt-lock waits on held locks and reclaims only attempt-1 apt-get holders of lists/lock (run 47257776808)', async () => {
    const script = path.resolve(import.meta.dir, '..', 'scripts', 'ci-apt-lock.sh');
    const sleepBin = Bun.which('sleep');
    const bashBin = Bun.which('bash');
    expect(sleepBin).toBeTruthy();
    expect(bashBin).toBeTruthy();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-apt-lock-'));
    const children: ReturnType<typeof Bun.spawn>[] = [];
    const waitForReady = async (readyFile: string, pid: number, expectedComm?: string) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (fs.existsSync(readyFile)) {
          if (!expectedComm) return;
          try {
            if (fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() === expectedComm) return;
          } catch {}
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`holder ${pid} did not reach ready state (${expectedComm ?? 'any'})`);
    };
    const readStderrUntil = async (proc: ReturnType<typeof Bun.spawn>, needle: string, timeoutMs = 5000) => {
      const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let buf = '';
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), Math.max(10, deadline - Date.now()))),
        ]);
        if (chunk.value) buf += decoder.decode(chunk.value, { stream: true });
        if (buf.includes(needle)) return { matched: true, buf, reader, decoder };
        if (chunk.done) break;
      }
      return { matched: false, buf, reader, decoder };
    };
    const drainStderr = async (reader: ReadableStreamDefaultReader<Uint8Array>, decoder: TextDecoder, prefix: string) => {
      let buf = prefix;
      while (true) {
        const { done, value } = await reader.read();
        if (value) buf += decoder.decode(value, { stream: true });
        if (done) break;
      }
      return buf + decoder.decode();
    };
    try {
      const listsLock = path.join(dir, 'lists-lock');
      const dpkgLock = path.join(dir, 'dpkg-lock');
      const marker = path.join(dir, 'attempt1-started');
      fs.writeFileSync(listsLock, '');
      fs.writeFileSync(dpkgLock, '');

      // Copy binaries under exact basenames so Linux sets /proc/<pid>/comm cleanly.
      const fakeApt = path.join(dir, 'apt-get');
      const fakeDpkg = path.join(dir, 'dpkg');
      fs.copyFileSync(sleepBin!, fakeApt);
      fs.copyFileSync(sleepBin!, fakeDpkg);
      fs.chmodSync(fakeApt, 0o755);
      fs.chmodSync(fakeDpkg, 0o755);

      const baseEnv = {
        ...process.env,
        GSTACK_APT_LOCK_FILES: `${listsLock}:${dpkgLock}`,
        GSTACK_APT_LISTS_LOCK: listsLock,
        GSTACK_APT_DPKG_LOCKS: dpkgLock,
        GSTACK_APT_STARTED_MARKER: marker,
        GSTACK_APT_LOCK_SUDO: '',
        GSTACK_APT_LOCK_POLL_SECS: '0.1',
        GSTACK_APT_LOCK_RECLAIM_SECS: '2',
      };

      // 1. wait blocks until a transient holder releases dpkgLock (handshake-driven, no timer race) and writes start marker.
      const ready1 = path.join(dir, 'ready-1');
      const release1 = path.join(dir, 'release-1');
      const released1 = path.join(dir, 'released-1');
      const transient = Bun.spawn(
        ['bash', '-c', 'exec 9>"$1"; : > "$2"; while [ ! -e "$3" ]; do sleep 0.05; done; : > "$4"; exec 9>&-', '_', dpkgLock, ready1, release1, released1],
        { stdio: ['ignore', 'ignore', 'ignore'] },
      );
      children.push(transient);
      await waitForReady(ready1, transient.pid);
      const waiter = Bun.spawn(['bash', script, 'wait'], {
        env: { ...baseEnv, GSTACK_APT_LOCK_WAIT_SECS: '10' },
        stdout: 'ignore',
        stderr: 'pipe',
      });
      children.push(waiter);
      const sawWait = await readStderrUntil(waiter, `waiting for ${dpkgLock}`, 5000);
      expect(sawWait.matched, sawWait.buf).toBe(true);
      fs.writeFileSync(release1, '');
      const waiterStderr = await drainStderr(sawWait.reader, sawWait.decoder, sawWait.buf);
      expect(await waiter.exited, waiterStderr).toBe(0);
      expect(fs.existsSync(released1)).toBe(true);
      expect(waiterStderr).toContain('apt/dpkg locks released');
      expect(fs.existsSync(marker)).toBe(true);
      expect(fs.readFileSync(marker, 'utf8').trim()).toMatch(/^\d+$/);
      await transient.exited;

      // 2. Without an attempt-1 marker (e.g. attempt 1 timed out inside wait), reclaim-retry NEVER kills apt-get.
      fs.rmSync(marker, { force: true });
      const ready2 = path.join(dir, 'ready-2');
      const unrelatedApt = Bun.spawn(
        ['bash', '-c', 'exec 9>"$1"; : > "$2"; exec "$3" 30', '_', listsLock, ready2, fakeApt],
        { stdio: ['ignore', 'ignore', 'ignore'] },
      );
      children.push(unrelatedApt);
      await waitForReady(ready2, unrelatedApt.pid, 'apt-get');
      const noMarker = spawnSync('bash', [script, 'reclaim-retry'], {
        env: { ...baseEnv, GSTACK_APT_LOCK_WAIT_SECS: '1' },
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(noMarker.status).toBe(1);
      expect(noMarker.stderr).toContain('skipping reclaim');
      expect(unrelatedApt.exitCode).toBeNull();

      // 3. With a marker written AFTER unrelatedApt started, reclaim-retry still spares that pre-existing apt-get.
      const stat2 = fs.readFileSync(`/proc/${unrelatedApt.pid}/stat`, 'utf8');
      const futureTicks = String(Number(stat2.slice(stat2.lastIndexOf(') ') + 2).trim().split(/\s+/)[19]) + 1000);
      fs.writeFileSync(marker, futureTicks + '\n');
      const preExisting = spawnSync('bash', [script, 'reclaim-retry'], {
        env: { ...baseEnv, GSTACK_APT_LOCK_WAIT_SECS: '1' },
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(preExisting.status).toBe(1);
      expect(preExisting.stderr).not.toContain('sending SIGTERM');
      expect(unrelatedApt.exitCode).toBeNull();
      unrelatedApt.kill('SIGKILL');
      await unrelatedApt.exited;

      // 4. reclaim-retry terminates a stuck apt-get started AFTER attempt 1 cleared wait and succeeds.
      const markOk = spawnSync('bash', [script, 'wait'], { env: { ...baseEnv, GSTACK_APT_LOCK_WAIT_SECS: '5' }, encoding: 'utf8', timeout: 10_000 });
      expect(markOk.status, markOk.stderr).toBe(0);
      const ready4 = path.join(dir, 'ready-4');
      const stuckApt = Bun.spawn(
        ['bash', '-c', 'exec 9>"$1"; : > "$2"; exec "$3" 30', '_', listsLock, ready4, fakeApt],
        { stdio: ['ignore', 'ignore', 'ignore'] },
      );
      children.push(stuckApt);
      await waitForReady(ready4, stuckApt.pid, 'apt-get');
      const reclaimed = spawnSync('bash', [script, 'reclaim-retry'], { env: { ...baseEnv, GSTACK_APT_LOCK_WAIT_SECS: '5' }, encoding: 'utf8', timeout: 10_000 });
      expect(reclaimed.status, reclaimed.stderr).toBe(0);
      expect(reclaimed.stderr).toContain('sending SIGTERM to stale apt holder');
      expect(await stuckApt.exited).not.toBe(0);

      // 5. reclaim-retry NEVER kills a non-apt process (e.g. dpkg) holding lists/lock; it waits and times out cleanly.
      expect(spawnSync('bash', [script, 'wait'], { env: { ...baseEnv, GSTACK_APT_LOCK_WAIT_SECS: '5' }, encoding: 'utf8', timeout: 10_000 }).status).toBe(0);
      const ready5 = path.join(dir, 'ready-5');
      const activeDpkg = Bun.spawn(
        ['bash', '-c', 'exec 9>"$1"; : > "$2"; exec "$3" 30', '_', listsLock, ready5, fakeDpkg],
        { stdio: ['ignore', 'ignore', 'ignore'] },
      );
      children.push(activeDpkg);
      await waitForReady(ready5, activeDpkg.pid, 'dpkg');
      const refused = spawnSync('bash', [script, 'reclaim-retry'], { env: { ...baseEnv, GSTACK_APT_LOCK_WAIT_SECS: '1' }, encoding: 'utf8', timeout: 10_000 });
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain('timed out after 1s waiting for');
      expect(activeDpkg.exitCode).toBeNull();
      activeDpkg.kill('SIGKILL');
      await activeDpkg.exited;

      // 6. reclaim-retry escalates from SIGTERM to SIGKILL for the same snapshot apt-get when it ignores SIGTERM.
      expect(spawnSync('bash', [script, 'wait'], { env: { ...baseEnv, GSTACK_APT_LOCK_WAIT_SECS: '5' }, encoding: 'utf8', timeout: 10_000 }).status).toBe(0);
      const trapDir = path.join(dir, 'trap');
      fs.mkdirSync(trapDir);
      const fakeAptTrap = path.join(trapDir, 'apt-get');
      fs.copyFileSync(bashBin!, fakeAptTrap);
      fs.chmodSync(fakeAptTrap, 0o755);
      const ready6 = path.join(dir, 'ready-6');
      const stubbornApt = Bun.spawn(
        [fakeAptTrap, '-c', 'trap "" TERM; exec 9>"$1"; : > "$2"; while true; do sleep 1; done', 'apt-get', listsLock, ready6],
        { stdio: ['ignore', 'ignore', 'ignore'] },
      );
      children.push(stubbornApt);
      await waitForReady(ready6, stubbornApt.pid, 'apt-get');
      const killed = spawnSync('bash', [script, 'reclaim-retry'], {
        env: { ...baseEnv, GSTACK_APT_LOCK_RECLAIM_SECS: '1', GSTACK_APT_LOCK_WAIT_SECS: '5' },
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(killed.status, killed.stderr).toBe(0);
      expect(killed.stderr).toContain('sending SIGTERM to stale apt holder');
      expect(killed.stderr).toContain('sending SIGKILL to stale apt holder');
      expect(await stubbornApt.exited).not.toBe(0);

      // 7. Unknown mode exits 2 with usage.
      const badMode = spawnSync('bash', [script, 'unknown-mode'], { env: baseEnv, encoding: 'utf8', timeout: 5_000 });
      expect(badMode.status).toBe(2);
      expect(badMode.stderr).toContain('Usage:');
    } finally {
      for (const c of children) {
        if (c.exitCode === null) c.kill('SIGKILL');
        await c.exited;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('test jobs give PR and dispatch runs the local main that push runs get from checkout (#3237)', () => {
    const jobs = (Bun.YAML.parse(source) as any).jobs;
    for (const name of ['free-suite']) {
      const [, checkout, guard] = jobs[name].steps;
      expect(checkout.uses, name).toStartWith('actions/checkout@');
      expect(guard.if, name).toBe("github.ref != 'refs/heads/main'");
      expect(guard.run, name).toBe('git checkout -q -B main');
    }
  });

  test.skipIf(!Bun.which('bash'))('trusted shards run on ubicloud-standard-4 and every other one on ubuntu-24.04, and the plan script takes the matching size, checks overrides and keeps GITHUB_OUTPUT from the planner', () => {
    const workflow = Bun.YAML.parse(source) as any;
    const { env, jobs } = workflow;
    expect(env).toMatchObject({ FREE_SUITE_RUNNER: 'ubicloud-standard-4', FREE_SUITE_SHARDS: '26', FREE_SUITE_LATER_SHARDS: '36', FREE_SUITE_JOBS: '8', FREE_SUITE_FORK_SHARDS: '20', FREE_SUITE_FORK_JOBS: '4',
      FREE_SUITE_SHARDS_OVERRIDE: '${{ inputs.free_shards }}', FREE_SUITE_JOBS_OVERRIDE: '${{ inputs.free_jobs }}' });
    expect(workflow.on.workflow_dispatch.inputs.free_runner).toMatchObject({ type: 'string', default: '' });
    const small = ['reuse', 'docs-scope', 'docs-lane', 'sizing', 'free-plan', 'later-shards', 'typecheck', 'minimum-bun', 'free-tests'];
    expect(Object.keys(jobs).sort()).toEqual([...small, 'free-suite', 'free-suite-later', 'macos-named-regressions'].sort());
    for (const id of small) expect([id, jobs[id]['runs-on']]).toEqual([id, trustedRunner()]);
    expect(jobs['macos-named-regressions']['runs-on']).toBe('macos-latest');
    for (const id of ['free-suite', 'free-suite-later']) expect(jobs[id]['runs-on']).toBe(trustedRunner(env.FREE_SUITE_RUNNER).replace(`'${env.FREE_SUITE_RUNNER}'`, `(needs.sizing.outputs.runner || '${env.FREE_SUITE_RUNNER}')`));
    // Only a dispatch, which needs write access, can ask for another size.
    expect(jobs.sizing.if).toBe("github.event_name == 'workflow_dispatch' && (inputs.free_runner != '' || inputs.free_shards != '' || inputs.free_jobs != '')");

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'free plan '));
    const bin = path.join(directory, 'bin');
    fs.mkdirSync(bin);
    const shell = (p: string) => p.split(path.sep).join('/');
    const planner = (script: string) => fs.writeFileSync(path.join(bin, 'bun'), script, { mode: 0o755 });
    const recorder = '#!/bin/sh\nprintf "%s\\n" "$*" > "$RUNNER_TEMP/bun-args"\necho \'{"include":[{"shard":1,"timeout_minutes":9},{"shard":2,"timeout_minutes":9}]}\'\n';
    const numbers = Object.fromEntries(Object.entries(env as Record<string, string>).filter(([, value]) => !value.includes('${{')));
    const bash = (script: string[], over: Record<string, string>) => {
      const files = { output: path.join(directory, 'output'), summary: path.join(directory, 'summary'), args: path.join(directory, 'bun-args') };
      fs.writeFileSync(files.output, '');
      fs.writeFileSync(files.summary, '');
      fs.rmSync(files.args, { force: true });
      const r = spawnSync('bash', script, {
        cwd: ROOT, encoding: 'utf8', timeout: 5000,
        env: { PATH: `${shell(bin)}:${process.env.PATH}`, ...numbers, FREE_SUITE_FORK: 'false', RUNNER_TEMP: shell(directory), GITHUB_OUTPUT: shell(files.output), GITHUB_STEP_SUMMARY: shell(files.summary), ...over },
      });
      return { status: r.status, stdout: r.stdout, output: fs.readFileSync(files.output, 'utf8'), summary: fs.readFileSync(files.summary, 'utf8'), args: fs.existsSync(files.args) ? fs.readFileSync(files.args, 'utf8') : '' };
    };
    const plan = (over: Record<string, string>) => bash(['scripts/ci-free-plan.sh', shell(path.join(directory, 'free-plan.json'))], over);
    try {
      planner(recorder);
      expect(plan({}).args).toContain('--shards 26 --later-shards 36 --shard-jobs 8 --job-setup-seconds 300');
      expect(plan({ FREE_SUITE_SHARDS_OVERRIDE: '16', FREE_SUITE_JOBS_OVERRIDE: '3' }).args).toContain('--shards 16 --later-shards 36 --shard-jobs 3 ');
      // Anything but a plain false is a fork's run, and a fork's run takes no override.
      for (const fork of ['true', '', 'False']) expect([fork, plan({ FREE_SUITE_FORK: fork, FREE_SUITE_SHARDS_OVERRIDE: '16' }).args]).toEqual([fork, expect.stringContaining('--shards 20 --later-shards 0 --shard-jobs 4 ')]);
      for (const bad of <Record<string, string>[]>[{ FREE_SUITE_SHARDS_OVERRIDE: '0' }, { FREE_SUITE_SHARDS_OVERRIDE: '41' }, { FREE_SUITE_SHARDS_OVERRIDE: '16; true' },
        { FREE_SUITE_JOBS_OVERRIDE: '0' }, { FREE_SUITE_JOBS_OVERRIDE: '9' }, { FREE_SUITE_JOBS_OVERRIDE: '2; true' }, { FREE_SUITE_JOBS_OVERRIDE: '-1' }]) {
        const refused = plan(bad);
        expect([bad, refused.status, refused.args]).toEqual([bad, 1, '']);
      }
      const check = jobs.sizing.steps.find((step: any) => step.id === 'runner').run as string;
      for (const runner of ['ubuntu-24.04', 'ubicloud-standard-4', 'ubicloud-standard-16']) expect(bash(['-c', check], { RUNNER_OVERRIDE: runner }).output).toBe(`runner=${runner}\n`);
      expect(bash(['-c', check], { RUNNER_OVERRIDE: '' }).output).toBe('runner=ubicloud-standard-4\n');
      for (const runner of ['ubuntu-latest', 'ubicloud-standard-8 x']) expect([runner, bash(['-c', check], { RUNNER_OVERRIDE: runner })]).toEqual([runner, expect.objectContaining({ status: 1, output: '' })]);
      if (Bun.which('jq')) {
        const rest = jobs['later-shards'].steps.find((step: any) => step.id === 'later').run;
        expect(bash(['-c', rest], {}).output).toBe('shards=[]\n');
        expect(bash(['-c', rest], { FREE_SUITE_SHARDS_OVERRIDE: '1' }).output).toBe('shards=[2]\n');
        expect(bash(['-c', rest], { FREE_SUITE_SHARDS_OVERRIDE: '1', FREE_SUITE_FORK: 'true' }).output).toBe('shards=[]\n');
        const sized = bash(['-c', jobs.sizing.steps.find((step: any) => step.id === 'plan').run], { RUNNER: 'ubicloud-standard-4', FREE_SUITE_SHARDS_OVERRIDE: '16' });
        expect(sized).toMatchObject({ status: 0, output: 'shards=[1,2]\n', summary: expect.stringContaining('Runner-sizing experiment: 16 shards on ubicloud-standard-4 at 8') });
      }
      // An ordinary pull request asks for the record as of its push and leaves out what that allows; no record means everything runs,
      // and a record that can't be read stops the plan, because the other machines may have read it.
      const asks = (ends: string) => `#!/bin/sh\ncase "$*" in *free-reads.ts*) printf "%s\\n" "$*" >> "$RUNNER_TEMP/summary"; ${ends} ;; *) printf "%s\\n" "$*" > "$RUNNER_TEMP/bun-args"; echo \'{"include":[{"shard":1,"timeout_minutes":9}]}\' ;; esac\n`;
      const pull = { FREE_SUITE_LEAVE_OUT: 'true', FREE_SUITE_PUSHED_AT: '2027-01-02T10:00:00Z' };
      planner(asks('for last; do :; done; echo x > "$last"'));
      const left = plan(pull);
      expect([left.status, left.summary, left.args]).toEqual([0, expect.stringContaining('fetch --before 2027-01-02T10:00:00Z --out'), expect.stringContaining('--passed-before')]);
      for (const over of <Record<string, string>[]>[{ FREE_SUITE_FORK: 'true' }, { FREE_SUITE_LEAVE_OUT: 'false' }]) expect([over, plan({ ...pull, ...over })]).toEqual([over, expect.objectContaining({ status: 0, summary: '', args: expect.not.stringContaining('--passed-before') })]);
      planner(asks('exit 0'));
      expect(plan(pull)).toMatchObject({ status: 0, args: expect.not.stringContaining('--passed-before') });
      planner(asks('exit 1'));
      expect(plan(pull)).toMatchObject({ args: '', stdout: '' });
      expect(plan(pull).status).not.toBe(0);
      planner('#!/bin/sh\nif [ -n "${GITHUB_OUTPUT:-}" ]; then echo "runner=ubicloud-standard-16" >> "$GITHUB_OUTPUT"; fi\nprintf \'{"include":[]}\\nrunner=ubicloud-standard-16\\n\'\n');
      expect(plan({})).toMatchObject({ status: 1, output: '', stdout: '' });
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test('every shard reports its peak memory and minimum free disk, even when the suite fails', () => {
    const steps = (Bun.YAML.parse(source) as any).jobs['free-suite'].steps;
    const start = steps.findIndex((step: any) => step.name === 'Start the memory and disk sampler');
    const suite = steps.findIndex((step: any) => step.name === 'Run free suite');
    const report = steps.findIndex((step: any) => step.name === 'Report peak memory and minimum free disk');
    expect(start).toBeGreaterThan(-1);
    expect(start).toBeLessThan(suite);
    expect(report).toBeGreaterThan(suite);
    expect(steps[report].if).toBe('always()');
    expect(steps[report].run).toContain('RESOURCES: peak_used_mib=');
  });

  test('least-privilege token: contents read-only, credentials not persisted', () => {
    // The job executes PR-controlled code (install lifecycle scripts + the
    // suite itself). A default-grant GITHUB_TOKEN persisted into .git/config
    // by checkout would hand that code whatever the repo default allows.
    expect(source).toMatch(/permissions:\s*\n\s*contents:\s*read/);
    expect(source).toMatch(/persist-credentials:\s*false/);
  });
  test('every free-suite job timeout covers its shard\'s runner wall, flaky retry and setup (#3850)', () => {
    // GitHub must never kill a free-suite job before the runner's own wall can
    // name the hung file and its flaky-retry pass can run: that kill uploads no
    // result and leaves red CI with no attribution. The job timeout therefore
    // follows the real plan for the committed duration seed and the live
    // FREE_SUITE_SHARDS / FREE_SUITE_JOBS, never a hand-picked number.
    const workflow = Bun.YAML.parse(source) as any;
    const setupSeconds = Number(workflow.env.FREE_SUITE_SETUP_SECONDS);
    expect(Number.isInteger(setupSeconds) && setupSeconds > 0).toBe(true);
    const plan = createFreeCiPlan(collectFreeTestFiles(), Number(workflow.env.FREE_SUITE_SHARDS),
      loadFreeTestDurations() ?? {}, 'wiring', Number(workflow.env.FREE_SUITE_JOBS), setupSeconds);
    const declared = workflow.jobs['free-suite']['timeout-minutes'];
    const short = plan.shards.flatMap(shard => {
      const neededMs = wallTimeoutForPackedShard(shard.predictedMs, DEFAULT_WALL_TIMEOUT_MS, shard.files.length)
        + wallTimeoutForShard(FLAKY_RETRY_CAP) + setupSeconds * 1000;
      const minutes = Number(declared);
      return minutes * 60_000 >= neededMs ? [] : [`shard ${shard.shard}: ${minutes} min < ${Math.ceil(neededMs / 1000)} s`];
    });
    expect(short).toEqual([]);
    // The planner refuses a shard that would need longer than this, so no later plan can outgrow it.
    expect(declared).toBe(MAX_CI_JOB_TIMEOUT_MINUTES);
  });
});
