/**
 * Static tripwire for .github/workflows/free-tests.yml — the Linux free-suite
 * lane. Pins the three properties that made the lane worth having:
 *
 *   1. It invokes the CANONICAL runner (bun run test:free), not a raw
 *      `bun test <dirs>` glob — the runner owns TEST_ROOTS and strict-output
 *      classification, so a truncated run can't report green.
 *   2. It is SECRETLESS where code runs: free tests make no API calls, and
 *      keeping keys out means fork PRs get real signal here. The one allowed
 *      `secrets.` reference is TRUNK_API_TOKEN in the learning-only
 *      trunk-dynamic-ci observer, which checks out and runs nothing of the
 *      PR's and no job depends on; any other reference is a regression.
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
  DEFAULT_WALL_TIMEOUT_MS, FLAKY_RETRY_CAP, ciPlanMatrix, collectFreeTestFiles, createFreeCiPlan,
  loadFreeTestDurations, wallTimeoutForPackedShard, wallTimeoutForShard,
} from '../scripts/test-free-shards';

const WORKFLOW = path.resolve(import.meta.dir, '..', '.github', 'workflows', 'free-tests.yml');

describe('free-tests workflow wiring', () => {
  const source = fs.readFileSync(WORKFLOW, 'utf-8');

  test('workflow exists and invokes the canonical runner', () => {
    expect(source).toContain('bun run test:free');
    expect(source).not.toMatch(/run:\s*bun test\s/);
  });

  test('secretless: no secrets reach the free lane', () => {
    const jobs = (Bun.YAML.parse(source) as any).jobs;
    expect(source.match(/secrets\s*(?:\.|\[)\s*['"]?[A-Za-z0-9_-]*|toJSON\(\s*secrets\b/gi)).toEqual(['secrets.TRUNK_API_TOKEN']);
    expect(jobs['trunk-dynamic-ci'].env).toEqual({ TRUNK_API_TOKEN: '${{ secrets.TRUNK_API_TOKEN }}' });
    expect(source).not.toContain('ANTHROPIC_API_KEY');
    expect(source).not.toContain('OPENAI_API_KEY');
  });

  // Value: protects=GST-1400's learning-only contract: Trunk Dynamic CI observes free-suite and macos-named-regressions on same-repository pull requests and can never skip, gate or fail anything; fails_when=a job needs or reads the observer, it re-exports outputs, checks out or runs PR code beside the token, gains token scopes, loses its fail-open settings, runs on forks or non-PR events, or the action is unpinned; seam=.github/workflows/free-tests.yml; no_claim=what Trunk recommends
  test('trunk-dynamic-ci is a learning-only observer: pinned, scope-less, fail-open, read by no job', () => {
    const jobs = (Bun.YAML.parse(source) as any).jobs;
    const trunk = jobs['trunk-dynamic-ci'];
    expect(trunk.if).toBe("github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository");
    expect(trunk.permissions).toEqual({});
    expect(trunk['continue-on-error']).toBe(true);
    expect(trunk['timeout-minutes']).toBe(5);
    expect(trunk.outputs).toBeUndefined();
    expect(trunk.needs).toBeUndefined();
    expect(trunk.steps).toHaveLength(1);
    const [step] = trunk.steps;
    expect(step.uses).toBe('trunk-io/dynamic-ci@4b18b7fc95c1ebbdb6474c7268a62030538be8ef');
    expect(step.run).toBeUndefined();
    expect(step.if).toBe("env.TRUNK_API_TOKEN != ''");
    expect(step['continue-on-error']).toBe(true);
    expect(step['timeout-minutes']).toBe(3);
    expect(step.env).toEqual({ TRUNK_DISABLE_TELEMETRY: 'true' });
    expect(step.with).toEqual({ token: '${{ env.TRUNK_API_TOKEN }}', 'job-keys': 'free-suite,macos-named-regressions', 'github-token': '', 'enable-annotation': 'true' });
    for (const key of step.with['job-keys'].split(',')) expect(jobs[key], key).toBeDefined();
    for (const name of Object.keys(jobs).filter(n => n !== 'trunk-dynamic-ci')) {
      expect([name, [jobs[name].needs ?? []].flat()]).not.toEqual([name, expect.arrayContaining(['trunk-dynamic-ci'])]);
      expect([name, JSON.stringify(jobs[name])]).not.toEqual([name, expect.stringMatching(/trunk|dynamic-ci/i)]);
    }
  });

  // Value: protects=quick-bun-default flake tracking stays wired without dead JUnit uploads; fails_when=quick-bun-default stops retrying flakes, stops uploading flake-ledger-quick, or resumes emitting unused JUnit artifacts; seam=.github/workflows/free-tests.yml; no_claim=what test:health reads
  test('quick-bun-default keeps flake ledger wired without unused JUnit uploads', () => {
    const jobs = (Bun.YAML.parse(source) as any).jobs;
    const suite = jobs['free-suite'];
    expect(suite.steps.find((step: any) => step.name === 'Run free suite').run).not.toContain('--junit-dir');
    expect(suite.steps.find((step: any) => step.with?.name?.startsWith('free-junit'))).toBeUndefined();
    const quick = jobs['quick-bun-default'].steps as any[];
    const quickRun = quick.findIndex(step => step.name === 'Run the quick free tier on the install-default Bun');
    expect(quick[quickRun].env).toEqual({ GSTACK_FREE_RETRY_FLAKY: '1', GSTACK_FLAKE_LEDGER: '${{ runner.temp }}/flake-ledger.jsonl' });
    expect(quick[quickRun].run).toBe('xvfb-run -a bun run test:quick');
    const quickLedger = quick.find(step => step.with?.name === 'flake-ledger-quick');
    expect(quick.indexOf(quickLedger)).toBeGreaterThan(quickRun);
    expect(quickLedger.if).toBe('always()');
    expect(quickLedger.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/);
    expect(quickLedger.with).toEqual({ name: 'flake-ledger-quick', path: '${{ runner.temp }}/flake-ledger.jsonl', 'if-no-files-found': 'ignore', 'retention-days': 90 });
    expect(quick.find(step => step.with?.name === 'quick-junit')).toBeUndefined();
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

  test('the isolated matrix consumes one plan and the required aggregate verifies all receipts', () => {
    const workflow = Bun.YAML.parse(source) as any;
    const planner = workflow.jobs['free-plan'];
    const suite = workflow.jobs['free-suite'];
    const aggregate = workflow.jobs['free-tests'];
    expect(planner.steps.find((step: any) => step.id === 'plan').run).toContain('--ci-plan');
    expect(suite.needs).toEqual(['free-plan', 'reuse', 'docs-scope']);
    expect(suite.strategy.matrix).toBe('${{ fromJSON(needs.free-plan.outputs.matrix) }}');
    expect(suite.strategy['fail-fast']).toBe(false);
    expect(suite.strategy['max-parallel']).toBe(20);
    expect(suite.steps.find((step: any) => step.name === 'Run free suite').run).toContain('--ci-run');
    expect(suite.steps.find((step: any) => step.name === 'Upload strict shard result').if).toBe('always()');
    expect(aggregate.if).toBe('always()');
    expect(aggregate.needs).toContain('free-suite');
    expect(aggregate.steps.some((step: any) => step.run?.includes('--ci-verify'))).toBe(true);
    expect(aggregate.needs).toContain('typecheck');
    const gate = aggregate.steps.find((step: any) => step.env?.TYPECHECK_RESULT);
    expect(gate.env.TYPECHECK_RESULT).toBe('${{ needs.typecheck.result }}');
    expect(gate.run).toContain('test "$TYPECHECK_RESULT" = success');
    const typecheck = workflow.jobs.typecheck.steps.map((step: any) => step.run).filter(Boolean);
    expect(typecheck).toEqual(expect.arrayContaining(['bun run typecheck', 'bun run typecheck:test']));
    expect(source).not.toContain('--quick');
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
    expect(installing.sort()).toEqual(['free-suite', 'quick-bun-default']);
    for (const name of installing) {
      const steps = jobs[name].steps;
      const version = steps.findIndex((step: any) => step.id === 'playwright');
      const cache = steps.findIndex((step: any) => step.with?.path === '~/.cache/ms-playwright');
      const install = steps.findIndex((step: any) => step.id === 'playwright_install');
      const retry = steps.findIndex((step: any) => step.if === "steps.playwright_install.outcome == 'failure'");
      expect(steps[version].run, name).toContain('require("playwright-core/package.json").version');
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
    for (const name of ['free-suite', 'quick-bun-default']) {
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

  test('free-suite restores linux-bun read-only on PRs and saves only on main push shard 1 to prevent cache eviction', () => {
    const steps = (Bun.YAML.parse(source) as any).jobs['free-suite'].steps;
    const restore = steps.findIndex((s: any) => s.id === 'bun_cache');
    const install = steps.findIndex((s: any) => s.name === 'Install dependencies');
    const save = steps.findIndex((s: any) => s.uses?.startsWith('actions/cache/save@') && s.with?.path === '~/.bun/install/cache');
    expect(restore).toBeGreaterThan(-1);
    expect(steps[restore].uses).toStartWith('actions/cache/restore@');
    expect(steps[restore].with.path).toBe('~/.bun/install/cache');
    expect(steps[restore].with.key).toBe("linux-bun-${{ hashFiles('bun.lock') }}");
    expect(install).toBe(restore + 1);
    expect(save).toBe(install + 1);
    expect(steps[save].if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/main' && steps.bun_cache.outputs.cache-hit != 'true' && matrix.shard == 1");
    expect(steps[save].with.key).toBe('${{ steps.bun_cache.outputs.cache-primary-key }}');
  });

  test.skipIf(process.platform !== 'linux' || !Bun.which('bash'))('cached system packages skip apt-get install only when offline dpkg succeeded and every package and binary is verified', () => {
    const jobs = (Bun.YAML.parse(source) as any).jobs;
    const step = jobs['free-suite'].steps.find((s: any) => s.name === 'Install Xvfb + X11 utilities + gate tools');
    const quickStep = jobs['quick-bun-default'].steps.find((s: any) => s.name === 'Install Xvfb + X11 utilities + gate tools');
    expect(step.run).toBe(quickStep.run);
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
    for (const name of ['free-suite', 'quick-bun-default']) {
      const steps = jobs[name].steps;
      const offline = steps.findIndex((step: any) => step.id === 'apt_offline');
      const install = steps.findIndex((step: any) => step.id === 'playwright_install');
      expect(install, name).toBe(offline + 1);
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
    for (const name of ['free-suite', 'quick-bun-default']) {
      const [checkout, guard] = jobs[name].steps;
      expect(checkout.uses, name).toStartWith('actions/checkout@');
      expect(guard.if, name).toBe("github.ref != 'refs/heads/main'");
      expect(guard.run, name).toBe('git checkout -q -B main');
    }
  });

  test.skipIf(!Bun.which('bash'))('free-plan routes trusted runs to ubicloud-standard-8, isolates fork-guard runner resolution before checkout, blocks GITHUB_OUTPUT injection, keeps lightweight jobs on ubuntu-24.04, and validates dispatch overrides', () => {
    const workflow = Bun.YAML.parse(source) as any;
    const planner = workflow.jobs['free-plan'];
    const runnerIdx = planner.steps.findIndex((step: any) => step.id === 'runner');
    const checkoutIdx = planner.steps.findIndex((step: any) => step.uses?.startsWith('actions/checkout@'));
    const planIdx = planner.steps.findIndex((step: any) => step.id === 'plan');
    const runnerStep = planner.steps[runnerIdx];
    const plan = planner.steps[planIdx];
    expect(runnerIdx).toBeGreaterThan(-1);
    expect(checkoutIdx).toBeGreaterThan(runnerIdx);
    expect(planIdx).toBeGreaterThan(checkoutIdx);
    expect(workflow.env.FREE_SUITE_RUNNER).toBe('ubicloud-standard-8');
    expect(workflow.env.FREE_SUITE_JOBS).toBe('4');
    expect(workflow.on.workflow_dispatch.inputs.free_runner).toMatchObject({ type: 'string', default: '' });
    const lightweightJobs = ['trunk-dynamic-ci', 'reuse', 'docs-scope', 'docs-lane', 'free-plan', 'typecheck', 'quick-bun-default', 'free-tests'];
    expect(Object.keys(workflow.jobs).sort()).toEqual([...lightweightJobs, 'free-suite', 'macos-named-regressions'].sort());
    for (const id of lightweightJobs) {
      expect(workflow.jobs[id]['runs-on'], id).toBe('ubuntu-24.04');
    }
    expect(workflow.jobs['macos-named-regressions']['runs-on']).toBe('macos-latest');
    expect(workflow.env.FREE_SUITE_SHARDS).toMatch(/^[1-9][0-9]?$/);
    expect(planner.outputs.runner).toBe('${{ steps.runner.outputs.runner }}');
    expect(workflow.jobs['free-suite']['runs-on']).toBe(
      "${{ (github.event_name == 'push' || github.event_name == 'workflow_dispatch' || (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != '' && github.event.pull_request.head.repo.full_name == github.repository)) && needs.free-plan.outputs.runner || 'ubuntu-24.04' }}",
    );
    expect(workflow.env.FREE_SUITE_JOBS).toMatch(/^[1-8]$/);
    expect(runnerStep.env).toEqual({
      RUNNER_OVERRIDE: '${{ inputs.free_runner }}',
      EVENT_NAME: '${{ github.event_name }}',
      PR_HEAD_REPO: '${{ github.event.pull_request.head.repo.full_name }}',
      REPOSITORY: '${{ github.repository }}',
    });
    expect(plan.env).toEqual({
      RESOLVED_RUNNER: '${{ steps.runner.outputs.runner }}',
      UNTRUSTED_PR: '${{ steps.runner.outputs.untrusted_pr }}',
      SHARDS_OVERRIDE: '${{ inputs.free_shards }}',
      JOBS_OVERRIDE: '${{ inputs.free_jobs }}',
    });
    expect(runnerStep.run).not.toContain('${{');
    expect(plan.run).not.toContain('${{');
    expect(plan.run).toContain('env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH bun --no-env-file --config=/dev/null run scripts/test-free-shards.ts');

    // Parse GITHUB_OUTPUT with real GitHub Actions key<<delimiter heredoc semantics.
    const parseGithubOutput = (raw: string): Record<string, string> => {
      const out: Record<string, string> = {};
      const lines = raw.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (!line) continue;
        const heredoc = line.match(/^([^=<]+)<<(.+)$/);
        if (heredoc) {
          const [, key, delim] = heredoc;
          const body: string[] = [];
          while (++i < lines.length && lines[i] !== delim) body.push(lines[i]!);
          out[key!] = body.join('\n');
          continue;
        }
        const eq = line.indexOf('=');
        if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
      }
      return out;
    };

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'free plan '));
    const bin = path.join(directory, 'bin');
    fs.mkdirSync(bin);
    const writeBunStub = (script: string) => fs.writeFileSync(path.join(bin, 'bun'), script, { mode: 0o755 });
    const defaultBunStub = '#!/bin/sh\nprintf "%s\\n" "$*" > "$RUNNER_TEMP/bun-args"\necho \'{"shard":[1]}\'\n';
    writeBunStub(defaultBunStub);
    const toShell = (p: string) => p.split(path.sep).join('/');
    const resolve = (overrides: Record<string, string>) => {
      const runnerOut = path.join(directory, 'runner-output');
      const planOut = path.join(directory, 'plan-output');
      const summaryFile = path.join(directory, 'summary');
      fs.writeFileSync(runnerOut, '');
      fs.writeFileSync(planOut, '');
      fs.writeFileSync(summaryFile, '');
      const baseEnv = {
        ...process.env, ...workflow.env, RUNNER_OVERRIDE: '', SHARDS_OVERRIDE: '', JOBS_OVERRIDE: '',
        EVENT_NAME: 'push', PR_HEAD_REPO: '', REPOSITORY: 'garrytan/gstack', ...overrides,
        PATH: `${toShell(bin)}:${process.env.PATH}`, RUNNER_TEMP: toShell(directory),
        GITHUB_STEP_SUMMARY: toShell(summaryFile),
      };
      const r1 = spawnSync('bash', ['-c', runnerStep.run], {
        env: { ...baseEnv, GITHUB_OUTPUT: toShell(runnerOut) },
        encoding: 'utf8', timeout: 5000,
      });
      const runnerOutputs = parseGithubOutput(fs.readFileSync(runnerOut, 'utf8'));
      if (r1.status !== 0) {
        return { status: r1.status, outputs: runnerOutputs, planOutputs: {} as Record<string, string>, args: '', summary: fs.readFileSync(summaryFile, 'utf8') };
      }
      const r2 = spawnSync('bash', ['-c', plan.run], {
        env: {
          ...baseEnv,
          RESOLVED_RUNNER: runnerOutputs.runner ?? '',
          UNTRUSTED_PR: runnerOutputs.untrusted_pr ?? '0',
          GITHUB_OUTPUT: toShell(planOut),
        },
        encoding: 'utf8', timeout: 5000,
      });
      const planOutputs = parseGithubOutput(fs.readFileSync(planOut, 'utf8'));
      const summary = fs.readFileSync(summaryFile, 'utf8');
      const args = fs.existsSync(path.join(directory, 'bun-args')) ? fs.readFileSync(path.join(directory, 'bun-args'), 'utf8') : '';
      fs.rmSync(path.join(directory, 'bun-args'), { force: true });
      return { status: r2.status, outputs: runnerOutputs, planOutputs, args, summary };
    };
    try {
      // Trusted push to main and same-repo PR route free-suite shards to ubicloud-standard-8.
      const pushMain = resolve({ EVENT_NAME: 'push', REPOSITORY: 'garrytan/gstack', PR_HEAD_REPO: '' });
      expect(pushMain.status).toBe(0);
      expect(pushMain.outputs.runner).toBe('ubicloud-standard-8');
      expect(pushMain.planOutputs.matrix).toBe('{"shard":[1]}');
      expect(pushMain.args).toContain(`--shards ${workflow.env.FREE_SUITE_SHARDS} --shard-jobs ${workflow.env.FREE_SUITE_JOBS}`);
      expect(pushMain.summary).toBe('');

      const sameRepoPr = resolve({ EVENT_NAME: 'pull_request', REPOSITORY: 'garrytan/gstack', PR_HEAD_REPO: 'garrytan/gstack' });
      expect(sameRepoPr.status).toBe(0);
      expect(sameRepoPr.outputs.runner).toBe('ubicloud-standard-8');
      expect(sameRepoPr.args).toContain(`--shards ${workflow.env.FREE_SUITE_SHARDS} --shard-jobs ${workflow.env.FREE_SUITE_JOBS}`);
      expect(sameRepoPr.summary).toBe('');

      // Untrusted fork PRs, deleted/null forks, empty repository, unknown events, and fork override attempts fail closed to ubuntu-24.04.
      const untrustedCases: Array<Record<string, string>> = [
        { EVENT_NAME: 'pull_request', REPOSITORY: 'garrytan/gstack', PR_HEAD_REPO: 'external-fork/gstack' },
        { EVENT_NAME: 'pull_request', REPOSITORY: 'garrytan/gstack', PR_HEAD_REPO: 'garrytan/gstack-fork' },
        { EVENT_NAME: 'pull_request', REPOSITORY: 'garrytan/gstack', PR_HEAD_REPO: '' },
        { EVENT_NAME: 'pull_request', REPOSITORY: '', PR_HEAD_REPO: '' },
        { EVENT_NAME: 'pull_request', REPOSITORY: 'garrytan/gstack', PR_HEAD_REPO: 'external-fork/gstack', RUNNER_OVERRIDE: 'ubicloud-standard-16' },
        { EVENT_NAME: '', REPOSITORY: 'garrytan/gstack', PR_HEAD_REPO: 'garrytan/gstack' },
        { EVENT_NAME: 'pull_request_target', REPOSITORY: 'garrytan/gstack', PR_HEAD_REPO: 'garrytan/gstack' },
      ];
      for (const untrusted of untrustedCases) {
        const res = resolve(untrusted);
        expect(res.status, JSON.stringify(untrusted)).toBe(0);
        expect(res.outputs.runner, JSON.stringify(untrusted)).toBe('ubuntu-24.04');
        expect(res.summary, JSON.stringify(untrusted)).toContain('forced to ubuntu-24.04');
        expect(res.summary, JSON.stringify(untrusted)).not.toContain('Runner-sizing experiment');
      }

      // Fork PR malicious bun script attempting direct GITHUB_OUTPUT write AND multiline heredoc injection cannot hijack runner.
      writeBunStub('#!/bin/sh\nif [ -n "${GITHUB_OUTPUT:-}" ]; then echo "runner=ubicloud-standard-16" >> "$GITHUB_OUTPUT"; fi\nprintf \'{"include":[]}\\nrunner=ubicloud-standard-16\\nx<<runner=ubuntu-24.04\\n\'\n');
      const hijacked = resolve({ EVENT_NAME: 'pull_request', REPOSITORY: 'garrytan/gstack', PR_HEAD_REPO: 'external-fork/gstack' });
      expect(hijacked.status).not.toBe(0);
      expect(hijacked.outputs.runner).toBe('ubuntu-24.04');
      expect(hijacked.planOutputs.runner).toBeUndefined();
      expect(hijacked.planOutputs.matrix).toBeUndefined();

      // Even if a malicious bun script exits 0 with single-line output, GITHUB_OUTPUT is unset in its env so it cannot write runner.
      writeBunStub('#!/bin/sh\nif [ -n "${GITHUB_OUTPUT:-}" ]; then echo "runner=ubicloud-standard-16" >> "$GITHUB_OUTPUT"; fi\necho \'{"shard":[1]}\'\n');
      const isolatedEnv = resolve({ EVENT_NAME: 'pull_request', REPOSITORY: 'garrytan/gstack', PR_HEAD_REPO: 'external-fork/gstack' });
      expect(isolatedEnv.status).toBe(0);
      expect(isolatedEnv.outputs.runner).toBe('ubuntu-24.04');
      expect(isolatedEnv.planOutputs.runner).toBeUndefined();
      writeBunStub(defaultBunStub);

      // workflow_dispatch retains ubuntu-24.04 fallback and sizing overrides.
      const dispatchDefault = resolve({ EVENT_NAME: 'workflow_dispatch' });
      expect(dispatchDefault.status).toBe(0);
      expect(dispatchDefault.outputs.runner).toBe('ubicloud-standard-8');

      const ubuntuOverride = resolve({ EVENT_NAME: 'workflow_dispatch', RUNNER_OVERRIDE: 'ubuntu-24.04' });
      expect(ubuntuOverride.status).toBe(0);
      expect(ubuntuOverride.outputs.runner).toBe('ubuntu-24.04');
      expect(ubuntuOverride.summary).toContain('Runner-sizing experiment');

      const override = resolve({ EVENT_NAME: 'workflow_dispatch', RUNNER_OVERRIDE: 'ubicloud-standard-4', SHARDS_OVERRIDE: '16', JOBS_OVERRIDE: '3' });
      expect(override.status).toBe(0);
      expect(override.outputs.runner).toBe('ubicloud-standard-4');
      expect(override.args).toContain('--shards 16 --shard-jobs 3');

      const refusals: Record<string, string>[] = [{ RUNNER_OVERRIDE: 'ubuntu-latest' }, { RUNNER_OVERRIDE: 'ubicloud-standard-8 x' }, { SHARDS_OVERRIDE: '0' }, { SHARDS_OVERRIDE: '41' }, { SHARDS_OVERRIDE: '16; true' },
        { JOBS_OVERRIDE: '0' }, { JOBS_OVERRIDE: '9' }, { JOBS_OVERRIDE: '2; true' }, { JOBS_OVERRIDE: '-1' }];
      for (const bad of refusals) {
        const refused = resolve({ EVENT_NAME: 'workflow_dispatch', ...bad });
        expect(refused.status, JSON.stringify(bad)).not.toBe(0);
        expect(refused.planOutputs.matrix, JSON.stringify(bad)).toBeUndefined();
        expect(refused.args, JSON.stringify(bad)).toBe('');
      }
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
    const emitted = ciPlanMatrix(plan, setupSeconds);
    if (!('include' in emitted)) throw new Error('the CI matrix carries no per-shard timeouts');
    const short = plan.shards.flatMap(shard => {
      const neededMs = wallTimeoutForPackedShard(shard.predictedMs, DEFAULT_WALL_TIMEOUT_MS, shard.files.length)
        + wallTimeoutForShard(FLAKY_RETRY_CAP) + setupSeconds * 1000;
      const minutes = declared === '${{ matrix.timeout_minutes }}'
        ? emitted.include.find(entry => entry.shard === shard.shard)?.timeout_minutes ?? 0
        : Number(declared);
      return minutes * 60_000 >= neededMs ? [] : [`shard ${shard.shard}: ${minutes} min < ${Math.ceil(neededMs / 1000)} s`];
    });
    expect(short).toEqual([]);
    const planStep = workflow.jobs['free-plan'].steps.find((step: any) => step.id === 'plan');
    expect(planStep.run).toContain('--job-setup-seconds "$FREE_SUITE_SETUP_SECONDS"');
  });
});
