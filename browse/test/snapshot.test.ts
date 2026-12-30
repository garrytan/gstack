/**
 * Snapshot command tests
 *
 * Tests: accessibility tree snapshots, ref-based element selection,
 * ref invalidation on navigation, and ref resolution in commands.
 */

import * as path from 'path';
import * as os from 'os';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { startTestServer } from './test-server';
import { BrowserManager } from '../src/browser-manager';
import { handleReadCommand as _handleReadCommand } from '../src/read-commands';
import { handleWriteCommand as _handleWriteCommand } from '../src/write-commands';
import { handleMetaCommand } from '../src/meta-commands';
import * as fs from 'fs';

// Per-FILE Chromium profile: this file launches an in-process persistent
// context (BrowserManager.launch()), and sharing a profile dir with the
// long-lived browse daemon a sibling file may have spawned kills one side's
// Chromium (ProcessSingleton on user-data-dir). Scoped via hooks, never
// module scope (see test/gstack-home-module-scope.test.ts's rationale).
const ORIGINAL_CHROMIUM_PROFILE = process.env.CHROMIUM_PROFILE;
let CHROMIUM_PROFILE_DIR: string | undefined;
beforeAll(() => {
  CHROMIUM_PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-test-profile-'));
  process.env.CHROMIUM_PROFILE = CHROMIUM_PROFILE_DIR;
});
afterAll(() => {
  if (ORIGINAL_CHROMIUM_PROFILE === undefined) delete process.env.CHROMIUM_PROFILE;
  else process.env.CHROMIUM_PROFILE = ORIGINAL_CHROMIUM_PROFILE;
  if (CHROMIUM_PROFILE_DIR) { try { fs.rmSync(CHROMIUM_PROFILE_DIR, { recursive: true, force: true }); } catch {} }
});


const handleReadCommand = (cmd: string, args: string[], b: BrowserManager) =>
  _handleReadCommand(cmd, args, b.getActiveSession(), b);
const handleWriteCommand = (cmd: string, args: string[], b: BrowserManager) =>
  _handleWriteCommand(cmd, args, b.getActiveSession(), b);

let testServer: ReturnType<typeof startTestServer>;
let bm: BrowserManager;
let baseUrl: string;
const shutdown = async () => {};

beforeAll(async () => {
  testServer = startTestServer(0);
  baseUrl = testServer.url;

  bm = new BrowserManager();
  await bm.launch();
});

afterAll(async () => {
  try { testServer.server.stop(true); } catch {}  // force-close keep-alives — a lingering Chromium connection otherwise blocks stop() forever
  // Close only this file's own browser — never process.exit(): bun test runs
  // all files in one process, so a delayed exit kills the whole suite
  // (see test/no-suicide-exit.test.ts). close() can hang when the browser
  // already died, and its internal 5s timeout ties bun's 5s hook timeout —
  // so race it at 3s and abandon; the child is reaped at process exit.
  try { await Promise.race([bm?.close(), new Promise((resolve) => setTimeout(resolve, 3000))]); } catch {}
});

// ─── Snapshot Output ────────────────────────────────────────────

describe('Snapshot', () => {
  test('snapshot returns accessibility tree with refs', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const result = await handleMetaCommand('snapshot', [], bm, shutdown);
    expect(result).toContain('@e');
    expect(result).toContain('[heading]');
    expect(result).toContain('"Snapshot Test"');
    expect(result).toContain('[button]');
    expect(result).toContain('[link]');
  });

  test('snapshot -i returns only interactive elements', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    expect(result).toContain('[button]');
    expect(result).toContain('[link]');
    expect(result).toContain('[textbox]');
    // Should NOT contain non-interactive roles like heading or paragraph
    expect(result).not.toContain('[heading]');
  });

  test('snapshot -c returns compact output', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const full = await handleMetaCommand('snapshot', [], bm, shutdown);
    const compact = await handleMetaCommand('snapshot', ['-c'], bm, shutdown);
    // Compact should have fewer lines (empty structural elements removed)
    const fullLines = full.split('\n').length;
    const compactLines = compact.split('\n').length;
    expect(compactLines).toBeLessThanOrEqual(fullLines);
  });

  test('snapshot -d 2 limits depth', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const shallow = await handleMetaCommand('snapshot', ['-d', '2'], bm, shutdown);
    const deep = await handleMetaCommand('snapshot', [], bm, shutdown);
    // Shallow should have fewer or equal lines
    expect(shallow.split('\n').length).toBeLessThanOrEqual(deep.split('\n').length);
  });

  test('snapshot -s "#main" scopes to selector', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const scoped = await handleMetaCommand('snapshot', ['-s', '#main'], bm, shutdown);
    // Should contain elements inside #main
    expect(scoped).toContain('[button]');
    expect(scoped).toContain('"Submit"');
    // Should NOT contain elements outside #main (like nav links)
    expect(scoped).not.toContain('"Internal Link"');
  });

  test('snapshot on page with no interactive elements', async () => {
    // Navigate to about:blank which has minimal content
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    // basic.html has links, so this should find those
    expect(result).toContain('[link]');
  });

  test('second snapshot generates fresh refs', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const snap1 = await handleMetaCommand('snapshot', [], bm, shutdown);
    const snap2 = await handleMetaCommand('snapshot', [], bm, shutdown);
    // Both should have @e1 (refs restart from 1)
    expect(snap1).toContain('@e1');
    expect(snap2).toContain('@e1');
  });
});

// ─── Ref-Based Interaction ──────────────────────────────────────

describe('Ref resolution', () => {
  test('click @ref works after snapshot', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const snap = await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    // Find a button ref
    const buttonLine = snap.split('\n').find(l => l.includes('[button]') && l.includes('"Submit"'));
    expect(buttonLine).toBeDefined();
    const refMatch = buttonLine!.match(/@(e\d+)/);
    expect(refMatch).toBeDefined();
    const ref = `@${refMatch![1]}`;
    const result = await handleWriteCommand('click', [ref], bm);
    expect(result).toContain('Clicked');
  });

  test('fill @ref works after snapshot', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const snap = await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    // Find a textbox ref (Username)
    const textboxLine = snap.split('\n').find(l => l.includes('[textbox]') && l.includes('"Username"'));
    expect(textboxLine).toBeDefined();
    const refMatch = textboxLine!.match(/@(e\d+)/);
    expect(refMatch).toBeDefined();
    const ref = `@${refMatch![1]}`;
    const result = await handleWriteCommand('fill', [ref, 'testuser'], bm);
    expect(result).toContain('Filled');
  });

  test('hover @ref works after snapshot', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const snap = await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    const linkLine = snap.split('\n').find(l => l.includes('[link]'));
    expect(linkLine).toBeDefined();
    const refMatch = linkLine!.match(/@(e\d+)/);
    const ref = `@${refMatch![1]}`;
    const result = await handleWriteCommand('hover', [ref], bm);
    expect(result).toContain('Hovered');
  });

  test('html @ref returns innerHTML', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const snap = await handleMetaCommand('snapshot', [], bm, shutdown);
    // Find a heading ref
    const headingLine = snap.split('\n').find(l => l.includes('[heading]') && l.includes('"Snapshot Test"'));
    expect(headingLine).toBeDefined();
    const refMatch = headingLine!.match(/@(e\d+)/);
    const ref = `@${refMatch![1]}`;
    const result = await handleReadCommand('html', [ref], bm);
    expect(result).toContain('Snapshot Test');
  });

  test('css @ref returns computed CSS', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const snap = await handleMetaCommand('snapshot', [], bm, shutdown);
    const headingLine = snap.split('\n').find(l => l.includes('[heading]') && l.includes('"Snapshot Test"'));
    const refMatch = headingLine!.match(/@(e\d+)/);
    const ref = `@${refMatch![1]}`;
    const result = await handleReadCommand('css', [ref, 'font-family'], bm);
    expect(result).toBeTruthy();
  });

  test('attrs @ref returns element attributes', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const snap = await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    const textboxLine = snap.split('\n').find(l => l.includes('[textbox]') && l.includes('"Username"'));
    const refMatch = textboxLine!.match(/@(e\d+)/);
    const ref = `@${refMatch![1]}`;
    const result = await handleReadCommand('attrs', [ref], bm);
    expect(result).toContain('id');
  });
});

// ─── Ref Invalidation ───────────────────────────────────────────

describe('Ref invalidation', () => {
  test('stale ref after goto returns clear error', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    // Navigate away — should invalidate refs
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    // Try to use old ref
    try {
      await handleWriteCommand('click', ['@e1'], bm);
      expect(true).toBe(false); // Should not reach here
    } catch (err: any) {
      expect(err.message).toContain('not found');
      expect(err.message).toContain('snapshot');
    }
  });

  test('refs cleared on page navigation', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    expect(bm.getRefCount()).toBeGreaterThan(0);
    // Navigate
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    expect(bm.getRefCount()).toBe(0);
  });
});


// ─── Ref Staleness Detection ────────────────────────────────────

describe('Ref staleness detection', () => {
  test('ref metadata stores role and name', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    // Refs should exist with metadata
    expect(bm.getRefCount()).toBeGreaterThan(0);
  });

  test('stale ref after DOM removal gives descriptive error', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const snap = await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    // Find a button ref
    const buttonLine = snap.split('\n').find(l => l.includes('[button]') && l.includes('"Submit"'));
    expect(buttonLine).toBeDefined();
    const refMatch = buttonLine!.match(/@(e\d+)/);
    expect(refMatch).toBeDefined();
    const ref = `@${refMatch![1]}`;
    
    // Remove the button from DOM (simulates SPA re-render)
    await handleReadCommand('js', ['document.querySelector("button[type=submit]").remove()'], bm);
    
    // Try to click — should get descriptive staleness error
    try {
      await handleWriteCommand('click', [ref], bm);
      expect(true).toBe(false); // Should not reach here
    } catch (err: any) {
      expect(err.message).toContain('stale');
      expect(err.message).toContain('button');
      expect(err.message).toContain('Submit');
      expect(err.message).toContain('snapshot');
    }
  });

  test('valid ref still resolves normally after staleness check', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const snap = await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    const linkLine = snap.split('\n').find(l => l.includes('[link]'));
    expect(linkLine).toBeDefined();
    const refMatch = linkLine!.match(/@(e\d+)/);
    const ref = `@${refMatch![1]}`;
    // Should work normally — element still exists
    const result = await handleWriteCommand('hover', [ref], bm);
    expect(result).toContain('Hovered');
  });
});

// ─── Snapshot Diffing ──────────────────────────────────────────

describe('Snapshot diff', () => {
  test('first snapshot -D stores baseline', async () => {
    // Clear any previous snapshot
    bm.setLastSnapshot(null);
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-D'], bm, shutdown);
    expect(result).toContain('no previous snapshot');
    expect(result).toContain('baseline');
  });

  test('snapshot -D shows diff after change', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    // Take first snapshot
    await handleMetaCommand('snapshot', [], bm, shutdown);
    // Modify DOM
    await handleReadCommand('js', ['document.querySelector("h1").textContent = "Changed Title"'], bm);
    // Take diff
    const diff = await handleMetaCommand('snapshot', ['-D'], bm, shutdown);
    expect(diff).toContain('---');
    expect(diff).toContain('+++');
    expect(diff).toContain('previous snapshot');
    expect(diff).toContain('current snapshot');
  });

  test('snapshot -D with identical page shows no changes', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    await handleMetaCommand('snapshot', [], bm, shutdown);
    const diff = await handleMetaCommand('snapshot', ['-D'], bm, shutdown);
    // All lines should be unchanged (prefixed with space)
    const lines = diff.split('\n').filter(l => l.startsWith('+') || l.startsWith('-'));
    // Header lines start with --- and +++ so filter those
    const contentChanges = lines.filter(l => !l.startsWith('---') && !l.startsWith('+++'));
    expect(contentChanges.length).toBe(0);
  });

  test('snapshot -i paired with snapshot -i -D diffs cleanly with zero noise on unchanged page', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    const noOpDiff = await handleMetaCommand('snapshot', ['-i', '-D'], bm, shutdown);
    expect(noOpDiff).toContain('--- previous snapshot');
    const noOpChanges = noOpDiff.split('\n').filter(l => (l.startsWith('+') || l.startsWith('-')) && !l.startsWith('---') && !l.startsWith('+++'));
    expect(noOpChanges).toEqual([]);

    // Mutate an interactive control -> snapshot -i -D captures the exact interactive diff.
    await handleReadCommand('js', ['document.querySelector("button[type=submit]").textContent = "Send Now"'], bm);
    const changedDiff = await handleMetaCommand('snapshot', ['-i', '-D'], bm, shutdown);
    expect(changedDiff).toContain('--- previous snapshot');
    expect(changedDiff).toContain('- ');
    expect(changedDiff).toContain('Submit');
    expect(changedDiff).toContain('+ ');
    expect(changedDiff).toContain('Send Now');
  });

  test('snapshot -i followed by snapshot -D reports view mismatch instead of fake diff and updates baseline', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    const mismatch = await handleMetaCommand('snapshot', ['-D'], bm, shutdown);
    expect(mismatch).toContain('snapshot view mismatch');
    expect(mismatch).toContain('snapshot -i');
    expect(mismatch).toContain('snapshot (full)');
    expect(mismatch).not.toContain('--- previous snapshot');

    // Subsequent snapshot -D now matches the stored full baseline.
    const nextDiff = await handleMetaCommand('snapshot', ['-D'], bm, shutdown);
    expect(nextDiff).toContain('--- previous snapshot');
    const contentChanges = nextDiff.split('\n').filter(l => (l.startsWith('+') || l.startsWith('-')) && !l.startsWith('---') && !l.startsWith('+++'));
    expect(contentChanges).toEqual([]);
  });

  test('empty "" snapshot baseline stays distinct from null absence on empty and heading-only pages', async () => {
    bm.setLastSnapshot(null);
    await handleWriteCommand('goto', [baseUrl + '/empty.html'], bm);
    const firstEmpty = await handleMetaCommand('snapshot', ['-D'], bm, shutdown);
    expect(firstEmpty).toContain('(no accessible elements found)');
    expect(firstEmpty).toContain('no previous snapshot');
    expect(bm.getLastSnapshot()).not.toBeNull();
    expect(bm.getLastSnapshot()!.text).toBe('');

    // Unchanged empty page diffs "" vs "" (never treated as missing baseline).
    const secondEmpty = await handleMetaCommand('snapshot', ['-D'], bm, shutdown);
    expect(secondEmpty).toContain('--- previous snapshot');
    expect(secondEmpty).not.toContain('no previous snapshot');

    // Adding a button diffs "" -> button; removing it diffs button -> "".
    await handleReadCommand('js', ['const b = document.createElement("button"); b.textContent = "Launch"; document.body.appendChild(b);'], bm);
    const added = await handleMetaCommand('snapshot', ['-D'], bm, shutdown);
    expect(added).toContain('+ @e1 [button] "Launch"');
    await handleReadCommand('js', ['document.querySelector("button").remove();'], bm);
    const removed = await handleMetaCommand('snapshot', ['-D'], bm, shutdown);
    expect(removed).toContain('- @e1 [button] "Launch"');
    expect(bm.getLastSnapshot()!.text).toBe('');

    // Heading-only page with -i stores "" baseline distinct from null.
    await handleReadCommand('js', ['document.body.innerHTML = "<h1>Static</h1>";'], bm);
    const noInteractive = await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    expect(noInteractive).toContain('(no interactive elements found)');
    expect(bm.getLastSnapshot()!.text).toBe('');
    await handleReadCommand('js', ['const b = document.createElement("button"); b.textContent = "Appear"; document.body.appendChild(b);'], bm);
    const appeared = await handleMetaCommand('snapshot', ['-i', '-D'], bm, shutdown);
    expect(appeared).toContain('+ @e1 [button] "Appear"');
  });

  test('flag, selector, depth, and frame changes report cross-view mismatches cleanly', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    // -c vs full
    await handleMetaCommand('snapshot', ['-c'], bm, shutdown);
    const compactMismatch = await handleMetaCommand('snapshot', ['-D'], bm, shutdown);
    expect(compactMismatch).toContain('snapshot view mismatch');
    expect(compactMismatch).toContain('snapshot -c');

    // -d 1 vs -d 2
    await handleMetaCommand('snapshot', ['-d', '1'], bm, shutdown);
    const depthMismatch = await handleMetaCommand('snapshot', ['-d', '2', '-D'], bm, shutdown);
    expect(depthMismatch).toContain('snapshot view mismatch');
    expect(depthMismatch).toContain('-d 1');
    expect(depthMismatch).toContain('-d 2');

    // -s selector change
    await handleMetaCommand('snapshot', ['-s', '#main'], bm, shutdown);
    const selectorMismatch = await handleMetaCommand('snapshot', ['-s', 'form', '-D'], bm, shutdown);
    expect(selectorMismatch).toContain('snapshot view mismatch');
    expect(selectorMismatch).toContain('#main');
    expect(selectorMismatch).toContain('form');

    // -C vs full, while -i and -i -C share the same view key
    await handleMetaCommand('snapshot', ['-C'], bm, shutdown);
    const cursorMismatch = await handleMetaCommand('snapshot', ['-D'], bm, shutdown);
    expect(cursorMismatch).toContain('snapshot view mismatch');
    expect(cursorMismatch).toContain('snapshot -C');
    await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    const interactiveCursorMatch = await handleMetaCommand('snapshot', ['-i', '-C', '-D'], bm, shutdown);
    expect(interactiveCursorMatch).toContain('--- previous snapshot');

    // Frame switch mismatch (main -> iframe -> main)
    await handleWriteCommand('goto', [baseUrl + '/iframe.html'], bm);
    await handleMetaCommand('snapshot', [], bm, shutdown);
    await handleMetaCommand('frame', ['#test-frame'], bm, shutdown);
    const frameMismatch = await handleMetaCommand('snapshot', ['-D'], bm, shutdown);
    expect(frameMismatch).toContain('snapshot view mismatch');
    expect(frameMismatch).toContain('frame:');
    const inFrameNoOp = await handleMetaCommand('snapshot', ['-D'], bm, shutdown);
    expect(inFrameNoOp).toContain('--- previous snapshot');
    await handleMetaCommand('frame', ['main'], bm, shutdown);
  });

  test('interleaved tabs keep independent view-keyed snapshot baselines', async () => {
    const tab1 = bm.getActiveTabId();
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    await handleMetaCommand('snapshot', ['-i'], bm, shutdown);

    const tab2 = await bm.newTab(baseUrl + '/basic.html');
    await handleMetaCommand('snapshot', [], bm, shutdown);

    // Return to tab 1: its -i baseline is intact (no cross-tab overwrite or view mismatch).
    bm.switchTab(tab1);
    const tab1Diff = await handleMetaCommand('snapshot', ['-i', '-D'], bm, shutdown);
    expect(tab1Diff).toContain('--- previous snapshot');
    expect(tab1Diff).not.toContain('snapshot view mismatch');

    // Return to tab 2: its full baseline is intact.
    bm.switchTab(tab2);
    const tab2Diff = await handleMetaCommand('snapshot', ['-D'], bm, shutdown);
    expect(tab2Diff).toContain('--- previous snapshot');
    expect(tab2Diff).not.toContain('snapshot view mismatch');

    await bm.closeTab(tab2);
    bm.switchTab(tab1);
  });

  test('rendered two-pass fallback flow preserves same-run navigation errors, isolates tabs, and gets clean rerun', async () => {
    const browserSetup = fs.readFileSync(path.resolve(import.meta.dir, '../../browse/SKILL.md'), 'utf8');
    expect(browserSetup).toContain('$B console --clear');
    expect(browserSetup).toContain('$B snapshot -i -D');
    expect(browserSetup).toContain('$B console --errors');

    // Background tab emits an unrelated error that must stay isolated from Tab A.
    const tabA = bm.getActiveTabId();
    const tabB = await bm.newTab(baseUrl + '/basic.html');
    await handleReadCommand('js', ['console.error("background-tab-error")'], bm);

    // Pass 1 on Tab A: clear active tab at pass start -> goto step 1 (pageerror) -> same-run navigation to step 2 (console.error).
    bm.switchTab(tabA);
    expect(await handleReadCommand('console', ['--clear'], bm)).toContain('cleared');
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    await handleReadCommand('js', ['setTimeout(() => { throw new Error("pass1-uncaught-pageerror"); }, 0)'], bm);
    await new Promise(r => setTimeout(r, 80));
    await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    // Same-run navigation (NO --clear between same-pass steps).
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    await handleReadCommand('js', ['console.error("pass1-step2-console-error")'], bm);
    const pass1Diff = await handleMetaCommand('snapshot', ['-i', '-D'], bm, shutdown);
    expect(pass1Diff).toContain('--- previous snapshot');
    const pass1Errors = await handleReadCommand('console', ['--errors'], bm);
    expect(pass1Errors).toContain('pass1-uncaught-pageerror');
    expect(pass1Errors).toContain('pass1-step2-console-error');
    expect(pass1Errors).not.toContain('background-tab-error');
    expect(pass1Errors).toContain('other tab');

    // Pass 2 (clean rerun on Tab A): active-tab --clear resets Tab A without touching Tab B.
    expect(await handleReadCommand('console', ['--clear'], bm)).toContain('cleared');
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    const pass2Diff = await handleMetaCommand('snapshot', ['-i', '-D'], bm, shutdown);
    expect(pass2Diff).toContain('--- previous snapshot');
    const pass2Changes = pass2Diff.split('\n').filter(l => (l.startsWith('+') || l.startsWith('-')) && !l.startsWith('---') && !l.startsWith('+++'));
    expect(pass2Changes).toEqual([]);
    const pass2Errors = await handleReadCommand('console', ['--errors'], bm);
    expect(pass2Errors).toContain('(no console errors)');
    expect(pass2Errors).not.toContain('pass1-uncaught-pageerror');
    expect(pass2Errors).not.toContain('pass1-step2-console-error');

    // Tab B still has its own error intact.
    bm.switchTab(tabB);
    const tabBErrors = await handleReadCommand('console', ['--errors'], bm);
    expect(tabBErrors).toContain('background-tab-error');

    await bm.closeTab(tabB);
    bm.switchTab(tabA);
  });

  test('snapshot -i -s <selector> scopes cursor-interactive scan to the selected subtree', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    await handleReadCommand('js', [
      `document.body.innerHTML = '<div id="cart"></div><div id="outside" style="cursor:pointer" onclick="window.__x=1">Outside Help</div>';`,
    ], bm);
    const emptyCart = await handleMetaCommand('snapshot', ['-i', '-s', '#cart'], bm, shutdown);
    expect(emptyCart).toContain('(no accessible elements found)');
    expect(emptyCart).not.toContain('Outside Help');

    // Mutating the sibling outside #cart must produce zero diff on #cart.
    await handleReadCommand('js', [`document.getElementById('outside').textContent = 'Changed Help';`], bm);
    const cartDiff = await handleMetaCommand('snapshot', ['-i', '-s', '#cart', '-D'], bm, shutdown);
    expect(cartDiff).toContain('--- previous snapshot');
    const cartDelta = cartDiff.split('\n').filter(l => (l.startsWith('+') || l.startsWith('-')) && !l.startsWith('---') && !l.startsWith('+++'));
    expect(cartDelta).toEqual([]);

    // Adding a cursor-pointer div inside #cart IS found by snapshot -i -s '#cart' without leaking the sibling.
    await handleReadCommand('js', [`document.getElementById('cart').innerHTML = '<div style="cursor:pointer">Buy Now</div>';`], bm);
    const withInside = await handleMetaCommand('snapshot', ['-i', '-s', '#cart', '-D'], bm, shutdown);
    expect(withInside).toContain('Buy Now');
    expect(withInside).not.toContain('Changed Help');
  });
});

// ─── Annotated Screenshots ─────────────────────────────────────

describe('Annotated screenshots', () => {
  test('snapshot -a creates annotated screenshot', async () => {
    const screenshotPath = '/tmp/browse-test-annotated.png';
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-a', '-o', screenshotPath], bm, shutdown);
    expect(result).toContain('annotated screenshot');
    expect(result).toContain(screenshotPath);
    expect(fs.existsSync(screenshotPath)).toBe(true);
    const stat = fs.statSync(screenshotPath);
    expect(stat.size).toBeGreaterThan(1000);
    fs.unlinkSync(screenshotPath);
  });

  // PR #2601 (@namtrok): one ambiguous ref must not kill the whole annotated
  // screenshot. "Save" is a substring of "Save As", so the Save ref's locator
  // matches two buttons — pre-fix, Playwright strict mode aborted every
  // remaining annotation and no file was written.
  test('snapshot -a survives ambiguous refs and reports them visibly (#2601)', async () => {
    const screenshotPath = '/tmp/browse-test-annotated-ambiguous.png';
    await handleWriteCommand('goto', [baseUrl + '/snapshot-ambiguous.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-a', '-o', screenshotPath], bm, shutdown);
    // The screenshot landed despite the ambiguity...
    expect(result).toContain('[annotated screenshot:');
    expect(fs.existsSync(screenshotPath)).toBe(true);
    expect(fs.statSync(screenshotPath).size).toBeGreaterThan(1000);
    // ...refs after the ambiguous one are still in the snapshot...
    expect(result).toContain('Save As');
    expect(result).toContain('Cancel');
    // ...and the first-match fallback is visible, never silent.
    expect(result).toContain('ambiguous (first-match)');
    fs.unlinkSync(screenshotPath);
  });

  test('snapshot -o without -a/-H warns instead of silently ignoring (#2601)', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-o', '/tmp/browse-test-ignored.png'], bm, shutdown);
    expect(result).toContain('[warning] -o/--output was ignored');
    expect(fs.existsSync('/tmp/browse-test-ignored.png')).toBe(false);
  });

  test('snapshot -a uses default path', async () => {
    const defaultPath = '/tmp/browse-annotated.png';
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-a'], bm, shutdown);
    expect(result).toContain('annotated screenshot');
    expect(fs.existsSync(defaultPath)).toBe(true);
    fs.unlinkSync(defaultPath);
  });

  test('snapshot -a -i only annotates interactive', async () => {
    const screenshotPath = '/tmp/browse-test-annotated-i.png';
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-i', '-a', '-o', screenshotPath], bm, shutdown);
    expect(result).toContain('[button]');
    expect(result).toContain('[link]');
    expect(result).toContain('annotated screenshot');
    if (fs.existsSync(screenshotPath)) fs.unlinkSync(screenshotPath);
  });

  test('annotation overlays are cleaned up', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    await handleMetaCommand('snapshot', ['-a'], bm, shutdown);
    // Check that overlays are removed
    const overlays = await handleReadCommand('js', ['document.querySelectorAll(".__browse_annotation__").length'], bm);
    expect(overlays).toBe('0');
    // Clean up default file
    try { fs.unlinkSync('/tmp/browse-annotated.png'); } catch {}
  });
});

// ─── Cursor-Interactive ────────────────────────────────────────

describe('Cursor-interactive', () => {
  test('snapshot -C finds cursor:pointer elements', async () => {
    await handleWriteCommand('goto', [baseUrl + '/cursor-interactive.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-C'], bm, shutdown);
    expect(result).toContain('cursor-interactive');
    expect(result).toContain('@c');
    expect(result).toContain('cursor:pointer');
  });

  test('snapshot -C includes onclick elements', async () => {
    await handleWriteCommand('goto', [baseUrl + '/cursor-interactive.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-C'], bm, shutdown);
    expect(result).toContain('onclick');
  });

  test('snapshot -C includes tabindex elements', async () => {
    await handleWriteCommand('goto', [baseUrl + '/cursor-interactive.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-C'], bm, shutdown);
    expect(result).toContain('tabindex');
  });

  test('@c ref is clickable', async () => {
    await handleWriteCommand('goto', [baseUrl + '/cursor-interactive.html'], bm);
    const snap = await handleMetaCommand('snapshot', ['-C'], bm, shutdown);
    // Find a @c ref
    const cLine = snap.split('\n').find(l => l.includes('@c'));
    if (cLine) {
      const refMatch = cLine.match(/@(c\d+)/);
      if (refMatch) {
        const result = await handleWriteCommand('click', [`@${refMatch[1]}`], bm);
        expect(result).toContain('Clicked');
      }
    }
  });

  test('snapshot -i lists a clickable form whose inputs are named like DOM properties', async () => {
    await bm.getPage().setContent(
      '<form onclick="1"><input name="children"><input name="tagName"><input name="innerText"><span onclick="1">2 adults</span></form>',
    );
    const result = await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    expect(result).toMatch(/@c1 \[onclick\] "2 adults"/);
    const ref = result.match(/(@c2) \[onclick\] "2 adults"/)![1]!;
    expect(await handleReadCommand('attrs', [ref], bm)).toContain('onclick');
    expect(await handleReadCommand('text', [ref], bm)).toBe('2 adults');
  });

  test('snapshot -C on page with no cursor elements', async () => {
    await handleWriteCommand('goto', [baseUrl + '/empty.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-C'], bm, shutdown);
    // Should not contain cursor-interactive section
    expect(result).not.toContain('cursor-interactive');
  });

  test('snapshot -i -C combines both modes', async () => {
    await handleWriteCommand('goto', [baseUrl + '/cursor-interactive.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-i', '-C'], bm, shutdown);
    // Should have interactive elements (button, link)
    expect(result).toContain('[button]');
    expect(result).toContain('[link]');
    // And cursor-interactive section
    expect(result).toContain('cursor-interactive');
  });

  test('snapshot -i alone also includes cursor-interactive elements', async () => {
    await handleWriteCommand('goto', [baseUrl + '/cursor-interactive.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    // -i now auto-enables -C
    expect(result).toContain('[button]');
    expect(result).toContain('[link]');
    expect(result).toContain('cursor-interactive');
    expect(result).toContain('@c');
  });
});

// ─── Dropdown/Popover Detection ─────────────────────────────────

describe('Cursor scan on large pages', () => {
  test('refs point at the right siblings and ancestor styles are not read again for every element', async () => {
    const page = bm.getPage();
    await page.setContent(`<main>${'<div>'.repeat(20)}${Array.from({ length: 200 }, (_, i) =>
      `<p style="cursor:pointer">Item ${i}</p>`).join('')}${'</div>'.repeat(20)}</main>
      <section role="menu"><i role="menuitem">Choice</i><i role="note">Note</i></section>`);
    await page.evaluate(() => {
      const original = window.getComputedStyle;
      (window as any).__styleReads = 0;
      window.getComputedStyle = function (...args) {
        (window as any).__styleReads++;
        return original.apply(window, args);
      };
    });
    const result = await handleMetaCommand('snapshot', ['-C'], bm, shutdown);
    const refOf = (text: string) => result.split('\n').find(l => l.startsWith('@c') && l.endsWith(`"${text}"`))!.split(' ')[0];
    for (const text of ['Item 0', 'Item 137', 'Item 199', 'Choice']) {
      const target = await bm.resolveRef(refOf(text));
      if (!('locator' in target)) throw new Error(`${text} has no locator`);
      expect(await target.locator.innerText()).toBe(text);
    }
    expect(result).toContain('[popover-child, role=menuitem] "Choice"');
    expect(result.split('\n').some(l => l.startsWith('@c') && l.includes('"Note"'))).toBe(false);
    // About 230 elements: two reads each at most, where walking every ancestor took over 4,000
    expect(await page.evaluate(() => (window as any).__styleReads)).toBeLessThan(700);
  });
});

describe('Dropdown/popover detection', () => {
  test('snapshot -i auto-enables cursor scan and finds dropdown items', async () => {
    await handleWriteCommand('goto', [baseUrl + '/dropdown.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    // Should find standard interactive elements
    expect(result).toContain('[button]');
    expect(result).toContain('[link]');
    expect(result).toContain('[textbox]');
    // Should also find cursor-interactive dropdown items
    expect(result).toContain('cursor-interactive');
    expect(result).toContain('@c');
    expect(result).toContain('Alice Johnson');
    expect(result).toContain('Bob Smith');
  });

  test('dropdown items in floating container are tagged as popover-child', async () => {
    await handleWriteCommand('goto', [baseUrl + '/dropdown.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    expect(result).toContain('popover-child');
  });

  test('dropdown items with role="option" in portal are captured', async () => {
    await handleWriteCommand('goto', [baseUrl + '/dropdown.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    // Dave Wilson has role="option" — should be captured even though it has a role
    expect(result).toContain('Dave Wilson');
  });

  test('static text in dropdown without interactivity is NOT captured', async () => {
    await handleWriteCommand('goto', [baseUrl + '/dropdown.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    // "No results? Try a different search." has no cursor:pointer, no onclick, no tabindex
    expect(result).not.toContain('No results');
  });

  test('@c ref from dropdown is clickable', async () => {
    await handleWriteCommand('goto', [baseUrl + '/dropdown.html'], bm);
    const snap = await handleMetaCommand('snapshot', ['-i'], bm, shutdown);
    // Find a @c ref for Alice
    const aliceLine = snap.split('\n').find(l => l.includes('@c') && l.includes('Alice'));
    expect(aliceLine).toBeTruthy();
    const refMatch = aliceLine!.match(/@(c\d+)/);
    expect(refMatch).toBeTruthy();
    const result = await handleWriteCommand('click', [`@${refMatch![1]}`], bm);
    expect(result).toContain('Clicked');
  });

  test('snapshot -C still works standalone without -i', async () => {
    await handleWriteCommand('goto', [baseUrl + '/dropdown.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-C'], bm, shutdown);
    expect(result).toContain('cursor-interactive');
    expect(result).toContain('Alice Johnson');
    // Without -i, should include non-interactive ARIA elements too
    expect(result).toContain('[heading]');
  });
});

// ─── Snapshot Error Paths ───────────────────────────────────────

describe('Snapshot errors', () => {
  test('unknown flag throws', async () => {
    try {
      await handleMetaCommand('snapshot', ['--bogus'], bm, shutdown);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Unknown snapshot flag');
    }
  });

  test('-d without number throws', async () => {
    try {
      await handleMetaCommand('snapshot', ['-d'], bm, shutdown);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  test('-s without selector throws', async () => {
    try {
      await handleMetaCommand('snapshot', ['-s'], bm, shutdown);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  test('-s with nonexistent selector throws', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    try {
      await handleMetaCommand('snapshot', ['-s', '#nonexistent-element-12345'], bm, shutdown);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Selector not found');
    }
  });

  test('-o without path throws', async () => {
    try {
      await handleMetaCommand('snapshot', ['-o'], bm, shutdown);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });
});

// ─── Quoted YAML ARIA Names (#5065) ────────────────────────────

describe('Snapshot quoted ARIA names (#5065)', () => {
  test('snapshot preserves elements whose accessible names trigger Playwright YAML quoting', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot-quoted-names.html'], bm);
    const full = await handleMetaCommand('snapshot', [], bm, shutdown);

    expect(full).toContain('[heading] "Section 1: Overview" [level=1]');
    expect(full).toContain('[heading] "Step 2: Details" [level=2]');
    expect(full).toContain('[textbox] "Plain question?"');
    expect(full).toContain('[textbox] "Which colour: dark OR light?"');
    expect(full).toContain(`[textbox] "Ann's answer: yes"`);
    expect(full).toContain('[textbox] "Email: work"');
    expect(full).toContain('[checkbox] "Option: A" [checked] [disabled]');
    expect(full).toContain('[button] "Say "hello""');
    expect(full).toContain(`[button] "Say "hello": Ann's turn"`);
    expect(full).toContain('[button] "Action: disabled" [disabled]');
    expect(full).toContain('[button] "Format {json}"');
    expect(full).toContain('[button] "Run `cmd`"');
    expect(full).toContain('[link] "Step 1: start"');
    expect(full).toContain('[link] "Issue #5065"');
    expect(full).toContain('[link] "Trailing:"');
    expect(full).toContain('[region] "Region: Alpha"');
    expect(full).toContain('[button] "Inner: Go"');

    // Metadata lines (- /url, - /placeholder) must never become refs
    expect(full).not.toContain('[/url]');
    expect(full).not.toContain('[/placeholder]');
  });

  test('snapshot -i keeps interactive controls with ": ", apostrophes, and quotes, and resolves their @refs', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot-quoted-names.html'], bm);
    const snap = await handleMetaCommand('snapshot', ['-i'], bm, shutdown);

    const findRef = (role: string, name: string): string => {
      const line = snap.split('\n').find(l => l.includes(`[${role}] "${name}"`));
      expect(line).toBeDefined();
      const match = line!.match(/@(e\d+)/);
      expect(match).not.toBeNull();
      return `@${match![1]}`;
    };

    const colonInputRef = findRef('textbox', 'Which colour: dark OR light?');
    const apostropheInputRef = findRef('textbox', "Ann's answer: yes");
    const emailInputRef = findRef('textbox', 'Email: work');
    const colonLinkRef = findRef('link', 'Step 1: start');
    const hashLinkRef = findRef('link', 'Issue #5065');
    const quoteColonBtnRef = findRef('button', `Say "hello": Ann's turn`);
    const nestedBtnRef = findRef('button', 'Inner: Go');

    expect(snap).not.toContain('[heading]');
    expect(snap).not.toContain('[region]');

    await handleWriteCommand('fill', [colonInputRef, 'dark'], bm);
    await handleWriteCommand('fill', [apostropheInputRef, 'confirmed'], bm);
    await handleWriteCommand('fill', [emailInputRef, 'dev@example.com'], bm);
    await handleWriteCommand('hover', [quoteColonBtnRef], bm);
    await handleWriteCommand('click', [nestedBtnRef], bm);

    const colonVal = await handleReadCommand('js', ['document.getElementById("colon-input").value'], bm);
    const apostropheVal = await handleReadCommand('js', ['document.getElementById("apostrophe-input").value'], bm);
    const emailVal = await handleReadCommand('js', ['document.getElementById("placeholder-input").value'], bm);
    const clickedLog = await handleReadCommand('js', ['document.getElementById("clicked-log").textContent'], bm);
    const linkAttrs = await handleReadCommand('attrs', [colonLinkRef], bm);
    const hashAttrs = await handleReadCommand('attrs', [hashLinkRef], bm);

    expect(colonVal).toBe('dark');
    expect(apostropheVal).toBe('confirmed');
    expect(emailVal).toBe('dev@example.com');
    expect(clickedLog).toBe('nested-clicked');
    expect(linkAttrs).toContain('/a');
    expect(hashAttrs).toContain('/issue');
  });

  test('splitForScoped preserves embedded double quotes in trusted interactive header', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot-quoted-names.html'], bm);
    const { handleSnapshot } = await import('../src/snapshot');
    const scoped = await handleSnapshot(['-i'], bm.getActiveSession(), { splitForScoped: true });
    const trustedHeader = scoped.split('═══ BEGIN UNTRUSTED WEB CONTENT ═══')[0];
    expect(trustedHeader).toContain('[button] "Say "hello""');
    expect(trustedHeader).toContain(`[button] "Say "hello": Ann's turn"`);
    expect(trustedHeader).toContain('[textbox] "Which colour: dark OR light?"');
  });
});

// ─── Combined Flags ─────────────────────────────────────────────

describe('Snapshot combined flags', () => {
  test('-i -c -d 2 combines all filters', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const result = await handleMetaCommand('snapshot', ['-i', '-c', '-d', '2'], bm, shutdown);
    // Should be filtered to interactive, compact, shallow
    expect(result).toContain('[button]');
    expect(result).toContain('[link]');
    // Should NOT contain deep nested non-interactive elements
    expect(result).not.toContain('[heading]');
  });

  test('closetab last tab auto-creates new', async () => {
    // Get down to 1 tab
    const tabs = await bm.getTabListWithTitles();
    for (let i = 1; i < tabs.length; i++) {
      await bm.closeTab(tabs[i].id);
    }
    expect(bm.getTabCount()).toBe(1);
    // Close the last tab
    const lastTab = (await bm.getTabListWithTitles())[0];
    await bm.closeTab(lastTab.id);
    // Should have auto-created a new tab
    expect(bm.getTabCount()).toBe(1);
  });
});
