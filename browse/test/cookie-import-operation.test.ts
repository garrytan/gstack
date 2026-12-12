import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { BrowserManager } from '../src/browser-manager';
import { getCookieProfiles, parseCookieImportArgs, runCookieImport, validateCookieTarget } from '../src/cookie-import-operation';
import { generatePickerCode, handleCookiePickerRoute, hasActivePicker } from '../src/cookie-picker-routes';
import { getCookiePickerHTML } from '../src/cookie-picker-ui';
import { handleReadCommand } from '../src/read-commands';
import { handleWriteCommand } from '../src/write-commands';
import * as importer from '../src/cookie-import-browser';

let home: string;
let homeMock: ReturnType<typeof spyOn>;
let currentUrl: string;
let page: any;
let context: any;
let session: any;
let bm: BrowserManager;
let cdp: any;

function installProfile(name = 'Default', domain = '.example.test', badCookie = false) {
  const dir = path.join(home, '.config/chromium', name);
  fs.mkdirSync(dir, { recursive: true });
  expect(fs.realpathSync(dir).startsWith(fs.realpathSync(home) + path.sep)).toBe(true);
  const db = new Database(path.join(dir, 'Cookies'));
  db.run('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, has_expires INTEGER, samesite INTEGER)');
  db.run('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, 0, 1, 1, 0, 1)', [domain, 'session', 'synthetic-session', Buffer.alloc(0), '/']);
  if (badCookie) db.run('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, 0, 1, 1, 0, 1)', [domain, 'broken', '', Buffer.from('v20synthetic'), '/']);
  db.close();
}

async function route(method: string, pathname: string, body?: unknown, cookie?: string) {
  const url = new URL('http://127.0.0.1:9470/cookie-picker' + pathname);
  let pickerInstance = '';
  if (cookie) {
    const document = await handleCookiePickerRoute(new URL(url.origin + '/cookie-picker'), new Request(url.origin + '/cookie-picker', {
      headers: { Cookie: cookie },
    }), bm, 'fixture');
    const html = await document.text();
    pickerInstance = JSON.parse(html.match(/<script id="picker-config" type="application\/json">(.*?)<\/script>/s)![1]).pickerInstance;
  }
  return handleCookiePickerRoute(url, new Request(url, {
    method,
    headers: cookie ? { Cookie: cookie, Origin: url.origin, 'Content-Type': 'application/json', 'X-Gstack-Picker-Instance': pickerInstance } : { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), bm, 'fixture');
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cookie-op-'));
  homeMock = spyOn(os, 'homedir').mockReturnValue(home);
  currentUrl = 'https://example.test/protected';
  const cdpEvents = new EventEmitter();
  const pageEvents = new EventEmitter();
  const frame = {};
  cdp = {
    on: cdpEvents.on.bind(cdpEvents), off: cdpEvents.off.bind(cdpEvents), detach: mock(async () => {}),
    send: mock(async (method: string, params: any) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'fixture-frame' } } };
      if (method === 'Runtime.enable') return {};
      if (method === 'Page.createIsolatedWorld') {
        cdpEvents.emit('Runtime.executionContextCreated', { context: { name: params.worldName, id: 7, uniqueId: 'fixture-world', auxData: { frameId: 'fixture-frame', isDefault: false } } });
        return { executionContextId: 7 };
      }
      if (method === 'Runtime.evaluate') return { result: { value: 100 } };
      if (method === 'Runtime.callFunctionOn') return { result: { value: 'cleared' } };
      throw new Error('Unexpected protocol method');
    }),
  };
  context = { addCookies: mock(async () => {}), clearCookies: mock(async () => {}),
    browser: () => ({ browserType: () => ({ name: () => 'chromium' }) }), newCDPSession: mock(async () => cdp) };
  page = {
    url: () => currentUrl,
    isClosed: () => false,
    context: () => context,
    evaluate: mock(async () => 'cleared'),
    reload: mock(async () => { throw new Error('Should not reload'); }),
    mainFrame: () => frame, on: pageEvents.on.bind(pageEvents), off: pageEvents.off.bind(pageEvents),
  };
  session = { getPage: () => page, getFrame: () => null, getActiveFrameOrPage: () => page };
  bm = new BrowserManager();
  spyOn(bm, 'getActiveSession').mockReturnValue(session);
});

afterEach(() => {
  homeMock.mockRestore();
  const now = Date.now;
  Date.now = () => now() + 300_000 + 3_600_000 + 1;
  try { hasActivePicker(); } finally { Date.now = now; }
  fs.rmSync(home, { recursive: true, force: true });
});

describe('cookie picker mutation origin policy', () => {
  for (const action of ['import', 'remove']) {
    for (const origin of [undefined, 'null', 'http://127.0.0.1:9988', 'http://localhost:9470', 'https://attacker.test']) {
      test(`${action} rejects session mutation from ${origin ?? 'missing origin'} before touching the target`, async () => {
        installProfile();
        const code = generatePickerCode({ target: { page, url: currentUrl } });
        const exchanged = await route('GET', `?code=${code}`);
        const cookie = exchanged.headers.get('set-cookie')!;
        const url = new URL(`http://127.0.0.1:9470/cookie-picker/${action}`);
        const response = await handleCookiePickerRoute(url, new Request(url, {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'text/plain', 'Sec-Fetch-Site': 'same-site', ...(origin === undefined ? {} : { Origin: origin }) },
          body: JSON.stringify({ browser: 'Chromium', profile: 'Default', domains: ['example.test'], clearStorage: true }),
        }), bm, 'fixture');
        expect(response.status).toBe(403);
        expect((await response.json()).code).toBe('invalid_origin');
        expect(context.addCookies).not.toHaveBeenCalled();
        expect(context.clearCookies).not.toHaveBeenCalled();
        expect(cdp.send).not.toHaveBeenCalled();
      });
    }

    test(`${action} accepts the real picker origin and preserves bearer authorization without browser headers`, async () => {
      installProfile();
      const code = generatePickerCode({ target: { page, url: currentUrl } });
      const exchanged = await route('GET', `?code=${code}`);
      const cookie = exchanged.headers.get('set-cookie')!;
      const body = { browser: 'Chromium', profile: 'Default', domains: ['example.test'], clearStorage: true };
      expect((await route('POST', `/${action}`, body, cookie)).status).toBe(200);
      expect((await route('POST', `/${action}`, body)).status).toBe(200);
      if (action === 'import') {
        expect(context.addCookies).toHaveBeenCalledTimes(2);
        expect(cdp.send.mock.calls.filter(([method]: [string]) => method === 'Runtime.callFunctionOn')).toHaveLength(2);
      } else {
        expect(context.clearCookies).toHaveBeenCalledTimes(2);
      }
    });
  }
});

describe('cookie import argument and selection policy', () => {
  test('parses flag values independently from the browser position', () => {
    expect(parseCookieImportArgs(['--domain', '.EXAMPLE.TEST', 'chromium', '--profile', 'Profile 2'])).toEqual({ browser: 'chromium', domains: ['example.test'], profile: 'Profile 2' });
    expect(parseCookieImportArgs(['--domain', 'example.test'])).toEqual({ browser: 'comet', domains: ['example.test'] });
  });

  test('rejects missing duplicate unknown and incompatible options', () => {
    for (const args of [['--domain'], ['--profile', '--all'], ['--unknown'], ['chrome', 'edge'], ['--all', '--domain', 'example.test'], ['--all', '--clear-storage'], ['--all', '--all']]) {
      expect(() => parseCookieImportArgs(args)).toThrow();
    }
  });

  test('recommends a unique domain match without overriding explicit profiles', async () => {
    installProfile();
    installProfile('Profile 2', '.other.test');
    expect((await getCookieProfiles('chromium', ['example.test'])).recommendedProfile).toBe('Default');
    const result = await runCookieImport({ browser: 'chromium', profile: 'Profile 2', domains: ['other.test'] }, { page, url: currentUrl }, () => {});
    expect(result.profile).toBe('Profile 2');
  });

  test('does not guess among matching or unreadable profiles', async () => {
    installProfile();
    installProfile('Profile 2');
    expect((await getCookieProfiles('chromium', ['example.test'])).recommendedProfile).toBeUndefined();
    await expect(runCookieImport({ browser: 'chromium', domains: ['example.test'] }, { page, url: currentUrl }, () => {})).rejects.toMatchObject({ code: 'profile_required' });
    fs.writeFileSync(path.join(home, '.config/chromium/Profile 2/Cookies'), 'not a database');
    const profiles = await getCookieProfiles('chromium', ['example.test']);
    expect(profiles.recommendedProfile).toBeUndefined();
    expect(profiles.profiles.find(profile => profile.name === 'Profile 2')?.unavailable).toBe(true);
  });
});

describe('registered import callers', () => {
  test('picker applies cookies and activates the actual downstream JS-origin guard', async () => {
    installProfile();
    const response = await route('POST', '/import', { browser: 'chromium', profile: 'Default', domains: ['example.test'] });
    expect(response.status).toBe(200);
    const receipt = await response.json();
    expect(receipt.imported).toBe(1);
    expect(receipt.verification.reason).toBe('not_requested');
    expect(bm.getCookieImportedDomains().has('.example.test')).toBe(true);
    expect(context.addCookies).toHaveBeenCalledTimes(1);
    expect(page.evaluate).not.toHaveBeenCalled();
    expect(page.reload).not.toHaveBeenCalled();
    currentUrl = 'https://unrelated.test/';
    await expect(handleReadCommand('js', ['document.cookie'], session, bm)).rejects.toThrow('JS execution blocked');
  });

  test('direct command imports both domain spellings and preserves the domain guard', async () => {
    installProfile();
    const result = await handleWriteCommand('cookie-import-browser', ['--domain', 'example.test', 'chromium'], session, bm);
    expect(result).toContain('Imported 1 cookies');
    expect(result).toContain('Authentication: not_requested');
    expect(bm.hasCookieImports()).toBe(true);
    await expect(handleWriteCommand('cookie-import-browser', ['chromium', '--domain', 'other.test'], session, bm)).rejects.toMatchObject({ code: 'target_mismatch' });
  });

  test('direct --domain import on non-HTTP(S) tabs tells the user to open the target site first', async () => {
    installProfile();
    for (const nonHttpUrl of ['about:blank', 'file:///tmp/page.html', 'chrome://newtab/', 'data:text/html,hi', '']) {
      currentUrl = nonHttpUrl;
      const err: any = await handleWriteCommand('cookie-import-browser', ['chromium', '--domain', '.Example.Test.'], session, bm).catch(e => e);
      expect(err).toMatchObject({ code: 'no_target_page' });
      expect(err.message).toContain('No HTTP(S) page is open');
      expect(err.message).toContain('goto https://example.test');
      expect(err.message).not.toContain('picker');
      expect(err.message).not.toContain('changed');
    }
    expect(context.addCookies).not.toHaveBeenCalled();
  });

  test('validateCookieTarget distinguishes non-HTTP(S) tabs from closed or navigated targets', () => {
    currentUrl = 'http://example.test/login';
    expect(validateCookieTarget({ page, url: currentUrl }).href).toBe('http://example.test/login');
    currentUrl = 'https://example.test/protected';
    expect(validateCookieTarget({ page, url: currentUrl }).href).toBe('https://example.test/protected');

    currentUrl = 'about:blank';
    expect(() => validateCookieTarget({ page, url: 'about:blank' })).toThrow('No HTTP(S) page is open. Open the target site first, then retry.');
    const blankErr = (() => { try { validateCookieTarget({ page, url: 'about:blank' }); } catch (e) { return e; } })() as any;
    expect(blankErr.code).toBe('no_target_page');
    expect(blankErr.message).not.toContain('<domain>');
    const domainErr = (() => { try { validateCookieTarget({ page, url: 'about:blank' }, 'example.test'); } catch (e) { return e; } })() as any;
    expect(domainErr).toMatchObject({ code: 'no_target_page' });
    expect(domainErr.message).toContain('goto https://example.test');
    const invalidDomainErr = (() => { try { validateCookieTarget({ page, url: 'about:blank' }, 'bad/domain'); } catch (e) { return e; } })() as any;
    expect(invalidDomainErr).toMatchObject({ code: 'no_target_page' });
    expect(invalidDomainErr.message).toBe('No HTTP(S) page is open. Open the target site first, then retry.');

    // Closed tabs keep target_changed even if the captured URL was about:blank
    const closedBlank = { ...page, isClosed: () => true };
    for (const captured of ['https://example.test/protected', 'about:blank']) {
      const closedErr = (() => { try { validateCookieTarget({ page: closedBlank, url: captured }); } catch (e) { return e; } })() as any;
      expect(closedErr).toMatchObject({ code: 'target_changed' });
    }

    // Navigated tabs keep target_changed in every direction
    for (const [captured, live] of [
      ['https://example.test/protected', 'https://other.test/'],
      ['https://example.test/protected', 'about:blank'],
      ['about:blank', 'https://example.test/protected'],
    ]) {
      currentUrl = live;
      const navErr = (() => { try { validateCookieTarget({ page, url: captured }); } catch (e) { return e; } })() as any;
      expect(navErr).toMatchObject({ code: 'target_changed' });
    }

    // Throwing page access keeps target_changed
    const brokenPage = { isClosed: () => false, url: () => { throw new Error('detached'); } } as any;
    const brokenErr = (() => { try { validateCookieTarget({ page: brokenPage, url: 'https://example.test/' }); } catch (e) { return e; } })() as any;
    expect(brokenErr).toMatchObject({ code: 'target_changed' });
  });

  test('picker, storage reset, and auth verification keep target_changed on navigation and report no_target_page on blank tabs', async () => {
    installProfile();
    // CLI --all --verify-auth on about:blank reports no_target_page without a placeholder domain
    currentUrl = 'about:blank';
    const allVerifyErr: any = await handleWriteCommand('cookie-import-browser', ['chromium', '--profile', 'Default', '--all', '--verify-auth'], session, bm).catch(e => e);
    expect(allVerifyErr).toMatchObject({ code: 'no_target_page' });
    expect(allVerifyErr.message).toBe('No HTTP(S) page is open. Open the target site first, then retry.');

    // Picker captured on HTTP(S), then tab navigates to about:blank before import with clearStorage -> target_changed
    currentUrl = 'https://example.test/protected';
    const capturedCode = generatePickerCode({ target: { page, url: currentUrl } });
    const capturedCookie = (await route('GET', '?code=' + capturedCode)).headers.get('set-cookie')!.split(';')[0];
    currentUrl = 'about:blank';
    const navResp = await route('POST', '/import', { browser: 'chromium', profile: 'Default', domains: ['example.test'], clearStorage: true }, capturedCookie);
    expect(navResp.status).toBe(400);
    expect(await navResp.json()).toMatchObject({ code: 'target_changed' });

    // Picker captured on about:blank (unchanged) with clearStorage -> no_target_page
    const blankCode = generatePickerCode({ target: { page, url: 'about:blank' } });
    const blankCookie = (await route('GET', '?code=' + blankCode)).headers.get('set-cookie')!.split(';')[0];
    const blankResp = await route('POST', '/import', { browser: 'chromium', profile: 'Default', domains: ['example.test'], clearStorage: true }, blankCookie);
    expect(blankResp.status).toBe(400);
    expect(await blankResp.json()).toMatchObject({ code: 'no_target_page' });
    expect(context.addCookies).not.toHaveBeenCalled();

    // Auth verification after cookies applied when tab navigates to about:blank -> verification reason target_changed
    currentUrl = 'https://example.test/protected';
    context.addCookies.mockImplementationOnce(async () => { currentUrl = 'about:blank'; });
    const verifyReceipt = await runCookieImport(
      { browser: 'chromium', profile: 'Default', domains: ['example.test'], verifyAuth: true },
      { page, url: 'https://example.test/protected' },
      () => {},
      { identitySelector: '#me', expectedIdentity: 'Synthetic' },
    );
    expect(verifyReceipt.verification).toEqual({ verified: false, reason: 'target_changed' });

    // Picker UI allowlist exposes no_target_page while preserving target_changed
    const html = getCookiePickerHTML(9470);
    expect(html).toContain("no_target_page: 'No HTTP(S) page is open. Open the target site first, then reopen the picker.'");
    expect(html).toContain("target_changed: 'The captured target changed or is unavailable. Reopen the picker from the intended HTTP(S) page.'");
  });

  test('returns partial and zero receipts without exposing cookie values', async () => {
    installProfile('Default', '.example.test', true);
    const response = await route('POST', '/import', { browser: 'chromium', profile: 'Default', domains: ['example.test'] });
    const text = await response.text();
    const receipt = JSON.parse(text);
    expect(receipt.outcome).toBe('partial');
    expect(receipt.imported).toBe(1);
    expect(receipt.failed).toBe(1);
    expect(text).not.toContain('synthetic-session');
    const empty = await route('POST', '/import', { browser: 'chromium', profile: 'Default', domains: ['missing.test'] });
    expect(await empty.json()).toMatchObject({ imported: 0, outcome: 'empty' });
  });

  test('native fallback cannot erase unresolved source-cookie failures', async () => {
    installProfile();
    const db = new Database(path.join(home, '.config/chromium/Default/Cookies'));
    db.run("UPDATE cookies SET value = '', encrypted_value = ?", [Buffer.from('v20synthetic')]);
    db.close();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const native = spyOn(importer, 'importCookiesViaCdp').mockResolvedValue({ cookies: [], count: 0, failed: 0, domainCounts: {} });
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const result = await runCookieImport({ browser: 'chromium', profile: 'Default', domains: ['example.test'] }, { page, url: currentUrl }, () => {});
      expect(native).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ imported: 0, failed: 1, outcome: 'failed', failureReasons: { native_unrecovered: 1 } });
      expect(context.addCookies).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', platform);
      native.mockRestore();
    }
  });

  test('all-domain mode requires explicit consent and never resets storage', async () => {
    installProfile();
    const result = await handleWriteCommand('cookie-import-browser', ['chromium', '--profile', 'Default', '--all'], session, bm);
    expect(result).toContain('Used --all');
    expect(page.evaluate).not.toHaveBeenCalled();
    await expect(handleWriteCommand('cookie-import-browser', ['chromium', '--all', '--clear-storage'], session, bm)).rejects.toMatchObject({ code: 'bad_request' });
  });

  test('preflights requested verification before importing or resetting', async () => {
    installProfile();
    await expect(runCookieImport({ browser: 'chromium', profile: 'Default', domains: ['example.test'], verifyAuth: true, clearStorage: true }, { page, url: currentUrl }, () => {})).rejects.toMatchObject({ code: 'verification_not_configured' });
    expect(context.addCookies).not.toHaveBeenCalled();
    expect(page.evaluate).not.toHaveBeenCalled();
  });

  test('rejects unsupported reset before reading profiles or applying cookies', async () => {
    context.browser = () => ({ browserType: () => ({ name: () => 'firefox' }) });
    await expect(runCookieImport({ browser: 'chromium', domains: ['example.test'], clearStorage: true }, { page, url: currentUrl }, () => {})).rejects.toMatchObject({ code: 'storage_reset_unsupported' });
    expect(context.addCookies).not.toHaveBeenCalled();
    expect(context.newCDPSession).not.toHaveBeenCalled();
  });

  test('ordinary imports on other target engines remain available', async () => {
    installProfile();
    context.browser = () => ({ browserType: () => ({ name: () => 'webkit' }) });
    const result = await runCookieImport({ browser: 'chromium', profile: 'Default', domains: ['example.test'] }, { page, url: currentUrl }, () => {});
    expect(result.imported).toBe(1);
    expect(context.newCDPSession).not.toHaveBeenCalled();
  });

  test('zero import never resets or reports verified', async () => {
    installProfile();
    currentUrl = 'https://empty.example.test/';
    const result = await runCookieImport({ browser: 'chromium', profile: 'Default', domains: ['empty.example.test'], verifyAuth: true }, { page, url: currentUrl }, () => {}, { identitySelector: '.identity', expectedIdentity: 'Synthetic' });
    expect(result.imported).toBe(0);
    expect(result.verification.verified).toBe(false);
    expect(page.reload).not.toHaveBeenCalled();
  });

  test('explicit reset precedes application and reports later application failure', async () => {
    installProfile();
    context.addCookies.mockImplementation(async () => { throw new Error('synthetic-sensitive-error'); });
    const result = await runCookieImport({ browser: 'chromium', profile: 'Default', domains: ['example.test'], clearStorage: true }, { page, url: currentUrl }, domains => bm.trackCookieImportDomains(domains));
    expect(cdp.send.mock.calls.filter(([method]: [string]) => method === 'Runtime.callFunctionOn')).toHaveLength(1);
    expect(page.evaluate).not.toHaveBeenCalled();
    expect(result).toMatchObject({ reset: 'cleared', imported: 0, outcome: 'failed' });
    expect(JSON.stringify(result)).not.toContain('synthetic-sensitive-error');
    expect(bm.hasCookieImports()).toBe(true);
  });

  test('rejects a target switch during the import before a reset', async () => {
    installProfile();
    const pending = runCookieImport({ browser: 'chromium', profile: 'Default', domains: ['example.test'], clearStorage: true }, { page, url: currentUrl }, () => {});
    currentUrl = 'https://other.test/';
    await expect(pending).rejects.toMatchObject({ code: 'target_changed' });
    expect(page.evaluate).not.toHaveBeenCalled();
    expect(context.addCookies).not.toHaveBeenCalled();
  });

  test('serializes context mutations instead of replaying duplicate imports', async () => {
    installProfile();
    const blocked = Promise.withResolvers<void>();
    context.addCookies.mockImplementation(() => blocked.promise);
    const first = runCookieImport({ browser: 'chromium', profile: 'Default', domains: ['example.test'] }, { page, url: currentUrl }, () => {});
    await expect(runCookieImport({ browser: 'chromium', profile: 'Default', domains: ['example.test'] }, { page, url: currentUrl }, () => {})).rejects.toMatchObject({ code: 'import_busy' });
    blocked.resolve();
    expect((await first).imported).toBe(1);
    expect(context.addCookies).toHaveBeenCalledTimes(1);
  });

  test('picker session retains its captured destination instead of the newly active page', async () => {
    installProfile();
    const code = generatePickerCode({ target: { page, url: currentUrl } });
    const exchange = await route('GET', '?code=' + code);
    const cookie = exchange.headers.get('set-cookie')!.split(';')[0];
    const otherAdd = mock(async () => {});
    spyOn(bm, 'getActiveSession').mockReturnValue({ getPage: () => ({ context: () => ({ addCookies: otherAdd }), url: () => 'https://other.test/' }) } as any);
    const response = await route('POST', '/import', { browser: 'chromium', profile: 'Default', domains: ['example.test'] }, cookie);
    expect((await response.json()).imported).toBe(1);
    expect(context.addCookies).toHaveBeenCalledTimes(1);
    expect(otherAdd).not.toHaveBeenCalled();
  });

  test('one-time picker codes last five minutes and fail at the expiry boundary', async () => {
    const now = Date.now;
    const start = now();
    const code = generatePickerCode();
    Date.now = () => start + 299_999;
    try { expect((await route('GET', '?code=' + code)).status).toBe(302); } finally { Date.now = now; }
    const expired = generatePickerCode();
    Date.now = () => now() + 300_000;
    try { expect((await route('GET', '?code=' + expired)).status).toBe(403); } finally { Date.now = now; }
  });
});

describe('Windows Opera receipts and profile diagnostics', () => {
  const operaDb = (profile: string, rows: Array<{ domain: string; name: string; value?: string; encrypted?: Buffer }>) => {
    const dir = path.join(home, 'AppData/Roaming/Opera Software/Opera Stable', profile, 'Network');
    fs.mkdirSync(dir, { recursive: true });
    expect(fs.realpathSync(dir).startsWith(fs.realpathSync(home) + path.sep)).toBe(true);
    const db = new Database(path.join(dir, 'Cookies'));
    db.run('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, has_expires INTEGER, samesite INTEGER)');
    for (const row of rows) db.run('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, 0, 1, 1, 0, 1)', [row.domain, row.name, row.value ?? '', row.encrypted ?? Buffer.alloc(0), '/']);
    db.close();
  };
  const onPlatform = async <T>(value: string, run: () => Promise<T>): Promise<T> => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const appData = process.env.APPDATA;
    delete process.env.APPDATA;
    Object.defineProperty(process, 'platform', { value, configurable: true });
    try { return await run(); } finally {
      Object.defineProperty(process, 'platform', platform);
      if (appData === undefined) delete process.env.APPDATA; else process.env.APPDATA = appData;
    }
  };
  const recovery = 'Sign in manually: run `$B handoff`, sign in to the intended account in the window that opens, then run `$B resume` (needs a display). See BROWSER.md, Platform limits.';

  test('App-Bound-only Opera rows return a failed receipt without native extraction', async () => {
    operaDb('Default', [{ domain: '.example.test', name: 'bound', encrypted: Buffer.from('v20synthetic') }]);
    const native = spyOn(importer, 'importCookiesViaCdp');
    try {
      for (const verifyAuth of [false, true]) {
        const result = await onPlatform('win32', () => runCookieImport({ browser: 'opera', profile: 'Default', domains: ['example.test'], verifyAuth }, { page, url: currentUrl }, () => {}, verifyAuth ? { identitySelector: '#me', expectedIdentity: 'me' } : {}));
        expect(result).toEqual({
          browser: 'opera', profile: 'Default', imported: 0, failed: 1, domainCounts: {},
          failureReasons: { unsupported_encryption: 1 }, outcome: 'failed', reset: 'not_requested',
          verification: { verified: false, reason: verifyAuth ? 'no_cookies_imported' : 'not_requested' },
          message: `Some selected Opera cookies use App-Bound Encryption, which gstack cannot decrypt for this browser. ${recovery}`,
        });
      }
      expect(native).not.toHaveBeenCalled();
      expect(context.addCookies).not.toHaveBeenCalled();
    } finally {
      native.mockRestore();
    }
  });

  test('mixed App-Bound and undecryptable Opera rows name both causes', async () => {
    operaDb('Default', [{ domain: '.example.test', name: 'bound', encrypted: Buffer.from('v20synthetic') }]);
    const imported = spyOn(importer, 'importCookies').mockResolvedValue({ cookies: [], count: 0, failed: 2, domainCounts: {}, failureReasons: { unsupported_encryption: 1, decryption_failed: 1 } });
    try {
      const result = await onPlatform('win32', () => runCookieImport({ browser: 'opera', profile: 'Default', domains: ['example.test'] }, { page, url: currentUrl }, () => {}));
      expect(result.failureReasons).toEqual({ decryption_failed: 1, unsupported_encryption: 1 });
      expect(result.outcome).toBe('failed');
      expect(result.message).toBe(`Opera cookies could not be imported: some use App-Bound Encryption and others could not be decrypted. ${recovery}`);
    } finally {
      imported.mockRestore();
    }
  });

  test('partial Opera imports apply readable cookies and warn about skipped App-Bound rows', async () => {
    operaDb('Default', [
      { domain: '.example.test', name: 'plain', value: 'synthetic-plain' },
      { domain: '.example.test', name: 'bound', encrypted: Buffer.from('v20synthetic') },
    ]);
    const native = spyOn(importer, 'importCookiesViaCdp');
    try {
      const result = await onPlatform('win32', () => runCookieImport({ browser: 'opera', profile: 'Default', domains: ['example.test'] }, { page, url: currentUrl }, () => {}));
      expect(result).toMatchObject({ imported: 1, failed: 1, outcome: 'partial', failureReasons: { unsupported_encryption: 1 } });
      expect(result.message).toBe('Some Opera cookies use App-Bound Encryption and were skipped, so the session may not be restored. Check with `$B reload` (or --verify-auth); if you are signed out, run `$B handoff`, sign in, then `$B resume`.');
      expect(context.addCookies).toHaveBeenCalledTimes(1);
      expect(native).not.toHaveBeenCalled();
    } finally {
      native.mockRestore();
    }
  });

  test('native extraction guard rejects browsers without a native mapping before loading it', async () => {
    await onPlatform('win32', async () => {
      await expect(importer.importCookiesViaCdp('opera', ['example.test'])).rejects.toMatchObject({ code: 'native_unsupported_browser' });
      await expect(importer.importCookiesViaCdp('arc', ['example.test'])).rejects.toMatchObject({ code: 'not_supported' });
    });
  });

  test('CLI receipt text lists sorted failure reasons after the message', async () => {
    const { formatCookieImportResult } = await import('../src/cookie-import-operation');
    const base = { browser: 'opera', profile: 'Default', imported: 0, failed: 2, domainCounts: {}, outcome: 'failed' as const, reset: 'not_requested' as const, verification: { verified: false, reason: 'not_requested' }, message: 'Message.' };
    expect(formatCookieImportResult({ ...base, failureReasons: { unsupported_encryption: 1, decryption_failed: 1 } })).toContain('Message. Failure reasons: decryption_failed=1, unsupported_encryption=1. Storage reset:');
    expect(formatCookieImportResult({ ...base, failureReasons: {} })).toContain('Message. Storage reset:');
  });

  test('a missing browser reports where it looked instead of asking for a profile', async () => {
    await onPlatform('darwin', async () => {
      const error: any = await runCookieImport({ browser: 'opera', domains: ['example.test'] }, { page, url: currentUrl }, () => {}).catch(caught => caught);
      expect(error.code).toBe('not_installed');
      expect(error.message.startsWith('Opera cookie import is available on Windows only.')).toBe(true);
      expect(error.message).toContain('%APPDATA%\\Opera Software\\Opera Stable');
      expect(error.message).toContain('Browsers available on this OS:');
      expect(error.message).toContain('Chrome (chrome)');
    });
    await onPlatform('win32', async () => {
      const error: any = await runCookieImport({ browser: 'opera-gx', domains: ['example.test'] }, { page, url: currentUrl }, () => {}).catch(caught => caught);
      expect(error.code).toBe('not_installed');
      expect(error.message).toContain('No supported Opera GX cookie database found.');
      expect(error.message).toContain(path.join('AppData', 'Roaming', 'Opera Software', 'Opera GX Stable', 'Default', 'Network', 'Cookies'));
      expect(error.message).toContain('Supported layout: %APPDATA%\\Opera Software\\Opera GX Stable\\<Default|Profile N>\\Network\\Cookies');
    });
  });

  test('profile diagnostics explain ambiguity, empty matches, unreadable profiles and --all', async () => {
    installProfile();
    installProfile('Profile 2');
    const run = (options: any) => runCookieImport({ browser: 'chromium', ...options }, { page, url: currentUrl }, () => {}).catch(caught => caught);
    let error = await run({ domains: ['example.test'] });
    expect(error.code).toBe('profile_required');
    expect(error.message).toBe('Chromium has several profiles with cookies for example.test: Default, Profile 2. Retry with --profile "<dir>", or run `$B cookie-import-browser chromium` to choose in the picker.');
    error = await run({ domains: ['missing.test'] });
    expect(error.message).toBe('No Chromium profile has cookies for missing.test. Check the domain and that you are signed in to it in Chromium.');
    error = await run({ all: true });
    expect(error.message).toBe('Chromium has several profiles: Default, Profile 2. Retry with --profile "<dir>", or run `$B cookie-import-browser chromium` to choose in the picker.');
    fs.writeFileSync(path.join(home, '.config/chromium/Profile 2/Cookies'), 'not a database');
    error = await run({ domains: ['example.test'] });
    expect(error.code).toBe('profile_required');
    expect(error.message).toBe('Chromium profiles Profile 2 could not be read (the browser may be locking them). Close Chromium and retry, or pass --profile. Profiles with cookies for example.test: Default.');
    expect(error.message).not.toContain('synthetic-session');
  });

  test('a profile that appears after listing asks for an explicit profile', async () => {
    const list = spyOn(importer, 'listProfiles').mockReturnValue([]);
    try {
      installProfile();
      const error: any = await runCookieImport({ browser: 'chromium', domains: ['example.test'] }, { page, url: currentUrl }, () => {}).catch(caught => caught);
      expect(error.code).toBe('profile_required');
      expect(error.message).toContain('Chromium profiles changed while selecting.');
    } finally {
      list.mockRestore();
    }
  });
});
