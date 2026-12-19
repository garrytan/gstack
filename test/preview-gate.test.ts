import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  VOICE_PREVIEW_RESULT_CODES,
  VoicePreviewError,
  voicePreviewDocUrl,
  voicePreviewResultLine,
} from '../lib/result-codes-voice-preview';
import { spawnSync } from '../lib/spawn-sync';
import {
  DEFAULT_REDEEM_TTL_MS,
  HMAC_KEY_FILE,
  PREVIEW_COOKIE_NAME,
  REVOCATION_POLICY_NOTICE,
  STATE_FILE,
  assertPrivateAccessMode,
  confirmCutover,
  createLocalPortPublisher,
  getGateStatus,
  loadOrCreateHmacKey,
  mintRedeemToken,
  readPreviewState,
  reconcileGate,
  redactPreviewSecrets,
  redactPreviewText,
  stageRevision,
  startPreviewGateServer,
  teardownGate,
  type PortPublisher,
  type PreviewGateServer,
} from '../lib/voice-preview/preview-gate';

const ROOT = path.resolve(import.meta.dir, '..');
const CLI_PATH = path.join(ROOT, 'bin', 'gstack-preview-gate');

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try { fn?.(); } catch { /* best-effort test cleanup */ }
  }
});

function makeTempStateDir(): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gstack-preview-gate-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function startMockUpstream(label: string): {
  url: string;
  port: number;
  seenCookies: Array<string | null>;
  seenPaths: string[];
  stop: () => void;
} {
  const seenCookies: Array<string | null> = [];
  const seenPaths: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req: Request): Promise<Response> {
      const u = new URL(req.url);
      seenCookies.push(req.headers.get('cookie'));
      seenPaths.push(`${req.method} ${u.pathname}${u.search}`);
      if (u.pathname === '/api/echo' && req.method === 'POST') {
        const bodyText = await req.text();
        return new Response(JSON.stringify({ app: label, echoed: bodyText }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.pathname === '/api/ping') {
        const headers = new Headers({ 'content-type': 'application/json' });
        headers.append('set-cookie', 'app_ok=1; Path=/');
        headers.append('set-cookie', `${PREVIEW_COOKIE_NAME} =evil; Path=/`);
        return new Response(JSON.stringify({ app: label, ok: true }), { status: 200, headers });
      }
      if (u.pathname === '/app.js') {
        const gz = zlib.gzipSync(Buffer.from(`console.log(${JSON.stringify(label)});`, 'utf8'));
        return new Response(gz, {
          status: 200,
          headers: {
            'content-type': 'application/javascript; charset=utf-8',
            'content-encoding': 'gzip',
            'content-length': String(gz.byteLength),
          },
        });
      }
      return new Response(`<!doctype html><html><body><h1>${label}</h1></body></html>`, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    },
  });
  const stop = () => server.stop(true);
  cleanups.push(stop);
  const boundPort = server.port ?? 0;
  return { url: `http://127.0.0.1:${boundPort}`, port: boundPort, seenCookies, seenPaths, stop };
}

function extractCookieValue(setCookieHeader: string | null): string {
  expect(setCookieHeader).toBeTruthy();
  const match = setCookieHeader!.match(new RegExp(`${PREVIEW_COOKIE_NAME}=([^;]+)`));
  expect(match).toBeTruthy();
  return match![1]!;
}

async function redeemViewer(
  baseUrl: string,
  token: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ res: Response; cookieHeader: string; cookieValue: string }> {
  const res = await fetch(`${baseUrl}/__preview/redeem?token=${encodeURIComponent(token)}`, {
    redirect: 'manual',
    headers: extraHeaders,
  });
  const setCookie = res.headers.get('set-cookie');
  const cookieValue = setCookie ? extractCookieValue(setCookie) : '';
  return { res, cookieHeader: cookieValue ? `${PREVIEW_COOKIE_NAME}=${cookieValue}` : '', cookieValue };
}

function startTrackedGate(opts: Parameters<typeof startPreviewGateServer>[0]): PreviewGateServer {
  const gate = startPreviewGateServer(opts);
  cleanups.push(() => gate.stop());
  return gate;
}

describe('VOICE_PREVIEW_RESULT_CODES and troubleshooting anchors', () => {
  test('every code follows the ResultCode contract and resolves to an explicit anchor + heading in docs/troubleshooting.md', () => {
    const expectedCodes = [
      'VOICE_PREVIEW_PUBLIC_FORBIDDEN',
      'VOICE_PREVIEW_REVOKED',
      'VOICE_PREVIEW_EXPIRED',
      'VOICE_PREVIEW_TOKEN_USED',
      'VOICE_PREVIEW_TOKEN_EXPIRED',
      'VOICE_PREVIEW_CAS_CONFLICT',
      'VOICE_PREVIEW_RECONCILE_NEEDED',
      'VOICE_PREVIEW_UNAVAILABLE',
    ] as const;
    expect(Object.keys(VOICE_PREVIEW_RESULT_CODES).sort()).toEqual([...expectedCodes].sort());

    const doc = fs.readFileSync(path.join(ROOT, 'docs/troubleshooting.md'), 'utf8');
    const anchors = new Set<string>();
    for (const code of expectedCodes) {
      const row = VOICE_PREVIEW_RESULT_CODES[code];
      expect(row.anchor).toMatch(/^voice-preview-[a-z0-9-]+$/);
      expect(anchors.has(row.anchor)).toBe(false);
      anchors.add(row.anchor);
      expect(row.doc_url).toBe(`docs/troubleshooting.md#${row.anchor}`);
      expect(voicePreviewDocUrl(code)).toBe(`https://github.com/garrytan/gstack/blob/main/docs/troubleshooting.md#${row.anchor}`);
      expect(voicePreviewResultLine('preview-gate', code, 'detail')).toContain(`(${code})`);

      const marker = `<a id="${row.anchor}"></a>`;
      const idx = doc.indexOf(marker);
      expect(idx).toBeGreaterThan(-1);
      const nextLine = doc.slice(idx).split('\n')[1] ?? '';
      expect(nextLine).toBe(`### \`${code}\``);
    }
  });
});

describe('preview-gate atomic cutover, revocation across restarts, and shell-owned inspect', () => {
  test('BEFORE-cutover authenticated viewer gets 200 on rev 1, immediately gets 410 after CAS cutover to rev 2, and STILL gets 410 after full server restart while rev-2 viewer gets 200', async () => {
    const stateDir = makeTempStateDir();
    const up1 = startMockUpstream('APP_REV_1');
    const up2 = startMockUpstream('APP_REV_2');
    const publishedMap = new Map<string, number>();
    const publisher = createLocalPortPublisher(publishedMap);
    const stepOrder: string[] = [];
    const trackedPublisher: PortPublisher = {
      async publish(req) {
        const disk = JSON.parse(fs.readFileSync(path.join(stateDir, STATE_FILE), 'utf8'));
        stepOrder.push(`publish:rev${req.rev}:active${disk.activeRev}`);
        return publisher.publish(req);
      },
      async unpublish(handle, rev) {
        stepOrder.push(`unpublish:rev${rev}:${handle}`);
        return publisher.unpublish(handle, rev);
      },
      listPublished: () => publisher.listPublished!(),
    };

    const gate1 = startTrackedGate({ stateDir });

    const staged1 = stageRevision({
      stateDir,
      upstreamUrl: up1.url,
      gatePort: gate1.port,
      title: 'Budget Preview',
      inspectData: { title: 'Budget CSV', csvHeaders: ['item', 'formula'], csvRows: [['hosting', '=SUM(A1:A2)']] },
    });
    expect(staged1.rev).toBe(1);
    const confirmed1 = await confirmCutover({ stateDir, rev: 1, publisher: trackedPublisher });
    expect(confirmed1.rev).toBe(1);
    expect(confirmed1.previousRev).toBeNull();
    expect(publishedMap.size).toBe(1);

    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(stateDir, HMAC_KEY_FILE)).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.join(stateDir, STATE_FILE)).mode & 0o777).toBe(0o600);
    }

    const unauthRes = await fetch(`${gate1.baseUrl}/`);
    expect(unauthRes.status).toBe(401);
    expect(await unauthRes.text()).not.toContain('APP_REV_1');

    // Prefetch does not burn the one-time redeem token
    const token1 = mintRedeemToken({ stateDir, rev: 1 });
    const unusedRev1Token = mintRedeemToken({ stateDir, rev: 1 });
    const prefetchRes = await redeemViewer(gate1.baseUrl, token1.token, { 'sec-purpose': 'prefetch' });
    expect(prefetchRes.res.status).toBe(425);

    const viewerA = await redeemViewer(gate1.baseUrl, token1.token);
    expect(viewerA.res.status).toBe(302);
    expect(viewerA.res.headers.get('location')).toBe('/');
    expect(viewerA.res.headers.get('referrer-policy')).toBe('no-referrer');
    const setCookie = viewerA.res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');

    const rev1Page = await fetch(`${gate1.baseUrl}/`, { headers: { cookie: viewerA.cookieHeader } });
    expect(rev1Page.status).toBe(200);
    expect(rev1Page.headers.get('x-gstack-preview-rev')).toBe('1');
    const rev1Html = await rev1Page.text();
    expect(rev1Html).toContain('APP_REV_1');
    expect(rev1Html).toContain('gstack-preview-shell-bar');
    expect(rev1Html).toContain('src="/__preview/chrome.js"');
    expect(rev1Html).toContain('Rev 1');

    const chromeJs = await fetch(`${gate1.baseUrl}/__preview/chrome.js`, { headers: { cookie: viewerA.cookieHeader } });
    expect(chromeJs.status).toBe(200);
    expect(await chromeJs.text()).toContain('/__preview/status');

    // Shell-owned CSV inspect neutralizes spreadsheet formulas
    const inspectCsvBefore = await fetch(`${gate1.baseUrl}/__preview/inspect.csv`, { headers: { cookie: viewerA.cookieHeader } });
    expect(inspectCsvBefore.status).toBe(200);
    expect(await inspectCsvBefore.text()).toContain(`"hosting","'=SUM(A1:A2)"`);

    // Stage rev 2 (non-serving): Viewer A MUST STILL get 200 on rev 1
    const staged2 = stageRevision({ stateDir, upstreamUrl: up2.url, gatePort: gate1.port, title: 'Budget Preview v2' });
    expect(staged2.rev).toBe(2);
    expect((await fetch(`${gate1.baseUrl}/`, { headers: { cookie: viewerA.cookieHeader } })).status).toBe(200);

    // Atomic CAS cutover rev 1 -> rev 2
    const confirmed2 = await confirmCutover({ stateDir, rev: 2, publisher: trackedPublisher });
    expect(confirmed2.rev).toBe(2);
    expect(confirmed2.previousRev).toBe(1);
    expect(confirmed2.unpublishedPrevious).toBe(true);
    expect([...publishedMap.values()]).toEqual([2]);
    expect(stepOrder).toEqual(['publish:rev1:active1', 'publish:rev2:active2', `unpublish:rev1:${confirmed1.publishHandle}`]);

    // SAME previously authenticated Viewer A (rev-1 cookie) IMMEDIATELY gets HTTP 410 everywhere
    for (const checkPath of ['/', '/api/ping', '/__preview/inspect', '/__preview/inspect.csv', '/__preview/shell', '/__preview/status', '/__preview/chrome.js']) {
      const res = await fetch(`${gate1.baseUrl}${checkPath}`, { headers: { cookie: viewerA.cookieHeader } });
      expect(res.status).toBe(410);
      expect(res.headers.get('x-gstack-preview-code')).toBe('VOICE_PREVIEW_REVOKED');
      const body = await res.text();
      expect(body).not.toContain('APP_REV_1');
      expect(body).not.toContain('APP_REV_2');
      expect(body).toContain(REVOCATION_POLICY_NOTICE);
    }

    // Unused rev-1 token CANNOT redeem rev 2
    const crossRevAttempt = await redeemViewer(gate1.baseUrl, unusedRev1Token.token);
    expect(crossRevAttempt.res.status).toBe(410);
    expect(crossRevAttempt.res.headers.get('x-gstack-preview-code')).toBe('VOICE_PREVIEW_REVOKED');
    expect(crossRevAttempt.res.headers.get('set-cookie')).toBeNull();

    // Viewer B redeems rev 2 and gets HTTP 200
    const token2 = mintRedeemToken({ stateDir, rev: 2 });
    const viewerB = await redeemViewer(gate1.baseUrl, token2.token);
    expect(viewerB.res.status).toBe(302);
    const rev2Page = await fetch(`${gate1.baseUrl}/`, { headers: { cookie: viewerB.cookieHeader } });
    expect(rev2Page.status).toBe(200);
    expect(await rev2Page.text()).toContain('APP_REV_2');

    // FULL SERVER STOP + RESTART (simulating sleep/wake)
    gate1.stop();
    const gate2 = startTrackedGate({ stateDir });

    const afterRestartA = await fetch(`${gate2.baseUrl}/`, { headers: { cookie: viewerA.cookieHeader } });
    expect(afterRestartA.status).toBe(410);
    expect(afterRestartA.headers.get('x-gstack-preview-code')).toBe('VOICE_PREVIEW_REVOKED');

    const afterRestartB = await fetch(`${gate2.baseUrl}/`, { headers: { cookie: viewerB.cookieHeader } });
    expect(afterRestartB.status).toBe(200);
    expect(await afterRestartB.text()).toContain('APP_REV_2');

    const replayAfterRestart = await redeemViewer(gate2.baseUrl, token2.token);
    expect(replayAfterRestart.res.status).toBe(410);
    expect(replayAfterRestart.res.headers.get('x-gstack-preview-code')).toBe('VOICE_PREVIEW_TOKEN_USED');

    // Manual teardown revokes active Viewer B immediately
    const torn = await teardownGate({ stateDir, publisher: trackedPublisher });
    expect(torn.revokedRevs).toContain(2);
    expect(publishedMap.size).toBe(0);
    const afterTeardownB = await fetch(`${gate2.baseUrl}/`, { headers: { cookie: viewerB.cookieHeader } });
    expect(afterTeardownB.status).toBe(410);
    expect(afterTeardownB.headers.get('x-gstack-preview-code')).toBe('VOICE_PREVIEW_REVOKED');
  });

  test('independent TTL expiry immediately returns HTTP 410 with revocation policy notice', async () => {
    const stateDir = makeTempStateDir();
    const up = startMockUpstream('TTL_APP');
    let clock = 1_700_000_000_000;
    const now = () => clock;

    const gate = startTrackedGate({ stateDir, now });
    stageRevision({ stateDir, upstreamUrl: up.url, gatePort: gate.port, ttlMs: 60_000, now });
    await confirmCutover({ stateDir, rev: 1, localOnly: true, now });

    const viewer = await redeemViewer(gate.baseUrl, mintRedeemToken({ stateDir, rev: 1, now }).token);
    expect(viewer.res.status).toBe(302);

    clock += 30_000;
    expect((await fetch(`${gate.baseUrl}/`, { headers: { cookie: viewer.cookieHeader } })).status).toBe(200);

    clock += 30_001;
    const afterExpiry = await fetch(`${gate.baseUrl}/`, { headers: { cookie: viewer.cookieHeader } });
    expect(afterExpiry.status).toBe(410);
    expect(afterExpiry.headers.get('x-gstack-preview-code')).toBe('VOICE_PREVIEW_EXPIRED');
    expect(await afterExpiry.text()).toContain(REVOCATION_POLICY_NOTICE);

    const statusJson = await fetch(`${gate.baseUrl}/__preview/status`, { headers: { cookie: viewer.cookieHeader } });
    expect(statusJson.status).toBe(410);
    const payload = (await statusJson.json()) as { code: string; revocation_notice: string };
    expect(payload.code).toBe('VOICE_PREVIEW_EXPIRED');
    expect(payload.revocation_notice).toContain('cannot recall copies previously downloaded');
  });

  test('one-time redeem token replay, 5-min expiry, tampering, and non-GET /__preview namespace fail closed', async () => {
    const stateDir = makeTempStateDir();
    const up = startMockUpstream('REDEEM_APP');
    let clock = 1_700_000_000_000;
    const now = () => clock;

    const gate = startTrackedGate({ stateDir, now });
    stageRevision({ stateDir, upstreamUrl: up.url, gatePort: gate.port, ttlMs: 60 * 60 * 1000, now });
    await confirmCutover({ stateDir, rev: 1, localOnly: true, now });

    const tReplay = mintRedeemToken({ stateDir, rev: 1, now });
    expect(tReplay.expiresAt - clock).toBe(DEFAULT_REDEEM_TTL_MS);
    const first = await redeemViewer(gate.baseUrl, tReplay.token);
    expect(first.res.status).toBe(302);
    const second = await redeemViewer(gate.baseUrl, tReplay.token);
    expect(second.res.status).toBe(410);
    expect(second.res.headers.get('x-gstack-preview-code')).toBe('VOICE_PREVIEW_TOKEN_USED');

    // Non-GET /__preview/redeem returns 405 and never proxies raw token to upstream; unknown /__preview/* returns 404
    const postRedeem = await fetch(`${gate.baseUrl}/__preview/redeem?token=${encodeURIComponent(tReplay.token)}`, {
      method: 'POST', headers: { cookie: first.cookieHeader },
    });
    expect(postRedeem.status).toBe(405);
    const unknownReserved = await fetch(`${gate.baseUrl}/__preview/does-not-exist`, { headers: { cookie: first.cookieHeader } });
    expect(unknownReserved.status).toBe(404);
    expect(up.seenPaths.some((p) => p.includes('/__preview'))).toBe(false);

    // Tampered token signature
    const tampered = `${tReplay.token.slice(0, -4)}AAAA`;
    expect((await redeemViewer(gate.baseUrl, tampered)).res.status).toBe(410);

    // 5-minute redeem window expiry
    const tExpire = mintRedeemToken({ stateDir, rev: 1, now });
    clock += DEFAULT_REDEEM_TTL_MS + 1;
    const expiredRes = await redeemViewer(gate.baseUrl, tExpire.token);
    expect(expiredRes.res.status).toBe(410);
    expect(expiredRes.res.headers.get('x-gstack-preview-code')).toBe('VOICE_PREVIEW_TOKEN_EXPIRED');
  });

  test('proxy strips whitespace-padded gateway cookies both ways, serves gzipped JS cleanly, and maps corrupt state to 503', async () => {
    const stateDir = makeTempStateDir();
    const up = startMockUpstream('PROXY_APP');
    const logs: Array<{ level: string; message: string; path: string; status: number }> = [];
    const gate = startTrackedGate({ stateDir, onLog: (e) => logs.push(e) });
    stageRevision({ stateDir, upstreamUrl: up.url, gatePort: gate.port });
    await confirmCutover({ stateDir, rev: 1, localOnly: true });

    const viewer = await redeemViewer(gate.baseUrl, mintRedeemToken({ stateDir, rev: 1 }).token);

    // Inbound whitespace-padded gateway cookie must be stripped before upstream, while app cookie survives
    const apiRes = await fetch(`${gate.baseUrl}/api/ping`, {
      headers: { cookie: `${PREVIEW_COOKIE_NAME} =${viewer.cookieValue}; app_session=keepme` },
    });
    expect(apiRes.status).toBe(200);
    expect(up.seenCookies.at(-1)).toBe('app_session=keepme');
    // Outbound Set-Cookie strips whitespace-padded __gstack_preview while keeping app_ok=1
    const returnedCookies = (apiRes.headers as Headers & { getSetCookie: () => string[] }).getSetCookie();
    expect(returnedCookies.some((c) => c.startsWith('app_ok=1'))).toBe(true);
    expect(returnedCookies.some((c) => c.includes(PREVIEW_COOKIE_NAME))).toBe(false);

    // Pre-compressed gzip non-HTML response decodes cleanly without ZlibError
    const jsRes = await fetch(`${gate.baseUrl}/app.js`, { headers: { cookie: viewer.cookieHeader } });
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-encoding')).toBeNull();
    expect(await jsRes.text()).toContain('PROXY_APP');

    // Corrupt preview-state.json returns structured 503 JSON with no-store and logs via onLog (never raw 500)
    fs.writeFileSync(path.join(stateDir, STATE_FILE), '{corrupt-json', { mode: 0o600 });
    const corruptRes = await fetch(`${gate.baseUrl}/__preview/status`, {
      headers: { cookie: viewer.cookieHeader, accept: 'application/json' },
    });
    expect(corruptRes.status).toBe(503);
    expect(corruptRes.headers.get('cache-control')).toContain('no-store');
    expect((await corruptRes.json() as { code: string }).code).toBe('VOICE_PREVIEW_UNAVAILABLE');
    expect(logs.some((l) => l.status === 503 && l.message.includes('VOICE_PREVIEW_UNAVAILABLE'))).toBe(true);
  });
});

describe('crash recovery, concurrency rollback, fail-closed locks/symlinks, public rejection, and redaction', () => {
  test('reconcile heals crashes with orphaned duplicate handles, tolerates concurrent live redeem, and rolls back leaked publish on teardown race', async () => {
    const stateDir = makeTempStateDir();
    const up1 = startMockUpstream('CRASH_REV_1');
    const up2 = startMockUpstream('CRASH_REV_2');
    const up3 = startMockUpstream('CRASH_REV_3');
    const livePorts = new Map<string, number>();
    let seq = 0;
    const uniquePub: PortPublisher = {
      async publish(req) {
        const mode = assertPrivateAccessMode(req.accessMode);
        const handle = `ext-${++seq}-rev-${req.rev}`;
        livePorts.set(handle, req.rev);
        return { handle, url: `http://127.0.0.1:${req.port}`, accessMode: mode };
      },
      async unpublish(handle) { livePorts.delete(handle); },
      async listPublished() { return [...livePorts.entries()].map(([handle, rev]) => ({ handle, rev })); },
    };

    const gate = startTrackedGate({ stateDir });
    stageRevision({ stateDir, upstreamUrl: up1.url, gatePort: gate.port });
    await confirmCutover({ stateDir, rev: 1, publisher: uniquePub });
    const viewer1 = await redeemViewer(gate.baseUrl, mintRedeemToken({ stateDir, rev: 1 }).token);
    expect((await fetch(`${gate.baseUrl}/`, { headers: { cookie: viewer1.cookieHeader } })).status).toBe(200);

    // Crash after Step 2 publish created an orphaned handle remotely before CAS #2
    stageRevision({ stateDir, upstreamUrl: up2.url, gatePort: gate.port });
    const orphanAfterPublish: PortPublisher = {
      async publish(req) {
        await uniquePub.publish(req); // created remote handle, then crashed before returning
        throw new Error('simulated crash after publish');
      },
      unpublish: (h, r) => uniquePub.unpublish(h, r),
      listPublished: () => uniquePub.listPublished!(),
    };
    await expect(confirmCutover({ stateDir, rev: 2, publisher: orphanAfterPublish })).rejects.toThrow('simulated crash after publish');
    expect((await fetch(`${gate.baseUrl}/`, { headers: { cookie: viewer1.cookieHeader } })).status).toBe(410);
    expect(() => stageRevision({ stateDir, upstreamUrl: up3.url })).toThrow(/VOICE_PREVIEW_RECONCILE_NEEDED/);

    // Live redeem during reconcileGate's publish() must NOT fail reconcile with CAS conflict, and orphaned rev-2 handle is dropped
    const liveToken2 = mintRedeemToken({ stateDir, rev: 2 });
    const pubWithConcurrentRedeem: PortPublisher = {
      async publish(req) {
        const redeemRes = await redeemViewer(gate.baseUrl, liveToken2.token);
        expect(redeemRes.res.status).toBe(302);
        return uniquePub.publish(req);
      },
      unpublish: (h, r) => uniquePub.unpublish(h, r),
      listPublished: () => uniquePub.listPublished!(),
    };
    const rec2 = await reconcileGate({ stateDir, publisher: pubWithConcurrentRedeem });
    expect(rec2.reconciled).toBe(true);
    expect(rec2.activeRev).toBe(2);
    expect(rec2.state.pendingCutover).toBeNull();
    expect(livePorts.size).toBe(1);
    expect([...livePorts.values()]).toEqual([2]);

    // Concurrent teardownGate during confirmCutover publish() must roll back newly created handle (0 live ports!)
    stageRevision({ stateDir, upstreamUrl: up3.url, gatePort: gate.port });
    const pubWithTeardownRace: PortPublisher = {
      async publish(req) {
        const created = await uniquePub.publish(req);
        await teardownGate({ stateDir, publisher: uniquePub });
        return created;
      },
      unpublish: (h, r) => uniquePub.unpublish(h, r),
      listPublished: () => uniquePub.listPublished!(),
    };
    await expect(confirmCutover({ stateDir, rev: 3, publisher: pubWithTeardownRace })).rejects.toMatchObject({
      code: 'VOICE_PREVIEW_CAS_CONFLICT',
    });
    expect(livePorts.size).toBe(0);

    // Failed teardown unpublish blocks new stageRevision with VOICE_PREVIEW_RECONCILE_NEEDED until reconciled
    stageRevision({ stateDir, upstreamUrl: up1.url, gatePort: gate.port });
    await confirmCutover({ stateDir, rev: 4, publisher: uniquePub });
    const failUnpub: PortPublisher = {
      publish: (r) => uniquePub.publish(r),
      unpublish: async () => { throw new Error('transient unpublish error'); },
      listPublished: () => uniquePub.listPublished!(),
    };
    await expect(teardownGate({ stateDir, publisher: failUnpub })).rejects.toThrow('transient unpublish error');
    expect(() => stageRevision({ stateDir, upstreamUrl: up2.url })).toThrow(/VOICE_PREVIEW_RECONCILE_NEEDED/);
    const recClean = await reconcileGate({ stateDir, publisher: uniquePub });
    expect(recClean.activeRev).toBeNull();
    expect(livePorts.size).toBe(0);
  });

  test('fails closed on missing publisher without localOnly, public access_mode, dangling symlinks, and stale CAS', async () => {
    const stateDir = makeTempStateDir();
    const up = startMockUpstream('PRIV_APP');

    expect(() => assertPrivateAccessMode('public')).toThrow(VoicePreviewError);
    for (const badMode of ['public', 'PUBLIC', ' Public ', 'world']) {
      expect(() => stageRevision({ stateDir, upstreamUrl: up.url, access_mode: badMode })).toThrow(/VOICE_PREVIEW_PUBLIC_FORBIDDEN/);
    }
    expect(() => stageRevision({ stateDir, upstreamUrl: up.url, gatePort: up.port })).toThrow(/VOICE_PREVIEW_UNAVAILABLE/);
    expect(() => stageRevision({ stateDir, upstreamUrl: 'http://example.com:8080' })).toThrow(/VOICE_PREVIEW_UNAVAILABLE/);

    // Missing publisher with localOnly=false fails closed
    const s1 = stageRevision({ stateDir, upstreamUrl: up.url });
    await expect(confirmCutover({ stateDir, rev: 1, localOnly: false })).rejects.toMatchObject({ code: 'VOICE_PREVIEW_UNAVAILABLE' });
    await expect(reconcileGate({ stateDir, localOnly: false })).rejects.toMatchObject({ code: 'VOICE_PREVIEW_UNAVAILABLE' });
    await expect(teardownGate({ stateDir, localOnly: false })).rejects.toMatchObject({ code: 'VOICE_PREVIEW_UNAVAILABLE' });

    // Local publisher refuses unpublishing non-local handle
    await expect(createLocalPortPublisher().unpublish('ext-cloud-1', 1)).rejects.toMatchObject({ code: 'VOICE_PREVIEW_UNAVAILABLE' });

    // Publisher returning accessMode: 'public' is rejected & rolled back
    const rolledBack: string[] = [];
    const roguePub: PortPublisher = {
      publish: async () => ({ handle: 'rogue-1', url: 'http://127.0.0.1:4999', accessMode: 'public' as never }),
      unpublish: async (h) => { rolledBack.push(h); },
    };
    await expect(confirmCutover({ stateDir, rev: 1, publisher: roguePub })).rejects.toMatchObject({ code: 'VOICE_PREVIEW_PUBLIC_FORBIDDEN' });
    expect(rolledBack).toEqual(['rogue-1']);

    // CAS conflict on stale generation
    const sDir2 = makeTempStateDir();
    const stA = stageRevision({ stateDir: sDir2, upstreamUrl: up.url });
    expect(() => stageRevision({ stateDir: sDir2, upstreamUrl: up.url, expectedGeneration: stA.generation - 1 }))
      .toThrow(/VOICE_PREVIEW_CAS_CONFLICT/);

    // Dangling symlinks fail closed immediately (no infinite loop, no emptyState fallback)
    if (process.platform !== 'win32') {
      const symDir = makeTempStateDir();
      fs.symlinkSync('/nonexistent-gstack-target', path.join(symDir, STATE_FILE));
      expect(() => readPreviewState(symDir)).toThrow(/VOICE_PREVIEW_UNAVAILABLE/);

      const lockDir = makeTempStateDir();
      fs.symlinkSync('/nonexistent-gstack-lock', path.join(lockDir, 'preview-state.lock'));
      expect(() => stageRevision({ stateDir: lockDir, upstreamUrl: up.url })).toThrow(/VOICE_PREVIEW_UNAVAILABLE/);

      const keyDir = makeTempStateDir();
      fs.symlinkSync('/nonexistent-gstack-key', path.join(keyDir, HMAC_KEY_FILE));
      expect(() => loadOrCreateHmacKey(keyDir)).toThrow(/VOICE_PREVIEW_UNAVAILABLE/);
    }
    expect(s1.rev).toBe(1);
  });

  test('redactPreviewSecrets and server logs emit zero raw token, cookie, Buffer, or HMAC key bytes', async () => {
    const stateDir = makeTempStateDir();
    const up = startMockUpstream('REDACT_APP');
    const logs: Array<{ level: string; message: string; path: string; status: number }> = [];
    const gate = startTrackedGate({ stateDir, onLog: (entry) => logs.push(entry) });

    stageRevision({ stateDir, upstreamUrl: up.url, gatePort: gate.port });
    await confirmCutover({ stateDir, rev: 1, localOnly: true });

    const keyBuf = loadOrCreateHmacKey(stateDir);
    const keyHex = keyBuf.toString('hex');
    const minted = mintRedeemToken({ stateDir, rev: 1 });
    const viewer = await redeemViewer(gate.baseUrl, minted.token);
    await fetch(`${gate.baseUrl}/`, { headers: { cookie: viewer.cookieHeader } });
    await teardownGate({ stateDir, localOnly: true });
    await fetch(`${gate.baseUrl}/`, { headers: { cookie: viewer.cookieHeader } });

    const serializedLogs = JSON.stringify(logs);
    expect(logs.length).toBeGreaterThanOrEqual(3);
    expect(serializedLogs).not.toContain(minted.token);
    expect(serializedLogs).not.toContain(encodeURIComponent(minted.token));
    expect(serializedLogs).not.toContain(viewer.cookieValue);
    expect(serializedLogs).not.toContain(keyHex);

    const dirtyEnvelope = {
      url: `http://127.0.0.1:${gate.port}/__preview/redeem?token=${encodeURIComponent(minted.token)}`,
      token: minted.token,
      cookie: viewer.cookieHeader,
      hmac_key: keyBuf,
      rawBuf: keyBuf,
      err: new Error(`failed with ${PREVIEW_COOKIE_NAME}=${viewer.cookieValue} and key ${keyHex}`),
    };
    const cleaned = JSON.stringify(redactPreviewSecrets(dirtyEnvelope, [minted.token, viewer.cookieValue, keyHex]));
    expect(cleaned).not.toContain(minted.token);
    expect(cleaned).not.toContain(viewer.cookieValue);
    expect(cleaned).not.toContain(keyHex);
    expect(cleaned).toContain('[REDACTED_BYTES]');
    expect(redactPreviewText(`Authorization: Bearer ${minted.token}`)).not.toContain(minted.token);
  });

  test('CLI subcommands validate flags, exit 0 on --help, require --local-only, emit local-copy recall notice, and print REDEEM_PATH in text mode', () => {
    const stateDir = makeTempStateDir();
    const up = startMockUpstream('CLI_APP');
    const runCli = (args: string[], withStateDir = true) =>
      spawnSync(process.execPath, [...bunIsolationArgs(), CLI_PATH, ...args, ...(withStateDir ? ['--state-dir', stateDir] : [])], {
        cwd: ROOT, encoding: 'utf8', timeout: 30_000,
      });

    expect(runCli(['--help'], false).status).toBe(0);
    expect(runCli(['stage', '--upstream', up.url, '--access_mode', 'public']).status).toBe(2);
    expect(runCli(['stage', '--upstream', up.url, '--expected-generation', '']).status).toBe(2);
    expect(runCli(['stage', '--upstream', up.url, '--expected-generation', '   ']).status).toBe(2);

    const badPublic = runCli(['stage', '--upstream', up.url, '--access-mode', 'public', '--local-only', '--json']);
    expect(badPublic.status).toBe(3);
    const badJson = JSON.parse(badPublic.stdout);
    expect(badJson.code).toBe('VOICE_PREVIEW_PUBLIC_FORBIDDEN');
    expect(badJson.revocation_notice).toBe(REVOCATION_POLICY_NOTICE);

    expect(runCli(['stage', '--upstream', up.url, '--port', '41234', '--local-only', '--json']).status).toBe(0);
    // Without --local-only, confirm fails closed with VOICE_PREVIEW_UNAVAILABLE (exit 3)
    const noLocal = runCli(['confirm', '--rev', '1', '--json']);
    expect(noLocal.status).toBe(3);
    expect(JSON.parse(noLocal.stdout).code).toBe('VOICE_PREVIEW_UNAVAILABLE');

    // Text mode with --mint-token prints REDEEM_PATH
    const confirmText = runCli(['confirm', '--rev', '1', '--mint-token', '--local-only']);
    expect(confirmText.status).toBe(0);
    expect(confirmText.stdout).toContain('REDEEM_PATH: /__preview/redeem?token=');

    const statusJson = JSON.parse(runCli(['status', '--local-only', '--json']).stdout);
    expect(statusJson.result.active_rev).toBe(1);
    expect(statusJson.result.revocation_notice).toContain('cannot recall copies previously downloaded');
    expect(getGateStatus({ stateDir }).revocation_notice).toBe(REVOCATION_POLICY_NOTICE);

    expect(JSON.parse(runCli(['reconcile', '--local-only', '--json']).stdout).result.active_rev).toBe(1);

    const tdJson = JSON.parse(runCli(['teardown', '--local-only', '--json']).stdout);
    expect(tdJson.result.revoked_revs).toEqual([1]);
    expect(tdJson.revocation_notice).toBe(REVOCATION_POLICY_NOTICE);
  });
});

describe('Pass 2 state-matrix cells, shared-handle cutover, concurrency, schema validation, and HTTP branches', () => {
  test('port_published x reconcile and port_published x teardown cells both heal cleanly', async () => {
    // Cell 1: port_published x reconcile
    const stateDir1 = makeTempStateDir();
    const up1 = startMockUpstream('CELL_R1');
    const up2 = startMockUpstream('CELL_R2');
    const live1 = new Map<string, number>();
    let seq1 = 0;
    const basePub1: PortPublisher = {
      async publish(req) {
        const handle = `cell1-${++seq1}-rev-${req.rev}`;
        live1.set(handle, req.rev);
        return { handle, url: `http://127.0.0.1:${req.port}`, accessMode: assertPrivateAccessMode(req.accessMode) };
      },
      async unpublish(handle) { live1.delete(handle); },
      async listPublished() { return [...live1.entries()].map(([handle, rev]) => ({ handle, rev })); },
    };

    stageRevision({ stateDir: stateDir1, upstreamUrl: up1.url, gatePort: 42101 });
    const c1 = await confirmCutover({ stateDir: stateDir1, rev: 1, publisher: basePub1 });
    stageRevision({ stateDir: stateDir1, upstreamUrl: up2.url, gatePort: 42101 });
    const failOldUnpub1: PortPublisher = {
      publish: (r) => basePub1.publish(r),
      async unpublish(h, rev) {
        if (h === c1.publishHandle) throw new Error('prior unpublish failed');
        return basePub1.unpublish(h, rev);
      },
      listPublished: () => basePub1.listPublished!(),
    };
    await expect(confirmCutover({ stateDir: stateDir1, rev: 2, publisher: failOldUnpub1 })).rejects.toThrow('prior unpublish failed');
    expect(readPreviewState(stateDir1).pendingCutover?.phase).toBe('port_published');
    expect(live1.size).toBe(2);

    const rec = await reconcileGate({ stateDir: stateDir1, publisher: basePub1 });
    expect(rec.reconciled).toBe(true);
    expect(rec.activeRev).toBe(2);
    expect(rec.state.pendingCutover).toBeNull();
    expect(rec.state.revisions['1']?.unpublishedAt).toBeDefined();
    expect(live1.size).toBe(1);
    expect([...live1.values()]).toEqual([2]);

    // Cell 2: port_published x teardown
    const stateDir2 = makeTempStateDir();
    const live2 = new Map<string, number>();
    let seq2 = 0;
    const basePub2: PortPublisher = {
      async publish(req) {
        const handle = `cell2-${++seq2}-rev-${req.rev}`;
        live2.set(handle, req.rev);
        return { handle, url: `http://127.0.0.1:${req.port}`, accessMode: assertPrivateAccessMode(req.accessMode) };
      },
      async unpublish(handle) { live2.delete(handle); },
      async listPublished() { return [...live2.entries()].map(([handle, rev]) => ({ handle, rev })); },
    };

    stageRevision({ stateDir: stateDir2, upstreamUrl: up1.url, gatePort: 42102 });
    const c2a = await confirmCutover({ stateDir: stateDir2, rev: 1, publisher: basePub2 });
    stageRevision({ stateDir: stateDir2, upstreamUrl: up2.url, gatePort: 42102 });
    const failOldUnpub2: PortPublisher = {
      publish: (r) => basePub2.publish(r),
      async unpublish(h, rev) {
        if (h === c2a.publishHandle) throw new Error('prior unpublish failed 2');
        return basePub2.unpublish(h, rev);
      },
      listPublished: () => basePub2.listPublished!(),
    };
    await expect(confirmCutover({ stateDir: stateDir2, rev: 2, publisher: failOldUnpub2 })).rejects.toThrow('prior unpublish failed 2');
    expect(readPreviewState(stateDir2).pendingCutover?.phase).toBe('port_published');
    expect(live2.size).toBe(2);

    const torn = await teardownGate({ stateDir: stateDir2, publisher: basePub2 });
    expect(torn.state.activeRev).toBeNull();
    expect(torn.state.pendingCutover).toBeNull();
    expect(live2.size).toBe(0);
    expect(torn.state.revisions['1']?.unpublishedAt).toBeDefined();
    expect(torn.state.revisions['2']?.unpublishedAt).toBeDefined();
    expect(torn.state.revisions['2']?.status).toBe('revoked');
  });

  test('reused port-keyed publish handle transfers ownership cleanly across cutovers and reconcile', async () => {
    const stateDir = makeTempStateDir();
    const up = startMockUpstream('SHARED_HANDLE');
    const live = new Map<string, number>();
    const sharedPub: PortPublisher = {
      async publish(req) {
        const handle = `port-${req.port}`;
        live.set(handle, req.rev);
        return { handle, url: `http://127.0.0.1:${req.port}`, accessMode: assertPrivateAccessMode(req.accessMode) };
      },
      async unpublish(handle) { live.delete(handle); },
      async listPublished() { return [...live.entries()].map(([handle, rev]) => ({ handle, rev })); },
    };

    stageRevision({ stateDir, upstreamUrl: up.url, gatePort: 42200 });
    await confirmCutover({ stateDir, rev: 1, publisher: sharedPub });
    stageRevision({ stateDir, upstreamUrl: up.url, gatePort: 42200 });
    const c2 = await confirmCutover({ stateDir, rev: 2, publisher: sharedPub });
    expect(c2.publishHandle).toBe('port-42200');
    expect(c2.unpublishedPrevious).toBe(false);
    expect(c2.state.revisions['1']?.unpublishedAt).toBeDefined();
    expect(live.size).toBe(1);

    // Rev 3 MUST NOT wedge with VOICE_PREVIEW_RECONCILE_NEEDED
    const s3 = stageRevision({ stateDir, upstreamUrl: up.url, gatePort: 42200 });
    expect(s3.rev).toBe(3);
    const c3 = await confirmCutover({ stateDir, rev: 3, publisher: sharedPub });
    expect(c3.state.revisions['2']?.unpublishedAt).toBeDefined();
    expect(live.size).toBe(1);

    // Reconcile heals a crashed port_published state with a reused handle without unpublishing the live handle
    const disk = readPreviewState(stateDir);
    delete disk.revisions['2']!.unpublishedAt;
    disk.pendingCutover = {
      fromRev: 2, toRev: 3, phase: 'port_published', startedAt: Date.now(),
      oldPublishHandle: 'port-42200', newPublishHandle: 'port-42200',
    };
    fs.writeFileSync(path.join(stateDir, STATE_FILE), JSON.stringify(disk, null, 2), { mode: 0o600 });
    const rec = await reconcileGate({ stateDir, publisher: sharedPub });
    expect(rec.activeRev).toBe(3);
    expect(rec.state.pendingCutover).toBeNull();
    expect(rec.state.revisions['2']?.unpublishedAt).toBeDefined();
    expect(live.has('port-42200')).toBe(true);
    expect(stageRevision({ stateDir, upstreamUrl: up.url, gatePort: 42200 }).rev).toBe(4);
  });

  test('confirmCutover rolls back handle on concurrent reconcileGate during Step 2, and failed teardown preserves pendingCutover fence', async () => {
    const stateDir = makeTempStateDir();
    const up = startMockUpstream('RACE_APP');
    const live = new Map<string, number>();
    let seq = 0;
    const uniquePub: PortPublisher = {
      async publish(req) {
        const handle = `race-${++seq}-rev-${req.rev}`;
        live.set(handle, req.rev);
        return { handle, url: `http://127.0.0.1:${req.port}`, accessMode: assertPrivateAccessMode(req.accessMode) };
      },
      async unpublish(handle) { live.delete(handle); },
      async listPublished() { return [...live.entries()].map(([handle, rev]) => ({ handle, rev })); },
    };

    stageRevision({ stateDir, upstreamUrl: up.url, gatePort: 42300 });
    await confirmCutover({ stateDir, rev: 1, publisher: uniquePub });
    stageRevision({ stateDir, upstreamUrl: up.url, gatePort: 42300 });

    // Reconcile advances the cutover while confirmCutover is inside Step 2 publisher.publish()
    const pubWithReconcileRace: PortPublisher = {
      async publish(req) {
        await reconcileGate({ stateDir, publisher: uniquePub });
        return uniquePub.publish(req);
      },
      unpublish: (h, r) => uniquePub.unpublish(h, r),
      listPublished: () => uniquePub.listPublished!(),
    };
    await expect(confirmCutover({ stateDir, rev: 2, publisher: pubWithReconcileRace })).rejects.toMatchObject({
      code: 'VOICE_PREVIEW_CAS_CONFLICT',
    });
    expect(live.size).toBe(1);
    expect(readPreviewState(stateDir).activeRev).toBe(2);

    // Crash confirmCutover after remote publish (unrecorded handle), then fail teardownGate unpublish & listPublished
    stageRevision({ stateDir, upstreamUrl: up.url, gatePort: 42300 });
    const crashAfterPub: PortPublisher = {
      async publish(req) {
        await uniquePub.publish(req);
        throw new Error('crash after remote publish');
      },
      unpublish: (h, r) => uniquePub.unpublish(h, r),
      listPublished: () => uniquePub.listPublished!(),
    };
    await expect(confirmCutover({ stateDir, rev: 3, publisher: crashAfterPub })).rejects.toThrow('crash after remote publish');

    const failListPub: PortPublisher = {
      publish: (r) => uniquePub.publish(r),
      unpublish: (h, r) => uniquePub.unpublish(h, r),
      listPublished: async () => { throw new Error('listPublished outage'); },
    };
    await expect(teardownGate({ stateDir, publisher: failListPub })).rejects.toThrow('listPublished outage');
    expect(readPreviewState(stateDir).pendingCutover).not.toBeNull();
    expect(() => stageRevision({ stateDir, upstreamUrl: up.url, gatePort: 42300 })).toThrow(/VOICE_PREVIEW_RECONCILE_NEEDED/);

    // Now fail unpublish on the unrecorded remote handle: pendingCutover MUST still stay non-null
    const failRemoteUnpub: PortPublisher = {
      publish: (r) => uniquePub.publish(r),
      unpublish: async () => { throw new Error('remote unpublish outage'); },
      listPublished: () => uniquePub.listPublished!(),
    };
    await expect(teardownGate({ stateDir, publisher: failRemoteUnpub })).rejects.toThrow('remote unpublish outage');
    expect(readPreviewState(stateDir).pendingCutover).not.toBeNull();
    expect(() => stageRevision({ stateDir, upstreamUrl: up.url, gatePort: 42300 })).toThrow(/VOICE_PREVIEW_RECONCILE_NEEDED/);

    // Recovery teardown clears everything cleanly
    const recovered = await teardownGate({ stateDir, publisher: uniquePub });
    expect(recovered.state.pendingCutover).toBeNull();
    expect(live.size).toBe(0);
    expect(stageRevision({ stateDir, upstreamUrl: up.url, gatePort: 42300 }).rev).toBe(4);
  });

  test('readPreviewState fails closed on malformed consumedTokens, activeRev, pendingCutover, or tampered public accessMode', () => {
    const stateDir = makeTempStateDir();
    const up = startMockUpstream('SCHEMA_APP');
    stageRevision({ stateDir, upstreamUrl: up.url, gatePort: 42400 });
    const baseline = JSON.parse(fs.readFileSync(path.join(stateDir, STATE_FILE), 'utf8'));

    const writeTampered = (patch: Record<string, unknown>) => {
      fs.writeFileSync(path.join(stateDir, STATE_FILE), JSON.stringify({ ...baseline, ...patch }), { mode: 0o600 });
    };

    writeTampered({ consumedTokens: null });
    expect(() => readPreviewState(stateDir)).toThrow(/VOICE_PREVIEW_UNAVAILABLE/);

    writeTampered({ consumedTokens: { bad: 'not-a-number' } });
    expect(() => readPreviewState(stateDir)).toThrow(/VOICE_PREVIEW_UNAVAILABLE/);

    writeTampered({ activeRev: '1' });
    expect(() => readPreviewState(stateDir)).toThrow(/VOICE_PREVIEW_UNAVAILABLE/);

    writeTampered({ pendingCutover: { phase: 'bogus', toRev: 1, fromRev: null, startedAt: 1 } });
    expect(() => readPreviewState(stateDir)).toThrow(/VOICE_PREVIEW_UNAVAILABLE/);

    const badRev = structuredClone(baseline.revisions);
    badRev['1'].accessMode = 'public';
    writeTampered({ revisions: badRev });
    expect(() => readPreviewState(stateDir)).toThrow(/VOICE_PREVIEW_PUBLIC_FORBIDDEN/);
  });

  test('proxy forwards POST bodies, rejects >10MB with 413, returns 503 on stopped upstream, serves /__preview/shell with embed chrome suppression, and reconcile expires past-TTL activeRev', async () => {
    const stateDir = makeTempStateDir();
    const up = startMockUpstream('BRANCH_APP');
    let clock = 1_700_000_000_000;
    const now = () => clock;
    const live = new Map<string, number>();
    const pub = createLocalPortPublisher(live);

    const gate = startTrackedGate({ stateDir, now });
    stageRevision({ stateDir, upstreamUrl: up.url, gatePort: gate.port, ttlMs: 60_000, now });
    await confirmCutover({ stateDir, rev: 1, publisher: pub, now });
    const viewer = await redeemViewer(gate.baseUrl, mintRedeemToken({ stateDir, rev: 1, now }).token);

    // POST body forwarding
    const postRes = await fetch(`${gate.baseUrl}/api/echo`, {
      method: 'POST',
      headers: { cookie: viewer.cookieHeader, 'content-type': 'text/plain' },
      body: 'hello-voice-preview',
    });
    expect(postRes.status).toBe(200);
    expect((await postRes.json() as { echoed: string }).echoed).toBe('hello-voice-preview');

    // >10MB body -> 413 Payload Too Large
    const tooLarge = new Uint8Array(10 * 1024 * 1024 + 16);
    const res413 = await fetch(`${gate.baseUrl}/api/echo`, {
      method: 'POST',
      headers: { cookie: viewer.cookieHeader, 'content-type': 'application/octet-stream' },
      body: tooLarge,
    });
    expect(res413.status).toBe(413);

    // /__preview/shell returns 200 with iframe to /?__preview_embed=1, and /?__preview_embed=1 suppresses chrome injection
    const shellRes = await fetch(`${gate.baseUrl}/__preview/shell`, { headers: { cookie: viewer.cookieHeader } });
    expect(shellRes.status).toBe(200);
    const shellHtml = await shellRes.text();
    expect(shellHtml).toContain('src="/?__preview_embed=1"');
    expect(shellHtml).toContain('gstack-preview-shell-bar');

    const embedRes = await fetch(`${gate.baseUrl}/?__preview_embed=1`, { headers: { cookie: viewer.cookieHeader } });
    expect(embedRes.status).toBe(200);
    const embedHtml = await embedRes.text();
    expect(embedHtml).toContain('BRANCH_APP');
    expect(embedHtml).not.toContain('gstack-preview-shell-bar');

    // Stopped upstream -> 503 VOICE_PREVIEW_UNAVAILABLE
    up.stop();
    const downRes = await fetch(`${gate.baseUrl}/`, { headers: { cookie: viewer.cookieHeader } });
    expect(downRes.status).toBe(503);
    expect((await downRes.json() as { code: string }).code).toBe('VOICE_PREVIEW_UNAVAILABLE');

    // reconcileGate expires an active revision past TTL and unpublishes its port
    clock += 60_001;
    const recExp = await reconcileGate({ stateDir, publisher: pub, now });
    expect(recExp.reconciled).toBe(true);
    expect(recExp.activeRev).toBeNull();
    expect(recExp.actions).toContain('expired-active-rev-1');
    expect(recExp.state.revisions['1']?.status).toBe('expired');
    expect(recExp.state.revisions['1']?.unpublishedAt).toBeDefined();
    expect(live.size).toBe(0);
  });
});

describe('Capy Auto-Review Round 1 regressions: streaming revocation, reconcile fencing, and stale-lock race', () => {
  test('open SSE stream terminates on cutover/teardown without delivering post-revocation bytes, and mid-flight HTML returns 410', async () => {
    const stateDir = makeTempStateDir();
    let releaseAfterCutover: () => void = () => {};
    let releaseSlowHtml: () => void = () => {};
    const streamServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req: Request): Response {
        const u = new URL(req.url);
        if (u.pathname === '/events') {
          const enc = new TextEncoder();
          const body = new ReadableStream<Uint8Array>({
            async start(ctrl) {
              ctrl.enqueue(enc.encode('data: before-cutover\n\n'));
              await new Promise<void>((resolve) => { releaseAfterCutover = resolve; });
              try { ctrl.enqueue(enc.encode('data: after-cutover-secret\n\n')); } catch { /* aborted */ }
              try { ctrl.close(); } catch { /* closed */ }
            },
          });
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        if (u.pathname === '/slow-html') {
          return new Response(
            new ReadableStream<Uint8Array>({
              async start(ctrl) {
                await new Promise<void>((resolve) => { releaseSlowHtml = resolve; });
                ctrl.enqueue(new TextEncoder().encode('<!doctype html><html><body>LATE_HTML_SECRET</body></html>'));
                ctrl.close();
              },
            }),
            { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        }
        return new Response('ok');
      },
    });
    cleanups.push(() => streamServer.stop(true));
    const upUrl = `http://127.0.0.1:${streamServer.port}`;
    const up2 = startMockUpstream('STREAM_REV_2');
    const gate = startTrackedGate({ stateDir });

    stageRevision({ stateDir, upstreamUrl: upUrl, gatePort: gate.port });
    await confirmCutover({ stateDir, rev: 1, localOnly: true });
    const viewer1 = await redeemViewer(gate.baseUrl, mintRedeemToken({ stateDir, rev: 1 }).token);

    // 1) Open SSE stream on rev 1, read initial chunk, cut over to rev 2, emit second chunk -> must NOT be delivered
    const sseRes = await fetch(`${gate.baseUrl}/events`, { headers: { cookie: viewer1.cookieHeader } });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(decoder.decode(first.value)).toContain('before-cutover');

    stageRevision({ stateDir, upstreamUrl: up2.url, gatePort: gate.port });
    await confirmCutover({ stateDir, rev: 2, localOnly: true });
    releaseAfterCutover();

    let remaining = '';
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      remaining += decoder.decode(next.value, { stream: true });
    }
    expect(remaining).not.toContain('after-cutover-secret');

    // 2) Buffered slow HTML revoked mid-flight returns 410 instead of upstream HTML
    stageRevision({ stateDir, upstreamUrl: upUrl, gatePort: gate.port });
    await confirmCutover({ stateDir, rev: 3, localOnly: true });
    const viewer3 = await redeemViewer(gate.baseUrl, mintRedeemToken({ stateDir, rev: 3 }).token);
    const slowPromise = fetch(`${gate.baseUrl}/slow-html`, { headers: { cookie: viewer3.cookieHeader } });
    await new Promise((r) => setTimeout(r, 30));
    await teardownGate({ stateDir, localOnly: true });
    releaseSlowHtml();
    const slowRes = await slowPromise;
    expect(slowRes.status).toBe(410);
    expect(await slowRes.text()).not.toContain('LATE_HTML_SECRET');
  });

  test('reconcileGate fences concurrent confirmCutover during listPublished and aborts before unpublish if controlGeneration advances', async () => {
    const stateDir = makeTempStateDir();
    const up1 = startMockUpstream('FENCE_R1');
    const up2 = startMockUpstream('FENCE_R2');
    const live = new Map<string, number>();
    let seq = 0;
    const basePub: PortPublisher = {
      async publish(req) {
        const handle = `fence-${++seq}-rev-${req.rev}`;
        live.set(handle, req.rev);
        return { handle, url: `http://127.0.0.1:${req.port}`, accessMode: assertPrivateAccessMode(req.accessMode) };
      },
      async unpublish(handle) { live.delete(handle); },
      async listPublished() { return [...live.entries()].map(([handle, rev]) => ({ handle, rev })); },
    };

    stageRevision({ stateDir, upstreamUrl: up1.url, gatePort: 42500 });
    await confirmCutover({ stateDir, rev: 1, publisher: basePub });
    stageRevision({ stateDir, upstreamUrl: up2.url, gatePort: 42500 });

    // During reconcileGate's listPublished(), confirmCutover(rev 2) MUST be fenced out with VOICE_PREVIEW_RECONCILE_NEEDED
    let confirmErr: unknown = null;
    const raceConfirmPub: PortPublisher = {
      publish: (r) => basePub.publish(r),
      unpublish: (h, r) => basePub.unpublish(h, r),
      async listPublished() {
        try {
          await confirmCutover({ stateDir, rev: 2, publisher: basePub });
        } catch (err) {
          confirmErr = err;
        }
        return basePub.listPublished!();
      },
    };
    const rec = await reconcileGate({ stateDir, publisher: raceConfirmPub });
    expect((confirmErr as VoicePreviewError)?.code).toBe('VOICE_PREVIEW_RECONCILE_NEEDED');
    expect(rec.activeRev).toBe(1);
    expect(rec.state.pendingCutover).toBeNull();
    expect(live.size).toBe(1);

    // If controlGeneration advances during reconcileGate's listPublished() (e.g. concurrent teardown), stale reconcile aborts BEFORE calling unpublish
    let staleUnpublishCalls = 0;
    let triggered = false;
    const raceStalePub: PortPublisher = {
      publish: (r) => basePub.publish(r),
      async unpublish(h, r) {
        staleUnpublishCalls += 1;
        return basePub.unpublish(h, r);
      },
      async listPublished() {
        if (!triggered) {
          triggered = true;
          await teardownGate({ stateDir, publisher: basePub });
        }
        return [{ handle: 'protected-newer-handle', rev: 99 }];
      },
    };
    await expect(reconcileGate({ stateDir, publisher: raceStalePub })).rejects.toMatchObject({
      code: 'VOICE_PREVIEW_CAS_CONFLICT',
    });
    expect(staleUnpublishCalls).toBe(0);
  });

  test('concurrent processes recovering a stale preview-state.lock never evict a replacement owner or lose updates', async () => {
    const stateDir = makeTempStateDir();
    const up = startMockUpstream('STALE_LOCK_APP');
    const lockPath = path.join(stateDir, 'preview-state.lock');
    const evictPath = `${lockPath}.evict`;
    fs.writeFileSync(lockPath, '999999:deadbeef\n', { mode: 0o600 });
    const oldTime = new Date(Date.now() - 30_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    // Deterministic guard check: while .evict is held by Process A, Process B MUST NOT evict the stale lock or clobber A's replacement lock
    fs.writeFileSync(evictPath, '111111:evictor-a\n', { mode: 0o600 });
    const waiter = Bun.spawn(
      [process.execPath, ...bunIsolationArgs(), CLI_PATH, 'stage', '--state-dir', stateDir, '--upstream', up.url, '--title', 'Waiter', '--json'],
      { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
    );
    await new Promise((r) => setTimeout(r, 150));
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(fs.readFileSync(lockPath, 'utf8')).toBe('999999:deadbeef\n');
    // Process A replaces the stale lock with its own fresh lock, releases .evict, holds fresh lock briefly, then releases it
    fs.unlinkSync(lockPath);
    fs.writeFileSync(lockPath, '111111:fresh-owner-a\n', { mode: 0o600 });
    fs.unlinkSync(evictPath);
    await new Promise((r) => setTimeout(r, 80));
    expect(fs.readFileSync(lockPath, 'utf8')).toBe('111111:fresh-owner-a\n');
    fs.unlinkSync(lockPath);
    const waiterCode = await waiter.exited;
    expect(waiterCode).toBe(0);
    expect(JSON.parse(await new Response(waiter.stdout).text()).result.rev).toBe(1);

    // Plant another stale lock and verify 4 concurrent processes still serialize cleanly without losing updates
    fs.writeFileSync(lockPath, '999999:deadbeef2\n', { mode: 0o600 });
    fs.utimesSync(lockPath, oldTime, oldTime);

    const procs = Array.from({ length: 4 }, (_, i) =>
      Bun.spawn(
        [
          process.execPath,
          ...bunIsolationArgs(),
          CLI_PATH,
          'stage',
          '--state-dir', stateDir,
          '--upstream', up.url,
          '--title', `Worker ${i}`,
          '--json',
        ],
        { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
      ),
    );
    const results = await Promise.all(
      procs.map(async (p) => {
        const [exitCode, stdout, stderr] = await Promise.all([
          p.exited,
          new Response(p.stdout).text(),
          new Response(p.stderr).text(),
        ]);
        return { exitCode, stdout, stderr };
      }),
    );

    const revs: number[] = [];
    for (const r of results) {
      expect(r.exitCode).toBe(0);
      const parsed = JSON.parse(r.stdout) as { ok: boolean; result: { rev: number } };
      expect(parsed.ok).toBe(true);
      revs.push(parsed.result.rev);
    }
    expect(revs.sort((a, b) => a - b)).toEqual([2, 3, 4, 5]);
    const finalState = readPreviewState(stateDir);
    expect(finalState.latestRev).toBe(5);
    expect(Object.keys(finalState.revisions).length).toBe(5);
  });
});
