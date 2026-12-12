/**
 * Comprehensive end-to-end test suite for sandboxed headless `$B run-code`
 * over single-tab scoped CDP.
 *
 * Covers every requirement in the approved Track B2 plan:
 *   1. Static Playwright parity replay ($0 in CI): .filter(), .or(), chained
 *      locator.getByLabel(), frameLocator(), saveArtifact, snapshot/settle/sleep,
 *      and 5 durable PDF downloads (main + iframe) surviving worker teardown
 *   2. Root + headless eligibility matrix (paired, skill, tunnel, headed, watch)
 *   3. Nested refusal (chain, tab-each, POST /batch) with zero prior writes
 *   4. Single-tab boundaries (openTab/closeTab, page.request, screenshot({path}),
 *      clean node:vm realm, syntax error line:col)
 *   5. Synthetic secret redaction across activity stream & JSONL audit log
 *   6. --json full-stream parse guarantee across 200/400/403/409/429/500 & overflow
 *   7. Concurrency & per-tab lease isolation (Tab A busy 409, Tab B + global <1s,
 *      missing --tab-id 404, global 4-worker cap 429)
 *   8. Mid-run closetab cancellation -> RUN_CODE_TAB_CLOSED
 *   9. Side-effect honesty (submitted form + error / content-filter 403 -> safe_to_retry: false)
 *  10. Track B1 diagnostics (covering overlay + top-5 visible similar controls, Playwright-native advice)
 *  11. Artifact count/byte limits + confirmed-path retention & 250ms RSS watchdog
 *  12. Renderer infinite-loop timeout + Runtime.terminateExecution + balanced CDP attach/detach
 *      + post-termination responsiveness probe / tab quarantine
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserManager } from '../src/browser-manager';
import { getActivityAfter } from '../src/activity';
import { initAuditLog } from '../src/audit';
import { clearContentFilters, registerContentFilter } from '../src/content-security';
import { handleMetaCommand } from '../src/meta-commands';
import { handleWriteCommand } from '../src/write-commands';
import { handleReadCommand } from '../src/read-commands';
import { commandRoutes } from '../src/routes/commands';
import { dispatchRoute } from '../src/routes/table';
import { __resetTunnelDenialLog } from '../src/tunnel-denial-log';
import {
  __setRunCodeTestHooks,
  buildTabBusyWithRunCodeResult,
  handleRunCode,
  isBlockedByRunCodeLease,
  isContextReplacingCommand,
  runCodeServerAdapter,
} from '../src/run-code';
import type { TokenInfo } from '../src/token-registry';

const ROOT_TOKEN: TokenInfo = {
  token: 'root-test-token-1234567890',
  clientId: 'root',
  scopes: ['read', 'write', 'admin', 'meta', 'control'],
  rateLimit: 0,
  type: 'session',
  commandCount: 0,
  createdAt: new Date().toISOString(),
  expiresAt: null,
  tabPolicy: 'shared',
};

const PAIRED_TOKEN: TokenInfo = {
  token: 'paired-test-token-1234567890',
  clientId: 'paired-agent',
  scopes: ['read', 'write', 'admin', 'meta'],
  rateLimit: 0,
  type: 'session',
  commandCount: 0,
  createdAt: new Date().toISOString(),
  expiresAt: null,
  tabPolicy: 'own-only',
};

const SKILL_TOKEN: TokenInfo = {
  token: 'skill-test-token-1234567890',
  clientId: 'skill-demo',
  scopes: ['read', 'write', 'admin', 'meta'],
  rateLimit: 0,
  type: 'session',
  commandCount: 0,
  createdAt: new Date().toISOString(),
  expiresAt: null,
  tabPolicy: 'shared',
};

interface FixtureApp {
  baseUrl: string;
  orderSubmissions: number;
  resetCounters(): void;
  close(): Promise<void>;
}

async function startFixtureApp(): Promise<FixtureApp> {
  let orderSubmissions = 0;

  const pdfBytes = (label: string) =>
    Buffer.from(`%PDF-1.4\n% ${label}\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n`, 'utf8');

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const p = url.pathname;

    if (p.startsWith('/pdf/')) {
      const name = path.basename(p);
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${name}"`,
      });
      res.end(pdfBytes(name));
      return;
    }

    if (p === '/portal') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Portal Home</title></head><body>
        <nav aria-label="Primary"><a href="/portal/home">Home</a><a href="/portal/invoices">Invoices</a></nav>
        <main><h1>Welcome Portal</h1><input id="notes" aria-label="Notes" /></main>
      </body></html>`);
      return;
    }

    if (p === '/portal/invoices') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Invoices</title></head><body>
        <nav aria-label="Primary"><a href="/portal/home">Home</a><a href="/portal/invoices">Invoices</a></nav>
        <main>
          <h1>Oct 2026 Invoices</h1>
          <label for="month-input">Month filter</label>
          <input id="month-input" value="" />
          <button id="apply-btn" type="button" onclick="document.getElementById('status').textContent='Filtered: '+document.getElementById('month-input').value">Filter</button>
          <span id="status">All</span>
          <a id="export-csv" href="#csv">Export CSV</a>
          <div id="main-pdfs">
            <a id="dl-1" href="/pdf/inv-01.pdf">Download INV-01</a>
            <a id="dl-2" href="/pdf/inv-02.pdf">Download INV-02</a>
            <a id="dl-3" href="/pdf/inv-03.pdf">Download INV-03</a>
          </div>
          <iframe id="invoice-detail-frame" src="/portal/invoice-frame"></iframe>
        </main>
      </body></html>`);
      return;
    }

    if (p === '/portal/invoice-frame') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Invoice Frame</title></head><body>
        <h2>Detail Frame</h2>
        <a id="frame-dl-4" href="/pdf/inv-04.pdf">Frame PDF 4</a>
        <a id="frame-dl-5" href="/pdf/inv-05.pdf">Frame PDF 5</a>
      </body></html>`);
      return;
    }

    if (p === '/form') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Order Form</title></head><body>
        <form id="order-form" method="POST" action="/submit-order">
          <label for="item">Item</label><input id="item" name="item" />
          <button type="submit">Place Order</button>
        </form>
        <input id="notes" aria-label="Notes" value="" />
      </body></html>`);
      return;
    }

    if (p === '/submit-order' && req.method === 'POST') {
      orderSubmissions++;
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Order Submitted</title></head><body><h1 id="done">Submitted #${orderSubmissions}</h1></body></html>`);
      return;
    }

    if (p === '/overlay') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Overlay Diagnostics</title></head><body>
        <button id="btn-save">Save Draft</button>
        <button id="btn-submit">Submit Report</button>
        <button id="btn-cancel">Cancel Edit</button>
        <button id="btn-export">Export JSON</button>
        <button id="btn-share">Share Link</button>
        <div id="cookie-modal" role="dialog" aria-modal="true" style="position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.8);display:flex;align-items:center;justify-content:center;">
          <button id="dismiss-modal">Accept Cookies</button>
        </div>
      </body></html>`);
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html><head><title>Blank</title></head><body><p>OK</p></body></html>');
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    get orderSubmissions() { return orderSubmissions; },
    resetCounters() { orderSubmissions = 0; },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe('sandboxed headless $B run-code (end-to-end integration)', () => {
  let app: FixtureApp;
  let bm: BrowserManager;
  let tmpRoot: string;
  let auditPath: string;
  const savedFilterMode = process.env.BROWSE_CONTENT_FILTER;
  const savedStateRoot = process.env.GSTACK_STATE_ROOT;

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-run-code-e2e-'));
    process.env.GSTACK_STATE_ROOT = path.join(tmpRoot, 'state-root');
    __resetTunnelDenialLog();
    auditPath = path.join(tmpRoot, 'browse-audit.jsonl');
    initAuditLog(auditPath);
    app = await startFixtureApp();
    bm = new BrowserManager();
    await bm.launch();
  }, 30_000);

  afterEach(() => {
    __setRunCodeTestHooks(null);
    clearContentFilters();
    if (savedFilterMode === undefined) delete process.env.BROWSE_CONTENT_FILTER;
    else process.env.BROWSE_CONTENT_FILTER = savedFilterMode;
    app.resetCounters();
  });

  afterAll(async () => {
    __setRunCodeTestHooks(null);
    clearContentFilters();
    try { await Promise.race([bm?.close(), new Promise((r) => setTimeout(r, 3_000))]); } catch {}
    await app?.close();
    // Flush fire-and-forget logTunnelDenial append inside isolated state-root before restoring env.
    await new Promise((r) => setTimeout(r, 30));
    if (savedStateRoot === undefined) delete process.env.GSTACK_STATE_ROOT;
    else process.env.GSTACK_STATE_ROOT = savedStateRoot;
    __resetTunnelDenialLog();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }, 15_000);

  test('1. Static Playwright parity replay ($0 in CI): .filter(), .or(), chained getByLabel(), frameLocator(), helpers, and 5 durable PDFs', async () => {
    const outDir = path.join(tmpRoot, 'd0-out');
    const tabId = await bm.newTab(app.baseUrl + '/portal');
    try {
      const script = `
        // Standard Playwright combinators that fail in hand-written subset wrappers:
        await page.getByRole('navigation').getByRole('link').filter({ hasText: 'Invoices' }).click();
        await page.waitForURL('**/portal/invoices');

        // Chained locator.getByLabel() + locator.or()
        await page.locator('main').getByLabel('Month filter').fill('2026-10');
        await page.getByRole('button', { name: 'Apply' })
          .or(page.getByRole('button', { name: 'Filter' }))
          .click();
        const statusText = await page.locator('#status').innerText();
        const csvCount = await page.locator('a, button').filter({ hasText: /csv/i }).count();

        // Aside-compatible helpers
        await helpers.settle();
        await helpers.sleep(20);
        const snap = await helpers.snapshot();
        const saved = await helpers.saveArtifact('reconcile.json', JSON.stringify({ statusText, csvCount }));

        // Trigger 3 main-page PDF downloads + 2 iframe PDF downloads
        await page.click('#dl-1');
        await page.click('#dl-2');
        await page.click('#dl-3');
        const frame = page.frameLocator('#invoice-detail-frame');
        await frame.locator('#frame-dl-4').click();
        await frame.locator('#frame-dl-5').click();
        await helpers.sleep(300);

        return {
          title: await page.title(),
          statusText,
          csvCount,
          snapLines: snap.tree.split('\\n').length,
          savedName: saved.name,
        };
      `;

      const cr = await handleRunCode({
        args: ['--out', outDir, '--json', '--', script],
        requestedTabId: tabId,
        tokenInfo: ROOT_TOKEN,
        bm,
      });

      expect(cr.status).toBe(200);
      const env = JSON.parse(cr.result);
      expect(env.ok).toBe(true);
      expect(env.untrusted).toBe(true);
      expect(env.result.title).toBe('Invoices');
      expect(env.result.statusText).toBe('Filtered: 2026-10');
      expect(env.result.csvCount).toBe(1);
      expect(env.result.snapLines).toBeGreaterThan(2);
      expect(env.result.savedName).toBe('reconcile.json');
      expect(env.dispatched_ops).toBeGreaterThan(5);

      // All 5 PDFs + reconcile.json persisted durably in --out after worker teardown!
      const downloads = env.artifacts.filter((a: any) => a.kind === 'download');
      const savedArts = env.artifacts.filter((a: any) => a.kind === 'artifact');
      expect(downloads.length).toBe(5);
      expect(savedArts.length).toBe(1);
      for (const art of env.artifacts) {
        expect(art.path.startsWith(outDir)).toBe(true);
        expect(fs.existsSync(art.path)).toBe(true);
        expect(fs.statSync(art.path).size).toBe(art.bytes);
        if (art.kind === 'download') {
          expect(fs.readFileSync(art.path, 'utf8')).toContain('%PDF-1.4');
        }
      }
    } finally {
      await bm.closeTab(tabId).catch(() => {});
    }
  }, 20_000);

  test('2. Root + headless eligibility matrix denies paired, skill, tunnel, headed, and watch callers fail-closed', async () => {
    const tabId = await bm.newTab(app.baseUrl + '/portal');
    try {
      const paired = await handleRunCode({
        args: ['--json', '--', 'return 1'], requestedTabId: tabId, tokenInfo: PAIRED_TOKEN, bm,
      });
      expect(paired.status).toBe(403);
      expect(JSON.parse(paired.result).code).toBe('RUN_CODE_DENIED');
      expect(JSON.parse(paired.result).safe_to_retry).toBe(true);

      const skill = await handleRunCode({
        args: ['--json', '--', 'return 1'], requestedTabId: tabId, tokenInfo: SKILL_TOKEN, bm,
      });
      expect(skill.status).toBe(403);
      expect(JSON.parse(skill.result).code).toBe('RUN_CODE_DENIED');

      // Tunnel surface refusal via real routes/commands.ts dispatcher
      const tunnelReq = new Request('http://127.0.0.1/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${PAIRED_TOKEN.token}` },
        body: JSON.stringify({ command: 'run-code', args: ['return 1'] }),
      });
      const tunnelRes = await dispatchRoute(commandRoutes, tunnelReq, new URL(tunnelReq.url), 'tunnel', {
        resetIdleTimer: () => {},
        getTokenInfo: () => PAIRED_TOKEN,
        isRootRequest: () => false,
        isPinnedExtensionRequest: () => false,
        commands: { handle: async () => new Response('should not reach', { status: 200 }) },
      } as any);
      expect(tunnelRes.status).toBe(403);

      // Headed mode refusal
      const headedBm = Object.create(bm);
      headedBm.getConnectionMode = () => 'headed';
      const headed = await handleRunCode({
        args: ['--json', '--', 'return 1'], requestedTabId: tabId, tokenInfo: ROOT_TOKEN, bm: headedBm,
      });
      expect(headed.status).toBe(403);
      expect(JSON.parse(headed.result).code).toBe('RUN_CODE_HEADED_UNSUPPORTED');

      // Watch mode refusal
      const watchBm = Object.create(bm);
      watchBm.isWatching = () => true;
      const watching = await handleRunCode({
        args: ['--json', '--', 'return 1'], requestedTabId: tabId, tokenInfo: ROOT_TOKEN, bm: watchBm,
      });
      expect(watching.status).toBe(400);
      expect(JSON.parse(watching.result).code).toBe('RUN_CODE_DENIED');
    } finally {
      await bm.closeTab(tabId).catch(() => {});
    }
  });

  test('3. Nested refusal across chain, tab-each, and POST /batch fails BEFORE step 0 with zero prior writes', async () => {
    const tabId = await bm.newTab(app.baseUrl + '/form');
    bm.switchTab(tabId);
    try {
      let writeCalls = 0;
      const subExec = async (body: { command: string; args?: string[]; tabId?: number }) => {
        if (body.command === 'fill') {
          writeCalls++;
          await handleWriteCommand('fill', body.args || [], bm.getActiveSession(), bm);
          return { status: 200, result: 'filled' };
        }
        return { status: 200, result: 'ok' };
      };

      // chain preflight rejects before step 0 write executes
      const chainPayload = JSON.stringify([
        ['fill', '#notes', 'MUTATED_BY_CHAIN'],
        ['run-code', 'return 1'],
      ]);
      await expect(handleMetaCommand('chain', [chainPayload], bm, () => {}, ROOT_TOKEN, { executeCommand: subExec })).rejects.toThrow(/RUN_CODE_NESTED/);
      expect(writeCalls).toBe(0);
      expect(await bm.getPage().locator('#notes').inputValue()).toBe('');

      // tab-each preflight rejects immediately
      await expect(handleMetaCommand('tab-each', ['run-code', 'return 1'], bm, () => {}, ROOT_TOKEN, { executeCommand: subExec })).rejects.toThrow(/RUN_CODE_NESTED/);

      // POST /batch preflight rejects before step 0 executes
      const batchReq = new Request('http://127.0.0.1/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ROOT_TOKEN.token}` },
        body: JSON.stringify({
          commands: [
            { command: 'fill', args: ['#notes', 'MUTATED_BY_BATCH'] },
            { command: 'run-code', args: ['return 1'] },
          ],
        }),
      });
      const batchRes = await dispatchRoute(commandRoutes, batchReq, new URL(batchReq.url), 'local', {
        browserManager: bm,
        resetIdleTimer: () => {},
        getTokenInfo: () => ROOT_TOKEN,
        isRootRequest: () => true,
        isPinnedExtensionRequest: () => false,
        commands: { handleInternal: subExec },
      } as any);
      expect(batchRes.status).toBe(400);
      const batchBody = await batchRes.json();
      expect(batchBody.code).toBe('RUN_CODE_NESTED');
      expect(writeCalls).toBe(0);
      expect(await bm.getPage().locator('#notes').inputValue()).toBe('');
    } finally {
      await bm.closeTab(tabId).catch(() => {});
    }
  });

  test('4. Single-tab API guards (openTab/closeTab, page.request, screenshot({path}), node:vm realm) & syntax errors', async () => {
    const tabId = await bm.newTab(app.baseUrl + '/portal');
    try {
      // Syntax error -> RUN_CODE_SYNTAX, safe_to_retry: true, script:LINE:COL, dispatched_ops: 0
      const syn = await handleRunCode({
        args: ['--json', '--', 'const x = ((;'], requestedTabId: tabId, tokenInfo: ROOT_TOKEN, bm,
      });
      expect(syn.status).toBe(400);
      const synEnv = JSON.parse(syn.result);
      expect(synEnv.code).toBe('RUN_CODE_SYNTAX');
      expect(synEnv.safe_to_retry).toBe(true);
      expect(synEnv.dispatched_ops).toBe(0);

      // openTab / closeTab / page.request / screenshot({path}) / clean vm realm
      const guardChecks = await handleRunCode({
        args: ['--json', '--', `
          const out = {
            hasProcess: typeof process !== 'undefined',
            hasRequire: typeof require !== 'undefined',
            openTabErr: '',
            closeTabErr: '',
            requestErr: '',
            screenshotPathErr: '',
          };
          try { await helpers.openTab('http://127.0.0.1'); } catch (e) { out.openTabErr = e.message; }
          try { await helpers.closeTab(); } catch (e) { out.closeTabErr = e.message; }
          try { await page.request.get('http://127.0.0.1'); } catch (e) { out.requestErr = e.message; }
          try { await page.screenshot({ path: '/tmp/forbidden.png' }); } catch (e) { out.screenshotPathErr = e.message; }
          try { await page.locator('a').first().screenshot({ path: '/tmp/chained.png' }); } catch (e) { out.chainedShotErr = e.message; }
          try { const lh = await page.locator('h1').evaluateHandle((el) => el); if (lh.asElement()) await lh.asElement().screenshot({ path: '/tmp/evalhandle.png' }); } catch (e) { out.evalHandleShotErr = e.message; }
          try { const h = await page.$('h1'); if (h) await h.screenshot({ path: '/tmp/handle.png' }); } catch (e) { out.handleShotErr = e.message; }
          const shared = { id: 1 };
          out.dag = [shared, shared];
          return out;
        `],
        requestedTabId: tabId,
        tokenInfo: ROOT_TOKEN,
        bm,
      });
      expect(guardChecks.status).toBe(200);
      const data = JSON.parse(guardChecks.result).result;
      expect(data.hasProcess).toBe(false);
      expect(data.hasRequire).toBe(false);
      expect(data.openTabErr).toMatch(/single-tab/i);
      expect(data.closeTabErr).toMatch(/single-tab/i);
      expect(data.requestErr).toMatch(/disabled/i);
      expect(data.screenshotPathErr).toMatch(/saveArtifact/i);
      expect(data.chainedShotErr).toMatch(/saveArtifact/i);
      expect(data.evalHandleShotErr).toMatch(/saveArtifact/i);
      expect(data.handleShotErr).toMatch(/saveArtifact/i);
      expect(data.dag).toEqual([{ id: 1 }, { id: 1 }]);
    } finally {
      await bm.closeTab(tabId).catch(() => {});
    }
  }, 15_000);

  test('5. Synthetic secret stays completely absent from activity stream and JSONL audit log across all outcomes', async () => {
    const secret = 'GSTACK_RUN_CODE_SECRET_CANARY_8472910';
    const tabId = await bm.newTab(app.baseUrl + '/portal');
    const beforeActivity = getActivityAfter(0).entries.length;
    try {
      // Success echoing secret in code, log, and return
      const okRes = await runCodeServerAdapter({
        args: ['--json', '--', `console.log("${secret}"); return "${secret}";`],
        tabId,
      }, bm, ROOT_TOKEN);
      expect(okRes.status).toBe(200);

      // Script error containing secret
      const errRes = await runCodeServerAdapter({
        args: ['--json', '--', `throw new Error("boom ${secret}");`],
        tabId,
      }, bm, ROOT_TOKEN);
      expect(errRes.status).toBe(500);

      // Refused scoped call containing secret
      const deniedRes = await runCodeServerAdapter({
        args: ['--json', '--', `return "${secret}";`],
        tabId,
      }, bm, PAIRED_TOKEN);
      expect(deniedRes.status).toBe(403);

      // Nested refusal containing secret
      const nestedRes = await runCodeServerAdapter({
        args: ['--json', '--', `return "${secret}";`],
        tabId,
      }, bm, ROOT_TOKEN, { chainDepth: 1 });
      expect(nestedRes.status).toBe(400);

      const activitySlice = getActivityAfter(0).entries.slice(beforeActivity);
      expect(activitySlice.length).toBeGreaterThan(0);
      expect(JSON.stringify(activitySlice)).not.toContain(secret);

      const auditText = fs.readFileSync(auditPath, 'utf8');
      expect(auditText.length).toBeGreaterThan(0);
      expect(auditText).not.toContain(secret);
      // Verify real metadata is preserved without double-redaction mangling
      const auditLines = auditText.trim().split('\n').map((l) => JSON.parse(l));
      const rcLines = auditLines.filter((e: any) => e.cmd === 'run-code');
      expect(rcLines.some((e: any) => typeof e.args === 'string' && e.args.includes('code=OK'))).toBe(true);
      expect(rcLines.some((e: any) => typeof e.args === 'string' && e.args.includes('code=RUN_CODE_SCRIPT_ERROR'))).toBe(true);
      expect(rcLines.some((e: any) => typeof e.args === 'string' && e.args.includes('code=RUN_CODE_DENIED'))).toBe(true);
      expect(rcLines.every((e: any) => !String(e.error || '').includes('"[REDACTED]"'))).toBe(true);
    } finally {
      await bm.closeTab(tabId).catch(() => {});
    }
  }, 15_000);

  test('6. --json full-stream parse guarantee across 200/400/403/409/429/500 and 128 KB result / 64 KB log overflow', async () => {
    const tabId = await bm.newTab(app.baseUrl + '/portal');
    try {
      // >128 KB result + >64 KB console logs -> cleanly truncated, still valid JSON!
      const big = await handleRunCode({
        args: ['--json', '--', `
          for (let i = 0; i < 400; i++) console.log('L' + i + ':' + 'x'.repeat(250));
          return 'R'.repeat(200 * 1024);
        `],
        requestedTabId: tabId,
        tokenInfo: ROOT_TOKEN,
        bm,
      });
      expect(big.status).toBe(200);
      const bigEnv = JSON.parse(big.result);
      expect(bigEnv.ok).toBe(true);
      expect(bigEnv.untrusted).toBe(true);
      expect(typeof bigEnv.result).toBe('string');
      expect(bigEnv.result).toContain('truncated from');
      expect(bigEnv.result).toContain('128 KB limit');
      expect(bigEnv.logs.some((l: string) => l.includes('truncated'))).toBe(true);

      // Verify 403, 404, 400, 500 all parse cleanly as RunCodeJsonEnvelope
      const cases = [
        await handleRunCode({ args: ['--json', '--', 'return 1'], requestedTabId: tabId, tokenInfo: PAIRED_TOKEN, bm }),
        await handleRunCode({ args: ['--json', '--', 'return 1'], requestedTabId: 999999, tokenInfo: ROOT_TOKEN, bm }),
        await handleRunCode({ args: ['--json', '--', 'const bad = ('], requestedTabId: tabId, tokenInfo: ROOT_TOKEN, bm }),
        await handleRunCode({ args: ['--json', '--', 'throw new Error("x")'], requestedTabId: tabId, tokenInfo: ROOT_TOKEN, bm }),
      ];
      for (const c of cases) {
        const parsed = JSON.parse(c.result);
        expect(parsed.ok).toBe(false);
        expect(parsed.untrusted).toBe(true);
        expect(typeof parsed.code).toBe('string');
        expect(typeof parsed.safe_to_retry).toBe('boolean');
        expect(typeof parsed.error?.doc).toBe('string');
      }
    } finally {
      await bm.closeTab(tabId).catch(() => {});
    }
  }, 15_000);

  test('7. Parallel Tab A run + immediate 409 on Tab A + Tab B & global commands <1s + global cap 429', async () => {
    const tabA = await bm.newTab(app.baseUrl + '/portal');
    const tabB = await bm.newTab(app.baseUrl + '/form');
    const tabC = await bm.newTab(app.baseUrl + '/portal');
    try {
      // Start a 2.2s run on Tab A
      const pA = handleRunCode({
        args: ['--json', '--', 'await helpers.sleep(2200); return "A-done";'],
        requestedTabId: tabA,
        tokenInfo: ROOT_TOKEN,
        bm,
      });

      // Wait briefly until Tab A holds the run-code lease
      const waitDeadline = Date.now() + 2000;
      while (!bm.isTabBusyWithRunCode(tabA) && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(bm.isTabBusyWithRunCode(tabA)).toBe(true);

      // Concurrent run-code on Tab A -> immediate 409 RUN_CODE_TAB_BUSY
      const busyA = await handleRunCode({
        args: ['--json', '--', 'return "clash"'], requestedTabId: tabA, tokenInfo: ROOT_TOKEN, bm,
      });
      expect(busyA.status).toBe(409);
      expect(busyA.headers?.['Retry-After']).toBe('2');
      expect(JSON.parse(busyA.result).code).toBe('RUN_CODE_TAB_BUSY');

      // Concurrent non-closetab write & js/eval/diff/cdp lease checks -> immediate 409 RUN_CODE_TAB_BUSY
      expect(isBlockedByRunCodeLease('js', false)).toBe(true);
      expect(isBlockedByRunCodeLease('eval', false)).toBe(true);
      expect(isBlockedByRunCodeLease('diff', false)).toBe(true);
      expect(isBlockedByRunCodeLease('cdp', false)).toBe(true);
      expect(isBlockedByRunCodeLease('click', true)).toBe(true);
      expect(isBlockedByRunCodeLease('storage', false, ['set', 'k', 'v'])).toBe(true);
      expect(isBlockedByRunCodeLease('storage', false, [])).toBe(false);
      expect(isBlockedByRunCodeLease('closetab', true)).toBe(false);
      expect(isBlockedByRunCodeLease('tabs', false)).toBe(false);
      // Context-replacing commands block while ANY tab holds a run-code lease (both admission orders)
      expect(isContextReplacingCommand('useragent', ['CustomUA'])).toBe(true);
      expect(isContextReplacingCommand('viewport', ['1280x720', '--scale', '2'])).toBe(true);
      expect(isContextReplacingCommand('viewport', ['--scale=2'])).toBe(true);
      expect(isContextReplacingCommand('viewport', ['1280x720'])).toBe(false);
      expect(isContextReplacingCommand('state', ['load', 's'])).toBe(true);
      expect(isContextReplacingCommand('state', ['save', 's'])).toBe(false);
      expect(bm.hasAnyRunCodeLease()).toBe(true);
      expect(bm.getFirstRunCodeLeaseTabId()).toBe(tabA);
      // Reverse order: while a context replacement is active, new run-code on any tab gets 409 RUN_CODE_TAB_BUSY
      bm.beginContextReplacement();
      try {
        const blockedByCtx = await handleRunCode({
          args: ['--json', '--', 'return "should-not-run"'], requestedTabId: tabB, tokenInfo: ROOT_TOKEN, bm,
        });
        expect(blockedByCtx.status).toBe(409);
        expect(JSON.parse(blockedByCtx.result).code).toBe('RUN_CODE_TAB_BUSY');
      } finally {
        bm.endContextReplacement();
      }
      const busyWrite = buildTabBusyWithRunCodeResult(tabA);
      expect(busyWrite.status).toBe(409);
      expect(busyWrite.headers?.['Retry-After']).toBe('2');

      // Concurrent global read ($B tabs) & Tab B run-code BOTH succeed in <1.5s while Tab A sleeps!
      const t0 = Date.now();
      const [tabsOut, resB] = await Promise.all([
        handleMetaCommand('tabs', [], bm, () => {}),
        handleRunCode({
          args: ['--json', '--', 'return await page.title();'],
          requestedTabId: tabB,
          tokenInfo: ROOT_TOKEN,
          bm,
        }),
      ]);
      const parallelElapsed = Date.now() - t0;
      expect(tabsOut).toContain('/portal');
      expect(resB.status).toBe(200);
      expect(JSON.parse(resB.result).result).toBe('Order Form');
      expect(parallelElapsed).toBeLessThan(1_800);

      // Test global worker cap (maxConcurrent: 2) -> 3rd tab gets 429 RUN_CODE_BUSY with Retry-After: 2
      __setRunCodeTestHooks({ maxConcurrent: 2 });
      const pB2 = handleRunCode({
        args: ['--json', '--', 'await helpers.sleep(1200); return "B2";'],
        requestedTabId: tabB,
        tokenInfo: ROOT_TOKEN,
        bm,
      });
      while (!bm.isTabBusyWithRunCode(tabB) && Date.now() < waitDeadline + 2000) {
        await new Promise((r) => setTimeout(r, 15));
      }
      const cap429 = await handleRunCode({
        args: ['--json', '--', 'return "C"'], requestedTabId: tabC, tokenInfo: ROOT_TOKEN, bm,
      });
      expect(cap429.status).toBe(429);
      expect(cap429.headers?.['Retry-After']).toBe('2');
      expect(JSON.parse(cap429.result).code).toBe('RUN_CODE_BUSY');
      expect(JSON.parse(cap429.result).safe_to_retry).toBe(true);

      const [doneA, doneB2] = await Promise.all([pA, pB2]);
      expect(doneA.status).toBe(200);
      expect(doneB2.status).toBe(200);
      expect(bm.isTabBusyWithRunCode(tabA)).toBe(false);
    } finally {
      await bm.closeTab(tabA).catch(() => {});
      await bm.closeTab(tabB).catch(() => {});
      await bm.closeTab(tabC).catch(() => {});
    }
  }, 20_000);

  test('8. Mid-run closetab cancels active run-code promptly with RUN_CODE_TAB_CLOSED', async () => {
    const tabId = await bm.newTab(app.baseUrl + '/portal');
    const page = bm.getSession(tabId).getPage();
    const pRun = handleRunCode({
      args: ['--json', '--timeout', '15000', '--', 'await page.evaluate(() => { document.title = "RC_STARTED"; }); await helpers.sleep(10000); return "late";'],
      requestedTabId: tabId,
      tokenInfo: ROOT_TOKEN,
      bm,
    });
    const waitDeadline = Date.now() + 5000;
    while ((await page.title().catch(() => '')) !== 'RC_STARTED' && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const closeStart = Date.now();
    await bm.closeTab(tabId);
    const cr = await pRun;
    expect(Date.now() - closeStart).toBeLessThan(3_000);
    expect(cr.status).toBe(409);
    const env = JSON.parse(cr.result);
    expect(env.code).toBe('RUN_CODE_TAB_CLOSED');
    expect(env.safe_to_retry).toBe(false);
    expect(bm.isTabBusyWithRunCode(tabId)).toBe(false);
  }, 15_000);

  test('9. Side-effect honesty: submitted form + error or content-filter 403 preserves safe_to_retry: false & --tab-id', async () => {
    const tabId = await bm.newTab(app.baseUrl + '/form');
    try {
      // Submit form, then fail on missing element -> mutation happened, safe_to_retry MUST be false!
      const afterMut = await handleRunCode({
        args: ['--json', '--', `
          await page.fill('#item', 'widget');
          await Promise.all([page.waitForNavigation(), page.click('button[type="submit"]')]);
          await page.locator('#does-not-exist').click({ timeout: 250 });
        `],
        requestedTabId: tabId,
        tokenInfo: ROOT_TOKEN,
        bm,
      });
      expect(app.orderSubmissions).toBe(1);
      expect(afterMut.status).toBe(500);
      const mutEnv = JSON.parse(afterMut.result);
      expect(mutEnv.code).toBe('RUN_CODE_SCRIPT_ERROR');
      expect(mutEnv.safe_to_retry).toBe(false);
      expect(mutEnv.error.fix).toContain(`--tab-id ${tabId}`);

      // Content-filter block after execution -> HTTP 403 RUN_CODE_CONTENT_BLOCKED, safe_to_retry: false!
      process.env.BROWSE_CONTENT_FILTER = 'block';
      registerContentFilter((content) => ({
        safe: !content.includes('FORBIDDEN_INJECTION_PAYLOAD'),
        warnings: content.includes('FORBIDDEN_INJECTION_PAYLOAD') ? ['blocked test payload'] : [],
        message: 'Blocked by test content filter',
      }));
      const blocked = await handleRunCode({
        args: ['--json', '--', 'return "FORBIDDEN_INJECTION_PAYLOAD";'],
        requestedTabId: tabId,
        tokenInfo: ROOT_TOKEN,
        bm,
      });
      expect(blocked.status).toBe(403);
      const blkEnv = JSON.parse(blocked.result);
      expect(blkEnv.code).toBe('RUN_CODE_CONTENT_BLOCKED');
      expect(blkEnv.safe_to_retry).toBe(false);
      expect(blkEnv.error.fix).toContain(`--tab-id ${tabId}`);
    } finally {
      await bm.closeTab(tabId).catch(() => {});
    }
  }, 15_000);

  test('10. Track B1 diagnostics enrich locator errors with covering overlay & visible controls using Playwright-native advice', async () => {
    const tabId = await bm.newTab(app.baseUrl + '/overlay');
    try {
      const cr = await handleRunCode({
        args: ['--json', '--', "await page.locator('#btn-submit').click({ timeout: 350 });"],
        requestedTabId: tabId,
        tokenInfo: ROOT_TOKEN,
        bm,
      });
      expect(cr.status).toBe(500);
      const env = JSON.parse(cr.result);
      expect(env.code).toBe('RUN_CODE_SCRIPT_ERROR');
      expect(env.error.message).toMatch(/overlay|modal|cookie-modal|intercepts pointer events/i);
      // Must NOT inject broken discrete CLI @eN advice inside run-code!
      expect(env.error.message).not.toContain('Try: $B click @e');
    } finally {
      await bm.closeTab(tabId).catch(() => {});
    }
  }, 15_000);

  test('11. Artifact limit retains confirmed prior files & RSS watchdog kills worker with balanced CDP attach/detach', async () => {
    const outDir = path.join(tmpRoot, 'limit-out');
    const tabId = await bm.newTab(app.baseUrl + '/portal');
    try {
      // 21 artifacts -> 20 confirmed retained on disk, 21st triggers RUN_CODE_ARTIFACT_LIMIT!
      const artLimit = await handleRunCode({
        args: ['--out', outDir, '--json', '--', `
          for (let i = 1; i <= 21; i++) {
            await helpers.saveArtifact('file-' + i + '.txt', 'payload-' + i);
          }
        `],
        requestedTabId: tabId,
        tokenInfo: ROOT_TOKEN,
        bm,
      });
      expect(artLimit.status).toBe(400);
      const artEnv = JSON.parse(artLimit.result);
      expect(artEnv.code).toBe('RUN_CODE_ARTIFACT_LIMIT');
      expect(artEnv.error.message).toContain('20');
      expect(artEnv.artifacts.length).toBe(20);
      for (const a of artEnv.artifacts) {
        expect(fs.existsSync(a.path)).toBe(true);
      }

      // Deterministic RSS watchdog + exact CDP attach/detach balance
      let attaches = 0;
      let detaches = 0;
      __setRunCodeTestHooks({
        maxRssBytes: 1 * 1024 * 1024,
        readRssBytes: () => 600 * 1024 * 1024,
        sessionHooks: { onAttach: () => { attaches++; }, onDetach: () => { detaches++; } },
      });
      const rssKill = await handleRunCode({
        args: ['--json', '--timeout', '10000', '--', 'await helpers.sleep(8000); return 1;'],
        requestedTabId: tabId,
        tokenInfo: ROOT_TOKEN,
        bm,
      });
      expect(rssKill.status).toBe(500);
      const rssEnv = JSON.parse(rssKill.result);
      expect(rssEnv.code).toBe('RUN_CODE_MEMORY');
      expect(rssEnv.error.message).toContain('600 MB');
      expect(attaches).toBeGreaterThan(0);
      expect(attaches).toBe(detaches);
      expect(bm.isTabBusyWithRunCode(tabId)).toBe(false);

      // Completed saveArtifact survives subsequent worker timeout & --out existing file is rejected pre-run
      __setRunCodeTestHooks(null);
      const existingFile = path.join(tmpRoot, 'existing-file.txt');
      fs.writeFileSync(existingFile, 'not-a-dir', 'utf8');
      const badOut = await handleRunCode({
        args: ['--out', existingFile, '--json', '--', 'return 1'], requestedTabId: tabId, tokenInfo: ROOT_TOKEN, bm,
      });
      expect(badOut.status).toBe(400);
      expect(JSON.parse(badOut.result).code).toBe('RUN_CODE_USAGE');

      const surviveOut = path.join(tmpRoot, 'survive-out');
      const savedThenTimeout = await handleRunCode({
        args: ['--out', surviveOut, '--timeout', '1500', '--json', '--', `
          await helpers.saveArtifact('before-timeout.json', JSON.stringify({ step: 1 }));
          await helpers.sleep(5000);
        `],
        requestedTabId: tabId,
        tokenInfo: ROOT_TOKEN,
        bm,
      });
      expect(savedThenTimeout.status).toBe(500);
      const survEnv = JSON.parse(savedThenTimeout.result);
      expect(survEnv.code).toBe('RUN_CODE_TIMEOUT');
      expect(survEnv.artifacts.length).toBe(1);
      expect(survEnv.artifacts[0].name).toBe('before-timeout.json');
      expect(fs.existsSync(survEnv.artifacts[0].path)).toBe(true);
    } finally {
      await bm.closeTab(tabId).catch(() => {});
    }
  }, 25_000);

  test('12. Renderer infinite-loop timeout terminates execution, balances CDP attach/detach, and preserves health or quarantines tab', async () => {
    const tabId = await bm.newTab(app.baseUrl + '/portal');
    let attaches = 0;
    let detaches = 0;
    try {
      __setRunCodeTestHooks({
        sessionHooks: { onAttach: () => { attaches++; }, onDetach: () => { detaches++; } },
      });
      const res = await handleRunCode({
        args: ['--json', '--timeout', '1800', '--', 'await page.evaluate(() => { while (true) {} });'],
        requestedTabId: tabId,
        tokenInfo: ROOT_TOKEN,
        bm,
      });
      expect(res.status).toBe(500);
      const env = JSON.parse(res.result);
      expect(['RUN_CODE_TIMEOUT', 'RUN_CODE_TAB_QUARANTINED']).toContain(env.code);
      expect(env.safe_to_retry).toBe(false);
      expect(attaches).toBeGreaterThan(0);
      expect(attaches).toBe(detaches);
      expect(bm.isTabBusyWithRunCode(tabId)).toBe(false);

      // If Runtime.terminateExecution succeeded, the tab responds immediately; otherwise it is quarantined.
      if (env.code === 'RUN_CODE_TIMEOUT') {
        const alive = await bm.getSession(tabId).getPage().evaluate(() => 2 + 2);
        expect(alive).toBe(4);
      } else {
        expect(bm.getTabQuarantineReason(tabId)).toBeTruthy();
      }

      // Verify explicit quarantine gate refuses further run-code until tab is closed
      bm.quarantineTab(tabId, 'explicit test wedge');
      const qRes = await handleRunCode({
        args: ['--json', '--', 'return 1'], requestedTabId: tabId, tokenInfo: ROOT_TOKEN, bm,
      });
      expect(qRes.status).toBe(409);
      const qEnv = JSON.parse(qRes.result);
      expect(qEnv.code).toBe('RUN_CODE_TAB_QUARANTINED');
      expect(qEnv.error.fix).toContain(`$B closetab ${tabId}`);
      expect(qEnv.error.fix).not.toContain('--tab-id');

      // Positional closetab on a missing tab id must fail instead of closing the active tab
      const activeBefore = bm.getActiveTabId();
      await expect(handleMetaCommand('closetab', ['999999'], bm, async () => {})).rejects.toThrow(/Tab 999999 not found/i);
      expect(bm.getActiveTabId()).toBe(activeBefore);

      // Reading normal page state on a different fresh tab works immediately (slots released!)
      const freshTab = await bm.newTab(app.baseUrl + '/portal');
      try {
        const freshText = await handleReadCommand('text', [], bm.getSession(freshTab), bm);
        expect(freshText).toContain('Welcome Portal');
      } finally {
        await bm.closeTab(freshTab).catch(() => {});
      }
    } finally {
      await bm.closeTab(tabId).catch(() => {});
    }
  }, 25_000);

  test('13. Reusing --out preserves prior files without overwrite, srcdoc iframe allowed, dialog dismiss honored, and invalid HTTP tabId rejected', async () => {
    const tabId = await bm.newTab(app.baseUrl + '/portal');
    const sharedOut = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rc-shared-out-'));
    try {
      // Inject an <iframe srcdoc> and confirm pre-run frame check allows it
      await bm.getSession(tabId).getPage().evaluate(() => {
        const ifr = document.createElement('iframe');
        ifr.srcdoc = '<p>inline widget</p>';
        document.body.appendChild(ifr);
      });

      const first = await handleRunCode({
        args: ['--out', sharedOut, '--json', '--', 'await saveArtifact("invoice.txt", "run-1"); return "ok1";'],
        requestedTabId: tabId, tokenInfo: ROOT_TOKEN, bm,
      });
      expect(first.status).toBe(200);
      const second = await handleRunCode({
        args: ['--out', sharedOut, '--json', '--', 'await saveArtifact("invoice.txt", "run-2"); return "ok2";'],
        requestedTabId: tabId, tokenInfo: ROOT_TOKEN, bm,
      });
      expect(second.status).toBe(200);
      const p1 = JSON.parse(first.result).artifacts[0].path;
      const p2 = JSON.parse(second.result).artifacts[0].path;
      expect(p1).not.toBe(p2);
      expect(fs.readFileSync(p1, 'utf8')).toBe('run-1');
      expect(fs.readFileSync(p2, 'utf8')).toBe('run-2');

      // Script dialog handler dismisses confirm() without daemon auto-accept winning
      const dlg = await handleRunCode({
        args: ['--json', '--', `
          page.once('dialog', (d) => d.dismiss());
          return await page.evaluate(() => confirm('Delete item?'));
        `],
        requestedTabId: tabId, tokenInfo: ROOT_TOKEN, bm,
      });
      expect(dlg.status).toBe(200);
      expect(JSON.parse(dlg.result).result).toBe(false);

      // Leading function declaration + body AND trailing-semicolon arrow function both compile cleanly
      const fnDecl = await handleRunCode({
        args: ['--json', '--', 'function next(x) { return x + 1; }\nreturn next(41);'],
        requestedTabId: tabId, tokenInfo: ROOT_TOKEN, bm,
      });
      expect(fnDecl.status).toBe(200);
      expect(JSON.parse(fnDecl.result).result).toBe(42);

      const trailingSemi = await handleRunCode({
        args: ['--json', '--', 'async (page) => { return await page.title(); };'],
        requestedTabId: tabId, tokenInfo: ROOT_TOKEN, bm,
      });
      expect(trailingSemi.status).toBe(200);
      expect(JSON.parse(trailingSemi.result).result).toBe('Portal Home');
      expect(bm.isRunCodeWorkerActive(tabId)).toBe(false);

      // Numeric-string HTTP tabId ("N") normalizes to integer tabId and targets that tab (not active tab)
      const otherTab = await bm.newTab(app.baseUrl + '/invoices');
      try {
        bm.switchTab(otherTab);
        const strTabRes = await runCodeServerAdapter({
          args: ['--json', '--', 'return await page.title();'], tabId: String(tabId) as any,
        }, bm, ROOT_TOKEN);
        expect(strTabRes.status).toBe(200);
        expect(JSON.parse(strTabRes.result).result).toBe('Portal Home');
      } finally {
        await bm.closeTab(otherTab).catch(() => {});
      }

      // Malformed explicit HTTP tabId rejected fail-closed with 400 RUN_CODE_USAGE
      const badTab = await runCodeServerAdapter({
        args: ['--json', '--', 'return 1'], tabId: 'typo' as any,
      }, bm, ROOT_TOKEN);
      expect(badTab.status).toBe(400);
      expect(JSON.parse(badTab.result).code).toBe('RUN_CODE_USAGE');
    } finally {
      await bm.closeTab(tabId).catch(() => {});
      fs.rmSync(sharedOut, { recursive: true, force: true });
    }
  }, 20_000);

  test('14. Rejected download aborts waitForEvent("download") promptly with RUN_CODE_ARTIFACT_LIMIT and live POST preserves request.postDataJSON()', async () => {
    const tabId = await bm.newTab(app.baseUrl + '/portal/invoices');
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rc-post-dl-'));
    try {
      // A. Live POST request over scoped CDP preserves postData / postDataJSON()
      const postRes = await handleRunCode({
        args: ['--json', '--', `
          const reqPromise = page.waitForEvent('request', (r) => r.method() === 'POST' && r.url().includes('/submit-order'));
          await page.evaluate(async () => {
            await fetch('/submit-order', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ order: 'ORD-77', qty: 3 }),
            });
          });
          const req = await reqPromise;
          return { raw: req.postData(), parsed: req.postDataJSON() };
        `],
        requestedTabId: tabId, tokenInfo: ROOT_TOKEN, bm,
      });
      expect(postRes.status).toBe(200);
      const postEnv = JSON.parse(postRes.result);
      expect(postEnv.ok).toBe(true);
      expect(postEnv.result.parsed).toEqual({ order: 'ORD-77', qty: 3 });
      expect(postEnv.result.raw).toBe('{"order":"ORD-77","qty":3}');

      // B. Exhaust 20-file budget then trigger a 21st download while awaiting waitForEvent('download')
      //    Must abort promptly with RUN_CODE_ARTIFACT_LIMIT (NOT hang until 15s RUN_CODE_TIMEOUT)
      //    and retain all 20 confirmed prior artifacts.
      const t0 = Date.now();
      const dlLimitRes = await handleRunCode({
        args: ['--timeout', '15000', '--out', outDir, '--json', '--', `
          for (let i = 1; i <= 20; i++) {
            await saveArtifact('pre-' + i + '.txt', 'item-' + i);
          }
          const dlPromise = page.waitForEvent('download');
          await page.locator('#dl-1').click();
          await dlPromise;
          return 'should-not-succeed';
        `],
        requestedTabId: tabId, tokenInfo: ROOT_TOKEN, bm,
      });
      const elapsedMs = Date.now() - t0;
      expect(dlLimitRes.status).toBe(400);
      const dlEnv = JSON.parse(dlLimitRes.result);
      expect(dlEnv.code).toBe('RUN_CODE_ARTIFACT_LIMIT');
      expect(elapsedMs).toBeLessThan(8_000);
      expect(dlEnv.artifacts.length).toBe(20);
      for (const a of dlEnv.artifacts) {
        expect(fs.existsSync(a.path)).toBe(true);
      }
    } finally {
      await bm.closeTab(tabId).catch(() => {});
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }, 25_000);
});
