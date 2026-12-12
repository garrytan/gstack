/**
 * Integration tests for all browse commands
 *
 * Tests run against a local test server serving fixture HTML files.
 * A real browse server is started and commands are sent via the CLI HTTP interface.
 */

import * as os from 'os';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { startTestServer } from './test-server';
import { BrowserManager } from '../src/browser-manager';
import { resolveServerScript } from '../src/cli';
import { handleReadCommand as _handleReadCommand, parseOutArgs, hasOutArg, resultToString } from '../src/read-commands';
import { handleWriteCommand as _handleWriteCommand } from '../src/write-commands';
import { handleMetaCommand } from '../src/meta-commands';
import { WRITE_COMMANDS, READ_COMMANDS, META_COMMANDS, PAGE_CONTENT_COMMANDS, isPageContentInvocation, wrapUntrustedContent } from '../src/commands';
import { consoleBuffer, networkBuffer, dialogBuffer, addConsoleEntry, addNetworkEntry, addDialogEntry, CircularBuffer, formatNetworkLogLine } from '../src/buffers';
import * as fs from 'fs';
import { spawn } from 'child_process';
import { isProcessAlive } from '../src/error-handling';
import * as path from 'path';
import * as os from 'os';

// Temp files live under os.tmpdir(), never a hardcoded /tmp: macOS points
// tmpdir at a per-user private dir, and syscall-supervised sandboxes
// (Vercel) blanket-deny access(2) under /tmp for busy processes while
// honoring TMPDIR overrides. Hardcoded /tmp is a portability smell.
const tmpp = (name: string) => path.join(os.tmpdir(), name);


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


// Thin wrappers that bridge old test calls (bm as 3rd arg) to new signatures (session + bm)
const handleReadCommand = (cmd: string, args: string[], b: BrowserManager) =>
  _handleReadCommand(cmd, args, b.getActiveSession(), b);
const handleWriteCommand = (cmd: string, args: string[], b: BrowserManager) =>
  _handleWriteCommand(cmd, args, b.getActiveSession(), b);

// Chain routes every subcommand through the server's executeCommand pipeline in
// production (the direct-dispatch fallback was deleted — it skipped the security
// gates). Tests mirror the pipeline minimally: real handlers + trust-wrapping,
// server-shaped {status, result} envelope.
function makeChainExecute(b: BrowserManager) {
  return async (body: { command: string; args?: string[] }) => {
    const name = body.command;
    const args = body.args ?? [];
    try {
      let result: string;
      if (WRITE_COMMANDS.has(name)) {
        result = await _handleWriteCommand(name, args, b.getActiveSession(), b);
      } else if (READ_COMMANDS.has(name)) {
        result = await _handleReadCommand(name, args, b.getActiveSession(), b);
        if (PAGE_CONTENT_COMMANDS.has(name)) {
          result = wrapUntrustedContent(result, b.getCurrentUrl());
        }
      } else if (META_COMMANDS.has(name)) {
        result = await handleMetaCommand(name, args, b, async () => {});
      } else {
        return { status: 404, result: JSON.stringify({ error: `Unknown command: ${name}` }) };
      }
      return { status: 200, result };
    } catch (err: any) {
      return { status: 500, result: JSON.stringify({ error: err.message }) };
    }
  };
}
const chainMeta = (b: BrowserManager, args: string[]) =>
  handleMetaCommand('chain', args, b, async () => {}, null, { executeCommand: makeChainExecute(b) });

// ─── Pure arg-parser + result-conversion unit tests (no browser) ───
describe('parseOutArgs / hasOutArg', () => {
  test('--out <path> splits the flag from the positional', () => {
    expect(parseOutArgs(['expr', '--out', '/tmp/x'])).toEqual({ outPath: '/tmp/x', raw: false, rest: ['expr'] });
  });

  test('--out=<path> form is equivalent', () => {
    expect(parseOutArgs(['expr', '--out=/tmp/x'])).toEqual({ outPath: '/tmp/x', raw: false, rest: ['expr'] });
  });

  test('flag ordering does not matter', () => {
    expect(parseOutArgs(['--out', '/tmp/x', 'expr'])).toEqual({ outPath: '/tmp/x', raw: false, rest: ['expr'] });
  });

  test('--raw and --raw=true|false', () => {
    expect(parseOutArgs(['e', '--out', '/tmp/x', '--raw']).raw).toBe(true);
    expect(parseOutArgs(['e', '--out', '/tmp/x', '--raw=true']).raw).toBe(true);
    expect(parseOutArgs(['e', '--out', '/tmp/x', '--raw=false']).raw).toBe(false);
  });

  test('repeated --out throws', () => {
    expect(() => parseOutArgs(['e', '--out', '/a', '--out', '/b'])).toThrow(/more than once/);
  });

  test('--out with a missing value throws', () => {
    expect(() => parseOutArgs(['e', '--out'])).toThrow(/requires a file path/);
    expect(() => parseOutArgs(['e', '--out', '--raw'])).toThrow(/requires a file path/);
    expect(() => parseOutArgs(['e', '--out='])).toThrow(/requires a file path/);
  });

  test('bad --raw value throws', () => {
    expect(() => parseOutArgs(['e', '--out', '/a', '--raw=maybe'])).toThrow(/--raw must be true or false/);
  });

  test('hasOutArg matches --out and --out= exactly, not lookalikes', () => {
    expect(hasOutArg(['a', '--out', 'b'])).toBe(true);
    expect(hasOutArg(['a', '--out=b'])).toBe(true);
    expect(hasOutArg(['a'])).toBe(false);
    expect(hasOutArg(['a', '--output', 'b'])).toBe(false);
    expect(hasOutArg(['a', '--outx'])).toBe(false);
  });
});

describe('resultToString — byte-for-byte with pre-refactor behavior', () => {
  test('null becomes "null" (typeof null === object → JSON.stringify)', () => {
    expect(resultToString(null)).toBe('null');
  });
  test('undefined becomes empty string', () => {
    expect(resultToString(undefined)).toBe('');
  });
  test('objects are pretty-printed JSON', () => {
    expect(resultToString({ a: 1 })).toBe(JSON.stringify({ a: 1 }, null, 2));
  });
  test('primitives use String()', () => {
    expect(resultToString(42)).toBe('42');
    expect(resultToString(true)).toBe('true');
  });
});

let testServer: ReturnType<typeof startTestServer>;
let bm: BrowserManager;
let baseUrl: string;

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

// ─── Navigation ─────────────────────────────────────────────────

describe('Navigation', () => {
  test('goto navigates to URL', async () => {
    const result = await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    expect(result).toContain('Navigated to');
    expect(result).toContain('200');
  });

  test('url returns current URL', async () => {
    const result = await handleMetaCommand('url', [], bm, async () => {});
    expect(result).toContain('/basic.html');
  });

  test('back goes back', async () => {
    await handleWriteCommand('goto', [baseUrl + '/forms.html'], bm);
    const result = await handleWriteCommand('back', [], bm);
    expect(result).toContain('Back');
  });

  test('forward goes forward', async () => {
    const result = await handleWriteCommand('forward', [], bm);
    expect(result).toContain('Forward');
  });

  test('reload reloads page', async () => {
    const result = await handleWriteCommand('reload', [], bm);
    expect(result).toContain('Reloaded');
  });
});

// ─── Content Extraction ─────────────────────────────────────────

describe('Content extraction', () => {
  beforeAll(async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
  });

  test('text returns cleaned page text', async () => {
    const result = await handleReadCommand('text', [], bm);
    expect(result).toContain('Hello World');
    expect(result).toContain('Item one');
    expect(result).not.toContain('<h1>');
  });

  test('html returns full page HTML', async () => {
    const result = await handleReadCommand('html', [], bm);
    expect(result).toContain('<!DOCTYPE html>');
    expect(result).toContain('<h1 id="title">Hello World</h1>');
  });

  test('html with selector returns element innerHTML', async () => {
    const result = await handleReadCommand('html', ['#content'], bm);
    expect(result).toContain('Some body text here.');
    expect(result).toContain('<li>Item one</li>');
  });

  test('links returns all links', async () => {
    const result = await handleReadCommand('links', [], bm);
    expect(result).toContain('Page 1');
    expect(result).toContain('Page 2');
    expect(result).toContain('External');
    expect(result).toContain('→');
  });

  test('forms discovers form fields', async () => {
    await handleWriteCommand('goto', [baseUrl + '/forms.html'], bm);
    const result = await handleReadCommand('forms', [], bm);
    const forms = JSON.parse(result);
    expect(forms.length).toBe(2);
    expect(forms[0].id).toBe('login-form');
    expect(forms[0].method).toBe('post');
    expect(forms[0].fields.length).toBeGreaterThanOrEqual(2);
    expect(forms[1].id).toBe('profile-form');

    // Check field discovery
    const emailField = forms[0].fields.find((f: any) => f.name === 'email');
    expect(emailField).toBeDefined();
    expect(emailField.type).toBe('email');
    expect(emailField.required).toBe(true);
  });

  test('accessibility returns ARIA tree', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const result = await handleReadCommand('accessibility', [], bm);
    expect(result).toContain('Hello World');
  });
});

// ─── JavaScript / CSS / Attrs ───────────────────────────────────

describe('Inspection', () => {
  beforeAll(async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
  });

  test('js evaluates expression', async () => {
    const result = await handleReadCommand('js', ['document.title'], bm);
    expect(result).toBe('Test Page - Basic');
  });

  test('js returns objects as JSON', async () => {
    const result = await handleReadCommand('js', ['({a: 1, b: 2})'], bm);
    const obj = JSON.parse(result);
    expect(obj.a).toBe(1);
    expect(obj.b).toBe(2);
  });

  test('js supports await expressions', async () => {
    const result = await handleReadCommand('js', ['await Promise.resolve(42)'], bm);
    expect(result).toBe('42');
  });

  test('js returns await expression values when strings hold keywords or semicolons', async () => {
    const result = await handleReadCommand(
      'js',
      ["await fetch('/basic.html?for=you;try').then(r => r.status)"],
      bm,
    );
    expect(result).toBe('200');
  });

  test('js does not false-positive on await substring', async () => {
    const result = await handleReadCommand('js', ['(() => { const awaitable = 5; return awaitable })()'], bm);
    expect(result).toBe('5');
  });

  test('eval supports await in single-line file', async () => {
    const tmp = tmpp('eval-await-test.js');
    fs.writeFileSync(tmp, 'await Promise.resolve("hello from eval")');
    try {
      const result = await handleReadCommand('eval', [tmp], bm);
      expect(result).toBe('hello from eval');
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  test('eval does not wrap when await is only in a comment', async () => {
    const tmp = tmpp('eval-comment-test.js');
    fs.writeFileSync(tmp, '// no need to await this\ndocument.title');
    try {
      const result = await handleReadCommand('eval', [tmp], bm);
      expect(result).toBe('Test Page - Basic');
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  test('eval multi-line with await and explicit return', async () => {
    const tmp = tmpp('eval-multiline-await.js');
    fs.writeFileSync(tmp, 'const data = await Promise.resolve("multi");\nreturn data;');
    try {
      const result = await handleReadCommand('eval', [tmp], bm);
      expect(result).toBe('multi');
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  test('eval multi-line with await but no return gives empty string', async () => {
    const tmp = tmpp('eval-multiline-no-return.js');
    fs.writeFileSync(tmp, 'const data = await Promise.resolve("lost");\ndata;');
    try {
      const result = await handleReadCommand('eval', [tmp], bm);
      expect(result).toBe('');
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  test('js handles multi-line with await', async () => {
    const code = 'const x = await Promise.resolve(42);\nreturn x;';
    const result = await handleReadCommand('js', [code], bm);
    expect(result).toBe('42');
  });

  test('js handles await with semicolons', async () => {
    const result = await handleReadCommand('js', ['const x = await Promise.resolve(5); return x + 1;'], bm);
    expect(result).toBe('6');
  });

  test('js handles await with statement keywords', async () => {
    const result = await handleReadCommand('js', ['const res = await Promise.resolve("ok"); return res;'], bm);
    expect(result).toBe('ok');
  });

  test('js still works for simple expressions', async () => {
    const result = await handleReadCommand('js', ['1 + 2'], bm);
    expect(result).toBe('3');
  });

  // ─── js/eval --out (render-to-file) ───────────────────────────

  test('js (no --out) returns a multi-MB string without truncation', async () => {
    // Handler-level guarantee: the result is not sliced/capped before return.
    // (Full HTTP egress path is exercised elsewhere; this pins the handler.)
    const result = await handleReadCommand('js', ["'x'.repeat(3 * 1024 * 1024)"], bm);
    expect(result.length).toBe(3 * 1024 * 1024);
  });

  test('js --out writes the result to disk and returns a short status, not the payload', async () => {
    const out = tmpp(`browse-out-large-${Date.now()}.txt`);
    try {
      const result = await handleReadCommand('js', ["'y'.repeat(2 * 1024 * 1024)", '--out', out], bm);
      expect(result).toContain('JS result written:');
      expect(result).toContain(out);
      expect(result).toContain(`(${2 * 1024 * 1024} bytes)`);
      expect(result.length).toBeLessThan(200); // status, not the 2MB payload
      expect(fs.statSync(out).size).toBe(2 * 1024 * 1024);
    } finally {
      fs.rmSync(out, { force: true });
    }
  });

  test('js --out decodes a base64 PNG data URL to real bytes', async () => {
    // 1x1 transparent PNG.
    const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const out = tmpp(`browse-out-png-${Date.now()}.png`);
    try {
      const result = await handleReadCommand('js', [`'data:image/png;base64,' + '${b64}'`, '--out', out], bm);
      const buf = fs.readFileSync(out);
      // PNG magic bytes: 89 50 4E 47
      expect([buf[0], buf[1], buf[2], buf[3]]).toEqual([0x89, 0x50, 0x4e, 0x47]);
      const expectedLen = Buffer.from(b64, 'base64').length;
      expect(buf.length).toBe(expectedLen);
      expect(result).toContain(`(${expectedLen} bytes)`);
    } finally {
      fs.rmSync(out, { force: true });
    }
  });

  test('js --out --raw writes the literal data-URL string (no decode)', async () => {
    const dataUrl = 'data:text/plain;base64,aGVsbG8=';
    const out = tmpp(`browse-out-raw-${Date.now()}.txt`);
    try {
      await handleReadCommand('js', [`'${dataUrl}'`, '--out', out, '--raw'], bm);
      expect(fs.readFileSync(out, 'utf-8')).toBe(dataUrl);
    } finally {
      fs.rmSync(out, { force: true });
    }
  });

  test('js --out throws on a malformed base64 data URL instead of writing corrupt bytes', async () => {
    const out = tmpp(`browse-out-bad-${Date.now()}.png`);
    try {
      await expect(
        handleReadCommand('js', ["'data:image/png;base64,!!!not-base64!!!'", '--out', out], bm)
      ).rejects.toThrow(/malformed base64/);
      expect(fs.existsSync(out)).toBe(false);
    } finally {
      fs.rmSync(out, { force: true });
    }
  });

  test('js --out rejects a path outside the safe directories', async () => {
    await expect(
      handleReadCommand('js', ['1 + 1', '--out', '/etc/browse-should-not-write.txt'], bm)
    ).rejects.toThrow();
  });

  test('js --out creates a missing parent directory', async () => {
    // validateOutputPath resolves the parent's realpath, so it permits one level
    // of missing dir under a safe root (/tmp). mkdir then materializes it.
    const root = tmpp(`browse-out-nested-${Date.now()}`);
    const out = `${root}/result.txt`;
    try {
      await handleReadCommand('js', ["'nested'", '--out', out], bm);
      expect(fs.readFileSync(out, 'utf-8')).toBe('nested');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('eval --out writes the file result to disk (parity with js)', async () => {
    const script = tmpp(`browse-eval-out-src-${Date.now()}.js`);
    const out = tmpp(`browse-eval-out-${Date.now()}.txt`);
    fs.writeFileSync(script, "'from eval'");
    try {
      const result = await handleReadCommand('eval', [script, '--out', out], bm);
      expect(result).toContain('Eval result written:');
      expect(fs.readFileSync(out, 'utf-8')).toBe('from eval');
    } finally {
      fs.rmSync(script, { force: true });
      fs.rmSync(out, { force: true });
    }
  });

  test('css returns computed property', async () => {
    const result = await handleReadCommand('css', ['h1', 'color'], bm);
    // Navy color
    expect(result).toContain('0, 0, 128');
  });

  test('css returns font-family', async () => {
    const result = await handleReadCommand('css', ['body', 'font-family'], bm);
    expect(result).toContain('Helvetica');
  });

  test('attrs returns element attributes', async () => {
    const result = await handleReadCommand('attrs', ['#content'], bm);
    const attrs = JSON.parse(result);
    expect(attrs.id).toBe('content');
    expect(attrs['data-testid']).toBe('main-content');
    expect(attrs['data-version']).toBe('1.0');
  });
});

// ─── Interaction ────────────────────────────────────────────────

describe('Interaction', () => {
  test('fill + click works on form', async () => {
    await handleWriteCommand('goto', [baseUrl + '/forms.html'], bm);

    let result = await handleWriteCommand('fill', ['#email', 'test@example.com'], bm);
    expect(result).toContain('Filled');

    result = await handleWriteCommand('fill', ['#password', 'secret123'], bm);
    expect(result).toContain('Filled');

    // Verify values were set
    const emailVal = await handleReadCommand('js', ['document.querySelector("#email").value'], bm);
    expect(emailVal).toBe('test@example.com');

    result = await handleWriteCommand('click', ['#login-btn'], bm);
    expect(result).toContain('Clicked');
  });

  test('select works on dropdown', async () => {
    await handleWriteCommand('goto', [baseUrl + '/forms.html'], bm);
    const result = await handleWriteCommand('select', ['#role', 'admin'], bm);
    expect(result).toContain('Selected');

    const val = await handleReadCommand('js', ['document.querySelector("#role").value'], bm);
    expect(val).toBe('admin');
  });

  test('click on option ref auto-routes to selectOption', async () => {
    await handleWriteCommand('goto', [baseUrl + '/forms.html'], bm);
    // Reset select to default
    await handleReadCommand('js', ['document.querySelector("#role").value = ""'], bm);
    const snap = await handleMetaCommand('snapshot', [], bm, async () => {});
    // Find an option ref (e.g., "Admin" option)
    const optionLine = snap.split('\n').find((l: string) => l.includes('[option]') && l.includes('"Admin"'));
    expect(optionLine).toBeDefined();
    const refMatch = optionLine!.match(/@(e\d+)/);
    expect(refMatch).toBeDefined();
    const ref = `@${refMatch![1]}`;
    const result = await handleWriteCommand('click', [ref], bm);
    expect(result).toContain('auto-routed');
    expect(result).toContain('Selected');
    // Verify the select value actually changed
    const val = await handleReadCommand('js', ['document.querySelector("#role").value'], bm);
    expect(val).toBe('admin');
  });

  test('click CSS selector on option gives helpful error', async () => {
    await handleWriteCommand('goto', [baseUrl + '/forms.html'], bm);
    try {
      await handleWriteCommand('click', ['option[value="admin"]'], bm);
      expect(true).toBe(false); // Should not reach here
    } catch (err: any) {
      expect(err.message).toContain('select');
      expect(err.message).toContain('option');
    }
  }, 15000);

  test('hover works', async () => {
    const result = await handleWriteCommand('hover', ['h1'], bm);
    expect(result).toContain('Hovered');
  });

  test('wait finds existing element', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const result = await handleWriteCommand('wait', ['#title'], bm);
    expect(result).toContain('appeared');
  });

  test('scroll works', async () => {
    const result = await handleWriteCommand('scroll', ['footer'], bm);
    expect(result).toBe('Scrolled footer into view');
  });

  test('scroll keeps its selector beside --times and --wait', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    expect(await handleWriteCommand('scroll', ['footer', '--times', '2', '--wait', '10'], bm)).toBe('Scrolled 2 times (footer) with 10ms delay');
    expect(await handleWriteCommand('scroll', ['footer', '--times', '2'], bm)).toBe('Scrolled 2 times (footer) with 1000ms delay');
    expect(await handleWriteCommand('scroll', ['--times', '2', 'footer'], bm)).toBe('Scrolled 2 times (footer) with 1000ms delay');
    expect(await handleWriteCommand('scroll', ['--wait', '5', '--times', '2'], bm)).toBe('Scrolled 2 times with 5ms delay');
  });

  test('viewport changes size', async () => {
    const result = await handleWriteCommand('viewport', ['375x812'], bm);
    expect(result).toContain('Viewport set');

    const size = await handleReadCommand('js', ['`${window.innerWidth}x${window.innerHeight}`'], bm);
    expect(size).toBe('375x812');

    // Reset
    await handleWriteCommand('viewport', ['1280x720'], bm);
  });

  test('type and press work', async () => {
    await handleWriteCommand('goto', [baseUrl + '/forms.html'], bm);
    await handleWriteCommand('click', ['#name'], bm);

    const result = await handleWriteCommand('type', ['John Doe'], bm);
    expect(result).toContain('Typed');

    const val = await handleReadCommand('js', ['document.querySelector("#name").value'], bm);
    expect(val).toBe('John Doe');
  });

  test('type --selector types into that element, not the focused one (#2936)', async () => {
    await handleWriteCommand('goto', [baseUrl + '/forms.html'], bm);
    await handleWriteCommand('click', ['#email'], bm);
    const result = await handleWriteCommand('type', ['--selector', '#name', 'Jane', 'Roe'], bm);
    expect(result).toBe('Typed 8 characters into #name');
    expect(await handleReadCommand('js', ['document.querySelector("#name").value'], bm)).toBe('Jane Roe');
    expect(await handleReadCommand('js', ['document.querySelector("#email").value'], bm)).toBe('');
  });

  test('bare type keeps typing selector-looking text literally, with a hint and no refusal', async () => {
    await handleWriteCommand('goto', [baseUrl + '/forms.html'], bm);
    await handleWriteCommand('click', ['#bio'], bm);
    const result = await handleWriteCommand('type', ['#name', 'secret-value'], bm);
    expect(result).toContain('Typed 18 characters into the focused element');
    expect(result).toContain("hint: \"#name\" looks like a CSS selector. To type into that element: browse type --selector '#name' <text>");
    expect(result).not.toContain('secret-value');
    expect(await handleReadCommand('js', ['document.querySelector("#bio").value'], bm)).toBe('#name secret-value');
    expect(await handleReadCommand('js', ['document.querySelector("#name").value'], bm)).toBe('');
  });

  test('prettyscreenshot --hide keeps a trailing image path as the output path (#1419)', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const out = path.join(os.tmpdir(), `pretty-hide-${process.pid}.png`);
    fs.rmSync(out, { force: true });
    try {
      const result = await handleWriteCommand('prettyscreenshot', ['--hide', '#title', '#content', out], bm);
      expect(result).toContain(out);
      expect(fs.existsSync(out)).toBe(true);
      expect(await handleReadCommand('js', ['getComputedStyle(document.querySelector("#content")).display'], bm)).toBe('none');
    } finally {
      fs.rmSync(out, { force: true });
    }
  });

  test('type -- types text that starts with -- literally; plain text gets no hint', async () => {
    await handleWriteCommand('goto', [baseUrl + '/forms.html'], bm);
    await handleWriteCommand('click', ['#bio'], bm);
    expect(await handleWriteCommand('type', ['--', '--selector', 'x'], bm)).toBe('Typed 12 characters');
    expect(await handleReadCommand('js', ['document.querySelector("#bio").value'], bm)).toBe('--selector x');
    await expect(handleWriteCommand('type', ['--selector'], bm)).rejects.toThrow('Usage: browse type [--selector <sel>] [--] <text>');
    await expect(handleWriteCommand('type', ['--selector', '#name'], bm)).rejects.toThrow('Usage');
  });
});

// ─── SPA / Console / Network ───────────────────────────────────

describe('SPA and buffers', () => {
  test('wait handles delayed rendering', async () => {
    await handleWriteCommand('goto', [baseUrl + '/spa.html'], bm);
    const result = await handleWriteCommand('wait', ['.loaded'], bm);
    expect(result).toContain('appeared');

    const text = await handleReadCommand('text', [], bm);
    expect(text).toContain('SPA Content Loaded');
  });

  test('console captures messages', async () => {
    const result = await handleReadCommand('console', [], bm);
    expect(result).toContain('[SPA] Starting render');
    expect(result).toContain('[SPA] Render complete');
  });

  test('console --clear clears buffer', async () => {
    const result = await handleReadCommand('console', ['--clear'], bm);
    expect(result).toContain('cleared');

    const after = await handleReadCommand('console', [], bm);
    expect(after).toContain('no console messages');
  });

  test('network captures requests', async () => {
    const result = await handleReadCommand('network', [], bm);
    expect(result).toContain('GET');
    expect(result).toContain('/spa.html');
  });

  test('network --clear clears buffer', async () => {
    const result = await handleReadCommand('network', ['--clear'], bm);
    expect(result).toContain('cleared');
  });

  test('concurrent GET + POST to same URL keep matched status and size in both completion orders', async () => {
    const fakeBm = new BrowserManager();
    const listeners: Record<string, Array<(arg: unknown) => void>> = {};
    const fakePage = {
      on(event: string, fn: (arg: unknown) => void) {
        (listeners[event] ||= []).push(fn);
      },
      emit(event: string, arg: unknown) {
        for (const fn of listeners[event] || []) fn(arg);
      },
    };
    const fakeSession = {
      getPage: () => fakePage,
      getActiveFrameOrPage: () => fakePage,
    } as any;
    (fakeBm as any).pages = new Map([[1, fakePage]]);
    (fakeBm as any).tabSessions = new Map([[1, fakeSession]]);
    (fakeBm as any).activeTabId = 1;
    (fakeBm as unknown as { wirePageEvents: (p: unknown) => void }).wirePageEvents(fakePage);

    const makeReq = (method: string, url: string, responseBodySize: number) => ({
      method: () => method,
      url: () => url,
      isNavigationRequest: () => false,
      sizes: async () => ({
        requestBodySize: 0,
        requestHeadersSize: 0,
        responseBodySize,
        responseHeadersSize: 0,
      }),
      failure: () => null,
    });
    const makeRes = (req: ReturnType<typeof makeReq>, status: number) => ({
      request: () => req,
      url: () => req.url(),
      status: () => status,
    });

    try {
      // Order 1: start GET then POST /data; finish GET 200/20B first, then POST 500/33B
      networkBuffer.clear();
      const get1 = makeReq('GET', 'https://example.test/data', 20);
      const post1 = makeReq('POST', 'https://example.test/data', 33);
      fakePage.emit('request', get1);
      fakePage.emit('request', post1);
      fakePage.emit('response', makeRes(get1, 200));
      fakePage.emit('requestfinished', get1);
      fakePage.emit('response', makeRes(post1, 500));
      fakePage.emit('requestfinished', post1);
      await new Promise(r => setTimeout(r, 20));

      const out1 = await _handleReadCommand('network', [], fakeSession, fakeBm);
      const lines1 = out1.split('\n');
      expect(lines1.find(l => l.startsWith('GET https://example.test/data'))).toMatch(/→ 200 \(\d+ms, 20B\)/);
      expect(lines1.find(l => l.startsWith('POST https://example.test/data'))).toMatch(/→ 500 \(\d+ms, 33B\)/);

      // Order 2: start GET then POST /data; finish POST 500/33B first, then GET 200/20B
      networkBuffer.clear();
      const get2 = makeReq('GET', 'https://example.test/data', 20);
      const post2 = makeReq('POST', 'https://example.test/data', 33);
      fakePage.emit('request', get2);
      fakePage.emit('request', post2);
      fakePage.emit('response', makeRes(post2, 500));
      fakePage.emit('requestfinished', post2);
      fakePage.emit('response', makeRes(get2, 200));
      fakePage.emit('requestfinished', get2);
      await new Promise(r => setTimeout(r, 20));

      const out2 = await _handleReadCommand('network', [], fakeSession, fakeBm);
      const lines2 = out2.split('\n');
      expect(lines2.find(l => l.startsWith('GET https://example.test/data'))).toMatch(/→ 200 \(\d+ms, 20B\)/);
      expect(lines2.find(l => l.startsWith('POST https://example.test/data'))).toMatch(/→ 500 \(\d+ms, 33B\)/);
    } finally {
      networkBuffer.clear();
    }
  });

  test('network captures requestfailed and preserves 0B empty body / 0ms duration', async () => {
    const fakeBm = new BrowserManager();
    const listeners: Record<string, Array<(arg: unknown) => void>> = {};
    const fakePage = {
      on(event: string, fn: (arg: unknown) => void) {
        (listeners[event] ||= []).push(fn);
      },
      emit(event: string, arg: unknown) {
        for (const fn of listeners[event] || []) fn(arg);
      },
    };
    const fakeSession = {
      getPage: () => fakePage,
      getActiveFrameOrPage: () => fakePage,
    } as any;
    (fakeBm as any).pages = new Map([[1, fakePage]]);
    (fakeBm as any).tabSessions = new Map([[1, fakeSession]]);
    (fakeBm as any).activeTabId = 1;
    (fakeBm as unknown as { wirePageEvents: (p: unknown) => void }).wirePageEvents(fakePage);

    try {
      networkBuffer.clear();
      const failedReq = {
        method: () => 'POST',
        url: () => 'https://example.test/fail',
        isNavigationRequest: () => false,
        failure: () => ({ errorText: 'net::ERR_CONNECTION_REFUSED' }),
      };
      const failedNoReasonReq = {
        method: () => 'GET',
        url: () => 'https://example.test/fail-plain',
        isNavigationRequest: () => false,
        failure: () => null,
      };
      const emptyReq = {
        method: () => 'DELETE',
        url: () => 'https://example.test/empty',
        isNavigationRequest: () => false,
        sizes: async () => ({
          requestBodySize: 0,
          requestHeadersSize: 0,
          responseBodySize: 0,
          responseHeadersSize: 0,
        }),
        failure: () => null,
      };

      fakePage.emit('request', failedReq);
      fakePage.emit('requestfailed', failedReq);
      fakePage.emit('request', failedNoReasonReq);
      fakePage.emit('requestfailed', failedNoReasonReq);
      fakePage.emit('request', emptyReq);
      fakePage.emit('response', { request: () => emptyReq, url: () => emptyReq.url(), status: () => 204 });
      fakePage.emit('requestfinished', emptyReq);
      await new Promise(r => setTimeout(r, 20));

      const out = await _handleReadCommand('network', [], fakeSession, fakeBm);
      expect(out).not.toContain('pending');
      expect(out).toMatch(/POST https:\/\/example\.test\/fail → FAILED \(net::ERR_CONNECTION_REFUSED\) \(\d+ms, \?B\)/);
      expect(out).toMatch(/GET https:\/\/example\.test\/fail-plain → FAILED \(\d+ms, \?B\)/);
      expect(out).toMatch(/DELETE https:\/\/example\.test\/empty → 204 \(\d+ms, 0B\)/);

      // Direct formatNetworkLogLine check for exact 0ms / 0B preservation
      expect(formatNetworkLogLine({
        timestamp: 0,
        method: 'GET',
        url: 'https://example.test/zero',
        status: 204,
        duration: 0,
        size: 0,
      })).toBe('[1970-01-01T00:00:00.000Z] GET https://example.test/zero → 204 (0ms, 0B)');
      expect(formatNetworkLogLine({
        timestamp: 0,
        method: 'POST',
        url: 'https://example.test/err',
        duration: 0,
        failure: 'net::ERR_FAILED',
      })).toBe('[1970-01-01T00:00:00.000Z] POST https://example.test/err → FAILED (net::ERR_FAILED) (0ms, ?B)');
    } finally {
      networkBuffer.clear();
    }
  });
});

// ─── Cookies / Storage ──────────────────────────────────────────

describe('Cookies and storage', () => {
  test('cookies returns array', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const result = await handleReadCommand('cookies', [], bm);
    // Test server doesn't set cookies, so empty array
    expect(result).toBe('[]');
  });

  test('storage set and get works', async () => {
    await handleReadCommand('storage', ['set', 'testData', 'testValue'], bm);
    const result = await handleReadCommand('storage', [], bm);
    const storage = JSON.parse(result);
    expect(storage.localStorage.testData).toBe('testValue');
  });

  test('storage read redacts sensitive keys', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    await handleReadCommand('storage', ['set', 'auth_token', 'my-secret-token'], bm);
    await handleReadCommand('storage', ['set', 'api_key', 'key-12345'], bm);
    await handleReadCommand('storage', ['set', 'displayName', 'normalValue'], bm);
    const result = await handleReadCommand('storage', [], bm);
    const storage = JSON.parse(result);
    expect(storage.localStorage.auth_token).toMatch(/REDACTED/);
    expect(storage.localStorage.api_key).toMatch(/REDACTED/);
    expect(storage.localStorage.displayName).toBe('normalValue');
  });

  test('storage read redacts sensitive values by prefix', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    // JWT value under innocuous key name
    await handleReadCommand('storage', ['set', 'userData', 'eyJhbGciOiJIUzI1NiJ9.payload.sig'], bm);
    // GitHub PAT under innocuous key name
    await handleReadCommand('storage', ['set', 'repoAccess', 'ghp_abc123def456'], bm);
    const result = await handleReadCommand('storage', [], bm);
    const storage = JSON.parse(result);
    expect(storage.localStorage.userData).toMatch(/REDACTED/);
    expect(storage.localStorage.repoAccess).toMatch(/REDACTED/);
  });

  test('storage redaction includes value length', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    await handleReadCommand('storage', ['set', 'session_token', 'abc123'], bm);
    const result = await handleReadCommand('storage', [], bm);
    const storage = JSON.parse(result);
    expect(storage.localStorage.session_token).toBe('[REDACTED — 6 chars]');
  });
});

// ─── Performance ────────────────────────────────────────────────

describe('Performance', () => {
  test('perf returns timing data', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const result = await handleReadCommand('perf', [], bm);
    expect(result).toContain('dns');
    expect(result).toContain('ttfb');
    expect(result).toContain('load');
    expect(result).toContain('ms');
  });
});

// ─── Visual ─────────────────────────────────────────────────────

describe('Visual', () => {
  test('screenshot saves file', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const screenshotPath = tmpp('browse-test-screenshot.png');
    const result = await handleMetaCommand('screenshot', [screenshotPath], bm, async () => {});
    expect(result).toContain('Screenshot saved');
    expect(fs.existsSync(screenshotPath)).toBe(true);
    const stat = fs.statSync(screenshotPath);
    expect(stat.size).toBeGreaterThan(1000);
    fs.unlinkSync(screenshotPath);
  });

  test('screenshot --viewport saves viewport-only', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const p = tmpp('browse-test-viewport.png');
    const result = await handleMetaCommand('screenshot', ['--viewport', p], bm, async () => {});
    expect(result).toContain('Screenshot saved (viewport)');
    expect(fs.existsSync(p)).toBe(true);
    expect(fs.statSync(p).size).toBeGreaterThan(1000);
    fs.unlinkSync(p);
  });

  test('screenshot with CSS selector crops to element', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const p = tmpp('browse-test-element-css.png');
    const result = await handleMetaCommand('screenshot', ['#title', p], bm, async () => {});
    expect(result).toContain('Screenshot saved (element)');
    expect(fs.existsSync(p)).toBe(true);
    expect(fs.statSync(p).size).toBeGreaterThan(100);
    fs.unlinkSync(p);
  });

  test('screenshot with @ref crops to element', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    await handleMetaCommand('snapshot', [], bm, async () => {});
    const p = tmpp('browse-test-element-ref.png');
    const result = await handleMetaCommand('screenshot', ['@e1', p], bm, async () => {});
    expect(result).toContain('Screenshot saved (element)');
    expect(fs.existsSync(p)).toBe(true);
    expect(fs.statSync(p).size).toBeGreaterThan(100);
    fs.unlinkSync(p);
  });

  test('screenshot --clip crops to region', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const p = tmpp('browse-test-clip.png');
    const result = await handleMetaCommand('screenshot', ['--clip', '0,0,100,100', p], bm, async () => {});
    expect(result).toContain('Screenshot saved (clip 0,0,100,100)');
    expect(fs.existsSync(p)).toBe(true);
    expect(fs.statSync(p).size).toBeGreaterThan(100);
    fs.unlinkSync(p);
  });

  test('screenshot --clip + selector throws', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    try {
      await handleMetaCommand('screenshot', ['--clip', '0,0,100,100', '#title'], bm, async () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Cannot use --clip with a selector/ref');
    }
  });

  test('screenshot --viewport + --clip throws', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    try {
      await handleMetaCommand('screenshot', ['--viewport', '--clip', '0,0,100,100'], bm, async () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Cannot use --viewport with --clip');
    }
  });

  test('screenshot --clip with invalid coords throws', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    try {
      await handleMetaCommand('screenshot', ['--clip', 'abc'], bm, async () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('all must be numbers');
    }
  });

  test('screenshot accepts --clip=x,y,w,h and --selector=<css>', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const p = tmpp(`browse-test-clip-eq-${Date.now()}.png`);
    try {
      expect(await handleMetaCommand('screenshot', ['--clip=0,0,10,10', p], bm, async () => {})).toContain('Screenshot saved (clip 0,0,10,10)');
      const png = fs.readFileSync(p);
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([10, 10]);
      expect(await handleMetaCommand('screenshot', ['--selector=#title', p], bm, async () => {})).toContain('Screenshot saved (element)');
    } finally {
      fs.rmSync(p, { force: true });
    }
  });

  test('screenshot --clip= keeps the usage errors and the selector conflict', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const run = (args: string[]) => handleMetaCommand('screenshot', args, bm, async () => {});
    await expect(run(['--clip='])).rejects.toThrow('Usage: screenshot --clip x,y,w,h');
    await expect(run(['--clip=1,2,3'])).rejects.toThrow('all must be numbers');
    await expect(run(['--selector='])).rejects.toThrow('Usage: screenshot --selector');
    await expect(run(['--clip=0,0,10,10', '#title'])).rejects.toThrow('Cannot use --clip with a selector/ref');
    await expect(run(['--selector=#title', '--clip=0,0,10,10'])).rejects.toThrow('Cannot use --clip with a selector/ref');
    await expect(run(['--viewport=1'])).rejects.toThrow('Unknown screenshot flag');
  });

  test('screenshot unknown flag throws', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    try {
      await handleMetaCommand('screenshot', ['--bogus', tmpp('foo.png')], bm, async () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Unknown screenshot flag');
    }
  });

  test('screenshot --viewport still validates path', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    try {
      await handleMetaCommand('screenshot', ['--viewport', '/etc/evil.png'], bm, async () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Path must be within');
    }
  });

  test('screenshot treats relative dot-slash path as file path, not CSS selector', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    // ./path/to/file.png must be treated as output path, not a CSS class selector (#495)
    const relPath = './browse-test-dotpath.png';
    const absPath = path.resolve(relPath);
    const result = await handleMetaCommand('screenshot', [relPath], bm, async () => {});
    expect(result).toContain('Screenshot saved');
    expect(fs.existsSync(absPath)).toBe(true);
    fs.unlinkSync(absPath);
  });

  test('screenshot with nonexistent selector throws timeout', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    try {
      await handleMetaCommand('screenshot', ['.nonexistent-element-xyz'], bm, async () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toBeDefined();
    }
  }, 10000);

  test('responsive saves 3 screenshots', async () => {
    await handleWriteCommand('goto', [baseUrl + '/responsive.html'], bm);
    const prefix = tmpp('browse-test-resp');
    const result = await handleMetaCommand('responsive', [prefix], bm, async () => {});
    expect(result).toContain('mobile');
    expect(result).toContain('tablet');
    expect(result).toContain('desktop');

    expect(fs.existsSync(`${prefix}-mobile.png`)).toBe(true);
    expect(fs.existsSync(`${prefix}-tablet.png`)).toBe(true);
    expect(fs.existsSync(`${prefix}-desktop.png`)).toBe(true);

    // Cleanup
    fs.unlinkSync(`${prefix}-mobile.png`);
    fs.unlinkSync(`${prefix}-tablet.png`);
    fs.unlinkSync(`${prefix}-desktop.png`);
  });
});

// ─── Tabs ───────────────────────────────────────────────────────

describe('Tabs', () => {
  test('tabs lists all tabs', async () => {
    const result = await handleMetaCommand('tabs', [], bm, async () => {});
    expect(result).toContain('[');
    expect(result).toContain(']');
  });

  test('newtab opens new tab', async () => {
    const result = await handleMetaCommand('newtab', [baseUrl + '/forms.html'], bm, async () => {});
    expect(result).toContain('Opened tab');

    const tabCount = bm.getTabCount();
    expect(tabCount).toBeGreaterThanOrEqual(2);
  });

  test('tab switches to specific tab', async () => {
    const result = await handleMetaCommand('tab', ['1'], bm, async () => {});
    expect(result).toContain('Switched to tab 1');
  });

  test('closetab closes a tab', async () => {
    const before = bm.getTabCount();
    // Close the last opened tab
    const tabs = await bm.getTabListWithTitles();
    const lastTab = tabs[tabs.length - 1];
    const result = await handleMetaCommand('closetab', [String(lastTab.id)], bm, async () => {});
    expect(result).toContain('Closed tab');
    expect(bm.getTabCount()).toBe(before - 1);
  });
});

// ─── Diff ───────────────────────────────────────────────────────

describe('Diff', () => {
  test('diff shows differences between pages', async () => {
    const result = await handleMetaCommand(
      'diff',
      [baseUrl + '/basic.html', baseUrl + '/forms.html'],
      bm,
      async () => {}
    );
    expect(result).toContain('---');
    expect(result).toContain('+++');
    // basic.html has "Hello World", forms.html has "Form Test Page"
    expect(result).toContain('Hello World');
    expect(result).toContain('Form Test Page');
  });
});

// ─── Chain ──────────────────────────────────────────────────────

describe('Chain', () => {
  test('chain executes sequence of commands', async () => {
    const commands = JSON.stringify([
      ['goto', baseUrl + '/basic.html'],
      ['js', 'document.title'],
      ['css', 'h1', 'color'],
    ]);
    const result = await chainMeta(bm, [commands]);
    expect(result).toContain('[goto]');
    expect(result).toContain('Test Page - Basic');
    expect(result).toContain('[css]');
  });

  test('chain wraps page-content sub-commands with trust markers', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const result = await chainMeta(bm, ['text']);
    expect(result).toContain('BEGIN UNTRUSTED EXTERNAL CONTENT');
    expect(result).toContain('END UNTRUSTED EXTERNAL CONTENT');
  });

  test('chain reports real error when write command fails', async () => {
    const commands = JSON.stringify([
      ['goto', 'http://localhost:1/unreachable'],
    ]);
    const result = await chainMeta(bm, [commands]);
    expect(result).toContain('[goto] ERROR:');
    expect(result).not.toContain('Unknown meta command');
    expect(result).not.toContain('Unknown read command');
  });
});

// ─── Status ─────────────────────────────────────────────────────

describe('Status', () => {
  test('status reports health', async () => {
    const result = await handleMetaCommand('status', [], bm, async () => {});
    expect(result).toContain('Status: healthy');
    expect(result).toContain('Tabs:');
  });
});

// ─── CLI server script resolution ───────────────────────────────

describe('CLI server script resolution', () => {
  test('prefers adjacent browse/src/server.ts for compiled project installs', () => {
    const root = fs.mkdtempSync(tmpp('gstack-cli-'));
    const execPath = path.join(root, '.claude/skills/gstack/browse/dist/browse');
    const serverPath = path.join(root, '.claude/skills/gstack/browse/src/server.ts');

    fs.mkdirSync(path.dirname(execPath), { recursive: true });
    fs.mkdirSync(path.dirname(serverPath), { recursive: true });
    fs.writeFileSync(serverPath, '// test server\n');

    const resolved = resolveServerScript(
      { HOME: path.join(root, 'empty-home') },
      '$bunfs/root',
      execPath
    );

    expect(resolved).toBe(serverPath);

    fs.rmSync(root, { recursive: true, force: true });
  });
});

// ─── CLI lifecycle ──────────────────────────────────────────────

describe('CLI lifecycle', () => {
  test('dead state file triggers a clean restart', async () => {
    const stateFile = tmpp(`browse-test-state-${Date.now()}.json`);
    fs.writeFileSync(stateFile, JSON.stringify({
      port: 1,
      token: 'fake',
      pid: 999999,
    }));

    const cliPath = path.resolve(__dirname, '../src/cli.ts');
    const cliEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) cliEnv[k] = v;
    }
    cliEnv.BROWSE_STATE_FILE = stateFile;
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const proc = spawn('bun', ['run', cliPath, 'status'], {
        // Must exceed the CLI's startup budget (resolveStartTimeout, 15s
        // non-CI POSIX) or a slow cold boot under full-suite load gets the
        // child killed at the exact moment the CLI would have succeeded.
        timeout: 18000,
        env: cliEnv,
      });
      let stdout = '';
      let stderr = '';
      proc.stdout.on('data', (d) => stdout += d.toString());
      proc.stderr.on('data', (d) => stderr += d.toString());
      proc.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });

    let restartedPid: number | null = null;
    if (fs.existsSync(stateFile)) {
      restartedPid = JSON.parse(fs.readFileSync(stateFile, 'utf-8')).pid;
      fs.unlinkSync(stateFile);
    }
    let daemonSurvivedStop = false;
    if (restartedPid) {
      try { process.kill(restartedPid, 'SIGINT'); } catch {}
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && isProcessAlive(restartedPid)) await Bun.sleep(50);
      daemonSurvivedStop = isProcessAlive(restartedPid);
      if (daemonSurvivedStop) try { process.kill(restartedPid, 'SIGKILL'); } catch {}
    }

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Status: healthy');
    expect(result.stderr).toContain('Starting server');
    expect(restartedPid).toBeGreaterThan(0);
    expect(daemonSurvivedStop).toBe(false);
  }, 20000);
});

// ─── Buffer bounds ──────────────────────────────────────────────

describe('Buffer bounds', () => {
  test('console buffer caps at 50000 entries', () => {
    consoleBuffer.clear();
    for (let i = 0; i < 50_010; i++) {
      addConsoleEntry({ timestamp: i, level: 'log', text: `msg-${i}` });
    }
    expect(consoleBuffer.length).toBe(50_000);
    const entries = consoleBuffer.toArray();
    expect(entries[0].text).toBe('msg-10');
    expect(entries[entries.length - 1].text).toBe('msg-50009');
    consoleBuffer.clear();
  });

  test('network buffer caps at 50000 entries', () => {
    networkBuffer.clear();
    for (let i = 0; i < 50_010; i++) {
      addNetworkEntry({ timestamp: i, method: 'GET', url: `http://x/${i}` });
    }
    expect(networkBuffer.length).toBe(50_000);
    const entries = networkBuffer.toArray();
    expect(entries[0].url).toBe('http://x/10');
    expect(entries[entries.length - 1].url).toBe('http://x/50009');
    networkBuffer.clear();
  });

  test('totalAdded counters keep incrementing past buffer cap', () => {
    const startConsole = consoleBuffer.totalAdded;
    const startNetwork = networkBuffer.totalAdded;
    for (let i = 0; i < 100; i++) {
      addConsoleEntry({ timestamp: i, level: 'log', text: `t-${i}` });
      addNetworkEntry({ timestamp: i, method: 'GET', url: `http://t/${i}` });
    }
    expect(consoleBuffer.totalAdded).toBe(startConsole + 100);
    expect(networkBuffer.totalAdded).toBe(startNetwork + 100);
    consoleBuffer.clear();
    networkBuffer.clear();
  });
});

// ─── CircularBuffer Unit Tests ─────────────────────────────────

describe('CircularBuffer', () => {
  test('push and toArray return items in insertion order', () => {
    const buf = new CircularBuffer<number>(5);
    buf.push(1); buf.push(2); buf.push(3);
    expect(buf.toArray()).toEqual([1, 2, 3]);
    expect(buf.length).toBe(3);
  });

  test('overwrites oldest when full', () => {
    const buf = new CircularBuffer<number>(3);
    buf.push(1); buf.push(2); buf.push(3); buf.push(4);
    expect(buf.toArray()).toEqual([2, 3, 4]);
    expect(buf.length).toBe(3);
  });

  test('totalAdded increments past capacity', () => {
    const buf = new CircularBuffer<number>(2);
    buf.push(1); buf.push(2); buf.push(3); buf.push(4); buf.push(5);
    expect(buf.totalAdded).toBe(5);
    expect(buf.length).toBe(2);
    expect(buf.toArray()).toEqual([4, 5]);
  });

  test('last(n) returns most recent entries', () => {
    const buf = new CircularBuffer<number>(5);
    for (let i = 1; i <= 5; i++) buf.push(i);
    expect(buf.last(3)).toEqual([3, 4, 5]);
    expect(buf.last(10)).toEqual([1, 2, 3, 4, 5]); // clamped
    expect(buf.last(1)).toEqual([5]);
  });

  test('get and set work by index', () => {
    const buf = new CircularBuffer<string>(3);
    buf.push('a'); buf.push('b'); buf.push('c');
    expect(buf.get(0)).toBe('a');
    expect(buf.get(2)).toBe('c');
    buf.set(1, 'B');
    expect(buf.get(1)).toBe('B');
    expect(buf.get(-1)).toBeUndefined();
    expect(buf.get(5)).toBeUndefined();
  });

  test('clear resets size but not totalAdded', () => {
    const buf = new CircularBuffer<number>(5);
    buf.push(1); buf.push(2); buf.push(3);
    buf.clear();
    expect(buf.length).toBe(0);
    expect(buf.totalAdded).toBe(3);
    expect(buf.toArray()).toEqual([]);
  });

  test('works with capacity=1', () => {
    const buf = new CircularBuffer<number>(1);
    buf.push(10);
    expect(buf.toArray()).toEqual([10]);
    buf.push(20);
    expect(buf.toArray()).toEqual([20]);
    expect(buf.totalAdded).toBe(2);
  });
});

// ─── Dialog Handling ─────────────────────────────────────────

describe('Dialog handling', () => {
  test('alert does not hang — auto-accepted', async () => {
    await handleWriteCommand('goto', [baseUrl + '/dialog.html'], bm);
    await handleWriteCommand('click', ['#alert-btn'], bm);
    // If we get here, dialog was handled (no hang)
    const result = await handleReadCommand('dialog', [], bm);
    expect(result).toContain('alert');
    expect(result).toContain('Hello from alert');
    expect(result).toContain('accepted');
  });

  test('confirm is auto-accepted by default', async () => {
    await handleWriteCommand('goto', [baseUrl + '/dialog.html'], bm);
    await handleWriteCommand('click', ['#confirm-btn'], bm);
    // Wait for DOM update
    await new Promise(r => setTimeout(r, 100));
    const result = await handleReadCommand('js', ['document.querySelector("#confirm-result").textContent'], bm);
    expect(result).toBe('confirmed');
  });

  test('dialog-dismiss changes behavior', async () => {
    const setResult = await handleWriteCommand('dialog-dismiss', [], bm);
    expect(setResult).toContain('dismissed');

    await handleWriteCommand('goto', [baseUrl + '/dialog.html'], bm);
    await handleWriteCommand('click', ['#confirm-btn'], bm);
    await new Promise(r => setTimeout(r, 100));
    const result = await handleReadCommand('js', ['document.querySelector("#confirm-result").textContent'], bm);
    expect(result).toBe('cancelled');

    // Reset to accept
    await handleWriteCommand('dialog-accept', [], bm);
  });

  test('dialog-accept with text provides prompt response', async () => {
    const setResult = await handleWriteCommand('dialog-accept', ['TestUser'], bm);
    expect(setResult).toContain('TestUser');

    await handleWriteCommand('goto', [baseUrl + '/dialog.html'], bm);
    await handleWriteCommand('click', ['#prompt-btn'], bm);
    await new Promise(r => setTimeout(r, 100));
    const result = await handleReadCommand('js', ['document.querySelector("#prompt-result").textContent'], bm);
    expect(result).toBe('TestUser');

    // Reset
    await handleWriteCommand('dialog-accept', [], bm);
  });

  test('dialog --clear clears buffer', async () => {
    const cleared = await handleReadCommand('dialog', ['--clear'], bm);
    expect(cleared).toContain('cleared');
    const after = await handleReadCommand('dialog', [], bm);
    expect(after).toContain('no dialogs');
  });
});

// ─── Element State Checks (is) ─────────────────────────────────

describe('Element state checks', () => {
  beforeAll(async () => {
    await handleWriteCommand('goto', [baseUrl + '/states.html'], bm);
  });

  test('is visible returns true for visible element', async () => {
    const result = await handleReadCommand('is', ['visible', '#visible-div'], bm);
    expect(result).toBe('true');
  });

  test('is hidden returns true for hidden element', async () => {
    const result = await handleReadCommand('is', ['hidden', '#hidden-div'], bm);
    expect(result).toBe('true');
  });

  test('is visible returns false for hidden element', async () => {
    const result = await handleReadCommand('is', ['visible', '#hidden-div'], bm);
    expect(result).toBe('false');
  });

  test('is enabled returns true for enabled input', async () => {
    const result = await handleReadCommand('is', ['enabled', '#enabled-input'], bm);
    expect(result).toBe('true');
  });

  test('is disabled returns true for disabled input', async () => {
    const result = await handleReadCommand('is', ['disabled', '#disabled-input'], bm);
    expect(result).toBe('true');
  });

  test('is checked returns true for checked checkbox', async () => {
    const result = await handleReadCommand('is', ['checked', '#checked-box'], bm);
    expect(result).toBe('true');
  });

  test('is checked returns false for unchecked checkbox', async () => {
    const result = await handleReadCommand('is', ['checked', '#unchecked-box'], bm);
    expect(result).toBe('false');
  });

  test('is editable returns true for normal input', async () => {
    const result = await handleReadCommand('is', ['editable', '#enabled-input'], bm);
    expect(result).toBe('true');
  });

  test('is editable returns false for readonly input', async () => {
    const result = await handleReadCommand('is', ['editable', '#readonly-input'], bm);
    expect(result).toBe('false');
  });

  test('is focused after click', async () => {
    await handleWriteCommand('click', ['#enabled-input'], bm);
    const result = await handleReadCommand('is', ['focused', '#enabled-input'], bm);
    expect(result).toBe('true');
  });

  test('is with @ref works', async () => {
    await handleMetaCommand('snapshot', ['-i'], bm, async () => {});
    // Find a ref for the enabled input
    const snap = await handleMetaCommand('snapshot', ['-i'], bm, async () => {});
    const textboxLine = snap.split('\n').find(l => l.includes('[textbox]'));
    if (textboxLine) {
      const refMatch = textboxLine.match(/@(e\d+)/);
      if (refMatch) {
        const ref = `@${refMatch[1]}`;
        const result = await handleReadCommand('is', ['visible', ref], bm);
        expect(result).toBe('true');
      }
    }
  });

  test('is with unknown property throws', async () => {
    try {
      await handleReadCommand('is', ['bogus', '#enabled-input'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Unknown property');
    }
  });

  test('is with missing args throws', async () => {
    try {
      await handleReadCommand('is', ['visible'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });
});

// ─── File Upload ─────────────────────────────────────────────────

describe('File upload', () => {
  test('upload single file', async () => {
    await handleWriteCommand('goto', [baseUrl + '/upload.html'], bm);
    // Create a temp file to upload
    const tempFile = tmpp('browse-test-upload.txt');
    fs.writeFileSync(tempFile, 'test content');
    const result = await handleWriteCommand('upload', ['#file-input', tempFile], bm);
    expect(result).toContain('Uploaded');
    expect(result).toContain('browse-test-upload.txt');

    // Verify upload handler fired
    await new Promise(r => setTimeout(r, 100));
    const text = await handleReadCommand('js', ['document.querySelector("#upload-result").textContent'], bm);
    expect(text).toContain('browse-test-upload.txt');
    fs.unlinkSync(tempFile);
  });

  test('upload with @ref works', async () => {
    await handleWriteCommand('goto', [baseUrl + '/upload.html'], bm);
    const tempFile = tmpp('browse-test-upload2.txt');
    fs.writeFileSync(tempFile, 'ref upload test');
    const snap = await handleMetaCommand('snapshot', ['-i'], bm, async () => {});
    // Find the file input ref (it won't appear as "file input" in aria — use CSS selector instead)
    const result = await handleWriteCommand('upload', ['#file-input', tempFile], bm);
    expect(result).toContain('Uploaded');
    fs.unlinkSync(tempFile);
  });

  test('upload nonexistent file throws', async () => {
    await handleWriteCommand('goto', [baseUrl + '/upload.html'], bm);
    try {
      await handleWriteCommand('upload', ['#file-input', tmpp('nonexistent-file-12345.txt')], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('File not found');
    }
  });

  test('upload missing args throws', async () => {
    try {
      await handleWriteCommand('upload', ['#file-input'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });
});

// ─── Eval command ───────────────────────────────────────────────

describe('Eval', () => {
  test('eval runs JS file', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const tempFile = tmpp('browse-test-eval.js');
    fs.writeFileSync(tempFile, 'document.title + " — evaluated"');
    const result = await handleReadCommand('eval', [tempFile], bm);
    expect(result).toBe('Test Page - Basic — evaluated');
    fs.unlinkSync(tempFile);
  });

  test('eval returns object as JSON', async () => {
    const tempFile = tmpp('browse-test-eval-obj.js');
    fs.writeFileSync(tempFile, '({title: document.title, keys: Object.keys(document.body.dataset)})');
    const result = await handleReadCommand('eval', [tempFile], bm);
    const obj = JSON.parse(result);
    expect(obj.title).toBe('Test Page - Basic');
    expect(Array.isArray(obj.keys)).toBe(true);
    fs.unlinkSync(tempFile);
  });

  test('eval file not found throws', async () => {
    try {
      await handleReadCommand('eval', [tmpp('nonexistent-eval.js')], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('File not found');
    }
  });

  test('eval no arg throws', async () => {
    try {
      await handleReadCommand('eval', [], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });
});

// ─── Press command ──────────────────────────────────────────────

describe('Press', () => {
  test('press Tab moves focus', async () => {
    await handleWriteCommand('goto', [baseUrl + '/forms.html'], bm);
    await handleWriteCommand('click', ['#email'], bm);
    const result = await handleWriteCommand('press', ['Tab'], bm);
    expect(result).toContain('Pressed Tab');
  });

  test('press no arg throws', async () => {
    try {
      await handleWriteCommand('press', [], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });
});

// ─── Cookie command ─────────────────────────────────────────────

describe('Cookie command', () => {
  test('cookie sets value', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const result = await handleWriteCommand('cookie', ['testcookie=testvalue'], bm);
    expect(result).toContain('Cookie set');

    const cookies = await handleReadCommand('cookies', [], bm);
    expect(cookies).toContain('testcookie');
    expect(cookies).toContain('testvalue');
  });

  test('cookie no arg throws', async () => {
    try {
      await handleWriteCommand('cookie', [], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  test('cookie no = throws', async () => {
    try {
      await handleWriteCommand('cookie', ['invalid'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });
});

// ─── Header command ─────────────────────────────────────────────

describe('Header command', () => {
  test('header sets value and is sent', async () => {
    const result = await handleWriteCommand('header', ['X-Test:test-value'], bm);
    expect(result).toContain('Header set');

    await handleWriteCommand('goto', [baseUrl + '/echo'], bm);
    const echoText = await handleReadCommand('text', [], bm);
    expect(echoText).toContain('x-test');
    expect(echoText).toContain('test-value');
  });

  test('header no arg throws', async () => {
    try {
      await handleWriteCommand('header', [], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  test('header no colon throws', async () => {
    try {
      await handleWriteCommand('header', ['invalid'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });
});

// ─── PDF command ────────────────────────────────────────────────

describe('PDF', () => {
  test('pdf saves file with size', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const pdfPath = tmpp('browse-test.pdf');
    const result = await handleMetaCommand('pdf', [pdfPath], bm, async () => {});
    expect(result).toContain('PDF saved');
    expect(fs.existsSync(pdfPath)).toBe(true);
    const stat = fs.statSync(pdfPath);
    expect(stat.size).toBeGreaterThan(100);
    fs.unlinkSync(pdfPath);
  });
});

// ─── Empty page edge cases ──────────────────────────────────────

describe('Empty page', () => {
  test('text returns empty on empty page', async () => {
    await handleWriteCommand('goto', [baseUrl + '/empty.html'], bm);
    const result = await handleReadCommand('text', [], bm);
    expect(result).toBe('');
  });

  test('links returns empty on empty page', async () => {
    const result = await handleReadCommand('links', [], bm);
    expect(result).toBe('');
  });

  test('forms returns empty array on empty page', async () => {
    const result = await handleReadCommand('forms', [], bm);
    expect(JSON.parse(result)).toEqual([]);
  });
});

// ─── Error paths ────────────────────────────────────────────────

describe('Errors', () => {
  // Write command errors
  test('goto with no arg throws', async () => {
    try {
      await handleWriteCommand('goto', [], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  test('click with no arg throws', async () => {
    try {
      await handleWriteCommand('click', [], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  test('fill with no value throws', async () => {
    try {
      await handleWriteCommand('fill', ['#input'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  test('select with no value throws', async () => {
    try {
      await handleWriteCommand('select', ['#sel'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  test('hover with no arg throws', async () => {
    try {
      await handleWriteCommand('hover', [], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  test('type with no arg throws', async () => {
    try {
      await handleWriteCommand('type', [], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  test('wait with no arg throws', async () => {
    try {
      await handleWriteCommand('wait', [], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  test('viewport with bad format throws', async () => {
    try {
      await handleWriteCommand('viewport', ['badformat'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  test('useragent with no arg throws', async () => {
    try {
      await handleWriteCommand('useragent', [], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  // Read command errors
  test('js with no expression throws', async () => {
    try {
      await handleReadCommand('js', [], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  test('css with missing property throws', async () => {
    try {
      await handleReadCommand('css', ['h1'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  test('attrs with no selector throws', async () => {
    try {
      await handleReadCommand('attrs', [], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  // Meta command errors
  test('tab with non-numeric id throws', async () => {
    try {
      await handleMetaCommand('tab', ['abc'], bm, async () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  test('diff with missing urls throws', async () => {
    try {
      await handleMetaCommand('diff', [baseUrl + '/basic.html'], bm, async () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  test('chain with invalid JSON falls back to pipe format', async () => {
    // Non-JSON input is now treated as pipe-delimited format
    // 'not json' → [["not", "json"]] → "not" is unknown command → error in result
    const result = await chainMeta(bm, ['not json']);
    expect(result).toContain('ERROR');
    expect(result).toContain('Unknown command: not');
  });

  test('chain with no arg throws', async () => {
    try {
      await chainMeta(bm, []);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  test('unknown read command throws', async () => {
    try {
      await handleReadCommand('bogus' as any, [], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Unknown');
    }
  });

  test('unknown write command throws', async () => {
    try {
      await handleWriteCommand('bogus' as any, [], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Unknown');
    }
  });

  test('unknown meta command throws', async () => {
    try {
      await handleMetaCommand('bogus' as any, [], bm, async () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Unknown');
    }
  });
});

// ─── Workflow: Navigation + Snapshot + Interaction ───────────────

describe('Workflows', () => {
  test('navigation → snapshot → click @ref → verify URL', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const snap = await handleMetaCommand('snapshot', ['-i'], bm, async () => {});
    // Find a link ref
    const linkLine = snap.split('\n').find(l => l.includes('[link]'));
    expect(linkLine).toBeDefined();
    const refMatch = linkLine!.match(/@(e\d+)/);
    expect(refMatch).toBeDefined();
    // Click the link
    await handleWriteCommand('click', [`@${refMatch![1]}`], bm);
    // URL should have changed
    const url = await handleMetaCommand('url', [], bm, async () => {});
    expect(url).toBeTruthy();
  });

  test('form: goto → snapshot → fill @ref → click @ref', async () => {
    await handleWriteCommand('goto', [baseUrl + '/snapshot.html'], bm);
    const snap = await handleMetaCommand('snapshot', ['-i'], bm, async () => {});
    // Find textbox and button
    const textboxLine = snap.split('\n').find(l => l.includes('[textbox]'));
    const buttonLine = snap.split('\n').find(l => l.includes('[button]') && l.includes('"Submit"'));
    if (textboxLine && buttonLine) {
      const textRef = textboxLine.match(/@(e\d+)/)![1];
      const btnRef = buttonLine.match(/@(e\d+)/)![1];
      await handleWriteCommand('fill', [`@${textRef}`, 'testuser'], bm);
      await handleWriteCommand('click', [`@${btnRef}`], bm);
    }
  });

  test('tabs: newtab → goto → switch → verify isolation', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const tabsBefore = bm.getTabCount();
    await handleMetaCommand('newtab', [baseUrl + '/forms.html'], bm, async () => {});
    expect(bm.getTabCount()).toBe(tabsBefore + 1);

    const url = await handleMetaCommand('url', [], bm, async () => {});
    expect(url).toContain('/forms.html');

    // Switch back to previous tab
    const tabs = await bm.getTabListWithTitles();
    const prevTab = tabs.find(t => t.url.includes('/basic.html'));
    if (prevTab) {
      bm.switchTab(prevTab.id);
      const url2 = await handleMetaCommand('url', [], bm, async () => {});
      expect(url2).toContain('/basic.html');
    }

    // Clean up extra tab
    const allTabs = await bm.getTabListWithTitles();
    const formTab = allTabs.find(t => t.url.includes('/forms.html'));
    if (formTab) await bm.closeTab(formTab.id);
  });

  test('cookies: set → read → reload → verify persistence', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    await handleWriteCommand('cookie', ['workflow-test=persisted'], bm);
    await handleWriteCommand('reload', [], bm);
    const cookies = await handleReadCommand('cookies', [], bm);
    expect(cookies).toContain('workflow-test');
    expect(cookies).toContain('persisted');
  });
});

// ─── Wait load states ──────────────────────────────────────────

describe('Wait load states', () => {
  test('wait --networkidle succeeds after page load', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const result = await handleWriteCommand('wait', ['--networkidle'], bm);
    expect(result).toBe('Network idle');
  });

  test('wait --load succeeds', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const result = await handleWriteCommand('wait', ['--load'], bm);
    expect(result).toBe('Page loaded');
  });

  test('wait --domcontentloaded succeeds', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const result = await handleWriteCommand('wait', ['--domcontentloaded'], bm);
    expect(result).toBe('DOM content loaded');
  });

  test('wait --networkidle with custom timeout', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const result = await handleWriteCommand('wait', ['--networkidle', '5000'], bm);
    expect(result).toBe('Network idle');
  });

  test('wait with selector still works', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const result = await handleWriteCommand('wait', ['#title'], bm);
    expect(result).toContain('appeared');
  });
});

// ─── Console --errors ──────────────────────────────────────────

describe('Console --errors', () => {
  test('console --errors filters to error and warning only', async () => {
    // Clear existing entries
    await handleReadCommand('console', ['--clear'], bm);

    // Add mixed entries
    addConsoleEntry({ timestamp: Date.now(), level: 'log', text: 'info message' });
    addConsoleEntry({ timestamp: Date.now(), level: 'warning', text: 'warn message' });
    addConsoleEntry({ timestamp: Date.now(), level: 'error', text: 'error message' });

    const result = await handleReadCommand('console', ['--errors'], bm);
    expect(result).toContain('warn message');
    expect(result).toContain('error message');
    expect(result).not.toContain('info message');

    // Cleanup
    consoleBuffer.clear();
  });

  test('console --errors returns empty message when no errors', async () => {
    consoleBuffer.clear();
    addConsoleEntry({ timestamp: Date.now(), level: 'log', text: 'just a log' });

    const result = await handleReadCommand('console', ['--errors'], bm);
    expect(result).toBe('(no console errors)');

    consoleBuffer.clear();
  });

  test('console --errors on empty buffer', async () => {
    consoleBuffer.clear();
    const result = await handleReadCommand('console', ['--errors'], bm);
    expect(result).toBe('(no console errors)');
  });

  test('console without flag still returns all messages', async () => {
    consoleBuffer.clear();
    addConsoleEntry({ timestamp: Date.now(), level: 'log', text: 'all messages test' });

    const result = await handleReadCommand('console', [], bm);
    expect(result).toContain('all messages test');

    consoleBuffer.clear();
  });

  test('pageerror events are captured into console and console --errors (real browser + wired events)', async () => {
    consoleBuffer.clear();
    try {
      await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
      // Trigger both a real uncaught exception and an unhandled rejection in the page
      await handleReadCommand('js', [
        'setTimeout(() => { throw new Error("uncaught-pageerror-boom"); }, 10); Promise.reject(new Error("unhandled-rejection-boom")); "armed"',
      ], bm);
      await new Promise(r => setTimeout(r, 100));

      const errors = await handleReadCommand('console', ['--errors'], bm);
      expect(errors).toContain('[pageerror]');
      expect(errors).toContain('uncaught-pageerror-boom');
      expect(errors).toContain('unhandled-rejection-boom');
    } finally {
      consoleBuffer.clear();
    }
  });

  test('console/network/dialog default to active tab + untagged with other-tabs footer, --all-tabs, and tab-scoped --clear', async () => {
    const fakeBm = new BrowserManager();
    const makeFakePage = () => {
      const listeners: Record<string, Array<(arg: unknown) => void>> = {};
      return {
        on(event: string, fn: (arg: unknown) => void) {
          (listeners[event] ||= []).push(fn);
        },
        emit(event: string, arg: unknown) {
          for (const fn of listeners[event] || []) fn(arg);
        },
      };
    };
    const pageA = makeFakePage();
    const pageB = makeFakePage();
    const sessionA = { getPage: () => pageA, getActiveFrameOrPage: () => pageA } as any;
    const sessionB = { getPage: () => pageB, getActiveFrameOrPage: () => pageB } as any;
    (fakeBm as any).pages = new Map([[1, pageA], [2, pageB]]);
    (fakeBm as any).tabSessions = new Map([[1, sessionA], [2, sessionB]]);
    (fakeBm as any).activeTabId = 2;
    const wire = (fakeBm as unknown as { wirePageEvents: (p: unknown) => void }).wirePageEvents.bind(fakeBm);
    wire(pageA);
    wire(pageB);

    consoleBuffer.clear();
    networkBuffer.clear();
    dialogBuffer.clear();
    try {
      // Tab 1 (background / popup) emits a pageerror, console log, network request, and dialog
      pageA.emit('pageerror', new ReferenceError('popup-crash'));
      pageA.emit('console', { type: () => 'log', text: () => 'tab1-info' });
      const reqA = { method: () => 'GET', url: () => 'https://example.test/tab1', isNavigationRequest: () => false };
      pageA.emit('request', reqA);
      pageA.emit('response', { request: () => reqA, url: () => reqA.url(), status: () => 200 });
      pageA.emit('dialog', {
        type: () => 'alert',
        message: () => 'tab1-alert',
        defaultValue: () => '',
        accept: async () => {},
        dismiss: async () => {},
      });

      // Tab 2 (active) is clean of errors — popup crash on Tab 1 must NOT leak as Tab 2's error,
      // but MUST remain visible via the compact footer!
      const cleanTabB = await _handleReadCommand('console', ['--errors'], sessionB, fakeBm);
      expect(cleanTabB).toBe('(no console errors)\n1 entry on other tabs; pass --all-tabs');

      // --errors --all-tabs (and reversed flag order --all-tabs --errors) reveals Tab 1's pageerror
      const allErrs1 = await _handleReadCommand('console', ['--errors', '--all-tabs'], sessionB, fakeBm);
      const allErrs2 = await _handleReadCommand('console', ['--all-tabs', '--errors'], sessionB, fakeBm);
      expect(allErrs1).toContain('[pageerror] ReferenceError: popup-crash');
      expect(allErrs1).not.toContain('tab1-info');
      expect(allErrs1).not.toContain('on other tabs');
      expect(allErrs2).toBe(allErrs1);

      // Add a Tab 2 entry + an untagged entry -> default read shows active tab + untagged + footer
      pageB.emit('console', { type: () => 'error', text: () => 'tab2-err' });
      addConsoleEntry({ timestamp: Date.now(), level: 'warning', text: 'untagged-warn' });

      const tabBDefault = await _handleReadCommand('console', [], sessionB, fakeBm);
      expect(tabBDefault).toContain('tab2-err');
      expect(tabBDefault).toContain('untagged-warn');
      expect(tabBDefault).not.toContain('popup-crash');
      expect(tabBDefault).toContain('2 entries on other tabs; pass --all-tabs');

      // Tab-scoped --clear on Tab 2 removes Tab 2 + untagged while preserving Tab 1
      expect(await _handleReadCommand('console', ['--clear'], sessionB, fakeBm)).toBe('Console buffer cleared.');
      const tabBAfterClear = await _handleReadCommand('console', [], sessionB, fakeBm);
      expect(tabBAfterClear).toBe('(no console messages)\n2 entries on other tabs; pass --all-tabs');
      const tabAStillHas = await _handleReadCommand('console', [], sessionA, fakeBm);
      expect(tabAStillHas).toContain('popup-crash');
      expect(tabAStillHas).toContain('tab1-info');
      expect(tabAStillHas).not.toContain('on other tabs');

      // When other tab has ONLY console.log (no errors), console --errors omits false-alarm footer
      consoleBuffer.clear();
      pageA.emit('console', { type: () => 'log', text: () => 'harmless-log-on-tab1' });
      expect(await _handleReadCommand('console', ['--errors'], sessionB, fakeBm)).toBe('(no console errors)');

      // --clear --all-tabs clears every tab
      expect(await _handleReadCommand('console', ['--clear', '--all-tabs'], sessionB, fakeBm)).toBe('Console buffer cleared.');
      expect(consoleBuffer.length).toBe(0);

      // Network & dialog tab scoping + untagged + footer + tab-scoped clear + --all-tabs
      const reqB = { method: () => 'POST', url: () => 'https://example.test/tab2', isNavigationRequest: () => false };
      pageB.emit('request', reqB);
      addNetworkEntry({ timestamp: Date.now(), method: 'GET', url: 'https://example.test/untagged', status: 200, duration: 1, size: 5 });

      const netB = await _handleReadCommand('network', [], sessionB, fakeBm);
      expect(netB).toContain('https://example.test/tab2');
      expect(netB).toContain('https://example.test/untagged');
      expect(netB).not.toContain('https://example.test/tab1');
      expect(netB).toContain('1 entry on other tabs; pass --all-tabs');

      const netAll = await _handleReadCommand('network', ['--all-tabs'], sessionB, fakeBm);
      expect(netAll).toContain('https://example.test/tab1');
      expect(netAll).toContain('https://example.test/tab2');
      expect(netAll).not.toContain('on other tabs');

      expect(await _handleReadCommand('network', ['--clear'], sessionB, fakeBm)).toBe('Network buffer cleared.');
      expect(await _handleReadCommand('network', [], sessionA, fakeBm)).toContain('https://example.test/tab1');
      expect(await _handleReadCommand('network', ['--all-tabs', '--clear'], sessionB, fakeBm)).toBe('Network buffer cleared.');
      expect(networkBuffer.length).toBe(0);

      // Dialog tab scoping
      addDialogEntry({ timestamp: Date.now(), type: 'confirm', message: 'untagged-dialog', action: 'accepted' });
      const dlgB = await _handleReadCommand('dialog', [], sessionB, fakeBm);
      expect(dlgB).toContain('untagged-dialog');
      expect(dlgB).not.toContain('tab1-alert');
      expect(dlgB).toContain('1 entry on other tabs; pass --all-tabs');
      expect(await _handleReadCommand('dialog', ['--all-tabs'], sessionB, fakeBm)).toContain('tab1-alert');

      expect(await _handleReadCommand('dialog', ['--clear'], sessionB, fakeBm)).toBe('Dialog buffer cleared.');
      expect(await _handleReadCommand('dialog', [], sessionA, fakeBm)).toContain('tab1-alert');
      expect(await _handleReadCommand('dialog', ['--clear', '--all-tabs'], sessionB, fakeBm)).toBe('Dialog buffer cleared.');
      expect(dialogBuffer.length).toBe(0);
    } finally {
      consoleBuffer.clear();
      networkBuffer.clear();
      dialogBuffer.clear();
    }
  });

  test('CircularBuffer.since() avoids re-flushing already-flushed entries after tab-scoped deleteWhere()', () => {
    const buf = new CircularBuffer<{ tabId: number; id: number }>(4);
    buf.push({ tabId: 1, id: 1 });
    const flushed = buf.totalAdded;
    expect(buf.since(0)).toEqual([{ tabId: 1, id: 1 }]);
    expect(buf.since(flushed)).toEqual([]);

    // Tab 2 adds an entry and clears its own tab before the next flush tick
    buf.push({ tabId: 2, id: 2 });
    expect(buf.deleteWhere(e => e.tabId === 2)).toBe(1);
    expect(buf.since(flushed)).toEqual([]);

    // Next flush advances cursor; subsequent tab 1 push flushes only the new entry
    const flushed2 = buf.totalAdded;
    buf.push({ tabId: 1, id: 3 });
    expect(buf.since(flushed2)).toEqual([{ tabId: 1, id: 3 }]);

    // Wrap-around past capacity returns only retained entries after cursor in insertion order
    buf.push({ tabId: 1, id: 4 });
    buf.push({ tabId: 1, id: 5 });
    buf.push({ tabId: 1, id: 6 });
    expect(buf.since(flushed2).map(e => e.id)).toEqual([3, 4, 5, 6]);
  });

  test('non-leading --capture/--export stay wrapped as page content and fall through to network output', async () => {
    networkBuffer.clear();
    try {
      const fakePage = { url: () => 'http://example.test/' } as any;
      const session = { getPage: () => fakePage, getActiveFrameOrPage: () => fakePage } as any;
      const fakeBm = { getTabIdForPage: () => 1 } as any;
      addNetworkEntry({ timestamp: Date.now(), method: 'GET', url: 'http://example.test/secret-url', status: 200, duration: 5, size: 12, tabId: 1 });

      const nonLeadingCapture = ['--all-tabs', '--capture', 'stop'];
      expect(isPageContentInvocation('network', nonLeadingCapture)).toBe(true);
      const out = await _handleReadCommand('network', nonLeadingCapture, session, fakeBm);
      expect(out).toContain('http://example.test/secret-url');

      expect(isPageContentInvocation('network', ['--bodies', '--export', '/tmp/ignored.json'])).toBe(true);
      expect(isPageContentInvocation('network', ['--capture', 'stop'])).toBe(false);
      expect(isPageContentInvocation('network', ['--export', '/tmp/out.json'])).toBe(false);
    } finally {
      networkBuffer.clear();
    }
  });

  test('network --capture --filter "--clear" and --export --clear do not wipe networkBuffer', async () => {
    networkBuffer.clear();
    try {
      const listeners: any[] = [];
      const fakePage = {
        url: () => 'http://example.test/',
        on: (_ev: string, fn: any) => listeners.push(fn),
        removeListener: () => {},
      } as any;
      const session = { getPage: () => fakePage, getActiveFrameOrPage: () => fakePage } as any;
      const fakeBm = { getPage: () => fakePage, getTabIdForPage: () => 1 } as any;
      addNetworkEntry({ timestamp: Date.now(), method: 'GET', url: 'http://example.test/keep-me', status: 200, duration: 5, size: 12, tabId: 1 });

      const startOut = await _handleReadCommand('network', ['--capture', '--filter', '--clear'], session, fakeBm);
      expect(startOut).toContain('Network capture started');
      expect(startOut).toContain('filter: --clear');
      expect(networkBuffer.length).toBe(1);
      await _handleReadCommand('network', ['--capture', 'stop'], session, fakeBm);

      const literalClearExport = path.resolve('--clear');
      try {
        const exportOut = await _handleReadCommand('network', ['--export', '--clear'], session, fakeBm);
        expect(exportOut).toContain('Exported');
      } finally {
        try { fs.unlinkSync(literalClearExport); } catch {}
      }
      expect(networkBuffer.length).toBe(1);
      expect(networkBuffer.toArray()[0]!.url).toBe('http://example.test/keep-me');
    } finally {
      try {
        const noopPage = { removeListener: () => {} } as any;
        await _handleReadCommand('network', ['--capture', 'stop'], { getPage: () => noopPage, getActiveFrameOrPage: () => noopPage } as any, { getPage: () => noopPage } as any);
      } catch {}
      networkBuffer.clear();
    }
  });

  test('headed resetViewport tags replacement-page navigation events with the original tabId', async () => {
    consoleBuffer.clear();
    networkBuffer.clear();
    const bmHeaded = new BrowserManager();
    const handlers = new Map<string, (...args: any[]) => void>();
    let replacementPage: any;
    const pinnedPage = {
      url: () => 'http://example.test/original',
      close: async () => {},
      on: () => {},
    } as any;
    const otherPage = {
      url: () => 'http://example.test/other',
      close: async () => {},
      on: () => {},
    } as any;
    replacementPage = {
      url: () => 'http://example.test/original',
      on: (ev: string, fn: (...args: any[]) => void) => { handlers.set(ev, fn); },
      goto: async () => {
        handlers.get('console')?.({ type: () => 'error', text: () => 'reset-viewport-startup-err' });
      },
      bringToFront: async () => {},
      close: async () => {},
    };
    const fakeContext = {
      newPage: async () => {
        // Simulate context.on('page') assigning a temporary listenerId and wiring page events
        const tempId = 99;
        (bmHeaded as any).pages.set(tempId, replacementPage);
        (bmHeaded as any).tabSessions.set(tempId, { getLoadedHtml: () => null });
        (bmHeaded as any).wirePageEvents(replacementPage);
        return replacementPage;
      },
    };
    (bmHeaded as any).connectionMode = 'headed';
    (bmHeaded as any).context = fakeContext;
    (bmHeaded as any).pages.set(1, pinnedPage);
    (bmHeaded as any).pages.set(2, otherPage);
    (bmHeaded as any).tabSessions.set(1, { page: pinnedPage, getPage: () => pinnedPage, getLoadedHtml: () => null });
    (bmHeaded as any).tabSessions.set(2, { page: otherPage, getPage: () => otherPage, getLoadedHtml: () => null });
    (bmHeaded as any).activeTabId = 1;

    try {
      await bmHeaded.resetViewport();
      const entries = consoleBuffer.toArray();
      const startup = entries.find(e => e.text === 'reset-viewport-startup-err');
      expect(startup).toBeDefined();
      expect(startup!.tabId).toBe(1);

      // Tab 2 should NOT see tab 1's resetViewport startup error, and tab 2 --clear must NOT erase it
      const session2 = { getPage: () => otherPage, getActiveFrameOrPage: () => otherPage } as any;
      const tab2Out = await _handleReadCommand('console', [], session2, bmHeaded);
      expect(tab2Out).not.toContain('reset-viewport-startup-err');
      expect(tab2Out).toContain('1 entry on other tabs; pass --all-tabs');
      await _handleReadCommand('console', ['--clear'], session2, bmHeaded);
      const session1 = { getPage: () => replacementPage, getActiveFrameOrPage: () => replacementPage } as any;
      expect(await _handleReadCommand('console', [], session1, bmHeaded)).toContain('reset-viewport-startup-err');
    } finally {
      consoleBuffer.clear();
      networkBuffer.clear();
    }
  });
});

// ─── Cookie Import ─────────────────────────────────────────────

describe('Cookie import', () => {
  test('cookie-import loads valid JSON cookies', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const tempFile = tmpp('browse-test-cookies.json');
    const cookies = [
      { name: 'test-cookie', value: 'test-value' },
      { name: 'another', value: '123' },
    ];
    fs.writeFileSync(tempFile, JSON.stringify(cookies));

    const result = await handleWriteCommand('cookie-import', [tempFile], bm);
    expect(result).toBe(`Loaded 2 cookies from ${tempFile}`);

    // Verify cookies were set
    const cookieList = await handleReadCommand('cookies', [], bm);
    expect(cookieList).toContain('test-cookie');
    expect(cookieList).toContain('test-value');
    expect(cookieList).toContain('another');

    fs.unlinkSync(tempFile);
  });

  test('cookie-import auto-fills domain from page URL', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const tempFile = tmpp('browse-test-cookies-nodomain.json');
    // Cookies without domain — should auto-fill from page URL
    const cookies = [{ name: 'autofill-test', value: 'works' }];
    fs.writeFileSync(tempFile, JSON.stringify(cookies));

    const result = await handleWriteCommand('cookie-import', [tempFile], bm);
    expect(result).toContain('Loaded 1');

    const cookieList = await handleReadCommand('cookies', [], bm);
    expect(cookieList).toContain('autofill-test');

    fs.unlinkSync(tempFile);
  });

  test('cookie-import preserves explicit domain', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const tempFile = tmpp('browse-test-cookies-domain.json');
    // Domain must match page hostname (127.0.0.1) — cross-domain cookies are now rejected
    const cookies = [{ name: 'explicit', value: 'domain', domain: '127.0.0.1', path: '/foo' }];
    fs.writeFileSync(tempFile, JSON.stringify(cookies));

    const result = await handleWriteCommand('cookie-import', [tempFile], bm);
    expect(result).toContain('Loaded 1');

    fs.unlinkSync(tempFile);
  });

  test('cookie-import with empty array succeeds', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const tempFile = tmpp('browse-test-cookies-empty.json');
    fs.writeFileSync(tempFile, '[]');

    const result = await handleWriteCommand('cookie-import', [tempFile], bm);
    expect(result).toBe(`Loaded 0 cookies from ${tempFile}`);

    fs.unlinkSync(tempFile);
  });

  test('cookie-import throws on file not found', async () => {
    try {
      await handleWriteCommand('cookie-import', [tmpp('nonexistent-cookies.json')], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('File not found');
    }
  });

  test('cookie-import throws on invalid JSON', async () => {
    const tempFile = tmpp('browse-test-cookies-bad.json');
    fs.writeFileSync(tempFile, 'not json {{{');

    try {
      await handleWriteCommand('cookie-import', [tempFile], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Invalid JSON');
    }

    fs.unlinkSync(tempFile);
  });

  test('cookie-import throws on non-array JSON', async () => {
    const tempFile = tmpp('browse-test-cookies-obj.json');
    fs.writeFileSync(tempFile, '{"name": "not-an-array"}');

    try {
      await handleWriteCommand('cookie-import', [tempFile], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('JSON array');
    }

    fs.unlinkSync(tempFile);
  });

  test('cookie-import throws on cookie missing name', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const tempFile = tmpp('browse-test-cookies-noname.json');
    fs.writeFileSync(tempFile, JSON.stringify([{ value: 'no-name' }]));

    try {
      await handleWriteCommand('cookie-import', [tempFile], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('name');
    }

    fs.unlinkSync(tempFile);
  });

  test('cookie-import no arg throws', async () => {
    try {
      await handleWriteCommand('cookie-import', [], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });
});

// ─── Security: Redact sensitive values (PR #21) ─────────────────

describe('Sensitive value redaction', () => {
  test('type command does not echo typed text', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const result = await handleWriteCommand('type', ['my-secret-password'], bm);
    expect(result).not.toContain('my-secret-password');
    expect(result).toContain('18 characters');
  });

  test('cookie command redacts value', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const result = await handleWriteCommand('cookie', ['session=secret123'], bm);
    expect(result).toContain('session');
    expect(result).toContain('****');
    expect(result).not.toContain('secret123');
  });

  test('header command redacts Authorization value', async () => {
    const result = await handleWriteCommand('header', ['Authorization:Bearer token-xyz'], bm);
    expect(result).toContain('Authorization');
    expect(result).toContain('****');
    expect(result).not.toContain('token-xyz');
  });

  test('header command shows non-sensitive values', async () => {
    const result = await handleWriteCommand('header', ['Content-Type:application/json'], bm);
    expect(result).toContain('Content-Type');
    expect(result).toContain('application/json');
    expect(result).not.toContain('****');
  });

  test('header command redacts X-API-Key', async () => {
    const result = await handleWriteCommand('header', ['X-API-Key:sk-12345'], bm);
    expect(result).toContain('X-API-Key');
    expect(result).toContain('****');
    expect(result).not.toContain('sk-12345');
  });

  test('storage set does not echo value', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const result = await handleReadCommand('storage', ['set', 'apiKey', 'secret-api-key-value'], bm);
    expect(result).toContain('apiKey');
    expect(result).not.toContain('secret-api-key-value');
  });

  test('forms redacts password field values', async () => {
    await handleWriteCommand('goto', [baseUrl + '/forms.html'], bm);
    const formsResult = await handleReadCommand('forms', [], bm);
    const forms = JSON.parse(formsResult);
    // Find password fields and verify they're redacted
    for (const form of forms) {
      for (const field of form.fields) {
        if (field.type === 'password') {
          expect(field.value === undefined || field.value === '[redacted]').toBe(true);
        }
      }
    }
  });
});

// ─── Security: Path traversal prevention (PR #26) ───────────────

describe('Path traversal prevention', () => {
  test('screenshot rejects path outside safe dirs', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    try {
      await handleMetaCommand('screenshot', ['/etc/evil.png'], bm, () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Path must be within');
    }
  });

  test('screenshot allows /tmp path', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const result = await handleMetaCommand('screenshot', [tmpp('test-safe.png')], bm, () => {});
    expect(result).toContain('Screenshot saved');
    try { fs.unlinkSync(tmpp('test-safe.png')); } catch {}
  });

  test('pdf rejects path outside safe dirs', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    try {
      await handleMetaCommand('pdf', ['/home/evil.pdf'], bm, () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Path must be within');
    }
  });

  test('responsive rejects path outside safe dirs', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    try {
      await handleMetaCommand('responsive', ['/var/evil'], bm, () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Path must be within');
    }
  });

  test('eval rejects path traversal with ..', async () => {
    try {
      await handleReadCommand('eval', ['../../etc/passwd'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Path must be within');
    }
  });

  test('eval rejects absolute path outside safe dirs', async () => {
    try {
      await handleReadCommand('eval', ['/etc/passwd'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Path must be within');
    }
  });

  test('eval allows /tmp path', async () => {
    const tmpFile = tmpp('test-eval-safe.js');
    fs.writeFileSync(tmpFile, 'document.title');
    try {
      const result = await handleReadCommand('eval', [tmpFile], bm);
      expect(typeof result).toBe('string');
    } finally {
      try { fs.unlinkSync(tmpFile); } catch {}
    }
  });

  test('screenshot rejects /tmpevil prefix collision', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    try {
      await handleMetaCommand('screenshot', ['/tmpevil/steal.png'], bm, () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Path must be within');
    }
  });

  test('cookie-import rejects path traversal', async () => {
    try {
      await handleWriteCommand('cookie-import', ['../../etc/shadow'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      // Traversal blocked by safe-directory check (#707) or explicit .. check
      expect(err.message).toMatch(/Path must be within|Path traversal/);
    }
  });

  test('cookie-import rejects absolute path outside safe dirs', async () => {
    try {
      await handleWriteCommand('cookie-import', ['/etc/passwd'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Path must be within');
    }
  });

  test('snapshot -a -o rejects path outside safe dirs', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    // First get a snapshot so refs exist
    await handleMetaCommand('snapshot', ['-i'], bm, () => {});
    try {
      await handleMetaCommand('snapshot', ['-a', '-o', '/etc/evil.png'], bm, () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Path must be within');
    }
  });
});

// ─── Chain command: cookie-import in chain ──────────────────────

describe('Chain with cookie-import', () => {
  test('cookie-import works inside chain', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const tmpCookies = tmpp('test-chain-cookies.json');
    fs.writeFileSync(tmpCookies, JSON.stringify([
      { name: 'chain_test', value: 'chain_value', domain: '127.0.0.1', path: '/' }
    ]));
    try {
      const commands = JSON.stringify([
        ['cookie-import', tmpCookies],
      ]);
      const result = await chainMeta(bm, [commands]);
      expect(result).toContain('[cookie-import]');
      expect(result).toContain('Loaded 1 cookie');
    } finally {
      try { fs.unlinkSync(tmpCookies); } catch {}
    }
  });
});

// ─── Network Idle Detection ─────────────────────────────────────

describe('Network idle', () => {
  test('click on fetch button waits for XHR to complete', async () => {
    await handleWriteCommand('goto', [baseUrl + '/network-idle.html'], bm);
    // Click the button that triggers a fetch → networkidle waits for it
    await handleWriteCommand('click', ['#fetch-btn'], bm);
    // The DOM should be updated by the time click returns
    const result = await handleReadCommand('js', ['document.getElementById("result").textContent'], bm);
    expect(result).toContain('Data loaded');
  });

  test('click on static button has no latency penalty', async () => {
    await handleWriteCommand('goto', [baseUrl + '/network-idle.html'], bm);
    const start = Date.now();
    await handleWriteCommand('click', ['#static-btn'], bm);
    const elapsed = Date.now() - start;
    // Static click should complete well under 2s (the networkidle timeout)
    // networkidle resolves immediately when no requests are in flight
    expect(elapsed).toBeLessThan(1500);
    const result = await handleReadCommand('js', ['document.getElementById("static-result").textContent'], bm);
    expect(result).toBe('Static action done');
  });

  test('fill triggers networkidle wait', async () => {
    await handleWriteCommand('goto', [baseUrl + '/forms.html'], bm);
    // fill should complete without error (networkidle resolves immediately on static page)
    const result = await handleWriteCommand('fill', ['#email', 'idle@test.com'], bm);
    expect(result).toContain('Filled');
  });
});

// ─── Chain Pipe Format ──────────────────────────────────────────

describe('Chain pipe format', () => {
  test('pipe-delimited commands work', async () => {
    const result = await chainMeta(bm, [`goto ${baseUrl}/basic.html | js document.title`]);
    expect(result).toContain('[goto]');
    expect(result).toContain('[js]');
    expect(result).toContain('Test Page - Basic');
  });

  test('pipe format with quoted args', async () => {
    const result = await chainMeta(bm, [`goto ${baseUrl}/forms.html | fill #email "pipe@test.com"`]);
    expect(result).toContain('[fill]');
    expect(result).toContain('Filled');
    // Verify the fill actually worked
    const val = await handleReadCommand('js', ['document.querySelector("#email").value'], bm);
    expect(val).toBe('pipe@test.com');
  });

  test('JSON format still works', async () => {
    const commands = JSON.stringify([
      ['goto', baseUrl + '/basic.html'],
      ['js', 'document.title'],
    ]);
    const result = await chainMeta(bm, [commands]);
    expect(result).toContain('[goto]');
    expect(result).toContain('Test Page - Basic');
  });

  test('pipe format with unknown command includes error', async () => {
    const result = await chainMeta(bm, ['bogus command']);
    expect(result).toContain('ERROR');
    expect(result).toContain('Unknown command: bogus');
  });
});

// ─── State Persistence ──────────────────────────────────────────

describe('State persistence', () => {
  test('state save and load round-trip', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    // Set a cookie so we can verify it persists
    await handleWriteCommand('cookie', ['state_test=hello'], bm);

    // Save state
    const saveResult = await handleMetaCommand('state', ['save', 'test-roundtrip'], bm, async () => {});
    expect(saveResult).toContain('State saved');
    expect(saveResult).toContain('Cookies stored in plaintext');

    // Navigate away
    await handleWriteCommand('goto', [baseUrl + '/forms.html'], bm);

    // Load state — should restore to basic.html with cookie
    const loadResult = await handleMetaCommand('state', ['load', 'test-roundtrip'], bm, async () => {});
    expect(loadResult).toContain('State loaded');

    // Verify we're back on basic.html
    const url = await handleReadCommand('js', ['location.pathname'], bm);
    expect(url).toContain('basic.html');

    // Clean up
    try {
      const { resolveConfig } = await import('../src/config');
      const config = resolveConfig();
      fs.unlinkSync(`${config.stateDir}/browse-states/test-roundtrip.json`);
    } catch {}
  });

  test('state save rejects invalid names', async () => {
    try {
      await handleMetaCommand('state', ['save', '../../evil'], bm, async () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('alphanumeric');
    }
  });

  test('state save accepts valid names', async () => {
    const result = await handleMetaCommand('state', ['save', 'my-state_1'], bm, async () => {});
    expect(result).toContain('State saved');
    // Clean up
    try {
      const { resolveConfig } = await import('../src/config');
      const config = resolveConfig();
      fs.unlinkSync(`${config.stateDir}/browse-states/my-state_1.json`);
    } catch {}
  });

  test('state load rejects missing state', async () => {
    try {
      await handleMetaCommand('state', ['load', 'nonexistent-state-xyz'], bm, async () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('State not found');
    }
  });

  test('state requires action and name', async () => {
    try {
      await handleMetaCommand('state', [], bm, async () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });
});

// ─── Frame (Iframe Support) ─────────────────────────────────────

describe('Frame', () => {
  test('frame switch to iframe and back', async () => {
    await handleWriteCommand('goto', [baseUrl + '/iframe.html'], bm);

    // Verify we're on the main page
    const mainTitle = await handleReadCommand('js', ['document.getElementById("main-title").textContent'], bm);
    expect(mainTitle).toBe('Main Page');

    // Switch to iframe by CSS selector
    const switchResult = await handleMetaCommand('frame', ['#test-frame'], bm, async () => {});
    expect(switchResult).toContain('Switched to frame');

    // Verify we can read iframe content
    const frameTitle = await handleReadCommand('js', ['document.getElementById("frame-title").textContent'], bm);
    expect(frameTitle).toBe('Inside Frame');

    // Switch back to main
    const mainResult = await handleMetaCommand('frame', ['main'], bm, async () => {});
    expect(mainResult).toBe('Switched to main frame');

    // Verify we're back on the main page
    const mainTitleAgain = await handleReadCommand('js', ['document.getElementById("main-title").textContent'], bm);
    expect(mainTitleAgain).toBe('Main Page');
  });

  test('snapshot shows frame context header', async () => {
    await handleWriteCommand('goto', [baseUrl + '/iframe.html'], bm);
    await handleMetaCommand('frame', ['#test-frame'], bm, async () => {});

    const snap = await handleMetaCommand('snapshot', ['-i'], bm, async () => {});
    expect(snap).toContain('[Context: iframe');

    // Clean up — return to main
    await handleMetaCommand('frame', ['main'], bm, async () => {});
  });

  test('goto throws error when in frame context', async () => {
    await handleWriteCommand('goto', [baseUrl + '/iframe.html'], bm);
    await handleMetaCommand('frame', ['#test-frame'], bm, async () => {});

    try {
      await handleWriteCommand('goto', ['https://example.com'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Cannot use goto inside a frame');
    }

    await handleMetaCommand('frame', ['main'], bm, async () => {});
  });

  test('frame requires argument', async () => {
    try {
      await handleMetaCommand('frame', [], bm, async () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toContain('Usage');
    }
  });

  test('fill works inside iframe', async () => {
    await handleWriteCommand('goto', [baseUrl + '/iframe.html'], bm);
    await handleMetaCommand('frame', ['#test-frame'], bm, async () => {});

    const result = await handleWriteCommand('fill', ['#frame-input', 'hello from frame'], bm);
    expect(result).toContain('Filled');

    const value = await handleReadCommand('js', ['document.getElementById("frame-input").value'], bm);
    expect(value).toBe('hello from frame');

    await handleMetaCommand('frame', ['main'], bm, async () => {});
  });
});

// ─── load-html ─────────────────────────────────────────────────

describe('load-html', () => {
  const tmpDir = '/tmp';
  const fixturePath = path.join(tmpDir, `browse-test-loadhtml-${Date.now()}.html`);
  const fragmentPath = path.join(tmpDir, `browse-test-fragment-${Date.now()}.html`);

  beforeAll(() => {
    fs.writeFileSync(fixturePath, '<html><body><h1 id="loaded">loaded by load-html</h1></body></html>');
    fs.writeFileSync(fragmentPath, '<div class="fragment" style="width:100px;height:50px">fragment</div>');
  });

  afterAll(() => {
    try { fs.unlinkSync(fixturePath); } catch {}
    try { fs.unlinkSync(fragmentPath); } catch {}
  });

  test('load-html loads HTML file into page', async () => {
    const result = await handleWriteCommand('load-html', [fixturePath], bm);
    expect(result).toContain('Loaded HTML:');
    expect(result).toContain(fixturePath);
    const text = await handleReadCommand('text', [], bm);
    expect(text).toContain('loaded by load-html');
  });

  test('load-html accepts bare HTML fragments (no doctype)', async () => {
    const result = await handleWriteCommand('load-html', [fragmentPath], bm);
    expect(result).toContain('Loaded HTML:');
    const html = await handleReadCommand('html', [], bm);
    expect(html).toContain('fragment');
  });

  test('load-html rejects missing file arg', async () => {
    try {
      await handleWriteCommand('load-html', [], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toMatch(/Usage: browse load-html/);
    }
  });

  test('load-html rejects non-.html extension', async () => {
    const txtPath = path.join(tmpDir, `load-html-test-${Date.now()}.txt`);
    fs.writeFileSync(txtPath, '<html></html>');
    try {
      await handleWriteCommand('load-html', [txtPath], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toMatch(/does not appear to be HTML/);
    } finally {
      try { fs.unlinkSync(txtPath); } catch {}
    }
  });

  test('load-html rejects .svg files', async () => {
    const svgPath = path.join(tmpDir, `load-html-test-${Date.now()}.svg`);
    fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><text>hi</text></svg>');
    try {
      await handleWriteCommand('load-html', [svgPath], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toMatch(/does not appear to be HTML/);
    } finally {
      try { fs.unlinkSync(svgPath); } catch {}
    }
  });

  test('load-html rejects file outside safe dirs', async () => {
    try {
      await handleWriteCommand('load-html', ['/etc/passwd.html'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toMatch(/must be under|not found|security policy/);
    }
  });

  test('load-html rejects missing file with actionable error', async () => {
    try {
      await handleWriteCommand('load-html', [path.join(tmpDir, 'does-not-exist.html')], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toMatch(/not found|security policy/);
    }
  });

  test('load-html rejects directory target', async () => {
    try {
      await handleWriteCommand('load-html', [path.join(tmpDir, 'browse-test-notafile.html') + '/'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      // Either "not found" or "is a directory" — both valid rejections
      expect(err.message).toMatch(/not found|directory|not a regular file|security policy/);
    }
  });

  test('load-html rejects binary content disguised as .html', async () => {
    const binPath = path.join(tmpDir, `load-html-binary-${Date.now()}.html`);
    // PNG magic bytes: 0x89 0x50 0x4E 0x47
    fs.writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));
    try {
      await handleWriteCommand('load-html', [binPath], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toMatch(/does not look like HTML/);
    } finally {
      try { fs.unlinkSync(binPath); } catch {}
    }
  });

  test('load-html strips UTF-8 BOM before magic-byte check', async () => {
    const bomPath = path.join(tmpDir, `load-html-bom-${Date.now()}.html`);
    const bomBytes = Buffer.from([0xEF, 0xBB, 0xBF]);
    fs.writeFileSync(bomPath, Buffer.concat([bomBytes, Buffer.from('<html><body>bom ok</body></html>')]));
    try {
      const result = await handleWriteCommand('load-html', [bomPath], bm);
      expect(result).toContain('Loaded HTML:');
    } finally {
      try { fs.unlinkSync(bomPath); } catch {}
    }
  });

  test('load-html --wait-until networkidle exercises non-default branch', async () => {
    const result = await handleWriteCommand('load-html', [fixturePath, '--wait-until', 'networkidle'], bm);
    expect(result).toContain('Loaded HTML:');
  });

  test('load-html rejects invalid --wait-until value', async () => {
    try {
      await handleWriteCommand('load-html', [fixturePath, '--wait-until', 'bogus'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toMatch(/Invalid --wait-until/);
    }
  });

  test('load-html rejects unknown flag', async () => {
    try {
      await handleWriteCommand('load-html', [fixturePath, '--bogus'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toMatch(/Unknown flag/);
    }
  });
});

// ─── screenshot --selector ─────────────────────────────────────

describe('screenshot --selector', () => {
  test('--selector flag with output path captures element', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const p = tmpp(`browse-test-selector-${Date.now()}.png`);
    const result = await handleMetaCommand('screenshot', ['--selector', '#title', p], bm, async () => {});
    expect(result).toContain('Screenshot saved (element)');
    expect(fs.existsSync(p)).toBe(true);
    fs.unlinkSync(p);
  });

  test('--selector conflicts with positional selector', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    try {
      await handleMetaCommand('screenshot', ['--selector', '#title', '.other'], bm, async () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toMatch(/conflicts with positional selector/);
    }
  });

  test('--selector conflicts with --clip', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    try {
      await handleMetaCommand('screenshot', ['--selector', '#title', '--clip', '0,0,100,100'], bm, async () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toMatch(/Cannot use --clip with a selector/);
    }
  });

  test('--selector with --base64 returns element base64', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    const result = await handleMetaCommand('screenshot', ['--selector', '#title', '--base64'], bm, async () => {});
    expect(result).toMatch(/^data:image\/png;base64,/);
  });

  test('--selector missing value throws', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    try {
      await handleMetaCommand('screenshot', ['--selector'], bm, async () => {});
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toMatch(/Usage: screenshot --selector/);
    }
  });
});

// ─── viewport --scale ───────────────────────────────────────────

describe('viewport --scale', () => {
  test('viewport WxH --scale 2 produces 2x dimension screenshot', async () => {
    const tmpFix = path.join('/tmp', `scale-${Date.now()}.html`);
    fs.writeFileSync(tmpFix, '<div id="box" style="width:100px;height:50px;background:#f00"></div>');
    try {
      await handleWriteCommand('viewport', ['200x200', '--scale', '2'], bm);
      await handleWriteCommand('load-html', [tmpFix], bm);
      const p = tmpp(`scale-${Date.now()}.png`);
      await handleMetaCommand('screenshot', ['--selector', '#box', p], bm, async () => {});
      // Parse PNG IHDR (bytes 16-23 are width/height big-endian u32)
      const buf = fs.readFileSync(p);
      const w = buf.readUInt32BE(16);
      const h = buf.readUInt32BE(20);
      // Box is 100x50 at 2x = 200x100
      expect(w).toBe(200);
      expect(h).toBe(100);
      fs.unlinkSync(p);
      // Reset scale for other tests
      await handleWriteCommand('viewport', ['1280x720', '--scale', '1'], bm);
    } finally {
      try { fs.unlinkSync(tmpFix); } catch {}
    }
  });

  test('viewport --scale without WxH keeps current size', async () => {
    await handleWriteCommand('viewport', ['800x600'], bm);
    const result = await handleWriteCommand('viewport', ['--scale', '2'], bm);
    expect(result).toContain('800x600');
    expect(result).toContain('2x');
    expect(bm.getDeviceScaleFactor()).toBe(2);
    await handleWriteCommand('viewport', ['1280x720', '--scale', '1'], bm);
  });

  test('--scale non-finite (NaN) throws', async () => {
    try {
      await handleWriteCommand('viewport', ['100x100', '--scale', 'abc'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toMatch(/not a finite number/);
    }
  });

  test('--scale out of range throws', async () => {
    try {
      await handleWriteCommand('viewport', ['100x100', '--scale', '4'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toMatch(/between 1 and 3/);
    }
    try {
      await handleWriteCommand('viewport', ['100x100', '--scale', '0.5'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toMatch(/between 1 and 3/);
    }
  });

  test('--scale missing value throws', async () => {
    try {
      await handleWriteCommand('viewport', ['--scale'], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toMatch(/missing value/);
    }
  });

  test('viewport with neither arg nor flag throws usage', async () => {
    try {
      await handleWriteCommand('viewport', [], bm);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.message).toMatch(/Usage: browse viewport/);
    }
  });
});

describe('viewport auto (unpin a pinned size)', () => {
  test('headless: viewport 375x812 then auto returns to the 1280x720 default', async () => {
    await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
    await handleWriteCommand('viewport', ['375x812'], bm);
    expect(await handleWriteCommand('viewport', ['auto'], bm)).toBe('Viewport reset to default 1280x720');
    expect(bm.getPage().viewportSize()).toEqual({ width: 1280, height: 720 });
    expect(await bm.getPage().evaluate(() => window.innerWidth)).toBe(1280);
    expect(bm.getCurrentViewport()).toEqual({ width: 1280, height: 720 });
  });

  test('reset and unpin are aliases', async () => {
    for (const alias of ['reset', 'unpin']) {
      await handleWriteCommand('viewport', ['400x300'], bm);
      await handleWriteCommand('viewport', [alias], bm);
      expect(bm.getPage().viewportSize()).toEqual({ width: 1280, height: 720 });
    }
  });

  test('auto rejects --scale', async () => {
    await expect(handleWriteCommand('viewport', ['auto', '--scale', '2'], bm)).rejects.toThrow(/cannot be combined/);
  });

  test('handler reports which reset the manager performed', async () => {
    for (const [mode, expected] of [['window', /follows the browser window/], ['default', /default 1280x720/]] as const) {
      const fakeBm = { resetViewport: async () => mode } as unknown as BrowserManager;
      expect(await _handleWriteCommand('viewport', ['auto'], bm.getActiveSession(), fakeBm)).toMatch(expected);
    }
  });

  test('headed: auto replaces the pinned page with a window-following one in the same tab', async () => {
    const context = await (bm as any).browser.newContext({ viewport: null });
    const headed = new BrowserManager();
    Object.assign(headed as any, { connectionMode: 'headed', context });
    try {
      const tabId = await headed.newTab(baseUrl + '/basic.html');
      await handleWriteCommand('viewport', ['600x400'], headed);
      const pinned = headed.getPage();
      expect(pinned.viewportSize()).toEqual({ width: 600, height: 400 });

      expect(await handleWriteCommand('viewport', ['auto'], headed)).toMatch(/follows the browser window/);
      const fresh = headed.getPage();
      expect(fresh).not.toBe(pinned);
      expect(pinned.isClosed()).toBe(true);
      expect(fresh.viewportSize()).toBeNull();
      expect(fresh.url()).toBe(baseUrl + '/basic.html');
      expect(headed.getActiveTabId()).toBe(tabId);
      expect(headed.getTabCount()).toBe(1);

      await headed.getActiveSession().setTabContent('<p id="kept">kept</p>');
      await handleWriteCommand('viewport', ['500x300'], headed);
      await handleWriteCommand('viewport', ['auto'], headed);
      expect(await headed.getPage().textContent('#kept')).toBe('kept');
      expect(headed.getPage().viewportSize()).toBeNull();
    } finally {
      await context.close();
    }
  });
});

// ─── setContent replay across context recreation ────────────────

describe('setContent replay (load-html survives viewport --scale)', () => {
  const tmpDir = '/tmp';

  test('load-html → viewport --scale 2 → content survives', async () => {
    const fix = path.join(tmpDir, `replay-${Date.now()}.html`);
    fs.writeFileSync(fix, '<h1 id="marker">replay-test-marker</h1>');
    try {
      await handleWriteCommand('load-html', [fix], bm);
      await handleWriteCommand('viewport', ['400x300', '--scale', '2'], bm);
      const text = await handleReadCommand('text', [], bm);
      expect(text).toContain('replay-test-marker');
      await handleWriteCommand('viewport', ['1280x720', '--scale', '1'], bm);
    } finally {
      try { fs.unlinkSync(fix); } catch {}
    }
  });

  test('double scale cycle: 2x → 1.5x, content still survives', async () => {
    const fix = path.join(tmpDir, `replay2-${Date.now()}.html`);
    fs.writeFileSync(fix, '<h2 id="m">double-cycle-marker</h2>');
    try {
      await handleWriteCommand('load-html', [fix], bm);
      await handleWriteCommand('viewport', ['400x300', '--scale', '2'], bm);
      await handleWriteCommand('viewport', ['400x300', '--scale', '1.5'], bm);
      const text = await handleReadCommand('text', [], bm);
      expect(text).toContain('double-cycle-marker');
      await handleWriteCommand('viewport', ['1280x720', '--scale', '1'], bm);
    } finally {
      try { fs.unlinkSync(fix); } catch {}
    }
  });

  test('goto clears loadedHtml — subsequent viewport --scale does NOT resurrect old HTML', async () => {
    const fix = path.join(tmpDir, `clear-${Date.now()}.html`);
    fs.writeFileSync(fix, '<div id="stale">stale-content</div>');
    try {
      await handleWriteCommand('load-html', [fix], bm);
      await handleWriteCommand('goto', [baseUrl + '/basic.html'], bm);
      await handleWriteCommand('viewport', ['400x300', '--scale', '2'], bm);
      const text = await handleReadCommand('text', [], bm);
      // Should see basic.html content, NOT the stale load-html content
      expect(text).not.toContain('stale-content');
      await handleWriteCommand('viewport', ['1280x720', '--scale', '1'], bm);
    } finally {
      try { fs.unlinkSync(fix); } catch {}
    }
  });
});

// ─── Alias routing ─────────────────────────────────────────────

describe('Command aliases', () => {
  const tmpDir = '/tmp';
  const aliasFix = path.join(tmpDir, `alias-${Date.now()}.html`);

  beforeAll(() => {
    fs.writeFileSync(aliasFix, '<p id="alias">alias routing ok</p>');
  });
  afterAll(() => {
    try { fs.unlinkSync(aliasFix); } catch {}
  });

  test('setcontent alias routes to load-html via chain', async () => {
    // Chain canonicalizes aliases end-to-end; verifies the dispatch path
    const result = await chainMeta(bm, [JSON.stringify([['setcontent', aliasFix]])]);
    expect(result).toContain('Loaded HTML:');
    const text = await handleReadCommand('text', [], bm);
    expect(text).toContain('alias routing ok');
  });

  test('set-content (hyphenated) alias also routes', async () => {
    const result = await chainMeta(bm, [JSON.stringify([['set-content', aliasFix]])]);
    expect(result).toContain('Loaded HTML:');
  });
});
