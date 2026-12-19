/**
 * Root-path cookie preview gateway, rev-scoped 5-minute one-time redeem,
 * mobile preview chrome injection, and shell-owned inspect sheet (M4).
 * Re-exports the M1 atomic cutover, store, and redaction API from
 * ./preview-gate-store so callers import one entry point.
 */
import * as crypto from 'node:crypto';
import {
  VOICE_PREVIEW_RESULT_CODES,
  VoicePreviewError,
  type VoicePreviewResultCode,
} from '../result-codes-voice-preview';
import {
  DEFAULT_REDEEM_TTL_MS,
  PREVIEW_COOKIE_NAME,
  REVOCATION_POLICY_NOTICE,
  assertLoopbackUpstreamUrl,
  loadOrCreateHmacKey,
  mutatePreviewStateCas,
  readPreviewState,
  redactPreviewText,
  resolvePreviewStateDir,
  type PreviewGateState,
  type RevisionRecord,
} from './preview-gate-store';

export * from './preview-gate-store';

export interface RedeemTokenOptions {
  stateDir?: string;
  rev?: number;
  redeemTtlMs?: number;
  now?: () => number;
}

export interface MintedRedeemToken {
  token: string;
  rev: number;
  expiresAt: number;
  redeemPath: string;
}

export interface SignedPayload {
  v: 1;
  typ: 'redeem' | 'session';
  sid: string;
  rev: number;
  iat: number;
  exp: number;
  jti?: string;
}

export interface PreviewGateServerOptions {
  stateDir?: string;
  port?: number;
  hostname?: string;
  now?: () => number;
  onLog?: (entry: { level: 'info' | 'warn'; message: string; path: string; status: number }) => void;
}

export interface PreviewGateServer {
  port: number;
  baseUrl: string;
  stateDir: string;
  stop: () => void;
}

export function signPayload(key: Buffer, payload: SignedPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', key).update(`${payload.typ}:${encoded}`).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyPayload(key: Buffer, raw: string, expectedType: 'redeem' | 'session'): SignedPayload | null {
  const dot = raw.indexOf('.');
  if (dot <= 0 || dot !== raw.lastIndexOf('.')) return null;
  const encoded = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!encoded || !sig) return null;
  const expected = crypto.createHmac('sha256', key).update(`${expectedType}:${encoded}`).digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(sig, 'base64url');
  } catch {
    return null;
  }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<SignedPayload>;
    if (
      parsed.v !== 1 ||
      parsed.typ !== expectedType ||
      typeof parsed.sid !== 'string' ||
      typeof parsed.rev !== 'number' ||
      typeof parsed.iat !== 'number' ||
      typeof parsed.exp !== 'number'
    ) {
      return null;
    }
    return parsed as SignedPayload;
  } catch {
    return null;
  }
}

export function mintRedeemToken(opts: RedeemTokenOptions = {}): MintedRedeemToken {
  const stateDir = resolvePreviewStateDir(opts.stateDir);
  const now = opts.now ?? Date.now;
  const redeemTtlMs = opts.redeemTtlMs ?? DEFAULT_REDEEM_TTL_MS;
  if (!Number.isFinite(redeemTtlMs) || redeemTtlMs <= 0) {
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'redeemTtlMs must be positive');
  }
  const state = readPreviewState(stateDir, now);
  const rev = opts.rev ?? state.activeRev;
  if (rev === null || !state.revisions[String(rev)]) {
    throw new VoicePreviewError('VOICE_PREVIEW_UNAVAILABLE', 'no active revision available to mint a redeem token');
  }
  const key = loadOrCreateHmacKey(stateDir);
  const iat = now();
  const exp = iat + redeemTtlMs;
  const token = signPayload(key, {
    v: 1,
    typ: 'redeem',
    sid: state.sessionId,
    rev,
    iat,
    exp,
    jti: crypto.randomBytes(16).toString('hex'),
  });
  return { token, rev, expiresAt: exp, redeemPath: `/__preview/redeem?token=${encodeURIComponent(token)}` };
}

export function parseCookieHeader(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderGoneResponse(code: VoicePreviewResultCode, rev: number | null, wantsJson: boolean): Response {
  const entry = VOICE_PREVIEW_RESULT_CODES[code];
  const headers: Record<string, string> = {
    'cache-control': 'no-store, private',
    'x-gstack-preview-code': code,
  };
  if (wantsJson) {
    headers['content-type'] = 'application/json; charset=utf-8';
    return new Response(
      JSON.stringify({
        schema_version: 1,
        ok: false,
        active: false,
        code,
        http_status: 410,
        rev,
        summary: entry.summary,
        fix: entry.fix,
        doc_url: entry.doc_url,
        revocation_notice: REVOCATION_POLICY_NOTICE,
      }),
      { status: 410, headers },
    );
  }
  headers['content-type'] = 'text/html; charset=utf-8';
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Preview Unavailable</title>' +
    '<style>body{font-family:-apple-system,system-ui,sans-serif;margin:0;padding:24px;background:#0f172a;color:#f8fafc}' +
    'main{max-width:440px;margin:48px auto;background:#1e293b;border-radius:16px;padding:24px}' +
    'h1{font-size:20px;margin:0 0 12px}p{line-height:1.5;color:#cbd5e1;font-size:14px}' +
    'code{background:#0f172a;padding:2px 6px;border-radius:6px;font-size:12px}</style></head>' +
    `<body><main><h1>Preview link no longer active</h1><p><code>${escapeHtml(code)}</code></p>` +
    `<p>${escapeHtml(entry.summary)}</p><p>${escapeHtml(REVOCATION_POLICY_NOTICE)}</p></main></body></html>`;
  return new Response(html, { status: 410, headers });
}

function renderUnauthorizedResponse(wantsJson: boolean): Response {
  const headers: Record<string, string> = { 'cache-control': 'no-store, private' };
  if (wantsJson) {
    headers['content-type'] = 'application/json; charset=utf-8';
    return new Response(
      JSON.stringify({
        schema_version: 1,
        ok: false,
        active: false,
        authenticated: false,
        revocation_notice: REVOCATION_POLICY_NOTICE,
      }),
      { status: 401, headers },
    );
  }
  headers['content-type'] = 'text/html; charset=utf-8';
  return new Response(
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Private Preview</title></head>' +
      '<body><main><h1>Private preview link required</h1>' +
      '<p>Open your one-time private preview link to authenticate this device.</p></main></body></html>',
    { status: 401, headers },
  );
}

function buildChromeStrip(rev: number, expiresAt: number): string {
  const noticeJson = JSON.stringify(REVOCATION_POLICY_NOTICE);
  return (
    `<div id="gstack-preview-shell-bar" data-rev="${rev}" data-expires-at="${expiresAt}" ` +
    'style="position:sticky;bottom:0;left:0;right:0;z-index:2147483647;display:flex;align-items:center;' +
    'justify-content:space-between;gap:8px;padding:8px 12px;background:#0f172a;color:#f8fafc;' +
    'font:12px/1.3 -apple-system,system-ui,sans-serif;border-top:1px solid #334155">' +
    `<span><strong>Rev ${rev}</strong> · <span id="gstack-preview-countdown">active</span></span>` +
    '<a href="/__preview/inspect" style="color:#38bdf8;text-decoration:none;font-weight:600">Inspect</a></div>' +
    `<script>(function(){var exp=${expiresAt};var el=document.getElementById('gstack-preview-countdown');` +
    "function tick(){var left=Math.max(0,Math.floor((exp-Date.now())/1000));if(el)el.textContent=left>0?Math.floor(left/60)+'m '+(left%60)+'s left':'expired';}" +
    'tick();setInterval(tick,1000);' +
    "setInterval(function(){fetch('/__preview/status',{credentials:'same-origin',cache:'no-store'})" +
    `.then(function(r){if(r.status===410){document.body.innerHTML='<main style="font-family:system-ui;padding:24px"><h1>Preview revoked</h1><p>'+(${noticeJson})+'</p></main>';}}).catch(function(){});},5000);})();</script>`
  );
}

function injectShellChrome(html: string, rev: number, expiresAt: number): string {
  const strip = buildChromeStrip(rev, expiresAt);
  const idx = html.toLowerCase().lastIndexOf('</body>');
  return idx >= 0 ? `${html.slice(0, idx)}${strip}${html.slice(idx)}` : `${html}${strip}`;
}

function renderInspectSheet(rec: RevisionRecord, nowMs: number, format: 'html' | 'json' | 'csv'): Response {
  const headers = rec.inspectData?.csvHeaders ?? ['field', 'value'];
  const rows = rec.inspectData?.csvRows ?? [
    ['revision', String(rec.rev)],
    ['status', rec.status],
    ['access_mode', rec.accessMode],
    ['expires_at', new Date(rec.expiresAt).toISOString()],
  ];
  const baseHeaders: Record<string, string> = {
    'cache-control': 'no-store, private',
    'x-gstack-preview-rev': String(rec.rev),
  };
  if (format === 'json') {
    return new Response(
      JSON.stringify({
        schema_version: 1,
        ok: true,
        rev: rec.rev,
        title: rec.inspectData?.title ?? rec.title,
        expires_at: rec.expiresAt,
        remaining_ms: Math.max(0, rec.expiresAt - nowMs),
        csv_headers: headers,
        csv_rows: rows,
        revocation_notice: REVOCATION_POLICY_NOTICE,
      }),
      { status: 200, headers: { ...baseHeaders, 'content-type': 'application/json; charset=utf-8' } },
    );
  }
  if (format === 'csv') {
    const csvCell = (cell: string) => `"${cell.replace(/"/g, '""')}"`;
    const csvBody = `${[headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\n')}\n`;
    return new Response(csvBody, {
      status: 200,
      headers: { ...baseHeaders, 'content-type': 'text/csv; charset=utf-8' },
    });
  }
  const headHtml = headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('');
  const bodyHtml = rows.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('');
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>Inspect Rev ${rec.rev}</title>` +
    '<style>body{font-family:-apple-system,system-ui,sans-serif;margin:0;padding:16px;background:#0f172a;color:#f8fafc}' +
    'table{width:100%;border-collapse:collapse;margin:12px 0;font-size:13px}' +
    'th,td{border:1px solid #334155;padding:6px 8px;text-align:left}</style></head><body>' +
    `<h1>${escapeHtml(rec.inspectData?.title ?? rec.title)} (Rev ${rec.rev})</h1>` +
    `<p>${escapeHtml(REVOCATION_POLICY_NOTICE)}</p>` +
    `<table><thead><tr>${headHtml}</tr></thead><tbody>${bodyHtml}</tbody></table>` +
    `${buildChromeStrip(rec.rev, rec.expiresAt)}</body></html>`;
  return new Response(html, { status: 200, headers: { ...baseHeaders, 'content-type': 'text/html; charset=utf-8' } });
}

type SessionEvaluation =
  | { kind: 'ok'; state: PreviewGateState; record: RevisionRecord; cookie: SignedPayload }
  | { kind: 'gone'; code: VoicePreviewResultCode; rev: number | null }
  | { kind: 'unauthorized' };

function evaluateViewerSession(req: Request, stateDir: string, now: () => number): SessionEvaluation {
  const state = readPreviewState(stateDir, now);
  const key = loadOrCreateHmacKey(stateDir);
  const rawCookie = parseCookieHeader(req.headers.get('cookie'))[PREVIEW_COOKIE_NAME];
  const nowMs = now();

  if (rawCookie) {
    const parsed = verifyPayload(key, rawCookie, 'session');
    if (parsed && parsed.sid === state.sessionId) {
      const rec = state.revisions[String(parsed.rev)];
      if (!rec || rec.status === 'revoked' || state.activeRev !== parsed.rev) {
        return { kind: 'gone', code: 'VOICE_PREVIEW_REVOKED', rev: parsed.rev };
      }
      if (rec.status === 'expired' || nowMs >= rec.expiresAt || nowMs >= parsed.exp) {
        return { kind: 'gone', code: 'VOICE_PREVIEW_EXPIRED', rev: parsed.rev };
      }
      return { kind: 'ok', state, record: rec, cookie: parsed };
    }
  }
  if (state.activeRev === null) {
    const latest = state.revisions[String(state.latestRev)];
    return { kind: 'gone', code: latest?.status === 'expired' ? 'VOICE_PREVIEW_EXPIRED' : 'VOICE_PREVIEW_REVOKED', rev: state.latestRev || null };
  }
  const active = state.revisions[String(state.activeRev)];
  if (!active || active.status === 'revoked') return { kind: 'gone', code: 'VOICE_PREVIEW_REVOKED', rev: state.activeRev };
  if (active.status === 'expired' || nowMs >= active.expiresAt) return { kind: 'gone', code: 'VOICE_PREVIEW_EXPIRED', rev: state.activeRev };
  return { kind: 'unauthorized' };
}

function handleRedeemRequest(req: Request, url: URL, stateDir: string, now: () => number): Response {
  const wantsJson = (req.headers.get('accept') ?? '').includes('application/json');
  const rawToken = url.searchParams.get('token');
  if (!rawToken) return renderGoneResponse('VOICE_PREVIEW_TOKEN_EXPIRED', null, wantsJson);
  const key = loadOrCreateHmacKey(stateDir);
  const payload = verifyPayload(key, rawToken, 'redeem');
  if (!payload || !payload.jti) return renderGoneResponse('VOICE_PREVIEW_TOKEN_EXPIRED', null, wantsJson);

  let errorCode: VoicePreviewResultCode | null = null;
  let issuedSession = '';
  let maxAgeSec = 0;

  mutatePreviewStateCas(
    stateDir,
    (draft) => {
      const nowMs = now();
      if (payload.sid !== draft.sessionId) { errorCode = 'VOICE_PREVIEW_TOKEN_EXPIRED'; return false; }
      if (draft.consumedTokens[payload.jti!]) { errorCode = 'VOICE_PREVIEW_TOKEN_USED'; return false; }
      if (nowMs >= payload.exp) { errorCode = 'VOICE_PREVIEW_TOKEN_EXPIRED'; return false; }
      const rec = draft.revisions[String(payload.rev)];
      if (!rec) { errorCode = 'VOICE_PREVIEW_TOKEN_EXPIRED'; return false; }
      if (rec.status === 'revoked') { errorCode = 'VOICE_PREVIEW_REVOKED'; return false; }
      if (rec.status === 'expired' || nowMs >= rec.expiresAt) { errorCode = 'VOICE_PREVIEW_EXPIRED'; return false; }
      if (draft.activeRev !== payload.rev) { errorCode = 'VOICE_PREVIEW_TOKEN_EXPIRED'; return false; }
      draft.consumedTokens[payload.jti!] = nowMs;
      issuedSession = signPayload(key, {
        v: 1,
        typ: 'session',
        sid: draft.sessionId,
        rev: payload.rev,
        iat: nowMs,
        exp: rec.expiresAt,
      });
      maxAgeSec = Math.max(1, Math.floor((rec.expiresAt - nowMs) / 1000));
    },
    { now },
  );

  if (errorCode) return renderGoneResponse(errorCode, payload.rev, wantsJson);
  const isHttps = url.protocol === 'https:' || req.headers.get('x-forwarded-proto') === 'https';
  const cookieAttrs = [
    `${PREVIEW_COOKIE_NAME}=${issuedSession}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${maxAgeSec}`,
    ...(isHttps ? ['Secure'] : []),
  ].join('; ');
  return new Response(null, {
    status: 302,
    headers: { location: '/', 'set-cookie': cookieAttrs, 'cache-control': 'no-store, private' },
  });
}

async function proxyUpstreamRequest(req: Request, url: URL, rec: RevisionRecord): Promise<Response> {
  const upstreamOrigin = assertLoopbackUpstreamUrl(rec.upstreamUrl);
  const targetUrl = `${upstreamOrigin}${url.pathname}${url.search}`;
  const fwdHeaders = new Headers();
  req.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (lower === 'host') return;
    if (lower === 'cookie') {
      const filtered = value
        .split(';')
        .map((p) => p.trim())
        .filter((p) => p && !p.startsWith(`${PREVIEW_COOKIE_NAME}=`))
        .join('; ');
      if (filtered) fwdHeaders.set('cookie', filtered);
      return;
    }
    if (lower === 'accept-encoding') return;
    fwdHeaders.set(name, value);
  });
  fwdHeaders.set('accept-encoding', 'identity');

  try {
    const init: RequestInit = {
      method: req.method,
      headers: fwdHeaders,
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') init.body = await req.arrayBuffer();
    const upstreamRes = await fetch(targetUrl, init);
    const resHeaders = new Headers(upstreamRes.headers);
    const upstreamCookie = resHeaders.get('set-cookie');
    if (upstreamCookie && upstreamCookie.includes(`${PREVIEW_COOKIE_NAME}=`)) {
      resHeaders.delete('set-cookie');
    }
    resHeaders.set('cache-control', 'no-store, private');
    resHeaders.set('x-gstack-preview-rev', String(rec.rev));
    if ((resHeaders.get('content-type') ?? '').toLowerCase().includes('text/html')) {
      const html = injectShellChrome(await upstreamRes.text(), rec.rev, rec.expiresAt);
      resHeaders.delete('content-length');
      resHeaders.delete('content-encoding');
      return new Response(html, { status: upstreamRes.status, headers: resHeaders });
    }
    return new Response(upstreamRes.body, { status: upstreamRes.status, headers: resHeaders });
  } catch {
    const entry = VOICE_PREVIEW_RESULT_CODES.VOICE_PREVIEW_UNAVAILABLE;
    return new Response(
      JSON.stringify({
        schema_version: 1,
        ok: false,
        code: 'VOICE_PREVIEW_UNAVAILABLE',
        summary: entry.summary,
        fix: entry.fix,
        doc_url: entry.doc_url,
      }),
      { status: 503, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } },
    );
  }
}

export function startPreviewGateServer(opts: PreviewGateServerOptions = {}): PreviewGateServer {
  const stateDir = resolvePreviewStateDir(opts.stateDir);
  const now = opts.now ?? Date.now;
  const keyHex = loadOrCreateHmacKey(stateDir).toString('hex');

  const logEvent = (
    level: 'info' | 'warn',
    message: string,
    reqUrl: string,
    status: number,
    extra: readonly string[] = [],
  ): void => {
    if (!opts.onLog) return;
    const secrets = [keyHex, ...extra];
    opts.onLog({
      level,
      message: redactPreviewText(message, secrets),
      path: redactPreviewText(reqUrl, secrets),
      status,
    });
  };

  const server = Bun.serve({
    hostname: opts.hostname ?? '127.0.0.1',
    port: opts.port ?? 0,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const reqSecrets = [
        url.searchParams.get('token') ?? '',
        parseCookieHeader(req.headers.get('cookie'))[PREVIEW_COOKIE_NAME] ?? '',
      ].filter(Boolean);
      if (url.pathname === '/__preview/redeem' && req.method === 'GET') {
        const res = handleRedeemRequest(req, url, stateDir, now);
        logEvent(res.status === 302 ? 'info' : 'warn', 'redeem', `${url.pathname}${url.search}`, res.status, reqSecrets);
        return res;
      }
      const wantsJson = (req.headers.get('accept') ?? '').includes('application/json') || url.pathname === '/__preview/status';
      const verdict = evaluateViewerSession(req, stateDir, now);
      if (verdict.kind === 'gone') {
        const res = renderGoneResponse(verdict.code, verdict.rev, wantsJson);
        logEvent('warn', `blocked:${verdict.code}`, url.pathname, res.status, reqSecrets);
        return res;
      }
      if (verdict.kind === 'unauthorized') {
        const res = renderUnauthorizedResponse(wantsJson);
        logEvent('warn', 'unauthorized', url.pathname, res.status, reqSecrets);
        return res;
      }
      const { record, state } = verdict;
      let res: Response;
      if (url.pathname === '/__preview/status') {
        res = new Response(
          JSON.stringify({
            schema_version: 1,
            ok: true,
            active: true,
            rev: record.rev,
            session_id: state.sessionId,
            expires_at: record.expiresAt,
            remaining_ms: Math.max(0, record.expiresAt - now()),
            revocation_notice: REVOCATION_POLICY_NOTICE,
          }),
          { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store, private' } },
        );
      } else if (url.pathname === '/__preview/inspect' || url.pathname === '/__preview/inspect.csv') {
        const fmt =
          url.pathname.endsWith('.csv') || url.searchParams.get('format') === 'csv'
            ? 'csv'
            : wantsJson || url.searchParams.get('format') === 'json'
              ? 'json'
              : 'html';
        res = renderInspectSheet(record, now(), fmt);
      } else if (url.pathname === '/__preview/shell') {
        const html =
          '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
          '<meta name="viewport" content="width=device-width,initial-scale=1">' +
          `<title>${escapeHtml(record.title)}</title>` +
          '<style>html,body{margin:0;height:100%;display:flex;flex-direction:column}iframe{flex:1;border:0;width:100%}</style>' +
          `</head><body><iframe src="/" title="Preview"></iframe>${buildChromeStrip(record.rev, record.expiresAt)}</body></html>`;
        res = new Response(html, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store, private', 'x-gstack-preview-rev': String(record.rev) },
        });
      } else {
        res = await proxyUpstreamRequest(req, url, record);
      }
      logEvent('info', `served:rev-${record.rev}`, url.pathname, res.status, reqSecrets);
      return res;
    },
  });

  const boundPort = server.port ?? opts.port ?? 0;
  return {
    port: boundPort,
    baseUrl: `http://127.0.0.1:${boundPort}`,
    stateDir,
    stop: () => {
      server.stop(true);
    },
  };
}
