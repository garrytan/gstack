import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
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
  seenCookies: Array<string | null>;
  stop: () => void;
} {
  const seenCookies: Array<string | null> = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req: Request): Response {
      const u = new URL(req.url);
      seenCookies.push(req.headers.get('cookie'));
      if (u.pathname === '/api/ping') {
        return new Response(JSON.stringify({ app: label, ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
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
  return { url: `http://127.0.0.1:${server.port}`, seenCookies, stop };
}

function extractCookieValue(setCookieHeader: string | null): string {
  expect(setCookieHeader).toBeTruthy();
  const match = setCookieHeader!.match(new RegExp(`${PREVIEW_COOKIE_NAME}=([^;]+)`));
  expect(match).toBeTruthy();
  return match![1]!;
}

async function redeemViewer(baseUrl: string, token: string): Promise<{ res: Response; cookieHeader: string; cookieValue: string }> {
  const res = await fetch(`${baseUrl}/__preview/redeem?token=${encodeURIComponent(token)}`, { redirect: 'manual' });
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

    // Step 1 + confirm rev 1
    const staged1 = stageRevision({
      stateDir,
      upstreamUrl: up1.url,
      gatePort: gate1.port,
      title: 'Budget Preview',
      inspectData: { title: 'Budget CSV', csvHeaders: ['item', 'usd'], csvRows: [['hosting', '42']] },
    });
    expect(staged1.rev).toBe(1);
    const confirmed1 = await confirmCutover({ stateDir, rev: 1, publisher: trackedPublisher });
    expect(confirmed1.rev).toBe(1);
    expect(confirmed1.previousRev).toBeNull();
    expect(publishedMap.size).toBe(1);

    if (process.platform !== 'win32') {
      const keyMode = fs.statSync(path.join(stateDir, HMAC_KEY_FILE)).mode & 0o777;
      const stateMode = fs.statSync(path.join(stateDir, STATE_FILE)).mode & 0o777;
      expect(keyMode).toBe(0o600);
      expect(stateMode).toBe(0o600);
    }

    // Unauthenticated viewer gets 401 and zero upstream content
    const unauthRes = await fetch(`${gate1.baseUrl}/`);
    expect(unauthRes.status).toBe(401);
    expect(await unauthRes.text()).not.toContain('APP_REV_1');

    // Viewer A redeems rev-1 one-time token BEFORE cutover
    const token1 = mintRedeemToken({ stateDir, rev: 1 });
    const unusedRev1Token = mintRedeemToken({ stateDir, rev: 1 });
    const viewerA = await redeemViewer(gate1.baseUrl, token1.token);
    expect(viewerA.res.status).toBe(302);
    expect(viewerA.res.headers.get('location')).toBe('/');
    const setCookie = viewerA.res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');

    // Viewer A gets HTTP 200 on rev 1 with injected mobile chrome strip & shell inspect
    const rev1Page = await fetch(`${gate1.baseUrl}/`, { headers: { cookie: viewerA.cookieHeader } });
    expect(rev1Page.status).toBe(200);
    expect(rev1Page.headers.get('x-gstack-preview-rev')).toBe('1');
    const rev1Html = await rev1Page.text();
    expect(rev1Html).toContain('APP_REV_1');
    expect(rev1Html).toContain('gstack-preview-shell-bar');
    expect(rev1Html).toContain('Rev 1');
    expect(rev1Html).toContain('/__preview/inspect');
    expect(up1.seenCookies.every((c) => !(c ?? '').includes(PREVIEW_COOKIE_NAME))).toBe(true);

    const inspectCsvBefore = await fetch(`${gate1.baseUrl}/__preview/inspect.csv`, {
      headers: { cookie: viewerA.cookieHeader },
    });
    expect(inspectCsvBefore.status).toBe(200);
    expect(await inspectCsvBefore.text()).toContain('"hosting","42"');

    // Stage rev 2 (non-serving): Viewer A MUST STILL get 200 on rev 1
    const staged2 = stageRevision({ stateDir, upstreamUrl: up2.url, gatePort: gate1.port, title: 'Budget Preview v2' });
    expect(staged2.rev).toBe(2);
    const duringStage = await fetch(`${gate1.baseUrl}/`, { headers: { cookie: viewerA.cookieHeader } });
    expect(duringStage.status).toBe(200);
    expect(await duringStage.text()).toContain('APP_REV_1');

    // Atomic CAS cutover from rev 1 -> rev 2 (promote+tombstone -> publish rev-2 -> unpublish rev-1)
    const confirmed2 = await confirmCutover({ stateDir, rev: 2, publisher: trackedPublisher });
    expect(confirmed2.rev).toBe(2);
    expect(confirmed2.previousRev).toBe(1);
    expect(confirmed2.unpublishedPrevious).toBe(true);
    expect(publishedMap.size).toBe(1);
    expect([...publishedMap.values()]).toEqual([2]);
    expect(stepOrder).toEqual([
      'publish:rev1:active1',
      'publish:rev2:active2',
      `unpublish:rev1:${confirmed1.publishHandle}`,
    ]);

    // SAME previously authenticated Viewer A (rev-1 cookie) IMMEDIATELY gets HTTP 410 everywhere
    for (const checkPath of ['/', '/api/ping', '/__preview/inspect', '/__preview/inspect.csv', '/__preview/shell', '/__preview/status']) {
      const res = await fetch(`${gate1.baseUrl}${checkPath}`, {
        headers: { cookie: viewerA.cookieHeader },
      });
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

    // Prior Viewer A (rev-1 cookie) STILL gets 410 after restart
    const afterRestartA = await fetch(`${gate2.baseUrl}/`, { headers: { cookie: viewerA.cookieHeader } });
    expect(afterRestartA.status).toBe(410);
    expect(afterRestartA.headers.get('x-gstack-preview-code')).toBe('VOICE_PREVIEW_REVOKED');

    // Active Viewer B (rev-2 cookie) STILL gets 200 after restart
    const afterRestartB = await fetch(`${gate2.baseUrl}/`, { headers: { cookie: viewerB.cookieHeader } });
    expect(afterRestartB.status).toBe(200);
    expect(await afterRestartB.text()).toContain('APP_REV_2');

    // Consumed rev-2 token STILL fails closed on replay after restart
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
    await confirmCutover({ stateDir, rev: 1, now });

    const minted = mintRedeemToken({ stateDir, rev: 1, now });
    const viewer = await redeemViewer(gate.baseUrl, minted.token);
    expect(viewer.res.status).toBe(302);

    clock += 30_000;
    const beforeExpiry = await fetch(`${gate.baseUrl}/`, { headers: { cookie: viewer.cookieHeader } });
    expect(beforeExpiry.status).toBe(200);

    clock += 30_001; // past 60s TTL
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

  test('one-time redeem token replay fails closed (410), expired 5-min token fails closed (410), and tampered token fails closed (410)', async () => {
    const stateDir = makeTempStateDir();
    const up = startMockUpstream('REDEEM_APP');
    let clock = 1_700_000_000_000;
    const now = () => clock;

    const gate = startTrackedGate({ stateDir, now });
    stageRevision({ stateDir, upstreamUrl: up.url, gatePort: gate.port, ttlMs: 60 * 60 * 1000, now });
    await confirmCutover({ stateDir, rev: 1, now });

    // Single-use replay
    const tReplay = mintRedeemToken({ stateDir, rev: 1, now });
    expect(tReplay.expiresAt - clock).toBe(DEFAULT_REDEEM_TTL_MS);
    const first = await redeemViewer(gate.baseUrl, tReplay.token);
    expect(first.res.status).toBe(302);
    const second = await redeemViewer(gate.baseUrl, tReplay.token);
    expect(second.res.status).toBe(410);
    expect(second.res.headers.get('x-gstack-preview-code')).toBe('VOICE_PREVIEW_TOKEN_USED');
    expect(second.res.headers.get('set-cookie')).toBeNull();

    // Tampered token signature
    const tampered = `${tReplay.token.slice(0, -4)}AAAA`;
    const tamperedRes = await redeemViewer(gate.baseUrl, tampered);
    expect(tamperedRes.res.status).toBe(410);
    expect(tamperedRes.res.headers.get('x-gstack-preview-code')).toBe('VOICE_PREVIEW_TOKEN_EXPIRED');

    // 5-minute redeem window expiry (revision itself still has 55 minutes left)
    const tExpire = mintRedeemToken({ stateDir, rev: 1, now });
    clock += DEFAULT_REDEEM_TTL_MS + 1;
    const expiredRes = await redeemViewer(gate.baseUrl, tExpire.token);
    expect(expiredRes.res.status).toBe(410);
    expect(expiredRes.res.headers.get('x-gstack-preview-code')).toBe('VOICE_PREVIEW_TOKEN_EXPIRED');
    expect(expiredRes.res.headers.get('set-cookie')).toBeNull();
  });
});

describe('mid-cutover crash recovery, public rejection, CAS conflict, and secret redaction', () => {
  test('reconcile heals both crash-after-Step-2 and crash-after-Step-3 leaving zero dual-live revisions', async () => {
    const stateDir = makeTempStateDir();
    const up1 = startMockUpstream('CRASH_REV_1');
    const up2 = startMockUpstream('CRASH_REV_2');
    const up3 = startMockUpstream('CRASH_REV_3');
    const livePorts = new Map<string, number>();
    const basePub = createLocalPortPublisher(livePorts);

    const gate = startTrackedGate({ stateDir });
    stageRevision({ stateDir, upstreamUrl: up1.url, gatePort: gate.port });
    await confirmCutover({ stateDir, rev: 1, publisher: basePub });
    const viewer1 = await redeemViewer(gate.baseUrl, mintRedeemToken({ stateDir, rev: 1 }).token);
    expect((await fetch(`${gate.baseUrl}/`, { headers: { cookie: viewer1.cookieHeader } })).status).toBe(200);

    // Crash after Step 2 (manifest_promoted, before Step 3 publish)
    stageRevision({ stateDir, upstreamUrl: up2.url, gatePort: gate.port });
    const failPublish: PortPublisher = {
      publish: async () => { throw new Error('simulated crash before publish'); },
      unpublish: (h, r) => basePub.unpublish(h, r),
      listPublished: () => basePub.listPublished!(),
    };
    await expect(confirmCutover({ stateDir, rev: 2, publisher: failPublish })).rejects.toThrow('simulated crash before publish');

    // Even before reconcile, rev-1 viewer ALREADY gets 410 (zero dual-live window)
    expect((await fetch(`${gate.baseUrl}/`, { headers: { cookie: viewer1.cookieHeader } })).status).toBe(410);
    expect(() => stageRevision({ stateDir, upstreamUrl: up3.url })).toThrow(VoicePreviewError);
    try {
      stageRevision({ stateDir, upstreamUrl: up3.url });
    } catch (err) {
      expect((err as VoicePreviewError).code).toBe('VOICE_PREVIEW_RECONCILE_NEEDED');
    }

    // Reconcile completes Step 3 + Step 4 -> ONLY rev 2 published
    const rec2 = await reconcileGate({ stateDir, publisher: basePub });
    expect(rec2.reconciled).toBe(true);
    expect(rec2.activeRev).toBe(2);
    expect(rec2.state.pendingCutover).toBeNull();
    expect([...livePorts.values()]).toEqual([2]);

    // Crash after Step 3 (port_published, before Step 4 unpublish)
    stageRevision({ stateDir, upstreamUrl: up3.url, gatePort: gate.port });
    const failUnpublish: PortPublisher = {
      publish: (req) => basePub.publish(req),
      unpublish: async () => { throw new Error('simulated crash before unpublish'); },
      listPublished: () => basePub.listPublished!(),
    };
    await expect(confirmCutover({ stateDir, rev: 3, publisher: failUnpublish })).rejects.toThrow('simulated crash before unpublish');
    expect(livePorts.size).toBe(2); // stale rev-2 port still registered on external publisher

    // Reconcile unpublishes stale rev-2 handle -> ONLY rev 3 remains live
    const rec3 = await reconcileGate({ stateDir, publisher: basePub });
    expect(rec3.reconciled).toBe(true);
    expect(rec3.activeRev).toBe(3);
    expect(rec3.unpublishedHandles.length).toBe(1);
    expect([...livePorts.values()]).toEqual([3]);
  });

  test('access_mode "public" hard-rejects with VOICE_PREVIEW_PUBLIC_FORBIDDEN and CAS detects stale generation', async () => {
    const stateDir = makeTempStateDir();
    const up = startMockUpstream('PRIV_APP');

    expect(() => assertPrivateAccessMode('public')).toThrow(VoicePreviewError);
    for (const badMode of ['public', 'PUBLIC', ' Public ', 'world']) {
      try {
        stageRevision({ stateDir, upstreamUrl: up.url, access_mode: badMode });
        throw new Error('expected VOICE_PREVIEW_PUBLIC_FORBIDDEN');
      } catch (err) {
        expect(err).toBeInstanceOf(VoicePreviewError);
        expect((err as VoicePreviewError).code).toBe('VOICE_PREVIEW_PUBLIC_FORBIDDEN');
        expect((err as VoicePreviewError).httpStatus).toBe(403);
      }
    }

    const pub = createLocalPortPublisher();
    await expect(pub.publish({ rev: 1, port: 4000, title: 'bad', accessMode: 'public' })).rejects.toMatchObject({
      code: 'VOICE_PREVIEW_PUBLIC_FORBIDDEN',
    });

    // Non-loopback upstream rejected fail-closed
    expect(() => stageRevision({ stateDir, upstreamUrl: 'http://example.com:8080' })).toThrow(VoicePreviewError);

    // CAS conflict on stale expectedGeneration
    const s1 = stageRevision({ stateDir, upstreamUrl: up.url });
    try {
      stageRevision({ stateDir, upstreamUrl: up.url, expectedGeneration: s1.generation - 1 });
      throw new Error('expected VOICE_PREVIEW_CAS_CONFLICT');
    } catch (err) {
      expect((err as VoicePreviewError).code).toBe('VOICE_PREVIEW_CAS_CONFLICT');
    }
  });

  test('redactPreviewSecrets and server logs emit zero raw redeem token, cookie, or HMAC key bytes', async () => {
    const stateDir = makeTempStateDir();
    const up = startMockUpstream('REDACT_APP');
    const logs: Array<{ level: string; message: string; path: string; status: number }> = [];
    const gate = startTrackedGate({ stateDir, onLog: (entry) => logs.push(entry) });

    stageRevision({ stateDir, upstreamUrl: up.url, gatePort: gate.port });
    await confirmCutover({ stateDir, rev: 1 });

    const keyHex = loadOrCreateHmacKey(stateDir).toString('hex');
    const minted = mintRedeemToken({ stateDir, rev: 1 });
    const viewer = await redeemViewer(gate.baseUrl, minted.token);
    await fetch(`${gate.baseUrl}/`, { headers: { cookie: viewer.cookieHeader } });
    await teardownGate({ stateDir });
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
      hmac_key: keyHex,
      err: new Error(`failed with ${PREVIEW_COOKIE_NAME}=${viewer.cookieValue} and key ${keyHex}`),
    };
    const cleaned = JSON.stringify(redactPreviewSecrets(dirtyEnvelope, [minted.token, viewer.cookieValue, keyHex]));
    expect(cleaned).not.toContain(minted.token);
    expect(cleaned).not.toContain(viewer.cookieValue);
    expect(cleaned).not.toContain(keyHex);
    expect(redactPreviewText(`Authorization: Bearer ${minted.token}`)).not.toContain(minted.token);
  });

  test('revocation status payloads and CLI subcommands explicitly state local-copy recall limits and emit structured JSON envelopes', () => {
    const stateDir = makeTempStateDir();
    const up = startMockUpstream('CLI_APP');
    const runCli = (args: string[]) =>
      spawnSync(process.execPath, [...bunIsolationArgs(), CLI_PATH, ...args, '--state-dir', stateDir], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30_000,
      });

    // Public access_mode rejected via CLI with exit 3 + VOICE_PREVIEW_PUBLIC_FORBIDDEN
    const badPublic = runCli(['stage', '--upstream', up.url, '--access-mode', 'public', '--local-only', '--json']);
    expect(badPublic.status).toBe(3);
    const badJson = JSON.parse(badPublic.stdout);
    expect(badJson.ok).toBe(false);
    expect(badJson.code).toBe('VOICE_PREVIEW_PUBLIC_FORBIDDEN');
    expect(badJson.revocation_notice).toBe(REVOCATION_POLICY_NOTICE);

    // Stage -> confirm -> status -> reconcile -> teardown
    const stageOut = runCli(['stage', '--upstream', up.url, '--port', '41234', '--local-only', '--json']);
    expect(stageOut.status).toBe(0);
    expect(JSON.parse(stageOut.stdout).result.rev).toBe(1);

    const confirmOut = runCli(['confirm', '--rev', '1', '--mint-token', '--local-only', '--json']);
    expect(confirmOut.status).toBe(0);
    const confirmJson = JSON.parse(confirmOut.stdout);
    expect(confirmJson.ok).toBe(true);
    expect(confirmJson.result.rev).toBe(1);
    expect(confirmJson.result.redeem_path).toStartWith('/__preview/redeem?token=');

    const statusOut = runCli(['status', '--local-only', '--json']);
    expect(statusOut.status).toBe(0);
    const statusJson = JSON.parse(statusOut.stdout);
    expect(statusJson.result.active_rev).toBe(1);
    expect(statusJson.result.revocation_notice).toContain('stops all further retrieval');
    expect(statusJson.result.revocation_notice).toContain('cannot recall copies previously downloaded');
    expect(getGateStatus({ stateDir }).revocation_notice).toBe(REVOCATION_POLICY_NOTICE);

    const reconcileOut = runCli(['reconcile', '--local-only', '--json']);
    expect(reconcileOut.status).toBe(0);
    expect(JSON.parse(reconcileOut.stdout).result.active_rev).toBe(1);

    const teardownOut = runCli(['teardown', '--local-only', '--json']);
    expect(teardownOut.status).toBe(0);
    const tdJson = JSON.parse(teardownOut.stdout);
    expect(tdJson.result.revoked_revs).toEqual([1]);
    expect(tdJson.revocation_notice).toBe(REVOCATION_POLICY_NOTICE);
  });
});
