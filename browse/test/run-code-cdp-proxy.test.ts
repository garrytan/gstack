import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import {
  ROOT_ALLOWED_COMMANDS,
  TAB_ALLOWED_COMMANDS,
  TAB_ALLOWED_EVENTS,
  projectCdpEvent,
  sanitizeCdpResult,
  scrubSensitiveHeaders,
  withScopedCdpProxy,
  type CdpMessage,
  type ScopedCdpProxyHandle,
} from '../src/run-code-cdp-proxy';
import { projectNetworkRequest } from '../src/run-code-cdp-allowlist';
import { compileUserScript } from '../src/run-code-worker';
import { RUN_CODE_SCOPED_SESSION_ID } from '../src/run-code-constants';

const REPO_ROOT = path.resolve(import.meta.dir, '..', '..');
const CENSUS_PATH = path.join(import.meta.dir, 'fixtures', 'run-code-cdp-census.json');

interface TestServers {
  allowedServer: http.Server;
  allowedBase: string;
  disallowedServer: http.Server;
  disallowedBase: string;
  disallowedHits: Array<{ method: string; url: string }>;
  setDynamicBlock: (v: boolean) => void;
  close: () => void;
}

async function startTestServers(): Promise<TestServers> {
  const disallowedHits: Array<{ method: string; url: string }> = [];
  const disallowedServer = http.createServer((req, res) => {
    disallowedHits.push({ method: req.method || 'GET', url: req.url || '/' });
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body>DISALLOWED REACHED</body></html>');
  });
  await new Promise<void>((r) => disallowedServer.listen(0, '127.0.0.1', r));
  const disallowedBase = `http://127.0.0.1:${(disallowedServer.address() as any).port}`;

  let dynamicBlock = false;
  const allowedServer = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    res.setHeader('Cache-Control', 'no-store');
    if (u.pathname === '/app') {
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Set-Cookie': 'session=SECRET_COOKIE_CANARY; HttpOnly; Path=/',
      });
      res.end(`<!doctype html><html><head><title>Invoice Portal</title></head><body>
        <h1>Invoices</h1>
        <input id="q" aria-label="Search Query" />
        <button type="button" id="apply">Apply Filter</button>
        <input id="file-input" type="file" onchange="document.getElementById('upload-out').textContent = this.files[0]?.name || ''" />
        <div id="upload-out"></div>
        <table>
          <tr><td>INV-1</td><td>Paid</td><td><a class="dl-pdf" data-id="1" href="/pdf/1">PDF 1</a></td></tr>
          <tr><td>INV-2</td><td>Pending</td><td><a class="dl-pdf" data-id="2" href="/pdf/2">PDF 2</a></td></tr>
          <tr><td>INV-3</td><td>Paid</td><td><a class="dl-pdf" data-id="3" href="/pdf/3">PDF 3</a></td></tr>
        </table>
        <iframe id="invoice-frame" src="/iframe"></iframe>
        <iframe id="bad-iframe"></iframe>
        <a id="blank-bad" target="_blank" href="${disallowedBase}/from-blank">Bad Blank</a>
        <a id="blank-redir" target="_blank" href="/redirect-bad">Bad Blank Redir</a>
      </body></html>`);
      return;
    }
    if (u.pathname === '/iframe') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><body>
        <h2>Embedded Invoice Details</h2>
        <a class="dl-pdf" data-id="4" href="/pdf/4">PDF 4</a>
        <a class="dl-pdf" data-id="5" href="/pdf/5">PDF 5</a>
      </body></html>`);
      return;
    }
    if (u.pathname.startsWith('/pdf/')) {
      const id = u.pathname.split('/')[2];
      const body = Buffer.from(`%PDF-1.4\n% Invoice ${id}\n1 0 obj <<>> endobj\n%%EOF\n`);
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="invoice-${id}.pdf"`,
        'Content-Length': String(body.length),
      });
      res.end(body);
      return;
    }
    if (u.pathname === '/api/secret-redirect') {
      res.writeHead(302, {
        Location: '/api/secret-final',
        'Set-Cookie': 'redir_cookie=SECRET_REDIR_COOKIE; Path=/',
      });
      res.end();
      return;
    }
    if (u.pathname === '/api/secret-final') {
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Set-Cookie': 'final_cookie=SECRET_FINAL_COOKIE; Path=/',
      });
      res.end('ok');
      return;
    }
    if (u.pathname === '/page2') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><head><title>Page 2</title></head><body>Page 2</body></html>');
      return;
    }
    if (u.pathname === '/redirect-bad') {
      res.writeHead(302, { Location: disallowedBase + '/via-302' });
      res.end();
      return;
    }
    if (u.pathname === '/dynamic') {
      if (dynamicBlock) {
        res.writeHead(302, { Location: disallowedBase + '/via-reload-302' });
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><head><title>Dynamic</title></head><body>Dynamic OK</body></html>');
      }
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>((r) => allowedServer.listen(0, '127.0.0.1', r));
  const allowedBase = `http://127.0.0.1:${(allowedServer.address() as any).port}`;

  return {
    allowedServer,
    allowedBase,
    disallowedServer,
    disallowedBase,
    disallowedHits,
    setDynamicBlock: (v) => { dynamicBlock = v; },
    close: () => {
      allowedServer.close();
      disallowedServer.close();
    },
  };
}

function createConnectedProxyTransport(proxy: ScopedCdpProxyHandle, onSend: (msg: CdpMessage) => void) {
  const transport: {
    send(msg: CdpMessage): void;
    close(): void;
    onmessage?: (msg: CdpMessage) => void;
    onclose?: (reason?: string) => void;
  } = {
    send(msg: CdpMessage) {
      onSend(msg);
      queueMicrotask(() => proxy.handleInboundMessage(msg));
    },
    close() {
      queueMicrotask(() => transport.onclose?.('closed'));
    },
  };
  return transport;
}

describe('run-code scoped CDP proxy (Step-0 invariants & security)', () => {
  let servers: TestServers;
  let browser: Browser;
  let context: BrowserContext;
  let tmpRoot: string;

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'run-code-proxy-test-'));
    servers = await startTestServers();
    browser = await chromium.launch({ headless: true, ...(process.env.GSTACK_CHROMIUM_PATH ? { executablePath: process.env.GSTACK_CHROMIUM_PATH } : {}) });
    context = await browser.newContext();
  });

  afterAll(async () => {
    await browser?.close().catch(() => {});
    servers?.close();
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('1. golden Playwright 1.65.2 CDP census matches patch pin and observes zero unlisted methods', async () => {
    const census = JSON.parse(fs.readFileSync(CENSUS_PATH, 'utf8'));
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'node_modules/playwright-core/package.json'), 'utf8'));
    const patchBytes = fs.readFileSync(path.join(REPO_ROOT, census.patchFile));
    const actualSha = crypto.createHash('sha256').update(patchBytes).digest('hex');

    expect(pkg.version).toBe(census.playwrightCoreVersion);
    expect(actualSha).toBe(census.patchSha256);

    for (const m of census.rootCommands) expect(ROOT_ALLOWED_COMMANDS.has(m)).toBe(true);
    for (const m of census.observedTabCommands) expect(TAB_ALLOWED_COMMANDS.has(m)).toBe(true);
    for (const e of census.observedTabEvents) expect(TAB_ALLOWED_EVENTS.has(e)).toBe(true);

    const page = await context.newPage();
    await page.goto(servers.allowedBase + '/app');
    const artifactsDir = fs.mkdtempSync(path.join(tmpRoot, 'census-art-'));
    const uploadPath = path.join(tmpRoot, 'sample-upload.txt');
    fs.writeFileSync(uploadPath, 'upload-bytes');

    const observedRoot = new Set<string>();
    const observedTab = new Set<string>();
    let attaches = 0;
    let detaches = 0;

    let transport!: ReturnType<typeof createConnectedProxyTransport>;
    await withScopedCdpProxy({
      page,
      artifactsDir,
      sendFrame: (frame) => transport?.onmessage?.(frame),
      sessionHooks: { onAttach: () => { attaches++; }, onDetach: () => { detaches++; } },
    }, async (proxy) => {
      transport = createConnectedProxyTransport(proxy, (msg) => {
        if (msg.method) {
          if (!msg.sessionId) observedRoot.add(msg.method);
          else observedTab.add(msg.method);
        }
      });
      const pwBrowser = await (chromium as any).connectOverCDP(transport, { isLocal: true, artifactsDir });
      try {
        const p: Page = pwBrowser.contexts()[0].pages()[0];
        const paidRows = p.locator('tr').filter({ hasText: 'Paid' });
        expect(await paidRows.count()).toBe(2);
        await p.locator('.nonexistent').or(p.getByRole('button', { name: 'Apply Filter' })).click();
        await p.getByLabel('Search Query').fill('october');
        await p.locator('#file-input').setInputFiles(uploadPath);
        expect(await p.locator('#upload-out').textContent()).toBe('sample-upload.txt');
        expect(await p.frameLocator('#invoice-frame').getByRole('heading').innerText()).toBe('Embedded Invoice Details');
        expect((await p.screenshot()).length).toBeGreaterThan(1000);
        expect((await p.pdf()).length).toBeGreaterThan(1000);
        await p.goto(servers.allowedBase + '/page2');
        await p.goBack();
        await p.reload();
      } finally {
        await pwBrowser.close().catch(() => {});
      }
    });

    expect(attaches).toBe(2);
    expect(detaches).toBe(attaches);
    for (const m of observedRoot) expect(ROOT_ALLOWED_COMMANDS.has(m), `Unlisted root CDP method: ${m}`).toBe(true);
    for (const m of observedTab) expect(TAB_ALLOWED_COMMANDS.has(m), `Unlisted tab CDP method: ${m}`).toBe(true);

    await page.close();
  });

  test('2. deny-default root and tab CDP command matrix rejects all privileged methods', async () => {
    const page = await context.newPage();
    await page.goto(servers.allowedBase + '/app');
    const artifactsDir = fs.mkdtempSync(path.join(tmpRoot, 'deny-art-'));
    const responses = new Map<number, CdpMessage>();

    await withScopedCdpProxy({
      page,
      artifactsDir,
      sendFrame: (frame) => { if (typeof frame.id === 'number') responses.set(frame.id, frame); },
    }, async (proxy) => {
      const deniedRoot = [
        'Target.getTargets', 'Target.createTarget', 'Target.attachToTarget',
        'Target.closeTarget', 'Target.createBrowserContext', 'Storage.getCookies',
        'Network.getAllCookies', 'Browser.close', 'Browser.grantPermissions',
        'SystemInfo.getProcessInfo', 'Tracing.start',
      ];
      let nextId = 1;
      for (const method of deniedRoot) {
        const id = nextId++;
        proxy.handleInboundMessage({ id, method, params: {} });
        const resp = responses.get(id);
        expect(resp?.error?.code, method).toBe(-32000);
        expect(resp?.error?.message, method).toContain('Scoped CDP denied');
      }

      const deniedTab = [
        'Page.close', 'Target.createTarget', 'Target.getTargets',
        'Target.exposeDevToolsProtocol', 'Storage.getCookies', 'Storage.clearDataForOrigin',
        'Network.getCookies', 'Network.getAllCookies', 'Network.setCookie',
        'Network.deleteCookies', 'Fetch.enable', 'Fetch.disable',
      ];
      for (const method of deniedTab) {
        const id = nextId++;
        proxy.handleInboundMessage({ id, sessionId: RUN_CODE_SCOPED_SESSION_ID, method, params: {} });
        await new Promise((r) => setTimeout(r, 5));
        const resp = responses.get(id);
        expect(resp?.error?.code, method).toBe(-32000);
        expect(resp?.error?.message, method).toContain('Scoped CDP denied');
      }

      // Unknown sessionId is denied
      const badSidId = nextId++;
      proxy.handleInboundMessage({ id: badSidId, sessionId: 'other-tab-99', method: 'Runtime.evaluate', params: { expression: '1' } });
      expect(responses.get(badSidId)?.error?.code).toBe(-32000);

      // Synthetic tab Target.setAutoAttach replies {} immediately
      const autoAttachId = nextId++;
      proxy.handleInboundMessage({
        id: autoAttachId,
        sessionId: RUN_CODE_SCOPED_SESSION_ID,
        method: 'Target.setAutoAttach',
        params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(responses.get(autoAttachId)?.result).toEqual({});

      // DOM.setFileInputFiles outside SAFE_DIRECTORIES is rejected
      const badFileId = nextId++;
      proxy.handleInboundMessage({
        id: badFileId,
        sessionId: RUN_CODE_SCOPED_SESSION_ID,
        method: 'DOM.setFileInputFiles',
        params: { files: ['/etc/passwd'] },
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(responses.get(badFileId)?.error?.message).toContain('file upload denied');

      // IO.read with forged handle is rejected
      const badIoId = nextId++;
      proxy.handleInboundMessage({
        id: badIoId,
        sessionId: RUN_CODE_SCOPED_SESSION_ID,
        method: 'IO.read',
        params: { handle: 'forged-stream-1' },
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(responses.get(badIoId)?.error?.message).toContain('IO handle was not issued');
    });

    await page.close();
  });

  test('3. allowlist field projection strips cookie/auth canaries across normal responses and 302 redirects', async () => {
    // Unit verification of projectCdpEvent + sanitizeCdpResult
    const projectedExtra = projectCdpEvent('Network.responseReceivedExtraInfo', {
      requestId: 'r1',
      statusCode: 302,
      headers: { 'Set-Cookie': 'a=SECRET_REDIR_COOKIE', 'Content-Type': 'text/plain', 'Authorization': 'Bearer SECRET_AUTH_CANARY' },
      headersText: 'HTTP/1.1 302\r\nSet-Cookie: a=SECRET_REDIR_COOKIE\r\n',
      blockedCookies: [{ cookie: { value: 'SECRET_COOKIE_CANARY' } }],
      exemptedCookies: [{ cookie: { value: 'SECRET_COOKIE_CANARY' } }],
    });
    const projectedExtraStr = JSON.stringify(projectedExtra);
    expect(projectedExtraStr).not.toContain('SECRET_REDIR_COOKIE');
    expect(projectedExtraStr).not.toContain('SECRET_AUTH_CANARY');
    expect(projectedExtraStr).not.toContain('SECRET_COOKIE_CANARY');
    expect(projectedExtraStr).not.toContain('headersText');
    expect(projectedExtraStr).not.toContain('blockedCookies');
    expect(projectedExtraStr).not.toContain('exemptedCookies');
    expect((projectedExtra as any).headers['Content-Type']).toBe('text/plain');

    expect(scrubSensitiveHeaders({ Cookie: 'x', 'Proxy-Authorization': 'y', 'X-Safe': 'ok' })).toEqual({ 'X-Safe': 'ok' });
    expect(sanitizeCdpResult({ headersText: 'secret', headers: { Authorization: 'x', Accept: '*/*' } })).toEqual({ headers: { Accept: '*/*' } });

    // Live Chromium relay verification across initial Set-Cookie + 302 redirect Set-Cookie + Authorization header
    const page = await context.newPage();
    const artifactsDir = fs.mkdtempSync(path.join(tmpRoot, 'redact-art-'));
    const serializedFrames: string[] = [];
    let transport!: ReturnType<typeof createConnectedProxyTransport>;

    await withScopedCdpProxy({
      page,
      artifactsDir,
      sendFrame: (frame) => {
        serializedFrames.push(JSON.stringify(frame));
        transport?.onmessage?.(frame);
      },
    }, async (proxy) => {
      transport = createConnectedProxyTransport(proxy, () => {});
      const pwBrowser = await (chromium as any).connectOverCDP(transport, { isLocal: true, artifactsDir });
      try {
        const p: Page = pwBrowser.contexts()[0].pages()[0];
        await p.goto(servers.allowedBase + '/app');
        const res = await p.evaluate(async () => {
          const r = await fetch('/api/secret-redirect', {
            headers: { Authorization: 'Bearer SECRET_AUTH_CANARY' },
          });
          return { status: r.status, text: await r.text() };
        });
        expect(res).toEqual({ status: 200, text: 'ok' });
      } finally {
        await pwBrowser.close().catch(() => {});
      }
    });

    const fullWireDump = serializedFrames.join('\n');
    expect(fullWireDump).toContain('Network.responseReceived');
    expect(fullWireDump).not.toContain('SECRET_COOKIE_CANARY');
    expect(fullWireDump).not.toContain('SECRET_REDIR_COOKIE');
    expect(fullWireDump).not.toContain('SECRET_FINAL_COOKIE');
    expect(fullWireDump).not.toContain('SECRET_AUTH_CANARY');
    expect(fullWireDump).not.toContain('associatedCookies');
    expect(fullWireDump).not.toContain('blockedCookies');
    expect(fullWireDump).not.toContain('exemptedCookies');
    expect(fullWireDump).not.toContain('headersText');

    await page.close();
  });

  test('4. independent download bridge persists 5 PDFs (main + iframe) to durable --out after worker teardown and enforces limits', async () => {
    const page = await context.newPage();
    await page.goto(servers.allowedBase + '/app');
    const artifactsDir = fs.mkdtempSync(path.join(tmpRoot, 'dl-art-'));
    const outDir = fs.mkdtempSync(path.join(tmpRoot, 'dl-out-'));
    let transport!: ReturnType<typeof createConnectedProxyTransport>;
    const durablePaths: string[] = [];

    await withScopedCdpProxy({
      page,
      artifactsDir,
      sendFrame: (frame) => transport?.onmessage?.(frame),
    }, async (proxy) => {
      transport = createConnectedProxyTransport(proxy, () => {});
      const pwBrowser = await (chromium as any).connectOverCDP(transport, { isLocal: true, artifactsDir });
      try {
        const p: Page = pwBrowser.contexts()[0].pages()[0];
        for (let i = 1; i <= 3; i++) {
          const [dl] = await Promise.all([
            p.waitForEvent('download'),
            p.locator(`a.dl-pdf[data-id="${i}"]`).click(),
          ]);
          expect(dl.suggestedFilename()).toBe(`invoice-${i}.pdf`);
          const dlPath = await dl.path();
          expect(fs.readFileSync(dlPath!, 'utf8')).toContain(`% Invoice ${i}`);
        }
        for (let i = 4; i <= 5; i++) {
          const [dl] = await Promise.all([
            p.waitForEvent('download'),
            p.frameLocator('#invoice-frame').locator(`a.dl-pdf[data-id="${i}"]`).click(),
          ]);
          expect(dl.suggestedFilename()).toBe(`invoice-${i}.pdf`);
          const dlPath = await dl.path();
          expect(fs.readFileSync(dlPath!, 'utf8')).toContain(`% Invoice ${i}`);
        }
        await proxy.drainDownloads();
        for (const rec of proxy.getDownloads()) {
          const target = path.join(outDir, rec.suggestedFilename);
          fs.copyFileSync(rec.tempPath, target);
          durablePaths.push(target);
        }
      } finally {
        await pwBrowser.close().catch(() => {});
      }
    });

    // Simulate worker teardown deleting temp artifactsDir — all 5 PDFs stay readable in outDir
    fs.rmSync(artifactsDir, { recursive: true, force: true });
    expect(durablePaths.length).toBe(5);
    for (let i = 1; i <= 5; i++) {
      const p = path.join(outDir, `invoice-${i}.pdf`);
      expect(fs.existsSync(p)).toBe(true);
      expect(fs.readFileSync(p, 'utf8')).toContain(`% Invoice ${i}`);
    }

    // Verify artifact count cap enforcement
    const capArtifactsDir = fs.mkdtempSync(path.join(tmpRoot, 'dl-cap-'));
    let limitHit: string | null = null;
    let transport2!: ReturnType<typeof createConnectedProxyTransport>;
    await withScopedCdpProxy({
      page,
      artifactsDir: capArtifactsDir,
      maxArtifactCount: 1,
      sendFrame: (frame) => transport2?.onmessage?.(frame),
      onArtifactLimit: (reason) => { limitHit = reason; },
    }, async (proxy) => {
      transport2 = createConnectedProxyTransport(proxy, () => {});
      const pwBrowser = await (chromium as any).connectOverCDP(transport2, { isLocal: true, artifactsDir: capArtifactsDir });
      try {
        const p: Page = pwBrowser.contexts()[0].pages()[0];
        const [dl1] = await Promise.all([
          p.waitForEvent('download'),
          p.locator('a.dl-pdf[data-id="1"]').click(),
        ]);
        expect(dl1.suggestedFilename()).toBe('invoice-1.pdf');
        await p.locator('a.dl-pdf[data-id="2"]').click();
        await new Promise((r) => setTimeout(r, 150));
        await proxy.drainDownloads();
        expect(proxy.getDownloads().length).toBe(1);
        expect(proxy.getArtifactLimitError()).toContain('exceeded limit');
        expect(limitHit).toContain('exceeded limit');
      } finally {
        await pwBrowser.close().catch(() => {});
      }
    });

    await page.close();
  });

  test('5. pre-dispatch boundary blocks direct nav, 302 redirect, JS assign, reload, history, iframe, and popups with zero destination arrivals', async () => {
    servers.disallowedHits.length = 0;
    servers.setDynamicBlock(false);
    let blockDynamicUrl = false;

    const pageA = await context.newPage();
    const pageB = await context.newPage();
    await pageA.goto(servers.allowedBase + '/app');
    await pageB.goto(servers.allowedBase + '/page2');

    const artifactsDir = fs.mkdtempSync(path.join(tmpRoot, 'nav-art-'));
    let transport!: ReturnType<typeof createConnectedProxyTransport>;

    await withScopedCdpProxy({
      page: pageA,
      artifactsDir,
      sendFrame: (frame) => transport?.onmessage?.(frame),
      navigationPolicy: {
        async checkUrl(url: string) {
          if (url.startsWith(servers.disallowedBase)) return `Disallowed destination: ${url}`;
          if (blockDynamicUrl && url.includes('/dynamic')) return `Dynamically blocked destination: ${url}`;
          return null;
        },
      },
    }, async (proxy) => {
      transport = createConnectedProxyTransport(proxy, () => {});
      const pwBrowser = await (chromium as any).connectOverCDP(transport, { isLocal: true, artifactsDir });
      try {
        const p: Page = pwBrowser.contexts()[0].pages()[0];

        // A. Direct page.goto(disallowed)
        await expect(p.goto(servers.disallowedBase + '/direct', { timeout: 2000 })).rejects.toThrow();

        // B. 302 redirect allowed -> disallowed
        await expect(p.goto(servers.allowedBase + '/redirect-bad', { timeout: 2000 })).rejects.toThrow();
        await new Promise((r) => setTimeout(r, 100));

        // C. JS location.assign(disallowed)
        await p.goto(servers.allowedBase + '/app');
        await p.evaluate((u) => { window.location.assign(u); }, servers.disallowedBase + '/js-assign').catch(() => {});
        await new Promise((r) => setTimeout(r, 200));

        // D. Page.reload redirecting to disallowed
        await p.goto(servers.allowedBase + '/dynamic');
        servers.setDynamicBlock(true);
        await expect(p.reload({ timeout: 2000 })).rejects.toThrow();
        await new Promise((r) => setTimeout(r, 100));

        // E. Page.navigateToHistoryEntry (goBack to now-disallowed history entry)
        servers.setDynamicBlock(false);
        await p.goto(servers.allowedBase + '/dynamic');
        await p.goto(servers.allowedBase + '/app');
        blockDynamicUrl = true;
        await expect(p.goBack({ timeout: 2000 })).rejects.toThrow();
        blockDynamicUrl = false;

        // F. window.open(disallowed), <a target="_blank" href="disallowed">, <a target="_blank" href="/redirect-bad">
        await p.evaluate((u) => { window.open(u, '_blank'); }, servers.disallowedBase + '/window-open');
        await p.locator('#blank-bad').click();
        await p.locator('#blank-redir').click();

        // G. Disallowed iframe src
        await p.evaluate((u) => {
          (document.getElementById('bad-iframe') as HTMLIFrameElement).src = u;
        }, servers.disallowedBase + '/iframe-bad');

        // H. Concurrent Tab B newPage + navigation stays unblocked
        const pageC = await context.newPage();
        await pageC.goto(servers.allowedBase + '/page2');
        expect(await pageC.title()).toBe('Page 2');
        await pageC.close();

        // I. Late scheduled nav + popup near teardown
        await p.evaluate((u) => {
          setTimeout(() => { window.open(u + '/late-popup', '_blank'); }, 10);
          setTimeout(() => { window.location.assign(u + '/late-nav'); }, 15);
        }, servers.disallowedBase);
        await new Promise((r) => setTimeout(r, 120));
      } finally {
        await pwBrowser.close().catch(() => {});
      }
    });

    // Zero TCP arrivals at the disallowed HTTP server across all 9 vectors!
    expect(servers.disallowedHits).toEqual([]);
    await pageA.close();
    await pageB.close();
  }, 20_000);

  test('6. inbound 16 MB frame cap and outbound 32 MB queue backpressure fence relay immediately', async () => {
    const page = await context.newPage();
    await page.goto(servers.allowedBase + '/app');
    const artifactsDir = fs.mkdtempSync(path.join(tmpRoot, 'bp-art-'));

    // Inbound frame > cap
    let inboundTriggered = false;
    await withScopedCdpProxy({
      page,
      artifactsDir,
      maxInboundFrameBytes: 1024,
      sendFrame: () => {},
      onBackpressure: () => { inboundTriggered = true; },
    }, async (proxy) => {
      proxy.handleInboundRawLine('x'.repeat(2048));
      expect(inboundTriggered).toBe(true);
      expect(proxy.isFenced()).toBe(true);
    });

    // Outbound buffered queue > cap
    let outboundTriggered = false;
    let fakeBuffered = 0;
    await withScopedCdpProxy({
      page,
      artifactsDir,
      maxOutboundQueueBytes: 4096,
      getBufferedOutboundBytes: () => fakeBuffered,
      sendFrame: () => {},
      onBackpressure: () => { outboundTriggered = true; },
    }, async (proxy) => {
      fakeBuffered = 4090;
      proxy.handleInboundMessage({ id: 1, method: 'Browser.getVersion' });
      expect(outboundTriggered).toBe(true);
      expect(proxy.isFenced()).toBe(true);
    });

    await page.close();
  });

  test('7. projectNetworkRequest preserves postDataEntries[].bytes while scrubbing sensitive headers', () => {
    const b64 = Buffer.from(JSON.stringify({ item: 'widget', qty: 2 }), 'utf8').toString('base64');
    const projected = projectNetworkRequest({
      url: 'http://127.0.0.1/submit',
      method: 'POST',
      headers: {
        Cookie: 'session=SECRET',
        Authorization: 'Bearer SECRET',
        'Content-Type': 'application/json',
      },
      postData: '{"item":"widget","qty":2}',
      postDataEntries: [{ bytes: b64, unexpected: 'strip-me' }, { bytes: 123 }],
      hasPostData: true,
    });
    expect(projected).toBeDefined();
    expect(projected!.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(projected!.postDataEntries).toEqual([{ bytes: b64 }]);
    expect(projected!.hasPostData).toBe(true);
  });

  test('8. installPreDispatchGuards rolls back popup listener and context route on both route rejection and timeout', async () => {
    const artifactsDir = fs.mkdtempSync(path.join(tmpRoot, 'rollback-'));
    const makeFakePage = (routeImpl: () => Promise<void>) => {
      const popupListeners = new Set<Function>();
      const routes: Function[] = [];
      let unrouteCalls = 0;
      let detachCalls = 0;
      let fetchDisableCalls = 0;
      const fakeCdp = () => ({
        send: async (method: string) => {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F1' } } };
          if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'T1' } };
          if (method === 'Browser.getVersion') return { protocolVersion: '1.3', product: 'Chrome', userAgent: 'UA' };
          if (method === 'Fetch.disable') { fetchDisableCalls++; return {}; }
          return {};
        },
        on: () => {},
        off: () => {},
        detach: async () => { detachCalls++; },
      });
      const fakeContext: any = {
        pages: () => [],
        newCDPSession: async () => fakeCdp(),
        route: async (_pattern: string, handler: Function) => {
          routes.push(handler);
          return routeImpl();
        },
        unroute: async (_pattern: string, handler: Function) => {
          unrouteCalls++;
          const idx = routes.indexOf(handler);
          if (idx >= 0) routes.splice(idx, 1);
        },
      };
      const fakePage: any = {
        context: () => fakeContext,
        on: (ev: string, fn: Function) => { if (ev === 'popup') popupListeners.add(fn); },
        off: (ev: string, fn: Function) => { if (ev === 'popup') popupListeners.delete(fn); },
      };
      return {
        fakePage,
        getStats: () => ({
          popupListeners: popupListeners.size,
          routes: routes.length,
          unrouteCalls,
          detachCalls,
          fetchDisableCalls,
        }),
      };
    };

    // Case A: context.route rejects after registering route & popup listener
    const rejected = makeFakePage(() => Promise.reject(new Error('route update failed')));
    await expect(withScopedCdpProxy({
      page: rejected.fakePage,
      artifactsDir,
      sendFrame: () => {},
    }, async () => 'unreachable')).rejects.toThrow('route update failed');
    const rejStats = rejected.getStats();
    expect(rejStats.popupListeners).toBe(0);
    expect(rejStats.routes).toBe(0);
    expect(rejStats.unrouteCalls).toBe(1);
    expect(rejStats.fetchDisableCalls).toBe(1);
    expect(rejStats.detachCalls).toBe(2);

    // Case B: context.route stalls indefinitely under initTimeoutMs
    const stalled = makeFakePage(() => new Promise<void>(() => {}));
    await expect(withScopedCdpProxy({
      page: stalled.fakePage,
      artifactsDir,
      initTimeoutMs: 60,
      sendFrame: () => {},
    }, async () => 'unreachable')).rejects.toThrow(/exceeded timeout/);
    const stallStats = stalled.getStats();
    expect(stallStats.popupListeners).toBe(0);
    expect(stallStats.routes).toBe(0);
    expect(stallStats.unrouteCalls).toBe(1);
    expect(stallStats.fetchDisableCalls).toBe(1);
    expect(stallStats.detachCalls).toBe(2);

    // Case C: Fetch.enable stalls past initTimeoutMs and resolves AFTER rollback ran
    let resolveFetchEnable!: () => void;
    const latePopupListeners = new Set<Function>();
    const lateRoutes: Function[] = [];
    const lateContext: any = {
      pages: () => [],
      newCDPSession: async () => ({
        send: (method: string) => {
          if (method === 'Page.getFrameTree') return Promise.resolve({ frameTree: { frame: { id: 'F1' } } });
          if (method === 'Target.getTargetInfo') return Promise.resolve({ targetInfo: { targetId: 'T1' } });
          if (method === 'Browser.getVersion') return Promise.resolve({ protocolVersion: '1.3', product: 'Chrome', userAgent: 'UA' });
          if (method === 'Fetch.enable') return new Promise<Record<string, never>>((r) => { resolveFetchEnable = () => r({}); });
          return Promise.resolve({});
        },
        on: () => {},
        off: () => {},
        detach: async () => {},
      }),
      route: async (_p: string, h: Function) => { lateRoutes.push(h); },
      unroute: async (_p: string, h: Function) => {
        const idx = lateRoutes.indexOf(h);
        if (idx >= 0) lateRoutes.splice(idx, 1);
      },
    };
    const latePage: any = {
      context: () => lateContext,
      on: (ev: string, fn: Function) => { if (ev === 'popup') latePopupListeners.add(fn); },
      off: (ev: string, fn: Function) => { if (ev === 'popup') latePopupListeners.delete(fn); },
    };
    await expect(withScopedCdpProxy({
      page: latePage,
      artifactsDir,
      initTimeoutMs: 50,
      sendFrame: () => {},
    }, async () => 'unreachable')).rejects.toThrow(/exceeded timeout/);
    // Now resolve the stalled Fetch.enable after timeout rollback already finished
    resolveFetchEnable();
    await new Promise((r) => setTimeout(r, 30));
    expect(latePopupListeners.size).toBe(0);
    expect(lateRoutes.length).toBe(0);
  });

  test('9. compileUserScript executes parenthesized and trailing-comment function expressions cleanly', async () => {
    let calls = 0;
    const mockPage: any = { title: async () => { calls++; return 'Mock Title'; } };
    const helpers = {
      saveArtifact: async () => {},
      snapshot: async () => {},
      sleep: async () => {},
      settle: async () => {},
      openTab: async () => {},
      closeTab: async () => {},
    };
    const runExpr = async (src: string) => {
      calls = 0;
      const ctx = vm.createContext({ sideEffects: 0 });
      const compiled = compileUserScript(src, ctx);
      const out = await compiled.fn(mockPage, helpers);
      return { out, calls, sideEffects: (ctx as any).sideEffects };
    };

    expect(await runExpr('async page => page.title(); // end of flow')).toEqual({ out: 'Mock Title', calls: 1, sideEffects: 0 });
    expect(await runExpr('(async page => page.title())')).toEqual({ out: 'Mock Title', calls: 1, sideEffects: 0 });
    expect(await runExpr('((async (page) => { return await page.title(); })); /* tail */')).toEqual({ out: 'Mock Title', calls: 1, sideEffects: 0 });
    expect(await runExpr('async (page) => { const s = "a; // b"; return s + ":" + await page.title(); }; // trailing')).toEqual({ out: 'a; // b:Mock Title', calls: 1, sideEffects: 0 });
    expect(await runExpr('function next(x) { return x + 1; }\nreturn next(41);')).toEqual({ out: 42, calls: 0, sideEffects: 0 });
    expect(await runExpr('return await (async () => await page.title())();')).toEqual({ out: 'Mock Title', calls: 1, sideEffects: 0 });
    expect(await runExpr("async (page) => { const re = /'/; return re.test(\"a'b\") ? await page.title() : 'no'; };")).toEqual({ out: 'Mock Title', calls: 1, sideEffects: 0 });
    expect(await runExpr("async function(page) { const re = /\"/; return re.test('x\"y') ? await page.title() : 'no'; }; // end")).toEqual({ out: 'Mock Title', calls: 1, sideEffects: 0 });

    // Comma expression starting like an arrow function rejects via AST without evaluating side effects
    const badCtx = vm.createContext({ hits: 0 });
    expect(() => compileUserScript('(a) => a, (hits++, 123)', badCtx)).toThrow(SyntaxError);
    expect((badCtx as any).hits).toBe(0);
  });
});
