import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, it, expect, spyOn } from 'bun:test';

// ─── BrowserManager basic unit tests ─────────────────────────────

describe('BrowserManager defaults', () => {
  it('getConnectionMode defaults to launched', async () => {
    const { BrowserManager } = await import('../src/browser-manager');
    const bm = new BrowserManager();
    expect(bm.getConnectionMode()).toBe('launched');
  });

  it('getRefMap returns empty array initially', async () => {
    const { BrowserManager } = await import('../src/browser-manager');
    const bm = new BrowserManager();
    expect(bm.getRefMap()).toEqual([]);
  });
});

// ─── shouldEnableChromiumSandbox ─────────────────────────────────
//
// Pinning this is what prevents the "--no-sandbox" yellow infobar from
// regressing on headed launches. Playwright auto-adds --no-sandbox when
// chromiumSandbox !== true (playwright-core chromium.js:291-292), so all
// three launch sites in browser-manager.ts must pass the policy this
// helper computes.

describe('shouldEnableChromiumSandbox', () => {
  const origPlatform = process.platform;
  const origCI = process.env.CI;
  const origContainer = process.env.CONTAINER;
  const origNoSandbox = process.env.GSTACK_CHROMIUM_NO_SANDBOX;
  const origGetuid = process.getuid;

  beforeEach(() => {
    delete process.env.CI;
    delete process.env.CONTAINER;
    delete process.env.GSTACK_CHROMIUM_NO_SANDBOX;
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: origPlatform });
    if (origCI === undefined) delete process.env.CI; else process.env.CI = origCI;
    if (origContainer === undefined) delete process.env.CONTAINER; else process.env.CONTAINER = origContainer;
    if (origNoSandbox === undefined) delete process.env.GSTACK_CHROMIUM_NO_SANDBOX; else process.env.GSTACK_CHROMIUM_NO_SANDBOX = origNoSandbox;
    process.getuid = origGetuid;
  });

  function setPlatform(p: NodeJS.Platform) {
    Object.defineProperty(process, 'platform', { value: p });
  }

  it('darwin, no CI/CONTAINER/root → true', async () => {
    setPlatform('darwin');
    process.getuid = (() => 501) as typeof process.getuid;
    const { shouldEnableChromiumSandbox } = await import('../src/browser-manager');
    expect(shouldEnableChromiumSandbox(() => false)).toBe(true);
  });

  it('linux, no CI/CONTAINER/root → true', async () => {
    setPlatform('linux');
    process.getuid = (() => 1000) as typeof process.getuid;
    const { shouldEnableChromiumSandbox } = await import('../src/browser-manager');
    expect(shouldEnableChromiumSandbox(() => false)).toBe(true);
  });

  it('win32, no CI/CONTAINER → true', async () => {
    setPlatform('win32');
    process.getuid = undefined as unknown as typeof process.getuid;
    const { shouldEnableChromiumSandbox } = await import('../src/browser-manager');
    expect(shouldEnableChromiumSandbox(() => false)).toBe(true);
  });

  it('win32 + GSTACK_CHROMIUM_NO_SANDBOX=1 → false', async () => {
    setPlatform('win32');
    process.env.GSTACK_CHROMIUM_NO_SANDBOX = '1';
    process.getuid = undefined as unknown as typeof process.getuid;
    const { shouldEnableChromiumSandbox } = await import('../src/browser-manager');
    expect(shouldEnableChromiumSandbox(() => false)).toBe(false);
  });

  it('linux + CI=1 → false', async () => {
    setPlatform('linux');
    process.env.CI = '1';
    process.getuid = (() => 1000) as typeof process.getuid;
    const { shouldEnableChromiumSandbox } = await import('../src/browser-manager');
    expect(shouldEnableChromiumSandbox()).toBe(false);
  });

  it('linux + CONTAINER=1 → false', async () => {
    setPlatform('linux');
    process.env.CONTAINER = '1';
    process.getuid = (() => 1000) as typeof process.getuid;
    const { shouldEnableChromiumSandbox } = await import('../src/browser-manager');
    expect(shouldEnableChromiumSandbox()).toBe(false);
  });

  it('linux + root (uid 0) → false', async () => {
    setPlatform('linux');
    process.getuid = (() => 0) as typeof process.getuid;
    const { shouldEnableChromiumSandbox } = await import('../src/browser-manager');
    expect(shouldEnableChromiumSandbox()).toBe(false);
  });

  // #1562 — Ubuntu/AppArmor opt-in override
  it('linux + GSTACK_CHROMIUM_NO_SANDBOX=1 → false (Ubuntu/AppArmor opt-out)', async () => {
    setPlatform('linux');
    process.env.GSTACK_CHROMIUM_NO_SANDBOX = '1';
    process.getuid = (() => 1000) as typeof process.getuid;
    const { shouldEnableChromiumSandbox } = await import('../src/browser-manager');
    expect(shouldEnableChromiumSandbox()).toBe(false);
  });

  it('darwin + GSTACK_CHROMIUM_NO_SANDBOX=1 → false (env override wins on any platform)', async () => {
    setPlatform('darwin');
    process.env.GSTACK_CHROMIUM_NO_SANDBOX = '1';
    process.getuid = (() => 501) as typeof process.getuid;
    const { shouldEnableChromiumSandbox } = await import('../src/browser-manager');
    expect(shouldEnableChromiumSandbox()).toBe(false);
  });

  it('GSTACK_CHROMIUM_NO_SANDBOX=0 → does NOT trigger override (must be exactly "1")', async () => {
    setPlatform('linux');
    process.env.GSTACK_CHROMIUM_NO_SANDBOX = '0';
    process.getuid = (() => 1000) as typeof process.getuid;
    const { shouldEnableChromiumSandbox } = await import('../src/browser-manager');
    expect(shouldEnableChromiumSandbox(() => false)).toBe(true);
  });
});

// ─── resolveDisconnectCause ──────────────────────────────────────
//
// Pinning the clean-vs-crash distinction matters because gbd's
// HealthMonitor consumes our exit code (0 = don't restart, !=0 =
// restart). A regression here brings back the "Cmd+Q makes the browser
// keep coming back" UX bug.

function makeFakeBrowser(opts: {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  /** ms before emitting 'exit'; default = already exited at construction */
  exitDelay?: number;
}): { process(): { exitCode: number | null; signalCode: NodeJS.Signals | null; once: EventEmitter['once'] } } {
  const ee = new EventEmitter();
  const state = {
    exitCode: opts.exitDelay != null ? null : opts.exitCode,
    signalCode: opts.exitDelay != null ? null : opts.signalCode,
    once: ee.once.bind(ee),
  };
  if (opts.exitDelay != null) {
    setTimeout(() => {
      state.exitCode = opts.exitCode;
      state.signalCode = opts.signalCode;
      ee.emit('exit', opts.exitCode, opts.signalCode);
    }, opts.exitDelay);
  }
  return { process: () => state };
}

describe('resolveDisconnectCause', () => {
  it('clean: process already exited with code 0', async () => {
    const { resolveDisconnectCause } = await import('../src/browser-manager');
    const fake = makeFakeBrowser({ exitCode: 0, signalCode: null });
    expect(await resolveDisconnectCause(fake as never)).toBe('clean');
  });

  it('crash: non-zero exit code', async () => {
    const { resolveDisconnectCause } = await import('../src/browser-manager');
    const fake = makeFakeBrowser({ exitCode: 1, signalCode: null });
    expect(await resolveDisconnectCause(fake as never)).toBe('crash');
  });

  it('crash: SIGSEGV', async () => {
    const { resolveDisconnectCause } = await import('../src/browser-manager');
    const fake = makeFakeBrowser({ exitCode: null, signalCode: 'SIGSEGV' });
    expect(await resolveDisconnectCause(fake as never)).toBe('crash');
  });

  it('crash: SIGKILL', async () => {
    const { resolveDisconnectCause } = await import('../src/browser-manager');
    const fake = makeFakeBrowser({ exitCode: null, signalCode: 'SIGKILL' });
    expect(await resolveDisconnectCause(fake as never)).toBe('crash');
  });

  it('clean: process exits asynchronously with code 0 within timeout', async () => {
    const { resolveDisconnectCause } = await import('../src/browser-manager');
    const fake = makeFakeBrowser({ exitCode: 0, signalCode: null, exitDelay: 50 });
    expect(await resolveDisconnectCause(fake as never)).toBe('clean');
  });

  it('crash: process exits asynchronously with non-zero code', async () => {
    const { resolveDisconnectCause } = await import('../src/browser-manager');
    const fake = makeFakeBrowser({ exitCode: 137, signalCode: null, exitDelay: 50 });
    expect(await resolveDisconnectCause(fake as never)).toBe('crash');
  });

  it('crash: null browser returns crash (defensive default)', async () => {
    const { resolveDisconnectCause } = await import('../src/browser-manager');
    expect(await resolveDisconnectCause(null)).toBe('crash');
  });
});

// ─── Stealth injected on EVERY launch path (regression tripwire) ───
//
// applyStealth must run on launch() (headless), launchHeaded(), AND
// handoff(). The blend of Layer C with extended mode left handoff() building
// cmdline args but never calling applyStealth, so a handed-off browser had
// no JS stealth (no webdriver mask, no chrome.* shape, no toString proxy).
// This static check fails CI if any launch path drops the call again.
describe('stealth injected on every context-creation path', () => {
  it('every context-creation path calls applyStealth (>= 4 call sites)', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(import.meta.dir, '..', 'src', 'browser-manager.ts'), 'utf-8');

    // Every path that builds a BrowserContext must apply stealth: launch()
    // (headless), launchHeaded(), handoff(), and recreateContext() (the
    // useragent / viewport --scale rebuild, main + fallback). A path that
    // creates a context without applyStealth silently un-stealths its pages.
    const callSites = src.match(/applyStealth\(/g) || [];
    expect(callSites.length).toBeGreaterThanOrEqual(4);

    // handoff() body specifically must call applyStealth, before the resume() JSDoc.
    const handoffStart = src.indexOf('async handoff(');
    expect(handoffStart).toBeGreaterThan(0);
    const resumeAnchor = src.indexOf('Resume AI control after user handoff', handoffStart);
    const handoffBody = src.slice(handoffStart, resumeAnchor > 0 ? resumeAnchor : handoffStart + 4000);
    expect(handoffBody).toContain('applyStealth(');

    // recreateContext() body must call applyStealth too — useragent and
    // viewport --scale route through it and would otherwise drop all stealth.
    const recreateStart = src.indexOf('recreateContext');
    expect(recreateStart).toBeGreaterThan(0);
    // Find the method definition (not just the JSDoc/caller references).
    const recreateDef = src.indexOf('async recreateContext(');
    expect(recreateDef).toBeGreaterThan(0);
    const setUaAnchor = src.indexOf('async setDeviceScaleFactor(', recreateDef);
    const recreateBody = src.slice(recreateDef, setUaAnchor > 0 ? setUaAnchor : recreateDef + 6000);
    expect(recreateBody).toContain('applyStealth(');
  });

  it('buildGStackLaunchArgs() is spread into all 3 launch sites', async () => {
    // Same silent-drop regression class as applyStealth: a launch path that
    // omits buildGStackLaunchArgs() loses the per-install GPU/UA/hardware
    // cmdline spoof. launch(), launchHeaded(), and handoff() must all call it.
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(import.meta.dir, '..', 'src', 'browser-manager.ts'), 'utf-8');
    const callSites = src.match(/buildGStackLaunchArgs\(\)/g) || [];
    expect(callSites.length).toBeGreaterThanOrEqual(3);
  });

  it('STEALTH_LAUNCH_ARGS is spread into all 3 launch sites (no hardcoded literal)', async () => {
    // The --disable-blink-features=AutomationControlled flag must come from the
    // shared constant on launch(), launchHeaded(), AND handoff(). handoff()
    // previously omitted it, leaving the AutomationControlled tell on the
    // handed-off browser. No path may inline the literal instead.
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(import.meta.dir, '..', 'src', 'browser-manager.ts'), 'utf-8');
    const spreads = src.match(/\.\.\.STEALTH_LAUNCH_ARGS/g) || [];
    expect(spreads.length).toBeGreaterThanOrEqual(3);
    // The literal must not be reintroduced in a launchArgs array (it belongs in
    // the STEALTH_LAUNCH_ARGS constant in stealth.ts, not inline here).
    expect(src).not.toContain("'--disable-blink-features=AutomationControlled'");
  });

  it('STEALTH_IGNORE_DEFAULT_ARGS is wired into both persistent-context paths', async () => {
    // launchHeaded() and handoff() both launchPersistentContext and must strip
    // Playwright's automation-tell defaults via the shared constant.
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(import.meta.dir, '..', 'src', 'browser-manager.ts'), 'utf-8');
    const sites = src.match(/ignoreDefaultArgs:\s*STEALTH_IGNORE_DEFAULT_ARGS/g) || [];
    expect(sites.length).toBeGreaterThanOrEqual(2);
  });
});

describe('close() launched-mode SIGKILL fallback', () => {
  // The wedge this guards against: browser.close() hangs, the race times
  // out, and pre-fix code nulled this.browser — ABANDONING a live Chromium
  // whose sockets pinned the caller's event loop forever. The child must be
  // captured before the race and SIGKILLed when graceful close loses.
  type FakeChild = { exitCode: number | null; killed: boolean; kill: (sig: string) => void };
  const makeCloseFakes = (closeBehavior: () => Promise<void>, child?: Partial<FakeChild>) => {
    const kills: string[] = [];
    const fakeChild: FakeChild = {
      exitCode: null,
      killed: false,
      kill: (sig: string) => { kills.push(sig); },
      ...child,
    };
    const fakeBrowser = {
      removeAllListeners: () => fakeBrowser,
      process: () => fakeChild,
      close: closeBehavior,
    };
    return { kills, fakeBrowser };
  };

  const managerWith = async (fakeBrowser: unknown) => {
    const { BrowserManager } = await import('../src/browser-manager');
    const bm = new BrowserManager();
    const raw = bm as unknown as { browser: unknown; connectionMode: string; closeRaceMs: number };
    raw.browser = fakeBrowser;
    raw.connectionMode = 'launched';
    raw.closeRaceMs = 20;
    return { bm, raw };
  };

  it('SIGKILLs a live child when graceful close exceeds the race window', async () => {
    const { kills, fakeBrowser } = makeCloseFakes(() => new Promise<void>(() => {}));
    const { bm, raw } = await managerWith(fakeBrowser);
    await bm.close();
    expect(kills).toEqual(['SIGKILL']);
    expect(raw.browser).toBeNull();
  });

  it('does not SIGKILL when graceful close finishes in time', async () => {
    const { kills, fakeBrowser } = makeCloseFakes(async () => {});
    const { bm, raw } = await managerWith(fakeBrowser);
    await bm.close();
    expect(kills).toEqual([]);
    expect(raw.browser).toBeNull();
  });

  it('does not SIGKILL a child that already exited', async () => {
    const { kills, fakeBrowser } = makeCloseFakes(
      () => new Promise<void>(() => {}),
      { exitCode: 0 },
    );
    const { bm } = await managerWith(fakeBrowser);
    await bm.close();
    expect(kills).toEqual([]);
  });

  it('survives a rejecting close() and still SIGKILLs the live child', async () => {
    const { kills, fakeBrowser } = makeCloseFakes(() => Promise.reject(new Error('target closed')));
    const { bm } = await managerWith(fakeBrowser);
    await bm.close();
    expect(kills).toEqual(['SIGKILL']);
  });
});

// ─── headlessAudioArgs ────────────────────────────────────────────

describe('headlessAudioArgs', () => {
  it('returns --mute-audio by default when GSTACK_BROWSE_AUDIO is unset or falsy', async () => {
    const { headlessAudioArgs } = await import('../src/browser-manager');
    expect(headlessAudioArgs({})).toEqual(['--mute-audio']);
    expect(headlessAudioArgs({ GSTACK_BROWSE_AUDIO: '' })).toEqual(['--mute-audio']);
    expect(headlessAudioArgs({ GSTACK_BROWSE_AUDIO: '0' })).toEqual(['--mute-audio']);
    expect(headlessAudioArgs({ GSTACK_BROWSE_AUDIO: 'false' })).toEqual(['--mute-audio']);
    expect(headlessAudioArgs({ GSTACK_BROWSE_AUDIO: 'off' })).toEqual(['--mute-audio']);
  });

  it('omits --mute-audio when GSTACK_BROWSE_AUDIO opts in (1, true, on)', async () => {
    const { headlessAudioArgs } = await import('../src/browser-manager');
    for (const value of ['1', 'true', 'on', 'TRUE', ' On ', ' 1 ']) {
      expect(headlessAudioArgs({ GSTACK_BROWSE_AUDIO: value })).toEqual([]);
    }
  });

  it('launch() passes --mute-audio by default and filters Playwright defaults when GSTACK_BROWSE_AUDIO=1', async () => {
    const { chromium } = await import('playwright');
    const { BrowserManager } = await import('../src/browser-manager');
    const origAudio = process.env.GSTACK_BROWSE_AUDIO;
    const origExt = process.env.BROWSE_EXTENSIONS_DIR;
    const origChromium = process.env.GSTACK_CHROMIUM_PATH;
    const captured: Array<{ args?: string[]; ignoreDefaultArgs?: boolean | string[] }> = [];
    const sentinel = new Error('stub-stop-after-capture');
    const spy = spyOn(chromium, 'launch').mockImplementation((async (opts?: { args?: string[]; ignoreDefaultArgs?: boolean | string[] }) => {
      captured.push({ args: opts?.args, ignoreDefaultArgs: opts?.ignoreDefaultArgs });
      throw sentinel;
    }) as typeof chromium.launch);
    try {
      delete process.env.BROWSE_EXTENSIONS_DIR;
      delete process.env.GSTACK_CHROMIUM_PATH;
      delete process.env.GSTACK_BROWSE_AUDIO;
      await expect(new BrowserManager().launch()).rejects.toBe(sentinel);

      process.env.GSTACK_BROWSE_AUDIO = '1';
      await expect(new BrowserManager().launch()).rejects.toBe(sentinel);

      expect(captured).toHaveLength(2);
      expect(captured[0].args).toContain('--mute-audio');
      expect(captured[0].ignoreDefaultArgs).toBeUndefined();
      expect(captured[1].args).not.toContain('--mute-audio');
      expect(captured[1].ignoreDefaultArgs).toEqual(['--mute-audio']);
    } finally {
      spy.mockRestore();
      if (origAudio === undefined) delete process.env.GSTACK_BROWSE_AUDIO;
      else process.env.GSTACK_BROWSE_AUDIO = origAudio;
      if (origExt === undefined) delete process.env.BROWSE_EXTENSIONS_DIR;
      else process.env.BROWSE_EXTENSIONS_DIR = origExt;
      if (origChromium === undefined) delete process.env.GSTACK_CHROMIUM_PATH;
      else process.env.GSTACK_CHROMIUM_PATH = origChromium;
    }
  });

  it.skipIf(process.platform === 'win32')('effective Playwright launch argv includes --mute-audio by default and strips it when GSTACK_BROWSE_AUDIO=1', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { BrowserManager } = await import('../src/browser-manager');
    const origAudio = process.env.GSTACK_BROWSE_AUDIO;
    const origExt = process.env.BROWSE_EXTENSIONS_DIR;
    const origChromium = process.env.GSTACK_CHROMIUM_PATH;
    const origArgvOut = process.env.GSTACK_TEST_ARGV_OUT;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-audio-argv-'));
    const outFile = path.join(dir, 'argv.txt');
    const stub = path.join(dir, 'fake-chromium.sh');
    fs.writeFileSync(stub, '#!/bin/sh\nprintf "%s\\n" "$@" > "$GSTACK_TEST_ARGV_OUT"\nexit 1\n', { mode: 0o755 });
    try {
      delete process.env.BROWSE_EXTENSIONS_DIR;
      process.env.GSTACK_CHROMIUM_PATH = stub;
      process.env.GSTACK_TEST_ARGV_OUT = outFile;

      delete process.env.GSTACK_BROWSE_AUDIO;
      await expect(new BrowserManager().launch()).rejects.toThrow(/failed to launch/i);
      const mutedArgv = fs.readFileSync(outFile, 'utf-8').trim().split('\n');
      expect(mutedArgv).toContain('--mute-audio');

      process.env.GSTACK_BROWSE_AUDIO = '1';
      await expect(new BrowserManager().launch()).rejects.toThrow(/failed to launch/i);
      const unmutedArgv = fs.readFileSync(outFile, 'utf-8').trim().split('\n');
      expect(unmutedArgv).not.toContain('--mute-audio');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      if (origAudio === undefined) delete process.env.GSTACK_BROWSE_AUDIO;
      else process.env.GSTACK_BROWSE_AUDIO = origAudio;
      if (origExt === undefined) delete process.env.BROWSE_EXTENSIONS_DIR;
      else process.env.BROWSE_EXTENSIONS_DIR = origExt;
      if (origChromium === undefined) delete process.env.GSTACK_CHROMIUM_PATH;
      else process.env.GSTACK_CHROMIUM_PATH = origChromium;
      if (origArgvOut === undefined) delete process.env.GSTACK_TEST_ARGV_OUT;
      else process.env.GSTACK_TEST_ARGV_OUT = origArgvOut;
    }
  }, 15_000);

  it('browser-manager.ts wires headlessAudioArgs in headless launch() only (before extensions branch)', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(import.meta.dir, '..', 'src', 'browser-manager.ts'), 'utf-8');
    const calls = src.match(/headlessAudioArgs\(process\.env\)/g) ?? [];
    expect(calls.length).toBe(1);
    const launchStart = src.indexOf('  async launch() {');
    const headedStart = src.indexOf('  async launchHeaded(');
    const headless = src.slice(launchStart, headedStart);
    const audioPos = headless.indexOf('launchArgs.push(...headlessAudioArgs(process.env));');
    const extBranchPos = headless.indexOf('if (extensionsDir) {\n      const profileDir');
    expect(audioPos).toBeGreaterThan(-1);
    expect(extBranchPos).toBeGreaterThan(audioPos);
  });
});
